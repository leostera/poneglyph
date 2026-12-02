// The console on a real instance, locally. The instance Worker (packages/poneglyph/src/server) runs
// in Miniflare beside a stand-in Cloudflare Access team, and Vite serves the console, passing its
// /api and /mcp requests on signed as Access would sign them. The instance's data stays in .data/.
//
//   bun run dev             the console, at http://localhost:5180
//   bun run dev -- --load   first writes 50,000 One Piece facts into the graph "onepiece": the
//                           corpus's enrichment, then wiki facts (packages/write-path-bench/.data),
//                           then the schema that describes them (scripts/onepiece-schema.ts)
//   bun run dev -- --schema first writes only that schema
//
// Either also writes a few tasks into the graph "tasks", with no schema: a graph as an app first
// writes one.
import { createReadStream, existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { build } from "esbuild";
import { Log, LogLevel, Miniflare } from "miniflare";
import { createServer, type Plugin } from "vite";
import { accessKeys, personClaims } from "../../poneglyph/tests/node/support/access-keys.ts";
import { ONE_PIECE_SCHEMA } from "./onepiece-schema.ts";
import { queryStats, RANGES, traffic, type Dimension, type Filters, type Range } from "./sample-traffic.ts";

const HOSTNAME = "console.localhost";
const TEAM = "local.cloudflareaccess.com";
const AUD = "0".repeat(64);
const LOAD_FACTS = 50_000;
const BATCH = 500;

const here = resolve(import.meta.dirname, "..");
const instanceSource = resolve(here, "../poneglyph");
const corpus = resolve(here, "../write-path-bench/.data");
const state = resolve(here, ".data");
const keys = await accessKeys();

await build({
  absWorkingDir: instanceSource, entryPoints: { service: "src/server/index.ts" }, outdir: resolve(state, "build"), outExtension: { ".js": ".mjs" },
  bundle: true, format: "esm", platform: "browser", target: "es2024", external: ["cloudflare:*", "node:*"], conditions: ["workerd", "worker", "browser"], logLevel: "warning",
});

const DRIVER = `export default {
  async fetch(request, env) {
    const { graphId, facts } = await request.json();
    const graph = await env.DB.getGraph({ graphId });
    try { return Response.json(await graph.transact(facts)); } finally { graph[Symbol.dispose]?.(); }
  },
};`;
const module = (contents: string) => ({ mainModule: "index.mjs", modules: { "index.mjs": { type: "esm" as const, contents } } });
const durable = (exportName: string) => ({ type: "durable-object" as const, worker: "my-db", exportName });
const runtime = new Miniflare({ host: "127.0.0.1", port: 0, resourcePersistencePath: resolve(state, "state"), telemetry: { enabled: false }, log: new Log(LogLevel.WARN), workers: [
  {
    config: { name: "my-db", manifest: module(await readFile(resolve(state, "build/service.mjs"), "utf8")), compatibilityDate: "2026-10-13", compatibilityFlags: ["nodejs_compat"], env: {
      PARTITIONS: durable("PartitionDO"), SHARDS: durable("IndexShardDO"), ROOTS: durable("GraphRootDO"), INDEX: { type: "r2" },
      // The two apps the sample traffic comes from, with grants as an app would have them.
      GRAPH_GRANTS: { type: "json", value: {
        console: { "*": ["read", "write"] }, loader: { "*": ["read", "write"] }, "shared-todo": { tasks: ["read", "write"] }, quickstart: { tasks: ["read", "write"] },
      } },
      LOADER: { type: "worker-loader" },
      CONSOLE: { type: "json", value: { hostname: HOSTNAME, teamDomain: TEAM, aud: AUD, clientId: "console", name: "my-db", bucket: "my-db-index" } },
    }, exports: {
      PartitionDO: { type: "durable-object", storage: "sqlite" }, IndexShardDO: { type: "durable-object", storage: "sqlite" }, GraphRootDO: { type: "durable-object", storage: "sqlite" },
    } },
    dev: { outboundService: { type: "fetcher", handler: (request) => {
      const res: ReturnType<typeof Response.json> = request.url === `https://${TEAM}/cdn-cgi/access/certs` ? Response.json(keys.certs) : new Response("offline", { status: 502 });
      // Miniflare expects its own undici-backed Response type; runtime accepts standard Fetch Response.
      return Object.assign(res);
    } } },
  },
  { config: { name: "loader", manifest: module(DRIVER), compatibilityDate: "2026-10-13", compatibilityFlags: ["nodejs_compat"], env: { DB: { type: "worker", worker: "my-db", props: { clientId: "loader" } } } } },
] });
await runtime.ready;

if (process.argv.includes("--load")) await loadOnePiece();
if (process.argv.includes("--load") || process.argv.includes("--schema")) {
  await write("onepiece", ONE_PIECE_SCHEMA, "schema facts");
  await write("tasks", tasks(), "task facts, with no schema,");
}

/**
 * Passes the console's API calls to the instance, as Access passes them on: signed, from the
 * console's own origin. The instance records no traffic yet, so the Observability pages' traffic
 * and queries are sample data from here (scripts/sample-traffic.ts).
 */
async function forwardDevRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  try {
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) if (typeof value === "string" && name !== "host" && name !== "origin") headers.set(name, value);
    headers.set("cf-access-jwt-assertion", await keys.sign(personClaims(TEAM, AUD, "you@example.com")));
    const body = req.method === "GET" || req.method === "HEAD" ? undefined : await read(req);
    const init = Object.assign({ method: req.method ?? "GET", headers, ...(body === undefined ? {} : { body }) });
    const response = await runtime.dispatchFetch(`https://${HOSTNAME}${req.url}`, init);
    res.statusCode = response.status;
    response.headers.forEach((value, name) => res.setHeader(name, value));
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch (error: unknown) {
    res.statusCode = 502;
    res.end(String(error));
  }
}

