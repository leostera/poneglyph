// What a query cost, as the graph measured it: where its time went, and what it read.

import { isRecord, parsed, rejected, type ParseResult } from "./result.js";

/** What the query read: scans the engine made, fact writes they read, and what reading them took from R2 and caches. */
export type ReadCosts = Readonly<{
  scans: number;
  tuplesRead: number;
  /** Segments a scan read blocks of, and point lookups that skipped a segment by its filter. */
  segmentsTouched: number;
  segmentsSkipped?: number;
  blocksRead: number;
  bytesRead: number;
  /** Ranged R2 reads, reads answered by the colo's cache, and by the isolate's memory. */
  r2Gets: number;
  edgeHits: number;
  cacheHits: number;
}>;

export type QueryMetrics = Readonly<{
  /** From reading the request to the last row. */
  totalMs: number;
  /** Finding the watermark's manifest, reading the caller's writes above it, and evaluating. */
  manifestMs: number;
  tailMs: number;
  evaluationMs: number;
  /** How long a snapshot read waited for the watermark to reach the caller's writes. */
  waitedMs: number;
  /** Reads started again because a partition trimmed rows the read needed. */
  restarts: number;
  /** The caller's transactions above the watermark the answer includes. */
  tailTxs: number;
  source: ReadCosts;
}>;

const TIMINGS = ["totalMs", "manifestMs", "tailMs", "evaluationMs", "waitedMs", "restarts", "tailTxs"] as const;
const COSTS = ["scans", "tuplesRead", "segmentsTouched", "blocksRead", "bytesRead", "r2Gets", "edgeHits", "cacheHits"] as const;

export function parseQueryMetrics(input: unknown, path = "metrics"): ParseResult<QueryMetrics> {
  if (!isRecord(input) || !isRecord(input["source"])) return rejected(path, "expected query metrics with read costs");
  const source = input["source"];
  for (const name of TIMINGS) if (!isCount(input[name])) return rejected(`${path}.${name}`, "expected a non-negative integer");
  for (const name of COSTS) if (!isCount(source[name])) return rejected(`${path}.source.${name}`, "expected a non-negative integer");
  const skipped = source["segmentsSkipped"];
  if (skipped !== undefined && !isCount(skipped)) return rejected(`${path}.source.segmentsSkipped`, "expected a non-negative integer");
  const count = (record: Record<string, unknown>, name: string): number => {
    const value = record[name];
    return isCount(value) ? value : 0;
  };
  return parsed(Object.freeze({
    totalMs: count(input, "totalMs"), manifestMs: count(input, "manifestMs"), tailMs: count(input, "tailMs"),
    evaluationMs: count(input, "evaluationMs"), waitedMs: count(input, "waitedMs"), restarts: count(input, "restarts"), tailTxs: count(input, "tailTxs"),
    source: Object.freeze({
      scans: count(source, "scans"), tuplesRead: count(source, "tuplesRead"), segmentsTouched: count(source, "segmentsTouched"),
      ...(skipped === undefined ? {} : { segmentsSkipped: skipped }),
      blocksRead: count(source, "blocksRead"), bytesRead: count(source, "bytesRead"),
      r2Gets: count(source, "r2Gets"), edgeHits: count(source, "edgeHits"), cacheHits: count(source, "cacheHits"),
    }),
  }));
}

function isCount(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
}
