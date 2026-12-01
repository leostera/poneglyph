import { parseGraphId, type GraphId } from "../domain/graph-id.js";

export type ClientIdentity = Readonly<{ clientId: string }>;
export type GraphRequest = Readonly<{ graphId: GraphId }>;
export type GraphPermission = "read" | "write";
/**
 * Which apps may use which graphs: client id (the binding's `props.clientId`), then graph id, or
 * "*" for every graph the client has no entry of its own for. Writing requires reading.
 */
export type GraphGrants = Readonly<Record<string, Readonly<Record<string, readonly GraphPermission[]>>>>;
/** The grant key that covers every graph without a grant of its own. */
export const ALL_GRAPHS = "*";
export interface GraphAuthorizer {
  permissionsFor(input: ClientIdentity & Readonly<{ graphId: GraphId }>): Promise<readonly GraphPermission[]>;
}
export class GraphAuthorizationError extends Error {
  constructor() { super("Graph access denied"); this.name = "GraphAuthorizationError"; }
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
export const CLIENT_ID = /^[a-z0-9][a-z0-9._:-]{0,127}$/;
function clientId(value: unknown): string {
  if (typeof value !== "string" || !CLIENT_ID.test(value)) throw new GraphAuthorizationError();
  return value;
}
export function parseIdentity(props: unknown): ClientIdentity {
  if (!record(props) || Object.keys(props).length !== 1 || !Object.hasOwn(props, "clientId")) throw new GraphAuthorizationError();
  return Object.freeze({ clientId: clientId(props["clientId"]) });
}
export function parseGraphRequest(input: unknown): GraphRequest {
  if (!record(input) || !Object.hasOwn(input, "graphId") || Object.keys(input).some(key => key !== "graphId")) throw new GraphAuthorizationError();
  const graph = parseGraphId(input["graphId"]);
  if (!graph.ok) throw new GraphAuthorizationError();
  return Object.freeze({ graphId: graph.value });
}

type ParsedGrants = ReadonlyMap<string, ReadonlyMap<string, readonly GraphPermission[]>>;

/**
 * The whole deployment policy, parsed and snapshotted: no prototype lookups and no caller arrays.
 * Throws a RangeError naming the first bad entry; the config helper surfaces it at deploy time.
 */
export function parseGrants(input: unknown): ParsedGrants {
  if (!record(input)) throw new RangeError("grants must be an object of client ids");
  const grants = new Map<string, ReadonlyMap<string, readonly GraphPermission[]>>();
  for (const [client, rawGraphs] of Object.entries(input)) {
    if (!CLIENT_ID.test(client)) throw new RangeError(`grants: ${JSON.stringify(client)} is not a client id (${CLIENT_ID.source})`);
    if (!record(rawGraphs)) throw new RangeError(`grants.${client} must be an object of graph ids`);
    const graphs = new Map<string, readonly GraphPermission[]>();
    for (const [rawGraph, rawPermissions] of Object.entries(rawGraphs)) {
      const at = `grants.${client}.${rawGraph}`;
      if (rawGraph !== ALL_GRAPHS && !parseGraphId(rawGraph).ok) throw new RangeError(`${at}: ${JSON.stringify(rawGraph)} is not a graph id or "${ALL_GRAPHS}"`);
      if (!Array.isArray(rawPermissions)) throw new RangeError(`${at} must be a list of "read" and "write"`);
      const permissions: GraphPermission[] = [];
      for (const permission of rawPermissions) {
        if ((permission !== "read" && permission !== "write") || permissions.includes(permission)) throw new RangeError(`${at} must be a list of "read" and "write", each once`);
        permissions.push(permission);
      }
      if (permissions.includes("write") && !permissions.includes("read")) throw new RangeError(`${at}: writing requires "read" too`);
      graphs.set(rawGraph, Object.freeze(permissions));
    }
    grants.set(client, graphs);
  }
  return grants;
}

/** Grants checked at every call; a malformed policy denies everything rather than part of it. */
export function staticAuthorizer(input: unknown): GraphAuthorizer {
  let grants: ParsedGrants;
  try { grants = parseGrants(input); } catch { throw new GraphAuthorizationError(); }
  return Object.freeze({
    async permissionsFor({ clientId, graphId }: ClientIdentity & Readonly<{ graphId: GraphId }>) {
      const graphs = grants.get(clientId);
      return graphs?.get(graphId) ?? graphs?.get(ALL_GRAPHS) ?? Object.freeze([]);
    },
  });
}
export async function authorizeGraph(authorizer: GraphAuthorizer, identity: ClientIdentity, request: GraphRequest): Promise<readonly GraphPermission[]> {
  const permissions = await authorizer.permissionsFor({ ...identity, graphId: request.graphId });
  if (!permissions.includes("read") || permissions.some(permission => permission !== "read" && permission !== "write")) throw new GraphAuthorizationError();
  return Object.freeze([...permissions]);
}
