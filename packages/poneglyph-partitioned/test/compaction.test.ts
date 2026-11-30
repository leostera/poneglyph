import { describe, expect, it } from "vitest";
import type { SegmentRef } from "../src/segment.ts";
import { compactionRun, tierOf } from "../src/shard.ts";

const ref = (facts: number, maxEpoch = 10): SegmentRef => ({ name: `s${Math.random()}`, facts, bytes: 0, headerBytes: 0, minEpoch: 1, maxEpoch });

describe("size-tiered compaction", () => {
  it("puts segments in tiers four times apart", () => {
    expect([1, 1_999, 2_000, 7_999, 8_000, 31_999, 32_000].map(tierOf)).toEqual([0, 0, 1, 1, 2, 2, 3]);
  });

  it("merges the newest four of a tier in a row", () => {
    expect(compactionRun([ref(9_000), ref(100), ref(200), ref(300), ref(400)], 10)).toEqual({ start: 1, end: 5 });
    expect(compactionRun([ref(100), ref(200), ref(300)], 10)).toBeNull();
    expect(compactionRun([ref(3_000), ref(3_000), ref(3_000), ref(3_000), ref(100)], 10)).toEqual({ start: 0, end: 4 });
  });

  it("never merges a segment holding writes above the graph's watermark", () => {
    expect(compactionRun([ref(100), ref(100), ref(100), ref(100, 11)], 10)).toBeNull();
    expect(compactionRun([ref(100), ref(100), ref(100), ref(100), ref(100, 11)], 10)).toEqual({ start: 0, end: 4 });
  });

  it("keeps a merge under what a shard can hold", () => {
    expect(compactionRun([ref(40_000), ref(40_000), ref(40_000), ref(40_000)], 10)).toBeNull();
  });
});
