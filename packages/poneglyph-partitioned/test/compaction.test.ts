import { describe, expect, it } from "vitest";
import type { IndexedFact } from "../src/facts.ts";
import { avePrefix, eavPrefix, encodeSegment, filterMayHold, segmentMayHold, type SegmentHeader, type SegmentRef } from "../src/segment.ts";
import { compactionRun } from "../src/shard.ts";

const MiB = 2 ** 20;
// Sizes in bytes; compaction looks at bytes only.
const ref = (bytes: number, maxEpoch = 10): SegmentRef => ({ name: `s${Math.random()}`, facts: Math.ceil(bytes / 500), bytes, headerBytes: 0, minEpoch: 1, maxEpoch });

describe("compaction by size ratio", () => {
  it("merges the newest segments while each older one is under twice the newer ones", () => {
    expect(compactionRun([ref(9 * MiB), ref(100_000), ref(200_000), ref(300_000), ref(400_000)], 10)).toEqual({ start: 1, end: 5 });
    expect(compactionRun([ref(100_000), ref(200_000), ref(300_000)], 10)).toEqual({ start: 0, end: 3 });
    expect(compactionRun([ref(MiB), ref(MiB)], 10)).toEqual({ start: 0, end: 2 });
  });

  it("leaves a bucket whose sizes already double from newest to oldest", () => {
    expect(compactionRun([ref(8 * MiB), ref(4 * MiB), ref(2 * MiB), ref(MiB)], 10)).toBeNull();
    expect(compactionRun([ref(5 * MiB)], 10)).toBeNull();
    expect(compactionRun([], 10)).toBeNull();
  });

  it("settles older runs too, not only the newest", () => {
    // The newest segment is alone, but the two before it are close in size.
    expect(compactionRun([ref(12 * MiB), ref(4 * MiB), ref(3 * MiB), ref(100_000)], 10)).toEqual({ start: 1, end: 3 });
  });

  it("converges: steady flushes leave about log2 of the bytes in segments, none above the cap", () => {
    let refs: SegmentRef[] = [];
    for (let flush = 0; flush < 400; flush++) {
      refs.push(ref(100_000));
      for (let run = compactionRun(refs, 10); run !== null; run = compactionRun(refs, 10)) {
        const merged = ref(refs.slice(run.start, run.end).reduce((n, r) => n + r.bytes, 0));
        refs = [...refs.slice(0, run.start), merged, ...refs.slice(run.end)];
      }
    }
    expect(refs.reduce((n, r) => n + r.bytes, 0)).toBe(40_000_000);
    expect(refs.length).toBeLessThanOrEqual(10);
    expect(refs.every((r) => r.bytes <= 16 * MiB)).toBe(true);
  });

  it("never merges a segment holding writes above the graph's watermark", () => {
    expect(compactionRun([ref(100_000), ref(100_000), ref(100_000, 11)], 10)).toEqual({ start: 0, end: 2 });
    expect(compactionRun([ref(100_000), ref(100_000, 11)], 10)).toBeNull();
  });

  it("keeps a merge within what a shard holds in memory", () => {
    expect(compactionRun([ref(10 * MiB), ref(10 * MiB)], 10)).toBeNull();
    expect(compactionRun([ref(6 * MiB), ref(6 * MiB), ref(6 * MiB)], 10)).toEqual({ start: 1, end: 3 });
  });
});

describe("segment filters", () => {
  const facts: IndexedFact[] = Array.from({ length: 5_000 }, (_, i) => ({
    ts: 1_000 + i, partition: 0, offset: i, index: 0, source: "s", entity: `e:${i}`, field: `f:${i % 3}`,
    value: i % 2 === 0 ? { type: "text", value: `v:${i % 97}` } : { type: "number", value: String(i % 89) }, retraction: false,
  }));
  const { bytes } = encodeSegment(facts, 99);
  const headerLength = Number(new TextDecoder().decode(bytes.subarray(0, 10)));
  const stored = JSON.parse(new TextDecoder().decode(bytes.subarray(10, 10 + headerLength))) as { filters: Record<"eav" | "ave", { bits: number; hashes: number; data: string }> };
  const decode = (f: { bits: number; hashes: number; data: string }) => ({ bits: f.bits, hashes: f.hashes, data: Uint8Array.from(atob(f.data), (c) => c.charCodeAt(0)) });
  const eav = decode(stored.filters.eav), ave = decode(stored.filters.ave);

  it("never rule out a key the segment holds", () => {
    for (const f of facts) expect(filterMayHold(eav, eavPrefix(f.field, f.entity))).toBe(true);
    for (const f of facts) {
      const dv = f.value.type === "number" ? { type: "integer" as const, value: f.value.value as string } : { type: "string" as const, value: f.value.value as string };
      expect(filterMayHold(ave, avePrefix(f.field, dv))).toBe(true);
    }
  });

  it("rule out most keys it does not hold", () => {
    let maybe = 0;
    for (let i = 0; i < 10_000; i++) if (filterMayHold(eav, eavPrefix("f:0", `absent:${i}`))) maybe++;
    expect(maybe / 10_000).toBeLessThan(0.03);
  });

  it("let a format 1 segment, which has none, be read for any key", () => {
    const old = { format: 1, watermark: 1, minEpoch: 1, maxEpoch: 1, facts: 0, eav: [], ave: [] } as SegmentHeader;
    expect(segmentMayHold(old, "eav", eavPrefix("f", "e"))).toBe(true);
  });
});
