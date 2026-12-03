import {resolve} from "node:path";
import {defineConfig} from "vitest/config";
import {spock} from "vitest-spock/node";

const root = import.meta.dirname;

export default defineConfig({
  test: {
    projects: [
      {
        extends: "./packages/poneglyph/vitest.config.ts",
        test: {
          name: "worker",
          root: resolve(root, "packages/poneglyph"),
          include: ["tests/**/*.test.ts"],
          // tests/node runs in Node: it builds the instance and drives it in Miniflare, and runs the CLI.
          exclude: ["tests/node/**"],
          fileParallelism: false,
          maxWorkers: 1,
        },
      },
      {
        plugins: [spock({ rootDir: root })],
        // Storage modules start background work with waitUntil from the Workers runtime.
        resolve: { alias: { "cloudflare:workers": resolve(root, "packages/poneglyph/tests/node/support/cloudflare-workers.ts") } },
        test: {
          name: "node",
          root,
          environment: "node",
          include: [
            "packages/poneglyph/tests/node/**/*.test.ts",
            "packages/write-path-bench/tests/**/*.test.ts",
            "examples/*/test/**/*.test.ts",
            "sites/*/test/**/*.test.ts",
          ],
          restoreMocks: true,
          testTimeout: 20_000,
          hookTimeout: 20_000,
          fileParallelism: false,
          maxWorkers: 1,
        },
      },
    ],
  },
});
