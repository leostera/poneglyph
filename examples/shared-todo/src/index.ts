// A shared TODO list on a Poneglyph graph. Pages log in with a shared passphrase, read the list,
// add and move tasks, and hear about each other's moves through a WebSocket hub. The graph lives
// in a Poneglyph instance, reached through the PONEGLYPH service binding.
import { handleTodoLogin, hasSameOriginWebSocket, hasTodoSession } from "./auth.ts";
import { jsonResponse } from "./http.ts";
import { TODO_PAGE } from "./page.ts";
import { handleTodoApi, type TodoEnv } from "./service.ts";

export { TodoHubDO } from "./hub.ts";

export default {
  async fetch(request: Request, env: TodoEnv): Promise<Response> {
    const path = new URL(request.url).pathname;
    if ((path === "/" || path === "/todo") && request.method === "GET") {
      return new Response(TODO_PAGE, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
    }
    if (path === "/api/todo/login" && request.method === "POST") {
      if (!hasSameOriginHttp(request)) return jsonResponse({ error: "same-origin request required" }, 403);
      return handleTodoLogin(request, env);
    }
    if (!path.startsWith("/api/todo/")) return jsonResponse({ error: "not found" }, 404);
    if (request.method === "POST" && !hasSameOriginHttp(request)) return jsonResponse({ error: "same-origin request required" }, 403);
    if (!(await hasTodoSession(request, env))) return jsonResponse({ error: "authentication required" }, 401);
    if (path === "/api/todo/ws") {
      if (!hasSameOriginWebSocket(request)) return jsonResponse({ error: "same-origin HTTPS WebSocket required" }, 403);
      if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return jsonResponse({ error: "WebSocket upgrade required" }, 426);
      return env.TODO_HUBS.getByName("shared-todo").fetch(new Request("https://todo-hub.internal/connect", { headers: { upgrade: "websocket" } }));
    }
    return handleTodoApi(request, env);
  },
} satisfies ExportedHandler<TodoEnv>;

function hasSameOriginHttp(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (origin === null) return true;
  try {
    return new URL(origin).origin === new URL(request.url).origin;
  } catch {
    return false;
  }
}
