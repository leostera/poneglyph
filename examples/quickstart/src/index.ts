// An app Worker that uses a Poneglyph instance through its service binding: it writes three facts
// about a release, then asks which services are blocked by an open task, and who owns it.
import type { FactInput, WriteFailure } from "@leostera/poneglyph";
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
    if (request.method === "POST" && url.pathname === "/release") {
      using graph = await env.PONEGLYPH.getGraph({ graphId: GRAPH_ID });
      // The same token with the same facts makes a retry safe: for five minutes it answers with
      // the first write's receipt instead of writing again.
      const written = await graph.transact(FACTS, { clientRequestToken: "release:quickstart-v1" });
      if (!written.ok) return failed(written.error);
      // The handle sends the read token of its last answer, so this query sees the write at once,
      // before the graph's index has it.
      const read = await graph.query(BLOCKED);
      if (!read.ok) return failed(read.error);
      const { txId, replayed, readToken } = written.value;
      return Response.json({ txId, replayed, readToken, watermark: read.value.watermark, rows: read.value.rows });
    }
    if (request.method === "GET" && url.pathname === "/blocked") {
      // One read on its own. It reads the graph's index, which trails writes by a few seconds,
      // and with the readToken a write answered it reads that write too.
      const readToken = url.searchParams.get("readToken");
      const read = await env.PONEGLYPH.query({ graphId: GRAPH_ID, query: BLOCKED, ...(readToken === null ? {} : { readToken }) });
      if (!read.ok) return failed(read.error);
      return Response.json({ watermark: read.value.watermark, rows: read.value.rows });
    }
    return Response.json({ error: "not found" }, { status: 404 });
  },
} satisfies ExportedHandler<Env>;

/** A failure as an HTTP answer. Its kind says what the caller can do: only `unavailable` is worth a retry. */
function failed(failure: WriteFailure): Response {
  const status = { invalid: 400, denied: 403, conflict: 409, "too-large": 413, unavailable: 503 }[failure.kind];
  const retry = failure.kind === "unavailable" && failure.retryAfter !== undefined ? { "retry-after": String(failure.retryAfter) } : undefined;
  return Response.json({ error: failure.message, kind: failure.kind }, { status, ...(retry === undefined ? {} : { headers: retry }) });
}
