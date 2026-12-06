// The console's hostname sits behind a Cloudflare Access application. Access signs a JWT for every
// request it lets through; the instance checks it on every request anyway, so a removed or
// misconfigured Access application exposes nothing. Who may sign in is Access's policy: the
// instance only checks the token is from the application it was configured with, and current.

/** The console's settings, as `fatedb({ console })` binds them in CONSOLE, with the instance's Worker and bucket names. */
export type ConsoleConfig = Readonly<{ hostname: string; teamDomain: string; aud: string; clientId: string; name: string; bucket: string }>;

/** Who signed in: a person, or an Access service token. */
export type Viewer = Readonly<{ kind: "person"; email: string }> | Readonly<{ kind: "service"; clientId: string }>;
export type Refusal = Readonly<{ status: 401 | 403; reason: string }>;

export const TEAM_DOMAIN = /^[a-z0-9-]+\.cloudflareaccess\.com$/;
export const AUD = /^[a-f0-9]{64}$/;
export const HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const CLOCK_SKEW_S = 30;
const KEYS_TTL_MS = 5 * 60_000;

/** The CONSOLE binding, or null when the instance has no console. A malformed one is also null: nothing is served. */
function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function consoleConfig(input: unknown): ConsoleConfig | null {
  if (!isObjectRecord(input)) return null;
  const { hostname, teamDomain, aud, clientId, name, bucket } = input;
  if (typeof hostname !== "string" || !HOSTNAME.test(hostname) || typeof teamDomain !== "string" || !TEAM_DOMAIN.test(teamDomain)
    || typeof aud !== "string" || !AUD.test(aud) || typeof clientId !== "string" || typeof name !== "string" || typeof bucket !== "string") return null;
  return { hostname, teamDomain, aud, clientId, name, bucket };
}

type Jwk = JsonWebKey & { kid?: string };
const keySets = new Map<string, { keys: Map<string, CryptoKey>; at: number; order: number }>();
let jwksFetchOrder = 0;

/** The team's signing keys, cached for a few minutes; monotonic ordering prevents an older fetch from overwriting rotated keys (specs/access-jwks-rotation-race.spock). */
async function signingKey(teamDomain: string, kid: string, fetcher: typeof fetch): Promise<CryptoKey | undefined> {
  const cached = keySets.get(teamDomain);
  if (cached && Date.now() - cached.at < KEYS_TTL_MS && cached.keys.has(kid)) return cached.keys.get(kid);
  if (cached && Date.now() - cached.at < 10_000) return cached.keys.get(kid);
  const order = ++jwksFetchOrder;
  const response = await fetcher(`https://${teamDomain}/cdn-cgi/access/certs`);
  if (!response.ok) return keySets.get(teamDomain)?.keys.get(kid);
  const rawBody: unknown = await response.json();
  const rawKeys = isObjectRecord(rawBody) && Array.isArray(rawBody["keys"]) ? rawBody["keys"] : [];
  const keys = new Map<string, CryptoKey>();
  for (const jwk of rawKeys) {
    if (!isObjectRecord(jwk) || jwk["kty"] !== "RSA" || typeof jwk["kid"] !== "string" || typeof jwk["n"] !== "string" || typeof jwk["e"] !== "string") continue;
    keys.set(jwk["kid"], await crypto.subtle.importKey("jwk", { kty: "RSA", n: jwk["n"], e: jwk["e"], alg: "RS256", ext: true }, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]));
  }
  const latest = keySets.get(teamDomain);
  if (latest === undefined || order > latest.order) {
    keySets.set(teamDomain, { keys, at: Date.now(), order });
    return keys.get(kid);
  }
  return latest.keys.get(kid) ?? keys.get(kid);
}

function base64url(input: string): Uint8Array<ArrayBuffer> {
  const padded = input.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(input.length / 4) * 4, "=");
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function json(part: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(base64url(part)));
    return isObjectRecord(value) ? value : null;
  } catch {
    return null;
  }
}

/** The verified viewer of `request`, or why it is refused. `fetcher` reaches the team's keys. */
export async function authenticate(request: Request, config: ConsoleConfig, fetcher: typeof fetch = fetch): Promise<Viewer | Refusal> {
  const token = request.headers.get("cf-access-jwt-assertion")?.trim();
  if (!token) return { status: 401, reason: "Sign in through Cloudflare Access first" };
  const parts = token.split(".");
  const [head, body, signature] = parts;
  if (parts.length !== 3 || head === undefined || body === undefined || signature === undefined) return { status: 401, reason: "The Access token is malformed" };
  const header = json(head), payload = json(body);
  if (header === null || payload === null || header["alg"] !== "RS256" || typeof header["kid"] !== "string") return { status: 401, reason: "The Access token is malformed" };
  let valid = false;
  try {
    const key = await signingKey(config.teamDomain, header["kid"], fetcher);
    valid = key !== undefined && await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, base64url(signature), new TextEncoder().encode(`${head}.${body}`));
  } catch {
    valid = false;
  }
  if (!valid) return { status: 401, reason: "The Access token's signature does not verify" };
  const now = Date.now() / 1000;
  const audiences = Array.isArray(payload["aud"]) ? payload["aud"] : [payload["aud"]];
  if (payload["iss"] !== `https://${config.teamDomain}` || !audiences.includes(config.aud)) return { status: 403, reason: "The Access token is for another application" };
  if (typeof payload["exp"] !== "number" || payload["exp"] < now - CLOCK_SKEW_S) return { status: 401, reason: "The Access token has expired" };
  if (typeof payload["nbf"] === "number" && payload["nbf"] > now + CLOCK_SKEW_S) return { status: 401, reason: "The Access token is not valid yet" };
  const email = payload["email"];
  if (typeof email === "string" && email.length > 0) return { kind: "person", email: email.toLowerCase() };
  // A service token's JWT has no email; its client id is the signed common_name.
  const clientId = payload["common_name"];
  if (typeof clientId === "string" && clientId.length > 0) return { kind: "service", clientId };
  return { status: 403, reason: "The Access token names no one" };
}

export function isRefusal(value: Viewer | Refusal): value is Refusal {
  return "status" in value;
}

/** A write a browser sent from another site: refused, whoever is signed in. CLIs and agents send neither header. */
export function isCrossSiteWrite(request: Request): boolean {
  if (request.method === "GET" || request.method === "HEAD") return false;
  const site = request.headers.get("sec-fetch-site");
  if (site !== null && site !== "same-origin" && site !== "none") return true;
  const origin = request.headers.get("origin");
  return origin !== null && origin !== new URL(request.url).origin;
}

/** Forgets the cached keys. Tests only. */
export function forgetKeys(): void {
  keySets.clear();
}
