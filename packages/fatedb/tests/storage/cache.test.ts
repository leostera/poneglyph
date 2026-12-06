import { describe, expect, it } from "vitest";
import { ByteLru } from "../../src/storage/segment.js";

describe("the segment caches", () => {
  it("evict the least recently used first, by bytes", () => {
    const lru = new ByteLru<string>(100);
    lru.set("a", "A", 40);
    lru.set("b", "B", 40);
    expect(lru.get("a")).toBe("A"); // now the most recently used
    lru.set("c", "C", 40); // 120 bytes: b goes
    expect(lru.get("b")).toBeUndefined();
    expect(lru.get("a")).toBe("A");
    expect(lru.get("c")).toBe("C");
    expect(lru.stats()).toEqual({ entries: 2, bytes: 80, evictions: 1 });
  });

  it("do not hold a value bigger than the whole cache", () => {
    const lru = new ByteLru<string>(100);
    lru.set("big", "X", 101);
    expect(lru.get("big")).toBeUndefined();
    expect(lru.stats().bytes).toBe(0);
  });

  it("count a key set twice once", () => {
    const lru = new ByteLru<string>(100);
    lru.set("a", "A", 60);
    lru.set("a", "A2", 30);
    expect(lru.get("a")).toBe("A2");
    expect(lru.stats()).toEqual({ entries: 1, bytes: 30, evictions: 0 });
  });
});
