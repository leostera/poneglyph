// What the console and agents read about an instance: its graphs, each graph's layout and index,
// schema, queries and entities. Every call acts as one client id, and the grants decide what it
// sees, as they do for apps. Only making a graph writes, and it needs the write grant.

import type { FactValue } from "../domain/fact-value.js";
import { parseGraphId } from "../domain/graph-id.js";
import {
  projectionMatchesGraph, readProjectionsConfig,
  type ProjectionBackfillSince, type ProjectionDeadLetter, type ProjectionDetail, type ProjectionState,
  type ResolvedProjectionConfig,
} from "../domain/projection.js";
import { ANNOTATIONS, below, DEFINITIONS, KINDS, labelFields, SCHEMA, schemaTerms, typeFields, VALUE_TAGS, valueType, type SchemaStatement, type SchemaTerm } from "../domain/vocabulary.js";
import { latencyOf, type Latency } from "../domain/histogram.js";
import type {
  ObservabilityDimension, ObservabilityFilters, ObservabilityRange, QueryStatsResponse, TrafficResponse,
} from "../telemetry/model.js";
import { epochEndMs } from "../storage/keys.js";
import { canonicalValue } from "../storage/facts.js";
import type { FlushStat } from "../storage/shard.js";
import { projectionStub, telemetryStub, type StorageEnv } from "../storage/environment.js";
import { flushTelemetry } from "./telemetry.js";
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
  shardStatus: readonly ShardSummary[];
  partitionStatus: readonly PartitionSummary[];
}>;

/** An index shard: what its live segments hold, as the graph counts its facts, and how its flushes and merges go. */
export type ShardSummary = Readonly<{
  shard: number; depth: number; watermark: number; lagMs: number | null; facts: number; segments: number; bytes: number; errors: number;
  /** Its recent flushes, of up to the last 120: how long each took, end to end, and how many fell behind. */
  flushes: Readonly<{ count: number; lastAt: number | null; p50Ms: number | null; maxMs: number | null; behind: number }>;
  /** Merges since the shard started. */
  compactions: Readonly<{ runs: number; lastMs: number; maxMs: number }>;
}>;

/**
 * A partition: its log, its writes, and its own service time. A partition keeps its counts in
 * memory, so they start again when it does, at `startedAt`; it stops after 10 idle minutes.
 */
export type PartitionSummary = Readonly<{
  partition: number; calls: number; layoutVersion: number; startedAt: number;
  /** Rows (each one commit) in its own log, and the last row it has written to the graph's log in R2. */
  rows: number; archived: number;
  commits: number; txs: number; replays: number; conflicts: number; colo: string | null; lastWriteAt: number | null; service: Latency | null;
}>;

export type EntityFacts = Readonly<{
  id: string;
  watermark: number;
  facts: readonly Readonly<{ field: string; value: FactValue }>[];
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
function flushSummary(flushes: readonly FlushStat[]): ShardSummary["flushes"] {
  const times = flushes.map((f) => f.totalMs).sort((a, b) => a - b);
  return {
    count: flushes.length, lastAt: flushes.at(-1)?.at ?? null, p50Ms: times[Math.floor((times.length - 1) / 2)] ?? null, maxMs: times.at(-1) ?? null,
    behind: flushes.filter((f) => f.behind).length,
  };
}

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
      shard: sh.shard, depth: sh.depth, watermark: sh.watermark, lagMs: behind(sh.watermark), facts: sh.liveFacts, segments: sh.segments, bytes: sh.bytes, errors: sh.errors.length,
      flushes: flushSummary(sh.flushes), compactions: { runs: sh.compactions.runs, lastMs: sh.compactions.lastMs, maxMs: sh.compactions.maxMs },
    })),
    partitionStatus: s.partitions.map((p) => ({
      partition: p.partition, calls: p.calls, layoutVersion: p.layoutVersion, startedAt: p.startedAt, rows: p.rows, archived: p.archived, commits: p.commits,
      txs: p.txs, replays: p.replays, conflicts: p.conflicts, colo: p.colo, lastWriteAt: p.lastEpoch === 0 ? null : epochEndMs(p.lastEpoch),
      service: p.service.buckets.length === 0 ? null : latencyOf(p.service),
    })),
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
    metrics: { totalMs: m.totalMs, manifestMs: m.manifestMs, tailMs: m.tailMs, evaluationMs: m.evaluationMs, waitedMs: m.waitedMs, restarts: m.restarts, segmentsTouched: m.source.segmentsTouched, tuplesRead: m.source.tuplesRead },
  };
}

