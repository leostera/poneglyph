// What the console and agents read about an instance: its graphs, each graph's layout and index,
// schema, queries and entities. Every call acts as one client id, and the grants decide what it
// sees, as they do for apps. Only making a graph writes, and it needs the write grant.

import type { DatalogValue } from "../datalog/value.js";
import { parseGraphId } from "../domain/graph-id.js";
import { epochEndMs } from "../storage/keys.js";
import type { StorageEnv } from "../storage/environment.js";
import { readManifest } from "../storage/manifest.js";
import { createGraph, GraphError, query, schema, status, type CreatedGraph } from "../storage/operations.js";
import { ALL_GRAPHS, authorizeGraph, GraphAuthorizationError, parseGrants, staticAuthorizer, type GraphPermission } from "./authorization.js";

export type AdminEnv = StorageEnv & Readonly<{ GRAPH_GRANTS: unknown }>;

export type GraphSummary = Readonly<{
  id: string;
  partitions: number;
  shards: number;
  /** Facts in the index's segments, retractions and facts compaction has not merged yet included. */
  facts: number;
  segments: number;
  watermark: number;
  /**
   * How far the index trails the writes: while it works, how far its watermark trailed real time
   * when it last published; 0 once it has stopped, with nothing left to index. Null before it
   * holds anything.
   */
  lagMs: number | null;
  updatedAt: number;
  permissions: readonly GraphPermission[];
}>;

export type GraphDetail = GraphSummary & Readonly<{
  layout: Readonly<{
    version: number;
    eras: readonly Readonly<{ version: number; from: number; count: number; since: number; at: number }>[];
    shards: readonly Readonly<{ depth: number; prefix: number }>[];
  }> | null;
  growth: Readonly<{ installing: boolean; lastGrewAt: number; callsPerSecond: number | null }>;
  shardStatus: readonly Readonly<{ shard: number; depth: number; watermark: number; lagMs: number | null; facts: number; segments: number; errors: number }>[];
  partitionStatus: readonly Readonly<{ partition: number; rows: number; calls: number; layoutVersion: number; closed: number; commits: number }>[];
}>;

export type EntityFacts = Readonly<{
  id: string;
  watermark: number;
  facts: readonly Readonly<{ field: string; value: DatalogValue }>[];
  referencedBy: readonly Readonly<{ field: string; entity: string }>[];
  /** Some field held more than MAX_PER_FIELD facts, and only the first are here. */
  truncated: boolean;
  /** The names of the entities these facts link to, by the graph's name field, when it has one. */
  names: Readonly<Record<string, string>>;
}>;

const MAX_GRAPHS = 1_000;
/**
 * While a graph's index works, its root publishes a manifest about once a second; the index stops
 * once it has had nothing to index for a while (IDLE_STOP_MS in storage/shard.ts). A manifest older
 * than this is an index that has stopped.
 */
const WORKING_MS = 10_000;
const DEFAULT_LIMIT = 1_000;

async function permissions(env: AdminEnv, clientId: string, graphId: string): Promise<readonly GraphPermission[]> {
  const graph = parseGraphId(graphId);
  if (!graph.ok) throw new GraphError(400, graph.error.message);
  return authorizeGraph(staticAuthorizer(env.GRAPH_GRANTS), { clientId }, { graphId: graph.value });
}

/** The graphs this client may read: every graph with an index, found from the bucket. */
export async function listGraphs(env: AdminEnv, clientId: string): Promise<GraphSummary[]> {
  const authorizer = staticAuthorizer(env.GRAPH_GRANTS);
  const ids: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await env.INDEX.list({ prefix: "graphs/", delimiter: "/", ...(cursor === undefined ? {} : { cursor }) });
    for (const prefix of page.delimitedPrefixes) ids.push(prefix.slice("graphs/".length, -1));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor !== undefined && ids.length < MAX_GRAPHS);
  const summaries = await Promise.all(ids.map(async (id): Promise<GraphSummary | null> => {
    const graph = parseGraphId(id);
    if (!graph.ok) return null;
    const granted = await authorizer.permissionsFor({ clientId, graphId: graph.value });
    if (!granted.includes("read")) return null;
    return summaryOf(env, id, granted);
  }));
  return summaries.filter((s): s is GraphSummary => s !== null).sort((a, b) => a.id.localeCompare(b.id));
}

