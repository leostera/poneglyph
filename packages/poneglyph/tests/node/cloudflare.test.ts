import assert from "node:assert/strict";
import { test } from "vitest";
import { COMPATIBILITY_DATE, devInstance, poneglyph } from "../../src/cloudflare.js";

test("an instance's Worker binds its storage and grants, and has no public URL", () => {
  const worker = poneglyph({ name: "my-db", entrypoint: "./index.ts", grants: { "my-app": { "*": ["read", "write"] } } });
  assert.equal(worker.name, "my-db");
  assert.equal(worker.compatibilityDate, COMPATIBILITY_DATE);
  assert.equal(worker.workersDev, false);
  assert.equal(worker.previewUrls, false);
  assert.deepEqual(worker.env, {
    PARTITIONS: { type: "durable-object", worker: "my-db", exportName: "PartitionDO" },
    SHARDS: { type: "durable-object", worker: "my-db", exportName: "IndexShardDO" },
    ROOTS: { type: "durable-object", worker: "my-db", exportName: "GraphRootDO" },
    INDEX: { type: "r2", name: "my-db-index" },
    GRAPH_GRANTS: { type: "json", value: { "my-app": { "*": ["read", "write"] } } },
  });
  assert.deepEqual(Object.keys(worker.exports ?? {}), ["PartitionDO", "IndexShardDO", "GraphRootDO"]);
});

test("options name the bucket and the location, and no grants deny every call", () => {
  const worker = poneglyph({ name: "db", entrypoint: "./index.ts", bucket: "my-graphs", locationHint: "weur" });
  assert.deepEqual((worker.env as Record<string, unknown>)["INDEX"], { type: "r2", name: "my-graphs" });
  assert.deepEqual((worker.env as Record<string, unknown>)["LOCATION_HINT"], { type: "text", value: "weur" });
  assert.deepEqual((worker.env as Record<string, unknown>)["GRAPH_GRANTS"], { type: "json", value: {} });
});

test("a bad name, bucket or grant fails the config, naming what is wrong", () => {
  assert.throws(() => poneglyph({ name: "my_db", entrypoint: "./index.ts" }), /name "my_db" must be/);
  assert.throws(() => poneglyph({ name: "-db", entrypoint: "./index.ts" }), /name "-db" must be/);
  assert.throws(() => poneglyph({ name: "a".repeat(60), entrypoint: "./index.ts" }), /bucket "a{60}-index" must be .*pass a shorter name or a bucket/);
  assert.throws(() => poneglyph({ name: "db", entrypoint: "./index.ts", bucket: "Graphs" }), /bucket "Graphs" must be/);
  assert.throws(() => poneglyph({ name: "db", entrypoint: "./index.ts", grants: { app: { tasks: ["write"] } } }), /poneglyph: grants\.app\.tasks: writing requires "read" too/);
});

test("a dev instance runs the package's own instance Worker, in dev only", () => {
  const dev = devInstance({ name: "my-db", grants: { "my-app": { "*": ["read"] } } });
  assert.equal(dev.devOnly, true);
  assert.equal(dev.config.name, "my-db");
  assert.match(String(dev.config.entrypoint), /[\\/]server[\\/]index\.js$/);
  assert.deepEqual((dev.config.env as Record<string, unknown>)["GRAPH_GRANTS"], { type: "json", value: { "my-app": { "*": ["read"] } } });
});
