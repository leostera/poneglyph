// The prototype end to end in workerd: real partitions, the indexer's alarm, and R2.
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { textOf } from "../support/values.js";
import { describe, expect, it } from "vitest";
import { GraphError, query, status, transact, type TransactReceipt } from "../../src/storage/operations.js";
import { decodeToken, epochOf } from "../../src/storage/keys.js";
import type { PartitionDO } from "../../src/storage/partition.js";
import type { GraphRootDO, ShardReport } from "../../src/storage/root.js";
import { primeManifest } from "../../src/storage/manifest.js";
import { rootStub, settings, shardStub } from "../../src/storage/environment.js";
import type { IndexShardDO } from "../../src/storage/shard.js";
import { refuseOnce, waitUntil, type Refusal } from "./support/refuse.js";
import { partitionLayout } from "../../src/storage/layout.js";
import { callInternal, freshGraph as makeGraph, getTestEnv, readInternal, sqlOf, writeInternal } from "./support/graphs.js";

const testEnv = getTestEnv();
const freshGraph = (partitions = 4, shards = 1) => makeGraph("t", partitions, shards);

const fact = (entity: string, value: string, retraction = false) => ({
  source: "test:source", entity, field: "test:status", value: { type: "text", value }, retraction,
});

async function write(graph: string, facts: unknown[], extra: Record<string, unknown> = {}): Promise<TransactReceipt> {
  const body = { facts, ...extra };
  return transact(testEnv, graph, body);
}

async function statusOf(graph: string, entity: string, extra: Record<string, unknown> = {}) {
  const answer = await query(testEnv, graph, { query: `'test:status'("${entity}", V)`, ...extra });
  return { values: answer.rows.map((r) => textOf(r["V"])).sort((a, b) => ((a ?? "") < (b ?? "") ? -1 : (a ?? "") > (b ?? "") ? 1 : 0)), answer };
}

