import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// The storage Worker in workerd, with real Durable Objects, alarms and an R2 bucket (miniflare).
export default defineConfig({
  plugins: [
    cloudflareTest({
      main: "./src/worker.ts",
      miniflare: {
        compatibilityDate: "2026-10-06",
        bindings: {
          DEFAULT_PARTITIONS: "4",
          LOCATION_HINT: "weur",
          TOKEN_WINDOW_MS: "10000",
          // Tests fire the index check themselves (runDurableObjectAlarm), so none fires after a test has ended.
          INDEX_CHECK_MS: "600000",
          CACHE_ORIGIN: "https://poneglyph.test",
          TODO_SHARED_PASSPHRASE: "test-only-shared-passphrase",
        },
        durableObjects: {
          PARTITIONS: { className: "PartitionDO", useSQLite: true },
          SHARDS: { className: "IndexShardDO", useSQLite: true },
          ROOTS: { className: "GraphRootDO", useSQLite: true },
          TODO_HUBS: { className: "TodoHubDO", useSQLite: true },
        },
        r2Buckets: ["INDEX"],
      },
    }),
  ],
  test: {
    restoreMocks: true,
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
