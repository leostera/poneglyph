import { execSync } from "node:child_process";
import { bindings, defineConfig, exports } from "cf/config";
import * as api from "./src/index.ts" with { type: "cf-worker" };
import * as bench from "./src/bench.ts" with { type: "cf-worker" };

// Hosted benchmarks of Poneglyph's storage (RFD0008), on throwaway resources in
// lostera-individual-account only. The resource names are the prototype's, so its recorded runs
// stay where they were. Two Workers from one config: the API (default mode) and its load generator (`--mode bench`), so
// the generator's CPU never shares an isolate with a partition. Both are served only on custom
// domains behind the "poneglyph-partitioned" Access application ("Just Me", and a Service Auth
// policy for the benchmark harness's token), with no workers.dev or preview URLs, and both check
// the Access JWT themselves (src/access.ts).
const ACCOUNT_ID = "776b37f0f2474156eb01cf93c764b2e9";
const API_NAME = "poneglyph-partitioned";
const BENCH_NAME = "poneglyph-partitioned-bench";
const API_HOSTNAME = "poneglyph.lostera.me.cloudflare.dev";
const BENCH_HOSTNAME = "poneglyph-bench.lostera.me.cloudflare.dev";
const COMPATIBILITY_DATE = "2026-10-06";
/** Partitions, indexers and load drivers start here. Advisory, and only applied on creation. */
const LOCATION_HINT = "weur";
/** The account's Access team domain, and the AUD of the Access application. Neither is secret. */
const ACCESS_TEAM_DOMAIN = "cf-lostera-individual-account.cloudflareaccess.com";
/** The "poneglyph-partitioned (exp/partitioned-writes)" Access application, on both hostnames. */
const ACCESS_AUD = "c1e0e672a20c4b51b62998bc535a2715d53ae6ec75048c80de4b4fca014439fe";
/** Client ids of the Access service tokens let in: "poneglyph-partitioned-bench", the harness's. Not secrets. */
const ACCESS_SERVICE_CLIENTS = "44e284b7fffb31d9d9242401697a989c.access";
const ACCESS_PEOPLE = "lostera@cloudflare.com";

const commit = (() => {
  try {
    const sha = execSync("git rev-parse HEAD", { encoding: "utf8" }).trim();
    const dirty = execSync("git status --porcelain", { encoding: "utf8" }).trim().length > 0;
    return dirty ? `${sha}-dirty` : sha;
  } catch {
    return "unknown";
  }
})();

const access = {
  ACCESS_TEAM_DOMAIN: bindings.text(ACCESS_TEAM_DOMAIN),
  ACCESS_AUD: bindings.text(ACCESS_AUD),
  ACCESS_SERVICE_CLIENTS: bindings.text(ACCESS_SERVICE_CLIENTS),
  ACCESS_PEOPLE: bindings.text(ACCESS_PEOPLE),
};

function benchWorker() {
  return {
      accountId: ACCOUNT_ID,
      worker: {
        name: BENCH_NAME,
        compatibilityDate: COMPATIBILITY_DATE,
        entrypoint: bench,
        workersDev: false,
        previewUrls: false,
        domains: [BENCH_HOSTNAME],
        // A driver makes every call of its point in one invocation.
        limits: { cpuMs: 300_000, subrequests: 10_000_000 },
        observability: { enabled: true, logs: { enabled: true, invocationLogs: true } },
        env: {
          ...access,
          API: bindings.worker({ worker: API_NAME, exportName: "PoneglyphApi" }),
          DRIVERS: bindings.durableObject({ worker: BENCH_NAME, exportName: "LoadDriverDO" }),
          RESULTS: bindings.r2({ name: "poneglyph-partitioned-bench" }),
          LOCATION_HINT: bindings.text(LOCATION_HINT),
          GIT_COMMIT: bindings.text(commit),
          VERSION: bindings.versionMetadata(),
        },
        exports: {
          LoadDriverDO: exports.durableObject({ storage: "sqlite" }),
        },
      },
    };
}

function apiWorker() {
  return {
      accountId: ACCOUNT_ID,
      worker: {
        name: API_NAME,
        compatibilityDate: COMPATIBILITY_DATE,
        entrypoint: api,
        workersDev: false,
        previewUrls: false,
        domains: [API_HOSTNAME],
        limits: { cpuMs: 30_000, subrequests: 100_000 },
        // At 100,000 calls a second, one invocation in a thousand is plenty to find failures.
        observability: { enabled: true, logs: { enabled: true, invocationLogs: true, headSamplingRate: 0.001 } },
        env: {
          ...access,
          PARTITIONS: bindings.durableObject({ worker: API_NAME, exportName: "PartitionDO" }),
          SHARDS: bindings.durableObject({ worker: API_NAME, exportName: "IndexShardDO" }),
          ROOTS: bindings.durableObject({ worker: API_NAME, exportName: "GraphRootDO" }),
          INDEX: bindings.r2({ name: "poneglyph-partitioned-index" }),
          INITIAL_PARTITIONS: bindings.text("16"),
          // A point measures the layout it made its graph with (PUT /v1/graphs/:id), so graphs here never grow.
          GROW_ABOVE_CALLS: bindings.text("100000"),
          LOCATION_HINT: bindings.text(LOCATION_HINT),
          TOKEN_WINDOW_MS: bindings.text(String(5 * 60_000)),
          INDEX_CHECK_MS: bindings.text(String(30_000)),
          CACHE_ORIGIN: bindings.text(`https://${API_HOSTNAME}`),
          GIT_COMMIT: bindings.text(commit),
          VERSION: bindings.versionMetadata(),
        },
        exports: {
          PartitionDO: exports.durableObject({ storage: "sqlite" }),
          IndexShardDO: exports.durableObject({ storage: "sqlite" }),
          GraphRootDO: exports.durableObject({ storage: "sqlite" }),
          // The first prototype's single indexer, replaced by index shards and a root: deleting the
          // class deletes its objects, and their alarms with them.
          IndexerDO: exports.durableObject({ state: "deleted" }),
          PoneglyphApi: exports.worker(),
        },
      },
    };
}

export default defineConfig(({ mode }) => (mode === "bench" ? benchWorker() : apiWorker()));