async function summaryOf(env: AdminEnv, id: string, granted: readonly GraphPermission[]): Promise<GraphSummary | null> {
  const manifest = await readManifest(env, id, false);
  if (manifest === null) return null;
  let facts = 0, segments = 0;
  for (const refs of Object.values(manifest.buckets)) {
    segments += refs.length;
    for (const ref of refs) facts += ref.facts;
  }
  return {
    id, partitions: manifest.partitions, shards: manifest.shards, facts, segments, watermark: manifest.watermark,
    lagMs: manifest.watermark === 0 ? null : Date.now() - manifest.updatedAt > WORKING_MS ? 0 : Math.max(0, manifest.updatedAt - epochEndMs(manifest.watermark)),
    updatedAt: manifest.updatedAt,
    permissions: [...granted],
  };
}

/** One graph's layout, index and partitions, as its root, shards and partitions report them. */
export async function graphDetail(env: AdminEnv, clientId: string, graphId: string): Promise<GraphDetail> {
  const granted = await permissions(env, clientId, graphId);
  const [summary, s] = await Promise.all([summaryOf(env, graphId, granted), status(env, graphId)]);
  const root = s.root;
  const now = Date.now();
  // While the index works, a watermark's lag is how far it trails real time. Once the index has
  // stopped, it is caught up, unless a partition holds a write newer than the watermark.
  const working = summary !== null && now - summary.updatedAt <= WORKING_MS;
  const lastWrite = Math.max(0, ...s.partitions.map((p) => p.lastEpoch));
  const behind = (watermark: number): number | null => (watermark === 0 ? null : !working && lastWrite <= watermark ? 0 : Math.max(0, now - epochEndMs(watermark)));
  const base: GraphSummary = summary ?? {
    id: graphId, partitions: root.partitions, shards: root.shards, facts: 0, segments: 0, watermark: root.watermark, lagMs: null, updatedAt: 0, permissions: [...granted],
  };
  return {
    ...base,
    lagMs: working ? base.lagMs : behind(base.watermark),
    layout: root.layout === null ? null : { version: root.layout.version, eras: root.layout.eras, shards: root.layout.shards },
    growth: { installing: root.growth.installing, lastGrewAt: root.growth.lastGrewAt, callsPerSecond: root.growth.callsPerSecond },
    shardStatus: s.shards.map((sh) => ({
      shard: sh.shard, depth: sh.depth, watermark: sh.watermark, lagMs: behind(sh.watermark), facts: sh.facts, segments: sh.segments, errors: sh.errors.length,
    })),
    partitionStatus: s.partitions.map((p) => ({ partition: p.partition, rows: p.rows, calls: p.calls, layoutVersion: p.layoutVersion, closed: p.closed, commits: p.commits })),
  };
}

export type QueryOptions = Readonly<{ consistency?: "own-writes" | "snapshot"; limit?: number }>;

/** The first `limit` rows (1,000 by default, at most 10,000), and whether there were more. */
export async function runQuery(env: AdminEnv, clientId: string, graphId: string, datalog: string, options: QueryOptions = {}) {
  await permissions(env, clientId, graphId);
  const answer = await query(env, graphId, { query: datalog, ...(options.consistency === undefined ? {} : { consistency: options.consistency }) }, { limit: options.limit ?? DEFAULT_LIMIT });
  const m = answer.metrics;
  return {
    rows: answer.rows, truncated: answer.truncated === true, watermark: answer.watermark,
    metrics: { totalMs: m.totalMs, manifestMs: m.manifestMs, tailMs: m.tailMs, evaluationMs: m.evaluationMs, waitedMs: m.waitedMs, restarts: m.restarts, segmentsTouched: m.source.segmentsTouched },
  };
}

