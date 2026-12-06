import type FateDBService from "../../../src/server/index.js";
import type { FactInput, Result } from "../../../src/index.js";
import type { GraphReadOptions } from "../../../src/server/index.js";
import { json } from "./tagged-json.js";

type Env = Record<"READER" | "WRITER" | "UNKNOWN" | "MISSING" | "MALFORMED" | "NO_STORAGE" | "FAULTY", Service<FateDBService>>;
const facts = [
  { source: "test:a", entity: "test:e", field: "test:title", value: { type: "text" as const, value: "hello" } },
  { source: "test:b", entity: "test:e", field: "test:title", value: { type: "text" as const, value: "hello" } },
  { source: "test:a", entity: "test:e", field: "test:bytes", value: { type: "number" as const, value: "9007199254740993" } },
  { source: "test:a", entity: "test:e2", field: "test:status", value: { type: "text" as const, value: "active" } },
];

/** An answer as the test reads it: its value, or its failure with status 400. */
function answer(result: Result<unknown, unknown>): Response {
  return result.ok ? json(result.value) : json(result.error, { status: 400 });
}

/** The value of an answer a scenario needs to go on. */
function must<T>(result: Result<T, unknown>): T {
  if (!result.ok) throw new Error(`expected an answer, not ${JSON.stringify(result.error)}`);
  return result.value;
}

