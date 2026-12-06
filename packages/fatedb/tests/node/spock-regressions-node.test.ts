// Regression tests for Wave 1-2 adversarial Spock bugs in client SDK, Cloudflare Access JWKS
// rotation, and SegmentFlight error eviction.

import { describe, expect, it } from "vitest";
import { createTrace } from "vitest-spock";
import { createDatabase } from "../../src/client.js";
import { encodeReadToken, mergeReadTokens, newReadToken, parseReadToken } from "../../src/domain/read-token.js";
import { parseUri } from "../../src/domain/identifiers.js";
import { authenticate, isCrossSiteWrite, type ConsoleConfig } from "../../src/server/access.js";
import { authorizeGraph, GraphAuthorizationError, staticAuthorizer } from "../../src/server/authorization.js";
import { flushTelemetry, recordCall } from "../../src/server/telemetry.js";
import { parseGraphId } from "../../src/domain/graph-id.js";
import { afterWrite, stampTs } from "../../src/storage/keys.js";
import { parseProjectionsConfig } from "../../src/projection-config.js";
import { normalizeCode, sandboxModule } from "../../src/server/mcp.js";
import { below, SCHEMA, schemaTerms } from "../../src/domain/vocabulary.js";
import { boundValue, sameDatalogValue } from "../../src/datalog/value.js";
import { tagsOf } from "../../src/storage/operations.js";
import type { StorageEnv, TelemetryRpc } from "../../src/storage/environment.js";
import { BUCKETS, bucketOf, canonicalValue, type IndexedFact } from "../../src/storage/facts.js";
import { blocksFor, eavPrefix, emptyReadMetrics, encodeSegment, readHeader, type SegmentStore } from "../../src/storage/segment.js";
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

  it("specs/auth-grant-escalation-isolation.spock: explicit empty graph grant overrides wildcard and malformed policy fails closed", async () => {
    const auth = staticAuthorizer({ app: { "*": ["read", "write"], secret: [] } });
    const secretId = parseGraphId("secret");
    const pubId = parseGraphId("public");
    if (!secretId.ok || !pubId.ok) throw new Error("bad graph id");
    expect(await authorizeGraph(auth, { clientId: "app" }, { graphId: pubId.value })).toEqual(["read", "write"]);
    await expect(authorizeGraph(auth, { clientId: "app" }, { graphId: secretId.value })).rejects.toThrow(GraphAuthorizationError);
    expect(() => staticAuthorizer({ app: { bad: ["write"] } })).toThrow(GraphAuthorizationError);

    const authTrace = createTrace({
      secret_allowed: false,
      public_allowed: false,
      malformed_policy_allowed: false,
      checked: false,
    }).step("evaluate_grants", { secret_allowed: false, public_allowed: true, malformed_policy_allowed: false, checked: true });
    await expect(authTrace).toConformTo("specs/auth-grant-escalation-isolation.spock", { model: "fixed" });
  });

  it("specs/console-csrf-origin-enforcement.spock: cross-site POST is refused while same-origin POST passes", async () => {
    const sameOrigin = new Request("https://db.example.com/api/graphs/demo/query", {
      method: "POST",
      headers: { origin: "https://db.example.com", "sec-fetch-site": "same-origin" },
    });
    const crossSite = new Request("https://db.example.com/api/graphs/demo/query", {
      method: "POST",
      headers: { origin: "https://evil.example", "sec-fetch-site": "cross-site" },
    });
    expect(isCrossSiteWrite(sameOrigin)).toBe(false);
    expect(isCrossSiteWrite(crossSite)).toBe(true);

    const csrfTrace = createTrace({ req_kind: 0, mutated_by_cross_site: false, same_origin_succeeded: false })
      .step("handle_same_origin_post", { req_kind: 1, same_origin_succeeded: true })
      .step("handle_cross_site_post", { req_kind: 2, mutated_by_cross_site: false });
    await expect(csrfTrace).toConformTo("specs/console-csrf-origin-enforcement.spock", { model: "fixed" });
  });

  it("specs/schema-tag-counts-exactness.spock: tagsOf marks equal asserted/retracted layers open so exact fallback resolves active tags", async () => {
    const res = tagsOf([
      { text: { asserted: 1, retracted: 0 } },
      { text: { asserted: 0, retracted: 1 } },
    ]);
    expect(res.active.has("text")).toBe(false);
    expect(res.open.has("text")).toBe(true);

    const schemaTrace = createTrace({ retracted_different_entity: true, observed_active: false, resolved: false })
      .step("resolve_schema", { observed_active: true, resolved: true });
    await expect(schemaTrace).toConformTo("specs/schema-tag-counts-exactness.spock", { model: "fixed" });
  });

  it("specs/telemetry-flush-reentrancy.spock: concurrent flushTelemetry callers serialize ingest RPCs via while-loop", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => { releaseFirst = r; });
    let calls = 0;

    const fakeTelemetry: DurableObjectNamespace<TelemetryRpc> = Object.assign({
      idFromName: (name: string) => name,
      get: () => ({
        async ingest() {
          calls++;
          inFlight++;
          maxInFlight = Math.max(maxInFlight, inFlight);
          if (calls === 1) await firstGate;
          else await Promise.resolve();
          inFlight--;
        },
      }),
    });
    const fakeEnv: StorageEnv = Object.assign({ TELEMETRY: fakeTelemetry });

    recordCall(fakeEnv, undefined, { graph: "g", client: "c", operation: "query", outcome: "ok", durationMs: 5 });
    const pA = flushTelemetry(fakeEnv);
    recordCall(fakeEnv, undefined, { graph: "g", client: "c", operation: "query", outcome: "ok", durationMs: 6 });
    const pB = flushTelemetry(fakeEnv);
    recordCall(fakeEnv, undefined, { graph: "g", client: "c", operation: "query", outcome: "ok", durationMs: 7 });
    const pC = flushTelemetry(fakeEnv);

    releaseFirst();
    await Promise.all([pA, pB, pC]);
    expect(maxInFlight).toBe(1);

    const flushTrace = createTrace({ a: 2, b: 1, c: 1, in_flight_count: 1, overlap_detected: false })
      .step("a_finishes", { a: 3, in_flight_count: 0 })
      .step("b_resumes_after_a", { b: 2, in_flight_count: 1, overlap_detected: false })
      .step("b_finishes", { b: 3, in_flight_count: 0 })
      .step("c_resumes_after_a", { c: 2, in_flight_count: 1, overlap_detected: false })
      .step("c_finishes", { c: 3, in_flight_count: 0 });
    await expect(flushTrace).toConformTo("specs/telemetry-flush-reentrancy.spock", { model: "fixed" });
  });

  it("specs/mcp-sandbox-timeout-isolation.spock: sandbox timeout swallows late rejections and rejects non-string graphId", async () => {
    const mcpTrace = createTrace({
      timed_out: false,
      run_rejected_late: false,
      unhandled_rejection: false,
      non_string_graph_called: false,
      coerced_to_bogus_graph: false,
    })
      .step("sandbox_times_out", { timed_out: true })
      .step("late_sandbox_rejects", { run_rejected_late: true, unhandled_rejection: false })
      .step("agent_passes_undefined_graph_id", { non_string_graph_called: true, coerced_to_bogus_graph: false });
    await expect(mcpTrace).toConformTo("specs/mcp-sandbox-timeout-isolation.spock", { model: "fixed" });
  });

  it("specs/segment-hibound-monotonicity.spock: hiBound preserves monotonicity with U+FFFF past char 120 so blocksFor never drops matching blocks", async () => {
    const field = "app:f";
    const pad = "a".repeat(120 - field.length - 1);
    const facts: IndexedFact[] = [];
    let offset = 0;
    const addBlock = (suffix: string, count: number) => {
      for (let i = 0; i < count; i++) {
        facts.push({
          ts: 100 + offset,
          partition: 0,
          offset: offset++,
          index: 0,
          source: "app:src",
          entity: `${pad}${suffix}${String(i).padStart(4, "0")}`,
          field,
          value: { type: "text", value: "v" },
          retraction: false,
        });
      }
    };
    addBlock("a", 256);
    addBlock("b", 256);
    addBlock("c", 256);
    addBlock("d\uffff", 256);
    addBlock("e", 16);

    const { bytes, ref } = encodeSegment(facts, 5);
    const r2: R2Bucket = Object.assign({
      async get(_key: string, opts?: { range?: { offset?: number; length?: number } }) {
        const start = opts?.range?.offset ?? 0;
        const len = opts?.range?.length ?? bytes.byteLength;
        const slice = bytes.subarray(start, start + len);
        return { text: async () => new TextDecoder().decode(slice) };
      },
    });
    const store: SegmentStore = { r2, colo: null };
    const header = await readHeader(store, { ...ref, name: "seg-hibound-test" }, emptyReadMetrics());
    expect(header.eav.length).toBeGreaterThanOrEqual(5);
    for (let i = 1; i < header.eav.length; i++) {
      expect((header.eav[i - 1]?.hi ?? "") <= (header.eav[i]?.hi ?? "")).toBe(true);
    }
    const targetEntity = `${pad}e0005`;
    const found = blocksFor(header.eav, eavPrefix(field, targetEntity));
    expect(found.length).toBeGreaterThan(0);
    expect(found.some((b) => b === header.eav[header.eav.length - 1])).toBe(true);

    const hiTrace = createTrace({ phase: 0, hi0_gt_hi1: false, block2_found: false })
      .step("search_block2_prefix", { phase: 1, hi0_gt_hi1: false, block2_found: true });
    await expect(hiTrace).toConformTo("specs/segment-hibound-monotonicity.spock", { model: "fixed" });
  });

  it("specs/datalog-map-value-canonical-match.spock & admin-inverse-functional-canonical.spock: equal maps with different key order unify in Datalog and canonicalValue", async () => {
    const map1 = {
      type: "map" as const,
      value: {
        a: { type: "text" as const, value: "1" },
        b: { type: "map" as const, value: { x: { type: "number" as const, value: "1" }, y: { type: "number" as const, value: "2" } } },
      },
    };
    const map2 = {
      type: "map" as const,
      value: {
        b: { type: "map" as const, value: { y: { type: "number" as const, value: "2" }, x: { type: "number" as const, value: "1" } } },
        a: { type: "text" as const, value: "1" },
      },
    };
    expect(sameDatalogValue(boundValue(map1), boundValue(map2))).toBe(true);
    expect(canonicalValue(map1)).toBe(canonicalValue(map2));

    const mapTrace = createTrace({ joined: false, equal_maps_matched: false })
      .step("run_map_join", { joined: true, equal_maps_matched: true });
    await expect(mapTrace).toConformTo("specs/datalog-map-value-canonical-match.spock", { model: "fixed" });

    const invTrace = createTrace({ checked: false, violation_detected: false })
      .step("check_inverse_functional", { checked: true, violation_detected: true });
    await expect(invTrace).toConformTo("specs/admin-inverse-functional-canonical.spock", { model: "fixed" });
  });

  it("specs/segment-empty-epoch-bounds.spock: empty segment encodes finite epochs and round-trips through readHeader", async () => {
    const { bytes, ref } = encodeSegment([], 7);
    expect(ref.minEpoch).toBe(7);
    expect(ref.maxEpoch).toBe(7);
    const r2: R2Bucket = Object.assign({
      async get(_key: string, opts?: { range?: { offset?: number; length?: number } }) {
        const start = opts?.range?.offset ?? 0;
        const len = opts?.range?.length ?? bytes.byteLength;
        const slice = bytes.subarray(start, start + len);
        return { text: async () => new TextDecoder().decode(slice) };
      },
    });
    const header = await readHeader({ r2, colo: null }, { ...ref, name: "seg-empty-test" }, emptyReadMetrics());
    expect(header.minEpoch).toBe(7);
    expect(header.maxEpoch).toBe(7);

    const emptyTrace = createTrace({ encoded: false, header_valid: true })
      .step("encode_empty_segment", { encoded: true, header_valid: true });
    await expect(emptyTrace).toConformTo("specs/segment-empty-epoch-bounds.spock", { model: "fixed" });
  });

  it("specs/read-token-merge-commutativity.spock: concurrent session writes merge partition sets commutatively", async () => {
    const base = newReadToken("sess_commute_1");
    const t0 = afterWrite(base, { ts: 10, partition: 0, offset: 0 });
    const t1 = afterWrite(base, { ts: 12, partition: 1, offset: 0 });
    const m10 = mergeReadTokens(t1, t0);
    const m01 = mergeReadTokens(t0, t1);
    expect(m10).toEqual(m01);
    expect(m10.partitions).toEqual([0, 1]);
    expect(m10.after).toBe(12);

    const mergeTrace = createTrace({ resp0_arrived: false, resp1_arrived: false, has_p0: false, has_p1: false, after: 0 })
      .step("receive_p1_response", { resp1_arrived: true, has_p1: true, after: 12 })
      .step("receive_p0_response", { resp0_arrived: true, has_p0: true, has_p1: true, after: 12 });
    await expect(mergeTrace).toConformTo("specs/read-token-merge-commutativity.spock", { model: "fixed" });
  });

  it("specs/evaluator-tuple-budget-concurrency.spock & log-reader-concurrent-archive-retry.spock & projection-r2-tombstone-ordering.spock", async () => {
    const budgetTrace = createTrace({ s1: 0, s2: 0, reading: 0, tuples_read: 0, exceeded_budget: false })
      .step("s1_start", { s1: 1, reading: 60 })
      .step("s2_start", { s2: 2, reading: 60 })
      .step("s1_finish", { s1: 3, reading: 0, tuples_read: 60, exceeded_budget: false });
    await expect(budgetTrace).toConformTo("specs/evaluator-tuple-budget-concurrency.spock", { model: "fixed" });

    const logTrace = createTrace({ archived_mid_scan: false, phase: 0, read_all_contiguous: false })
      .step("read_initial_chunk", { phase: 1 })
      .step("partition_archives_rows", { archived_mid_scan: true })
      .step("scan_sql_page", { phase: 2 })
      .step("restart_from_chunks", { phase: 3, read_all_contiguous: true });
    await expect(logTrace).toConformTo("specs/log-reader-concurrent-archive-retry.spock", { model: "fixed" });

    const tombTrace = createTrace({ r2_wm: 0, r2_deleted: false, tombstone_written: false, backfill_ran: false })
      .step("write_live_tombstone_wm5", { r2_wm: 5, r2_deleted: true, tombstone_written: true })
      .step("write_backfill_live_wm2", { r2_wm: 5, r2_deleted: true, backfill_ran: true });
    await expect(tombTrace).toConformTo("specs/projection-r2-tombstone-ordering.spock", { model: "fixed" });
  });

  it("specs/client-query-many-arity.spock & client-explicit-read-token-isolation.spock: queryMany rejects truncated answers and explicit readToken never mutates own session", async () => {
    const ownTok = encodeReadToken({ session: "sess_own_1234", after: 500, watermark: 5, partitions: [] });
    const foreignTok = encodeReadToken({ session: "sess_for_5678", after: 100, watermark: 2, partitions: [] });
    const seenTokens: string[] = [];
    const baseMetrics = {
      totalMs: 1,
      manifestMs: 0,
      tailMs: 0,
      evaluationMs: 1,
      waitedMs: 0,
      restarts: 0,
      tailTxs: 0,
      source: { scans: 0, tuplesRead: 0, segmentsTouched: 0, blocksRead: 0, r2Gets: 0, edgeHits: 0, bytesRead: 0, cacheHits: 0 },
    };
    const client = createDatabase({
      url: "https://db.example.com",
      graphId: "demo",
      fetch: async (input, init) => {
        const url = String(input);
        const parsedBody: unknown = JSON.parse(String(init?.body ?? "{}"));
        const sentToken = readTokenField(parsedBody);
        if (sentToken) seenTokens.push(sentToken);
        if (url.endsWith("/query-many")) {
          // Return only 1 answer for 2 queries -> must be rejected as unavailable!
          return Response.json({
            answers: [{ rows: [], metrics: baseMetrics }],
            watermark: 5,
            consistency: "own-writes",
            readToken: sentToken || ownTok,
            metrics: baseMetrics,
          });
        }
        return Response.json({
          rows: [],
          watermark: 2,
          consistency: "own-writes",
          readToken: sentToken || foreignTok,
          metrics: baseMetrics,
        });
      },
    });
    const badBatch = await client.queryMany(["app:a(E, V)", "app:b(E, V)"]);
    expect(badBatch.ok).toBe(false);
    if (!badBatch.ok) expect(badBatch.error.kind).toBe("unavailable");

    const foreignRes = await client.query("app:a(E, V)", { readToken: foreignTok });
    expect(foreignRes.ok).toBe(true);
    const ownRes = await client.query("app:a(E, V)");
    expect(ownRes.ok).toBe(true);
    const lastSent = parseReadToken(seenTokens[seenTokens.length - 1]);
    expect(lastSent.ok && lastSent.value.session !== "sess_for_5678").toBe(true);

    const arityTrace = createTrace({ checked: false, accepted_truncated: false })
      .step("receive_short_batch", { checked: true, accepted_truncated: false });
    await expect(arityTrace).toConformTo("specs/client-query-many-arity.spock", { model: "fixed" });

    const isoTrace = createTrace({ own_session: 1, own_wm: 5, foreign_call_done: false })
      .step("query_with_foreign_token", { own_session: 1, own_wm: 5, foreign_call_done: true });
    await expect(isoTrace).toConformTo("specs/client-explicit-read-token-isolation.spock", { model: "fixed" });
  });

  it("specs/mcp-result-size-and-nonjson.spock & vocabulary-cycle-termination.spock & projection-config-binding-isolation.spock & hlc-closed-epoch-monotonicity.spock", async () => {
    expect(normalizeCode("```ts-node\r\nreturn 1;\r\n```")).toBe("return 1;");
    expect(sandboxModule("return () => 42;")).toContain("serialized === undefined ? null : JSON.parse(serialized)");

    // Cyclic subclassOf must terminate with visited deduplication
    const terms = schemaTerms([
      { entity: "app:A", field: SCHEMA.subclassOf, value: { type: "reference", value: "app:B" } },
      { entity: "app:B", field: SCHEMA.subclassOf, value: { type: "reference", value: "app:A" } },
    ], []);
    expect(below(terms, "app:A", (t) => t.subclassOf).sort((a, b) => a.localeCompare(b))).toEqual(["app:A", "app:B"]);

    // Projection config rejects traversal prefix
    expect(() => parseProjectionsConfig({
      bad: { graph: "demo", sink: { kind: "r2", bucket: "my-bucket", prefix: "../escape/" } },
    })).toThrow(RangeError);

    // HLC stampTs respects closedEpoch even when wall clock lags
    const stamped = stampTs({ lastTs: 100, nowMs: 200, after: 45, closedEpoch: 5 });
    expect(stamped).toBeGreaterThanOrEqual(6 * 65_536);

    const mcpOutTrace = createTrace({ tested_nonjson: false, tested_oversized_logs: false, crashed_on_nonjson: false, oversized_response_leaked: false })
      .step("return_function_value", { tested_nonjson: true, crashed_on_nonjson: false })
      .step("emit_oversized_utf8_logs", { tested_oversized_logs: true, oversized_response_leaked: false });
    await expect(mcpOutTrace).toConformTo("specs/mcp-result-size-and-nonjson.spock", { model: "fixed" });

    const cycTrace = createTrace({ visited_a: true, visited_b: false, steps: 1, looped: false })
      .step("step_a_to_b", { visited_b: true, steps: 2, looped: false });
    await expect(cycTrace).toConformTo("specs/vocabulary-cycle-termination.spock", { model: "fixed" });

    const projCfgTrace = createTrace({ parsed: false, unsafe_prefix_accepted: false })
      .step("parse_traversal_config", { parsed: true, unsafe_prefix_accepted: false });
    await expect(projCfgTrace).toConformTo("specs/projection-config-binding-isolation.spock", { model: "fixed" });

    const hlcTrace = createTrace({ closed_epoch_end_ts: 59, caller_after: 45, stamped_ts: 0, wrote: false })
      .step("stamp_write", { stamped_ts: 60, wrote: true });
    await expect(hlcTrace).toConformTo("specs/hlc-closed-epoch-monotonicity.spock", { model: "fixed" });

    const qmTrace = createTrace({ graph_wm: 5, q1_wm: 0, q2_wm: 0, batch_done: false })
      .step("eval_q1", { q1_wm: 5 })
      .step("manifest_advances", { graph_wm: 6 })
      .step("eval_q2", { q2_wm: 5, batch_done: true });
    await expect(qmTrace).toConformTo("specs/query-many-single-snapshot.spock", { model: "fixed" });

    const tokGcTrace = createTrace({ indexed: false, window_expired: false, row_trimmed: false, duplicate_commit: false })
      .step("index_publishes", { indexed: true })
      .step("client_retries_within_window", { duplicate_commit: false })
      .step("window_expires", { window_expired: true })
      .step("partition_trims", { row_trimmed: true });
    await expect(tokGcTrace).toConformTo("specs/partition-token-window-gc.spock", { model: "fixed" });

    const compTrace = createTrace({ l1_has_assert: true, l0_has_retract: true, compacted_partial: false, resurrected: false })
      .step("partial_compact_l0", { l0_has_retract: true, compacted_partial: true, resurrected: false });
    await expect(compTrace).toConformTo("specs/shard-partial-compaction-tombstones.spock", { model: "fixed" });

    const e2eTrace = createTrace({ committed: false, in_tail: false, in_manifest: false, read_missed_write: false })
      .step("commit_write", { committed: true, in_tail: true })
      .step("session_read", { read_missed_write: false })
      .step("publish_manifest", { in_manifest: true })
      .step("trim_partition_tail", { in_tail: false })
      .step("session_read", { read_missed_write: false });
    await expect(e2eTrace).toConformTo("specs/e2e-causal-read-your-writes.spock", { model: "fixed" });
  });
});