/** The fields a graph's active facts use, and their values' tags: what agents' `schema()` returns. */
export async function observedSchema(env: AdminEnv, clientId: string, graphId: string) {
  await permissions(env, clientId, graphId);
  const answer = await schema(env, graphId, {});
  return { fields: answer.fields, watermark: answer.watermark };
}

export type GraphSchema = Readonly<{ watermark: number; terms: readonly SchemaTerm[] }>;

/** The graph's classes, fields and value types: what its schema facts declare, and the fields its facts use. */
export async function graphSchema(env: AdminEnv, clientId: string, graphId: string): Promise<GraphSchema> {
  await permissions(env, clientId, graphId);
  return readSchema(env, graphId);
}

/** Schema terms one graph declares, at most, and facts one check reads. */
const MAX_TERMS = 10_000;
const MAX_CHECKED = 10_000;
const SAMPLE = 25;

async function readSchema(env: AdminEnv, graphId: string): Promise<GraphSchema> {
  const rows = async (datalog: string) => (await query(env, graphId, { query: datalog }, { limit: MAX_TERMS })).rows;
  const typed = (kind: string) => `'${SCHEMA.type}'(T, ${JSON.stringify(kind)})`;
  const read = async (datalog: string, field: string, kind?: string): Promise<SchemaStatement[]> =>
    (await rows(datalog)).flatMap((row) => {
      const entity = idOf(row["T"]);
      const value = kind === undefined ? row["V"] : { type: "reference" as const, value: kind };
      return entity === null || value === undefined ? [] : [{ entity, field, value }];
    });
  // Labels and docs are read on typed terms only: instances may carry labels too, by the million.
  const kinds = Object.keys(KINDS);
  const [observed, statements] = await Promise.all([
    schema(env, graphId, {}),
    Promise.all([
      ...kinds.map((kind) => read(typed(kind), SCHEMA.type, kind)),
      ...kinds.flatMap((kind) => ANNOTATIONS.map((field) => read(`${typed(kind)}, '${field}'(T, V)`, field))),
      ...DEFINITIONS.map((field) => read(`'${field}'(T, V)`, field)),
    ]),
  ]);
  return { watermark: observed.watermark, terms: schemaTerms(statements.flat(), observed.fields) };
}

/**
 * How a field's facts fit its domain or its range: their entities' classes, by the type fields; and
 * their values' classes, for a range of classes, or their value types, for a range of value types.
 */
export type Fit = Readonly<{
  /** Facts checked: the first MAX_CHECKED of the field's. */
  checked: number;
  truncated: boolean;
  fits: number;
  /** Facts whose end names no class: an entity, or a value referencing one, when classes would decide. */
  untyped: number;
  /** Facts outside the domain or range, by the class their end names instead, or by their value's type. */
  outside: readonly Readonly<{ class: string; facts: number; sample: readonly Readonly<{ entity: string; value: FactValue }>[] }>[];
}>;

export type TermUsage = Readonly<{
  id: string;
  watermark: number;
  /** A class's instances, its subclasses' included, by the graph's type fields; a field's active facts. */
  count: number;
  /** A class's instances that name it rather than a class below it; a field's active facts. */
  direct: number;
  truncated: boolean;
  sample: readonly Readonly<{ entity: string; value: FactValue | null }>[];
  names: Readonly<Record<string, string>>;
  domainFit: Fit | null;
  rangeFit: Fit | null;
  /** For a functional field: the entities, among the facts checked, with more than one value. */
  repeated: Readonly<{ count: number; sample: readonly string[] }> | null;
  /** For an inverse functional field: the values, among the facts checked, that more than one entity holds. */
  shared: Readonly<{ count: number; sample: readonly FactValue[] }> | null;
}>;

