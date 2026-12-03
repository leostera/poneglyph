// Growing a graph while it is written (RFD0011), end to end in workerd: partitions are added in
// eras through partition 0, a token that moves is claimed from its earlier home, a partition that
// knows a newer layout moves a write on, and an index shard splits in two. Each test names the
// rule of specs/growing-partitions.ts it exercises in the code.
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { textOf } from "../support/values.js";
import { describe, expect, it } from "vitest";
import { partitionStub, rootStub, shardStub } from "../../src/storage/environment.js";
import { epochOf, hash32 } from "../../src/storage/keys.js";
import { homeOf, partitionCount, partitionLayout } from "../../src/storage/layout.js";
import { readLog } from "../../src/storage/log.js";
import { forgetLayouts, query, status, transact, type TransactReceipt } from "../../src/storage/operations.js";
import type { PartitionDO } from "../../src/storage/partition.js";
import type { GraphRootDO } from "../../src/storage/root.js";
import type { IndexShardDO } from "../../src/storage/shard.js";
import { BUCKETS, bucketOf } from "../../src/storage/facts.js";
import { callInternal, freshGraph, getTestEnv, readInternal, writeInternal } from "./support/graphs.js";
import { refuseOnce, type Refusal } from "./support/refuse.js";

const testEnv = getTestEnv();

const fact = (entity: string, value: string, field = "test:status") => ({
  source: "test:source", entity, field, value: { type: "text", value }, retraction: false,
});

const write = (graph: string, facts: unknown[], clientRequestToken?: string): Promise<TransactReceipt> =>
  transact(testEnv, graph, { facts, ...(clientRequestToken === undefined ? {} : { clientRequestToken }) });

