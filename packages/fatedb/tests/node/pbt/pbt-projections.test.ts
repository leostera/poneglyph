// Property-based tests (Round 4): projection R2 key path safety & injectivity,
// projection config parser validation & fuzz safety, and graph matcher semantics.

import fc from "fast-check";
import { describe, expect, test } from "vitest";
import {
  DEFAULT_R2_PREFIX, projectionEntityKey, projectionMatchesGraph,
} from "../../../src/domain/projection.js";
import { parseProjectionsConfig } from "../../../src/projection-config.js";

const arbSafeSeg = fc.stringMatching(/^[a-z][a-z0-9_-]{0,10}$/);
const arbGraphId = fc.stringMatching(/^[a-z](?:[a-z0-9-]{0,10}[a-z0-9])?$/);

describe("PBT Round 4: projections R2 keys, config validation & graph matching", () => {
  test("projectionEntityKey never produces path traversal, double slashes, or non-.json paths on arbitrary hostile inputs", () => {
    const arbPrefix = fc.oneof(
      fc.constant(""),
      fc.constant(DEFAULT_R2_PREFIX),
      fc.constantFrom("out/", "a/b/c/", "entities/v1/"),
    );
    const arbHostileEntity = fc.oneof(
      fc.string({ maxLength: 64 }),
      fc.constantFrom(
        "../../../etc/passwd",
        "ns:kind:../../evil",
        "ns:..:id",
        "https://example.com/a/b?x=1#y",
        "a:b:c:d:e",
        "single",
        "two:parts",
        ":::",
        "ns/slash:kind/slash:id/slash",
        "🏴‍☠️:crew:luffy",
      ),
    );

    fc.assert(
      fc.property(arbPrefix, arbGraphId, arbHostileEntity, (prefix, graph, entity) => {
        const key = projectionEntityKey(prefix, graph, entity);
        expect(key.startsWith(prefix)).toBe(true);
        expect(key.endsWith(".json")).toBe(true);
        // No empty path segments (double slashes) and no raw `..` segments!
        const segments = key.split("/");
        expect(segments.every((s) => s !== "..")).toBe(true);
        expect(key.includes("//")).toBe(false);
      }),
      { numRuns: 500 },
    );
  });

  test("projectionEntityKey is injective on well-formed 3-part ns:kind:id URIs", () => {
    const arbThreePart = fc.tuple(arbSafeSeg, arbSafeSeg, arbSafeSeg).map(([ns, kind, id]) => `${ns}:${kind}:${id}`);
    fc.assert(
      fc.property(arbGraphId, arbThreePart, arbThreePart, (graph, u1, u2) => {
        const k1 = projectionEntityKey(DEFAULT_R2_PREFIX, graph, u1);
        const k2 = projectionEntityKey(DEFAULT_R2_PREFIX, graph, u2);
        expect(k1 === k2).toBe(u1 === u2);
        // Matches entities/{ns}/{kind}/{id}.json exactly
        const [ns, kind, id] = u1.split(":");
        expect(k1).toBe(`${DEFAULT_R2_PREFIX}${ns}/${kind}/${id}.json`);
      }),
      { numRuns: 400 },
    );
  });

  test("parseProjectionsConfig validates valid configs with normalized bounds and rejects malformed configs cleanly", () => {
    const arbValidConfig = fc.record({
      name: fc.stringMatching(/^[a-z][a-z0-9-]{0,12}$/),
      graph: fc.oneof(fc.constant("*"), arbGraphId, fc.uniqueArray(arbGraphId, { minLength: 1, maxLength: 3 })),
      kind: fc.constantFrom("r2" as const, "worker" as const),
      maxEntities: fc.integer({ min: 1, max: 500 }),
      maxAttempts: fc.integer({ min: 1, max: 20 }),
      initialBackoffMs: fc.integer({ min: 100, max: 5_000 }),
      extraBackoffMs: fc.integer({ min: 0, max: 60_000 }),
      deadLetter: fc.boolean(),
      autoStart: fc.boolean(),
    });

    fc.assert(
      fc.property(arbValidConfig, (c) => {
        const raw = {
          [c.name]: {
            graph: c.graph,
            sink: c.kind === "r2"
              ? { kind: "r2" as const, bucket: "my-export" }
              : { kind: "worker" as const, worker: "my-sink", entrypoint: "SinkEntry" },
            batch: { maxEntities: c.maxEntities },
            retry: {
              maxAttempts: c.maxAttempts,
              initialBackoffMs: c.initialBackoffMs,
              maxBackoffMs: c.initialBackoffMs + c.extraBackoffMs,
            },
            deadLetter: c.deadLetter,
            autoStart: c.autoStart,
          },
        };
        const parsed = parseProjectionsConfig(raw);
        expect(parsed.configs.length).toBe(1);
        const cfg = parsed.configs[0];
        if (cfg === undefined) throw new Error("expected config");
        expect(cfg.name).toBe(c.name);
        expect(cfg.batch.maxEntities).toBe(c.maxEntities);
        expect(cfg.retry.maxAttempts).toBe(c.maxAttempts);
        expect(cfg.retry.maxBackoffMs).toBeGreaterThanOrEqual(cfg.retry.initialBackoffMs);
        expect(cfg.deadLetter).toBe(c.deadLetter);
        expect(cfg.autoStart).toBe(c.autoStart);
        if (cfg.sink.kind === "r2") {
          expect(cfg.sink.prefix).toBe(DEFAULT_R2_PREFIX);
        }

        // Graph matching law
        if (c.graph === "*") {
          expect(projectionMatchesGraph(cfg, "anything")).toBe(true);
        } else if (typeof c.graph === "string") {
          expect(projectionMatchesGraph(cfg, c.graph)).toBe(true);
          expect(projectionMatchesGraph(cfg, `${c.graph}-other`)).toBe(false);
        } else {
          for (const g of c.graph) expect(projectionMatchesGraph(cfg, g)).toBe(true);
          expect(projectionMatchesGraph(cfg, "unlisted-graph-xyz")).toBe(false);
        }
      }),
      { numRuns: 300 },
    );
  });

  test("parseProjectionsConfig never throws unexpected non-Error exceptions on arbitrary hostile inputs", () => {
    fc.assert(
      fc.property(fc.anything(), (x) => {
        try {
          const res = Reflect.apply(parseProjectionsConfig, undefined, [x]);
          expect(Array.isArray(res.configs)).toBe(true);
        } catch (error) {
          expect(error).toBeInstanceOf(Error);
        }
      }),
      { numRuns: 400 },
    );
  });
});