/** What a class or field holds: a class's instances, a field's facts, and how they fit its domain and range. */
export async function describeTerm(env: AdminEnv, clientId: string, graphId: string, termId: string): Promise<TermUsage> {
  await permissions(env, clientId, graphId);
  const { watermark, terms } = await readSchema(env, graphId);
  const term = terms.find((t) => t.id === termId);
  const read = (datalog: string, limit = MAX_CHECKED) => query(env, graphId, { query: datalog }, { limit });
  const id = JSON.stringify(termId);
  const types = typeFields(terms).filter((f) => isUsed(terms, f));
  const labels = namingFields(terms);
  const names: Record<string, string> = {};
  const name = async (pattern: string, variable: string): Promise<void> => {
    await Promise.all(labels.map(async (label) => {
      for (const row of (await read(`${pattern}, '${label}'(${variable}, N)`)).rows) {
        const at = idOf(row[variable]), text = row["N"]?.type === "text" ? row["N"].value : null;
        if (at !== null && text !== null) names[at] ??= text;
      }
    }));
  };
  const none = { id: termId, watermark, count: 0, direct: 0, truncated: false, sample: [], names, domainFit: null, rangeFit: null, repeated: null, shared: null };
  if (term === undefined || term.kind === "value" || termId.includes("'")) return none;

  if (term.kind === "class") {
    // An instance of a subclass is an instance of the class too.
    const subclasses = below(terms, termId, (t) => t.subclassOf);
    const patterns = types.flatMap((f) => subclasses.map((c) => ({ c, pattern: `'${f}'(E, ${JSON.stringify(c)})` })));
    const answers = await Promise.all(patterns.map(async ({ c, pattern }) => ({ c, answer: await read(pattern) })));
    const of = (list: typeof answers) => {
      const ids = new Set<string>();
      for (const { answer } of list) {
        for (const row of answer.rows) {
          const id = idOf(row["E"]);
          if (id !== null) ids.add(id);
        }
      }
      return ids;
    };
    const entities = [...of(answers)];
    await Promise.all(patterns.map(({ pattern }) => name(pattern, "E")));
    const sample = entities.sort((a, b) => (names[a] ?? `~${a}`).localeCompare(names[b] ?? `~${b}`)).slice(0, SAMPLE);
    return {
      ...none, count: entities.length, direct: of(answers.filter((a) => a.c === termId)).size,
      truncated: answers.some(({ answer }) => answer.truncated === true), sample: sample.map((entity) => ({ entity, value: null })),
    };
  }

  const pattern = `'${termId}'(E, V)`;
  const facts = await read(pattern);
  const refs = term.observed.includes("reference");
  await Promise.all([name(pattern, "E"), refs ? name(pattern, "V") : null]);
  const kindOf = (id: string) => terms.find((t) => t.id === id)?.kind;
  const fit = async (end: "E" | "V", allowed: readonly string[]): Promise<Fit | null> => {
    // A graph's own value types name no tag a value could have, so nothing can be checked against them.
    if (allowed.length === 0 || allowed.some((id) => kindOf(id) === "value" && !VALUE_TYPE_IDS.has(id))) return null;
    const tags = new Set(allowed.filter((id) => VALUE_TYPE_IDS.has(id)));
    const classes = allowed.filter((id) => !VALUE_TYPE_IDS.has(id));
    const anyEntity = classes.includes(SCHEMA.entity);
    const subclassOf = (t: SchemaTerm): readonly string[] => t.subclassOf;
    const within = new Set(classes.flatMap((c) => below(terms, c, subclassOf)));
    const classesOf = new Map<string, string[]>();
    let truncated = facts.truncated === true;
    if (classes.length > 0 && !anyEntity) {
      for (const answer of await Promise.all(types.map((f) => read(`${pattern}, '${f}'(${end}, K)`)))) {
        truncated ||= answer.truncated === true;
        for (const row of answer.rows) {
          const at = idOf(row[end]), kind = idOf(row["K"]);
          if (at !== null && kind !== null) classesOf.set(at, [...(classesOf.get(at) ?? []), kind]);
        }
      }
    }
    let fits = 0, untyped = 0;
    const outside = new Map<string, { facts: number; sample: { entity: string; value: FactValue }[] }>();
    const misfit = (by: string, entity: string, value: FactValue): void => {
      const entry = outside.get(by) ?? { facts: 0, sample: [] };
      entry.facts++;
      if (entry.sample.length < 5) entry.sample.push({ entity, value });
      outside.set(by, entry);
    };
    for (const row of facts.rows) {
      const entity = idOf(row["E"]) ?? "", at = row[end], v = row["V"];
      if (at === undefined || v === undefined) continue;
      if (tags.has(valueType(at.type))) fits++;
      else if (at.type !== "reference" || classes.length === 0) misfit(valueType(at.type), entity, v);
      else if (anyEntity) fits++;
      else {
        const kinds = classesOf.get(at.value);
        const firstKind = kinds?.[0];
        if (kinds === undefined || firstKind === undefined) untyped++;
        else if (kinds.some((k) => within.has(k))) fits++;
        else misfit(firstKind, entity, v);
      }
    }
    return { checked: facts.rows.length, truncated, fits, untyped, outside: [...outside].sort(([, a], [, b]) => b.facts - a.facts).map(([c, e]) => ({ class: c, facts: e.facts, sample: e.sample })) };
  };
  const [domainFit, rangeFit] = await Promise.all([fit("E", term.domain), fit("V", term.range)]);
  /** The values at one end that more than one fact holds. */
  const many = (key: "E" | "V"): FactValue[] => {
    const seen = new Map<string, { value: FactValue; n: number }>();
    for (const row of facts.rows) {
      const value = row[key];
      if (value === undefined) continue;
      const k = canonicalValue(value), entry = seen.get(k);
      if (entry === undefined) seen.set(k, { value, n: 1 });
      else entry.n++;
    }
    return [...seen.values()].filter((e) => e.n > 1).map((e) => e.value);
  };
  const repeated = term.functional ? many("E").flatMap((v) => idOf(v) ?? []) : null;
  const shared = term.inverseFunctional ? many("V") : null;
  return {
    ...none, count: facts.rows.length, direct: facts.rows.length, truncated: facts.truncated === true,
    sample: facts.rows.slice(0, SAMPLE).flatMap((row) => row["V"] === undefined ? [] : [{ entity: idOf(row["E"]) ?? "", value: row["V"] }]),
    domainFit, rangeFit,
    repeated: repeated === null ? null : { count: repeated.length, sample: repeated.slice(0, 5) },
    shared: shared === null ? null : { count: shared.length, sample: shared.slice(0, 5) },
  };
}

