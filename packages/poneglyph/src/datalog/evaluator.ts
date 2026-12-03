import type { BuiltinName, DatalogQuery, FactClause, Term } from "./ast.js";
import type { FactSource, FactTuple, FieldIndex } from "./fact-source.js";
import { compareDatalogValues, equalDatalogValues, sameDatalogValue, type BoundValue, type DatalogValue } from "./value.js";

/** A variable's value: the fact value of the first atom that bound it, with what it matches by. */
export type Binding = ReadonlyMap<string, BoundValue>;

export type EvaluationOptions = Readonly<{
  maxResults?: number;
  signal?: AbortSignal;
}>;

const DEFAULT_MAX_RESULTS = 10_000;
const MAX_CONCURRENT_FINAL_SCANS = 4;
const MAX_FINAL_JOIN_BINDINGS = 16;
/**
 * Bindings handed from one atom to the next at a time: a first batch small enough that a caller who
 * wants a few rows waits for few lookups, then batches big enough that a join sees how many lookups
 * it would make.
 */
const FIRST_BATCH_BINDINGS = 256;
const BATCH_BINDINGS = 4_096;

export class QueryResultLimitExceeded extends Error {
  constructor(readonly maxResults: number) {
    super(`query result limit exceeded (${maxResults})`);
    this.name = "QueryResultLimitExceeded";
  }
}

export async function* evaluateDatalog(
  query: DatalogQuery,
  facts: FactSource,
  options: EvaluationOptions = {},
): AsyncGenerator<Binding> {
  const maxResults = options.maxResults ?? DEFAULT_MAX_RESULTS;
  if (!Number.isSafeInteger(maxResults) || maxResults < 1) {
    throw new RangeError("maxResults must be a positive safe integer");
  }

  let emitted = 0;
  for await (const binding of evaluateQueryFacts(query.facts, facts, options.signal)) {
    throwIfAborted(options.signal);
    if (query.constraints.every((constraint) => {
      const left = resolveTerm(constraint.left, binding);
      const right = resolveTerm(constraint.right, binding);
      return left !== undefined && right !== undefined && evaluateBuiltin(constraint.name, left, right);
    })) {
      if (emitted === maxResults) throw new QueryResultLimitExceeded(maxResults);
      emitted += 1;
      yield binding;
    }
  }
}

async function* evaluateQueryFacts(
  clauses: readonly FactClause[], facts: FactSource, signal: AbortSignal | undefined,
): AsyncGenerator<Binding> {
  const [filter, output] = clauses;
  // This physical operator needs no cross-entity exchange. Distinct variables
  // keep repeated-variable unification on the general evaluation path.
  if (facts.scanEntityJoin && clauses.length === 2 && filter && output &&
      filter.entity.kind === "variable" && output.entity.kind === "variable" &&
      filter.entity.name === output.entity.name && filter.value.kind === "constant" &&
      output.value.kind === "variable" && output.value.name !== filter.entity.name) {
    for await (const tuple of facts.scanEntityJoin({field: filter.predicate, value: filter.value.value}, output.predicate, signal)) {
      throwIfAborted(signal);
      yield new Map([[filter.entity.name, tuple.entity], [output.value.name, tuple.value]]);
    }
    return;
  }
  if (canScanFinalJoinConcurrently(clauses)) {
    if (facts.scanValues) yield* evaluateFinalJoinBatched(clauses, facts, signal);
    else yield* evaluateFinalJoinConcurrently(clauses, facts, signal);
    return;
  }
  yield* evaluateClauses(clauses, facts, signal);
}

function canScanFinalJoinConcurrently(clauses: readonly FactClause[]): boolean {
  if (clauses.length !== 3) return false;
  const first = clauses[0];
  const final = clauses[2];
  if (!first || !final || first.entity.kind !== "variable" || first.value.kind !== "constant") return false;
  if (final.entity.kind !== "variable" || final.value.kind !== "variable" || final.entity.name === final.value.name) return false;

  const finalEntityName = final.entity.name;
  const finalValueName = final.value.name;
  const prefix = clauses.slice(0, -1);
  const finalEntityIsAlreadyBound = prefix.some(clause => clauseHasVariable(clause, finalEntityName));
  const finalValueIsBound = prefix.some(clause => clauseHasVariable(clause, finalValueName));
  return !finalEntityIsAlreadyBound && finalValueIsBound;
}

function clauseHasVariable(clause: FactClause, name: string): boolean {
  return (clause.entity.kind === "variable" && clause.entity.name === name)
    || (clause.value.kind === "variable" && clause.value.name === name);
}

