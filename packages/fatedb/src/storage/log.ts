// The graph's log: every transaction a partition acknowledged, in the partition's order. Facts
// are the durable truth; the index is a projection of this log and could be rebuilt from it.
//
// A partition keeps its newest transactions in SQLite rows. Before it deletes rows that the index
// holds and the token window has passed, it writes them to R2 as one immutable chunk, keyed by the
// first row's number. A partition's chunks never overlap: the next one starts after the last row
// the previous one held, which the partition stores only once the PUT has succeeded, and a retry
// after a crash writes the same key again with at least the same rows. So a partition's chunks,
// then the rows it still holds, are its whole log, each transaction once.

import { partitionStub, rootStub, type LogRow, type LogRows, type StorageEnv } from "./environment.js";
import { partitionCount } from "./layout.js";
import type { StoredTx } from "./facts.js";
import { compareKeys } from "./keys.js";

/** Bytes of row batches one chunk holds, at most (one row is up to 1.5 MB, and always fits). */
export const MAX_CHUNK_BYTES = 8 * 2 ** 20;
/** Rows a reader asks a partition for at once. */
const ROWS_PER_PAGE = 64;

export type { LogRow, LogRows } from "./environment.js";
export type LogChunk = Readonly<{ graph: string; partition: number; first: number; last: number; txs: readonly StoredTx[] }>;

export function logPrefix(graph: string, partition: number): string {
  return `graphs/${graph}/log/${partition}/`;
}

export function logKey(graph: string, partition: number, first: number): string {
  return `${logPrefix(graph, partition)}${String(first).padStart(12, "0")}.json`;
}

/**
 * Writes rows `first` to `last` as one chunk. `batches` are the rows' stored JSON arrays of
 * transactions, in row order: they are joined as text, never parsed.
 */
export async function writeLogChunk(
  bucket: R2Bucket,
  input: Readonly<{ graph: string; partition: number; first: number; last: number; batches: readonly string[] }>,
): Promise<void> {
  const txs = input.batches.map((batch) => batch.slice(1, -1)).filter((inner) => inner.length > 0).join(",");
  const body = `{"graph":${JSON.stringify(input.graph)},"partition":${input.partition},"first":${input.first},"last":${input.last},"txs":[${txs}]}`;
  await bucket.put(logKey(input.graph, input.partition, input.first), body, { httpMetadata: { contentType: "application/json" } });
}

function isLogChunk(input: unknown): input is LogChunk {
  if (typeof input !== "object" || input === null) return false;
  const g = "graph" in input ? input.graph : undefined;
  const p = "partition" in input ? input.partition : undefined;
  const f = "first" in input ? input.first : undefined;
  const l = "last" in input ? input.last : undefined;
  const t = "txs" in input ? input.txs : undefined;
  return typeof g === "string"
    && typeof p === "number" && Number.isSafeInteger(p)
    && typeof f === "number" && Number.isSafeInteger(f) && f >= 1
    && typeof l === "number" && Number.isSafeInteger(l) && l >= f
    && Array.isArray(t);
}

function parseLogChunk(input: unknown, key: string): LogChunk {
  if (!isLogChunk(input)) throw new Error(`log chunk ${key} has invalid fields`);
  return input;
}

export type IndexedLogChunk = Readonly<{ key: string; chunk: LogChunk }>;

/**
 * Lists and reads archived chunks for one partition whose keys are strictly greater than
 * `afterChunkKey` (empty string reads from the first chunk), bounded to at most `maxChunks`.
 */
export async function readLogChunksAfter(
  bucket: R2Bucket,
  graph: string,
  partition: number,
  afterChunkKey: string,
  maxChunks = 8,
): Promise<Readonly<{ chunks: readonly IndexedLogChunk[]; more: boolean }>> {
  const chunks: IndexedLogChunk[] = [];
  let cursor: string | undefined;
  let more = false;
  do {
    const listing = await bucket.list({
      prefix: logPrefix(graph, partition),
      ...(afterChunkKey === "" ? {} : { startAfter: afterChunkKey }),
      ...(cursor === undefined ? {} : { cursor }),
    });
    for (const object of listing.objects) {
      if (chunks.length >= maxChunks) {
        more = true;
        return { chunks, more };
      }
      const body = await bucket.get(object.key);
      if (body === null) throw new Error(`log chunk ${object.key} is missing`);
      chunks.push({ key: object.key, chunk: parseLogChunk(await body.json(), object.key) });
    }
    cursor = listing.truncated ? listing.cursor : undefined;
  } while (cursor !== undefined);
  return { chunks, more };
}

/** A partition's chunks, oldest first. Keys hold zero-padded row numbers, so R2's order is theirs. */
async function* chunksOf(bucket: R2Bucket, graph: string, partition: number, after: number): AsyncGenerator<LogChunk> {
  let cursor: string | undefined;
  do {
    const listing = await bucket.list({ prefix: logPrefix(graph, partition), startAfter: logKey(graph, partition, after), ...(cursor === undefined ? {} : { cursor }) });
    for (const object of listing.objects) {
      const body = await bucket.get(object.key);
      if (body === null) throw new Error(`log chunk ${object.key} is missing`);
      yield parseLogChunk(await body.json(), object.key);
    }
    cursor = listing.truncated ? listing.cursor : undefined;
  } while (cursor !== undefined);
}

/** One partition's whole log: its chunks, then the rows it still holds, checked to meet without gaps or overlaps. */
export async function readPartitionLog(env: StorageEnv, graph: string, partition: number): Promise<StoredTx[]> {
  const txs: StoredTx[] = [];
  let last = 0;
  const stub = partitionStub(env, graph, partition);
  for (;;) {
    // Chunks first: the partition may archive and delete rows while this reads, and then the rows
    // past `last` are in chunks this listing has not seen yet.
    for await (const chunk of chunksOf(env.INDEX, graph, partition, last)) {
      if (chunk.first !== last + 1) throw new Error(`log of ${graph} partition ${partition} has a gap or overlap at row ${last + 1}`);
      txs.push(...chunk.txs);
      last = chunk.last;
    }
    let after = last, caughtUp = true;
    for (;;) {
      const page: LogRows = await stub.logRows({ after, limit: ROWS_PER_PAGE });
      const next = page.rows[0]?.seq;
      if (next === undefined ? page.archived > after : next !== after + 1) {
        if (page.archived <= after) throw new Error(`log of ${graph} partition ${partition} has a gap after row ${after}`);
        caughtUp = false; // rows this read needs were archived and deleted meanwhile: read the new chunks
        break;
      }
      for (const row of page.rows) {
        if (row.seq !== after + 1) throw new Error(`log of ${graph} partition ${partition} has a gap after row ${after}`);
        txs.push(...row.txs);
        after = row.seq;
      }
      if (page.rows.length < ROWS_PER_PAGE) break;
    }
    if (caughtUp) return txs;
    txs.length = 0;
    last = 0;
  }
}

/** The graph's whole log, in key order: what the index is a projection of. */
export async function readLog(env: StorageEnv, graph: string): Promise<StoredTx[]> {
  const partitions = partitionCount(await rootStub(env, graph).layout({ graph }));
  const all = (await Promise.all(Array.from({ length: partitions }, (_, p) => readPartitionLog(env, graph, p)))).flat();
  return all.sort((a, b) => compareKeys(a.key, b.key));
}
