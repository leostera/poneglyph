// The Worker of a Poneglyph instance, for its cloudflare.config.ts:
//
//   import * as entrypoint from "./index.ts" with { type: "cf-worker" };
//   export default defineConfig({ worker: poneglyph({ name: "my-db", entrypoint, grants }) });
//
// Runs in Node when the cf CLI loads the config: nothing here may import cloudflare:workers. The
// Worker is plain data, typed exactly, so that both cf's defineConfig and the Vite plugin's
// auxiliaryWorkers take it.

import { fileURLToPath } from "node:url";
import type { WorkerConfig } from "cf/config";
import { parseGrants, type GraphGrants } from "./server/authorization.js";

export type { GraphGrants, GraphPermission } from "./server/authorization.js";

/** An entry module: the module a `with { type: "cf-worker" }` import gives, or a path. */
type Entrypoint = NonNullable<WorkerConfig["entrypoint"]>;

export type PoneglyphOptions<E extends Entrypoint = Entrypoint> = Readonly<{
  /**
   * The Worker's name, which apps bind to. The Worker owns the Durable Objects that hold the
   * graphs: a Worker of another name starts empty, so never change it once there is data.
   */
  name: string;
  /** The instance's entry module: `import * as entrypoint from "./index.ts" with { type: "cf-worker" }`. */
  entrypoint: E;
  /**
   * Which apps may use which graphs. An app binds the instance with `props: { clientId }`; "*"
   * covers every graph the client has no entry of its own for. Without grants, every call is denied.
   */
  grants?: GraphGrants;
  /** The R2 bucket of the graphs' index, `<name>-index` by default. Never change it once there is data. */
  bucket?: string;
  /** The Workers compatibility date. The default is the one this version of Poneglyph is tested with. */
  compatibilityDate?: string;
  /** Where new Durable Objects are placed, such as "weur" or "enam". */
  locationHint?: string;
  observability?: WorkerConfig["observability"];
}>;

/**
 * A Poneglyph instance inside an app's own `cf dev` session, for the Vite plugin:
 *
 *   cloudflare({ auxiliaryWorkers: [devInstance({ name: "my-db", grants: { "my-app": { "*": ["read", "write"] } } })] })
 *
 * The app's binding then reaches it with its props; a call between two dev sessions arrives
 * without them, and is denied. It never ships with the app: deploy the instance from its project.
 */
export function devInstance(options: Omit<PoneglyphOptions, "entrypoint">): { devOnly: true; config: InstanceWorker<string> } {
  const entrypoint = fileURLToPath(new URL("./server/index.js", import.meta.url));
  return { devOnly: true, config: poneglyph({ ...options, entrypoint }) };
}

/** A copy of the grants as plain JSON, as the binding takes it. */
function plainGrants(grants: GraphGrants): Record<string, Record<string, string[]>> {
  return Object.fromEntries(Object.entries(grants).map(([client, graphs]) =>
    [client, Object.fromEntries(Object.entries(graphs).map(([graph, permissions]) => [graph, [...permissions]]))]));
}

/** The compatibility date this version of Poneglyph is tested with. */
export const COMPATIBILITY_DATE = "2026-10-13";

type DurableObjectNamespaceBinding = { type: "durable-object"; worker: string; exportName: string };
type SqliteClass = { type: "durable-object"; storage: "sqlite" };

/** An instance's Worker, as `cf` and the Vite plugin take it (the plugin takes a path as the entrypoint). */
export type InstanceWorker<E extends Entrypoint = Entrypoint> = {
  name: string;
  entrypoint: E;
  compatibilityDate: string;
  compatibilityFlags: string[];
  workersDev: false;
  previewUrls: false;
  limits: { cpuMs: number; subrequests: number };
  observability: NonNullable<WorkerConfig["observability"]>;
  env: {
    PARTITIONS: DurableObjectNamespaceBinding;
    SHARDS: DurableObjectNamespaceBinding;
    ROOTS: DurableObjectNamespaceBinding;
    INDEX: { type: "r2"; name: string };
    GRAPH_GRANTS: { type: "json"; value: Record<string, Record<string, string[]>> };
    LOCATION_HINT?: { type: "text"; value: string };
  };
  exports: { PartitionDO: SqliteClass; IndexShardDO: SqliteClass; GraphRootDO: SqliteClass };
};

const WORKER_NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const BUCKET_NAME = /^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])$/;

export function poneglyph<E extends Entrypoint>(options: PoneglyphOptions<E>): InstanceWorker<E> {
  const { name, entrypoint } = options;
  if (!WORKER_NAME.test(name)) {
    throw new RangeError(`poneglyph: name ${JSON.stringify(name)} must be 1 to 63 lowercase letters, digits and hyphens, not starting or ending with a hyphen`);
  }
  const bucket = options.bucket ?? `${name}-index`;
  if (!BUCKET_NAME.test(bucket)) {
    throw new RangeError(`poneglyph: bucket ${JSON.stringify(bucket)} must be 3 to 63 lowercase letters, digits and hyphens${options.bucket === undefined ? "; pass a shorter name or a bucket" : ""}`);
  }
  const grants = options.grants ?? {};
  try {
    parseGrants(grants);
  } catch (error) {
    throw new RangeError(`poneglyph: ${(error as Error).message}`);
  }

  return {
    name,
    entrypoint,
    compatibilityDate: options.compatibilityDate ?? COMPATIBILITY_DATE,
    compatibilityFlags: ["nodejs_compat"],
    // Apps reach the instance through service bindings only: no public URL of any kind.
    workersDev: false,
    previewUrls: false,
    // A query reads segments from R2 and the caller's writes from partitions: one subrequest each.
    limits: { cpuMs: 30_000, subrequests: 100_000 },
    observability: options.observability ?? { enabled: true },
    env: {
      PARTITIONS: { type: "durable-object", worker: name, exportName: "PartitionDO" },
      SHARDS: { type: "durable-object", worker: name, exportName: "IndexShardDO" },
      ROOTS: { type: "durable-object", worker: name, exportName: "GraphRootDO" },
      INDEX: { type: "r2", name: bucket },
      GRAPH_GRANTS: { type: "json", value: plainGrants(grants) },
      ...(options.locationHint === undefined ? {} : { LOCATION_HINT: { type: "text", value: options.locationHint } }),
    },
    exports: {
      PartitionDO: { type: "durable-object", storage: "sqlite" },
      IndexShardDO: { type: "durable-object", storage: "sqlite" },
      GraphRootDO: { type: "durable-object", storage: "sqlite" },
    },
  };
}
