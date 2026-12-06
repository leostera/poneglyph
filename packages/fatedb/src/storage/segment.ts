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
//
// The header holds a Bloom filter per order, over the prefixes point lookups ask for ((field,
// entity) and (field, value)): a lookup skips a segment whose filter says it cannot hold its key,
// so it reads the few segments that do, not one block in every segment of the bucket. It also
// counts, by field and value tag, the tuples whose last write in the segment asserts them and
// those whose last write retracts them: what the graph's schema is read from (operations.ts).

import { factValueToDatalogValues, type DatalogValue } from "../datalog/value.js";
import type { FactValue } from "../domain/fact-value.js";
import { canonicalValue, compareFacts, fromWire, lastWrites, toWire, type IndexedFact } from "./facts.js";
import { epochOf } from "./keys.js";

declare global {
  interface CacheStorage {
    /** The Workers runtime's cache in the colo serving the request (https://developers.cloudflare.com/workers/runtime-apis/cache/). */
    readonly default: Cache;
  }
}

export const SEGMENT_FORMAT = 3;
const FILTER_BITS_PER_KEY = 10;
const FILTER_HASHES = 7;
const BLOCK_ENTRIES = 256;
/** Block bounds keep this many characters of a key. */
export const BOUND_CHARS = 120;
const SEP = "\u0000";
const LENGTH_DIGITS = 10;

export type BlockRef = Readonly<{ lo: string; hi: string; offset: number; length: number; entries: number }>;
/** A Bloom filter: `bits` bits, `hashes` probes a key, no false negatives. */
export type Filter = Readonly<{ bits: number; hashes: number; data: Uint8Array }>;
export type ValueTag = FactValue["type"];
export const VALUE_TAGS: readonly ValueTag[] = ["null", "text", "number", "decimal", "boolean", "bytes", "reference", "date", "date_time", "list", "map"];
/** Tuples of one field and value tag whose last write in a segment asserts them, and those whose last write retracts them. */
export type TagCounts = Readonly<{ asserted: number; retracted: number }>;
export type SegmentSchema = Readonly<Record<string, Readonly<Partial<Record<ValueTag, TagCounts>>>>>;
export type SegmentHeader = Readonly<{
  format: typeof SEGMENT_FORMAT; watermark: number; minEpoch: number; maxEpoch: number; facts: number;
  eav: readonly BlockRef[]; ave: readonly BlockRef[];
  filters: Readonly<{ eav: Filter; ave: Filter }>;
  schema: SegmentSchema;
}>;
type StoredFilter = Readonly<{ bits: number; hashes: number; data: string }>;
/** What a manifest says about a segment: enough to read its header in one ranged GET. */
export type SegmentRef = Readonly<{ name: string; facts: number; bytes: number; headerBytes: number; minEpoch: number; maxEpoch: number }>;

/** One distinct Datalog value of a fact, and how many times the fact holds it (lists may repeat one). */
export type AveEntry = Readonly<{ dv: DatalogValue; count: number; fact: IndexedFact }>;
export type Section = "eav" | "ave";

/** How an AVE entry says what its value matches as. Format 3 had 0 and 1; decimals added 2, so older segments read as they were. */
const DV_KINDS: readonly DatalogValue["type"][] = ["string", "integer", "decimal"];

/**
 * Escapes NUL (`\u0000`, the key separator) and `\u0001` so every AVE key component is disjoint
 * from `SEP` and preserves lexicographic order between `aveKey`, `avePrefix`, and `aveLead`.
 */
function escapeValue(value: string): string {
  return value.includes("\u0000") || value.includes("\u0001")
    ? value.replaceAll("\u0001", "\u0001\u0002").replaceAll("\u0000", "\u0001\u0001")
    : value;
}

export function dvKey(v: DatalogValue): string {
  return `${v.type === "integer" ? "i" : v.type === "decimal" ? "d" : "s"}:${escapeValue(v.value)}`;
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

// Truncated bounds stay bounds and preserve monotonicity: a prefix of the first key is not above
// it, and a prefix followed by U+FFFF is not below the last key (unless the cut-off character at
// index BOUND_CHARS is itself U+FFFF, in which case keeping the full key stays >= every shorter
// or non-U+FFFF-at-BOUND_CHARS predecessor; specs/segment-hibound-monotonicity.spock).
function loBound(key: string): string {
  return key.length <= BOUND_CHARS ? key : key.slice(0, BOUND_CHARS);
}

function hiBound(key: string): string {
  return key.length <= BOUND_CHARS || key.charCodeAt(BOUND_CHARS) === 0xffff ? key : `${key.slice(0, BOUND_CHARS)}\uffff`;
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
    const block = blocks[mid];
    if (block !== undefined && block.hi < prefix) lo = mid + 1;
    else hi = mid;
  }
  let end = lo;
  while (end < blocks.length) {
    const block = blocks[end];
    if (block === undefined || !blockMayHold(block, prefix)) break;
    end++;
  }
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
  // The run under the prefix starts at lo, and ends at the first entry after it that is not under
  // it: a binary search too, so a scan of a whole field builds a few leads a block, not one an entry.
  let end = lo;
  hi = entries.length;
  while (end < hi) {
    const mid = (end + hi) >>> 1;
    if (lead(entries[mid]).startsWith(prefix)) end = mid + 1;
    else hi = mid;
  }
  return entries.slice(lo, end);
}

