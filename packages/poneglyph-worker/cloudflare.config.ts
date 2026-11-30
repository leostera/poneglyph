import { bindings, defineConfig, exports } from "cf/config";
import * as service from "./src/index.ts" with { type: "cf-worker" };
import type { GraphPermission } from "./src/authorization.js";
import { memorybenchGrants } from "./memorybench-grants.ts";
import { splitGrantBindings } from "./src/grant-bindings.ts";

// Deployment-owned policy. The generic service/authorizer has no product names.
type GrantJson = Record<string, Record<string, GraphPermission[]>>;

// The One Piece playground reads (MCP + browser), appends attributed browser
// facts, and bulk-loads the pinned corpus, each through a distinct principal.
const serviceGrants: GrantJson = {
  ...memorybenchGrants,
  playground: { "onepiece-wiki": ["read"] },
  "playground-writer": { "onepiece-wiki": ["read", "write"] },
  "playground-loader": { "onepiece-wiki": ["read", "write"] },
};

const validationGrants: GrantJson = {
  ...serviceGrants,
  "playground-loader": {
    "onepiece-wiki": ["read", "write"],
    onepiece: ["read", "write"],
    "control-plane-validation": ["read", "write"],
  },
};

function makeServiceWorker(name: string, grants: GrantJson) {
  const { GRAPH_GRANTS, ...extraGrants } = splitGrantBindings(grants);
  return {
    name,
    entrypoint: service,
    compatibilityDate: "2026-10-13",
    compatibilityFlags: ["nodejs_compat"],
    workersDev: false,
    previewUrls: false,
    domains: [],
    observability: { enabled: true, headSamplingRate: 0.01, logs: { enabled: true, headSamplingRate: 0.01 }, traces: { enabled: true, headSamplingRate: 0.01 } },
    // A query reads segments from R2 and the caller's writes from partitions: one subrequest each.
    limits: { cpuMs: 30_000, subrequests: 100_000 },
    // No zone serves this Worker, so no CACHE_ORIGIN: segments are read from R2, and cached in the isolate.
    env: {
      PARTITIONS: bindings.durableObject({ worker: name, exportName: "PartitionDO" }),
      SHARDS: bindings.durableObject({ worker: name, exportName: "IndexShardDO" }),
      ROOTS: bindings.durableObject({ worker: name, exportName: "GraphRootDO" }),
      INDEX: bindings.r2({ name: `${name}-index` }),
      GRAPH_GRANTS: bindings.json(GRAPH_GRANTS),
      ...Object.fromEntries(Object.entries(extraGrants).map(([key, value]) => [key, bindings.json(value)])),
    },
    exports: {
      PartitionDO: exports.durableObject({ storage: "sqlite" }),
      IndexShardDO: exports.durableObject({ storage: "sqlite" }),
      GraphRootDO: exports.durableObject({ storage: "sqlite" }),
      // The storage RFD0008 replaced. Deleting a class deletes its objects: no graph is carried over.
      GraphCoordinatorDO: exports.durableObject({ state: "deleted" }),
      GraphLedgerDO: exports.durableObject({ state: "deleted" }),
      GraphTreeDO: exports.durableObject({ state: "deleted" }),
      GraphShardDO: exports.durableObject({ state: "deleted" }),
    },
  };
}

export const serviceWorker = makeServiceWorker("poneglyph-service-worker", serviceGrants);
export const validationWorker = makeServiceWorker("poneglyph-mavplus-validation-worker", validationGrants);
export default defineConfig(({ mode }) => ({
  worker: mode === "mavplus-validation" ? validationWorker : serviceWorker,
}));
