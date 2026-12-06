// The Datalog engine's view of the graph at a watermark, plus the caller's own newer writes.
//
// Each scan reads the segments of its field's bucket: with an entity, the EAV blocks under
// (field, entity); with only a value, the AVE blocks under (field, value); with neither, every
// EAV block of the field. Blocks and the entries inside them are found by binary search. Every write of a tuple sorts under the same prefix, so a scan sees all
// of them and keeps each tuple whose last write in key order asserts it.

import type { FactLookup, FactSource, FactTuple, FieldIndex } from "../datalog/fact-source.js";
import type { Uri } from "../domain/identifiers.js";
import { boundValue, factValueToDatalogValues, matchedItem, referenceValue, sameDatalogValue } from "../datalog/value.js";
import { MAX_QUERY_TUPLES } from "./constants.js";
import { BUCKETS, bucketOf, compareFacts, lastWrites, tupleKey, type IndexedFact } from "./facts.js";
import { epochOf, lastTsOf } from "./keys.js";
import {
  aveEntriesOf, aveEntry, avePrefix, blocksFor, BOUND_CHARS, eavFact, eavPrefix, entriesUnder, readBlock, readHeader, segmentMayHold,
  type AveEntry, type BlockRef, type ReadMetrics, type Section, type SegmentHeader, type SegmentRef, type SegmentStore,
} from "./segment.js";

/**
 * What a scan by entity costs, in entries of a whole-field scan: a field is read whole for a join
 * when that reads fewer entries than this many per lookup it saves (measured on the onepiece index).
 */
const LOOKUP_ENTRIES = 3;

export class TupleBudgetExceeded extends Error {
  constructor() {
    super(`query reads more than ${MAX_QUERY_TUPLES} fact writes`);
  }
}

/** `segmentsSkipped`: segments a point lookup did not read because their filter ruled its key out. */
export type SourceMetrics = ReadMetrics & { scans: number; tuplesRead: number; segmentsTouched: number; segmentsSkipped?: number };

/** Shared in-flight segment header and block reads, deduplicated across concurrent queries in a batch. */
export type SegmentFlight = Readonly<{
  headers: Map<string, Promise<SegmentHeader>>;
  blocks: Map<string, Promise<readonly unknown[]>>;
}>;

export function createSegmentFlight(): SegmentFlight {
  return { headers: new Map(), blocks: new Map() };
}

export class SegmentFactSource implements FactSource {
  private readonly maxTs: number;
  /** The fields this query has read whole, by entity, for joins. */
  private readonly indexes = new Map<string, Promise<FieldIndex>>();
  /** Writes that scans in flight are sure to read, not counted in `tuplesRead` yet. */
  private reading = 0;
  /** The headers and blocks this query (or batch) has asked for: scans in flight together share each read. */
  private readonly headers: Map<string, Promise<SegmentHeader>>;
  private readonly blocks: Map<string, Promise<readonly unknown[]>>;

  constructor(
    private readonly store: SegmentStore,
    private readonly segments: Readonly<Record<string, readonly SegmentRef[]>>,
    watermark: number,
    /** The caller's writes above the watermark. */
    private readonly tail: readonly IndexedFact[],
    readonly metrics: SourceMetrics,
    flight?: SegmentFlight,
  ) {
    this.maxTs = lastTsOf(watermark);
    this.headers = flight?.headers ?? new Map();
    this.blocks = flight?.blocks ?? new Map();
  }

  async *scan(lookup: FactLookup, signal?: AbortSignal): AsyncIterable<FactTuple> {
    yield* await this.scanAll(lookup, signal);
  }

