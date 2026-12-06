// The manifest: the one R2 object that says what the index holds (RFD0008, "Watermark").
// The graph's root writes it at most once a second, after the segments it names. Readers cache it
// briefly, which is part of how stale a default read is: at most MANIFEST_STALE_MS, from the read
// that took it from R2, whichever isolate made that read.

import { MAX_STALENESS_MS } from "../domain/read-token.js";
import { cacheOrigin, inBackground, manifestKey, type StorageEnv } from "./environment.js";
import { isRecord } from "../domain/result.js";
import type { SegmentRef } from "./segment.js";

/** How long an isolate answers with a manifest before it reads the graph's again. */
const MANIFEST_TTL_MS = 1_000;
/**
 * How old a manifest may be and still answer a default read while the isolate reads a newer one in
 * the background, as old as a colo cache entry read just before it expired and then held for 500 ms
 * could be: reads wait for a manifest only after a pause in them, never under steady traffic.
 */
const MANIFEST_STALE_MS = 1_500;
/**
 * Colo-wide Cache API TTL for manifest.json. Entries carry their R2 read timestamp in
 * `READ_AT_HEADER`, so callers enforce their exact freshness bound (`MANIFEST_STALE_MS` by default,
 * or opt-in `maxStalenessMs` up to `MAX_STALENESS_MS`) and background refreshes always overwrite
 * via `cache.put()` instead of invalidating.
 */
const MANIFEST_COLO_CACHE_SECONDS = Math.floor(MAX_STALENESS_MS / 1_000);
/** The colo cache entry's header with when the manifest was read from R2, so its age carries over. */
const READ_AT_HEADER = "x-fatedb-read-at";

export type Manifest = Readonly<{
  graph: string;
  partitions: number;
  shards: number;
  /** Every write in an epoch at or below this one is in the segments named here. */
  watermark: number;
  /** Segments by field bucket, oldest first. A bucket belongs to one shard. */
  buckets: Readonly<Record<string, readonly SegmentRef[]>>;
  updatedAt: number;
}>;

/**
 * A manifest, and when the read that took it from R2 started: R2 is strongly consistent, so a read
 * that started later answers with one at least as new. `order` tells this isolate's reads apart
 * when the clock, which only moves on I/O, has not; 0 for the colo cache's.
 */
type Held = Readonly<{ manifest: Manifest | null; readAt: number; order: number }>;

const held = new Map<string, Held>();
let readsStarted = 0;
/** The read of each graph's manifest this isolate is waiting for, which every reader that may share it shares. */
const reading = new Map<string, Promise<Held>>();
/** Background R2 refreshes already in flight per graph, deduplicating concurrent SWR refreshes. */
const refreshing = new Set<string>();

function coloCache(): Cache | null {
  return typeof caches !== "undefined" && caches.default ? caches.default : null;
}

function manifestCacheUrl(env: StorageEnv, graph: string): string | null {
  const origin = cacheOrigin(env);
  return origin === null ? null : `${origin}/_manifests/${encodeURIComponent(graph)}`;
}

/**
 * The graph's manifest. `fresh` (or `maxStalenessMs === 0`) reads R2 now, past every cache and any
 * read already under way, so it answers with every manifest written before the call. Otherwise:
 * - within `min(MANIFEST_TTL_MS, staleLimit)`: answers immediately from the isolate cache;
 * - within `staleLimit` (`MANIFEST_STALE_MS` by default, or opt-in `maxStalenessMs`): answers
 *   immediately from the isolate cache or colo cache while refreshing from R2 in the background
 *   via `cache.put()` overwrite;
 * - older than `staleLimit`: waits for a fresh read, coalesced across concurrent callers.
 */
export async function readManifest(env: StorageEnv, graph: string, fresh: boolean, maxStalenessMs?: number): Promise<Manifest | null> {
  const staleLimit = maxStalenessMs === undefined ? MANIFEST_STALE_MS : Math.min(Math.max(0, Math.floor(maxStalenessMs)), MAX_STALENESS_MS);
  if (fresh || staleLimit === 0) {
    // Its own read's, even when a later one answered first: the caller needs what R2 held when it called.
    const read = await readFromR2(env, graph);
    hold(graph, read);
    return read.manifest;
  }
  const freshLimit = Math.min(MANIFEST_TTL_MS, staleLimit);
  const cached = held.get(graph);
  const age = cached === undefined ? Infinity : Date.now() - cached.readAt;
  if (cached !== undefined && age < freshLimit) return cached.manifest;
  if (cached !== undefined && age < staleLimit) {
    scheduleRefresh(env, graph);
    return cached.manifest;
  }
  const resolved = await sharedRead(env, graph, staleLimit);
  if (Date.now() - resolved.readAt >= staleLimit) {
    return hold(graph, await readFromR2(env, graph)).manifest;
  }
  return resolved.manifest;
}

function sharedRead(env: StorageEnv, graph: string, staleLimit: number): Promise<Held> {
  const underWay = reading.get(graph);
  if (underWay !== undefined) return underWay;
  const read = readNewer(env, graph, staleLimit);
  reading.set(graph, read);
  return read;
}

function scheduleRefresh(env: StorageEnv, graph: string): void {
  if (refreshing.has(graph)) return;
  refreshing.add(graph);
  inBackground(async () => {
    try {
      const than = held.get(graph)?.readAt ?? -Infinity;
      const colo = await readFromColo(env, graph);
      if (colo !== null && colo.readAt > than && Date.now() - colo.readAt < MANIFEST_TTL_MS) {
        hold(graph, colo);
        return;
      }
      hold(graph, await readFromR2(env, graph));
    } finally {
      refreshing.delete(graph);
    }
  });
}

