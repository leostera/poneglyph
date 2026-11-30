// The Access gate, after gitbench's (gitspec, sites/gitbench.lostera.me.cloudflare.dev). An Access
// application stands in front of the hostname; this checks its JWT on every request anyway, unknown
// paths included, so a removed or misconfigured Access application exposes nothing. Two kinds of
// caller pass: the people ACCESS_PEOPLE lists, and the Access service tokens ACCESS_SERVICE_CLIENTS
// lists (the benchmark harness). They are told apart by the signed token, never by a header.
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";

/** The gate's settings, parsed once from the Worker's text bindings. */
export interface AccessConfig {
  readonly issuer: string;
  readonly audience: string;
  readonly keys: JWTVerifyGetKey;
  /** Client ids of the service tokens let in. */
  readonly services: ReadonlySet<string>;
  /** Email addresses let in. */
  readonly people: ReadonlySet<string>;
}

export type Viewer = { readonly kind: "person"; readonly email: string } | { readonly kind: "service"; readonly clientId: string };
export type Refusal = { readonly status: 401 | 403 | 503; readonly reason: string };

const TEAM_DOMAIN = /^[a-z0-9-]+\.cloudflareaccess\.com$/;
const AUD = /^[a-f0-9]{64}$/;
/** A Cloudflare employee's address. */
const EMPLOYEE = /^[a-z0-9]+([._+-][a-z0-9]+)*@cloudflare\.com$/;
/** An Access service token's client id. */
const CLIENT_ID = /^[a-f0-9]{32}\.access$/;

const remoteKeys = new Map<string, JWTVerifyGetKey>();

/** Parses the bindings; undefined when they can't be trusted, so the Worker serves nothing. */
export type AccessEnv = { ACCESS_TEAM_DOMAIN?: string; ACCESS_AUD?: string; ACCESS_SERVICE_CLIENTS?: string; ACCESS_PEOPLE?: string };

export function accessConfig(env: AccessEnv, keys?: JWTVerifyGetKey): AccessConfig | undefined {
  const team = env.ACCESS_TEAM_DOMAIN?.trim() ?? "";
  const audience = env.ACCESS_AUD?.trim() ?? "";
  if (!TEAM_DOMAIN.test(team) || !AUD.test(audience)) return undefined;
  const services = (env.ACCESS_SERVICE_CLIENTS ?? "").split(",").map((s) => s.trim()).filter((s) => s.length > 0);
  if (!services.every((s) => CLIENT_ID.test(s))) return undefined;
  const people = (env.ACCESS_PEOPLE ?? "").split(",").map((s) => s.trim().toLowerCase()).filter((s) => s.length > 0);
  if (!people.every((p) => EMPLOYEE.test(p))) return undefined;
  const issuer = `https://${team}`;
  let set = keys ?? remoteKeys.get(issuer);
  if (set === undefined) {
    set = createRemoteJWKSet(new URL(`${issuer}/cdn-cgi/access/certs`));
    remoteKeys.set(issuer, set);
  }
  return { issuer, audience, keys: set, services: new Set(services), people: new Set(people) };
}

/** The verified viewer of `request`, or why it's refused. */
export async function authenticate(request: Request, config: AccessConfig | undefined): Promise<Viewer | Refusal> {
  if (config === undefined) return { status: 503, reason: "Authentication isn't configured" };
  const token = request.headers.get("cf-access-jwt-assertion")?.trim();
  if (!token) return { status: 401, reason: "Unauthorized" };
  let payload: Record<string, unknown>;
  try {
    ({ payload } = await jwtVerify(token, config.keys, { issuer: config.issuer, audience: config.audience, algorithms: ["RS256"], clockTolerance: 10 }));
  } catch {
    return { status: 401, reason: "Unauthorized" };
  }
  const email = payload["email"];
  if (typeof email === "string" && email.length > 0) {
    return config.people.has(email.toLowerCase()) ? { kind: "person", email: email.toLowerCase() } : { status: 403, reason: "This prototype is not open to you" };
  }
  // A service token's JWT has no email; its client id is the signed common_name.
  const clientId = payload["common_name"];
  if (typeof clientId === "string" && config.services.has(clientId)) return { kind: "service", clientId };
  return { status: 403, reason: "This service token isn't one this Worker knows" };
}

export function isRefusal(value: Viewer | Refusal): value is Refusal {
  return "status" in value;
}

/** A write a browser sent from another site: refused, whoever is signed in. CLIs send neither header. */
export function isCrossSiteWrite(request: Request): boolean {
  if (request.method === "GET" || request.method === "HEAD") return false;
  const site = request.headers.get("sec-fetch-site");
  if (site !== null && site !== "same-origin" && site !== "none") return true;
  const origin = request.headers.get("origin");
  return origin !== null && origin !== new URL(request.url).origin;
}

export function refusal(r: Refusal): Response {
  return new Response(`${r.reason}\n`, { status: r.status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
}
