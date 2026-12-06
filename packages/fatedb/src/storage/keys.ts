// Keys, epochs, and how writes and reads move a read token (RFD0008, specs/partitioned-writes.ts).
//
// A key is (ts, partition, offset). `ts` is a hybrid logical clock packed in one number:
// epoch × 2^16 + counter, where an epoch is a 50 ms slot of the partition's wall clock and the
// counter orders dependent writes inside one slot. Keys order every transaction of a graph.

import { parseReadToken, type ReadTokenState } from "../domain/read-token.js";
import { rejected, type ParseResult } from "../domain/result.js";

export const EPOCH_MS = 50;
export const COUNTER = 65_536;

export type Ts = number;

export function epochOf(ts: Ts): number {
  return Math.floor(ts / COUNTER);
}

export function firstTsOf(epoch: number): Ts {
  return epoch * COUNTER;
}

/** The highest ts in an epoch: a reader at watermark w has seen everything up to lastTsOf(w). */
export function lastTsOf(epoch: number): Ts {
  return epoch * COUNTER + (COUNTER - 1);
}

export function wallEpoch(nowMs: number): number {
  return Math.floor(nowMs / EPOCH_MS);
}

export function epochEndMs(epoch: number): number {
  return (epoch + 1) * EPOCH_MS;
}

export type Key = Readonly<{ ts: Ts; partition: number; offset: number }>;

export function compareKeys(a: Key, b: Key): number {
  return a.ts - b.ts || a.partition - b.partition || a.offset - b.offset;
}

/**
 * The ts a partition stamps a write with: not below its last stamp (offsets then order its writes),
 * not below its clock, after what the caller has seen (rule dependentWritesAfter), and after the
 * last epoch it handed off as closed (rule closedEpochsStayClosed).
 */
export function stampTs(input: Readonly<{ lastTs: Ts; nowMs: number; after: Ts; closedEpoch: number }>): Ts {
  return Math.max(input.lastTs, firstTsOf(wallEpoch(input.nowMs)), input.after + 1, firstTsOf(input.closedEpoch + 1));
}

/**
 * A read token sent to a graph of `partitionCount` partitions: well formed, and naming only its
 * partitions. A token from another graph, or from before a resize, is refused, not trusted.
 */
export function decodeToken(input: unknown, partitionCount: number): ParseResult<ReadTokenState> {
  const token = parseReadToken(input);
  if (!token.ok) return token;
  if (token.value.partitions.some((p) => p >= partitionCount)) return rejected("readToken", "read token names partitions this graph does not have");
  return token;
}

/** After a write at `key`: the session has seen it, and its partition holds a write of the session above any watermark read. */
export function afterWrite(token: ReadTokenState, key: Key): ReadTokenState {
  const partitions = token.partitions.includes(key.partition) ? token.partitions : [...token.partitions, key.partition].sort((x, y) => x - y);
  return Object.freeze({ session: token.session, after: Math.max(token.after, key.ts), watermark: token.watermark, partitions: Object.freeze(partitions) });
}

/**
 * After a read at `watermark`: the session has seen everything up to it, reads at it or later from
 * now on, and keeps only the partitions still holding its writes above it. The watermark is the
 * read's own. Below the token's, it is a graph that went back, as a deleted and recreated one does,
 * and the token follows the graph.
 */
export function afterRead(token: ReadTokenState, watermark: number, stillAbove: readonly number[]): ReadTokenState {
  return Object.freeze({
    session: token.session,
    after: Math.max(token.after, lastTsOf(watermark)),
    watermark,
    partitions: Object.freeze(token.partitions.filter((p) => stillAbove.includes(p))),
  });
}

/**
 * After another session's write at `key` was replayed to this one, once the watermark had covered
 * it: the session has seen the write and reads at `watermark` or later. The write's partition holds
 * none of this session's writes, so the token does not name it.
 */
export function afterReplay(token: ReadTokenState, key: Key, watermark: number): ReadTokenState {
  return Object.freeze({ session: token.session, after: Math.max(token.after, key.ts), watermark: Math.max(token.watermark, watermark), partitions: token.partitions });
}

/** FNV-1a, for routing a client request token to a partition and a field to an index bucket. */
export function hash32(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}