/** An id a value holds: a reference's, or text holding one, as queries match them. */
const idOf = (value: FactValue | undefined): string | null =>
  value !== undefined && (value.type === "reference" || value.type === "text") ? value.value : null;

const VALUE_TYPE_IDS: ReadonlySet<string> = new Set(VALUE_TAGS.map(valueType));

const isUsed = (terms: readonly SchemaTerm[], field: string): boolean => (terms.find((t) => t.id === field)?.observed.length ?? 0) > 0;

/** The fields entities are named by: Label and the graph's fields below it, else a field that reads as a name. */
function namingFields(terms: readonly SchemaTerm[]): string[] {
  const declared = labelFields(terms).filter((f) => isUsed(terms, f) && !f.includes("'"));
  if (declared.length > 0) return declared;
  const named = nameField(terms.filter((t) => t.kind === "field" && !t.builtIn && t.observed.length > 0).map((t) => t.id));
  return named === undefined || named.includes("'") ? [] : [named];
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
    return answer.rows.flatMap((row) => row["Value"] === undefined ? [] : [{ field, value: row["Value"] }]);
  }));
  const incoming = await Promise.all([...references].map(async (field) => {
    const p = predicate(field);
    if (p === null) return [];
    const [answer, withNames] = await Promise.all([
      read(`${p}(Entity, ${id})`),
      nameP === null ? null : read(`${p}(Entity, ${id}), ${nameP}(Entity, Name)`),
    ]);
    truncated ||= answer.truncated === true;
    for (const row of withNames?.rows ?? []) {
      const at = idOf(row["Entity"]), name = row["Name"]?.type === "text" ? row["Name"].value : null;
      if (at !== null && name !== null) names[at] ??= name;
    }
    return answer.rows.flatMap((row) => idOf(row["Entity"]) ?? []).map((entity) => ({ field, entity }));
  }));
  const facts = own.flat();
  if (nameP !== null) {
    const targets = [...new Set(facts.flatMap((f) => (f.value.type === "reference" ? [f.value.value] : [])))].slice(0, MAX_NAMED);
    await Promise.all(targets.map(async (target) => {
      const answer = await query(env, graphId, { query: `${nameP}(${JSON.stringify(target)}, Name)` }, { limit: 1 });
      const name = answer.rows[0]?.["Name"];
      if (name?.type === "text") names[target] = name.value;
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

function requireProjectionConfig(env: AdminEnv, graphId: string, name: string): ResolvedProjectionConfig {
  const configs = readProjectionsConfig(env.PROJECTIONS_CONFIG);
  const found = configs.find((c) => c.name === name && projectionMatchesGraph(c, graphId));
  if (found === undefined) throw new GraphError(404, `projection ${JSON.stringify(name)} is not configured for graph ${graphId}`);
  return found;
}

async function requireWrite(env: AdminEnv, clientId: string, graphId: string): Promise<void> {
  if (!(await permissions(env, clientId, graphId)).includes("write")) throw new GraphAuthorizationError();
}

/** All projections configured for `graphId`, with their live state from ProjectionDO. */
export async function listProjections(env: AdminEnv, clientId: string, graphId: string): Promise<ProjectionState[]> {
  await permissions(env, clientId, graphId);
  const matching = readProjectionsConfig(env.PROJECTIONS_CONFIG).filter((c) => projectionMatchesGraph(c, graphId));
  if (matching.length === 0 || env.PROJECTIONS === undefined) return [];
  return Promise.all(matching.map((c) => projectionStub(env, graphId, c.name).status({ graph: graphId, projection: c.name })));
}

/** All projections across every graph this client may read (for the top-level Console Projections page). */
export async function listAllProjections(env: AdminEnv, clientId: string): Promise<ProjectionState[]> {
  const configs = readProjectionsConfig(env.PROJECTIONS_CONFIG);
  if (configs.length === 0 || env.PROJECTIONS === undefined) return [];
  const authorizer = staticAuthorizer(env.GRAPH_GRANTS);
  const existing = await listGraphs(env, clientId);
  const graphIds = new Set(existing.map((g) => g.id));
  for (const config of configs) {
    for (const g of config.graphs) {
      if (g === "*") continue;
      const parsed = parseGraphId(g);
      if (!parsed.ok) continue;
      const granted = await authorizer.permissionsFor({ clientId, graphId: parsed.value });
      if (granted.includes("read")) graphIds.add(parsed.value);
    }
  }
  const pairs: { graph: string; name: string }[] = [];
  for (const graph of [...graphIds].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    for (const config of configs) {
      if (projectionMatchesGraph(config, graph)) pairs.push({ graph, name: config.name });
    }
  }
  return Promise.all(pairs.map(({ graph, name }) => projectionStub(env, graph, name).status({ graph, projection: name })));
}

export async function projectionDetail(
  env: AdminEnv, clientId: string, graphId: string, name: string, limit?: number,
): Promise<ProjectionDetail> {
  await permissions(env, clientId, graphId);
  requireProjectionConfig(env, graphId, name);
  return projectionStub(env, graphId, name).detail({ graph: graphId, projection: name, ...(limit === undefined ? {} : { limit }) });
}

export async function projectionDeadLetters(
  env: AdminEnv, clientId: string, graphId: string, name: string, limit?: number,
): Promise<readonly ProjectionDeadLetter[]> {
  await permissions(env, clientId, graphId);
  requireProjectionConfig(env, graphId, name);
  return projectionStub(env, graphId, name).deadLetters({ graph: graphId, projection: name, ...(limit === undefined ? {} : { limit }) });
}

export async function startProjection(env: AdminEnv, clientId: string, graphId: string, name: string): Promise<ProjectionState> {
  await requireWrite(env, clientId, graphId);
  requireProjectionConfig(env, graphId, name);
  return projectionStub(env, graphId, name).start({ graph: graphId, projection: name });
}

export async function stopProjection(env: AdminEnv, clientId: string, graphId: string, name: string): Promise<ProjectionState> {
  await requireWrite(env, clientId, graphId);
  requireProjectionConfig(env, graphId, name);
  return projectionStub(env, graphId, name).stop({ graph: graphId, projection: name });
}

export async function backfillProjection(
  env: AdminEnv, clientId: string, graphId: string, name: string, since?: ProjectionBackfillSince,
): Promise<ProjectionState> {
  await requireWrite(env, clientId, graphId);
  requireProjectionConfig(env, graphId, name);
  return projectionStub(env, graphId, name).backfill({ graph: graphId, projection: name, ...(since === undefined ? {} : { since }) });
}

export async function replayProjection(
  env: AdminEnv, clientId: string, graphId: string, name: string,
  input: Readonly<{ mode: "dead-letters"; deliveryIds?: readonly string[] } | { mode: "from-start" }>,
): Promise<Readonly<{ replayed?: number; state: ProjectionState }>> {
  await requireWrite(env, clientId, graphId);
  requireProjectionConfig(env, graphId, name);
  const stub = projectionStub(env, graphId, name);
  if (input.mode === "from-start") {
    return { state: await stub.replayFromStart({ graph: graphId, projection: name }) };
  }
  return stub.replayDeadLetters({ graph: graphId, projection: name, ...(input.deliveryIds === undefined ? {} : { deliveryIds: input.deliveryIds }) });
}

export async function discardProjectionDeadLetters(
  env: AdminEnv, clientId: string, graphId: string, name: string, deliveryIds?: readonly string[],
): Promise<Readonly<{ discarded: number; state: ProjectionState }>> {
  await requireWrite(env, clientId, graphId);
  requireProjectionConfig(env, graphId, name);
  return projectionStub(env, graphId, name).discardDeadLetters({
    graph: graphId, projection: name, ...(deliveryIds === undefined ? {} : { deliveryIds }),
  });
}

function readableGraphsFor(env: AdminEnv, clientId: string): Readonly<{ allowed: readonly string[] | "*"; denied: readonly string[] }> {
  const clientGrants = parseGrants(env.GRAPH_GRANTS).get(clientId);
  if (clientGrants === undefined) return { allowed: [], denied: [] };
  const wildcard = clientGrants.get(ALL_GRAPHS);
  if (wildcard !== undefined && wildcard.includes("read")) {
    // Honor explicit per-graph denials (e.g. `"secret": []`) even under wildcard `"*"`
    // (specs/telemetry-wildcard-explicit-deny.spock).
    const denied: string[] = [];
    for (const [graph, perms] of clientGrants) {
      if (graph !== ALL_GRAPHS && !perms.includes("read")) denied.push(graph);
    }
    return { allowed: "*", denied };
  }
  const allowed: string[] = [];
  for (const [graph, perms] of clientGrants) {
    if (graph !== ALL_GRAPHS && perms.includes("read")) allowed.push(graph);
  }
  if (allowed.length > 0) allowed.push("_instance");
  return { allowed, denied: [] };
}

/** Traffic rollups for the graphs this client may read, or null when telemetry is not bound. */
export async function trafficStats(
  env: AdminEnv,
  clientId: string,
  range: ObservabilityRange,
  by: ObservabilityDimension | null,
  filters: ObservabilityFilters,
): Promise<TrafficResponse | null> {
  const stub = telemetryStub(env);
  if (stub === null) return null;
  await flushTelemetry(env);
  const { allowed, denied } = readableGraphsFor(env, clientId);
  return stub.queryTraffic({ range, by, filters, allowedGraphs: allowed, ...(denied.length === 0 ? {} : { deniedGraphs: denied }) });
}

/** Query-shape rollups for the graphs this client may read, or null when telemetry is not bound. */
export async function queryShapeStats(
  env: AdminEnv,
  clientId: string,
  range: ObservabilityRange,
  filters: ObservabilityFilters,
): Promise<QueryStatsResponse | null> {
  const stub = telemetryStub(env);
  if (stub === null) return null;
  await flushTelemetry(env);
  const { allowed, denied } = readableGraphsFor(env, clientId);
  return stub.queryQueries({ range, filters, allowedGraphs: allowed, ...(denied.length === 0 ? {} : { deniedGraphs: denied }) });
}
