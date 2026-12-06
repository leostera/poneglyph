import assert from "node:assert/strict";
import { test } from "vitest";
import { parseGraphId } from "../../src/domain/graph-id.js";
import { authorizeGraph, GraphAuthorizationError, parseGrants, parseIdentity, staticAuthorizer, type GraphRequest } from "../../src/server/authorization.js";

const identity = parseIdentity({ clientId: "reader" });
const graphOf = (id: string): GraphRequest => {
  const parsed = parseGraphId(id);
  assert.ok(parsed.ok, id);
  return { graphId: parsed.value };
};
const graph = graphOf("example");

test("trusted binding identity is parsed, exact and frozen", () => {
  assert.deepEqual(identity, { clientId: "reader" });
  assert.ok(Object.isFrozen(identity));
  for (const input of [undefined, null, [], {}, { clientId: "" }, { clientId: "reader", permissions: ["write"] }, Object.create({ clientId: "reader" })]) assert.throws(() => parseIdentity(input), GraphAuthorizationError);
});

test("static authorizer snapshots configuration and never uses prototype grants", async () => {
  const mutable: { reader: { example: ("read" | "write")[] } } = { reader: { example: ["read"] } };
  const policy = staticAuthorizer(mutable);
  mutable.reader.example.push("write");
  assert.deepEqual(await authorizeGraph(policy, identity, graph), ["read"]);
  assert.deepEqual(await policy.permissionsFor({ clientId: "constructor", graphId: graph.graphId }), []);
  assert.deepEqual(await policy.permissionsFor({ clientId: "reader", graphId: graphOf("different").graphId }), []);
});

test("unknown clients, ungranted graphs and empty grants fail closed", async () => {
  const policy = staticAuthorizer({ reader: { example: [] }, writer: { example: ["read", "write"] } });
  await assert.rejects(authorizeGraph(policy, identity, graph), GraphAuthorizationError);
  await assert.rejects(authorizeGraph(policy, parseIdentity({ clientId: "unknown" }), graph), GraphAuthorizationError);
  const permissions = await authorizeGraph(policy, parseIdentity({ clientId: "writer" }), graph);
  assert.deepEqual(permissions, ["read", "write"]);
  assert.ok(Object.isFrozen(permissions));
});

test("malformed entire policies are rejected, never partially installed", () => {
  for (const input of [undefined, [], { reader: [] }, { reader: { INVALID: ["read"] } }, { reader: { example: ["admin"] } }, { reader: { example: ["read", "read"] } }, { reader: { example: ["write"] } }, { reader: { example: "read" } }]) assert.throws(() => staticAuthorizer(input), GraphAuthorizationError);
});

test('"*" grants every graph a client has no entry of its own for', async () => {
  const policy = staticAuthorizer({ app: { "*": ["read", "write"], archive: ["read"], secret: [] }, reader: { example: ["read"] } });
  const app = parseIdentity({ clientId: "app" });
  assert.deepEqual(await authorizeGraph(policy, app, graph), ["read", "write"]);
  assert.deepEqual(await authorizeGraph(policy, app, graphOf("archive")), ["read"], "a graph's own entry wins over *");
  await assert.rejects(authorizeGraph(policy, app, graphOf("secret")), GraphAuthorizationError, "an empty entry denies its graph");
  await assert.rejects(authorizeGraph(policy, identity, graphOf("other")), GraphAuthorizationError, "* belongs to one client");
  assert.equal(parseGraphId("*").ok, false, "no request can name *");
});

test("a malformed policy names its first bad entry", () => {
  assert.throws(() => parseGrants({ app: { "**": ["read"] } }), /grants\.app\.\*\*: "\*\*" is not a graph id or "\*"/);
  assert.throws(() => parseGrants({ app: { tasks: ["write"] } }), /grants\.app\.tasks: writing requires "read" too/);
  assert.throws(() => parseGrants({ "My App": {} }), /"My App" is not a client id/);
  assert.throws(() => parseGrants([]), /grants must be an object/);
});
