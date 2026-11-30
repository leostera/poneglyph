// Checks a deployed copy of the TODO app, as two pages would use it:
//
//   PONEGLYPH_APP_URL=https://todo.example.com PONEGLYPH_TODO_PASSPHRASE=… bun run smoke
//
// Behind Cloudflare Access, also set CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET to a service
// token's. It logs in, opens two WebSockets, creates a task and moves it, and checks that both
// sockets hear of the move, that the mover reads it at once, and that a snapshot read with the
// invalidation's token reads it too. Never print or commit a real passphrase.
import { createRequire } from "node:module";

export type Socket = {
  once(event: "open", listener: () => void): Socket;
  once(event: "error", listener: (error: Error) => void): Socket;
  once(event: "message", listener: (data: string | Uint8Array | ArrayBuffer) => void): Socket;
  once(event: "close", listener: () => void): Socket;
  once(event: "unexpected-response", listener: (_request: unknown, response: { statusCode?: number; resume(): void }) => void): Socket;
  removeListener(event: "message", listener: (data: string | Uint8Array | ArrayBuffer) => void): Socket;
  removeListener(event: "error", listener: (error: Error) => void): Socket;
  removeListener(event: "close", listener: () => void): Socket;
  close(): void;
  terminate(): void;
};
type SocketConstructor = new (url: string, options: Readonly<{ headers: Record<string, string>; handshakeTimeout?: number }>) => Socket;
const WebSocketClient = createRequire(import.meta.url)("ws") as SocketConstructor;

export type SmokeOptions = Readonly<{ url: URL; passphrase: string; headers?: Readonly<Record<string, string>> }>;

export async function smoke(options: SmokeOptions): Promise<Record<string, unknown>> {
  const { url, passphrase } = options, base = url.origin, headers = { ...options.headers };
  const page = await fetch(base, { headers });
  if (!page.ok || !(page.headers.get("content-type") ?? "").includes("text/html")) throw new Error(`the TODO page is unavailable (HTTP ${page.status})`);
  const unauthorized = await fetch(`${base}/api/todo/snapshot`, { headers });
  if (unauthorized.status !== 401) throw new Error(`an unauthenticated read answered HTTP ${unauthorized.status}, expected 401`);
  const badPassphrase = await fetch(`${base}/api/todo/login`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ passphrase: `${passphrase}-wrong` }) });
  if (badPassphrase.status !== 401) throw new Error(`a wrong passphrase answered HTTP ${badPassphrase.status}, expected 401`);
  const login = await fetch(`${base}/api/todo/login`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ passphrase }) });
  const cookie = login.headers.get("set-cookie")?.split(";", 1)[0];
  if (!login.ok || cookie === undefined) throw new Error(`login failed (HTTP ${login.status})`);
  const session = { ...headers, cookie };

  const snapshot = await getJson(`${base}/api/todo/snapshot`, session);
  if (snapshot["graphId"] !== "shared-todo") throw new Error("the snapshot is of an unexpected graph");
  const wsUrl = new URL("/api/todo/ws", url);
  wsUrl.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const deniedSocket = await refusedSocket(wsUrl.toString(), { ...headers, Origin: base });
  if (deniedSocket !== 401 && deniedSocket !== "closed") throw new Error(`an unauthenticated WebSocket answered ${deniedSocket}, expected 401`);

  const created = await postJson(`${base}/api/todo/tasks`, { title: `smoke ${new Date().toISOString()}`, list: "todo:list:todo" }, session);
  const taskId = created["taskId"], createdToken = created["readToken"];
  if (typeof taskId !== "string" || typeof createdToken !== "string") throw new Error("creating a task did not answer its id and read token");
  const first = await connect(wsUrl.toString(), { ...session, Origin: base });
  let second: Socket | undefined;
  const pending: Promise<Record<string, unknown>>[] = [];
  try {
    second = await connect(wsUrl.toString(), { ...session, Origin: base });
    pending.push(nextMessage(first), nextMessage(second));
    // Observe failures at once while the move is in flight, and drain them even if it fails.
    for (const message of pending) void message.catch(() => {});
    // The move reads the task first: with the creation's read token, it finds it before the
    // graph's watermark has passed the creation.
    const moved = await postJson(`${base}/api/todo/tasks/${taskId}/move`, { toList: "todo:list:done" }, { ...session, "poneglyph-read-token": createdToken });
    const txId = moved["txId"], movedToken = moved["readToken"];
    if (typeof txId !== "string" || typeof movedToken !== "string") throw new Error(`moving the task did not answer a transaction and read token: ${JSON.stringify(moved)}`);
    const events = await Promise.all(pending);
    for (const event of events) {
      if (event["type"] !== "invalidate" || event["graphId"] !== "shared-todo" || event["txId"] !== txId || typeof event["readToken"] !== "string") {
        throw new Error(`a page heard an unexpected invalidation: ${JSON.stringify(event)}`);
      }
    }
    const isDone = (body: Record<string, unknown>) => Array.isArray(body["tasks"]) &&
      body["tasks"].some((task: unknown) => typeof task === "object" && task !== null && (task as Record<string, unknown>)["id"] === taskId && (task as Record<string, unknown>)["list"] === "todo:list:done");
    // The page that moved it reads its own write at once.
    const own = await getJson(`${base}/api/todo/snapshot`, { ...session, "poneglyph-read-token": movedToken });
    if (!isDone(own)) throw new Error("a read with the move's read token did not see the move");
    // Another page reads the invalidation's token as a snapshot: once the watermark has passed the move.
    const converged = await getJson(`${base}/api/todo/snapshot`, { ...session, "poneglyph-read-token": String(events[0]?.["readToken"]), "poneglyph-consistency": "snapshot" });
    if (!isDone(converged)) throw new Error("a snapshot read with the invalidation's token did not see the move");
    return {
      app: base, graphId: "shared-todo", taskId, move: txId,
      unauthenticatedRead: unauthorized.status, wrongPassphrase: badPassphrase.status, unauthenticatedWebSocket: deniedSocket,
      pagesInvalidated: events.length, ownReadWatermark: own["watermark"], snapshotWatermark: converged["watermark"],
    };
  } finally {
    first.terminate();
    second?.terminate();
    await Promise.allSettled(pending);
  }
}

