// The index in R2: immutable segments and the manifest that names them (RFD0008, "Index shards
// and R2"). Segments are never rewritten, so an isolate caches them for good; the manifest is
// cached briefly, which is part of how stale a default read is.

import { manifestKey, type Env } from "./env.ts";
import { fromWire, type IndexedFact } from "./facts.ts";

/** Facts are bucketed by field: every query clause names a field, so a query reads few buckets. */
export const BUCKETS = 16;
const MANIFEST_TTL_MS = 500;

const SEGMENT_CACHE_FACTS = 300_000; // about 100 MB is the most an isolate should spend on them

export type SegmentRef = Readonly<{ name: string; facts: number }>;

export type Manifest = Readonly<{
  graph: string;
  partitions: number;
  /** Every transaction in an epoch at or below this one is in the segments named here. */
  watermark: number;
  /** Segments by field bucket, oldest first. */
  buckets: Readonly<Record<string, readonly SegmentRef[]>>;
  updatedAt: number;
}>;

const manifests = new Map<string, { manifest: Manifest | null; at: number }>();
const segments = new Map<string, readonly IndexedFact[]>();
let cachedFacts = 0;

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
  if (typeof m.graph !== "string" || !Number.isSafeInteger(m.partitions) || !Number.isSafeInteger(m.watermark) || typeof m.buckets !== "object" || m.buckets === null) {
    throw new Error("manifest has invalid fields");
  }
  for (const refs of Object.values(m.buckets)) {
    if (!Array.isArray(refs) || !refs.every((r) => typeof r?.name === "string" && Number.isSafeInteger(r?.facts))) throw new Error("manifest buckets are invalid");
  }
  return m as unknown as Manifest;
}

/** Tests only: make this isolate hold `manifest` for `graph`, as a reader that read it a moment ago would. */
export function primeManifest(graph: string, manifest: Manifest | null): void {
  manifests.set(graph, { manifest, at: Date.now() });
}

export async function readSegment(env: Env, name: string): Promise<readonly IndexedFact[]> {
  const cached = segments.get(name);
  if (cached) return cached;
  const object = await env.INDEX.get(name);
  if (object === null) throw new Error(`segment ${name} is missing`);
  const body = (await object.json()) as { facts?: unknown };
  if (!Array.isArray(body.facts)) throw new Error(`segment ${name} has no facts`);
  const facts = Object.freeze(body.facts.map(fromWire));
  while (cachedFacts + facts.length > SEGMENT_CACHE_FACTS && segments.size > 0) {
    const [oldest, held] = segments.entries().next().value!;
    segments.delete(oldest);
    cachedFacts -= held.length;
  }
  segments.set(name, facts);
  cachedFacts += facts.length;
  return facts;
}

export function segmentName(graph: string, bucket: number, watermark: number, seq: number, kind: "flush" | "compacted"): string {
  return `graphs/${graph}/segments/${bucket}/${String(watermark).padStart(14, "0")}-${seq}-${kind}.json`;
}
