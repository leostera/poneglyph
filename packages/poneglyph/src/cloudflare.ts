/**
 * Builds the Cloudflare Worker configuration for a Poneglyph instance inside `cloudflare.config.ts`.
 *
 * Runs in Node when the `cf` CLI loads the config: nothing here may runtime-import
 * `cloudflare:workers`. The returned Worker config is plain data, typed so both `cf`'s
 * `defineConfig` and the Vite plugin's `auxiliaryWorkers` accept it.
 */

import { fileURLToPath } from "node:url";
import type { WorkerConfig } from "cf/config";
import type { ProjectionDefinitions } from "./domain/projection.js";
import { parseProjectionsConfig } from "./projection-config.js";
import { AUD, HOSTNAME, TEAM_DOMAIN } from "./server/access.js";
import { CLIENT_ID, parseGrants, type GraphGrants } from "./server/authorization.js";
import { COMPATIBILITY_DATE } from "./version.js";

export type { GraphGrants, GraphPermission } from "./server/authorization.js";
export type {
  ProjectionBatchOptions, ProjectionConfig, ProjectionDefinitions, ProjectionR2SinkConfig, ProjectionRetryOptions,
  ProjectionSelector, ProjectionSinkConfig, ProjectionWorkerSinkConfig,
} from "./domain/projection.js";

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
  /**
   * The console, and /mcp for agents outside the account, on a hostname of a zone in the account.
   * Put a Cloudflare Access application on the hostname first: the instance checks every request
   * carries its token, and refuses all of them without one. Callers act as `clientId` ("console"
   * by default), so grant it the graphs it may see. Without a console the instance has no URL.
   */
  console?: ConsoleOptions;
  /**
   * Static projections (RFD0016): watch a graph's published watermark, select changed entities by
   * kind, field, or Datalog filter, and deliver batches to a bound Worker RPC sink or an R2 bucket.
   */
  projections?: ProjectionDefinitions;
  /**
   * Origin URL used for Cloudflare Cache API keys of immutable R2 segment ranges (reducing R2 Class B reads).
   * Defaults to `https://<console.hostname>` when `console` is configured.
   */
  cacheOrigin?: string;
  /** Interval between active index shard flushes in milliseconds (100–300000). Default 2000. */
  flushMs?: number;
  /** Partitions a new graph starts with before auto-growth (1–512). Default 1. */
  initialPartitions?: number;
  /** Optional Workers Analytics Engine dataset name for zero-DO-cost raw event telemetry. */
  analytics?: string;
  /**
   * Telemetry routing mode:
   * - `"analytics"`: write only to Workers Analytics Engine (skips global TelemetryDO writes; requires `analytics`).
   * - `"both"`: write to both Analytics Engine (when configured) and TelemetryDO (powers Console live charts).
   * - `"do"`: write to TelemetryDO (default when `analytics` is not set, or when `console` is configured).
   * Defaults to `"analytics"` when `analytics` is set without `console`, otherwise `"both"`/`"do"`.
   */
  telemetry?: "do" | "analytics" | "both";
}>;