async function waitForWatermark(graph: string, epoch: number, timeoutMs = 15_000) {
  const started = Date.now();
  for (;;) {
    const s = await status(testEnv, graph);
    if (s.root.watermark >= epoch) return s;
    if (Date.now() - started > timeoutMs) throw new Error(`watermark ${s.root.watermark} did not reach ${epoch}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

describe("reads", () => {
  it("see the caller's own write before it is indexed", async () => {
    const graph = await freshGraph();
    const receipt = await write(graph, [fact("app:task:1", "open")]);
    const own = await statusOf(graph, "app:task:1", { readToken: receipt.readToken });
    expect(own.values).toEqual(["open"]);
    expect(own.answer.watermark).toBeLessThan(epochOf(receipt.key.ts));
  });

  it("without a token, answer at the watermark and catch up once it passes the write", async () => {
    const graph = await freshGraph();
    const receipt = await write(graph, [fact("app:task:1", "open")]);
    expect((await statusOf(graph, "app:task:1")).values).toEqual([]);
    await waitForWatermark(graph, epochOf(receipt.key.ts));
    await new Promise((resolve) => setTimeout(resolve, 600)); // the manifest cache
    expect((await statusOf(graph, "app:task:1")).values).toEqual(["open"]);
  });

  it("with consistency snapshot, wait for the watermark to pass the caller's writes", async () => {
    const graph = await freshGraph();
    const receipt = await write(graph, [fact("app:task:1", "open")]);
    const snap = await statusOf(graph, "app:task:1", { readToken: receipt.readToken, consistency: "snapshot" });
    expect(snap.values).toEqual(["open"]);
    expect(snap.answer.watermark).toBeGreaterThanOrEqual(epochOf(receipt.key.ts));
  });

  it("take no manifest older than the token's watermark, so the caller's indexed writes stay visible", async () => {
    const graph = await freshGraph();
    const receipt = await write(graph, [fact("app:task:1", "open")]);
    await waitForWatermark(graph, epochOf(receipt.key.ts));
    await new Promise((resolve) => setTimeout(resolve, 600)); // the manifest cache
    const read = await statusOf(graph, "app:task:1", { readToken: receipt.readToken });
    expect(read.values).toEqual(["open"]);
    const seen = decodeToken(read.answer.readToken, 4);
    expect(seen.ok && seen.value.partitions).toEqual([]); // indexed: no partition is asked for it again
    primeManifest(graph, null); // what another isolate may still hold: the manifest from before the write
    const again = await statusOf(graph, "app:task:1", { readToken: read.answer.readToken });
    expect(again.values).toEqual(["open"]);
    expect(again.answer.watermark).toBeGreaterThanOrEqual(epochOf(receipt.key.ts));
  });

  it("carry the session's writes from every partition it wrote to", async () => {
    const graph = await freshGraph(8);
    let token: string | undefined;
    for (let i = 0; i < 12; i++) token = (await write(graph, [fact(`app:task:${i}`, "open")], token ? { readToken: token } : {})).readToken;
    const parsed = decodeToken(token, 8);
    expect(parsed.ok && parsed.value.partitions.length).toBeGreaterThan(1);
    const answer = await query(testEnv, graph, { query: `'test:status'(T, "open")`, readToken: token });
    expect(answer.rows).toHaveLength(12);
  });
});

describe("a read racing a trim", () => {
  it("restarts on a newer manifest when a partition has deleted rows above its watermark (rule trimmedTailsRestartReads)", async () => {
    const graph = await freshGraph(1);
    const receipt = await write(graph, [fact("app:task:1", "open")]);
    const s = await waitForWatermark(graph, epochOf(receipt.key.ts));
    const stub = testEnv.PARTITIONS.get(testEnv.PARTITIONS.idFromName(`${graph}/partition/0`));
    await runInDurableObject(stub, async (partition: PartitionDO) => {
      await partition.watermark({ watermark: s.root.watermark });
      await callInternal(partition, "trim", Date.now() + 3_600_000);
    });
    expect((await status(testEnv, graph)).partitions[0]?.floor).toBeGreaterThanOrEqual(epochOf(receipt.key.ts));
    primeManifest(graph, null); // this reader still holds the manifest from before the write
    const read = await statusOf(graph, "app:task:1", { readToken: receipt.readToken });
    expect(read.answer.metrics.restarts).toBe(1);
    expect(read.values).toEqual(["open"]);
  });

  it("deletes rows only with the floor that marks them deleted", async () => {
    // The trim deleted its rows, then stored the floor: storage refusing the floor left them gone
    // below a floor that said they were there, so after a restart a read took a tail without them.
    const graph = await freshGraph(1);
    const receipt = await write(graph, [fact("app:task:1", "open")]);
    const s = await waitForWatermark(graph, epochOf(receipt.key.ts));
    const stub = testEnv.PARTITIONS.get(testEnv.PARTITIONS.idFromName(`${graph}/partition/0`));
    let refusal: Refusal = { refused: 0 };
    await runInDurableObject(stub, async (partition: PartitionDO) => {
      refusal = refuseOnce(partition, (query, bindings) => query.startsWith("INSERT INTO state") && bindings[0] === "floor");
      await partition.watermark({ watermark: s.root.watermark });
      await callInternal<Promise<void>>(partition, "trim", Date.now() + 3_600_000).catch(() => undefined);
    });
    expect(refusal.refused).toBe(1);
    await evictDurableObject(stub);
    const stored = await runInDurableObject(stub, (partition: PartitionDO) => {
      const sql = sqlOf(partition);
      const floor = sql.exec<{ value: number }>("SELECT value FROM state WHERE name = 'floor'").toArray()[0]?.value ?? 0;
      const rows = sql.exec<{ n: number }>("SELECT count(*) AS n FROM log").toArray()[0]?.n ?? 0;
      return { floor, rows };
    });
    // The row is still held, or the floor says it was deleted.
    expect(stored.rows > 0 || stored.floor >= epochOf(receipt.key.ts), JSON.stringify(stored)).toBe(true);
  });
});

describe("writes", () => {
  it("order a caller's dependent writes, so a retraction after an assertion wins", async () => {
    const graph = await freshGraph(8);
    const first = await write(graph, [fact("app:task:1", "open")]);
    const second = await write(graph, [fact("app:task:1", "open", true), fact("app:task:1", "done")], { readToken: first.readToken });
    expect(second.key.ts).toBeGreaterThan(first.key.ts);
    expect((await statusOf(graph, "app:task:1", { readToken: second.readToken })).values).toEqual(["done"]);
    await waitForWatermark(graph, epochOf(second.key.ts));
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect((await statusOf(graph, "app:task:1")).values).toEqual(["done"]);
  });

  it("store a retraction of an inactive fact without effect", async () => {
    const graph = await freshGraph();
    const receipt = await write(graph, [fact("app:task:1", "never", true)]);
    expect((await statusOf(graph, "app:task:1", { readToken: receipt.readToken })).values).toEqual([]);
  });

  it("replay a client request token, and refuse it with different facts", async () => {
    const graph = await freshGraph();
    const first = await write(graph, [fact("app:task:1", "open")], { clientRequestToken: "req-1" });
    const again = await write(graph, [fact("app:task:1", "open")], { clientRequestToken: "req-1" });
    expect(again).toMatchObject({ txId: first.txId, key: first.key, replayed: true });
    await expect(write(graph, [fact("app:task:1", "done")], { clientRequestToken: "req-1" })).rejects.toMatchObject({ status: 409 });
  });

  it("answer a replay at once to the session that wrote, and to another once the watermark covers the write", async () => {
    const graph = await freshGraph();
    const first = await write(graph, [fact("app:task:1", "open")], { clientRequestToken: "req-4" });
    const same = await write(graph, [fact("app:task:1", "open")], { clientRequestToken: "req-4", readToken: first.readToken });
    expect(same).toMatchObject({ txId: first.txId, replayed: true, readToken: first.readToken });
    const other = await write(graph, [fact("app:task:1", "open")], { clientRequestToken: "req-4" });
    expect(other).toMatchObject({ txId: first.txId, replayed: true });
    const token = decodeToken(other.readToken, 4);
    expect(token.ok && token.value.watermark).toBeGreaterThanOrEqual(epochOf(first.key.ts));
    primeManifest(graph, null); // what another isolate may still hold: the manifest from before the write
    expect((await statusOf(graph, "app:task:1", { readToken: other.readToken })).values).toEqual(["open"]);
  });

  it("share one outcome between concurrent calls with the same token", async () => {
    const graph = await freshGraph();
    const calls = await Promise.all(Array.from({ length: 5 }, () => write(graph, [fact("app:task:1", "open")], { clientRequestToken: "req-2" })));
    expect(new Set(calls.map((c) => c.txId)).size).toBe(1);
  });

  it("keep client request tokens across a partition restart", async () => {
    const graph = await freshGraph(1);
    const first = await write(graph, [fact("app:task:1", "open")], { clientRequestToken: "req-3" });
    await evictDurableObject(testEnv.PARTITIONS.get(testEnv.PARTITIONS.idFromName(`${graph}/partition/0`)));
    const again = await write(graph, [fact("app:task:1", "open")], { clientRequestToken: "req-3" });
    expect(again).toMatchObject({ txId: first.txId, replayed: true });
  });

  it("refuse more than 1,000 facts, and a read token whose clock is ahead of the graph", async () => {
    const graph = await freshGraph();
    await expect(write(graph, Array.from({ length: 1_001 }, (_, i) => fact(`app:task:${i}`, "open")))).rejects.toBeInstanceOf(GraphError);
    const forged = `rw1.${btoa(JSON.stringify({ s: "session-1234", a: 2 ** 52, w: 0, p: [] })).replace(/=+$/, "")}`;
    await expect(write(graph, [fact("app:task:1", "open")], { readToken: forged })).rejects.toMatchObject({ status: 400 });
  });
});

describe("the index", () => {
  it("holds every acknowledged write exactly once", async () => {
    const graph = await freshGraph(4);
    const receipts = await Promise.all(Array.from({ length: 200 }, (_, i) => write(graph, [fact(`app:task:${i}`, "open")])));
    const last = Math.max(...receipts.map((r) => epochOf(r.key.ts)));
    const s = await waitForWatermark(graph, last);
    expect(s.root.indexed.facts).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 600));
    const answer = await query(testEnv, graph, { query: `'test:status'(T, "open")` });
    expect(answer.rows).toHaveLength(200);
  });

  it("keeps moving the graph's watermark while writes keep coming", { timeout: 30_000 }, async () => {
    // The root once stopped publishing under load while every shard kept reporting.
    const graph = await freshGraph(4, 2);
    const until = Date.now() + 8_000;
    const stale: number[] = [];
    let n = 0;
    while (Date.now() < until) {
      await Promise.all(Array.from({ length: 10 }, () => write(graph, [fact(`app:task:${n++}`, "open")])));
      const s = await status(testEnv, graph);
      if (s.root.watermark > 0) stale.push(s.root.stalenessMs);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(stale.length).toBeGreaterThan(10);
    expect(Math.max(...stale.slice(-5))).toBeLessThan(3_500);
  });

  it("keeps publishing manifests after storage refused to set the root's alarm", async () => {
    // A refused setAlarm left the root sure an alarm was coming: it never set one again, so no
    // manifest followed, while the shards' reports kept it in memory.
    const graph = await freshGraph(1);
    await runInDurableObject(rootStub(testEnv, graph), (_r: GraphRootDO, state) => {
      const setAlarm = state.storage.setAlarm.bind(state.storage);
      let refused = false;
      writeInternal(state.storage, "setAlarm", (...args: Parameters<DurableObjectStorage["setAlarm"]>) => {
        if (refused) return setAlarm(...args);
        refused = true;
        return Promise.reject(new Error("storage refused the alarm"));
      });
    });
    const receipt = await write(graph, [fact("app:task:1", "open")]);
    await waitForWatermark(graph, epochOf(receipt.key.ts));
  });

  it("leaves the next alarm to the manifest alarm when a shard reports while it runs", async () => {
    // workerd deletes the alarm when the handler returns if its time is still the one that ran. A
    // report while the root wrote a manifest set the next alarm itself, and one at the moment the
    // alarm was due set just that time: the alarm was gone, and the root, counting it as set,
    // never set another, so no manifest followed while every shard kept reporting.
    const graph = await freshGraph(1);
    const first = await write(graph, [fact("app:task:1", "open")]);
    await waitForWatermark(graph, epochOf(first.key.ts));
    const setDuring: number[] = [];
    const setByTheAlarm: number[] = [];
    let injected = false;
    await runInDurableObject(rootStub(testEnv, graph), (r: GraphRootDO, state) => {
      const shards = readInternal<Map<number, Omit<ShardReport, "graph" | "leaf"> & { depth: number }>>(r, "shards");
      const setAlarm = state.storage.setAlarm.bind(state.storage);
      let reporting = false;
      let injectedRun = false;
      writeInternal(state.storage, "setAlarm", (...args: Parameters<DurableObjectStorage["setAlarm"]>) => {
        if (reporting) setDuring.push(Number(args[0]));
        else if (injectedRun) setByTheAlarm.push(Number(args[0]));
        return setAlarm(...args);
      });
      const alarm = r.alarm.bind(r);
      writeInternal(r, "alarm", async () => {
        try {
          await alarm();
        } finally {
          injectedRun = false;
        }
      });
      const origPutManifest = readInternal<(layout: unknown, watermark: number) => Promise<void>>(r, "putManifest").bind(r);
      writeInternal(r, "putManifest", async (layout: unknown, watermark: number) => {
        if (!injected) {
          // The shard reports again, as it does every second, while the manifest is being written.
          injected = true;
          injectedRun = true;
          const last = shards.get(0);
          if (last === undefined) throw new Error("expected shard 0 report");
          reporting = true;
          try {
            await r.report({ graph, leaf: { depth: last.depth, prefix: 0 }, watermark: last.watermark, facts: last.facts, buckets: last.buckets });
          } finally {
            reporting = false;
          }
        }
        return origPutManifest(layout, watermark);
      });
    });
    const second = await write(graph, [fact("app:task:2", "open")]);
    await waitForWatermark(graph, epochOf(second.key.ts));
    expect(injected).toBe(true);
    expect(setDuring, "alarms a report set while the manifest alarm ran").toEqual([]);
    expect(setByTheAlarm, "alarms the manifest alarm set after a shard reported meanwhile").toHaveLength(1);
    const third = await write(graph, [fact("app:task:3", "open")]);
    await waitForWatermark(graph, epochOf(third.key.ts));
  });

  it("keeps every write when storage refuses a flush, and hands off again from what it stored", async () => {
    // A flush took its watermark before its transaction committed: when storage refused the
    // transaction, the next flush handed off from past the facts it never stored, and they were
    // missing from the index for good.
    const graph = await freshGraph(1);
    const first = await write(graph, [fact("app:task:1", "open")]);
    await waitForWatermark(graph, epochOf(first.key.ts));
    let refusal: Refusal = { refused: 0 };
    await runInDurableObject(shardStub(testEnv, graph, 0), (shard: IndexShardDO) => {
      const stored = readInternal<{ facts: number }>(shard, "meta").facts;
      // The metadata of the first flush with facts, after the rows of its segments.
      refusal = refuseOnce(shard, (query, bindings) => query.startsWith("INSERT INTO shard") && Number(bindings[6]) > stored);
    });
    await write(graph, [fact("app:task:2", "open")]);
    await waitUntil(() => refusal.refused === 1, "the refused flush");
    const third = await write(graph, [fact("app:task:3", "open")]);
    await waitForWatermark(graph, epochOf(third.key.ts));
    await new Promise((resolve) => setTimeout(resolve, 600));
    for (const task of ["app:task:1", "app:task:2", "app:task:3"]) expect((await statusOf(graph, task)).values, task).toEqual(["open"]);
  });

  it("stores a closed epoch before a handoff answers it (closedEpochsStayClosed)", async () => {
    // A handoff took the epoch it closed before storing it: storage refusing it left the epoch
    // closed in memory only, and the next handoff in that epoch answered it without storing it.
    const graph = await freshGraph(1);
    await write(graph, [fact("app:task:1", "open")]);
    const rootLayout = (await status(testEnv, graph)).root.layout;
    if (rootLayout === null) throw new Error("expected root layout");
    const layout = partitionLayout(rootLayout);
    const stub = testEnv.PARTITIONS.get(testEnv.PARTITIONS.idFromName(`${graph}/partition/0`));
    await runInDurableObject(stub, async (partition: PartitionDO) => {
      const refusal = refuseOnce(partition, (query, bindings) => query.startsWith("INSERT INTO state") && bindings[0] === "closed");
      const input = { partition: 0, from: 0, maxFacts: 1_000, maxBytes: 1_000_000, shard: 0, shards: 1, layout };
      await expect(partition.handoff(input)).rejects.toThrow("storage refused");
      const answer = await partition.handoff(input);
      const sql = sqlOf(partition);
      const stored = sql.exec<{ value: number }>("SELECT value FROM state WHERE name = 'closed'").toArray()[0]?.value ?? -1;
      expect(refusal.refused).toBe(1);
      expect(stored).toBeGreaterThanOrEqual(answer.closed);
    });
  });

  it("keeps a partition's closed epochs closed across a restart", async () => {
    const graph = await freshGraph(1);
    const first = await write(graph, [fact("app:task:1", "open")]);
    await waitForWatermark(graph, epochOf(first.key.ts));
    const closed = (await status(testEnv, graph)).partitions[0]?.closed ?? 0;
    await evictDurableObject(testEnv.PARTITIONS.get(testEnv.PARTITIONS.idFromName(`${graph}/partition/0`)));
    const second = await write(graph, [fact("app:task:2", "open")]);
    expect(epochOf(second.key.ts)).toBeGreaterThan(closed);
  });
});

describe("a shard that is behind", () => {
  it("catches up in whole epochs of about maxFacts read or maxBytes handed over each, every fact once", async () => {
    const graph = await freshGraph(1);
    const first = await write(graph, Array.from({ length: 1_000 }, (_, j) => fact(`app:task:0-${j}`, "open")));
    for (let i = 1; i < 6; i++) {
      await new Promise((resolve) => setTimeout(resolve, 60)); // the next epoch
      await write(graph, Array.from({ length: 1_000 }, (_, j) => fact(`app:task:${i}-${j}`, "open")));
    }
    await new Promise((resolve) => setTimeout(resolve, 120)); // every write's epoch closes
    const stub = testEnv.PARTITIONS.get(testEnv.PARTITIONS.idFromName(`${graph}/partition/0`));
    const layout = partitionLayout(await rootStub(testEnv, graph).layout({ graph }));
    const walk = async (maxFacts: number, maxBytes: number) => {
      const seen = new Set<string>();
      const sizes: number[] = [];
      let from = epochOf(first.key.ts) - 1;
      for (;;) {
        const h = await runInDurableObject(stub, (p: PartitionDO) => p.handoff({ partition: 0, from, maxFacts, maxBytes, shard: 0, shards: 1, layout }));
        sizes.push(h.facts.length);
        for (const [ts, , offset, index] of h.facts) {
          expect(epochOf(ts)).toBeGreaterThan(from);
          expect(epochOf(ts)).toBeLessThanOrEqual(h.covered);
          seen.add(`${ts}/${offset}/${index}`);
        }
        if (h.covered >= h.closed) return { seen, sizes, covered: h.covered };
        expect(h.covered).toBeGreaterThan(from);
        from = h.covered;
      }
    };
    // Whole epochs, so a step may pass its budget by at most one epoch's transactions (1,000 facts here).
    const byFacts = await walk(1_500, Number.MAX_SAFE_INTEGER);
    expect(byFacts.sizes.length).toBeGreaterThan(1);
    expect(Math.max(...byFacts.sizes)).toBeLessThanOrEqual(1_500 + 1_000);
    expect(byFacts.seen.size).toBe(6_000);
    // One epoch's facts here take about 100 KB, over this budget: each step is one epoch.
    const byBytes = await walk(Number.MAX_SAFE_INTEGER, 20_000);
    expect(byBytes.sizes.filter((n) => n > 0)).toEqual([1_000, 1_000, 1_000, 1_000, 1_000, 1_000]);
    expect(byBytes.seen.size).toBe(6_000);
    // The shard indexes them too: wait for it, so no flush is left running when the test ends.
    const s = await waitForWatermark(graph, byBytes.covered);
    expect(s.root.indexed.facts).toBe(6_000);
  });
});

describe("the index check", () => {
  it("starts the shards while the partition holds rows the index has not reached", async () => {
    const graph = await freshGraph(1);
    const stub = testEnv.PARTITIONS.get(testEnv.PARTITIONS.idFromName(`${graph}/partition/0`));
    const sStub = shardStub(testEnv, graph, 0);
    const receipt = await write(graph, [fact("app:task:1", "open")]);
    // Ensure the shard is started, then drop its alarm to simulate a crashed/stopped shard:
    // the partition's durable check alarm must recover it.
    await rootStub(testEnv, graph).ensureIndexing({ graph, force: true });
    await runInDurableObject(sStub, async (_s: IndexShardDO, state: DurableObjectState) => {
      await state.storage.deleteAlarm();
    });
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    expect((await status(testEnv, graph)).root.watermark).toBe(0);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    await waitForWatermark(graph, epochOf(receipt.key.ts));
    // Still set: the partition holds the row until the token window is over.
    expect(await runInDurableObject(stub, (_p: PartitionDO, state) => state.storage.getAlarm())).not.toBeNull();
  });

  it("stops the shard after 1 clean confirm tick and wakes it immediately on the next write", async () => {
    const graph = await freshGraph(1);
    const first = await write(graph, [fact("app:task:idle", "v1")]);
    await waitForWatermark(graph, epochOf(first.key.ts));

    const sStub = shardStub(testEnv, graph, 0);
    // Run at most 3 confirm ticks until the shard confirms graphWatermark === watermark and sleeps immediately.
    let alarmWhileIdle: number | null = null;
    for (let i = 0; i < 4; i++) {
      alarmWhileIdle = await runInDurableObject(sStub, (_s: IndexShardDO, state: DurableObjectState) => state.storage.getAlarm());
      if (alarmWhileIdle === null) break;
      await runDurableObjectAlarm(sStub);
    }
    expect(alarmWhileIdle).toBeNull();

    // A second write arriving right after sleep must wake the shard immediately (root unthrottled on manifest publish).
    const second = await write(graph, [fact("app:task:idle", "v2")], { readToken: first.readToken });
    await waitForWatermark(graph, epochOf(second.key.ts), 5_000);
    expect((await statusOf(graph, "app:task:idle")).values).toEqual(["v1", "v2"]);
  });

  it("nudges an immediate flush for snapshot reads and exposes updated batching/lazy-flush settings", async () => {
    const defaults = settings(testEnv);
    expect(defaults.growAboveCalls).toBe(1_000);
    expect(defaults.commitLingerMs).toBe(25);
    expect(settings({ ...testEnv, FLUSH_MS: "300000" }).flushMs).toBe(300_000);

    // Even if the shard's next alarm is far in the future (as with a 5-minute lazy flushMs),
    // a snapshot read nudges ensureIndexing({ immediate: true }) and completes quickly.
    const graph = await freshGraph(1);
    const first = await write(graph, [fact("app:task:snap", "v1")]);
    await waitForWatermark(graph, epochOf(first.key.ts));

    const sStub = shardStub(testEnv, graph, 0);
    const second = await write(graph, [fact("app:task:snap", "v2")], { readToken: first.readToken });
    // Push the shard alarm 2 minutes into the future to simulate lazy flushMs.
    await runInDurableObject(sStub, async (_s: IndexShardDO, state: DurableObjectState) => {
      await state.storage.setAlarm(Date.now() + 120_000);
    });
    const answer = await query(testEnv, graph, {
      query: `'test:status'("app:task:snap", V)`,
      readToken: second.readToken,
      consistency: "snapshot",
    });
    expect(answer.watermark).toBeGreaterThanOrEqual(epochOf(second.key.ts));
    expect(answer.rows.map((r) => textOf(r["V"])).sort((a, b) => ((a ?? "") < (b ?? "") ? -1 : (a ?? "") > (b ?? "") ? 1 : 0))).toEqual(["v1", "v2"]);
  });

  it("skips SQLite closed writes on idle handoffs and skips no-op root manifest republishes", async () => {
    const graph = await freshGraph(1);
    const first = await write(graph, [fact("app:task:1", "open")]);
    await waitForWatermark(graph, epochOf(first.key.ts));

    const rootLayout = (await status(testEnv, graph)).root.layout;
    if (rootLayout === null) throw new Error("expected root layout");
    const layout = partitionLayout(rootLayout);
    const pStub = testEnv.PARTITIONS.get(testEnv.PARTITIONS.idFromName(`${graph}/partition/0`));

    // With forceClose: false and no rows above `from`, handoff performs zero SQLite state writes.
    await runInDurableObject(pStub, async (partition: PartitionDO) => {
      const refusal = refuseOnce(partition, (query) => query.startsWith("INSERT INTO state"));
      const sql = sqlOf(partition);
      const before = sql.exec<{ value: number }>("SELECT value FROM state WHERE name = 'closed'").toArray()[0]?.value ?? 0;
      const h = await partition.handoff({
        partition: 0,
        from: before,
        maxFacts: 1_000,
        maxBytes: 1_000_000,
        shard: 0,
        shards: 1,
        layout,
        forceClose: false,
      });
      expect(refusal.refused).toBe(0);
      expect(h.txs).toBe(0);
      expect(h.closed).toBe(before);
    });

    // Repeating an identical shard report to GraphRootDO must neither write SQLite nor schedule an alarm.
    const rStub = rootStub(testEnv, graph);
    const alarmAfterNoop = await runInDurableObject(rStub, async (root: GraphRootDO, state: DurableObjectState) => {
      await state.storage.deleteAlarm();
      const row = sqlOf(root).exec<{ prefix: number; depth: number; watermark: number; facts: number; seq: number; buckets: string }>(
        "SELECT prefix, depth, watermark, facts, seq, buckets FROM shard_reports WHERE prefix = 0",
      ).one();
      const refusal = refuseOnce(root, (query) => query.startsWith("INSERT INTO shard_reports"));
      await root.report({
        graph,
        leaf: { depth: row.depth, prefix: row.prefix },
        watermark: row.watermark,
        facts: row.facts,
        seq: row.seq,
        buckets: JSON.parse(row.buckets),
      });
      expect(refusal.refused).toBe(0);
      return state.storage.getAlarm();
    });
    expect(alarmAfterNoop).toBeNull();
  });
});
