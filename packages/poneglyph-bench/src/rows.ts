// Query answers as canonical bags, and pools of queries with the answers they must get.
//
// The harness computes expected answers on the laptop from an independent evaluation of the corpus;
// drivers check every answer they get under load against them. Both sides use these functions, so
// a digest means the same thing in Bun and in a Worker.

/** A query's row as the API returns it: each variable's fact value, tagged with its type. */
export type Row = Readonly<Record<string, Readonly<{ type: string; value?: unknown }>>>;

/** Each row with its variables sorted, then the rows sorted: equal bags give equal lists, in any order. */
export function canonicalRows(rows: readonly Row[]): string[] {
  return rows.map((row) => JSON.stringify(Object.keys(row).sort().map((k) => [k, row[k]!.type, row[k]!.value]))).sort();
}

/** FNV-1a over the canonical bag: enough to tell answers apart in a load test, not a security hash. */
export function rowsDigest(rows: readonly Row[]): string {
  let h = 0x811c9dc5;
  for (const line of canonicalRows(rows)) {
    for (let i = 0; i < line.length; i++) h = Math.imul(h ^ line.charCodeAt(i), 0x01000193) >>> 0;
    h = Math.imul(h ^ 10, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

export type PoolQuery = Readonly<{ id: string; kind: string; query: string; rows: number; digest: string }>;
export type QueryPool = Readonly<{ name: string; corpus: string; queries: readonly PoolQuery[] }>;

export const POOL_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
const MAX_POOL_QUERIES = 20_000;

export function parseQueryPool(input: unknown): QueryPool {
  const raw = input as Partial<QueryPool> | null;
  if (typeof raw !== "object" || raw === null || typeof raw.name !== "string" || !POOL_NAME.test(raw.name) || typeof raw.corpus !== "string") {
    throw new RangeError("a pool is { name, corpus, queries }");
  }
  if (!Array.isArray(raw.queries) || raw.queries.length === 0 || raw.queries.length > MAX_POOL_QUERIES) {
    throw new RangeError(`a pool holds 1 to ${MAX_POOL_QUERIES} queries`);
  }
  const queries = raw.queries.map((q: Partial<PoolQuery>, i: number) => {
    if (typeof q?.id !== "string" || typeof q.kind !== "string" || !/^[a-z0-9-]{1,40}$/.test(q.kind) || typeof q.query !== "string" || q.query.length > 8_192
      || !Number.isSafeInteger(q.rows) || (q.rows as number) < 0 || typeof q.digest !== "string" || !/^[0-9a-f]{8}$/.test(q.digest)) {
      throw new RangeError(`pool query ${i} is not { id, kind, query, rows, digest }`);
    }
    return { id: q.id, kind: q.kind, query: q.query, rows: q.rows as number, digest: q.digest };
  });
  return { name: raw.name, corpus: raw.corpus, queries };
}
