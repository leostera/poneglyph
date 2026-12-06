// Regression tests for Wave 1-2 adversarial Spock bugs in client SDK, Cloudflare Access JWKS
// rotation, and SegmentFlight error eviction.

import { describe, expect, it } from "vitest";
import { createTrace } from "vitest-spock";
import { createDatabase } from "../../src/client.js";
import { encodeReadToken, parseReadToken } from "../../src/domain/read-token.js";
import { parseUri } from "../../src/domain/identifiers.js";
import { authenticate, type ConsoleConfig } from "../../src/server/access.js";
import { BUCKETS, bucketOf, type IndexedFact } from "../../src/storage/facts.js";
import { encodeSegment, type SegmentStore } from "../../src/storage/segment.js";
import { createSegmentFlight, SegmentFactSource, type SourceMetrics } from "../../src/storage/source.js";
import { accessKeys, personClaims } from "./support/access-keys.js";

function emptyMetrics(): SourceMetrics {
  return {
    scans: 0,
    tuplesRead: 0,
    segmentsTouched: 0,
    blocksRead: 0,
    bytesRead: 0,
    r2Gets: 0,
    edgeHits: 0,
    cacheHits: 0,
  };
}

function makeFetcher(fn: () => Promise<Response>): typeof fetch {
  return Object.assign((_input: Parameters<typeof fetch>[0], _init?: Parameters<typeof fetch>[1]) => fn(), {
    preconnect: () => undefined,
  });
}

function readTokenField(raw: unknown): string {
  if (typeof raw !== "object" || raw === null || !("readToken" in raw)) return "";
  return typeof raw.readToken === "string" ? raw.readToken : "";
}