// Each path is one RPC scenario. A POST body carries read options: the read token of an earlier
// answer, and the consistency.
export default {
  async fetch(request: Request, env: Env) {
    const path = new URL(request.url).pathname;
    const options: GraphReadOptions = request.method === "POST" ? await request.json<GraphReadOptions>() : {};
    try {
      if (path === "/change-pointed") {
        using graph = await env.WRITER.getGraph({graphId: "example"});
        return answer(await graph.transact([
          {source: "test:a", entity: "test:e2", field: "test:status", value: {type: "text", value: "active"}, retraction: true},
          {source: "test:a", entity: "test:e2", field: "test:status", value: {type: "text", value: "inactive"}},
        ], {clientRequestToken: "test:change-pointed", ...(options.readToken === undefined ? {} : {readToken: options.readToken})}));
      }
      if (path === "/one-shot") return answer(await env.READER.query({graphId: "example", query: 'test:title("test:e", T), test:status("test:e2", S)', ...options}));
      if (path === "/one-shot-denied") return answer(await env.READER.query({graphId: "other", query: "test:title(E, T)"}));
      if (path === "/one-shot-unknown") return answer(await env.UNKNOWN.query({graphId: "example", query: "test:title(E, T)"}));
      if (path === "/one-shot-forged") {
        const forged = Object.assign({ graphId: "example", query: "test:title(E, T)", ...options, permissions: ["write"] });
        return answer(await env.READER.query(forged));
      }
      if (path === "/acquire-only" || path === "/deny-before-storage") {
        using graph = await env.NO_STORAGE.getGraph({ graphId: "example" });
        if (path === "/deny-before-storage") return answer(await graph.transact(facts));
        return json({ id: await graph.id });
      }
      if (path === "/raw-selection") {
        const forged = Object.assign({ graphId: "example", clientId: "writer", permissions: ["write"] });
        using graph = await env.READER.getGraph(forged);
        return answer(await graph.query("test:title(E, T)"));
      }
      if (path === "/not-a-graph") {
        using graph = await env.WRITER.getGraph({ graphId: "Not A Graph" });
        return json({ id: await graph.id, query: await graph.query("test:title(E, T)"), write: await graph.transact(facts) });
      }
      if (path === "/bad-write" || path === "/conflict") {
        using graph = await env.WRITER.getGraph({ graphId: "example" });
        const first = facts[0];
        if (first === undefined) throw new Error("facts must be non-empty");
        return answer(await graph.transact(
          [{ ...first, value: { type: "text", value: "changed" } }],
          { clientRequestToken: path === "/bad-write" ? "" : "test:original" },
        ));
      }
      if (path === "/parallel-seed") {
        const write = async () => {
          using graph = await env.WRITER.getGraph({graphId: "example"});
          return graph.transact(facts, {clientRequestToken: "test:original"});
        };
        return json((await Promise.all([write(), write()])).map(must));
      }
      if (path === "/seed" || path === "/second") {
        using graph = await env.WRITER.getGraph({ graphId: path === "/seed" ? "example" : "other" });
        return answer(await graph.transact(
          path === "/second" ? facts.map(fact => ({...fact, source: "test:other", value: {type: "text" as const, value: "other"}})) : facts,
          {clientRequestToken: "test:original"},
        ));
      }
      if (path === "/own-writes") {
        // One handle carries its session's token: it reads its write before the index has it.
        using graph = await env.WRITER.getGraph({ graphId: "example" });
        const receipt = must(await graph.transact([{ source: "test:a", entity: "test:e3", field: "test:title", value: { type: "text", value: "fresh" } }]));
        const read = must(await graph.query('test:title("test:e3", T)'));
        return json({ receipt, read });
      }
      if (path === "/typed") {
        // Values written as JavaScript values come back as them; written back, they are the same facts.
        using graph = await env.WRITER.getGraph({ graphId: "other" });
        const fact = (field: string, value: FactInput["value"], retraction = false): FactInput => ({ source: "test:a", entity: "test:t", field, value, retraction });
        must(await graph.transact([
          fact("test:count", { type: "number", value: 2n ** 70n }), fact("test:price", { type: "decimal", value: "19.90" }),
          fact("test:at", { type: "date_time", value: "1997-07-22T09:00:00+09:00" }), fact("test:raw", { type: "bytes", value: new Uint8Array([1, 2]) }),
          fact("test:done", { type: "boolean", value: true }),
        ]));
        const read = must(await graph.query("test:count(E, Count), test:price(E, Price), test:at(E, At), test:raw(E, Raw), test:done(E, Done)"));
        const row = read.rows[0];
        if (row === undefined) throw new Error("expected a row from typed query");
        const count = row["Count"], price = row["Price"], at = row["At"], raw = row["Raw"], done = row["Done"];
        if (typeof count !== "bigint" || typeof price !== "string" || !(at instanceof Date) || !(raw instanceof Uint8Array) || typeof done !== "boolean") {
          throw new Error(`unexpected typed row values: ${JSON.stringify(row)}`);
        }
        must(await graph.transact([
          fact("test:count", { type: "number", value: count }, true), fact("test:price", { type: "decimal", value: price }, true),
          fact("test:at", { type: "date_time", value: at }, true), fact("test:raw", { type: "bytes", value: raw }, true),
          fact("test:done", { type: "boolean", value: done }, true),
        ]));
        const left = await Promise.all(["test:count", "test:price", "test:at", "test:raw", "test:done"].map(async (f) => [f, must(await graph.query(`${f}(E, X)`)).rows.length]));
        return json({ row, left: Object.fromEntries(left.filter(([, n]) => n !== 0)) });
      }
      if (path === "/faulty-write") { using graph = await env.FAULTY.getGraph({ graphId: "example" }); return answer(await graph.transact(facts)); }
      if (path === "/faulty-read") { using graph = await env.FAULTY.getGraph({ graphId: "example" }); return answer(await graph.query("test:title(E, T)", options)); }
      if (path === "/unknown") { using graph = await env.UNKNOWN.getGraph({ graphId: "example" }); return answer(await graph.query("test:title(E, T)")); }
      if (path === "/missing") { using graph = await env.MISSING.getGraph({ graphId: "example" }); return answer(await graph.query("test:title(E, T)")); }
      if (path === "/malformed") { using graph = await env.MALFORMED.getGraph({ graphId: "example" }); return answer(await graph.query("test:title(E, T)")); }
      using graph = await env.READER.getGraph({ graphId: path === "/forbidden-graph" ? "other" : "example" });
      if (path === "/write") return answer(await graph.transact(facts));
      if (path === "/bad-query") return answer(await graph.query("not Datalog"));
      if (path === "/integer") return answer(await graph.query('test:bytes("test:e", Value)', options));
      if (path === "/pointed-join") return answer(await graph.query('test:title("test:e", T), test:status("test:e2", S)', options));
      if (path === "/query-many") return answer(await graph.queryMany(['test:title("test:e", T)', 'test:status("test:e2", S)'], options));
      if (path === "/schema") return answer(await graph.getSchema(options));
      if (path === "/identity") return json({ id: await graph.id });
      return answer(await graph.query("test:title(E, T)", options));
    } catch (error) {
      // An operation answers its failures: anything thrown is a fault the test should see.
      return json({ thrown: error instanceof Error ? error.name : typeof error, message: error instanceof Error ? error.message : String(error) }, { status: 500 });
    }
  },
} satisfies ExportedHandler<Env>;
