import { DurableObject } from "cloudflare:workers";
import { isRecord, jsonResponse, readJsonBody } from "./http.ts";

/** What the hub tells every open page after a write: read with the write's token to see it. */
export type TodoInvalidation = Readonly<{
  type: "invalidate";
  graphId: string;
  txId: string;
  /** The write's read token: read with it, as a snapshot, to see the write. */
  readToken: string;
  changedLists: readonly string[];
}>;

/** Holds the open pages' WebSockets, hibernating between messages, and fans invalidations out to them. */
export class TodoHubDO extends DurableObject {
  override async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (request.method === "POST" && path === "/broadcast") return await this.receiveInvalidation(request);
    if (request.method !== "GET" || path !== "/connect") return jsonResponse({ error: "not found" }, 404);
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return jsonResponse({ error: "WebSocket upgrade required" }, 426);
    }
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  private async receiveInvalidation(request: Request): Promise<Response> {
    const input = await readJsonBody(request, 4_096);
    if (!isRecord(input) || input["type"] !== "invalidate" ||
        typeof input["graphId"] !== "string" || typeof input["txId"] !== "string" ||
        typeof input["readToken"] !== "string" ||
        !Array.isArray(input["changedLists"])) {
      return jsonResponse({ error: "invalid invalidation event" }, 400);
    }
    const changedLists: string[] = [];
    for (const list of input["changedLists"]) {
      if (typeof list !== "string") return jsonResponse({ error: "invalid invalidation event" }, 400);
      changedLists.push(list);
    }
    return jsonResponse(this.broadcast({
      type: "invalidate",
      graphId: input["graphId"],
      txId: input["txId"],
      readToken: input["readToken"],
      changedLists,
    }));
  }

  private broadcast(invalidation: TodoInvalidation): Readonly<{ delivered: number }> {
    const message = JSON.stringify(invalidation);
    let delivered = 0;
    for (const socket of this.ctx.getWebSockets()) {
      try {
        if (socket.readyState === WebSocket.OPEN) {
          socket.send(message);
          delivered += 1;
        }
      } catch {
        try { socket.close(1011, "notification delivery failed"); } catch { /* The socket may already be closed. */ }
      }
    }
    return { delivered };
  }

  override webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): void {
    if (message === "ping") socket.send("pong");
  }

  override webSocketClose(): void {}
  override webSocketError(): void {}
}