export type ConsoleOptions = Readonly<{
  hostname: string;
  /** The Access application on the hostname: the team's domain (`<team>.cloudflareaccess.com`) and the application's AUD tag. */
  access: Readonly<{ teamDomain: string; aud: string }>;
  clientId?: string;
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

export { COMPATIBILITY_DATE } from "./version.js";

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
type DurableObjectNamespaceBinding = { type: "durable-object"; worker: string; exportName: string };
type SqliteClass = { type: "durable-object"; storage: "sqlite" };
type WorkerServiceBinding = { type: "worker"; worker: string; exportName?: string };
type R2BucketBinding = { type: "r2"; name: string };
type AnalyticsEngineDatasetBinding = { type: "analytics-engine-dataset"; name?: string };
type InstanceBinding =
  | DurableObjectNamespaceBinding
  | R2BucketBinding
  | WorkerServiceBinding
  | AnalyticsEngineDatasetBinding
  | { type: "worker-loader" }
  | { type: "text"; value: string }
  | { type: "json"; value: JsonValue };

/** An instance's Worker, as `cf` and the Vite plugin take it (the plugin takes a path as the entrypoint). */
export type InstanceWorker<E extends Entrypoint = Entrypoint> = {
  name: string;
  entrypoint: E;
  compatibilityDate: string;
  compatibilityFlags: string[];
  workersDev: false;
  previewUrls: false;
  domains?: string[];
  limits: { cpuMs: number; subrequests: number };
  observability: NonNullable<WorkerConfig["observability"]>;
  env: {
    PARTITIONS: DurableObjectNamespaceBinding;
    SHARDS: DurableObjectNamespaceBinding;
    ROOTS: DurableObjectNamespaceBinding;
    PROJECTIONS: DurableObjectNamespaceBinding;
    TELEMETRY: DurableObjectNamespaceBinding;
    INDEX: R2BucketBinding;
    GRAPH_GRANTS: { type: "json"; value: Record<string, Record<string, string[]>> };
    LOADER: { type: "worker-loader" };
    LOCATION_HINT?: { type: "text"; value: string };
    CACHE_ORIGIN?: { type: "text"; value: string };
    FLUSH_MS?: { type: "text"; value: string };
    INITIAL_PARTITIONS?: { type: "text"; value: string };
    ANALYTICS?: AnalyticsEngineDatasetBinding;
    TELEMETRY_MODE?: { type: "text"; value: string };
    CONSOLE?: { type: "json"; value: { hostname: string; teamDomain: string; aud: string; clientId: string; name: string; bucket: string } };
    PROJECTIONS_CONFIG?: { type: "json"; value: JsonValue };
  } & Record<string, InstanceBinding>;
  exports: { PartitionDO: SqliteClass; IndexShardDO: SqliteClass; GraphRootDO: SqliteClass; ProjectionDO: SqliteClass; TelemetryDO: SqliteClass };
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
    throw new RangeError(`poneglyph: ${error instanceof Error ? error.message : String(error)}`);
  }
  const console = options.console === undefined ? undefined : consoleBinding(options.console, name, bucket);
  let projections;
  try {
    projections = parseProjectionsConfig(options.projections);
  } catch (error) {
    throw new RangeError(`poneglyph: ${error instanceof Error ? error.message : String(error)}`);
  }

  if (options.telemetry === "analytics" && options.analytics === undefined) {
    throw new RangeError('poneglyph: telemetry: "analytics" requires an `analytics` dataset name');
  }
  const telemetryMode = options.telemetry === "analytics" || (options.telemetry === undefined && options.analytics !== undefined && console === undefined)
    ? "analytics"
    : undefined;

  return {
    name,
    entrypoint,
    compatibilityDate: options.compatibilityDate ?? COMPATIBILITY_DATE,
    compatibilityFlags: ["nodejs_compat"],
    // Apps reach the instance through service bindings; only a console gives it a URL, its own hostname.
    workersDev: false,
    previewUrls: false,
    ...(console === undefined ? {} : { domains: [console.hostname] }),
    // A query reads segments from R2 and the caller's writes from partitions: one subrequest each.
    limits: { cpuMs: 30_000, subrequests: 100_000 },
    observability: options.observability ?? { enabled: true },
    env: buildInstanceEnv({
      name,
      bucket,
      grants,
      locationHint: options.locationHint,
      cacheOrigin: options.cacheOrigin ?? (console === undefined ? undefined : `https://${console.hostname}`),
      flushMs: options.flushMs,
      initialPartitions: options.initialPartitions,
      analytics: options.analytics,
      telemetryMode,
      console,
      projections,
    }),
    exports: {
      PartitionDO: { type: "durable-object", storage: "sqlite" },
      IndexShardDO: { type: "durable-object", storage: "sqlite" },
      GraphRootDO: { type: "durable-object", storage: "sqlite" },
      ProjectionDO: { type: "durable-object", storage: "sqlite" },
      TelemetryDO: { type: "durable-object", storage: "sqlite" },
    },
  };
}


