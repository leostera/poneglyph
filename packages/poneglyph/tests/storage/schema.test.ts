// The schema a graph shows: exactly the (field, value tag) pairs some active fact holds, at the
// watermark plus the caller's own writes.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { FactValue } from "../../src/domain/fact-value.js";
import type { StorageEnv } from "../../src/storage/environment.js";
import { resolveActive, type IndexedFact } from "../../src/storage/facts.js";
import { epochOf } from "../../src/storage/keys.js";
import { schema, status, tagsOf, transact, type TransactReceipt } from "../../src/storage/operations.js";
import { schemaOf } from "../../src/storage/segment.js";
import { freshGraph as makeGraph } from "./support/graphs.js";

const testEnv = env as unknown as StorageEnv;
const freshGraph = () => makeGraph("s", 4);

const fact = (entity: string, field: string, value: FactValue, retraction = false) => ({ source: "test:source", entity, field, value, retraction });

async function waitForWatermark(graph: string, epoch: number, timeoutMs = 15_000): Promise<void> {
  const started = Date.now();
  while ((await status(testEnv, graph)).root.watermark < epoch) {
    if (Date.now() - started > timeoutMs) throw new Error(`the watermark did not reach ${epoch}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function write(graph: string, facts: unknown[], readToken?: string): Promise<TransactReceipt> {
  return transact(testEnv, graph, { facts, ...(readToken === undefined ? {} : { readToken }) });
}

describe("the graph's schema", () => {
  it("lists the fields and value tags of active facts, the caller's newer writes included", async () => {
    const graph = await freshGraph();
    const receipt = await write(graph, [
      fact("app:task:1", "app:task:title", { type: "text", value: "Ship it" }),
      fact("app:task:1", "app:task:owner", { type: "reference", value: "app:person:1" }),
      fact("app:task:2", "app:task:owner", { type: "text", value: "someone" }),
      fact("app:task:1", "app:task:points", { type: "number", value: "3" }),
    ]);
    const expected = [
      { field: "app:task:owner", valueTags: ["reference", "text"] },
      { field: "app:task:points", valueTags: ["number"] },
      { field: "app:task:title", valueTags: ["text"] },
    ];
    expect((await schema(testEnv, graph, { readToken: receipt.readToken })).fields).toEqual(expected);

    await waitForWatermark(graph, epochOf(receipt.key.ts));
    const indexed = await schema(testEnv, graph, {});
    expect(indexed.fields).toEqual(expected);
    expect(indexed.watermark).toBeGreaterThanOrEqual(epochOf(receipt.key.ts));
  });

  it("drops a value tag once its last active fact is retracted, before and after the index has the retraction", async () => {
    const graph = await freshGraph();
    const owner = (value: FactValue, retraction = false) => fact("app:task:1", "app:task:owner", value, retraction);
    const first = await write(graph, [owner({ type: "text", value: "someone" }), owner({ type: "reference", value: "app:person:1" })]);
    await waitForWatermark(graph, epochOf(first.key.ts));

    const retracted = await write(graph, [owner({ type: "text", value: "someone" }, true)], first.readToken);
    expect((await schema(testEnv, graph, { readToken: retracted.readToken })).fields).toEqual([{ field: "app:task:owner", valueTags: ["reference"] }]);
    await waitForWatermark(graph, epochOf(retracted.key.ts));
    expect((await schema(testEnv, graph, {})).fields).toEqual([{ field: "app:task:owner", valueTags: ["reference"] }]);

    const gone = await write(graph, [owner({ type: "reference", value: "app:person:1" }, true)], retracted.readToken);
    expect((await schema(testEnv, graph, { readToken: gone.readToken })).fields).toEqual([]);
    await waitForWatermark(graph, epochOf(gone.key.ts));
    expect((await schema(testEnv, graph, {})).fields).toEqual([]);
  });
});

describe("tag counts", () => {
  const counts = (asserted: number, retracted: number) => ({ asserted, retracted });

  it("show a tag active when a segment asserts more of it than later segments retract", () => {
    expect(tagsOf([{ text: counts(3, 0) }, { text: counts(0, 2) }])).toEqual({ active: new Set(["text"]), open: new Set() });
    expect(tagsOf([{ text: counts(0, 1) }, { text: counts(1, 0) }]).active).toEqual(new Set(["text"]));
  });

  it("leave a tag open when later retractions could end every assertion of it", () => {
    expect(tagsOf([{ text: counts(2, 0), number: counts(1, 0) }, { text: counts(0, 2) }])).toEqual({ active: new Set(["number"]), open: new Set(["text"]) });
  });

  it("never show a tag that no segment ends asserted", () => {
    expect(tagsOf([{ text: counts(0, 4) }])).toEqual({ active: new Set(), open: new Set() });
  });

  // Every history of up to five writes over three tuples of one field, cut into consecutive
  // segments every possible way: the counts never show an inactive tag, every active tag is
  // shown or left open, and deciding the open ones from the active facts gives exactly the tags
  // of the active facts.
  it("give exactly the tags of the active facts, for every short history in every segmentation", () => {
    const tuples: readonly Readonly<{ entity: string; value: FactValue }>[] = [
      { entity: "e:a", value: { type: "text", value: "a" } },
      { entity: "e:b", value: { type: "text", value: "b" } },
      { entity: "e:c", value: { type: "number", value: "1" } },
    ];
    const writes = tuples.flatMap((tuple) => [false, true].map((retraction) => ({ ...tuple, retraction })));
    let cases = 0;
    const check = (history: readonly (typeof writes)[number][]): void => {
      const facts: IndexedFact[] = history.map((w, ts) => ({ ts, partition: 0, offset: ts, index: 0, source: "test:source", entity: w.entity, field: "f", value: w.value, retraction: w.retraction }));
      const active = resolveActive(facts);
      const expected = new Set(active.map((f) => f.value.type));
      for (let cuts = 0; cuts < 1 << (facts.length - 1); cuts++) {
        const layers: IndexedFact[][] = [[]];
        facts.forEach((f, i) => {
          if (i > 0 && (cuts >> (i - 1)) & 1) layers.push([]);
          layers.at(-1)!.push(f);
        });
        const counted = tagsOf(layers.map((layer) => schemaOf(layer)["f"] ?? {}));
        for (const tag of counted.active) expect(expected.has(tag)).toBe(true);
        for (const tag of expected) expect(counted.active.has(tag) || counted.open.has(tag)).toBe(true);
        const decided = new Set([...counted.active, ...active.map((f) => f.value.type).filter((tag) => counted.open.has(tag))]);
        expect(decided).toEqual(expected);
        cases++;
      }
    };
    const extend = (history: (typeof writes)[number][]): void => {
      if (history.length > 0) check(history);
      if (history.length < 5) for (const w of writes) extend([...history, w]);
    };
    extend([]);
    expect(cases).toBe(135_726);
  });
});
