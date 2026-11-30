// Keys, epochs and the read-your-writes token of RFD0008 (specs/partitioned-writes.ts).
//
// A key is (ts, partition, offset). `ts` is a hybrid logical clock packed in one number:
// epoch × 2^16 + counter, where an epoch is a 50 ms slot of the partition's wall clock and the
// counter orders dependent writes inside one slot. Keys order every transaction of a graph.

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

/** What the SDK carries between calls so a caller always reads its own writes. */
export type RywToken = Readonly<{
  session: string;
  /** The highest ts the session has seen: its own writes, and the watermarks it has read at. */
  after: Ts;
  /** The partitions holding the session's writes above the last watermark it read. */
  partitions: readonly number[];
}>;

const TOKEN_PREFIX = "rw1.";
const SESSION = /^[A-Za-z0-9_-]{8,64}$/;

export function newToken(session: string): RywToken {
  return Object.freeze({ session, after: 0, partitions: Object.freeze([]) });
}

export function encodeToken(token: RywToken): string {
  const json = JSON.stringify({ s: token.session, a: token.after, p: token.partitions });
  return TOKEN_PREFIX + btoa(json).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export type TokenParse = Readonly<{ ok: true; token: RywToken }> | Readonly<{ ok: false; error: string }>;

export function decodeToken(input: unknown, partitionCount: number): TokenParse {
  if (typeof input !== "string" || !input.startsWith(TOKEN_PREFIX) || input.length > 4_096) return { ok: false, error: "token is not a read-your-writes token" };
  let raw: unknown;
  try {
    const b64 = input.slice(TOKEN_PREFIX.length).replaceAll("-", "+").replaceAll("_", "/");
    raw = JSON.parse(atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4)));
  } catch {
    return { ok: false, error: "token is not valid base64url JSON" };
  }
  if (typeof raw !== "object" || raw === null) return { ok: false, error: "token is not an object" };
  const { s, a, p } = raw as Record<string, unknown>;
  if (typeof s !== "string" || !SESSION.test(s)) return { ok: false, error: "token session is invalid" };
  if (typeof a !== "number" || !Number.isSafeInteger(a) || a < 0) return { ok: false, error: "token clock is invalid" };
  if (!Array.isArray(p) || p.length > partitionCount || !p.every((n) => Number.isSafeInteger(n) && n >= 0 && n < partitionCount)) {
    return { ok: false, error: "token partitions are invalid" };
  }
  return { ok: true, token: Object.freeze({ session: s, after: a, partitions: Object.freeze([...new Set(p as number[])].sort((x, y) => x - y)) }) };
}

export function afterWrite(token: RywToken, key: Key): RywToken {
  const partitions = token.partitions.includes(key.partition) ? token.partitions : [...token.partitions, key.partition].sort((x, y) => x - y);
  return Object.freeze({ session: token.session, after: Math.max(token.after, key.ts), partitions: Object.freeze(partitions) });
}

/** After a read at `watermark`: the session has seen everything up to it, and keeps only the partitions still holding its writes above it. */
export function afterRead(token: RywToken, watermark: number, stillAbove: readonly number[]): RywToken {
  return Object.freeze({
    session: token.session,
    after: Math.max(token.after, lastTsOf(watermark)),
    partitions: Object.freeze(token.partitions.filter((p) => stillAbove.includes(p))),
  });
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