/** The hash a Worker routes a client request token by (operations.ts). */
async function tokenHashOf(graph: string, token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${graph}\u0000${token}`));
  return [...new Uint8Array(digest).slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** A client request token whose home is one of the first `from` partitions, and one the graph adds when it grows to `to`. */
async function movingToken(graph: string, from: number, to: number) {
  for (let i = 0; ; i++) {
    const token = `moving-${i}`;
    const seed = hash32(await tokenHashOf(graph, token));
    if (homeOf(seed, to) >= from) return { token, before: homeOf(seed, from), after: homeOf(seed, to) };
  }
}

async function waitForWatermark(graph: string, epoch: number, timeoutMs = 20_000) {
  const started = Date.now();
  for (;;) {
    const s = await status(testEnv, graph);
    if (s.root.watermark >= epoch) return s;
    if (Date.now() - started > timeoutMs) throw new Error(`watermark ${s.root.watermark} did not reach ${epoch}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

const lastEpoch = (receipts: readonly TransactReceipt[]) => Math.max(...receipts.map((r) => epochOf(r.key.ts)));

describe("growing", () => {
  it("adds partitions while the graph is written, and the watermark covers them (layoutThroughPartitionZero, newPartitionsStartAtTheirEpoch)", { timeout: 60_000 }, async () => {
    const graph = await freshGraph("g", 2);
    const before = await Promise.all(Array.from({ length: 40 }, (_, i) => write(graph, [fact(`app:task:${i}`, "open")], `before-${i}`)));
    const grown = await rootStub(testEnv, graph).resize({ graph, partitions: 6 });
    expect(partitionCount(grown)).toBe(6);
    const era = grown.eras.at(-1);
    if (era === undefined) throw new Error("expected era");
    expect(era).toMatchObject({ version: 2, from: 2, count: 4 });
    // Partition 0 chose the era's first epoch: past every epoch it had closed, so past the watermark.
    expect(era.since).toBeGreaterThan((await status(testEnv, graph)).root.watermark);

    forgetLayouts(); // a new isolate, which reads the grown layout
    const after = await Promise.all(Array.from({ length: 40 }, (_, i) => write(graph, [fact(`app:task:${40 + i}`, "open")], `after-${i}`)));
    const onNew = after.filter((r) => r.key.partition >= era.from);
    expect(onNew.length).toBeGreaterThan(0);
    for (const r of onNew) expect(epochOf(r.key.ts)).toBeGreaterThanOrEqual(era.since);

    const s = await waitForWatermark(graph, lastEpoch([...before, ...after]));
    expect(s.partitions.map((p) => p.layoutVersion)).toEqual([2, 2, 2, 2, 2, 2]);
    const answer = await query(testEnv, graph, { query: `'test:status'(T, "open")` });
    expect(answer.rows).toHaveLength(80);
  });

  it("answers a retry across growing from the token's earlier home, and stores it once (movedTokensAreClaimed)", async () => {
    const graph = await freshGraph("g", 2);
    const { token, before, after } = await movingToken(graph, 2, 6);
    const first = await write(graph, [fact("app:task:1", "open")], token);
    expect(first.key.partition).toBe(before);

    await rootStub(testEnv, graph).resize({ graph, partitions: 6 });
    forgetLayouts();
    const retry = await write(graph, [fact("app:task:1", "open")], token);
    expect(retry).toMatchObject({ txId: first.txId, key: first.key, replayed: true });
    // The new home keeps the claimed record for the token window, and still refuses other facts.
    expect((await write(graph, [fact("app:task:1", "open")], token)).txId).toBe(first.txId);
    await expect(write(graph, [fact("app:task:1", "done")], token)).rejects.toMatchObject({ status: 409 });
    expect((await status(testEnv, graph)).partitions[after]?.txs).toBe(0);
    expect((await readLog(testEnv, graph)).filter((tx) => tx.txId === first.txId)).toHaveLength(1);
  });

  it("moves a write routed by an older layout on to the token's new home (claimsFence)", async () => {
    const graph = await freshGraph("g", 2);
    const { token, before, after } = await movingToken(graph, 2, 6);
    await write(graph, [fact("app:task:0", "open")]); // this isolate now routes by the first layout
    const first = partitionLayout(await rootStub(testEnv, graph).layout({ graph }));
    const grown = partitionLayout(await rootStub(testEnv, graph).resize({ graph, partitions: 6 }));
    // The earlier home learns the grown layout, as from an index shard's handoff or a claim.
    await partitionStub(testEnv, graph, before).claim({ graph, partition: before, tokenHash: "0".repeat(32), layout: grown });

    const receipt = await write(graph, [fact("app:task:1", "open")], token);
    expect(receipt).toMatchObject({ replayed: false, key: { partition: after } });

    // A first attempt that arrives late, from an isolate that still routes by the first layout.
    const late = await partitionStub(testEnv, graph, before).append({
      graph, partition: before, layout: first, facts: [], tokenHash: await tokenHashOf(graph, token), payloadHash: "", session: "late", after: 0, bytes: 0,
    });
    expect(late).toEqual({ kind: "moved", layout: grown });
  });

  it("keeps the era's first epoch when the root asks partition 0 again, as a restarted root does", async () => {
    const graph = await freshGraph("g", 2);
    await write(graph, [fact("app:task:1", "open")]);
    const grown = await rootStub(testEnv, graph).resize({ graph, partitions: 4 });
    const p0 = partitionStub(testEnv, graph, 0);
    await evictDurableObject(p0);
    await new Promise((resolve) => setTimeout(resolve, 200)); // more epochs close
    await write(graph, [fact("app:task:2", "open")]);
    const asked = partitionLayout({ ...grown, eras: grown.eras.map((e) => (e.version === 2 ? { ...e, since: 0 } : e)) });
    const lastEra = grown.eras.at(-1);
    expect(await p0.install({ graph, partition: 0, layout: asked })).toEqual({ since: lastEra?.since, at: lastEra?.at });
  });
});

describe("growing while storage fails", () => {
  it("keeps the era partition 0 answered when storage refused it the first time (layoutThroughPartitionZero)", async () => {
    // Partition 0 took a layout before storing it, and answers a repeated install from the layout
    // it knows: storage refusing the first left an era that a restart forgot, after the root had
    // published it.
    const graph = await freshGraph("g", 2, 1);
    const zero = partitionStub(testEnv, graph, 0);
    let refusal: Refusal = { refused: 0 };
    await runInDurableObject(zero, (partition: PartitionDO) => {
      refusal = refuseOnce(partition, (query, bindings) => {
        if (!query.startsWith("INSERT INTO layout")) return false;
        const parsed: { eras: unknown[] } = JSON.parse(String(bindings[0]));
        return parsed.eras.length > 1;
      });
    });
    const candidate = {
      version: 2,
      eras: [{ version: 1, from: 0, count: 2, since: 0, at: 0 }, { version: 2, from: 2, count: 2, since: 0, at: 1 }],
    };
    await expect(runInDurableObject(zero, (p: PartitionDO) => p.install({ graph, partition: 0, layout: candidate }))).rejects.toThrow("storage refused");
    const grown = await rootStub(testEnv, graph).resize({ graph, partitions: 4 });
    expect(refusal.refused).toBe(1);
    await evictDurableObject(zero);
    const known = await runInDurableObject(zero, (partition: PartitionDO) =>
      readInternal<ReturnType<typeof partitionLayout> | null>(partition, "known"));
    expect(known?.version).toBe(grown.version);
    expect(known?.eras.at(-1)?.since).toBe(grown.eras.at(-1)?.since);
  });
});

describe("growing by itself", () => {
  it("doubles the partitions after Workers report them overloaded a few times within seconds", async () => {
    const graph = await freshGraph("g", 2);
    for (let i = 0; i < 3; i++) await rootStub(testEnv, graph).overloaded({ graph });
    const started = Date.now();
    while (partitionCount(await rootStub(testEnv, graph).layout({ graph })) === 2) {
      if (Date.now() - started > 5_000) throw new Error("the graph did not grow");
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(partitionCount(await rootStub(testEnv, graph).layout({ graph }))).toBe(4);
  });

  it("measures the calls partitions take, through the first index shard's reports", { timeout: 30_000 }, async () => {
    const graph = await freshGraph("g", 2);
    const receipts = await Promise.all(Array.from({ length: 60 }, (_, i) => write(graph, [fact(`app:task:${i}`, "open")])));
    await waitForWatermark(graph, lastEpoch(receipts));
    const started = Date.now();
    let rate: number | null = null;
    while ((rate = (await rootStub(testEnv, graph).status()).growth.callsPerSecond) === null || rate === 0) {
      if (Date.now() - started > 10_000) throw new Error("no load was reported");
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    // 60 calls within the last 5 s, well under the 300 a second a partition grows at.
    expect(rate).toBeGreaterThan(0);
    expect(rate).toBeLessThanOrEqual(60 / 5 + 1);
    expect(partitionCount(await rootStub(testEnv, graph).layout({ graph }))).toBe(2);
  });
});

describe("splitting an index shard", () => {
  it("hands half its buckets to a new shard, and reads see every fact before and after", { timeout: 60_000 }, async () => {
    const graph = await freshGraph("g", 4, 1);
    const fields = Array.from({ length: 16 }, (_, i) => `test:field-${i}`);
    const first = await Promise.all(fields.map((field, i) => write(graph, [fact(`app:task:a${i}`, "a", field)])));
    await waitForWatermark(graph, lastEpoch(first));

    const split = await rootStub(testEnv, graph).split({ graph, prefix: 0 });
    expect(split.shards).toEqual([{ depth: 1, prefix: 0 }, { depth: 1, prefix: 1 }]);
    const second = await Promise.all(fields.map((field, i) => write(graph, [fact(`app:task:b${i}`, "b", field)])));
    const s = await waitForWatermark(graph, lastEpoch(second), 30_000);

    expect(s.shards.map((sh) => [sh.shard, sh.depth])).toEqual([[0, 1], [1, 1]]);
    expect(s.shards.every((sh) => sh.segments > 0)).toBe(true);
    expect(s.shards.reduce((n, sh) => n + sh.facts, 0)).toBe(32);
    for (const field of fields) {
      const answer = await query(testEnv, graph, { query: `'${field}'(E, V)` });
      expect(answer.rows.map((r) => textOf(r["V"])).sort((a, b) => ((a ?? "") < (b ?? "") ? -1 : (a ?? "") > (b ?? "") ? 1 : 0))).toEqual(["a", "b"]);
    }
  });
});

describe("splitting an index shard while storage fails", () => {
  const fields = Array.from({ length: 16 }, (_, i) => `test:field-${i}`);

  async function readsEveryFact(graph: string) {
    for (const field of fields) {
      const answer = await query(testEnv, graph, { query: `'${field}'(E, V)` });
      expect(answer.rows.map((r) => textOf(r["V"])).sort((a, b) => ((a ?? "") < (b ?? "") ? -1 : (a ?? "") > (b ?? "") ? 1 : 0)), field).toEqual(["a", "b"]);
    }
  }

  it("keeps a half's buckets when storage refuses its adoption, and the retry adopts them", { timeout: 60_000 }, async () => {
    // The half took its metadata before its transaction committed, so the retry found it adopted
    // and answered at once: the shard it split from dropped buckets the half had never stored.
    const graph = await freshGraph("g", 4, 1);
    const first = await Promise.all(fields.map((field, i) => write(graph, [fact(`app:task:a${i}`, "a", field)])));
    await waitForWatermark(graph, lastEpoch(first));
    let refusal: Refusal = { refused: 0 };
    await runInDurableObject(shardStub(testEnv, graph, 1), (half: IndexShardDO) => {
      refusal = refuseOnce(half, (query) => query.startsWith("INSERT INTO shard"));
    });
    await rootStub(testEnv, graph).split({ graph, prefix: 0 });
    const second = await Promise.all(fields.map((field, i) => write(graph, [fact(`app:task:b${i}`, "b", field)])));
    await waitForWatermark(graph, lastEpoch(second), 30_000);
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(refusal.refused).toBe(1);
    await readsEveryFact(graph);
  });

  it("names a half's buckets in every manifest when its report from the adoption is lost", { timeout: 60_000 }, async () => {
    // A repeated adoption answered at once, without reporting, so the shard it split from dropped
    // the buckets before the root had heard of them from the half: manifests named them from no one.
    const graph = await freshGraph("g", 4, 1);
    const first = await Promise.all(fields.map((field, i) => write(graph, [fact(`app:task:a${i}`, "a", field)])));
    await waitForWatermark(graph, lastEpoch(first));
    let lost = 0;
    await runInDurableObject(shardStub(testEnv, graph, 1), (half: IndexShardDO) => {
      const report = readInternal<() => Promise<void>>(half, "report").bind(half);
      writeInternal(half, "report", () => (lost++ === 0 ? Promise.reject(new Error("the report was lost (test)")) : report()));
    });
    type Leaves = Readonly<{ shards: readonly unknown[] }>;
    const named: string[][] = [];
    await runInDurableObject(rootStub(testEnv, graph), (root: GraphRootDO) => {
      const putManifest = readInternal<(layout: Leaves, watermark: number) => Promise<void>>(root, "putManifest").bind(root);
      writeInternal(root, "putManifest", (layout: Leaves, watermark: number) => {
        if (layout.shards.length === 2) named.push(Object.keys(callInternal<Record<string, unknown>>(root, "manifestBuckets", layout)));
        return putManifest(layout, watermark);
      });
    });
    await rootStub(testEnv, graph).split({ graph, prefix: 0 });
    const second = await Promise.all(fields.map((field, i) => write(graph, [fact(`app:task:b${i}`, "b", field)])));
    await waitForWatermark(graph, lastEpoch(second), 30_000);
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(lost).toBeGreaterThan(1);
    expect(named.length).toBeGreaterThan(0);
    const wanted = [...new Set(fields.map((field) => String(bucketOf(field, BUCKETS))))];
    for (const keys of named) expect(wanted.filter((b) => !keys.includes(b)), "buckets a manifest left out").toEqual([]);
    await readsEveryFact(graph);
  });

  it("keeps no layout storage refused to store, so a restart changes nothing the shards were told", async () => {
    // The root took a split before storing it: storage refusing it left the split in memory only,
    // where reports told the shards of it, and a restart took it back.
    const graph = await freshGraph("g", 4, 1);
    const first = await write(graph, [fact("app:task:a", "a")]);
    await waitForWatermark(graph, epochOf(first.key.ts));
    const root = rootStub(testEnv, graph);
    let refusal: Refusal = { refused: 0 };
    await runInDurableObject(root, (r: GraphRootDO) => {
      refusal = refuseOnce(r, (query) => query.startsWith("INSERT INTO root"));
    });
    await expect(runInDurableObject(root, (r: GraphRootDO) => r.split({ graph, prefix: 0 }))).rejects.toThrow("storage refused");
    const before = (await status(testEnv, graph)).root.layout;
    await evictDurableObject(root);
    expect(refusal.refused).toBe(1);
    expect((await status(testEnv, graph)).root.layout).toEqual(before);
  });

  it("blocks shard splits while partition growth is pending and recovers pending growth across root restarts (specs/layout-evolution.spock)", async () => {
    const graph = await freshGraph("g", 2, 1);
    const first = await write(graph, [fact("app:task:a", "a")]);
    await waitForWatermark(graph, epochOf(first.key.ts));
    const root = rootStub(testEnv, graph);

    // Inject a pending growth in SQLite (simulating crash before publishGrowth finished), then evict & restart root.
    await runInDurableObject(root, (_r: GraphRootDO, state) => {
      const row = state.storage.sql.exec<{ layout: string }>("SELECT layout FROM root WHERE id = 1").one();
      const cur: { version: number; eras: { version: number; from: number; count: number; since: number; at?: number }[]; shards: unknown[]; firstDepth: number } = JSON.parse(row.layout);
      const pending = {
        ...cur,
        version: cur.version + 1,
        // Deliberately stamp a stale `at` far in the past to also verify publishGrowth re-stamps `at` (specs/token-claim-growth.spock).
        eras: [...cur.eras, { version: cur.version + 1, from: 2, count: 2, since: 0, at: 1 }],
      };
      state.storage.sql.exec("UPDATE root SET pending = ? WHERE id = 1", JSON.stringify(pending));
    });
    await evictDurableObject(root);

    // While pending is loaded from SQLite, a shard's split request (via report -> considerSplit) must wait without clobbering shards.
    const beforePublish = await runInDurableObject(root, async (r: GraphRootDO) => {
      const rep = await r.report({ graph, leaf: { depth: 0, prefix: 0 }, watermark: epochOf(first.key.ts), facts: 1, seq: 1, buckets: {}, split: true });
      return rep.layout;
    });
    expect(beforePublish.shards.length).toBe(1);

    // Next layout() triggers background recovery of pending from SQLite and publishes the 4-partition growth with a fresh era.at!
    const beforeNow = Date.now();
    await root.layout({ graph });
    let published = await root.layout({ graph });
    for (let i = 0; i < 40 && published.eras.length < 2; i++) {
      await new Promise((r) => setTimeout(r, 25));
      published = await root.layout({ graph });
    }
    expect(published.eras.length).toBe(2);
    expect(published.eras[1]?.count).toBe(2);
    expect(published.eras[1]?.at).toBeGreaterThanOrEqual(beforeNow - 5_000);

    // After growth is published, splitting shard 0 now succeeds cleanly and keeps all 4 partitions!
    const afterSplit = await root.split({ graph, prefix: 0 });
    expect(afterSplit.shards.length).toBe(2);
    expect(afterSplit.eras.length).toBe(2);
  });
});

describe("a graph laid out by 0.1", () => {
  // 0.1 kept a fixed layout: in the root, `layout` and the shards' reports in `shards`; in a shard, `meta`.
  async function asIn01(graph: string, partitions: number, shards: number) {
    const root = rootStub(testEnv, graph);
    await runInDurableObject(root, (_r: GraphRootDO, state) => {
      state.storage.sql.exec("CREATE TABLE layout (id INTEGER PRIMARY KEY CHECK (id = 1), graph TEXT NOT NULL, partitions INTEGER NOT NULL, shards INTEGER NOT NULL, published INTEGER NOT NULL)");
      state.storage.sql.exec("INSERT INTO layout (id, graph, partitions, shards, published) VALUES (1, ?, ?, ?, 123)", graph, partitions, shards);
      state.storage.sql.exec("CREATE TABLE shards (shard INTEGER PRIMARY KEY, watermark INTEGER NOT NULL, facts INTEGER NOT NULL, buckets TEXT NOT NULL)");
      for (let k = 0; k < shards; k++) state.storage.sql.exec("INSERT INTO shards (shard, watermark, facts, buckets) VALUES (?, ?, ?, '{}')", k, 130 - k, 5 + k);
    });
    const shard = shardStub(testEnv, graph, shards - 1);
    await runInDurableObject(shard, (_s: IndexShardDO, state) => {
      state.storage.sql.exec(`CREATE TABLE meta (id INTEGER PRIMARY KEY CHECK (id = 1), graph TEXT NOT NULL, partitions INTEGER NOT NULL,
        shards INTEGER NOT NULL, shard INTEGER NOT NULL, watermark INTEGER NOT NULL, seq INTEGER NOT NULL, facts INTEGER NOT NULL)`);
      state.storage.sql.exec("INSERT INTO meta (id, graph, partitions, shards, shard, watermark, seq, facts) VALUES (1, ?, ?, ?, ?, 125, 3, 7)", graph, partitions, shards, shards - 1);
    });
    await evictDurableObject(root);
    await evictDurableObject(shard);
    return { root, shard };
  }

  it("keeps its layout, as the first of the graph's, and its shards' reports", async () => {
    const graph = `old${Date.now().toString(36)}-p8-s2`;
    const { root, shard } = await asIn01(graph, 8, 2);
    expect(await root.layout({ graph })).toMatchObject({
      version: 1, eras: [{ version: 1, from: 0, count: 8, since: 0 }], shards: [{ depth: 1, prefix: 0 }, { depth: 1, prefix: 1 }], firstDepth: 1,
    });
    const s = await root.status();
    expect(s).toMatchObject({ watermark: 123, shardWatermarks: { "0": 130, "1": 129 }, indexed: { facts: 11 } });
    expect(await shard.status()).toMatchObject({ shard: 1, depth: 1, layoutVersion: 1, watermark: 125, facts: 7 });
    // The old tables are gone, so the next start does not adopt again.
    await runInDurableObject(root, (_r: GraphRootDO, state) => {
      expect(state.storage.sql.exec("SELECT name FROM sqlite_master WHERE name IN ('layout', 'shards')").toArray()).toEqual([]);
    });
  });

  it("refuses writes with a reason when its shards are not a power of two", async () => {
    const graph = `old${Date.now().toString(36)}-p64`;
    const { root, shard } = await asIn01(graph, 64, 3);
    // In the object: workerd reports an RPC method's error as uncaught besides rejecting the call.
    await expect(runInDurableObject(root, (r: GraphRootDO) => r.layout({ graph }))).rejects.toThrow(/laid out by Poneglyph 0.1 with 3 index shards/);
    expect(await shard.status()).toMatchObject({ shard: -1 });
    await runInDurableObject(root, (_r: GraphRootDO, state) => {
      expect(state.storage.sql.exec("SELECT partitions, shards FROM layout").toArray()).toEqual([{ partitions: 64, shards: 3 }]);
    });
  });
});

describe("a partition", () => {
  it("keeps the layout it learned across a restart", async () => {
    const graph = await freshGraph("g", 2);
    await write(graph, [fact("app:task:1", "open")]);
    const grown = partitionLayout(await rootStub(testEnv, graph).resize({ graph, partitions: 3 }));
    const p1 = partitionStub(testEnv, graph, 1);
    await p1.claim({ graph, partition: 1, tokenHash: "0".repeat(32), layout: grown });
    await evictDurableObject(p1);
    expect((await p1.stats()).layoutVersion).toBe(2);
    await runInDurableObject(p1, (p: PartitionDO) => expect(readInternal(p, "known")).toEqual(grown));
  });
});