const instance: Plugin = {
  name: "poneglyph-instance",
  configureServer(server) {
    server.middlewares.use((req, res, next) => {
      if (req.url === undefined || !(req.url.startsWith("/api/") || req.url === "/mcp")) return next();
      if (req.url.startsWith("/api/observability/")) return sample(new URL(req.url, "http://console.localhost"), res);
      void forwardDevRequest(req, res);
    });
  },
};

const vite = await createServer({ root: here, configFile: resolve(here, "vite.config.ts"), plugins: [instance], server: { port: 5180 } });
await vite.listen();
vite.printUrls();
const stop = async (): Promise<void> => {
  await vite.close();
  await runtime.dispose();
  process.exit(0);
};
process.on("SIGINT", () => void stop());
process.on("SIGTERM", () => void stop());

function sample(url: URL, res: ServerResponse): void {
  const param = (name: string): string | undefined => url.searchParams.get(name) || undefined;
  const rawRange = param("range") ?? "1h";
  const range: Range | null = rawRange === "15m" || rawRange === "1h" || rawRange === "6h" || rawRange === "24h" || rawRange === "7d" ? rawRange : null;
  const rawBy = param("by") ?? "graph";
  const by: Dimension | null = rawBy === "none" ? null : rawBy === "graph" || rawBy === "client" || rawBy === "operation" || rawBy === "outcome" ? rawBy : "graph";
  const filters: { -readonly [K in keyof Filters]: Filters[K] } = {};
  for (const k of ["graph", "client", "operation", "outcome"] as const) {
    const v = param(k);
    if (v !== undefined) filters[k] = v;
  }
  const answer = range === null ? null
    : url.pathname === "/api/observability/traffic" ? traffic(range, by, filters)
      : url.pathname === "/api/observability/queries" ? queryStats(range, filters) : null;
  res.statusCode = answer === null ? 404 : 200;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(answer ?? { error: "no such sample" }));
}