// The key's leading part, straight from a stored entry: field SEP entity SEP, or field SEP value SEP.
function eavLead(entry: unknown): string {
  if (!Array.isArray(entry)) throw new Error("segment EAV entry is not an array");
  const field = entry[6], entity = entry[5];
  if (typeof field !== "string" || typeof entity !== "string") throw new Error("segment EAV entry has invalid lead");
  return `${field}${SEP}${entity}${SEP}`;
}

function aveLead(entry: unknown): string {
  if (!Array.isArray(entry)) throw new Error("segment AVE entry is not an array");
  const kind = entry[0], value = entry[1], w = entry[3];
  if (typeof kind !== "number" || typeof value !== "string" || !Array.isArray(w) || typeof w[6] !== "string") {
    throw new Error("segment AVE entry has invalid lead");
  }
  return `${w[6]}${SEP}${dvKey({ type: DV_KINDS[kind] ?? "string", value })}${SEP}`;
}

function hashPair(key: string): [number, number] {
  let a = 0x811c9dc5, b = 0x9747b28c;
  for (let i = 0; i < key.length; i++) {
    const c = key.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0x5bd1e995);
    b ^= b >>> 15;
  }
  return [a >>> 0, (b >>> 0) | 1];
}

function buildFilter(keys: ReadonlySet<string>): Filter {
  const bits = Math.max(64, Math.ceil(keys.size * FILTER_BITS_PER_KEY));
  const data = new Uint8Array(Math.ceil(bits / 8));
  for (const key of keys) {
    const [h1, h2] = hashPair(key);
    for (let i = 0; i < FILTER_HASHES; i++) {
      const bit = ((h1 + Math.imul(i, h2)) >>> 0) % bits;
      const idx = bit >>> 3;
      data[idx] = (data[idx] ?? 0) | (1 << (bit & 7));
    }
  }
  return { bits, hashes: FILTER_HASHES, data };
}

export function filterMayHold(filter: Filter, key: string): boolean {
  const [h1, h2] = hashPair(key);
  for (let i = 0; i < filter.hashes; i++) {
    const bit = ((h1 + Math.imul(i, h2)) >>> 0) % filter.bits;
    if (((filter.data[bit >>> 3] ?? 0) & (1 << (bit & 7))) === 0) return false;
  }
  return true;
}

/** Whether a segment may hold keys under a point prefix ((field, entity) or (field, value)). */
export function segmentMayHold(header: SegmentHeader, section: Section, prefix: string): boolean {
  return filterMayHold(header.filters[section], prefix);
}

/** The tag counts of these writes: each tuple counts once, by its last write in key order. */
export function schemaOf(facts: Iterable<IndexedFact>): SegmentSchema {
  const schema: Record<string, Partial<Record<ValueTag, { asserted: number; retracted: number }>>> = {};
  for (const f of lastWrites(facts)) {
    const counts = ((schema[f.field] ??= {})[f.value.type] ??= { asserted: 0, retracted: 0 });
    if (f.retraction) counts.retracted++;
    else counts.asserted++;
  }
  return schema;
}

function toBase64(bytes: Uint8Array): string {
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

function fromBase64(text: string): Uint8Array {
  const raw = atob(text);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

const storedFilter = (f: Filter): StoredFilter => ({ bits: f.bits, hashes: f.hashes, data: toBase64(f.data) });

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
      const firstRow = slice[0], lastRow = slice[slice.length - 1];
      if (firstRow === undefined || lastRow === undefined) continue;
      const bytes = encoder.encode(JSON.stringify(slice.map(encode)));
      out.push({ lo: loBound(firstRow.key), hi: hiBound(lastRow.key), offset, length: bytes.byteLength, entries: slice.length });
      chunks.push(bytes);
      offset += bytes.byteLength;
    }
    return out;
  };
  const eavBlocks = blocks(eav, (row) => toWire(row.f));
  const aveBlocks = blocks(ave, (row) => [DV_KINDS.indexOf(row.e.dv.type), row.e.dv.value, row.e.count, toWire(row.e.fact)]);
  // Default empty segments to finite watermark bounds so JSON serialization round-trips (specs/segment-empty-epoch-bounds.spock).
  let minEpoch = facts.length === 0 ? watermark : Infinity;
  let maxEpoch = facts.length === 0 ? watermark : -Infinity;
  for (const f of facts) {
    const e = epochOf(f.ts);
    if (e < minEpoch) minEpoch = e;
    if (e > maxEpoch) maxEpoch = e;
  }
  const eavKeys = new Set(facts.map((f) => eavPrefix(f.field, f.entity)));
  const aveKeys = new Set(ave.map((row) => avePrefix(row.e.fact.field, row.e.dv)));
  const header = {
    format: SEGMENT_FORMAT, watermark, minEpoch, maxEpoch, facts: facts.length, eav: eavBlocks, ave: aveBlocks,
    filters: { eav: storedFilter(buildFilter(eavKeys)), ave: storedFilter(buildFilter(aveKeys)) }, schema: schemaOf(facts),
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
  /**
   * The data center's cache: a URL on the Worker's zone per byte range, for the Cache API, and how
   * to fill it after the answer. Segments never change, so entries never go stale.
   */
  colo: Readonly<{ key: (name: string, offset: number, length: number) => string; fillLater: (fill: () => Promise<unknown>) => void }> | null;
}>;

