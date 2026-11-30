import { bindings, defineConfig, exports } from "cf/config";
import * as service from "./src/index.ts" with { type: "cf-worker" };
import type { GraphPermission } from "./src/authorization.js";

// Deployment-owned policy: each application that binds the service gets a principal (the
// binding's props.clientId) and its graphs here. None binds it now, so nothing is granted.
type GrantJson = Record<string, Record<string, GraphPermission[]>>;
const serviceGrants: GrantJson = {};

function makeServiceWorker(name: string, grants: GrantJson) {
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
      GRAPH_GRANTS: bindings.json(grants),
    },
    exports: {
      PartitionDO: exports.durableObject({ storage: "sqlite" }),
      IndexShardDO: exports.durableObject({ storage: "sqlite" }),
      GraphRootDO: exports.durableObject({ storage: "sqlite" }),
    },
  };
}

export const serviceWorker = makeServiceWorker("poneglyph-service-worker", serviceGrants);
export default defineConfig({ worker: serviceWorker });