function read(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolveBody, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolveBody(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function* lines(file: string): AsyncGenerator<string> {
  for await (const line of createInterface({ input: createReadStream(file), crlfDelay: Infinity })) if (line.trim()) yield line;
}

async function loadOnePiece(): Promise<void> {
  const enrichment = resolve(corpus, "onepiece-enrichment-v5-1446ff8fca4b/facts.ndjson");
  const wiki = resolve(corpus, "facts.ndjson");
  if (!existsSync(enrichment) || !existsSync(wiki)) throw new Error(`no corpus at ${corpus}: see packages/write-path-bench/README.md`);
  const facts: unknown[] = [];
  for (const file of [enrichment, wiki]) {
    for await (const line of lines(file)) {
      facts.push(JSON.parse(line));
      if (facts.length === LOAD_FACTS) break;
    }
    if (facts.length === LOAD_FACTS) break;
  }
  const started = Date.now();
  const loader = await runtime.getWorker("loader");
  let next = 0;
  await Promise.all(Array.from({ length: 8 }, async () => {
    while (next < facts.length) {
      const batch = facts.slice(next, (next += BATCH));
      const response = await loader.fetch("https://loader.local/", { method: "POST", body: JSON.stringify({ graphId: "onepiece", facts: batch }) });
      if (!response.ok) throw new Error(`a write failed: ${response.status} ${await response.text()}`);
    }
  }));
  console.log(`loaded ${facts.length} facts into onepiece in ${((Date.now() - started) / 1000).toFixed(1)} s`);
}

function tasks(): unknown[] {
  const source = "todo:app:web";
  const ref = (value: string) => ({ type: "reference", value });
  const lists = { todo: "todo:list:todo", done: "todo:list:done" };
  const facts: unknown[] = [
    { source, entity: lists.todo, field: "todo:list:title", value: { type: "text", value: "To do" } },
    { source, entity: lists.done, field: "todo:list:title", value: { type: "text", value: "Done" } },
  ];
  // With a value of each type: hours as decimals, priorities as numbers, a due date, when it was done.
  const items = [
    ["rotate-key", "Rotate the signing key", "todo", "1.5", 1, "2026-12-04", null],
    ["write-rfd", "Write the schema RFD", "todo", "4", 2, "2026-12-08", null],
    ["ship-console", "Ship the console", "done", "12.25", 1, "2026-11-30", "2026-11-30T21:14:03+01:00"],
    ["publish", "Publish 0.2 to npm", "todo", "0.5", 3, "2026-12-02", null],
  ] as const;
  for (const [id, title, list, hours, priority, due, doneAt] of items) {
    const task = `todo:task:${id}`;
    facts.push(
      { source, entity: task, field: "todo:task:title", value: { type: "text", value: title } },
      { source, entity: task, field: "todo:task-list", value: ref(lists[list]) },
      { source, entity: lists[list], field: "todo:contains", value: ref(task) },
      { source, entity: task, field: "todo:task:estimate_hours", value: { type: "decimal", value: hours } },
      { source, entity: task, field: "todo:task:priority", value: { type: "number", value: priority } },
      { source, entity: task, field: "todo:task:due", value: { type: "date", value: due } },
      { source, entity: task, field: "todo:task:urgent", value: { type: "boolean", value: priority === 1 } },
      ...(doneAt === null ? [] : [{ source, entity: task, field: "todo:task:done_at", value: { type: "date_time", value: doneAt } }]),
    );
  }
  return facts;
}

async function write(graphId: string, facts: readonly unknown[], what: string): Promise<void> {
  const loader = await runtime.getWorker("loader");
  const response = await loader.fetch("https://loader.local/", { method: "POST", body: JSON.stringify({ graphId, facts }) });
  if (!response.ok) throw new Error(`a write failed: ${response.status} ${await response.text()}`);
  console.log(`wrote ${facts.length} ${what} into ${graphId}`);
}