export async function graphSchema(env: AdminEnv, clientId: string, graphId: string) {
  await permissions(env, clientId, graphId);
  const answer = await schema(env, graphId, {});
  return { fields: answer.fields, watermark: answer.watermark };
}

/** A field as a Datalog predicate: quoted, since fields are URIs. */
const predicate = (field: string): string | null => (field.includes("'") ? null : `'${field}'`);

/** The field entities are known by: a name, else a title. The console picks it the same way. */
export function nameField(fields: readonly string[]): string | undefined {
  return fields.find((f) => /(^|[:/._-])name$/i.test(f)) ?? fields.find((f) => /(^|[:/._-])title$/i.test(f));
}

const MAX_PER_FIELD = 500;
const MAX_NAMED = 200;

/** An entity's facts, field by field, the facts whose reference values name it, and the names of both ends. */
export async function describeEntity(env: AdminEnv, clientId: string, graphId: string, entity: string): Promise<EntityFacts> {
  await permissions(env, clientId, graphId);
  const observed = await schema(env, graphId, {});
  const id = JSON.stringify(entity);
  const read = (datalog: string) => query(env, graphId, { query: datalog }, { limit: MAX_PER_FIELD });
  const named = nameField(observed.fields.map((f) => f.field));
  const nameP = named === undefined ? null : predicate(named);
  const references = new Set(observed.fields.filter((f) => f.valueTags.includes("reference")).map((f) => f.field));
  let truncated = false;
  const names: Record<string, string> = {};
  const own = await Promise.all(observed.fields.map(async ({ field }) => {
    const p = predicate(field);
    if (p === null) return [];
    const answer = await read(`${p}(${id}, Value)`);
    truncated ||= answer.truncated === true;
    return answer.rows.map((row) => ({ field, value: row["Value"]! }));
  }));
  const incoming = await Promise.all([...references].map(async (field) => {
    const p = predicate(field);
    if (p === null) return [];
    const [answer, withNames] = await Promise.all([
      read(`${p}(Entity, ${id})`),
      nameP === null ? null : read(`${p}(Entity, ${id}), ${nameP}(Entity, Name)`),
    ]);
    truncated ||= answer.truncated === true;
    for (const row of withNames?.rows ?? []) names[row["Entity"]!.value] ??= row["Name"]!.value;
    return answer.rows.map((row) => ({ field, entity: row["Entity"]!.value }));
  }));
  const facts = own.flat();
  if (nameP !== null) {
    const targets = [...new Set(facts.filter((f) => references.has(f.field) && f.value.type === "string").map((f) => f.value.value))].slice(0, MAX_NAMED);
    await Promise.all(targets.map(async (target) => {
      const answer = await query(env, graphId, { query: `${nameP}(${JSON.stringify(target)}, Name)` }, { limit: 1 });
      const name = answer.rows[0]?.["Name"]?.value;
      if (name !== undefined) names[target] = name;
    }));
  }
  return { id: entity, watermark: observed.watermark, facts, referencedBy: incoming.flat(), truncated, names };
}

/** Makes a graph before its first write, which needs the write grant for it. */
export async function makeGraph(env: AdminEnv, clientId: string, graphId: string, partitions?: number): Promise<CreatedGraph> {
  if (!(await permissions(env, clientId, graphId)).includes("write")) throw new GraphAuthorizationError();
  return createGraph(env, graphId, partitions === undefined ? {} : { partitions });
}

/** The deployed grants, client by client. A malformed policy, which denies everything, shows as none. */
export function grantsOf(env: AdminEnv): Record<string, Record<string, GraphPermission[]>> {
  try {
    const grants = parseGrants(env.GRAPH_GRANTS);
    return Object.fromEntries([...grants].map(([client, graphs]) => [client, Object.fromEntries([...graphs].map(([graph, p]) => [graph, [...p]]))]));
  } catch {
    return {};
  }
}

export { ALL_GRAPHS };
