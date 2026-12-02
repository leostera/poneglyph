// Checks a deployed copy of the quickstart app, through its own routes:
//
//   PONEGLYPH_APP_URL=https://quickstart.example.com bun run smoke
//
// Behind Cloudflare Access, also set CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET to a service
// token's. The check writes the quickstart's three facts, retries the write, reads it with and then
// without the write's read token, and reports how long the index took to have it.
import assert from "node:assert/strict";

export type SmokeOptions = Readonly<{ url: URL; headers?: Readonly<Record<string, string>>; indexTimeoutMs?: number }>;
export type SmokeReport = Readonly<{ app: string; txId: string; replayed: boolean; watermark: number; indexedAfterMs: number }>;

type Release = { txId: string; replayed: boolean; readToken: string; watermark: number; rows: unknown[] };
type Blocked = { watermark: number; rows: unknown[] };

// A row holds each value as JavaScript does: these references are their ids.
const EXPECTED = [{ Service: "app:service:auth-api", Task: "app:task:rotate-key", Owner: "app:person:ari" }];

export async function smoke(options: SmokeOptions): Promise<SmokeReport> {
  const call = async <T>(path: string, method = "GET"): Promise<T> => {
    const response = await fetch(new URL(path, options.url), { method, headers: { ...options.headers }, signal: AbortSignal.timeout(30_000) });
    const text = await response.text();
    let body: unknown;
    try { body = JSON.parse(text); } catch { body = undefined; }
    if (!response.ok || typeof body !== "object" || body === null) {
      throw new Error(`${method} ${path} answered HTTP ${response.status}: ${JSON.stringify(body)}`);
    }
    return JSON.parse(text);
  };
  const written = await call<Release>("/release", "POST");
  assert.match(written.txId, /^poneglyph:tx:/, "a write answers with the transaction it stored");
  assert.deepEqual(written.rows, EXPECTED, "the write's handle reads the write");
  const retried = await call<Release>("/release", "POST");
  assert.deepEqual([retried.txId, retried.replayed], [written.txId, true], "a retry answers with the first write");
  const withToken = await call<Blocked>(`/blocked?readToken=${encodeURIComponent(written.readToken)}`);
  assert.deepEqual(withToken.rows, EXPECTED, "a read with the write's token reads the write");

  // Without the token, a read sees the write once the graph's index has it.
  const started = Date.now(), deadline = started + (options.indexTimeoutMs ?? 30_000);
  for (;;) {
    const indexed = await call<Blocked>("/blocked");
    if (JSON.stringify(indexed.rows) === JSON.stringify(EXPECTED)) {
      return { app: options.url.origin, txId: written.txId, replayed: written.replayed, watermark: indexed.watermark, indexedAfterMs: Date.now() - started };
    }
    if (Date.now() > deadline) throw new Error(`the index did not have the write within ${options.indexTimeoutMs ?? 30_000} ms`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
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

if (import.meta.main) {
  smoke({ url: appUrl(process.env["PONEGLYPH_APP_URL"]), headers: accessHeaders(process.env) })
    .then((report) => console.log(JSON.stringify(report, null, 2)))
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    });
}
