import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// The API Worker in workerd, with real Durable Objects, alarms and an R2 bucket (miniflare).
export default defineConfig({
  plugins: [
    cloudflareTest({
      main: "./src/index.ts",
      miniflare: {
        compatibilityDate: "2026-10-06",
        bindings: {
          DEFAULT_PARTITIONS: "4",
          LOCATION_HINT: "weur",
          TOKEN_WINDOW_MS: "10000",
          // Tests fire the index check themselves (runDurableObjectAlarm), so none fires after a test has ended.
          INDEX_CHECK_MS: "600000",
          CACHE_ORIGIN: "https://poneglyph.test",
          GIT_COMMIT: "test",
          ACCESS_TEAM_DOMAIN: "test.cloudflareaccess.com",
          ACCESS_AUD: "0".repeat(64),
          ACCESS_SERVICE_CLIENTS: "",
          ACCESS_PEOPLE: "lostera@cloudflare.com",
        },
        durableObjects: {
          PARTITIONS: { className: "PartitionDO", useSQLite: true },
          SHARDS: { className: "IndexShardDO", useSQLite: true },
          ROOTS: { className: "GraphRootDO", useSQLite: true },
        },
        r2Buckets: ["INDEX"],
      },
    }),
  ],
  test: {
    include: ["test/**/*.test.ts"],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    fileParallelism: false,
    maxWorkers: 1,
  },
});