  async scanAll(lookup: FactLookup, signal?: AbortSignal): Promise<readonly FactTuple[]> {
    this.metrics.scans++;
    const field: string = lookup.field;
    if (lookup.entity !== undefined) {
      if (lookup.entity.type !== "string") return [];
      const entity = lookup.entity.value;
      return [...this.fromEav(await this.read("eav", field, eavPrefix(field, entity), signal, (f) => f.entity === entity, true), lookup)];
    }
    if (lookup.value !== undefined) {
      const dv = lookup.value;
      const entries = (await this.read("ave", field, avePrefix(field, dv), signal, undefined, true)).map(aveEntry).filter((e) => e.fact.field === field && sameDatalogValue(e.dv, dv));
      const tail = this.tail.filter((f) => f.field === field).flatMap(aveEntriesOf).filter((e) => sameDatalogValue(e.dv, dv));
      return [...this.fromAve([...entries.filter((e) => e.fact.ts <= this.maxTs), ...tail])];
    }
    return [...this.fromEav(await this.read("eav", field, eavPrefix(field), signal, () => true, false), lookup)];
  }

  async fieldIndex(lookup: Readonly<{ field: Uri; lookups: number }>, signal?: AbortSignal): Promise<FieldIndex | null> {
    const field: string = lookup.field;
    const held = this.indexes.get(field);
    if (held !== undefined) return held;
    const entries = await this.entriesOf(field);
    if (entries > lookup.lookups * LOOKUP_ENTRIES || this.metrics.tuplesRead + entries > MAX_QUERY_TUPLES) return null;
    const index = this.readIndex(field, signal);
    this.indexes.set(field, index);
    void index.catch(() => {
      if (this.indexes.get(field) === index) this.indexes.delete(field);
    });
    return index;
  }

  /** At most how many writes a whole scan of `field` reads: its blocks' entries, and the caller's writes. */
  private async entriesOf(field: string): Promise<number> {
    const prefix = eavPrefix(field);
    const headers = await Promise.all(this.refsOf(field).map((ref) => this.header(ref)));
    const stored = headers.reduce((n, header) => n + blocksFor(header.eav, prefix).reduce((m, b) => m + b.entries, 0), 0);
    return stored + this.tail.filter((f) => f.field === field).length;
  }

  private async readIndex(field: string, signal: AbortSignal | undefined): Promise<FieldIndex> {
    this.metrics.scans++;
    const writes = await this.read("eav", field, eavPrefix(field), signal, () => true, false);
    const index = new Map<string, FactTuple[]>();
    for (const tuple of this.fromEav(writes, {})) {
      const tuples = index.get(tuple.entity.value);
      if (tuples === undefined) index.set(tuple.entity.value, [tuple]);
      else tuples.push(tuple);
    }
    return index;
  }

  /** A field's active facts at the watermark, with the caller's own writes: what the schema reads when tag counts leave a tag open. */
  async activeFacts(field: string, signal?: AbortSignal): Promise<IndexedFact[]> {
    this.metrics.scans++;
    return lastWrites(await this.read("eav", field, eavPrefix(field), signal, () => true, false)).filter((f) => !f.retraction);
  }

  /** One entity's active facts in `field` at the watermark, using segment Bloom filters. */
  async entityFacts(field: string, entity: string, signal?: AbortSignal): Promise<IndexedFact[]> {
    this.metrics.scans++;
    return lastWrites(await this.read("eav", field, eavPrefix(field, entity), signal, (f) => f.entity === entity, true)).filter((f) => !f.retraction);
  }