async function connect(url: string, headers: Record<string, string>): Promise<Socket> {
  const socket = new WebSocketClient(url, { headers, handshakeTimeout: 10_000 });
  await new Promise<void>((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  return socket;
}

/**
 * How a server refused a WebSocket: the status it answered, or "closed" when it closed the
 * connection without answering, as `cf dev` does with a refused upgrade. An upgrade fails the check.
 */
async function refusedSocket(url: string, headers: Record<string, string>): Promise<number | "closed"> {
  const socket = new WebSocketClient(url, { headers });
  return await new Promise<number | "closed">((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out waiting for a refused WebSocket handshake")), 10_000);
    socket.once("open", () => {
      clearTimeout(timer);
      socket.terminate();
      reject(new Error("an unauthenticated WebSocket was accepted"));
    });
    socket.once("unexpected-response", (_request, response) => {
      clearTimeout(timer);
      const status = response.statusCode ?? 0;
      response.resume();
      socket.terminate();
      resolve(status);
    });
    socket.once("error", (error) => {
      clearTimeout(timer);
      if ((error as { code?: string }).code === "ECONNRESET") resolve("closed");
      else reject(error);
    });
  });
}

/** The next message on a socket as an object; it removes its own listeners however it settles. */
export async function nextMessage(socket: Socket): Promise<Record<string, unknown>> {
  return await new Promise<Record<string, unknown>>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      socket.removeListener("message", received);
      socket.removeListener("error", failed);
      socket.removeListener("close", closed);
    };
    const failed = (error: Error) => { cleanup(); reject(error); };
    const closed = () => failed(new Error("the TODO WebSocket closed before its invalidation"));
    const received = (data: string | Uint8Array | ArrayBuffer) => {
      cleanup();
      try {
        const text = typeof data === "string" ? data : Buffer.from(data instanceof ArrayBuffer ? new Uint8Array(data) : data).toString("utf8");
        const message: unknown = JSON.parse(text);
        if (typeof message !== "object" || message === null || Array.isArray(message)) throw new Error("the WebSocket message was not an object");
        resolve(message as Record<string, unknown>);
      } catch (error) { reject(error); }
    };
    const timer = setTimeout(() => failed(new Error("timed out waiting for a TODO invalidation")), 10_000);
    socket.once("message", received);
    socket.once("error", failed);
    socket.once("close", closed);
  });
}

async function getJson(url: string, headers: Record<string, string>): Promise<Record<string, unknown>> {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) });
  return await objectBody(url, response);
}

async function postJson(url: string, body: unknown, headers: Record<string, string>): Promise<Record<string, unknown>> {
  const response = await fetch(url, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
  return await objectBody(url, response);
}

async function objectBody(url: string, response: Response): Promise<Record<string, unknown>> {
  const value: unknown = await response.json().catch(() => undefined);
  if (!response.ok || typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`HTTP ${response.status} from ${url}: ${JSON.stringify(value)}`);
  return value as Record<string, unknown>;
}

/** The app's origin: HTTPS, or plain HTTP to this machine, with no credentials, path, query or hash. */
export function appUrl(input: string | undefined): URL {
  if (input === undefined || input.length === 0) throw new TypeError("Set PONEGLYPH_APP_URL to the app's URL");
  const url = new URL(input);
  const local = url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !local) || url.username !== "" || url.password !== "" || url.pathname !== "/" || url.search !== "" || url.hash !== "") {
    throw new TypeError("PONEGLYPH_APP_URL must be an https:// origin (or http:// on localhost) without credentials, path, query or hash");
  }
  return url;
}

/** A Cloudflare Access service token's headers, when both halves are set. */
export function accessHeaders(environment: NodeJS.ProcessEnv): Record<string, string> {
  const id = environment["CF_ACCESS_CLIENT_ID"], secret = environment["CF_ACCESS_CLIENT_SECRET"];
  if (id === undefined && secret === undefined) return {};
  if (!id || !secret) throw new TypeError("Set both CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET, or neither");
  return { "CF-Access-Client-Id": id, "CF-Access-Client-Secret": secret };
}

export function passphraseOf(environment: NodeJS.ProcessEnv): string {
  const passphrase = environment["PONEGLYPH_TODO_PASSPHRASE"];
  if (passphrase === undefined || passphrase.length === 0) throw new TypeError("Set PONEGLYPH_TODO_PASSPHRASE in this shell");
  return passphrase;
}

if (import.meta.main) {
  Promise.resolve()
    .then(() => smoke({ url: appUrl(process.env["PONEGLYPH_APP_URL"]), passphrase: passphraseOf(process.env), headers: accessHeaders(process.env) }))
    .then((report) => console.log(JSON.stringify(report, null, 2)))
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    });
}
