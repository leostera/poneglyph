// The manifest: the one R2 object that says what the index holds (RFD0008, "Watermark").
// The graph's root writes it at most once a second, after the segments it names. Readers cache it
// briefly, which is part of how stale a default read is.

import { manifestKey, type StorageEnv } from "./environment.js";
import { isRecord } from "../domain/result.js";
import type { SegmentRef } from "./segment.js";

const MANIFEST_TTL_MS = 500;

export type Manifest = Readonly<{
  graph: string;
  partitions: number;
  shards: number;
  /** Every write in an epoch at or below this one is in the segments named here. */
  watermark: number;
  /** Each index shard's own watermark; its segments may hold writes above the graph's. */
  shardWatermarks: readonly number[];
  /** Segments by field bucket, oldest first. A bucket belongs to one shard. */
  buckets: Readonly<Record<string, readonly SegmentRef[]>>;
  updatedAt: number;
}>;

const manifests = new Map<string, { manifest: Manifest | null; at: number }>();

export async function readManifest(env: StorageEnv, graph: string, fresh: boolean): Promise<Manifest | null> {
  const cached = manifests.get(graph);
  if (!fresh && cached && Date.now() - cached.at < MANIFEST_TTL_MS) return cached.manifest;
  const object = await env.INDEX.get(manifestKey(graph));
  const manifest = object === null ? null : parseManifest(await object.json());
  manifests.set(graph, { manifest, at: Date.now() });
  return manifest;
}

function parseManifest(input: unknown): Manifest {
  if (!isRecord(input)) throw new Error("manifest is not an object");
  const { graph, partitions, shards, watermark, shardWatermarks, buckets, updatedAt } = input;
  if (typeof graph !== "string" || !isCount(partitions) || !isCount(shards) || !isCount(watermark) || !isCount(updatedAt)
    || !Array.isArray(shardWatermarks) || !shardWatermarks.every(isCount) || !isRecord(buckets)) {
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
  return { graph, partitions, shards, watermark, shardWatermarks, buckets: parsed, updatedAt };
}

function isCount(n: unknown): n is number {
  return Number.isSafeInteger(n) && (n as number) >= 0;
}

/** Tests only: make this isolate hold `manifest` for `graph`, as a reader that read it a moment ago would. */
export function primeManifest(graph: string, manifest: Manifest | null): void {
  manifests.set(graph, { manifest, at: Date.now() });
}