/**
 * A manifest acceptable for `staleLimit`: a fresh colo entry when another isolate read R2 recently,
 * a stale-within-limit colo entry served immediately with a background R2 refresh (overwrite via
 * `cache.put()`), or a direct R2 read that fills the colo cache.
 */
async function readNewer(env: StorageEnv, graph: string, staleLimit: number): Promise<Held> {
  try {
    const than = held.get(graph)?.readAt ?? -Infinity;
    const colo = await readFromColo(env, graph);
    if (colo !== null) {
      const coloAge = Date.now() - colo.readAt;
      const freshLimit = Math.min(MANIFEST_TTL_MS, staleLimit);
      if (coloAge < freshLimit && colo.readAt > than) return hold(graph, colo);
      if (coloAge < staleLimit && colo.readAt >= than) {
        const stored = hold(graph, colo);
        if (coloAge >= freshLimit) scheduleRefresh(env, graph);
        return stored;
      }
    }
    return hold(graph, await readFromR2(env, graph));
  } finally {
    reading.delete(graph);
  }
}

async function readFromColo(env: StorageEnv, graph: string): Promise<Held | null> {
  const cache = coloCache();
  const url = manifestCacheUrl(env, graph);
  if (cache === null || url === null) return null;
  try {
    const hit = await cache.match(url);
    if (hit === undefined) return null;
    // An entry without its read time is from before entries had one: at most MANIFEST_COLO_CACHE_SECONDS old.
    const readAt = Number(hit.headers.get(READ_AT_HEADER) ?? Date.now() - MANIFEST_COLO_CACHE_SECONDS * 1_000);
    return {
      manifest: parseManifest(await hit.json()),
      readAt: Number.isSafeInteger(readAt) ? Math.min(readAt, Date.now()) : Date.now() - MANIFEST_COLO_CACHE_SECONDS * 1_000,
      order: 0,
    };
  } catch {
    // The Cache API is best effort: R2 answers instead.
    return null;
  }
}

/** What R2 holds now; the colo cache gets it only if this read is still the newest held (specs/manifest-colo-monotonicity.spock). */
async function readFromR2(env: StorageEnv, graph: string): Promise<Held> {
  const readAt = Date.now();
  const order = ++readsStarted;
  const object = await env.INDEX.get(manifestKey(graph));
  const manifest = object === null ? null : parseManifest(await object.json());
  const entry: Held = { manifest, readAt, order };
  const current = held.get(graph);
  const superseded = current !== undefined && (current.readAt > readAt || (current.readAt === readAt && current.order > order));
  const regressed = manifest !== null && current?.manifest != null && manifest.watermark < current.manifest.watermark;
  const cache = coloCache();
  const url = manifestCacheUrl(env, graph);
  if (manifest !== null && !superseded && !regressed && cache !== null && url !== null) {
    inBackground(() => cache.put(url, new Response(JSON.stringify(manifest), {
      headers: {
        "content-type": "application/json",
        "cache-control": `public, max-age=${MANIFEST_COLO_CACHE_SECONDS}`,
        [READ_AT_HEADER]: String(readAt),
      },
    })));
  }
  return entry;
}

/** Holds `entry` unless the isolate holds one from a later read, and answers with what it holds. */
function hold(graph: string, entry: Held): Held {
  const current = held.get(graph);
  if (current !== undefined && (current.readAt > entry.readAt || (current.readAt === entry.readAt && current.order > entry.order))) return current;
  held.set(graph, entry);
  return entry;
}

function parseManifest(input: unknown): Manifest {
  if (!isRecord(input)) throw new Error("manifest is not an object");
  const { graph, partitions, shards, watermark, buckets, updatedAt } = input;
  if (typeof graph !== "string" || !isCount(partitions) || !isCount(shards) || !isCount(watermark) || !isCount(updatedAt) || !isRecord(buckets)) {
    throw new Error("manifest has invalid fields");
  }
  const parsed: Record<string, SegmentRef[]> = {};
  for (const [bucket, refs] of Object.entries(buckets)) {
    if (!Array.isArray(refs)) throw new Error(`manifest bucket ${bucket} is not a list`);
    parsed[bucket] = refs.map((ref: unknown) => {
      if (!isRecord(ref)) throw new Error(`manifest bucket ${bucket} holds a segment that is not an object`);
      const { name, facts, bytes, headerBytes, minEpoch, maxEpoch } = ref;
      if (typeof name !== "string" || !isCount(facts) || !isCount(bytes) || !isCount(headerBytes) || !isCount(minEpoch) || !isCount(maxEpoch)) {
        throw new Error(`manifest bucket ${bucket} holds an invalid segment`);
      }
      return { name, facts, bytes, headerBytes, minEpoch, maxEpoch };
    });
  }
  return { graph, partitions, shards, watermark, buckets: parsed, updatedAt };
}

function isCount(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
}

/** Tests only: make this isolate hold `manifest` for `graph`, as a reader that read it `ageMs` ago would. */
export function primeManifest(graph: string, manifest: Manifest | null, ageMs = 0): void {
  held.set(graph, { manifest, readAt: Date.now() - ageMs, order: ++readsStarted });
}

/** Tests only: drop the isolate-cached manifest for `graph`, as a cold isolate would. */
export function forgetManifest(graph: string): void {
  held.delete(graph);
}