async function* evaluateFinalJoinConcurrently(
  clauses: readonly FactClause[], facts: FactSource, signal: AbortSignal | undefined,
): AsyncGenerator<Binding> {
  const final = clauses[2];
  if (!final) return;
  const prefix = evaluateClauses(clauses.slice(0, -1), facts, signal)[Symbol.asyncIterator]();
  let prefixDone = false;

  try {
    while (!prefixDone) {
      const scans: Promise<Binding[]>[] = [];
      let prefixFailure: unknown;
      let prefixFailed = false;

      while (scans.length < MAX_CONCURRENT_FINAL_SCANS) {
        let next: IteratorResult<Binding>;
        try {
          next = await prefix.next();
        } catch (error) {
          prefixFailure = error;
          prefixFailed = true;
          break;
        }
        if (next.done) {
          prefixDone = true;
          break;
        }
        const binding = next.value;
        const lookup = lookupFor(final, binding);
        scans.push(Promise.resolve().then(() => collectFinalMatches(facts.scan(lookup, signal), final, binding, signal)));
      }

      const settled = await Promise.allSettled(scans);
      if (prefixFailed) throw prefixFailure;
      const failedScan = settled.find((result): result is PromiseRejectedResult => result.status === "rejected");
      if (failedScan) throw failedScan.reason;

      for (const result of settled) {
        if (result.status === "fulfilled") {
          for (const binding of result.value) yield binding;
        }
      }
    }
  } finally {
    await prefix.return?.(undefined);
  }
}

async function* evaluateFinalJoinBatched(
  clauses: readonly FactClause[], facts: FactSource, signal: AbortSignal | undefined,
): AsyncGenerator<Binding> {
  const final = clauses[2];
  const scanValues = facts.scanValues;
  if (!final || final.value.kind !== "variable" || !scanValues) return;
  const bindingsByValue = new Map<string, {value: DatalogValue; bindings: Binding[]}>();
  const prefix = evaluateClauses(clauses.slice(0, -1), facts, signal)[Symbol.asyncIterator]();
  let prefixDone = false;
  let bufferedBindings = 0;

  const flush = async function* (): AsyncGenerator<Binding> {
    if (bindingsByValue.size === 0) return;
    const values = [...bindingsByValue.values()].map(group => group.value);
    for await (const tuple of scanValues.call(facts, {field: final.predicate, values}, signal)) {
      throwIfAborted(signal);
      const matches = bindingsByValue.get(valueKey(tuple.value))?.bindings;
      if (!matches) continue;
      for (const binding of matches) {
        const next = new Map(binding);
        if (unify(final.entity, tuple.entity, next) && unify(final.value, tuple.value, next)) yield next;
      }
    }
    bindingsByValue.clear();
    bufferedBindings = 0;
  };

  try {
    while (!prefixDone) {
      const next = await prefix.next();
      if (next.done) {
        prefixDone = true;
        yield* flush();
        continue;
      }
      const binding = next.value;
      const value = binding.get(final.value.name);
      if (value === undefined) throw new Error(`final join value ${final.value.name} is not bound`);
      const key = valueKey(value);
      let group = bindingsByValue.get(key);
      if (group === undefined) {
        if (bindingsByValue.size === MAX_FINAL_JOIN_BINDINGS) yield* flush();
        group = {value, bindings: []};
        bindingsByValue.set(key, group);
      }
      group.bindings.push(binding);
      bufferedBindings += 1;
      if (bufferedBindings >= MAX_FINAL_JOIN_BINDINGS) yield* flush();
    }
  } finally {
    await prefix.return?.(undefined);
  }
}

function valueKey(value: DatalogValue): string {
  return JSON.stringify([value.type, value.value]);
}

async function collectFinalMatches(
  tuples: AsyncIterable<FactTuple>, clause: FactClause, binding: Binding, signal: AbortSignal | undefined,
): Promise<Binding[]> {
  const matches: Binding[] = [];
  for await (const tuple of tuples) {
    throwIfAborted(signal);
    const nextBinding = new Map(binding);
    if (!unify(clause.entity, tuple.entity, nextBinding)) continue;
    if (!unify(clause.value, tuple.value, nextBinding)) continue;
    matches.push(nextBinding);
  }
  return matches;
}

/**
 * The atoms joined left to right, over batches of bindings, in the order a nested loop would give
 * them: each binding's matches in scan order, before the next binding's. An atom whose entity the
 * bindings fix reads its field's index when the source has one worth reading, else scans per binding.
 */
async function* evaluateClauses(
  clauses: readonly FactClause[], facts: FactSource, signal: AbortSignal | undefined,
): AsyncGenerator<Binding> {
  let bindings: AsyncIterable<Binding> = start();
  for (const clause of clauses) bindings = joinClause(clause, batched(bindings), facts, signal);
  yield* bindings;
}

async function* start(): AsyncGenerator<Binding> {
  yield new Map<string, BoundValue>();
}

async function* batched(bindings: AsyncIterable<Binding>): AsyncGenerator<readonly Binding[]> {
  let batch: Binding[] = [];
  let size = FIRST_BATCH_BINDINGS;
  for await (const binding of bindings) {
    batch.push(binding);
    if (batch.length === size) {
      yield batch;
      batch = [];
      size = BATCH_BINDINGS;
    }
  }
  if (batch.length > 0) yield batch;
}

