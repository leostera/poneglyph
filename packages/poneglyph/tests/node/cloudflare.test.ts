import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "vitest";
import { COMPATIBILITY_DATE, devInstance, poneglyph } from "../../src/cloudflare.js";
import { VERSION } from "../../src/version.js";

test("the version the instance reports is the package's", () => {
  assert.equal(VERSION, JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version);
});

test("an instance's Worker binds its storage, grants and loader, and has no public URL without a console", () => {
  const worker = poneglyph({ name: "my-db", entrypoint: "./index.ts", grants: { "my-app": { "*": ["read", "write"] } } });
  assert.equal(worker.name, "my-db");
  assert.equal(worker.compatibilityDate, COMPATIBILITY_DATE);
  assert.equal(worker.workersDev, false);
  assert.equal(worker.previewUrls, false);
  assert.deepEqual(worker.env, {
    PARTITIONS: { type: "durable-object", worker: "my-db", exportName: "PartitionDO" },
    SHARDS: { type: "durable-object", worker: "my-db", exportName: "IndexShardDO" },
    ROOTS: { type: "durable-object", worker: "my-db", exportName: "GraphRootDO" },
    PROJECTIONS: { type: "durable-object", worker: "my-db", exportName: "ProjectionDO" },
    TELEMETRY: { type: "durable-object", worker: "my-db", exportName: "TelemetryDO" },
    INDEX: { type: "r2", name: "my-db-index" },
    GRAPH_GRANTS: { type: "json", value: { "my-app": { "*": ["read", "write"] } } },
    LOADER: { type: "worker-loader" },
  });
  assert.equal("domains" in worker, false);
  assert.deepEqual(Object.keys(worker.exports ?? {}), ["PartitionDO", "IndexShardDO", "GraphRootDO", "ProjectionDO", "TelemetryDO"]);
});

test("a console gives the instance its hostname, and binds the Access application to check", () => {
  const aud = "c".repeat(64);
  const worker = poneglyph({ name: "my-db", entrypoint: "./index.ts", console: { hostname: "db.example.com", access: { teamDomain: "acme.cloudflareaccess.com", aud } } });
  assert.deepEqual(worker.domains, ["db.example.com"]);
  assert.equal(worker.workersDev, false);
  assert.deepEqual(Reflect.get(worker.env, "CONSOLE"), {
    type: "json", value: { hostname: "db.example.com", teamDomain: "acme.cloudflareaccess.com", aud, clientId: "console", name: "my-db", bucket: "my-db-index" },
  });
  const named = poneglyph({ name: "my-db", entrypoint: "./index.ts", console: { hostname: "db.example.com", access: { teamDomain: "acme.cloudflareaccess.com", aud }, clientId: "ops" } });
  assert.equal(named.env.CONSOLE?.value.clientId, "ops");
  const bad = (console: unknown) => () => poneglyph(Object.assign({ name: "db", entrypoint: "./index.ts", console }));
  assert.throws(bad({ hostname: "https://db.example.com", access: { teamDomain: "acme.cloudflareaccess.com", aud } }), /console\.hostname "https:\/\/db\.example\.com" must be a hostname/);
  assert.throws(bad({ hostname: "db.example.com", access: { teamDomain: "acme.example.com", aud } }), /console\.access\.teamDomain "acme\.example\.com" must be your Access team's domain/);
  assert.throws(bad({ hostname: "db.example.com", access: { teamDomain: "acme.cloudflareaccess.com", aud: "nope" } }), /console\.access\.aud must be the Access application's AUD tag/);
  assert.throws(bad({ hostname: "db.example.com", access: { teamDomain: "acme.cloudflareaccess.com", aud }, clientId: "Ops Team" }), /console\.clientId "Ops Team" is not a client id/);
});

test("options name the bucket and the location, and no grants deny every call", () => {
  const worker = poneglyph({ name: "db", entrypoint: "./index.ts", bucket: "my-graphs", locationHint: "weur" });
  assert.deepEqual(Reflect.get(worker.env, "INDEX"), { type: "r2", name: "my-graphs" });
  assert.deepEqual(Reflect.get(worker.env, "LOCATION_HINT"), { type: "text", value: "weur" });
  assert.deepEqual(Reflect.get(worker.env, "GRAPH_GRANTS"), { type: "json", value: {} });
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
  assert.deepEqual(Reflect.get(dev.config.env, "GRAPH_GRANTS"), { type: "json", value: { "my-app": { "*": ["read"] } } });
});

test("poneglyph auto-wires CACHE_ORIGIN from console hostname and supports cost-tuning & analytics options", () => {
  const withConsole = poneglyph({
    name: "my-db",
    entrypoint: "./index.ts",
    console: { hostname: "db.example.com", access: { teamDomain: "team.cloudflareaccess.com", aud: "a".repeat(64) } },
  });
  assert.deepEqual(withConsole.env.CACHE_ORIGIN, { type: "text", value: "https://db.example.com" });

  const tuned = poneglyph({
    name: "my-db",
    entrypoint: "./index.ts",
    cacheOrigin: "https://cache.example.com",
    flushMs: 5_000,
    initialPartitions: 2,
    analytics: "poneglyph_events",
  });
  assert.deepEqual(tuned.env.CACHE_ORIGIN, { type: "text", value: "https://cache.example.com" });
  assert.deepEqual(tuned.env.FLUSH_MS, { type: "text", value: "5000" });
  assert.deepEqual(tuned.env.INITIAL_PARTITIONS, { type: "text", value: "2" });
  assert.deepEqual(tuned.env.ANALYTICS, { type: "analytics-engine-dataset", name: "poneglyph_events" });
  // Without console, configuring `analytics` defaults TELEMETRY_MODE to "analytics" (skipping TelemetryDO).
  assert.deepEqual(tuned.env.TELEMETRY_MODE, { type: "text", value: "analytics" });

  // With console + analytics, TelemetryDO stays active by default unless telemetry: "analytics" is opted in.
  const both = poneglyph({
    name: "my-db",
    entrypoint: "./index.ts",
    console: { hostname: "db.example.com", access: { teamDomain: "team.cloudflareaccess.com", aud: "a".repeat(64) } },
    analytics: "poneglyph_events",
  });
  assert.equal(both.env.TELEMETRY_MODE, undefined);

  const analyticsOnly = poneglyph({
    name: "my-db",
    entrypoint: "./index.ts",
    console: { hostname: "db.example.com", access: { teamDomain: "team.cloudflareaccess.com", aud: "a".repeat(64) } },
    analytics: "poneglyph_events",
    telemetry: "analytics",
  });
  assert.deepEqual(analyticsOnly.env.TELEMETRY_MODE, { type: "text", value: "analytics" });

  assert.throws(
    () => poneglyph({ name: "my-db", entrypoint: "./index.ts", telemetry: "analytics" }),
    /requires an `analytics` dataset name/,
  );
});
