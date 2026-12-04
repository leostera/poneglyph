import { resolve } from "node:path";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { spockServiceBinding } from "vitest-spock/cloudflare";
import { toJsonValue } from "./src/cloudflare.js";
import { parseProjectionsConfig } from "./src/projection-config.js";

const testProjections = parseProjectionsConfig({
  "r2-all": {
    graph: "proj-r2",
    sink: { kind: "r2", bucket: "proj-export", prefix: "entities/" },
    batch: { maxEntities: 50 },
    retry: { maxAttempts: 3, initialBackoffMs: 100, maxBackoffMs: 500 },
  },
  "r2-kind": {
    graph: "proj-kind",
    select: { entityKind: "onepiece:class:crew" },
    sink: { kind: "r2", bucket: "proj-export", prefix: "crew/" },
  },
  "r2-fields": {
    graph: "proj-fields",
    select: { entityKind: "onepiece:class:crew", fields: ["onepiece:bounty"] },
    sink: { kind: "r2", bucket: "proj-export", prefix: "bounties/" },
  },
  "r2-where": {
    graph: "proj-where",
    select: { where: "app:status(E, 'active')" },
    sink: { kind: "r2", bucket: "proj-export", prefix: "active/" },
  },
  "r2-backfill": {
    graph: "proj-backfill",
    select: { entityKind: "onepiece:class:crew" },
    sink: { kind: "r2", bucket: "proj-export", prefix: "bf/" },
    batch: { maxEntities: 2 },
    autoStart: false,
  },
  "r2-archive": {
    graph: "proj-archive",
    sink: { kind: "r2", bucket: "proj-export", prefix: "arch/" },
  },
  "r2-compact": {
    graph: "proj-compact",
    sink: { kind: "r2", bucket: "proj-export", prefix: "compact/" },
  },
  "r2-console": {
    graph: "proj-console",
    sink: { kind: "r2", bucket: "proj-export", prefix: "console/" },
  },
  "spock-alarm": {
    graph: "spock-proj-alarm",
    sink: { kind: "r2", bucket: "proj-export", prefix: "spock-alarm/" },
  },
  "spock-backfill": {
    graph: "spock-proj-backfill",
    select: { entityKind: "onepiece:class:crew" },
    sink: { kind: "r2", bucket: "proj-export", prefix: "spock-bf/" },
    batch: { maxEntities: 1 },
    autoStart: false,
  },
  "spock-delivery": {
    graph: "spock-proj-delivery",
    sink: { kind: "r2", bucket: "proj-export", prefix: "spock-del/" },
  },
  "spock-dlq": {
    graph: "spock-proj-dlq",
    sink: { kind: "r2", bucket: "proj-export", prefix: "spock-dlq/" },
    batch: { maxEntities: 1 },
    retry: { maxAttempts: 2, initialBackoffMs: 100, maxBackoffMs: 200 },
    deadLetter: true,
  },
  "spock-nodlq": {
    graph: "spock-proj-nodlq",
    sink: { kind: "r2", bucket: "proj-export", prefix: "spock-nodlq/" },
    batch: { maxEntities: 1 },
    retry: { maxAttempts: 2, initialBackoffMs: 100, maxBackoffMs: 200 },
    deadLetter: false,
  },
  "spock-time": {
    graph: "spock-proj-time",
    sink: { kind: "r2", bucket: "proj-export", prefix: "spock-time/" },
  },
}).configs;

// The storage Worker in workerd, with real Durable Objects, alarms and an R2 bucket (miniflare).
export default defineConfig({
  plugins: [
    cloudflareTest({
      main: "./tests/worker.ts",
      miniflare: {
        compatibilityDate: "2026-10-06",
        bindings: {
          INITIAL_PARTITIONS: "4",
          FLUSH_MS: "1000",
          LOCATION_HINT: "weur",
          TOKEN_WINDOW_MS: "10000",
          // Tests fire the index check themselves (runDurableObjectAlarm), so none fires after a test has ended.
          INDEX_CHECK_MS: "600000",
          CACHE_ORIGIN: "https://poneglyph.test",
          PROJECTIONS_CONFIG: toJsonValue(testProjections),
        },
        durableObjects: {
          PARTITIONS: { className: "PartitionDO", useSQLite: true },
          SHARDS: { className: "IndexShardDO", useSQLite: true },
          ROOTS: { className: "GraphRootDO", useSQLite: true },
          PROJECTIONS: { className: "ProjectionDO", useSQLite: true },
          TELEMETRY: { className: "TelemetryDO", useSQLite: true },
        },
        r2Buckets: ["INDEX", "PROJECTION_R2_0"],
        serviceBindings: {
          ...spockServiceBinding({ rootDir: resolve(import.meta.dirname, "../..") }),
        },
      },
    }),
  ],
  test: {
    setupFiles: ["vitest-spock/cloudflare/setup"],
    restoreMocks: true,
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
