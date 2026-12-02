// Property-based tests (Round 7):
// - HTTP request body reader (`readJsonBody`) byte-limit enforcement & fuzz safety
// - `handleGraphRequest` URL/method/body fuzzing (never crashes or leaks stack traces)
// - Console Access & CSRF guard (`isCrossSiteWrite`, `consoleConfig`, `authenticate`)
// - `poneglyph()` Cloudflare config builder validation & binding invariants

import fc from "fast-check";
import { describe, expect, test } from "vitest";
import { poneglyph } from "../../../src/cloudflare.js";
import { authenticate, consoleConfig, isCrossSiteWrite, isRefusal } from "../../../src/server/access.js";
import { handleGraphRequest, readJsonBody } from "../../../src/storage/http.js";
import type { StorageEnv } from "../../../src/storage/environment.js";

const stubEnv: StorageEnv = Object.assign({});

describe("PBT Round 7: HTTP routes, body limits, Access/CSRF & Cloudflare config builder", () => {
  test("readJsonBody strictly enforces byte limits (UTF-8 bytes, not UTF-16 chars) and never throws on arbitrary payloads", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 8, max: 512 }),
        fc.oneof(
          fc.json(),
          fc.string({ maxLength: 600 }),
          fc.string({ unit: "binary-ascii", maxLength: 300 }).map((s) => JSON.stringify(s + "🏴‍☠️".repeat(20))),
        ),
        async (limit, body) => {
          const byteLen = new TextEncoder().encode(body).byteLength;
          const req = new Request("https://poneglyph.test/v1/graphs/g/query", { method: "POST", body });
          const res = await readJsonBody(req, limit);
          if (byteLen > limit) {
            expect(res.ok).toBe(false);
            if (!res.ok) expect(res.status).toBe(413);
          } else {
            let validJson = false;
            let expected: unknown;
            try {
              expected = JSON.parse(body);
              validJson = true;
            } catch {
              validJson = false;
            }
            expect(res.ok).toBe(validJson);
            if (res.ok) expect(res.value).toEqual(expected);
            else expect(res.status).toBe(400);
          }
        },
      ),
      { numRuns: 300 },
    );
  });

  test("handleGraphRequest rejects malformed URLs, methods, percent-encoding, and non-object JSON cleanly without throwing or returning 500", async () => {
    const arbPath = fc.oneof(
      fc.constantFrom(
        "/v1/graphs/%ZZ/query",
        "/v1/graphs/..%2Fetc/transactions",
        "/v1/graphs/bad%00id/schema",
        "/v1/graphs/valid-graph/transactions",
        "/v1/graphs/valid-graph/query",
        "/v1/graphs/valid-graph/schema",
        "/v1/graphs/valid-graph/status",
        "/v1/graphs/valid-graph",
        "/v1/graphs/",
        "/unknown/path",
      ),
      fc.stringMatching(/^\/v1\/graphs\/[a-zA-Z0-9%._-]{1,20}(\/(transactions|query|schema|status|other))?$/),
    );
    const arbMethod = fc.constantFrom("GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS");
    const arbBody = fc.oneof(
      fc.constant(undefined),
      fc.constant(""),
      fc.constant("not json"),
      fc.constant("[]"),
      fc.constant("123"),
      fc.constant("null"),
      fc.constant('"str"'),
    );

    await fc.assert(
      fc.asyncProperty(arbPath, arbMethod, arbBody, async (path, method, body) => {
        const init: RequestInit = method === "GET" ? { method } : { method, ...(body === undefined ? {} : { body }) };
        const req = new Request(`https://poneglyph.test${path}`, init);
        const res = await handleGraphRequest(req, stubEnv);
        if (res === undefined) return;
        // Must never return 500 on malformed routing/methods/bodies
        expect(res.status).not.toBe(500);
        const text = await res.text();
        expect(text).not.toContain("TypeError");
        expect(text).not.toContain("SyntaxError");
      }),
      { numRuns: 300 },
    );
  });

  test("isCrossSiteWrite blocks every cross-site state-changing request while allowing GET/HEAD and same-origin writes", () => {
    const arbSafeMethod = fc.constantFrom("GET", "HEAD");
    const arbWriteMethod = fc.constantFrom("POST", "PUT", "DELETE", "PATCH");
    const arbSite = fc.constantFrom(null, "same-origin", "none", "same-site", "cross-site", "evil");
    const arbOrigin = fc.constantFrom(null, "https://console.example.com", "https://evil.example.com", "http://console.example.com", "null");

    fc.assert(
      fc.property(fc.oneof(arbSafeMethod, arbWriteMethod), arbSite, arbOrigin, (method, site, origin) => {
        const headers = new Headers();
        if (site !== null) headers.set("sec-fetch-site", site);
        if (origin !== null) headers.set("origin", origin);
        const req = new Request("https://console.example.com/api/graphs", { method, headers });
        const blocked = isCrossSiteWrite(req);

        if (method === "GET" || method === "HEAD") {
          expect(blocked).toBe(false);
        } else {
          const badSite = site !== null && site !== "same-origin" && site !== "none";
          const badOrigin = origin !== null && origin !== "https://console.example.com";
          expect(blocked).toBe(badSite || badOrigin);
        }
      }),
      { numRuns: 400 },
    );
  });

  test("consoleConfig and authenticate reject arbitrary malformed bindings & JWT headers without throwing", async () => {
    fc.assert(
      fc.property(fc.anything(), (raw) => {
        const cfg = consoleConfig(raw);
        if (cfg !== null) {
          expect(typeof cfg.hostname).toBe("string");
          expect(typeof cfg.teamDomain).toBe("string");
          expect(cfg.aud.length).toBe(64);
        }
      }),
      { numRuns: 400 },
    );

    const validCfg = consoleConfig({
      hostname: "db.example.com",
      teamDomain: "acme.cloudflareaccess.com",
      aud: "a".repeat(64),
      clientId: "console",
      name: "my-db",
      bucket: "my-db-index",
    });
    expect(validCfg).not.toBeNull();
    if (validCfg === null) throw new Error("expected valid consoleConfig");

    const noFetch: typeof fetch = async () => new Response(JSON.stringify({ keys: [] }), { status: 200 });

    await fc.assert(
      fc.asyncProperty(fc.oneof(fc.string({ maxLength: 200 }), fc.constantFrom("", "a.b", "a.b.c", "eyJhbGciOiJub25lIn0.e30.sig")), async (jwt) => {
        const headers = new Headers();
        // Strip CR/LF that Headers constructor itself forbids
        const cleanJwt = jwt.replace(/[\r\n]/g, "");
        headers.set("cf-access-jwt-assertion", cleanJwt);
        const req = new Request("https://db.example.com/api/instance", { headers });
        const res = await authenticate(req, validCfg, noFetch);
        expect(isRefusal(res)).toBe(true);
        if (isRefusal(res)) expect([401, 403]).toContain(res.status);
      }),
      { numRuns: 200 },
    );
  });

  test("poneglyph() Cloudflare config builder validates options and always emits consistent DO/R2/grant bindings", () => {
    const arbName = fc.stringMatching(/^[a-z][a-z0-9-]{2,20}[a-z0-9]$/);
    fc.assert(
      fc.property(
        arbName,
        fc.boolean(),
        (name, withProjection) => {
          const worker = poneglyph({
            name,
            entrypoint: "./index.ts",
            grants: { app: { "*": ["read", "write"] } },
            ...(withProjection
              ? {
                projections: {
                  export: { graph: "*", sink: { kind: "r2", bucket: `${name}-export` } },
                },
              }
              : {}),
          });
          expect(worker.name).toBe(name);
          expect(worker.env.INDEX).toEqual({ type: "r2", name: `${name}-index` });
          expect(worker.env.PARTITIONS).toEqual({ type: "durable-object", worker: name, exportName: "PartitionDO" });
          expect(worker.env.PROJECTIONS).toEqual({ type: "durable-object", worker: name, exportName: "ProjectionDO" });
          if (withProjection) {
            expect(worker.env["PROJECTION_R2_0"]).toEqual({ type: "r2", name: `${name}-export` });
          }
        },
      ),
      { numRuns: 150 },
    );

    // Worker names whose default `<name>-index` bucket exceeds 63 chars must be rejected cleanly
    expect(() => poneglyph({ name: "a".repeat(60), entrypoint: "./index.ts" })).toThrow(RangeError);
  });
});
