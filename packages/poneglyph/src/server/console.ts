// The console on the instance's hostname: its API under /api, and the app itself, built into the
// package (console-assets.ts is generated from packages/poneglyph-console). Callers have passed
// Access already; they act as the console's client id, and the grants decide what they see.
//
//   GET  /api/instance                     the instance, the viewer and the grants
//   GET  /api/agents                       what /mcp offers agents: its tool, and the API their code sees
//   GET  /api/graphs                       the graphs the console may read
//   PUT  /api/graphs/:id                   { partitions? }: makes a graph, with the write grant
//   GET  /api/graphs/:id                   its layout, index and partitions
//   GET  /api/graphs/:id/schema            its classes, fields and value types: declared, and in use
//   GET  /api/graphs/:id/schema/:term      a class's instances, or a field's facts and how they fit
//   POST /api/graphs/:id/query                            { query, consistency? }
//   GET  /api/graphs/:id/entities/:entity                 an entity's facts, and what references it
//   GET  /api/graphs/:id/projections                      the projections configured for this graph
//   GET  /api/graphs/:id/projections/:name/dead-letters   dead-lettered batches for a projection
//   POST /api/graphs/:id/projections/:name/start|stop|backfill|replay|dead-letters/discard

import {
  parseObservabilityDimension, parseObservabilityRange, type ObservabilityFilters,
} from "../telemetry/model.js";
import { GraphError } from "../storage/operations.js";
import { VERSION } from "../version.js";
import type { ConsoleConfig, Viewer } from "./access.js";
import {
  backfillProjection, describeEntity, describeTerm, discardProjectionDeadLetters, graphDetail, graphSchema, grantsOf,
  listAllProjections, listGraphs, listProjections, makeGraph, projectionDeadLetters, projectionDetail, queryShapeStats,
  replayProjection, runQuery, startProjection, stopProjection, trafficStats, type AdminEnv,
} from "./admin.js";
import { GraphAuthorizationError } from "./authorization.js";
import type { ConsoleAsset } from "./console-assets.js";
import { API_TYPES, EXAMPLE, EXECUTE } from "./mcp.js";
import { outcomeOfError, recordCall } from "./telemetry.js";

const ROUTE = /^\/api\/graphs\/([^/]+)(?:\/(schema|query|entities|projections)(?:\/([^/]+)(?:\/([^/]+)(?:\/([^/]+))?)?)?)?$/;
const MAX_BODY_BYTES = 64_000;

function problem(status: number, message: string): Response {
  return Response.json({ error: message }, { status, headers: { "cache-control": "no-store" } });
}

async function body(request: Request): Promise<Record<string, unknown>> {
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) throw new GraphError(413, `a request body is at most ${MAX_BODY_BYTES} bytes`);
  if (text.trim() === "") return {};
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new GraphError(400, "the request body is not JSON");
  }
  if (!isPlainRecord(value)) throw new GraphError(400, "the request body must be a JSON object");
  return value;
}

async function respond(run: () => Promise<unknown>): Promise<Response> {
  try {
    return Response.json(await run(), { headers: { "cache-control": "no-store" } });
  } catch (error) {
    if (error instanceof GraphError) return problem(error.status, error.message);
    if (error instanceof GraphAuthorizationError) return problem(403, "The console's client id has no grant for this graph");
    if (error instanceof RangeError) return problem(400, error.message);
    console.error(JSON.stringify({ event: "console.failed", error: error instanceof Error ? error.message : String(error) }));
    return problem(503, "storage failed; try again");
  }
}

function decode(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    throw new GraphError(400, "the path is not valid percent-encoding");
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseOptionalIdList(raw: unknown): readonly string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new GraphError(400, "deliveryIds must be an array of non-empty strings");
  const ids: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || item === "") throw new GraphError(400, "deliveryIds must be an array of non-empty strings");
    ids.push(item);
  }
  return ids;
}

function parseObservabilityFilters(params: URLSearchParams): ObservabilityFilters {
  const graph = params.get("graph") || undefined;
  const client = params.get("client") || undefined;
  const operation = params.get("operation") || undefined;
  const outcome = params.get("outcome") || undefined;
  return {
    ...(graph === undefined ? {} : { graph }),
    ...(client === undefined ? {} : { client }),
    ...(operation === undefined ? {} : { operation }),
    ...(outcome === undefined ? {} : { outcome }),
  };
}

