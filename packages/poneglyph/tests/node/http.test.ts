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
import { accessKeys, personClaims, type AccessKeys } from "./support/access-keys.js";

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
      try {
        const result = await graph.transact(facts);
        return Response.json(result.ok ? result.value : result.error, { status: result.ok ? 200 : 400 });
      } finally { graph[Symbol.dispose]?.(); }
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
        PARTITIONS: durable("PartitionDO"), SHARDS: durable("IndexShardDO"), ROOTS: durable("GraphRootDO"), TELEMETRY: durable("TelemetryDO"), INDEX: { type: "r2" },
        INITIAL_PARTITIONS: { type: "text", value: "2" }, INDEX_CHECK_MS: { type: "text", value: "600000" },
        GRAPH_GRANTS: { type: "json", value: { agent: { tasks: ["read", "write"] }, writer: { "*": ["read", "write"] }, console: { "*": ["read"] } } },
        LOADER: { type: "worker-loader" },
        CONSOLE: { type: "json", value: { hostname: HOSTNAME, teamDomain: TEAM, aud: AUD, clientId: "console", name: "my-db", bucket: "my-db-index" } },
      }, exports: {
        PartitionDO: { type: "durable-object", storage: "sqlite" }, IndexShardDO: { type: "durable-object", storage: "sqlite" }, GraphRootDO: { type: "durable-object", storage: "sqlite" }, TelemetryDO: { type: "durable-object", storage: "sqlite" },
      } },
      dev: { outboundService: { type: "fetcher", handler: (request) => {
        if (request.url === `https://${TEAM}/cdn-cgi/access/certs`) {
          certsFetched++;
          return Object.assign(Response.json(keys.certs));
        }
        return Object.assign(new Response("the test serves no other host", { status: 502 }));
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

async function driver(path: string, body: unknown, headers?: Record<string, string>): Promise<Response> {
  const worker = await runtime.getWorker("driver");
  const res = await worker.fetch(`https://driver.test${path}`, { method: "POST", ...(headers === undefined ? {} : { headers }), body: JSON.stringify(body) });
  return Object.assign(res);
}

const MCP_HEADERS = { "content-type": "application/json", accept: "application/json, text/event-stream" };

async function readMcpJson<T>(response: Response): Promise<T> {
  const text = await response.text();
  const ct = response.headers.get("content-type") ?? "";
  if (ct.includes("text/event-stream")) {
    const data = text.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).filter(Boolean).pop();
    assert.ok(data, `empty SSE response: ${text}`);
    return JSON.parse(data);
  }
  return JSON.parse(text);
}

type ToolResult = { isError: boolean; content: { type: string; text: string }[]; structuredContent?: { result: unknown; logs: string[] } };

async function rpc<T = unknown>(method: string, params?: unknown, as = "agent"): Promise<{ result?: T; error?: { code: number; message: string } }> {
  const response = await driver(`/mcp?as=${as}`, { jsonrpc: "2.0", id: 1, method, ...(params === undefined ? {} : { params }) }, MCP_HEADERS);
  assert.equal(response.status, 200, await response.clone().text());
  return readMcpJson(response);
}

async function execute(code: string): Promise<ToolResult> {
  const answer = await rpc<ToolResult>("tools/call", { name: "execute", arguments: { code } });
  assert.equal(answer.error, undefined, JSON.stringify(answer.error));
  if (answer.result === undefined) throw new Error("expected tool result");
  return answer.result;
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
  const res = await runtime.dispatchFetch(`https://${HOSTNAME}${path}`, Object.assign({ ...init, headers }));
  return Object.assign(res);
}

async function jsonBody<T>(response: Response): Promise<T> {
  return JSON.parse(await response.text());
}

describe("/mcp through a binding", () => {
  test("initializes, and lists one tool: execute, read-only, with the API's types", async () => {
    const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    expect(init.result).toMatchObject({ protocolVersion: "2025-06-18", serverInfo: { name: "poneglyph", version: "0.8.0" }, capabilities: { tools: {} } });
    const listed = (await rpc<{ tools: { name: string; description: string; annotations: { readOnlyHint: boolean } }[] }>("tools/list")).result;
    if (listed === undefined) throw new Error("expected tools/list result");
    expect(listed.tools.map((t) => t.name)).toEqual(["execute"]);
    expect(listed.tools[0]?.annotations.readOnlyHint).toBe(true);
    expect(listed.tools[0]?.description).toContain("graph(id: string)");
    expect((await rpc("tools/call", { name: "query", arguments: {} })).error?.code).toBe(-32602);
    expect((await rpc("nope")).error?.code).toBe(-32601);
  });

  test("code queries and joins in one call, as the binding's client id, and sees only its graphs", async () => {
    const answer = await eventually(`
      const graphs = (await poneglyph.graphs()).map((g) => g.id);
      const tasks = poneglyph.graph("tasks");
      const { rows } = await tasks.query("'app:blocks'(Task, Blocked), 'app:title'(Blocked, Title)");
      if (rows.length === 0) return null;
      return { graphs, blocked: rows.map((r) => r.Title) };
    `);
    expect(answer).toEqual({ graphs: ["tasks"], blocked: ["Write the RFD"] });
    // schema() is what its types say: the fields in use, and their values' tags.
    const schema = await execute(`return (await poneglyph.graph("tasks").schema()).fields`);
    expect(schema.structuredContent?.result).toEqual([{ field: "app:blocks", valueTags: ["reference"] }, { field: "app:title", valueTags: ["text"] }]);
    // What JSON cannot hold comes back as the tool's description says.
    const encoded = await execute(`return { small: 5n, big: 2n ** 70n, bytes: new Uint8Array([1, 2]), when: new Date(0) }`);
    expect(encoded.structuredContent?.result).toEqual({ small: 5, big: "1180591620717411303424", bytes: [1, 2], when: "1970-01-01T00:00:00.000Z" });
    const entity = await execute(`return await poneglyph.graph("tasks").entity("tasks:task:1")`);
    expect(entity.structuredContent?.result).toMatchObject({
      id: "tasks:task:1", facts: [{ field: "app:title", value: "Write the RFD" }], referencedBy: [{ field: "app:blocks", entity: "tasks:task:2" }],
    });
  });

  test("a graph without a grant is refused inside the code", async () => {
    const outcome = await execute(`return await poneglyph.graph("secret").query("'app:title'(T, Title)")`);
    expect(outcome.isError).toBe(true);
    expect(outcome.content[0]?.text).toContain("Graph access denied");
  });

  test("the code has no network, and what it logs comes back", async () => {
    const outcome = await execute(`console.log("looking", { at: 1 }); await fetch("https://example.com"); return 1;`);
    expect(outcome.isError).toBe(true);
    expect(JSON.parse(outcome.content[0]?.text ?? "{}")).toMatchObject({ logs: ['looking {"at":1}'] });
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
    const instance = await jsonBody<Record<string, unknown>>(await onConsole("/api/instance"));
    expect(instance).toMatchObject({ name: "my-db", version: "0.8.0", clientId: "console", viewer: { kind: "person", email: "ada@example.com" } });
    const graphs = await jsonBody<{ id: string; permissions: string[] }[]>(await onConsole("/api/graphs"));
    expect(graphs.map((g) => g.id)).toEqual(["secret", "tasks"]);
    expect(graphs[0]?.permissions).toEqual(["read"]);
    const detail = await jsonBody<{ partitions: number; partitionStatus: unknown[]; shardStatus: unknown[]; layout: { version: number } }>(await onConsole("/api/graphs/tasks"));
    expect(detail.partitions).toBe(2);
    expect(detail.partitionStatus).toHaveLength(2);
    // Observability's topology: each partition's log and counts, and what each shard holds and how it flushes.
    for (const p of detail.partitionStatus) expect(p).toMatchObject({ rows: expect.any(Number), archived: expect.any(Number), startedAt: expect.any(Number), txs: expect.any(Number), replays: 0, conflicts: 0 });
    for (const s of detail.shardStatus) expect(s).toMatchObject({ facts: expect.any(Number), bytes: expect.any(Number), segments: expect.any(Number), flushes: { count: expect.any(Number), behind: 0 }, compactions: { runs: expect.any(Number) } });
    const schema = await jsonBody<{ terms: { id: string; declared: boolean; builtIn: boolean; observed: string[] }[] }>(await onConsole("/api/graphs/tasks/schema"));
    // Nothing declares these fields: the facts use them, and the schema says nothing of them.
    expect(schema.terms.filter((t) => !t.builtIn).map((t) => [t.id, t.declared, t.observed])).toEqual([["app:blocks", false, ["reference"]], ["app:title", false, ["text"]]]);
    const query = await onConsole("/api/graphs/tasks/query", { method: "POST", body: JSON.stringify({ query: "'app:title'(T, Title)" }) });
    expect((await jsonBody<{ rows: unknown[] }>(query)).rows).toHaveLength(2);
    const entity = await jsonBody<{ facts: unknown[] }>(await onConsole(`/api/graphs/tasks/entities/${encodeURIComponent("tasks:task:2")}`));
    expect(entity.facts).toHaveLength(2);
  });

  test("making a graph needs the write grant, and cross-site writes are refused", async () => {
    const refused = await onConsole("/api/graphs/new-one", { method: "PUT", body: "{}" });
    expect(refused.status).toBe(403);
    expect((await jsonBody<{ error: string }>(refused)).error).toContain("no grant");
    const crossSite = await onConsole("/api/graphs/new-one", { method: "PUT", body: "{}", headers: { "sec-fetch-site": "cross-site" } });
    expect(crossSite.status).toBe(403);
  });

  test("agents reach /mcp on the hostname as the console", async () => {
    const response = await onConsole("/mcp", { method: "POST", headers: MCP_HEADERS, body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "execute", arguments: { code: "return (await poneglyph.graphs()).map((g) => g.id)" } } }) });
    const answer = await readMcpJson<{ id: number; result: ToolResult }>(response);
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

  test("a schema declared in schema:* facts is read back, and the facts are checked against it", async () => {
    const ref = (value: string) => ({ type: "reference", value });
    const text = (value: string) => ({ type: "text", value });
    const yes = { type: "boolean", value: true };
    const schema = (entity: string, field: string, value: unknown) => ({ source: "lib:schema:v1", entity, field, value });
    const fact = (entity: string, field: string, value: unknown) => ({ source: "test:seed", entity, field, value });
    const response = await driver("/transact?as=writer", { graphId: "library", facts: [
      schema("lib:kind:work", "schema:entity:type", ref("schema:kind:class")),
      schema("lib:kind:book", "schema:entity:type", ref("schema:kind:class")),
      schema("lib:kind:book", "schema:entity:label", text("Book")),
      schema("lib:kind:book", "schema:class:subclass_of", ref("lib:kind:work")),
      schema("lib:kind:person", "schema:entity:type", ref("schema:kind:class")),
      schema("lib:book:title", "schema:entity:type", ref("schema:kind:field")),
      schema("lib:book:title", "schema:entity:label", text("Title")),
      schema("lib:book:title", "schema:field:domain", ref("lib:kind:book")),
      schema("lib:book:title", "schema:field:range", ref("schema:value:text")),
      schema("lib:book:title", "schema:field:functional", yes),
      schema("lib:book:title", "schema:field:subfield_of", ref("schema:entity:label")),
      schema("lib:book:author", "schema:entity:type", ref("schema:kind:field")),
      schema("lib:book:author", "schema:field:domain", ref("lib:kind:book")),
      schema("lib:book:author", "schema:field:range", ref("lib:kind:person")),
      schema("lib:book:pages", "schema:entity:type", ref("schema:kind:field")),
      schema("lib:book:pages", "schema:field:range", ref("schema:value:number")),
      fact("lib:book:1", "schema:entity:type", ref("lib:kind:book")),
      fact("lib:book:1", "lib:book:title", text("Dune")),
      fact("lib:book:1", "lib:book:title", text("Dune, the first")),
      fact("lib:book:1", "lib:book:author", ref("lib:person:1")),
      fact("lib:book:2", "schema:entity:type", ref("lib:kind:book")),
      fact("lib:book:2", "lib:book:title", text("Emma")),
      fact("lib:book:2", "lib:book:author", ref("lib:book:1")),
      fact("lib:person:1", "schema:entity:type", ref("lib:kind:person")),
      fact("lib:person:1", "lib:book:title", text("Frank Herbert")),
      fact("lib:note:1", "lib:book:title", text("A note")),
      fact("lib:book:1", "lib:book:pages", { type: "number", value: "412" }),
      fact("lib:book:2", "lib:book:pages", text("about 300")),
    ] });
    expect(response.status, await response.clone().text()).toBe(200);

    type Term = { id: string; kind: string; declared: boolean; label: string | null; subclassOf: string[]; domain: string[]; range: string[]; subfieldOf: string[]; functional: boolean; observed: string[] };
    let terms: Term[] = [];
    for (const started = Date.now(); !terms.some((t) => t.id === "lib:book:author" && t.observed.length > 0);) {
      if (Date.now() - started > 30_000) throw new Error("the index never published the library's facts");
      await new Promise((r) => setTimeout(r, 250));
      terms = (await jsonBody<{ terms: Term[] }>(await onConsole("/api/graphs/library/schema"))).terms;
    }
    const term = (id: string) => terms.find((t) => t.id === id);
    expect(term("lib:kind:book")).toMatchObject({ kind: "class", declared: true, label: "Book", subclassOf: ["lib:kind:work"] });
    expect(term("lib:book:title")).toMatchObject({ kind: "field", declared: true, domain: ["lib:kind:book"], range: ["schema:value:text"], subfieldOf: ["schema:entity:label"], functional: true, observed: ["text"] });
    expect(term("schema:value:text")).toMatchObject({ kind: "value", builtIn: true });

    const usage = async (id: string) => jsonBody<Record<string, unknown>>(await onConsole(`/api/graphs/library/schema/${encodeURIComponent(id)}`));
    // An instance of a subclass is an instance of the class; names come from the title, a subfield of Label.
    expect(await usage("lib:kind:work")).toMatchObject({ count: 2, direct: 0 });
    const books = await usage("lib:kind:book");
    expect(books).toMatchObject({ count: 2, direct: 2, sample: [{ entity: "lib:book:1" }, { entity: "lib:book:2" }] });
    const bookNames = books["names"];
    expect(typeof bookNames === "object" && bookNames !== null ? Reflect.get(bookNames, "lib:book:2") : undefined).toBe("Emma");
    expect(await usage("lib:book:title")).toMatchObject({
      count: 5,
      domainFit: { checked: 5, fits: 3, untyped: 1, outside: [{ class: "lib:kind:person", facts: 1, sample: [{ entity: "lib:person:1", value: text("Frank Herbert") }] }] },
      rangeFit: { checked: 5, fits: 5, untyped: 0, outside: [] },
      repeated: { count: 1, sample: ["lib:book:1"] },
    });
    // A fact outside a range of classes is out by its value's class; outside a range of value types, by its value's type.
    expect(await usage("lib:book:author")).toMatchObject({ count: 2, rangeFit: { checked: 2, fits: 1, untyped: 0, outside: [{ class: "lib:kind:book", facts: 1, sample: [{ entity: "lib:book:2", value: ref("lib:book:1") }] }] } });
    expect(await usage("lib:book:pages")).toMatchObject({ count: 2, rangeFit: { checked: 2, fits: 1, untyped: 0, outside: [{ class: "schema:value:text", facts: 1, sample: [{ entity: "lib:book:2", value: text("about 300") }] }] } });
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
      const graphs = await jsonBody<{ id: string; lagMs: number | null }[]>(await onConsole("/api/graphs"));
      const lag = (id: string) => graphs.find((g) => g.id === id)?.lagMs;
      expect(lag("working")).toBeGreaterThan(2_500);
      expect(lag("working")).toBeLessThanOrEqual(3_000);
      expect(lag("stopped")).toBe(0);
    } finally {
      await bucket.delete(["graphs/working/manifest.json", "graphs/stopped/manifest.json"]);
    }
  });

  test("records live RPC, console, and MCP traffic and fingerprinted query shapes in /api/observability", async () => {
    // Run a parameterized console query so its literal is fingerprinted into `?`.
    const qRes = await onConsole("/api/graphs/tasks/query", {
      method: "POST",
      body: JSON.stringify({ query: 'app:title(T, "Ship 0.2")' }),
    });
    expect(qRes.status).toBe(200);

    const traffic = await jsonBody<{
      from: number;
      to: number;
      total: { requests: number; facts: number; p50: number | null; p99: number | null };
      groups: { key: string; requests: number; facts: number }[];
      dimensions: { graph: string[]; client: string[]; operation: string[]; outcome: string[] };
    }>(await onConsole("/api/observability/traffic?range=15m&by=operation"));
    expect(traffic.total.requests).toBeGreaterThan(0);
    expect(traffic.total.facts).toBeGreaterThanOrEqual(6);
    expect(traffic.total.p50).not.toBeNull();
    expect(traffic.total.p99).not.toBeNull();
    expect(traffic.dimensions.operation).toContain("transact");
    expect(traffic.dimensions.operation).toContain("query");
    expect(traffic.dimensions.client).toContain("writer");
    expect(traffic.dimensions.client).toContain("console");

    const queries = await jsonBody<{
      queries: { graph: string; datalog: string; example: string; clients: string[]; calls: number }[];
    }>(await onConsole("/api/observability/queries?range=15m&graph=tasks"));
    const shaped = queries.queries.find((q) => q.datalog === "app:title(T, ?)");
    expect(shaped).toBeDefined();
    expect(shaped?.clients).toContain("console");
    expect(shaped?.calls).toBeGreaterThanOrEqual(1);
    expect(shaped?.example).toContain("Ship 0.2");
  });
});