export function toJsonValue(value: unknown): JsonValue {
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) return value.map(toJsonValue);
  if (typeof value === "object") {
    const out: { [key: string]: JsonValue } = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) out[k] = toJsonValue(v);
    }
    return out;
  }
  return null;
}

function buildInstanceEnv(input: Readonly<{
  name: string;
  bucket: string;
  grants: GraphGrants;
  locationHint: string | undefined;
  cacheOrigin: string | undefined;
  flushMs: number | undefined;
  initialPartitions: number | undefined;
  analytics: string | undefined;
  telemetryMode: string | undefined;
  console: ReturnType<typeof consoleBinding> | undefined;
  projections: ReturnType<typeof parseProjectionsConfig>;
}>): InstanceWorker["env"] {
  const env: InstanceWorker["env"] = {
    PARTITIONS: { type: "durable-object", worker: input.name, exportName: "PartitionDO" },
    SHARDS: { type: "durable-object", worker: input.name, exportName: "IndexShardDO" },
    ROOTS: { type: "durable-object", worker: input.name, exportName: "GraphRootDO" },
    PROJECTIONS: { type: "durable-object", worker: input.name, exportName: "ProjectionDO" },
    TELEMETRY: { type: "durable-object", worker: input.name, exportName: "TelemetryDO" },
    INDEX: { type: "r2", name: input.bucket },
    GRAPH_GRANTS: { type: "json", value: plainGrants(input.grants) },
    // Runs the code agents send to /mcp, each in a sandbox of its own (Dynamic Workers).
    LOADER: { type: "worker-loader" },
  };
  if (input.locationHint !== undefined) env.LOCATION_HINT = { type: "text", value: input.locationHint };
  if (input.cacheOrigin !== undefined) env.CACHE_ORIGIN = { type: "text", value: input.cacheOrigin };
  if (input.flushMs !== undefined) env.FLUSH_MS = { type: "text", value: String(input.flushMs) };
  if (input.initialPartitions !== undefined) env.INITIAL_PARTITIONS = { type: "text", value: String(input.initialPartitions) };
  if (input.analytics !== undefined) env.ANALYTICS = { type: "analytics-engine-dataset", name: input.analytics };
  if (input.telemetryMode !== undefined) env.TELEMETRY_MODE = { type: "text", value: input.telemetryMode };
  if (input.console !== undefined) env.CONSOLE = { type: "json", value: input.console };
  if (input.projections.configs.length > 0) {
    env.PROJECTIONS_CONFIG = { type: "json", value: toJsonValue(input.projections.configs) };
  }
  for (const [k, v] of Object.entries(input.projections.workerBindings)) env[k] = v;
  for (const [k, v] of Object.entries(input.projections.r2Bindings)) env[k] = v;
  return env;
}

function consoleBinding(options: ConsoleOptions, name: string, bucket: string) {
  const { hostname, access } = options;
  const clientId = options.clientId ?? "console";
  if (typeof hostname !== "string" || !HOSTNAME.test(hostname)) throw new RangeError(`poneglyph: console.hostname ${JSON.stringify(hostname)} must be a hostname such as db.example.com`);
  if (typeof access?.teamDomain !== "string" || !TEAM_DOMAIN.test(access.teamDomain)) {
    throw new RangeError(`poneglyph: console.access.teamDomain ${JSON.stringify(access?.teamDomain)} must be your Access team's domain, <team>.cloudflareaccess.com`);
  }
  if (typeof access.aud !== "string" || !AUD.test(access.aud)) throw new RangeError("poneglyph: console.access.aud must be the Access application's AUD tag, 64 hexadecimal characters");
  if (!CLIENT_ID.test(clientId)) throw new RangeError(`poneglyph: console.clientId ${JSON.stringify(clientId)} is not a client id (${CLIENT_ID.source})`);
  return { hostname, teamDomain: access.teamDomain, aud: access.aud, clientId, name, bucket };
}
