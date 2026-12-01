// The app side of the property test: each request is one call through the instance's binding,
// with the read token the test's session sent, and an operator's resize of the graph's root.
import type PoneglyphService from "../../src/server/index.js";
import type { FactInput } from "../../src/index.js";
import type { GraphRootDO } from "../../src/storage/root.js";

type Env = { DB: Service<PoneglyphService>; ROOTS: DurableObjectNamespace<GraphRootDO> };
type Body = { graphId: string; facts?: FactInput[]; clientRequestToken?: string; readToken?: string; query?: string; consistency?: "own-writes" | "snapshot"; partitions?: number };

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const path = new URL(request.url).pathname;
    const body = await request.json<Body>();
    try {
      if (path === "/transact") {
        using graph = await env.DB.getGraph({ graphId: body.graphId });
        const options = { ...(body.clientRequestToken === undefined ? {} : { clientRequestToken: body.clientRequestToken }), ...(body.readToken === undefined ? {} : { readToken: body.readToken }) };
        return Response.json(await graph.transact(body.facts!, options));
      }
      if (path === "/query") {
        using graph = await env.DB.getGraph({ graphId: body.graphId });
        const options = { ...(body.readToken === undefined ? {} : { readToken: body.readToken }), ...(body.consistency === undefined ? {} : { consistency: body.consistency }) };
        return Response.json(await graph.query(body.query!, options));
      }
      // Named as storage names it (storage/environment.ts#rootStub).
      const root = env.ROOTS.get(env.ROOTS.idFromName(`${body.graphId}/root`));
      if (path === "/resize") return Response.json(await root.resize({ graph: body.graphId, partitions: body.partitions! }));
      if (path === "/root") return Response.json(await root.status());
      return Response.json({ name: "NotFound" }, { status: 404 });
    } catch (error) {
      if (!(error instanceof Error)) return Response.json({ name: "unknown" }, { status: 400 });
      return Response.json({ name: error.name, message: error.message, ...("status" in error ? { status: error.status } : {}), ...("retryable" in error ? { retryable: error.retryable } : {}) }, { status: 400 });
    }
  },
} satisfies ExportedHandler<Env>;