async function* joinClause(
  clause: FactClause, batches: AsyncIterable<readonly Binding[]>, facts: FactSource, signal: AbortSignal | undefined,
): AsyncGenerator<Binding> {
  // The lookups by entity this atom has needed so far, this batch's included: the source reads the
  // field whole once they cost more than that would.
  let lookups = 0;
  for await (const batch of batches) {
    const entities = boundEntities(clause, batch);
    lookups += entities === null ? 0 : new Set(entities).size;
    yield* joinBatch(clause, batch, entities, lookups, facts, signal);
  }
}

async function* joinBatch(
  clause: FactClause, batch: readonly Binding[], entities: readonly (string | null)[] | null, lookups: number,
  facts: FactSource, signal: AbortSignal | undefined,
): AsyncGenerator<Binding> {
  throwIfAborted(signal);
  const index = entities === null || facts.fieldIndex === undefined ? null : await facts.fieldIndex({field: clause.predicate, lookups}, signal);
  if (entities !== null && index !== null) yield* probe(clause, batch, entities, index);
  else yield* scanEach(clause, batch, facts, signal);
}

/** Each binding's entity for this atom, as a lookup would use it (null: not text, so nothing matches); null if the atom's entity is not a variable these bindings fix. */
function boundEntities(clause: FactClause, batch: readonly Binding[]): (string | null)[] | null {
  if (clause.entity.kind !== "variable") return null;
  const name = clause.entity.name;
  const entities: (string | null)[] = [];
  for (const binding of batch) {
    const value = binding.get(name);
    if (value === undefined) return null;
    entities.push(value.type === "string" ? value.value : null);
  }
  return entities;
}

function* probe(clause: FactClause, batch: readonly Binding[], entities: readonly (string | null)[], index: FieldIndex): Generator<Binding> {
  for (const [i, binding] of batch.entries()) {
    const entity = entities[i];
    const tuples = entity === null || entity === undefined ? undefined : index.get(entity);
    if (tuples === undefined) continue;
    for (const tuple of tuples) {
      const next = new Map(binding);
      if (unify(clause.entity, tuple.entity, next) && unify(clause.value, tuple.value, next)) yield next;
    }
  }
}

async function* scanEach(
  clause: FactClause, batch: readonly Binding[], facts: FactSource, signal: AbortSignal | undefined,
): AsyncGenerator<Binding> {
  for (const binding of batch) yield* extendByScan(clause, binding, facts, signal);
}

async function* extendByScan(
  clause: FactClause, binding: Binding, facts: FactSource, signal: AbortSignal | undefined,
): AsyncGenerator<Binding> {
  for await (const tuple of facts.scan(lookupFor(clause, binding), signal)) {
    throwIfAborted(signal);
    const next = new Map(binding);
    if (unify(clause.entity, tuple.entity, next) && unify(clause.value, tuple.value, next)) yield next;
  }
}

function lookupFor(clause: FactClause, binding: Binding) {
  const lookup: { field: FactClause["predicate"]; entity?: DatalogValue; value?: DatalogValue } = {
    field: clause.predicate,
  };
  const entity = resolveTerm(clause.entity, binding);
  if (entity !== undefined) lookup.entity = entity;
  const value = resolveTerm(clause.value, binding);
  if (value !== undefined) lookup.value = value;
  return lookup;
}

function resolveTerm(term: Term, binding: Binding): DatalogValue | undefined {
  switch (term.kind) {
    case "constant":
      return term.value;
    case "variable":
      return binding.get(term.name);
    case "wildcard":
      return undefined;
  }
}

function unify(term: Term, value: BoundValue, binding: Map<string, BoundValue>): boolean {
  switch (term.kind) {
    case "constant":
      return sameDatalogValue(term.value, value);
    case "wildcard":
      return true;
    case "variable": {
      const existing = binding.get(term.name);
      if (existing !== undefined) return sameDatalogValue(existing, value);
      binding.set(term.name, value);
      return true;
    }
  }
}

function evaluateBuiltin(
  name: BuiltinName,
  left: DatalogValue,
  right: DatalogValue,
): boolean {
  const ordering = compareDatalogValues(left, right);
  switch (name) {
    case "=":
    case "eq":
      return equalDatalogValues(left, right);
    case "<":
    case "lt":
    case "before":
      return ordering !== undefined && ordering < 0;
    case "<=":
    case "lte":
      return ordering !== undefined && ordering <= 0;
    case ">":
    case "gt":
    case "after":
      return ordering !== undefined && ordering > 0;
    case ">=":
    case "gte":
      return ordering !== undefined && ordering >= 0;
    case "contains":
      return stringPair(left, right, (value, part) => value.includes(part));
    case "startsWith":
      return stringPair(left, right, (value, prefix) => value.startsWith(prefix));
    case "endsWith":
      return stringPair(left, right, (value, suffix) => value.endsWith(suffix));
  }
}

function stringPair(
  left: DatalogValue,
  right: DatalogValue,
  matches: (value: string, pattern: string) => boolean,
): boolean {
  return left.type === "string" && right.type === "string" && matches(left.value, right.value);
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new DOMException("Query was aborted", "AbortError");
  }
}