describe("spock campaign regressions (node)", () => {
  it("specs/access-jwks-rotation-race.spock: slow earlier JWKS fetch never overwrites rotated signing keys", async () => {
    const k1 = await accessKeys("kid-1");
    const k2 = await accessKeys("kid-2");
    const teamDomain = `race-${Date.now()}.cloudflareaccess.com`;
    const aud = "a".repeat(64);
    const config: ConsoleConfig = {
      hostname: "db.example.com",
      teamDomain,
      aud,
      clientId: "console",
      name: "test-db",
      bucket: "test-bucket",
    };

    const jwt1 = await k1.sign(personClaims(teamDomain, aud, "u1@example.com"));
    const jwt2 = await k2.sign(personClaims(teamDomain, aud, "u2@example.com"));

    // Fetch 1 returns k1 (slow), Fetch 2 returns k2 (fast).
    let releaseFetch1!: () => void;
    const fetch1Gate = new Promise<void>((r) => { releaseFetch1 = r; });
    let call = 0;
    const fetcher = makeFetcher(async () => {
      call++;
      if (call === 1) {
        await fetch1Gate;
        return Response.json(k1.certs);
      }
      return Response.json(k2.certs);
    });

    const req1 = new Request("https://db.example.com/", { headers: { "cf-access-jwt-assertion": jwt1 } });
    const req2 = new Request("https://db.example.com/", { headers: { "cf-access-jwt-assertion": jwt2 } });

    const p1 = authenticate(req1, config, fetcher);
    const p2 = authenticate(req2, config, fetcher);
    const res2 = await p2;
    expect("kind" in res2 && res2.kind === "person" ? res2.email : null).toBe("u2@example.com");

    releaseFetch1();
    const res1 = await p1;
    expect("kind" in res1 && res1.kind === "person" ? res1.email : null).toBe("u1@example.com");

    const req2Again = new Request("https://db.example.com/", { headers: { "cf-access-jwt-assertion": jwt2 } });
    const res2Again = await authenticate(req2Again, config, makeFetcher(async () => {
      throw new Error("should not refetch when rotated kid-2 is still cached");
    }));
    expect("kind" in res2Again && res2Again.kind === "person" ? res2Again.email : null).toBe("u2@example.com");

    const jwksTrace = createTrace({
      upstream_kids: [1],
      cached_kids: [],
      cached_order: 0,
      f1_active: false,
      f1_snapshot: [],
      f1_order: 0,
      f2_done: false,
      valid_kid2_rejected: false,
    })
      .step("f1_starts_pre_rotation", { f1_active: true, f1_snapshot: [1], f1_order: 1 })
      .step("access_rotates_kid2", { upstream_kids: [1, 2] })
      .step("f2_fetches_rotated_keys", { cached_kids: [1, 2], cached_order: 2, f2_done: true })
      .step("f1_finishes_late", { f1_active: false, cached_kids: [1, 2], cached_order: 2 })
      .step("verify_kid2_request", { valid_kid2_rejected: false });
    await expect(jwksTrace).toConformTo("specs/access-jwks-rotation-race.spock", { model: "fixed" });
  });

  it("specs/client-session-recreate-watermark.spock: ReadSession resets downward when a recreated graph returns a lower authoritative watermark", async () => {
    const sentTokens: string[] = [];
    let callCount = 0;

    const db = createDatabase({
      url: "https://fatedb.example.com",
      graphId: "recreate-test",
      fetch: async (_input, init) => {
        callCount++;
        const parsedBody: unknown = JSON.parse(String(init?.body ?? "{}"));
        const sentToken = readTokenField(parsedBody);
        const sent = sentToken ? parseReadToken(sentToken) : null;
        const session = sent && sent.ok ? sent.value.session : "sess-a123";
        sentTokens.push(sentToken);
        // Call 1 returns high watermark 100; Call 2 returns authoritative recreated watermark 2;
        // Call 3 must carry watermark 2 (not pinned to dead watermark 100!).
        const wm = callCount === 1 ? 100 : 2;
        return Response.json({
          rows: [],
          watermark: wm,
          consistency: "own-writes",
          readToken: encodeReadToken({ session, watermark: wm, after: wm * 16, partitions: [] }),
          metrics: {
            totalMs: 1,
            manifestMs: 0,
            tailMs: 0,
            evaluationMs: 1,
            waitedMs: 0,
            restarts: 0,
            tailTxs: 0,
            source: { scans: 0, tuplesRead: 0, segmentsTouched: 0, blocksRead: 0, bytesRead: 0, r2Gets: 0, edgeHits: 0, cacheHits: 0 },
          },
        });
      },
    });

    const r1 = await db.query("app:a(E, V)");
    if (!r1.ok) throw new Error(JSON.stringify(r1.error));
    const r2 = await db.query("app:a(E, V)");
    if (!r2.ok) throw new Error(JSON.stringify(r2.error));
    const r3 = await db.query("app:a(E, V)");
    if (!r3.ok) throw new Error(JSON.stringify(r3.error));

    const t1 = parseReadToken(sentTokens[1]);
    const t2 = parseReadToken(sentTokens[2]);
    expect(t1.ok && t1.value.watermark).toBe(100);
    expect(t2.ok && t2.value.watermark).toBe(2);

    const sessionTrace = createTrace({
      graph_wm: 5,
      recreated: false,
      client_wm: 5,
      slow_in_flight: false,
      slow_sent_wm: 0,
      slow_observed_wm: 0,
      post_recreate_completed: false,
    })
      .step("advance_to_10", { graph_wm: 10, client_wm: 10 })
      .step("recreate_graph", { graph_wm: 1, recreated: true })
      .step("read_after_recreate", { client_wm: 1, post_recreate_completed: true });
    await expect(sessionTrace).toConformTo("specs/client-session-recreate-watermark.spock", { model: "fixed" });
  });

  it("specs/segment-flight-error-eviction.spock: transient R2 failure evicts rejected promise from SegmentFlight so retry succeeds", async () => {
    const facts: IndexedFact[] = [{
      entity: "app:e1",
      field: "app:name",
      value: { type: "text", value: "Luffy" },
      source: "app:src",
      retraction: false,
      ts: 10,
      partition: 0,
      offset: 0,
      index: 0,
    }];
    const encoded = encodeSegment(facts, 1);
    const b = String(bucketOf("app:name", BUCKETS));
    const segName = `graphs/g/segments/${b}/00000000000001-0-1-flush.seg`;

    let attempts = 0;
    const r2: R2Bucket = Object.assign({
      async get(_key: string, opts?: { range?: { offset: number; length: number } }) {
        attempts++;
        if (attempts === 1) throw new Error("transient R2 503");
        const slice = opts?.range
          ? encoded.bytes.subarray(opts.range.offset, opts.range.offset + opts.range.length)
          : encoded.bytes;
        return {
          async text() {
            return new TextDecoder().decode(slice);
          },
        };
      },
    });
    const fakeStore: SegmentStore = { r2, colo: null };

    const flight = createSegmentFlight();
    const buckets = { [b]: [{ name: segName, ...encoded.ref }] };

    const fieldRes = parseUri("app:name");
    if (!fieldRes.ok) throw new Error(fieldRes.error.message);
    const fieldUri = fieldRes.value;

    const src1 = new SegmentFactSource(fakeStore, buckets, 1, [], emptyMetrics(), flight);
    await expect(src1.scanAll({ field: fieldUri, entity: { type: "string", value: "app:e1" } })).rejects.toThrow("transient R2 503");

    const src2 = new SegmentFactSource(fakeStore, buckets, 1, [], emptyMetrics(), flight);
    const rows = await src2.scanAll({ field: fieldUri, entity: { type: "string", value: "app:e1" } });
    expect(rows.length).toBe(1);
    expect(rows[0]?.entity.type === "string" ? rows[0].entity.value : null).toBe("app:e1");
    expect(attempts).toBeGreaterThanOrEqual(2);

    const flightTrace = createTrace({
      cache_entry: 0,
      r2_healthy: false,
      second_query_failed_despite_healthy_r2: false,
    })
      .step("first_read_rejects", { cache_entry: 0 })
      .step("r2_recovers", { r2_healthy: true })
      .step("second_read_on_healthy_r2", { cache_entry: 1, second_query_failed_despite_healthy_r2: false });
    await expect(flightTrace).toConformTo("specs/segment-flight-error-eviction.spock", { model: "fixed" });
  });
});
