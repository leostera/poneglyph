// The Datalog engine's view of the graph at a watermark, plus the caller's own newer writes.
//
// Each scan reads the segments of its field's bucket: with an entity, the EAV blocks under
// (field, entity); with only a value, the AVE blocks under (field, value); with neither, every
// EAV block of the field. Blocks and the entries inside them are found by binary search. Every write of a tuple sorts under the same prefix, so a scan sees all
// of them and keeps each tuple whose last write in key order asserts it.

import type { FactLookup, FactSource, FactTuple } from "../datalog/fact-source.js";
import { boundValue, factValueToDatalogValues, matchedItem, referenceValue, sameDatalogValue } from "../datalog/value.js";
import { MAX_QUERY_TUPLES } from "./constants.js";
import { BUCKETS, bucketOf, compareFacts, lastWrites, tupleKey, type IndexedFact } from "./facts.js";
import { epochOf, lastTsOf } from "./keys.js";
import {
  aveEntriesOf, aveEntry, avePrefix, blocksFor, BOUND_CHARS, eavFact, eavPrefix, entriesUnder, readBlock, readHeader, segmentMayHold,
  type AveEntry, type BlockRef, type ReadMetrics, type Section, type SegmentRef, type SegmentStore,
} from "./segment.js";

export class TupleBudgetExceeded extends Error {
  constructor() {
    super(`query reads more than ${MAX_QUERY_TUPLES} fact writes`);
  }
}

/** `segmentsSkipped`: segments a point lookup did not read because their filter ruled its key out. */
export type SourceMetrics = ReadMetrics & { scans: number; tuplesRead: number; segmentsTouched: number; segmentsSkipped?: number };

export class SegmentFactSource implements FactSource {
  private readonly maxTs: number;

  constructor(
    private readonly store: SegmentStore,
    private readonly segments: Readonly<Record<string, readonly SegmentRef[]>>,
    watermark: number,
    /** The caller's writes above the watermark. */
    private readonly tail: readonly IndexedFact[],
    readonly metrics: SourceMetrics,
  ) {
    this.maxTs = lastTsOf(watermark);
  }

  async *scan(lookup: FactLookup, signal?: AbortSignal): AsyncIterable<FactTuple> {
    this.metrics.scans++;
    const field: string = lookup.field;
    if (lookup.entity !== undefined) {
      if (lookup.entity.type !== "string") return;
      const entity = lookup.entity.value;
      yield* this.fromEav(await this.read("eav", field, eavPrefix(field, entity), signal, (f) => f.entity === entity, true), lookup);
    } else if (lookup.value !== undefined) {
      const dv = lookup.value;
      const entries = (await this.read("ave", field, avePrefix(field, dv), signal, undefined, true)).map(aveEntry).filter((e) => e.fact.field === field && sameDatalogValue(e.dv, dv));
      const tail = this.tail.filter((f) => f.field === field).flatMap(aveEntriesOf).filter((e) => sameDatalogValue(e.dv, dv));
      yield* this.fromAve([...entries.filter((e) => e.fact.ts <= this.maxTs), ...tail]);
    } else {
      yield* this.fromEav(await this.read("eav", field, eavPrefix(field), signal, () => true, false), lookup);
    }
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
    const refs = (this.segments[String(bucketOf(field, BUCKETS))] ?? []).filter((r) => r.minEpoch <= epochOf(this.maxTs));
    const plans = await Promise.all(refs.map(async (ref): Promise<Readonly<{ ref: SegmentRef; wanted: readonly BlockRef[] }>> => {
      const header = await readHeader(this.store, ref, this.metrics);
      if (point && !segmentMayHold(header, section, prefix)) {
        this.metrics.segmentsSkipped = (this.metrics.segmentsSkipped ?? 0) + 1;
        return { ref, wanted: [] };
      }
      return { ref, wanted: blocksFor(header[section], prefix) };
    }));
    // Between a segment's first and last wanted block, every block holds only keys under the prefix
    // (when the prefix fits in a block bound). If those alone pass the budget, so would the read: it
    // stops before reading a block, so a scan of a big field never holds more than the budget.
    if (prefix.length <= BOUND_CHARS) {
      const surely = plans.reduce((n, p) => n + p.wanted.slice(1, -1).reduce((m, b) => m + b.entries, 0), 0);
      if (this.metrics.tuplesRead + surely > MAX_QUERY_TUPLES) throw new TupleBudgetExceeded();
    }
    const blocks = await Promise.all(plans.map(async ({ ref, wanted }) => {
      if (wanted.length > 0) this.metrics.segmentsTouched++;
      return Promise.all(wanted.map(async (b) => entriesUnder(section, await readBlock(this.store, ref, section, b, this.metrics), prefix)));
    }));
    signal?.throwIfAborted();
    // Only entries under the prefix count, and only they are decoded: the rest of a block is read, not scanned.
    const entries = blocks.flat(2);
    this.metrics.tuplesRead += entries.length;
    if (this.metrics.tuplesRead > MAX_QUERY_TUPLES) throw new TupleBudgetExceeded();
    if (section === "ave" || keep === undefined) return entries;
    const facts = entries.map(eavFact).filter((f) => f.field === field && f.ts <= this.maxTs && keep(f));
    return [...facts, ...this.tail.filter((f) => f.field === field && keep(f))];
  }

  private *fromEav(writes: readonly IndexedFact[], lookup: FactLookup): Iterable<FactTuple> {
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