  private async read(section: "eav", field: string, prefix: string, signal: AbortSignal | undefined, keep: (f: IndexedFact) => boolean, point: boolean): Promise<IndexedFact[]>;
  private async read(section: "ave", field: string, prefix: string, signal: AbortSignal | undefined, keep: undefined, point: boolean): Promise<unknown[]>;
  private async read(section: Section, field: string, prefix: string, signal: AbortSignal | undefined, keep: ((f: IndexedFact) => boolean) | undefined, point: boolean): Promise<unknown[]> {
    const refs = this.refsOf(field);
    const plans = await Promise.all(refs.map(async (ref): Promise<Readonly<{ ref: SegmentRef; wanted: readonly BlockRef[] }>> => {
      const header = await this.header(ref);
      if (point && !segmentMayHold(header, section, prefix)) {
        this.metrics.segmentsSkipped = (this.metrics.segmentsSkipped ?? 0) + 1;
        return { ref, wanted: [] };
      }
      return { ref, wanted: blocksFor(header[section], prefix) };
    }));
    // Between a segment's first and last wanted block, every block holds only keys under the prefix
    // (when the prefix fits in a block bound). If those alone pass the budget, so would the read: it
    // stops before reading a block, so a scan of a big field never holds more than the budget. Scans
    // in flight together hold their share until they count what they read, so together they stop too.
    const surely = prefix.length > BOUND_CHARS ? 0 : plans.reduce((n, p) => n + p.wanted.slice(1, -1).reduce((m, b) => m + b.entries, 0), 0);
    if (this.metrics.tuplesRead + this.reading + surely > MAX_QUERY_TUPLES) throw new TupleBudgetExceeded();
    this.reading += surely;
    let blocks: (readonly unknown[])[][];
    try {
      blocks = await Promise.all(plans.map(async ({ ref, wanted }) => {
        if (wanted.length > 0) this.metrics.segmentsTouched++;
        return Promise.all(wanted.map(async (b) => entriesUnder(section, await this.block(ref, section, b), prefix)));
      }));
    } finally {
      this.reading -= surely;
    }
    signal?.throwIfAborted();
    // Only entries under the prefix count, and only they are decoded: the rest of a block is read, not scanned.
    const entries = blocks.flat(2);
    this.metrics.tuplesRead += entries.length;
    if (this.metrics.tuplesRead > MAX_QUERY_TUPLES) throw new TupleBudgetExceeded();
    if (section === "ave" || keep === undefined) return entries;
    const facts = entries.map(eavFact).filter((f) => f.field === field && f.ts <= this.maxTs && keep(f));
    return [...facts, ...this.tail.filter((f) => f.field === field && keep(f))];
  }

  private header(ref: SegmentRef): Promise<SegmentHeader> {
    return this.shared(this.headers, ref.name, () => readHeader(this.store, ref, this.metrics));
  }

  private block(ref: SegmentRef, section: Section, b: BlockRef): Promise<readonly unknown[]> {
    return this.shared(this.blocks, `${ref.name}#${section}#${b.offset}`, () => readBlock(this.store, ref, section, b, this.metrics));
  }

  /** One read per key for the whole query; evicts rejected promises so transient errors never poison a shared flight (specs/segment-flight-error-eviction.spock). */
  private shared<V>(reads: Map<string, Promise<V>>, key: string, read: () => Promise<V>): Promise<V> {
    const held = reads.get(key);
    if (held !== undefined) {
      this.metrics.cacheHits++;
      return held;
    }
    const started = read();
    reads.set(key, started);
    void started.catch(() => {
      if (reads.get(key) === started) reads.delete(key);
    });
    return started;
  }

  /** The segments of the field's bucket that hold writes at or below the watermark. */
  private refsOf(field: string): readonly SegmentRef[] {
    return (this.segments[String(bucketOf(field, BUCKETS))] ?? []).filter((r) => r.minEpoch <= epochOf(this.maxTs));
  }

  private *fromEav(writes: readonly IndexedFact[], lookup: Readonly<{ value?: FactLookup["value"] }>): Iterable<FactTuple> {
    for (const f of lastWrites(writes)) {
      if (f.retraction) continue;
      const entity = referenceValue(f.entity);
      for (const value of factValueToDatalogValues(f.value)) {
        if (lookup.value === undefined || sameDatalogValue(value, lookup.value)) yield { entity, value };
      }
    }
  }

  private *fromAve(entries: readonly AveEntry[]): Iterable<FactTuple> {
    const last = new Map<string, AveEntry>();
    for (const e of entries) {
      const k = tupleKey(e.fact), prior = last.get(k);
      if (prior === undefined || compareFacts(prior.fact, e.fact) < 0) last.set(k, e);
    }
    for (const e of last.values()) {
      if (e.fact.retraction) continue;
      const entity = referenceValue(e.fact.entity);
      const value = boundValue(matchedItem(e.fact.value, e.dv));
      for (let i = 0; i < e.count; i++) yield { entity, value };
    }
  }
}
