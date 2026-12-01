// The instance over HTTP, in Miniflare: /mcp through an app's binding, and the console's hostname
// behind a stand-in Cloudflare Access team (access-keys.ts). Agents' code runs in real Dynamic
// Workers, with no network, as the caller's client id.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { build, type Plugin } from "esbuild";
import { Log, LogLevel, Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { accessKeys, personClaims, type AccessKeys } from "./access-keys.js";

const HOSTNAME = "db.example.com";
const TEAM = "team.cloudflareaccess.com";
const AUD = "a".repeat(64);
const ASSETS = {
  "/index.html": { type: "text/html; charset=utf-8", body: "<!doctype html><title>Poneglyph</title>", base64: false },
  "/assets/app-1a2b3c.js": { type: "text/javascript; charset=utf-8", body: "console.log('console')", base64: false },
};

// The console's files stand in for the built ones, which the package's build writes.
const consoleAssets: Plugin = {
  name: "console-assets",
  setup(b) {
    b.onResolve({ filter: /console-assets\.js$/ }, () => ({ path: "console-assets", namespace: "test" }));
    b.onLoad({ filter: /.*/, namespace: "test" }, () => ({ contents: `export const CONSOLE_ASSETS = ${JSON.stringify(ASSETS)};`, loader: "js" }));
  },
};

const DRIVER = `
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const db = url.searchParams.get("as") === "writer" ? env.WRITER : env.AGENT;
    if (url.pathname === "/mcp") return db.fetch("https://poneglyph/mcp", { method: request.method, headers: request.headers, body: request.method === "POST" ? await request.text() : undefined });
    if (url.pathname === "/transact") {
      const { graphId, facts } = await request.json();
      const graph = await db.getGraph({ graphId });
      try { return Response.json(await graph.transact(facts)); } finally { graph[Symbol.dispose]?.(); }
    }
    return new Response("no route", { status: 404 });
  },
};`;

let runtime: Miniflare;
let directory: string;
let keys: AccessKeys;
let certsFetched = 0;

beforeAll(async () => {
  directory = await mkdtemp(resolve(tmpdir(), "poneglyph-http-"));
  keys = await accessKeys();
  await build({
    absWorkingDir: resolve(import.meta.dirname, "../.."), entryPoints: { service: "src/server/index.ts" }, plugins: [consoleAssets],
    outdir: directory, outExtension: { ".js": ".mjs" }, bundle: true, format: "esm", platform: "browser", target: "es2024",
    external: ["cloudflare:*", "node:*"], conditions: ["workerd", "worker", "browser"],
  });
  const module = (contents: string) => ({ mainModule: "index.mjs", modules: { "index.mjs": { type: "esm" as const, contents } } });
  const durable = (exportName: string) => ({ type: "durable-object" as const, worker: "service", exportName });
  runtime = new Miniflare({ host: "127.0.0.1", port: 0, resourcePersistencePath: resolve(directory, "state"), telemetry: { enabled: false }, log: new Log(LogLevel.WARN), workers: [
    {
      config: { name: "service", manifest: module(await readFile(resolve(directory, "service.mjs"), "utf8")), compatibilityDate: "2026-10-13", compatibilityFlags: ["nodejs_compat"], env: {
        PARTITIONS: durable("PartitionDO"), SHARDS: durable("IndexShardDO"), ROOTS: durable("GraphRootDO"), INDEX: { type: "r2" },
        INITIAL_PARTITIONS: { type: "text", value: "2" }, INDEX_CHECK_MS: { type: "text", value: "600000" },
        GRAPH_GRANTS: { type: "json", value: { agent: { tasks: ["read", "write"] }, writer: { "*": ["read", "write"] }, console: { "*": ["read"] } } },
        LOADER: { type: "worker-loader" },
        CONSOLE: { type: "json", value: { hostname: HOSTNAME, teamDomain: TEAM, aud: AUD, clientId: "console", name: "my-db", bucket: "my-db-index" } },
      }, exports: {
        PartitionDO: { type: "durable-object", storage: "sqlite" }, IndexShardDO: { type: "durable-object", storage: "sqlite" }, GraphRootDO: { type: "durable-object", storage: "sqlite" },
      } },
      dev: { outboundService: { type: "fetcher", handler: (request) => {
        if (request.url === `https://${TEAM}/cdn-cgi/access/certs`) {
          certsFetched++;
          return Response.json(keys.certs) as never;
        }
        return new Response("the test serves no other host", { status: 502 }) as never;
      } } },
    },
    { config: { name: "driver", manifest: module(DRIVER), compatibilityDate: "2026-10-13", compatibilityFlags: ["nodejs_compat"], env: {
      AGENT: { type: "worker", worker: "service", props: { clientId: "agent" } },
      WRITER: { type: "worker", worker: "service", props: { clientId: "writer" } },
    } } },
  ] });
  await runtime.ready;
  for (const [graphId, title] of [["tasks", "Write the RFD"], ["secret", "Not for agents"]] as const) {
    const response = await driver("/transact?as=writer", { graphId, facts: [
      { source: "test:seed", entity: `${graphId}:task:1`, field: "app:title", value: { type: "text", value: title } },
      { source: "test:seed", entity: `${graphId}:task:2`, field: "app:title", value: { type: "text", value: "Ship 0.2" } },
      { source: "test:seed", entity: `${graphId}:task:2`, field: "app:blocks", value: { type: "reference", value: `${graphId}:task:1` } },
    ] });
    assert.equal(response.status, 200, await response.clone().text());
  }
}, 120_000);

afterAll(async () => {
  await runtime?.dispose();
  await rm(directory, { recursive: true, force: true });
});

async function driver(path: string, body: unknown): Promise<Response> {
  const worker = await runtime.getWorker("driver");
  return worker.fetch(`https://driver.test${path}`, { method: "POST", body: JSON.stringify(body) }) as unknown as Response;
}

type ToolResult = { isError: boolean; content: { type: string; text: string }[]; structuredContent?: { result: unknown; logs: string[] } };

async function rpc(method: string, params?: unknown, as = "agent"): Promise<{ result?: unknown; error?: { code: number; message: string } }> {
  const response = await driver(`/mcp?as=${as}`, { jsonrpc: "2.0", id: 1, method, ...(params === undefined ? {} : { params }) });
  assert.equal(response.status, 200, await response.clone().text());
  return response.json();
}

async function execute(code: string): Promise<ToolResult> {
  const answer = await rpc("tools/call", { name: "execute", arguments: { code } });
  assert.equal(answer.error, undefined, JSON.stringify(answer.error));
  return answer.result as ToolResult;
}

/** Retries `code` until it returns something truthy: the index publishes about a second after a write. */
async function eventually(code: string, timeoutMs = 30_000): Promise<unknown> {
  const started = Date.now();
  for (;;) {
    const outcome = await execute(code);
    const result = outcome.structuredContent?.result;
    if (!outcome.isError && result) return result;
    if (Date.now() - started > timeoutMs) throw new Error(`no answer in ${timeoutMs} ms: ${outcome.content[0]?.text}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

async function onConsole(path: string, init: RequestInit & { token?: string | null } = {}): Promise<Response> {
  const token = init.token === undefined ? await keys.sign(personClaims(TEAM, AUD, "Ada@Example.com")) : init.token;
  const headers = new Headers(init.headers);
  if (token !== null) headers.set("cf-access-jwt-assertion", token);
  return runtime.dispatchFetch(`https://${HOSTNAME}${path}`, { ...init, headers } as never) as unknown as Response;
}

describe("/mcp through a binding", () => {
  test("initializes, and lists one tool: execute, read-only, with the API's types", async () => {
    const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    expect(init.result).toMatchObject({ protocolVersion: "2025-06-18", serverInfo: { name: "poneglyph", version: "0.2.0" }, capabilities: { tools: {} } });
    const listed = (await rpc("tools/list")).result as { tools: { name: string; description: string; annotations: { readOnlyHint: boolean } }[] };
    expect(listed.tools.map((t) => t.name)).toEqual(["execute"]);
    expect(listed.tools[0]!.annotations.readOnlyHint).toBe(true);
    expect(listed.tools[0]!.description).toContain("graph(id: string)");
    expect((await rpc("tools/call", { name: "query", arguments: {} })).error?.code).toBe(-32602);
    expect((await rpc("nope")).error?.code).toBe(-32601);
  });

  test("code queries and joins in one call, as the binding's client id, and sees only its graphs", async () => {
    const answer = await eventually(`
      const graphs = (await poneglyph.graphs()).map((g) => g.id);
      const tasks = poneglyph.graph("tasks");
      const { rows } = await tasks.query("'app:blocks'(Task, Blocked), 'app:title'(Blocked, Title)");
      if (rows.length === 0) return null;
      return { graphs, blocked: rows.map((r) => r.Title.value) };
    `);
    expect(answer).toEqual({ graphs: ["tasks"], blocked: ["Write the RFD"] });
    const entity = await execute(`return await poneglyph.graph("tasks").entity("tasks:task:1")`);
    expect(entity.structuredContent?.result).toMatchObject({
      id: "tasks:task:1", facts: [{ field: "app:title", value: { type: "string", value: "Write the RFD" } }], referencedBy: [{ field: "app:blocks", entity: "tasks:task:2" }],
    });
  });

  test("a graph without a grant is refused inside the code", async () => {
    const outcome = await execute(`return await poneglyph.graph("secret").query("'app:title'(T, Title)")`);
    expect(outcome.isError).toBe(true);
    expect(outcome.content[0]!.text).toContain("Graph access denied");
  });

  test("the code has no network, and what it logs comes back", async () => {
    const outcome = await execute(`console.log("looking", { at: 1 }); await fetch("https://example.com"); return 1;`);
    expect(outcome.isError).toBe(true);
    expect(JSON.parse(outcome.content[0]!.text)).toMatchObject({ logs: ['looking {"at":1}'] });
    const fenced = await execute("```js\nreturn [1, 2].map((x) => x * 2);\n```");
    expect(fenced.structuredContent?.result).toEqual([2, 4]);
    const arrow = await execute("async () => { return 'arrow'; }");
    expect(arrow.structuredContent?.result).toBe("arrow");
  });

  test("limit cuts an answer short and says so", async () => {
    const answer = await eventually(`const a = await poneglyph.graph("tasks").query("'app:title'(T, Title)", { limit: 1 }); return a.rows.length === 1 && a;`);
    expect(answer).toMatchObject({ truncated: true });
  });
});

describe("the console's hostname, behind Access", () => {
  test("without a valid Access token nothing is served", async () => {
    expect((await onConsole("/", { token: null })).status).toBe(401);
    expect((await onConsole("/api/graphs", { token: "a.b.c" })).status).toBe(401);
    const otherApp = await keys.sign(personClaims(TEAM, "b".repeat(64), "ada@example.com"));
    expect((await onConsole("/api/graphs", { token: otherApp })).status).toBe(403);
    const expired = await keys.sign({ ...personClaims(TEAM, AUD, "ada@example.com"), exp: Math.floor(Date.now() / 1000) - 120 });
    expect((await onConsole("/api/graphs", { token: expired })).status).toBe(401);
    const forged = await (await accessKeys()).sign(personClaims(TEAM, AUD, "ada@example.com"));
    expect((await onConsole("/api/graphs", { token: forged })).status).toBe(401);
    const otherTeam = await keys.sign({ ...personClaims(TEAM, AUD, "ada@example.com"), iss: "https://evil.cloudflareaccess.com" });
    expect((await onConsole("/api/graphs", { token: otherTeam })).status).toBe(403);
    expect(certsFetched).toBeGreaterThan(0);
  });

  test("another hostname, or a request with no binding, finds nothing", async () => {
    const response = await runtime.dispatchFetch("https://elsewhere.example.com/api/graphs");
    expect(response.status).toBe(404);
  });

  test("the API answers as the console's client id", async () => {
    const instance = await (await onConsole("/api/instance")).json() as Record<string, unknown>;
    expect(instance).toMatchObject({ name: "my-db", version: "0.2.0", clientId: "console", viewer: { kind: "person", email: "ada@example.com" } });
    const graphs = await (await onConsole("/api/graphs")).json() as { id: string; permissions: string[] }[];
    expect(graphs.map((g) => g.id)).toEqual(["secret", "tasks"]);
    expect(graphs[0]!.permissions).toEqual(["read"]);
    const detail = await (await onConsole("/api/graphs/tasks")).json() as { partitions: number; partitionStatus: unknown[]; layout: { version: number } };
    expect(detail.partitions).toBe(2);
    expect(detail.partitionStatus).toHaveLength(2);
    const schema = await (await onConsole("/api/graphs/tasks/schema")).json() as { fields: { field: string; valueTags: string[] }[] };
    expect(schema.fields.map((f) => f.field)).toEqual(["app:blocks", "app:title"]);
    const query = await onConsole("/api/graphs/tasks/query", { method: "POST", body: JSON.stringify({ query: "'app:title'(T, Title)" }) });
    expect(((await query.json()) as { rows: unknown[] }).rows).toHaveLength(2);
    const entity = await (await onConsole(`/api/graphs/tasks/entities/${encodeURIComponent("tasks:task:2")}`)).json() as { facts: unknown[] };
    expect(entity.facts).toHaveLength(2);
  });

  test("making a graph needs the write grant, and cross-site writes are refused", async () => {
    const refused = await onConsole("/api/graphs/new-one", { method: "PUT", body: "{}" });
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as { error: string }).error).toContain("no grant");
    const crossSite = await onConsole("/api/graphs/new-one", { method: "PUT", body: "{}", headers: { "sec-fetch-site": "cross-site" } });
    expect(crossSite.status).toBe(403);
  });

  test("agents reach /mcp on the hostname as the console", async () => {
    const response = await onConsole("/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "execute", arguments: { code: "return (await poneglyph.graphs()).map((g) => g.id)" } } }) });
    const answer = await response.json() as { id: number; result: ToolResult };
    expect(answer.id).toBe(7);
    expect(answer.result.structuredContent?.result).toEqual(["secret", "tasks"]);
  });

  test("serves the console's files, and its page for the app's routes", async () => {
    const page = await onConsole("/graphs/tasks/entities");
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toContain("text/html");
    expect(page.headers.get("content-security-policy")).toContain("default-src 'self'");
    expect(await page.text()).toContain("<title>Poneglyph</title>");
    const script = await onConsole("/assets/app-1a2b3c.js");
    expect(script.headers.get("cache-control")).toContain("immutable");
    expect((await onConsole("/api/nope")).status).toBe(404);
  });

  test("a working index lags by how far its watermark trails; one that stopped is caught up", async () => {
    // Manifests as a root publishes them: one a moment ago, 3 s behind; one a minute old, once the index stopped.
    const bucket = await runtime.getR2Bucket("INDEX", "service");
    const now = Date.now();
    const manifest = (graph: string, updatedAt: number, indexedTo: number) =>
      JSON.stringify({ graph, partitions: 2, shards: 1, watermark: Math.floor(indexedTo / 50), buckets: {}, updatedAt });
    await bucket.put("graphs/working/manifest.json", manifest("working", now, now - 3_000));
    await bucket.put("graphs/stopped/manifest.json", manifest("stopped", now - 60_000, now - 63_000));
    try {
      const graphs = await (await onConsole("/api/graphs")).json() as { id: string; lagMs: number | null }[];
      const lag = (id: string) => graphs.find((g) => g.id === id)?.lagMs;
      expect(lag("working")).toBeGreaterThan(2_500);
      expect(lag("working")).toBeLessThanOrEqual(3_000);
      expect(lag("stopped")).toBe(0);
    } finally {
      await bucket.delete(["graphs/working/manifest.json", "graphs/stopped/manifest.json"]);
    }
  });
});
