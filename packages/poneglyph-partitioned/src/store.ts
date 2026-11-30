// The manifest: the one R2 object that says what the index holds (RFD0008, "Watermark").
// The graph's root writes it at most once a second, after the segments it names. Readers cache it
// briefly, which is part of how stale a default read is.

import { manifestKey, type Env } from "./env.ts";
import type { SegmentRef } from "./segment.ts";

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

export async function readManifest(env: Env, graph: string, fresh: boolean): Promise<Manifest | null> {
  const cached = manifests.get(graph);
  if (!fresh && cached && Date.now() - cached.at < MANIFEST_TTL_MS) return cached.manifest;
  const object = await env.INDEX.get(manifestKey(graph));
  const manifest = object === null ? null : parseManifest(await object.json());
  manifests.set(graph, { manifest, at: Date.now() });
  return manifest;
}

function parseManifest(input: unknown): Manifest {
  if (typeof input !== "object" || input === null) throw new Error("manifest is not an object");
  const m = input as Record<string, unknown>;
  if (typeof m.graph !== "string" || !Number.isSafeInteger(m.partitions) || !Number.isSafeInteger(m.shards) || !Number.isSafeInteger(m.watermark)
    || typeof m.buckets !== "object" || m.buckets === null || !Array.isArray(m.shardWatermarks)) {
    throw new Error("manifest has invalid fields");
  }
  for (const refs of Object.values(m.buckets)) {
    if (!Array.isArray(refs) || !refs.every((r) => typeof r?.name === "string" && Number.isSafeInteger(r?.headerBytes) && Number.isSafeInteger(r?.minEpoch))) {
      throw new Error("manifest buckets are invalid");
    }
  }
  return m as unknown as Manifest;
}

/** Tests only: make this isolate hold `manifest` for `graph`, as a reader that read it a moment ago would. */
export function primeManifest(graph: string, manifest: Manifest | null): void {
  manifests.set(graph, { manifest, at: Date.now() });
}