export async function handleConsoleApi(
  request: Request,
  env: AdminEnv,
  config: ConsoleConfig,
  viewer: Viewer,
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;
  const client = config.clientId;
  if (path === "/api/instance") {
    if (method !== "GET") return problem(405, "GET only");
    return respond(async () => ({
      name: config.name, version: VERSION, hostname: config.hostname, bucket: config.bucket, clientId: client, viewer, grants: grantsOf(env),
      access: { teamDomain: config.teamDomain, aud: config.aud }, locationHint: env.LOCATION_HINT ?? null,
    }));
  }
  if (path === "/api/agents") {
    if (method !== "GET") return problem(405, "GET only");
    return respond(async () => ({ endpoint: `https://${config.hostname}/mcp`, clientId: client, tool: { name: EXECUTE.name, title: EXECUTE.title }, types: API_TYPES, example: EXAMPLE }));
  }
  if (path === "/api/graphs") {
    if (method !== "GET") return problem(405, "GET only");
    return respond(() => listGraphs(env, client));
  }
  if (path === "/api/projections") {
    if (method !== "GET") return problem(405, "GET only");
    return respond(() => listAllProjections(env, client));
  }
  if (path === "/api/observability/traffic") {
    if (method !== "GET") return problem(405, "GET only");
    const range = parseObservabilityRange(url.searchParams.get("range"));
    const by = parseObservabilityDimension(url.searchParams.get("by"));
    const filters = parseObservabilityFilters(url.searchParams);
    return respond(async () => {
      const result = await trafficStats(env, client, range, by, filters);
      if (result === null) throw new GraphError(404, "observability is not enabled on this instance");
      return result;
    });
  }
  if (path === "/api/observability/queries") {
    if (method !== "GET") return problem(405, "GET only");
    const range = parseObservabilityRange(url.searchParams.get("range"));
    const filters = parseObservabilityFilters(url.searchParams);
    return respond(async () => {
      const result = await queryShapeStats(env, client, range, filters);
      if (result === null) throw new GraphError(404, "observability is not enabled on this instance");
      return result;
    });
  }
  const match = ROUTE.exec(path);
  const rawGraph = match?.[1];
  if (match === null || rawGraph === undefined) return problem(404, "no such API route");
  return respond(async () => {
    const graph = decode(rawGraph);
    const action = match[2];
    if (action === undefined) {
      if (method === "GET") return graphDetail(env, client, graph);
      if (method === "PUT") {
        const { partitions } = await body(request);
        if (partitions !== undefined && typeof partitions !== "number") throw new GraphError(400, "partitions must be a number");
        return makeGraph(env, client, graph, partitions);
      }
      throw new GraphError(405, "GET or PUT");
    }
    if (action === "schema" && method === "GET") {
      const started = performance.now();
      try {
        const answer = match[3] === undefined ? await graphSchema(env, client, graph) : await describeTerm(env, client, graph, decode(match[3]));
        recordCall(env, ctx, { graph, client, operation: "getSchema", outcome: "ok", durationMs: performance.now() - started });
        return answer;
      } catch (error) {
        recordCall(env, ctx, { graph, client, operation: "getSchema", outcome: outcomeOfError(error), durationMs: performance.now() - started });
        throw error;
      }
    }
    if (action === "query" && method === "POST" && match[3] === undefined) {
      const started = performance.now();
      let source = "";
      try {
        const { query, consistency, limit } = await body(request);
        if (typeof query !== "string") throw new GraphError(400, "query must be a Datalog string");
        source = query;
        if (consistency !== undefined && consistency !== "own-writes" && consistency !== "snapshot") throw new GraphError(400, "consistency is own-writes or snapshot");
        if (limit !== undefined && (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 10_000)) throw new GraphError(400, "limit is a whole number from 1 to 10,000");
        const answer = await runQuery(env, client, graph, query, { ...(consistency === undefined ? {} : { consistency }), ...(limit === undefined ? {} : { limit }) });
        recordCall(env, ctx, {
          graph, client, operation: "query", outcome: "ok", durationMs: performance.now() - started,
          query: { source, rows: answer.rows.length, tuples: answer.metrics.tuplesRead },
        });
        return answer;
      } catch (error) {
        recordCall(env, ctx, {
          graph, client, operation: "query", outcome: outcomeOfError(error), durationMs: performance.now() - started,
          ...(source === "" ? {} : { query: { source, rows: 0, tuples: 0 } }),
        });
        throw error;
      }
    }
    if (action === "entities" && method === "GET" && match[3] !== undefined && match[4] === undefined) {
      const started = performance.now();
      try {
        const answer = await describeEntity(env, client, graph, decode(match[3]));
        recordCall(env, ctx, { graph, client, operation: "entity", outcome: "ok", durationMs: performance.now() - started });
        return answer;
      } catch (error) {
        recordCall(env, ctx, { graph, client, operation: "entity", outcome: outcomeOfError(error), durationMs: performance.now() - started });
        throw error;
      }
    }
    if (action === "projections") {
      if (match[3] === undefined) {
        if (method === "GET") return listProjections(env, client, graph);
        throw new GraphError(405, "GET only");
      }
      const name = decode(match[3]);
      const sub = match[4];
      const sub2 = match[5];
      if (sub === undefined && method === "GET") {
        const limitParam = new URL(request.url).searchParams.get("limit");
        const limit = limitParam === null ? undefined : Number(limitParam);
        if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 200)) {
          throw new GraphError(400, "limit must be an integer between 1 and 200");
        }
        return projectionDetail(env, client, graph, name, limit);
      }
      if (sub === "dead-letters" && sub2 === undefined && method === "GET") {
        return projectionDeadLetters(env, client, graph, name);
      }
      if (sub === "dead-letters" && sub2 === "discard" && method === "POST") {
        const payload = await body(request);
        const deliveryIds = parseOptionalIdList(payload["deliveryIds"]);
        return discardProjectionDeadLetters(env, client, graph, name, deliveryIds);
      }
      if (sub2 === undefined && method === "POST") {
        if (sub === "start") return startProjection(env, client, graph, name);
        if (sub === "stop") return stopProjection(env, client, graph, name);
        if (sub === "backfill") {
          const payload = await body(request);
          const rawSince = payload["since"];
          if (rawSince === undefined || rawSince === "current") {
            return backfillProjection(env, client, graph, name, "current");
          }
          if (typeof rawSince === "number" && Number.isFinite(rawSince) && rawSince >= 0) {
            return backfillProjection(env, client, graph, name, rawSince);
          }
          throw new GraphError(400, 'since must be "current" or a non-negative timestamp in milliseconds');
        }
        if (sub === "replay") {
          const payload = await body(request);
          const mode = payload["mode"] ?? "dead-letters";
          if (mode === "from-start") return replayProjection(env, client, graph, name, { mode: "from-start" });
          if (mode === "dead-letters") {
            const deliveryIds = parseOptionalIdList(payload["deliveryIds"]);
            return replayProjection(env, client, graph, name, { mode: "dead-letters", ...(deliveryIds === undefined ? {} : { deliveryIds }) });
          }
          throw new GraphError(400, 'mode must be "dead-letters" or "from-start"');
        }
      }
      throw new GraphError(405, "no such projection route or method");
    }
    throw new GraphError(405, "no such method on this route");
  });
}

const SECURITY_HEADERS = {
  "content-security-policy": "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "same-origin",
};

function asset(assets: Readonly<Record<string, ConsoleAsset>>, name: string): Response | null {
  const file = assets[name];
  if (file === undefined) return null;
  const bytes = file.base64 ? Uint8Array.from(atob(file.body), (c) => c.charCodeAt(0)) : file.body;
  // Built files carry their hash in their names, so they never change under one.
  const cache = name.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache";
  return new Response(bytes, { headers: { "content-type": file.type, "cache-control": cache, ...SECURITY_HEADERS } });
}

/**
 * The console's files, and its page for every other path: the app routes in the browser. The files
 * load on the first request for one: they are most of the package, and the console's API needs none.
 */
export async function serveConsole(request: Request): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed\n", { status: 405, headers: { allow: "GET, HEAD" } });
  const path = new URL(request.url).pathname;
  const { CONSOLE_ASSETS } = await import("./console-assets.js");
  return asset(CONSOLE_ASSETS, path) ?? asset(CONSOLE_ASSETS, "/index.html") ?? new Response("The console was not built into this package\n", { status: 500 });
}
