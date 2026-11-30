// An app Worker that uses a Poneglyph instance through its service binding: it writes three facts
// about a release, then asks which services are blocked by an open task, and who owns it.
import type { FactInput } from "@leostera/poneglyph";
import type PoneglyphService from "@leostera/poneglyph/server";

export type Env = { PONEGLYPH: Service<PoneglyphService> };

const GRAPH_ID = "release-assistant";
const BLOCKED = 'app:service:blocked-by(Service, Task), app:task:status(Task, "open"), app:task:owner(Task, Owner)';

// A Worker exports only its handlers and classes, so these stay module constants.
const FACTS: readonly FactInput[] = [
  {
    source: "agent:release-assistant",
    entity: "app:service:auth-api",
    field: "app:service:blocked-by",
    value: { type: "reference", value: "app:task:rotate-key" },
  },
  {
    source: "agent:release-assistant",
    entity: "app:task:rotate-key",
    field: "app:task:status",
    value: { type: "text", value: "open" },
  },
  {
    source: "agent:release-assistant",
    entity: "app:task:rotate-key",
    field: "app:task:owner",
    value: { type: "reference", value: "app:person:ari" },
  },
];

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    try {
      if (request.method === "POST" && url.pathname === "/release") {
        using graph = await env.PONEGLYPH.getGraph({ graphId: GRAPH_ID });
        // The same token with the same facts makes a retry safe: for five minutes it answers with
        // the first write's receipt instead of writing again.
        const { txId, replayed, readToken } = await graph.transact(FACTS, { clientRequestToken: "release:quickstart-v1" });
        // The handle sends the read token of its last answer, so this query sees the write at once,
        // before the graph's index has it.
        const { rows, watermark } = await graph.query(BLOCKED);
        return Response.json({ txId, replayed, readToken, watermark, rows });
      }
      if (request.method === "GET" && url.pathname === "/blocked") {
        // One read on its own. It reads the graph's index, which trails writes by a few seconds,
        // and with the readToken a write answered it reads that write too.
        const readToken = url.searchParams.get("readToken");
        const { rows, watermark } = await env.PONEGLYPH.query({
          graphId: GRAPH_ID, query: BLOCKED, ...(readToken === null ? {} : { readToken }),
        });
        return Response.json({ watermark, rows });
      }
      return Response.json({ error: "not found" }, { status: 404 });
    } catch (error) {
      // The instance's errors cross RPC with their name and message, and say when a retry may help.
      const { status, retryable } = error as { status?: unknown; retryable?: unknown };
      return Response.json({
        error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
        retryable: retryable === true,
      }, { status: typeof status === "number" && status >= 400 && status < 600 ? status : 500 });
    }
  },
} satisfies ExportedHandler<Env>;
