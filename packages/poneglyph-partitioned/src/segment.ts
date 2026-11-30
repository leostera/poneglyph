// Segments: the index's immutable R2 objects (RFD0008, "Index shards and R2").
//
// A segment holds the fact writes of one field bucket up to a watermark, in two sort orders:
//   EAV  (field, entity, value, source), then key: entity lookups and whole-field scans
//   AVE  (field, datalog value, entity, source), then key: value lookups
// Each order is cut into blocks of BLOCK_ENTRIES entries, and a header lists every block's first
// and last sort key, so a lookup reads only the blocks that can hold its prefix, by byte range.
//
// Layout: 10 ASCII digits (the header's length in bytes), the header JSON, then the blocks. Block
// offsets count from the end of the header. Segments are never rewritten, so any isolate may
// cache headers and blocks for as long as it likes.

import { factValueToDatalogValues, type DatalogValue } from "../../poneglyph/src/datalog/value.js";
import { canonicalValue, compareFacts, fromWire, toWire, type IndexedFact } from "./facts.ts";
import { epochOf } from "./keys.ts";

export const SEGMENT_FORMAT = 1;
const BLOCK_ENTRIES = 256;
const BOUND_CHARS = 120;
const SEP = "\u0000";
const LENGTH_DIGITS = 10;

export type BlockRef = Readonly<{ lo: string; hi: string; offset: number; length: number; entries: number }>;
export type SegmentHeader = Readonly<{
  format: typeof SEGMENT_FORMAT; watermark: number; minEpoch: number; maxEpoch: number; facts: number;
  eav: readonly BlockRef[]; ave: readonly BlockRef[];
}>;
/** What a manifest says about a segment: enough to read its header in one ranged GET. */
export type SegmentRef = Readonly<{ name: string; facts: number; bytes: number; headerBytes: number; minEpoch: number; maxEpoch: number }>;

/** One distinct Datalog value of a fact, and how many times the fact holds it (lists may repeat one). */
export type AveEntry = Readonly<{ dv: DatalogValue; count: number; fact: IndexedFact }>;
export type Section = "eav" | "ave";

export function dvKey(v: DatalogValue): string {
  return `${v.type === "integer" ? "i" : "s"}:${v.value}`;
}

export function eavPrefix(field: string, entity?: string): string {
  return entity === undefined ? field + SEP : field + SEP + entity + SEP;
}

export function avePrefix(field: string, dv: DatalogValue): string {
  return field + SEP + dvKey(dv) + SEP;
}

function eavKey(f: IndexedFact): string {
  return f.field + SEP + f.entity + SEP + canonicalValue(f.value) + SEP + f.source;
}

function aveKey(e: AveEntry): string {
  return e.fact.field + SEP + dvKey(e.dv) + SEP + e.fact.entity + SEP + e.fact.source + SEP + canonicalValue(e.fact.value);
}

export function aveEntriesOf(f: IndexedFact): AveEntry[] {
  const counts = new Map<string, { dv: DatalogValue; count: number }>();
  for (const dv of factValueToDatalogValues(f.value)) {
    const k = dvKey(dv), c = counts.get(k);
    if (c) c.count++;
    else counts.set(k, { dv, count: 1 });
  }
  return [...counts.values()].map(({ dv, count }) => ({ dv, count, fact: f }));
}

// Truncated bounds stay bounds: a prefix of the first key is not above it, and a prefix followed by
// U+FFFF is not below the last key (unless the cut-off part holds U+FFFF, so then it is kept whole).
function loBound(key: string): string {
  return key.length <= BOUND_CHARS ? key : key.slice(0, BOUND_CHARS);
}

function hiBound(key: string): string {
  return key.length <= BOUND_CHARS || key.slice(BOUND_CHARS).includes("\uffff") ? key : `${key.slice(0, BOUND_CHARS)}\uffff`;
}

/** Whether a block whose keys lie in [lo, hi] may hold a key starting with `prefix`. */
export function blockMayHold(block: Pick<BlockRef, "lo" | "hi">, prefix: string): boolean {
  // Keys starting with `prefix` are contiguous; a key above `prefix` that does not start with it is above all of them.
  return block.hi >= prefix && (block.lo <= prefix || block.lo.startsWith(prefix));
}

/**
 * The blocks that may hold keys starting with `prefix`: a contiguous run, found by binary search.
 * Blocks are sorted and their `hi` bounds never decrease, so the first candidate is the first block
 * whose `hi` is not below the prefix.
 */
