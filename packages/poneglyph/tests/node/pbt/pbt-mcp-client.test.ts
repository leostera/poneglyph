// Property-based tests (Round 9):
// - Agents SDK MCP server (`handleMcp`) fuzz resistance against hostile HTTP/JSON-RPC inputs
// - `normalizeCode` properties across Markdown code fences and async arrow functions
// - `createDatabase` client wire serialization & response parsing across all 11 FactValueInput types

import fc from "fast-check";
import { describe, expect, test } from "vitest";
import { createDatabase } from "../../../src/client.js";
import type { FactInput } from "../../../src/index.js";
import type { FactValueInput } from "../../../src/domain/fact-value.js";
import { handleMcp, normalizeCode, type RunResult } from "../../../src/server/mcp.js";

const mockCtx: ExecutionContext = Object.assign({
  waitUntil() {},
  passThroughOnException() {},
  props: {},
});

const okRunner = async (code: string): Promise<RunResult> => ({ ok: true, result: { len: code.length }, logs: [] });

describe("PBT Round 9: Agents SDK MCP fuzzing, normalizeCode & client wire codec", () => {
  test("handleMcp (Cloudflare Agents SDK) never throws uncaught exceptions or returns 500 on arbitrary hostile requests", async () => {
    const arbMethod = fc.constantFrom("GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS");
    const arbAccept = fc.constantFrom(
      "application/json, text/event-stream",
      "application/json",
      "text/plain",
      "*/*",
      "",
    );
    const arbBody = fc.oneof(
      fc.string({ maxLength: 200 }),
      fc.constantFrom(
        "",
        "not-json",
        "[]",
        "null",
        "{}",
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "execute", arguments: {} } }),
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "execute", arguments: { code: "   " } } }),
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "unknown", arguments: { code: "1" } } }),
        JSON.stringify({ jsonrpc: "2.0", id: "str-id", method: "nonexistent" }),
      ),
    );

    await fc.assert(
      fc.asyncProperty(arbMethod, arbAccept, arbBody, async (method, accept, body) => {
        const headers = new Headers();
        if (accept) headers.set("accept", accept);
        if (method === "POST") headers.set("content-type", "application/json");
        const init: RequestInit = method === "GET" ? { method, headers } : { method, headers, body };
        const req = new Request("https://poneglyph.test/mcp", init);
        const res = await handleMcp(req, {}, mockCtx, okRunner, "0.6.0");
        expect(res.status).toBeGreaterThanOrEqual(200);
        expect(res.status).toBeLessThan(500);
      }),
      { numRuns: 150 },
    );
  });

  test("normalizeCode strips markdown fences idempotently and wraps async arrow functions cleanly", () => {
    const arbLang = fc.constantFrom("", "js", "ts", "typescript", "javascript");
    const arbBody = fc.stringMatching(/^[a-zA-Z0-9_ ()=.;'"+\-]{1,40}$/).map((s) => s.trim()).filter((s) => s.length > 0 && !s.startsWith("async"));

    fc.assert(
      fc.property(arbLang, arbBody, (lang, body) => {
        // Plain body unchanged
        expect(normalizeCode(`  ${body}  `)).toBe(body);
        // Fenced body unwrapped to exact inner body
        expect(normalizeCode(`\`\`\`${lang}\n${body}\n\`\`\``)).toBe(body);
        // Async arrow function wrapped in IIFE
        const arrow = `async () => { ${body}; }`;
        expect(normalizeCode(arrow)).toBe(`return await (${arrow})();`);
        // Fenced async arrow function both unwrapped and wrapped
        expect(normalizeCode(`\`\`\`${lang}\n${arrow}\n\`\`\``)).toBe(`return await (${arrow})();`);
      }),
      { numRuns: 300 },
    );
  });

  test("createDatabase client serializes every FactValueInput (including bigint, Date, Uint8Array, nested lists/maps) cleanly to JSON", async () => {
    const arbScalar: fc.Arbitrary<FactValueInput> = fc.oneof(
      fc.constant({ type: "null" as const }),
      fc.string({ maxLength: 24 }).map((value) => ({ type: "text" as const, value })),
      fc.bigInt({ min: -(10n ** 25n), max: 10n ** 25n }).map((value) => ({ type: "number" as const, value })),
      fc.constantFrom("-12.50", "0", "3.14159", 1.5).map((value) => ({ type: "decimal" as const, value })),
      fc.boolean().map((value) => ({ type: "boolean" as const, value })),
      fc.uint8Array({ maxLength: 12 }).map((value) => ({ type: "bytes" as const, value })),
      fc.constant({ type: "reference" as const, value: "app:entity:1" }),
      fc.integer({ min: Date.parse("1970-01-01T00:00:00.000Z"), max: Date.parse("2099-12-31T23:59:59.000Z") })
        .map((ms) => ({ type: "date_time" as const, value: new Date(ms) })),
      fc.integer({ min: Date.parse("1970-01-01T00:00:00.000Z"), max: Date.parse("2099-12-31T00:00:00.000Z") })
        .map((ms) => ({ type: "date" as const, value: new Date(ms) })),
    );

    const arbValue: fc.Arbitrary<FactValueInput> = fc.oneof(
      arbScalar,
      fc.array(arbScalar, { maxLength: 3 }).map((value) => ({ type: "list" as const, value })),
      fc.dictionary(fc.stringMatching(/^[a-z]{1,6}$/), arbScalar, { maxKeys: 3 }).map((value) => ({ type: "map" as const, value })),
    );

    await fc.assert(
      fc.asyncProperty(fc.array(arbValue, { minLength: 1, maxLength: 4 }), async (values) => {
        const captured: { body: { readToken: string; facts: { value: { type: string } }[] } | null } = { body: null };
        const db = createDatabase({
          url: "https://poneglyph.internal",
          graphId: "pbt-wire",
          fetch: async (_input, init) => {
            const parsed: { readToken: string; facts: { value: { type: string } }[] } = JSON.parse(String(init?.body ?? "{}"));
            captured.body = parsed;
            return Response.json({
              txId: "urn:poneglyph:tx:1",
              key: { ts: 65_536, partition: 0, offset: 0 },
              replayed: false,
              readToken: parsed.readToken,
            });
          },
        });
        const facts: FactInput[] = values.map((value, i) => ({
          source: "app:src",
          entity: `app:e:${i}`,
          field: "app:val",
          value,
        }));
        const res = await db.transact(facts);
        expect(res.ok).toBe(true);
        expect(captured.body).not.toBeNull();
        if (captured.body === null) throw new Error("expected capturedBody");
        const wireFacts = captured.body.facts;
        expect(wireFacts.length).toBe(values.length);
        for (let i = 0; i < values.length; i++) {
          expect(wireFacts[i]?.value.type).toBe(values[i]?.type);
        }
      }),
      { numRuns: 150 },
    );
  });
});
