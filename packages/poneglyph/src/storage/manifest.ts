// The manifest: the one R2 object that says what the index holds (RFD0008, "Watermark").
// The graph's root writes it at most once a second, after the segments it names. Readers cache it
// briefly, which is part of how stale a default read is.

import { cacheOrigin, manifestKey, type StorageEnv } from "./environment.js";
import { isRecord } from "../domain/result.js";
import type { SegmentRef } from "./segment.js";

const MANIFEST_TTL_MS = 500;
/** Colo-wide Cache API TTL for manifest.json, collapsing multi-isolate reads to 1 R2 GET/s/colo. */
const MANIFEST_COLO_CACHE_SECONDS = 1;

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

const manifests = new Map<string, { manifest: Manifest | null; at: number }>();

function coloCache(): Cache | null {
  return typeof caches !== "undefined" && caches.default ? caches.default : null;
}

function manifestCacheUrl(env: StorageEnv, graph: string): string | null {
  const origin = cacheOrigin(env);
  return origin === null ? null : `${origin}/_manifests/${encodeURIComponent(graph)}`;
}

export async function readManifest(env: StorageEnv, graph: string, fresh: boolean): Promise<Manifest | null> {
  const cached = manifests.get(graph);
  if (!fresh && cached && Date.now() - cached.at < MANIFEST_TTL_MS) return cached.manifest;
  const cache = coloCache();
  const url = manifestCacheUrl(env, graph);
  if (!fresh && cache !== null && url !== null) {
    try {
      const hit = await cache.match(url);
      if (hit !== undefined) {
        const manifest = parseManifest(await hit.json());
        manifests.set(graph, { manifest, at: Date.now() });
        return manifest;
      }
    } catch {
      // Cache API is best-effort; fall through to R2.
    }
  }
  const object = await env.INDEX.get(manifestKey(graph));
  const manifest = object === null ? null : parseManifest(await object.json());
  manifests.set(graph, { manifest, at: Date.now() });
  if (manifest !== null && cache !== null && url !== null) {
    await cache.put(
      url,
      new Response(JSON.stringify(manifest), {
        headers: {
          "content-type": "application/json",
          "cache-control": `public, max-age=${MANIFEST_COLO_CACHE_SECONDS}`,
        },
      }),
    ).catch(() => undefined);
  }
  return manifest;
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

/** Tests only: make this isolate hold `manifest` for `graph`, as a reader that read it a moment ago would. */
export function primeManifest(graph: string, manifest: Manifest | null): void {
  manifests.set(graph, { manifest, at: Date.now() });
}

/** Tests only: drop the isolate-cached manifest for `graph`, as a cold isolate would. */
export function forgetManifest(graph: string): void {
  manifests.delete(graph);
}
