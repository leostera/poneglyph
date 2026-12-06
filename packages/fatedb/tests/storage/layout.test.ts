// The layout's arithmetic (layout.ts): where tokens live as a graph grows, which epochs a shard
// that reads an older layout may cover, and which shard owns each bucket after any splits.
import { describe, expect, it } from "vitest";
import { BUCKETS } from "../../src/storage/facts.js";
import {
  capFor, earlierHomes, floorOf, halves, homeOf, initialLayout, MAX_DEPTH, ownerOf, owns, partitionCount, withEra, withSplit, type Layout,
} from "../../src/storage/layout.js";
import { growthTarget } from "../../src/storage/root.js";

/** A seeded xorshift32, so a failure names the seed that found it. */
function random(seed: number): () => number {
  let x = seed >>> 0 || 1;
  return () => {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    return x;
  };
}

describe("a token's home", () => {
  it("stays where it was or moves to a new partition as the count grows, never between old ones", () => {
    const next = random(7);
    for (let i = 0; i < 2_000; i++) {
      const seed = next();
      for (let n = 1; n < 80; n++) {
        const before = homeOf(seed, n), after = homeOf(seed, n + 1);
        expect(before).toBeLessThan(n);
        expect([before, n]).toContain(after);
      }
    }
  });

  it("spreads tokens over the partitions", () => {
    const next = random(11);
    const counts = new Array<number>(16).fill(0);
    for (let i = 0; i < 32_000; i++) {
      const h = homeOf(next(), 16);
      counts[h] = (counts[h] ?? 0) + 1;
    }
    for (const c of counts) expect(Math.abs(c - 2_000)).toBeLessThan(250);
  });

  it("is claimed from the homes of eras that ended within the token window", () => {
    let layout: Layout = initialLayout(2, 1, 0);
    layout = withEra(layout, 6, 60_000);
    layout = withEra(layout, 20, 120_000);
    expect(partitionCount(layout)).toBe(20);
    const next = random(3);
    for (let i = 0; i < 500; i++) {
      const seed = next();
      const home = homeOf(seed, 20);
      // Both changes are within the window: the token may be in either earlier home.
      const recent = earlierHomes(layout, seed, 130_000, 300_000);
      expect(recent).toEqual([...new Set([homeOf(seed, 2), homeOf(seed, 6)])].filter((p) => p !== home).sort((a, b) => a - b));
      // The first change is past the window: only the home under 6 partitions is asked.
      expect(earlierHomes(layout, seed, 400_000, 300_000)).toEqual(homeOf(seed, 6) === home ? [] : [homeOf(seed, 6)]);
      expect(earlierHomes(layout, seed, 1_000_000, 300_000)).toEqual([]);
    }
  });
});

describe("eras", () => {
  it("give each partition the epoch its era starts at, and hold a shard that reads an older layout below the first era it does not know", () => {
    let layout: Layout = initialLayout(4, 1, 0);
    layout = withEra(layout, 8, 1);
    layout = { ...layout, eras: layout.eras.map((e) => (e.version === 2 ? { ...e, since: 500 } : e)) };
    layout = withSplit(layout, { depth: 0, prefix: 0 });
    layout = withEra(layout, 16, 2);
    layout = { ...layout, eras: layout.eras.map((e) => (e.version === 4 ? { ...e, since: 700 } : e)) };
    expect([0, 3, 4, 7, 8, 15].map((p) => floorOf(layout, p))).toEqual([0, 0, 500, 500, 700, 700]);
    expect(capFor(layout, 1)).toBe(499);
    expect(capFor(layout, 2)).toBe(699);
    expect(capFor(layout, 3)).toBe(699); // version 3 was a split: it added no partitions
    expect(capFor(layout, 4)).toBe(Infinity);
  });

  it("only grow", () => {
    expect(() => withEra(initialLayout(4, 1, 0), 4, 0)).toThrow(RangeError);
  });
});

describe("shards", () => {
  it("own every bucket exactly once, after any splits", () => {
    const next = random(5);
    for (let run = 0; run < 200; run++) {
      let layout: Layout = initialLayout(4, 2 ** (next() % 3), 0);
      for (let s = 0; s < 12; s++) {
        const splittable = layout.shards.filter((l) => l.depth < MAX_DEPTH);
        if (splittable.length === 0) break;
        const target = splittable[next() % splittable.length];
        if (target === undefined) break;
        layout = withSplit(layout, target);
        for (let b = 0; b < BUCKETS; b++) {
          expect(layout.shards.filter((l) => owns(l, b))).toHaveLength(1);
          expect(owns(ownerOf(layout, b), b)).toBe(true);
        }
        expect(new Set(layout.shards.map((l) => l.prefix)).size).toBe(layout.shards.length);
      }
    }
  });

  it("split into a half that keeps the object and one that is new", () => {
    expect(halves({ depth: 2, prefix: 1 })).toEqual([{ depth: 3, prefix: 1 }, { depth: 3, prefix: 5 }]);
    expect(() => withSplit(initialLayout(1, BUCKETS, 0), { depth: MAX_DEPTH, prefix: 0 })).toThrow(RangeError);
    expect(() => initialLayout(1, 3, 0)).toThrow(RangeError);
  });
});

describe("growing", () => {
  it("waits until the calls outgrow the partitions or they refuse calls, then at least doubles", () => {
    const at = (partitions: number, callsPerSecond: number | null, overloaded = false) => growthTarget({ partitions, callsPerSecond, overloaded, growAboveCalls: 300 });
    expect(at(16, 4_000)).toBeNull();
    expect(at(16, 4_900)).toBe(33); // enough for 150 calls a second each
    expect(at(16, 5_000)).toBe(34);
    expect(at(16, 1_000, true)).toBe(32);
    expect(at(16, null, true)).toBe(32);
    expect(at(16, 100_000)).toBe(512);
    expect(at(512, 1_000_000)).toBeNull();
  });
});