/** `cacheHits`: this isolate's memory. `edgeHits`: the data center's cache. `r2Gets`: reads from R2. */
export type ReadMetrics = { r2Gets: number; edgeHits: number; bytesRead: number; blocksRead: number; cacheHits: number };

export function emptyReadMetrics(): ReadMetrics {
  return { r2Gets: 0, edgeHits: 0, bytesRead: 0, blocksRead: 0, cacheHits: 0 };
}

async function readRange(store: SegmentStore, name: string, offset: number, length: number, metrics: ReadMetrics): Promise<string> {
  const cache = store.colo !== null && typeof caches !== "undefined" ? caches.default : null;
  const key = store.colo?.key(name, offset, length);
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
    // After the answer: the query has the bytes, and a colo that misses them reads R2 again.
    store.colo?.fillLater(() => cache.put(key, new Response(text, { headers: { "cache-control": "public, max-age=604800, immutable" } })));
  }
  return text;
}

/** Least recently used first out, bounded by the bytes its values were read from. */
export class ByteLru<V> {
  private readonly entries = new Map<string, { value: V; bytes: number }>();
  private held = 0;
  evictions = 0;

  constructor(private readonly limit: number) {}

  get(key: string): V | undefined {
    const entry = this.entries.get(key);
    if (entry === undefined) return undefined;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  set(key: string, value: V, bytes: number): void {
    if (bytes > this.limit) return;
    const prior = this.entries.get(key);
    if (prior) {
      this.entries.delete(key);
      this.held -= prior.bytes;
    }
    this.entries.set(key, { value, bytes });
    this.held += bytes;
    for (const [oldest, entry] of this.entries) {
      if (this.held <= this.limit) break;
      this.entries.delete(oldest);
      this.held -= entry.bytes;
      this.evictions++;
    }
  }

  stats(): Readonly<{ entries: number; bytes: number; evictions: number }> {
    return { entries: this.entries.size, bytes: this.held, evictions: this.evictions };
  }
}

// Per-isolate caches; segments are immutable, so nothing here goes stale. Bounded in the bytes read,
// since an isolate has 128 MB and parsed JSON takes a few times its text: a cache counted in entries
// (200,000 of them, before) holds 80 MB or more of facts, and a busy isolate then spends its time
// collecting garbage.
const HEADER_CACHE_BYTES = 16 * 2 ** 20;
const BLOCK_CACHE_BYTES = 16 * 2 ** 20;
const headers = new ByteLru<SegmentHeader>(HEADER_CACHE_BYTES);
const blockCache = new ByteLru<readonly unknown[]>(BLOCK_CACHE_BYTES);

export function segmentCacheStats() {
  return { headers: headers.stats(), blocks: blockCache.stats() };
}

export async function readHeader(store: SegmentStore, ref: SegmentRef, metrics: ReadMetrics): Promise<SegmentHeader> {
  const cached = headers.get(ref.name);
  if (cached) {
    metrics.cacheHits++;
    return cached;
  }
  const text = await readRange(store, ref.name, 0, LENGTH_DIGITS + ref.headerBytes, metrics);
  const header = parseHeader(JSON.parse(text.slice(LENGTH_DIGITS)));
  headers.set(ref.name, header, ref.headerBytes);
  return header;
}

function isCount(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const VALUE_TAG_SET: ReadonlySet<string> = new Set(VALUE_TAGS);

function isSchema(input: unknown): input is SegmentSchema {
  if (!isObjectRecord(input)) return false;
  return Object.values(input).every((tags: unknown) => isObjectRecord(tags)
    && Object.entries(tags).every(([tag, counts]: [string, unknown]) => VALUE_TAG_SET.has(tag)
      && isObjectRecord(counts)
      && isCount(counts["asserted"]) && isCount(counts["retracted"])));
}

function isBlockRefArray(input: unknown): input is readonly BlockRef[] {
  return Array.isArray(input);
}

function parseFilter(f: unknown): Filter {
  if (!isObjectRecord(f) || !isCount(f["bits"]) || f["bits"] < 8 || !isCount(f["hashes"]) || f["hashes"] < 1 || typeof f["data"] !== "string") {
    throw new Error("segment filter is invalid");
  }
  const data = fromBase64(f["data"]);
  if (data.length * 8 < f["bits"]) throw new Error("segment filter is short");
  return { bits: f["bits"], hashes: f["hashes"], data };
}

function parseHeader(input: unknown): SegmentHeader {
  if (!isObjectRecord(input) || input["format"] !== SEGMENT_FORMAT || !isBlockRefArray(input["eav"]) || !isBlockRefArray(input["ave"])) {
    throw new Error("segment header is invalid");
  }
  const watermark = input["watermark"], facts = input["facts"], minEpoch = input["minEpoch"], maxEpoch = input["maxEpoch"];
  if (typeof watermark !== "number" || typeof facts !== "number" || typeof minEpoch !== "number" || typeof maxEpoch !== "number") {
    throw new Error("segment header is invalid");
  }
  if (!isSchema(input["schema"])) throw new Error("segment schema is invalid");
  const rawFilters = isObjectRecord(input["filters"]) ? input["filters"] : undefined;
  return {
    format: SEGMENT_FORMAT,
    watermark,
    facts,
    minEpoch,
    maxEpoch,
    eav: input["eav"],
    ave: input["ave"],
    schema: input["schema"],
    filters: { eav: parseFilter(rawFilters?.["eav"]), ave: parseFilter(rawFilters?.["ave"]) },
  };
}

/** The entries of one block, as stored: WireFact for EAV, [value kind (DV_KINDS), value, count, WireFact] for AVE. */
export async function readBlock(store: SegmentStore, ref: SegmentRef, section: Section, block: BlockRef, metrics: ReadMetrics): Promise<readonly unknown[]> {
  const key = `${ref.name}#${section}#${block.offset}`;
  const cached = blockCache.get(key);
  if (cached) {
    metrics.cacheHits++;
    return cached;
  }
  const text = await readRange(store, ref.name, LENGTH_DIGITS + ref.headerBytes + block.offset, block.length, metrics);
  metrics.blocksRead++;
  const entries: unknown = JSON.parse(text);
  if (!Array.isArray(entries) || entries.length !== block.entries) throw new Error(`segment ${ref.name} has a damaged block`);
  blockCache.set(key, entries, block.length);
  return entries;
}

export function eavFact(entry: unknown): IndexedFact {
  return fromWire(entry);
}

export function aveEntry(entry: unknown): AveEntry {
  if (!Array.isArray(entry) || entry.length !== 4) throw new Error("segment AVE entry is not a 4-element array");
  const [kind, value, count, wire] = entry;
  if (typeof kind !== "number" || typeof value !== "string" || typeof count !== "number") {
    throw new Error("segment AVE entry has invalid fields");
  }
  const type = DV_KINDS[kind];
  if (type === undefined) throw new Error(`segment AVE entry has an unknown value kind ${kind}`);
  return { dv: { type, value }, count, fact: fromWire(wire) };
}

/** Every fact in a segment, for compaction: its header, then its EAV blocks in one ranged GET, not the AVE half. */
export async function readEavFacts(bucket: R2Bucket, ref: SegmentRef): Promise<IndexedFact[]> {
  const ranged = async (offset: number, length: number): Promise<Uint8Array> => {
    const object = await bucket.get(ref.name, { range: { offset, length } });
    if (object === null) throw new Error(`segment ${ref.name} is missing`);
    return new Uint8Array(await object.arrayBuffer());
  };
  const decoder = new TextDecoder();
  const header = parseHeader(JSON.parse(decoder.decode((await ranged(0, LENGTH_DIGITS + ref.headerBytes)).subarray(LENGTH_DIGITS))));
  const last = header.eav[header.eav.length - 1];
  if (last === undefined) return [];
  // Offsets count bytes, so decode from the bytes; EAV blocks come first, from offset 0.
  const bytes = await ranged(LENGTH_DIGITS + ref.headerBytes, last.offset + last.length);
  const facts: IndexedFact[] = [];
  for (const b of header.eav) {
    const parsed: unknown = JSON.parse(decoder.decode(bytes.subarray(b.offset, b.offset + b.length)));
    if (!Array.isArray(parsed)) throw new Error(`segment ${ref.name} has a damaged EAV block`);
    for (const w of parsed) facts.push(fromWire(w));
  }
  return facts;
}
