import { describe, expect, it } from "vitest";
import { parseDatalogQuery } from "../../src/datalog/parser.js";
import { canonicalValue, lastWrites, resolveActive, type IndexedFact } from "../../src/storage/facts.js";
import { encodeReadToken, mergeReadTokens, newReadToken, parseReadToken } from "../../src/domain/read-token.js";
import { afterRead, afterReplay, afterWrite, COUNTER, decodeToken, epochOf, firstTsOf, lastTsOf, stampTs } from "../../src/storage/keys.js";

describe("stampTs", () => {
  const base = { lastTs: 0, nowMs: 1_000_000, after: 0, closedEpoch: 0 };

  it("stamps a write in its partition's current epoch", () => {
    expect(epochOf(stampTs(base))).toBe(20_000);
  });

  it("stamps a write after what its caller saw (rule dependentWritesAfter)", () => {
    const after = firstTsOf(20_000) + 7;
    expect(stampTs({ ...base, after })).toBe(after + 1);
    expect(epochOf(stampTs({ ...base, after: lastTsOf(20_005) }))).toBe(20_006);
  });

  it("stamps a write above the epoch the partition handed off as closed (rule closedEpochsStayClosed)", () => {
    // A partition that restarts with its clock behind must not write into a closed epoch.
    expect(epochOf(stampTs({ ...base, nowMs: 900_000, closedEpoch: 19_999 }))).toBe(20_000);
  });

  it("never goes below the partition's last stamp", () => {
    expect(stampTs({ ...base, lastTs: firstTsOf(20_010) + 3 })).toBe(firstTsOf(20_010) + 3);
  });
});

describe("read tokens", () => {
  it("round-trip", () => {
    const token = afterWrite(newReadToken("session-1234"), { ts: firstTsOf(5) + 2, partition: 3, offset: 9 });
    const decoded = decodeToken(encodeReadToken(token), 4);
    expect(decoded).toEqual({ ok: true, value: token });
  });

  it("refuse partitions the graph does not have, and malformed input", () => {
    const token = afterWrite(newReadToken("session-1234"), { ts: 1, partition: 7, offset: 0 });
    expect(decodeToken(encodeReadToken(token), 4).ok).toBe(false);
    expect(decodeToken("rw1.!!!", 4).ok).toBe(false);
    expect(decodeToken(42, 4).ok).toBe(false);
  });

  it("forget a partition once a read's watermark has passed its writes, and keep that watermark", () => {
    const token = afterWrite(afterWrite(newReadToken("session-1234"), { ts: firstTsOf(5), partition: 1, offset: 0 }), { ts: firstTsOf(9), partition: 2, offset: 0 });
    const read = afterRead(token, 6, [2]);
    expect(read.partitions).toEqual([2]);
    expect(read.after).toBe(Math.max(firstTsOf(9), lastTsOf(6)));
    expect(read.watermark).toBe(6);
    expect(afterWrite(read, { ts: firstTsOf(12), partition: 0, offset: 0 }).watermark).toBe(6);
  });

  it("follow a graph whose watermark went back, as a recreated one does", () => {
    expect(afterRead(afterRead(newReadToken("session-1234"), 40, []), 3, []).watermark).toBe(3);
  });

  it("after another session's write is replayed: have seen it, read at the watermark covering it, and name no new partition", () => {
    const token = afterWrite(newReadToken("session-1234"), { ts: firstTsOf(5), partition: 1, offset: 0 });
    const replayed = afterReplay(token, { ts: firstTsOf(9) + 1, partition: 3, offset: 4 }, 10);
    expect(replayed).toEqual({ session: "session-1234", after: firstTsOf(9) + 1, watermark: 10, partitions: [1] });
  });

  it("merge, for a client running calls at once, into one that has seen what both saw", () => {
    const base = newReadToken("session-1234");
    const wrote = afterWrite(base, { ts: firstTsOf(9), partition: 2, offset: 0 });
    const read = afterRead(afterWrite(base, { ts: firstTsOf(5), partition: 1, offset: 0 }), 6, []);
    const merged = mergeReadTokens(wrote, read);
    expect(merged).toEqual({ session: "session-1234", after: Math.max(firstTsOf(9), lastTsOf(6)), watermark: 6, partitions: [2] });
    expect(mergeReadTokens(wrote, afterWrite(base, { ts: 1, partition: 0, offset: 0 })).partitions).toEqual([0, 2]);
    expect(() => mergeReadTokens(wrote, newReadToken("session-5678"))).toThrow(RangeError);
  });

  it("are refused by the SDK's parser only when malformed, whatever the graph", () => {
    expect(parseReadToken(encodeReadToken(afterWrite(newReadToken("session-1234"), { ts: 1, partition: 300, offset: 0 }))).ok).toBe(true);
    expect(parseReadToken("rw2.e30").ok).toBe(false);
    expect(parseReadToken(`rw1.${btoa(JSON.stringify({ s: "session-1234", a: 0, p: [] }))}`).ok).toBe(false);
    expect(parseReadToken(`rw1.${"A".repeat(5_000)}`).ok).toBe(false);
  });
});

describe("resolveActive", () => {
  const fact = (ts: number, retraction: boolean, value = "a", partition = 0): IndexedFact => ({
    ts, partition, offset: 0, index: 0, source: "s:1", entity: "e:1", field: "f:1", value: { type: "text", value }, retraction,
  });

  it("keeps a tuple whose last write in key order asserts it", () => {
    expect(resolveActive([fact(2, false), fact(1, true)])).toHaveLength(1);
    expect(resolveActive([fact(1, false), fact(2, true)])).toHaveLength(0);
  });

  it("treats retracting an inactive tuple as nothing", () => {
    expect(resolveActive([fact(1, true)])).toHaveLength(0);
    expect(resolveActive([fact(1, true), fact(2, false)])).toHaveLength(1);
  });

  it("orders writes in the same ts by partition", () => {
    expect(resolveActive([fact(5, true, "a", 1), fact(5, false, "a", 0)])).toHaveLength(0);
  });

  it("keeps retractions when merging a run that does not start at the first segment", () => {
    expect(lastWrites([fact(1, false), fact(2, true)])).toEqual([fact(2, true)]);
  });

  it("treats maps with the same entries as one value", () => {
    const a = canonicalValue({ type: "map", value: { x: { type: "number", value: 1 }, y: { type: "null" } } } as never);
    const b = canonicalValue({ type: "map", value: { y: { type: "null" }, x: { type: "number", value: 1 } } } as never);
    expect(a).toBe(b);
  });
});

describe("the load generator's read-back query", () => {
  it("parses", () => {
    const parsed = parseDatalogQuery(`'bench:f:3'("bench:e:12", V)`);
    expect(parsed.ok).toBe(true);
  });

  it("COUNTER leaves room for dependent writes inside one epoch", () => {
    expect(COUNTER).toBeGreaterThanOrEqual(65_536);
  });
});
