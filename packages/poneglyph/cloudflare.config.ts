import { bindings, defineConfig, exports } from "cf/config";
import * as entrypoint from "./src/worker.ts" with { type: "cf-worker" };

const workerName = "poneglyph-scaleout-validation-20261011";
const domain = "poneglyph-scaleout-20261011.poneglyph.leostera.dev";
const compatibilityDate = "2026-10-06";

export default defineConfig({
  worker: {
    name: workerName,
    compatibilityDate,
    entrypoint,
    workersDev: false,
    previewUrls: false,
    domains: [domain],
    // A query reads segments from R2 and the caller's writes from partitions: one subrequest each.
    limits: { cpuMs: 30_000, subrequests: 100_000 },
    observability: { enabled: true },
    env: {
      PARTITIONS: bindings.durableObject({ worker: workerName, exportName: "PartitionDO" }),
      SHARDS: bindings.durableObject({ worker: workerName, exportName: "IndexShardDO" }),
      ROOTS: bindings.durableObject({ worker: workerName, exportName: "GraphRootDO" }),
      INDEX: bindings.r2({ name: `${workerName}-index` }),
      CACHE_ORIGIN: bindings.text(`https://${domain}`),
      TODO_HUBS: bindings.durableObject({ worker: workerName, exportName: "TodoHubDO" }),
    },
    exports: {
      PartitionDO: exports.durableObject({ storage: "sqlite" }),
      IndexShardDO: exports.durableObject({ storage: "sqlite" }),
      GraphRootDO: exports.durableObject({ storage: "sqlite" }),
      TodoHubDO: exports.durableObject({ storage: "sqlite" }),
      // The storage RFD0008 replaced. Deleting a class deletes its objects: no graph is carried over.
      GraphCoordinatorDO: exports.durableObject({ state: "deleted" }),
      GraphLedgerDO: exports.durableObject({ state: "deleted" }),
      GraphTreeDO: exports.durableObject({ state: "deleted" }),
      GraphShardDO: exports.durableObject({ state: "deleted" }),
    },
  },
});
