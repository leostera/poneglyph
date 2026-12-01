// The graph's log: once partitions have archived and trimmed their rows, it still holds every
// acknowledged transaction, once each, in key order. Facts are the durable truth; the index is
// a projection of this log.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { StorageEnv } from "../../src/storage/environment.js";
import { compareKeys, epochOf } from "../../src/storage/keys.js";
import { logPrefix, readLog } from "../../src/storage/log.js";
import { status, transact, type TransactReceipt } from "../../src/storage/operations.js";
import type { PartitionDO } from "../../src/storage/partition.js";
import { freshGraph as makeGraph } from "./support/graphs.js";

const testEnv = env as unknown as StorageEnv;
const freshGraph = (partitions: number) => makeGraph("l", partitions);

const fact = (entity: string, value: string) => ({
  source: "test:source", entity, field: "test:status", value: { type: "text", value }, retraction: false,
});

async function waitForWatermark(graph: string, epoch: number, timeoutMs = 15_000): Promise<void> {
  const started = Date.now();
  while ((await status(testEnv, graph)).root.watermark < epoch) {
    if (Date.now() - started > timeoutMs) throw new Error(`the watermark did not reach ${epoch}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

const partitionOf = (graph: string, p: number) => testEnv.PARTITIONS.get(testEnv.PARTITIONS.idFromName(`${graph}/partition/${p}`));

/** Archives and trims a partition's rows as if the token window were over, once it knows the index holds `epoch`. */
async function archive(graph: string, p: number, epoch: number): Promise<void> {
  const stub = partitionOf(graph, p);
  const started = Date.now();
  while ((await stub.stats()).indexed < epoch) {
    if (Date.now() - started > 15_000) throw new Error(`partition ${p} did not learn the watermark`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  // One trim runs at a time: one the root's watermark started may be running, with the real clock.
  for (let attempt = 0; (await stub.stats()).rows > 0; attempt++) {
    if (attempt === 10) throw new Error(`partition ${p} kept its rows`);
    await runInDurableObject(stub, (partition: PartitionDO) =>
      (partition as unknown as { trim(now: number): Promise<void> }).trim(Date.now() + 10 * 60_000));
  }
}

describe("the graph's log", () => {
  it("holds every acknowledged transaction once, in key order, after partitions archive and trim their rows", async () => {
    const graph = await freshGraph(2);
    const receipts: TransactReceipt[] = [];
    for (let i = 0; i < 24; i++) receipts.push(await transact(testEnv, graph, { facts: [fact(`app:task:${i}`, "open")] }));
    const last = Math.max(...receipts.map((r) => epochOf(r.key.ts)));
    await waitForWatermark(graph, last);
    for (const p of [0, 1]) await archive(graph, p, last);

    for (const p of [0, 1]) {
      const stats = await partitionOf(graph, p).stats();
      expect(stats.rows).toBe(0);
      const wrote = receipts.some((r) => r.key.partition === p);
      expect(stats.archived > 0).toBe(wrote);
      const chunks = await testEnv.INDEX.list({ prefix: logPrefix(graph, p) });
      expect(chunks.objects.length > 0).toBe(wrote);
    }

    // Newer writes are still only in the partitions' rows: the log is the chunks, then the rows.
    for (let i = 24; i < 30; i++) receipts.push(await transact(testEnv, graph, { facts: [fact(`app:task:${i}`, "done")] }));
    const log = await readLog(testEnv, graph);
    const expected = [...receipts].sort((a, b) => compareKeys(a.key, b.key));
    expect(log.map((tx) => tx.txId)).toEqual(expected.map((r) => r.txId));
    expect(log.map((tx) => tx.facts[0]?.entity)).toEqual(expected.map((r) => `app:task:${receipts.indexOf(r)}`));
  });

  it("archives each row once, however often the partition trims", async () => {
    const graph = await freshGraph(1);
    const first = await transact(testEnv, graph, { facts: [fact("app:task:1", "open")] });
    await waitForWatermark(graph, epochOf(first.key.ts));
    await archive(graph, 0, epochOf(first.key.ts));
    const second = await transact(testEnv, graph, { facts: [fact("app:task:2", "open")] });
    await waitForWatermark(graph, epochOf(second.key.ts));
    await archive(graph, 0, epochOf(second.key.ts));
    await archive(graph, 0, epochOf(second.key.ts));

    const chunks = await testEnv.INDEX.list({ prefix: logPrefix(graph, 0) });
    expect(chunks.objects.map((o) => o.key.slice(logPrefix(graph, 0).length))).toEqual(["000000000001.json", "000000000002.json"]);
    expect((await readLog(testEnv, graph)).map((tx) => tx.txId)).toEqual([first.txId, second.txId]);
  });
});