export function blocksFor(blocks: readonly BlockRef[], prefix: string): readonly BlockRef[] {
  let lo = 0, hi = blocks.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (blocks[mid]!.hi < prefix) lo = mid + 1;
    else hi = mid;
  }
  let end = lo;
  while (end < blocks.length && blockMayHold(blocks[end]!, prefix)) end++;
  return blocks.slice(lo, end);
}

/**
 * The entries of a block, as stored, whose sort key starts with `prefix`: a contiguous run, found by
 * binary search on the key's leading part (field, then entity for EAV or value for AVE). Neither
 * part holds the separator, so ordering by the leading part agrees with ordering by the whole key.
 */
export function entriesUnder(section: Section, entries: readonly unknown[], prefix: string): readonly unknown[] {
  const lead = section === "eav" ? eavLead : aveLead;
  let lo = 0, hi = entries.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (lead(entries[mid]) < prefix) lo = mid + 1;
    else hi = mid;
  }
  let end = lo;
  while (end < entries.length && lead(entries[end]).startsWith(prefix)) end++;
  return entries.slice(lo, end);
}

// The key's leading part, straight from a stored entry: field SEP entity SEP, or field SEP value SEP.
function eavLead(entry: unknown): string {
  const w = entry as unknown[];
  return `${w[6] as string}${SEP}${w[5] as string}${SEP}`;
}

function aveLead(entry: unknown): string {
  const [integer, value, , w] = entry as [number, string, number, unknown[]];
  return `${w[6] as string}${SEP}${integer === 1 ? "i" : "s"}:${value}${SEP}`;
}

export function encodeSegment(facts: readonly IndexedFact[], watermark: number): Readonly<{ bytes: Uint8Array; ref: Omit<SegmentRef, "name"> }> {
  const encoder = new TextEncoder();
  const eav = facts.map((f) => ({ key: eavKey(f), f })).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : compareFacts(a.f, b.f)));
  const ave = facts.flatMap(aveEntriesOf).map((e) => ({ key: aveKey(e), e })).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : compareFacts(a.e.fact, b.e.fact)));
  const chunks: Uint8Array[] = [];
  let offset = 0;
  const blocks = <T extends { key: string }>(rows: T[], encode: (row: T) => unknown): BlockRef[] => {
    const out: BlockRef[] = [];
    for (let i = 0; i < rows.length; i += BLOCK_ENTRIES) {
      const slice = rows.slice(i, i + BLOCK_ENTRIES);
      const bytes = encoder.encode(JSON.stringify(slice.map(encode)));
      out.push({ lo: loBound(slice[0]!.key), hi: hiBound(slice[slice.length - 1]!.key), offset, length: bytes.byteLength, entries: slice.length });
      chunks.push(bytes);
      offset += bytes.byteLength;
    }
    return out;
  };
  const eavBlocks = blocks(eav, (row) => toWire(row.f));
  const aveBlocks = blocks(ave, (row) => [row.e.dv.type === "integer" ? 1 : 0, row.e.dv.value, row.e.count, toWire(row.e.fact)]);
  const epochs = facts.map((f) => epochOf(f.ts));
  const header: SegmentHeader = {
    format: SEGMENT_FORMAT, watermark, minEpoch: Math.min(...epochs), maxEpoch: Math.max(...epochs), facts: facts.length, eav: eavBlocks, ave: aveBlocks,
  };
  const headerBytes = encoder.encode(JSON.stringify(header));
  const length = encoder.encode(String(headerBytes.byteLength).padStart(LENGTH_DIGITS, "0"));
  const bytes = new Uint8Array(length.byteLength + headerBytes.byteLength + offset);
  bytes.set(length, 0);
  bytes.set(headerBytes, length.byteLength);
  let at = length.byteLength + headerBytes.byteLength;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return { bytes, ref: { facts: facts.length, bytes: bytes.byteLength, headerBytes: headerBytes.byteLength, minEpoch: header.minEpoch, maxEpoch: header.maxEpoch } };
}

/** Where segments are read from: R2, behind the data center's cache when there is one. */
export type SegmentStore = Readonly<{
  r2: R2Bucket;
  /** A URL on the Worker's zone per byte range, for the Cache API. Segments never change, so entries never go stale. */
  cacheKey: ((name: string, offset: number, length: number) => string) | null;
}>;

/** `cacheHits`: this isolate's memory. `edgeHits`: the data center's cache. `r2Gets`: reads from R2. */
export type ReadMetrics = { r2Gets: number; edgeHits: number; bytesRead: number; blocksRead: number; cacheHits: number };

export function emptyReadMetrics(): ReadMetrics {
  return { r2Gets: 0, edgeHits: 0, bytesRead: 0, blocksRead: 0, cacheHits: 0 };
}

