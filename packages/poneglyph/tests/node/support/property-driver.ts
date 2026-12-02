// The app side of the property test: each request is one call through the instance's binding,
// with the read token the test's session sent, and an operator's resize of the graph's root.
import type PoneglyphService from "../../../src/server/index.js";
import type { FactInput, Result } from "../../../src/index.js";
import type { GraphRootDO } from "../../../src/storage/root.js";
import { json, parse } from "./tagged-json.js";

type Env = { DB: Service<PoneglyphService>; ROOTS: DurableObjectNamespace<GraphRootDO> };
type Body = { graphId: string; facts?: FactInput[]; clientRequestToken?: string; readToken?: string; query?: string; consistency?: "own-writes" | "snapshot"; partitions?: number };

/** An answer as the test reads it: its value, or its failure with status 400. */
function answer(result: Result<unknown, unknown>): Response {
  return result.ok ? json(result.value) : json(result.error, { status: 400 });
}

function isBody(value: unknown): value is Body {
  return typeof value === "object" && value !== null && "graphId" in value && typeof value.graphId === "string";
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const path = new URL(request.url).pathname;
    // Values JSON cannot hold, such as bigints and Dates, arrive tagged, and go to the binding as themselves.
    const raw = parse(await request.text());
    if (!isBody(raw)) return json({ name: "BadRequest", message: "invalid body" }, { status: 400 });
    const body = raw;
    try {
      if (path === "/transact") {
        if (body.facts === undefined) return json({ name: "BadRequest", message: "missing facts" }, { status: 400 });
        using graph = await env.DB.getGraph({ graphId: body.graphId });
        const options = { ...(body.clientRequestToken === undefined ? {} : { clientRequestToken: body.clientRequestToken }), ...(body.readToken === undefined ? {} : { readToken: body.readToken }) };
        return answer(await graph.transact(body.facts, options));
      }
      if (path === "/query") {
        if (body.query === undefined) return json({ name: "BadRequest", message: "missing query" }, { status: 400 });
        using graph = await env.DB.getGraph({ graphId: body.graphId });
        const options = { ...(body.readToken === undefined ? {} : { readToken: body.readToken }), ...(body.consistency === undefined ? {} : { consistency: body.consistency }) };
        return answer(await graph.query(body.query, options));
      }
      // Named as storage names it (storage/environment.ts#rootStub).
      const root = env.ROOTS.get(env.ROOTS.idFromName(`${body.graphId}/root`));
      if (path === "/resize") {
        if (body.partitions === undefined) return json({ name: "BadRequest", message: "missing partitions" }, { status: 400 });
        return json(await root.resize({ graph: body.graphId, partitions: body.partitions }));
      }
      if (path === "/root") return json(await root.status());
      return json({ name: "NotFound" }, { status: 404 });
    } catch (error) {
      if (!(error instanceof Error)) return json({ name: "unknown" }, { status: 400 });
      return json({ name: error.name, message: error.message, ...("status" in error ? { status: error.status } : {}), ...("retryable" in error ? { retryable: error.retryable } : {}) }, { status: 400 });
    }
  },
} satisfies ExportedHandler<Env>;
