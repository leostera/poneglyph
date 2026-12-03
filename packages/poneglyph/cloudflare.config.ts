import { bindings, defineConfig, exports } from "cf/config";
import * as entrypoint from "./src/server/index.ts" with { type: "cf-worker" };

// The instance Worker, as poneglyph() in src/cloudflare.ts configures it. `bun run build` checks
// that it builds, and `cf workers types` gives the package's Workers code its runtime types. It is
// written out rather than calling poneglyph(): cf loads this file with Node's TypeScript support,
// which does not map the source's ".js" import specifiers to ".ts" files. Nothing deploys it from
// this repository: an instance deploys from the project `poneglyph create` makes.
const name = "poneglyph";

export default defineConfig({
  worker: {
    name,
    entrypoint,
    compatibilityDate: "2026-10-13",
    compatibilityFlags: ["nodejs_compat"],
    workersDev: false,
    previewUrls: false,
    limits: { cpuMs: 30_000, subrequests: 100_000 },
    env: {
      PARTITIONS: bindings.durableObject({ worker: name, exportName: "PartitionDO" }),
      SHARDS: bindings.durableObject({ worker: name, exportName: "IndexShardDO" }),
      ROOTS: bindings.durableObject({ worker: name, exportName: "GraphRootDO" }),
      PROJECTIONS: bindings.durableObject({ worker: name, exportName: "ProjectionDO" }),
      TELEMETRY: bindings.durableObject({ worker: name, exportName: "TelemetryDO" }),
      INDEX: bindings.r2({ name: `${name}-index` }),
      GRAPH_GRANTS: bindings.json({}),
      LOADER: bindings.workerLoader(),
    },
    exports: {
      PartitionDO: exports.durableObject({ storage: "sqlite" }),
      IndexShardDO: exports.durableObject({ storage: "sqlite" }),
      GraphRootDO: exports.durableObject({ storage: "sqlite" }),
      ProjectionDO: exports.durableObject({ storage: "sqlite" }),
      TelemetryDO: exports.durableObject({ storage: "sqlite" }),
    },
  },
});