async function readRange(store: SegmentStore, name: string, offset: number, length: number, metrics: ReadMetrics): Promise<string> {
  const cache = store.cacheKey !== null && typeof caches !== "undefined" ? caches.default : null;
  const key = store.cacheKey?.(name, offset, length);
  if (cache && key) {
    const hit = await cache.match(key);
    if (hit) {
      metrics.edgeHits++;
      return hit.text();
    }
  }
  const object = await store.r2.get(name, { range: { offset, length } });
  if (object === null) throw new Error(`segment ${name} is missing`);
  const text = await object.text();
  metrics.r2Gets++;
  metrics.bytesRead += length;
  if (cache && key) {
    await cache.put(key, new Response(text, { headers: { "cache-control": "public, max-age=604800, immutable" } })).catch(() => undefined);
  }
  return text;
}

// Per-isolate caches; segments are immutable, so nothing here goes stale.
const HEADER_CACHE_ENTRIES = 4_096;
const BLOCK_CACHE_ENTRIES = 200_000;
const headers = new Map<string, SegmentHeader>();
const blockCache = new Map<string, readonly unknown[]>();
let cachedEntries = 0;

export async function readHeader(store: SegmentStore, ref: SegmentRef, metrics: ReadMetrics): Promise<SegmentHeader> {
  const cached = headers.get(ref.name);
  if (cached) {
    metrics.cacheHits++;
    return cached;
  }
  const text = await readRange(store, ref.name, 0, LENGTH_DIGITS + ref.headerBytes, metrics);
  const header = parseHeader(JSON.parse(text.slice(LENGTH_DIGITS)));
  if (headers.size >= HEADER_CACHE_ENTRIES) headers.delete(headers.keys().next().value!);
  headers.set(ref.name, header);
  return header;
}

function parseHeader(input: unknown): SegmentHeader {
  const h = input as SegmentHeader;
  if (typeof h !== "object" || h === null || h.format !== SEGMENT_FORMAT || !Array.isArray(h.eav) || !Array.isArray(h.ave)) throw new Error("segment header is invalid");
  return h;
}

/** The entries of one block, as stored: WireFact for EAV, [integer?, value, count, WireFact] for AVE. */
export async function readBlock(store: SegmentStore, ref: SegmentRef, section: Section, block: BlockRef, metrics: ReadMetrics): Promise<readonly unknown[]> {
  const key = `${ref.name}#${section}#${block.offset}`;
  const cached = blockCache.get(key);
  if (cached) {
    metrics.cacheHits++;
    return cached;
  }
  const text = await readRange(store, ref.name, LENGTH_DIGITS + ref.headerBytes + block.offset, block.length, metrics);
  metrics.blocksRead++;
  const entries = JSON.parse(text) as unknown[];
  if (!Array.isArray(entries) || entries.length !== block.entries) throw new Error(`segment ${ref.name} has a damaged block`);
  while (cachedEntries + entries.length > BLOCK_CACHE_ENTRIES && blockCache.size > 0) {
    const [oldest, held] = blockCache.entries().next().value!;
    blockCache.delete(oldest);
    cachedEntries -= held.length;
  }
  blockCache.set(key, entries);
  cachedEntries += entries.length;
  return entries;
}

export function eavFact(entry: unknown): IndexedFact {
  return fromWire(entry);
}

export function aveEntry(entry: unknown): AveEntry {
  if (!Array.isArray(entry) || entry.length !== 4) throw new Error("segment AVE entry is not a 4-element array");
  const [integer, value, count, wire] = entry as [number, string, number, unknown];
  return { dv: { type: integer === 1 ? "integer" : "string", value }, count, fact: fromWire(wire) };
}

/** Every fact in a segment, for compaction: one GET of the whole object. */
export async function readAllFacts(bucket: R2Bucket, ref: SegmentRef): Promise<IndexedFact[]> {
  const object = await bucket.get(ref.name);
  if (object === null) throw new Error(`segment ${ref.name} is missing`);
  // Offsets count bytes, so decode from the bytes.
  const bytes = new Uint8Array(await object.arrayBuffer());
  const decoder = new TextDecoder();
  const headerLength = Number(decoder.decode(bytes.subarray(0, LENGTH_DIGITS)));
  const header = parseHeader(JSON.parse(decoder.decode(bytes.subarray(LENGTH_DIGITS, LENGTH_DIGITS + headerLength))));
  const start = LENGTH_DIGITS + headerLength;
  return header.eav.flatMap((b) => (JSON.parse(decoder.decode(bytes.subarray(start + b.offset, start + b.offset + b.length))) as unknown[]).map(fromWire));
}
