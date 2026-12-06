// Draws the charts in bench/charts from the records in bench/results, with no dependencies.
//
//   bun bench/plot.ts
//
// Every value on a chart comes from a stored record: change the records or this script and
// redraw, never the SVGs. Axes are linear and start at zero; categories are spaced evenly. A point
// that broke the run's rules is drawn hollow.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const RESULTS = join(import.meta.dir, "results");
const CHARTS = join(import.meta.dir, "charts");
const BUDGET_MS = 100;

type Latency = { p50: number; p95: number; p99: number; max: number };
type Summary = {
  due: number; shed: number; errors: Record<string, number>; writeLatencyMs: Latency;
  queries: number; queryErrors: number; queryShed: number; queryLatencyMs: Latency;
  byKind: Record<string, { latencyMs: Latency }>;
};
type PointResult = { summary: Summary; storage: { serviceMs?: Latency }; indexing?: { shardStalenessMs: { p50: number | null; p99: number | null } } };
type Point = { config: Record<string, unknown>; result: PointResult | null; probe?: { write: { p99: number | null }; query?: { p99: number | null } } | null; verificationAfter?: { serviceMs: Latency } };
type Run = { run: string; commit: string; versions?: { api?: { commit?: string } }; points: Point[] };

/** A run's file: the harness's envelope, or a directory of point records the bench Worker stored. */
function readRun(name: string): Run {
  const path = join(RESULTS, name);
  if (!name.endsWith(".json")) {
    const points = readdirSync(path).sort((a, b) => a.localeCompare(b, "en", { numeric: true })).map((file) => {
      const result = JSON.parse(readFileSync(join(path, file), "utf8")) as PointResult & { config: Record<string, unknown>; bench: { commit: string } };
      return { config: result.config, result };
    });
    return { run: name, commit: String((points[0]?.result as { bench?: { commit?: string } } | undefined)?.bench?.commit ?? "?"), points };
  }
  return JSON.parse(readFileSync(path, "utf8")) as Run;
}

function writeBroke(s: Summary): boolean {
  const failed = Object.values(s.errors).reduce((a, b) => a + b, 0);
  return s.writeLatencyMs.p99 > BUDGET_MS || failed + s.shed > 0.01 * s.due;
}

type Series = { name: string; values: ({ y: number; broke: boolean } | null)[]; dashed?: boolean };

function chart(title: string, subtitle: string, unit: string, xLabel: string, categories: readonly string[], series: readonly Series[], budget: number | null): string {
  const width = 900, height = 440;
  const pad = { left: 70, right: 290, top: 58, bottom: 56 };
  const plotW = width - pad.left - pad.right, plotH = height - pad.top - pad.bottom;
  const all = series.flatMap((s) => s.values.filter((v) => v !== null).map((v) => v!.y));
  const top = Math.max(1, budget ?? 0, ...all);
  const step = niceCeiling(top / 4);
  const ticks = Math.ceil(top / step);
  const yMax = step * ticks;
  const x = (i: number) => pad.left + (categories.length === 1 ? plotW / 2 : (i / (categories.length - 1)) * plotW);
  const y = (v: number) => pad.top + plotH - (v / yMax) * plotH;
  const colors = ["#2563eb", "#f97316", "#16a34a", "#9333ea", "#dc2626", "#0891b2"];
  const n = (v: number) => Math.round(v).toLocaleString("en-US");
  const parts = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" font-family="system-ui, sans-serif" font-size="12">`,
    `<rect width="100%" height="100%" fill="white"/>`,
    `<text x="${pad.left}" y="24" font-size="15" font-weight="600">${esc(title)}</text>`,
    `<text x="${pad.left}" y="42" fill="#4b5563">${esc(subtitle)}</text>`,
  ];
  for (let i = 0; i <= ticks; i++) {
    const v = step * i;
    parts.push(`<line x1="${pad.left}" x2="${pad.left + plotW}" y1="${y(v)}" y2="${y(v)}" stroke="#e5e7eb"/>`);
    parts.push(`<text x="${pad.left - 8}" y="${y(v) + 4}" text-anchor="end" fill="#4b5563">${n(v)}</text>`);
  }
  if (budget !== null) {
    parts.push(`<line x1="${pad.left}" x2="${pad.left + plotW}" y1="${y(budget)}" y2="${y(budget)}" stroke="#dc2626" stroke-dasharray="6 4"/>`);
    parts.push(`<text x="${pad.left + 4}" y="${y(budget) - 6}" fill="#dc2626">budget ${n(budget)} ${esc(unit)}</text>`);
  }
  parts.push(`<text transform="translate(18 ${pad.top + plotH / 2}) rotate(-90)" text-anchor="middle" fill="#4b5563">${esc(unit)}</text>`);
  categories.forEach((c, i) => parts.push(`<text x="${x(i)}" y="${pad.top + plotH + 20}" text-anchor="middle" fill="#4b5563">${esc(c)}</text>`));
  parts.push(`<text x="${pad.left + plotW / 2}" y="${height - 12}" text-anchor="middle" fill="#4b5563">${esc(xLabel)}</text>`);
  series.forEach((s, i) => {
    const color = colors[i % colors.length]!;
    const pts = s.values.map((v, j) => (v === null ? null : { j, ...v })).filter((p) => p !== null);
    // A missing value breaks the line, so no line implies a value that was not measured.
    for (let k = 1; k < pts.length; k++) {
      const [a, b] = [pts[k - 1]!, pts[k]!];
      if (b.j !== a.j + 1) continue;
      parts.push(`<line x1="${x(a.j)}" y1="${y(a.y)}" x2="${x(b.j)}" y2="${y(b.y)}" stroke="${color}" stroke-width="2.5"${s.dashed ? ` stroke-dasharray="4 3"` : ""}/>`);
    }
    for (const p of pts) {
      parts.push(`<circle cx="${x(p!.j)}" cy="${y(p!.y)}" r="4" fill="${p!.broke ? "white" : color}" stroke="${color}" stroke-width="2"><title>${esc(`${s.name}, ${categories[p!.j]}: ${n(p!.y)} ${unit}${p!.broke ? " (broke)" : ""}`)}</title></circle>`);
    }
    parts.push(`<text x="${pad.left + plotW + 14}" y="${pad.top + 14 + i * 18}" fill="${color}" font-weight="600">${esc(s.name)}</text>`);
  });
  parts.push("</svg>");
  return `${parts.join("\n")}\n`;
}

function niceCeiling(v: number): number {
  const magnitude = 10 ** Math.floor(Math.log10(v));
  return [1, 2, 2.5, 5, 10].find((s) => s * magnitude >= v)! * magnitude;
}

function esc(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

mkdirSync(CHARTS, { recursive: true });
const short = (commit: string) => commit.slice(0, 7);

// 1. One partition, ramped: how many calls a second one partition takes inside the write budget.
{
  const rates = [100, 250, 500, 750, 1_000, 1_500, 2_000];
  const runs = ["points-c9f9392", "2026-11-30T043228Z-partition.json", "2026-11-30T043502Z-partition-rep-a.json", "2026-11-30T043552Z-partition-rep-b.json"].map(readRun);
  const series = runs.map((run) => {
    const colo = (p: Point) => (p.result as { partitionColos?: Record<string, number> } | null)?.partitionColos;
    const where = run.points.map(colo).find((c) => c !== undefined);
    const deployed = run.versions?.api?.commit ?? run.commit;
    return {
      name: `${run.run.replace(/^2026-11-30T|\.json$|^points-\w+$/g, "") || "first prototype"} · ${short(deployed)}${where ? ` · in ${Object.keys(where).join("+")}` : ""}`,
      values: rates.map((rate) => {
        const p = run.points.find((q) => q.config.rate === rate && q.result !== null);
        return p ? { y: p.result!.summary.writeLatencyMs.p99, broke: writeBroke(p.result!.summary) } : null;
      }),
    };
  });
  writeFileSync(join(CHARTS, "partition-write-p99.svg"), chart("One partition: write p99 against offered load", "Four runs on fresh partitions, 30 s measured after 10 s warm-up; a run stops at its first broken point", "milliseconds", "calls a second offered to one partition", rates.map((r) => r.toLocaleString("en-US")), series, BUDGET_MS));
}

// 2. A whole graph: the drivers' view, the partitions' own service time, and a probe from a laptop.
{
  const points: { label: string; point: Point }[] = [
    { label: "16 × 500/s", point: readRun("2026-11-30T041418Z-graph.json").points[0]! },
    { label: "64 × 500/s", point: readRun("2026-11-30T041418Z-graph.json").points[1]! },
    { label: "200 × 500/s", point: readRun("2026-11-30T041627Z-graph-p200.json").points[0]! },
    { label: "400 × 250/s", point: readRun("2026-11-30T041859Z-wide.json").points[0]! },
  ];
  const service = (p: Point) => p.result!.storage.serviceMs?.p99 || p.verificationAfter?.serviceMs.p99 || null;
  const series: Series[] = [
    { name: "drivers (client side)", values: points.map(({ point }) => ({ y: point.result!.summary.writeLatencyMs.p99, broke: writeBroke(point.result!.summary) })) },
    { name: "partitions' service time", values: points.map(({ point }) => (service(point) === null ? null : { y: service(point)!, broke: service(point)! > BUDGET_MS })) },
    { name: "probe from a laptop (London)", dashed: true, values: points.map(({ point }) => (point.probe?.write.p99 == null ? null : { y: point.probe.write.p99, broke: false })) },
  ];
  writeFileSync(join(CHARTS, "graph-write-p99.svg"), chart("A graph: write p99 at 8,000 → 100,000 calls a second", "Drivers at 400 calls/s each; the probe runs over HTTPS through Access and WARP, so its floor is about 90 ms", "milliseconds", "partitions × calls a second each", points.map((p) => p.label), series, BUDGET_MS));
  const lag: Series[] = ["p50", "p99"].map((q) => ({
    name: `index lag ${q}`,
    values: points.map(({ point }) => {
      const v = point.result!.indexing?.shardStalenessMs[q as "p50" | "p99"];
      return v == null ? null : { y: v, broke: false };
    }),
  }));
  writeFileSync(join(CHARTS, "graph-index-lag.svg"), chart("A graph: how far the index trails the writes", "Shard watermark staleness sampled every 2 s during the point", "milliseconds", "partitions × calls a second each", points.map((p) => p.label), lag, null));
}

// 3. Queries on a seeded 16-partition graph.
{
  const run = readRun("2026-11-30T042721Z-reads.json");
  const labels = run.points.map((p) => `${Number(p.config.readRate).toLocaleString("en-US")}/s${Number(p.config.rate) > 0 ? ` + ${Number(p.config.rate).toLocaleString("en-US")} writes/s` : ""}`);
  const series: Series[] = [
    ...["entity", "value", "join"].map((kind) => ({
      name: `${kind} p99`,
      values: run.points.map((p) => ({ y: p.result!.summary.byKind[kind]!.latencyMs.p99, broke: false })),
    })),
    { name: "all queries p50", dashed: true, values: run.points.map((p) => ({ y: p.result!.summary.queryLatencyMs.p50, broke: false })) },
  ];
  writeFileSync(join(CHARTS, "query-latency.svg"), chart("Queries: latency by kind", "16 partitions seeded with 4,000 calls/s for 40 s; 30 s measured after 10 s warm-up; 0 errors at every point", "milliseconds", "queries a second (and writes a second alongside)", labels, series, null));
}

// 4. The One Piece corpus (1,566,181 facts, 16 partitions, 16 shards), queried from a pool of 1,612
// queries with known answers.
{
  const rates = [250, 500, 1_000, 2_000, 4_000, 8_000, 16_000, 32_000];
  const readOnly = (run: Run) => run.points.filter((p) => Number(p.config.rate) === 0 && p.result !== null);
  const queryBroke = (s: Summary) => s.queryErrors + s.queryShed > 0.01 * s.queries;
  const at = (points: readonly Point[], pick: (p: Point) => number | null | undefined) => rates.map((rate) => {
    const p = points.find((q) => Number(q.config.readRate) === rate);
    const y = p ? pick(p) : null;
    return y === null || y === undefined || !p?.result ? null : { y, broke: queryBroke(p.result.summary) };
  });
  const recovered = [...readOnly(readRun("2026-11-30T121009Z-onepiece.json")), ...readOnly(readRun("2026-11-30T121750Z-onepiece-max.json"))];
  const first = readOnly(readRun("2026-11-30T110624Z-onepiece.json"));
  const ablation = readOnly(readRun("2026-11-30T121613Z-onepiece-ablation-format1-segments.json"));
  const p99 = (p: Point) => p.result!.summary.queryLatencyMs.p99;
  const series: Series[] = [
    { name: "filters + ratio compaction: p99", values: at(recovered, p99) },
    { name: "filters + ratio compaction: p50", dashed: true, values: at(recovered, (p) => p.result!.summary.queryLatencyMs.p50) },
    { name: "first segments, first code: p99", values: at(first, p99) },
    { name: "first segments, byte caches: p99", values: at(ablation, p99) },
    { name: "laptop over HTTPS (10/s): p99", values: at(recovered, (p) => p.probe?.query?.p99) },
  ];
  writeFileSync(join(CHARTS, "onepiece-query-p99.svg"), chart("One Piece corpus: query latency against offered load",
    "1.57M facts; drivers at 25 queries/s each via a service binding; hollow: > 1% errors or shed; every answer checked, none wrong",
    "milliseconds", "queries a second offered", rates.map((r) => r.toLocaleString("en-US")), series, null));

  const passing = readOnly(readRun("2026-11-30T121009Z-onepiece.json"));
  const kinds = ["entity", "title", "links-resolved", "two-hop", "category-titles", "range"];
  const byKind: Series[] = kinds.map((kind) => ({ name: `${kind}: p99`, values: passing.map((p) => ({ y: p.result!.summary.byKind[kind]!.latencyMs.p99, broke: false })) }));
  writeFileSync(join(CHARTS, "onepiece-query-kinds.svg"), chart("One Piece corpus: query p99 by kind, 250 → 8,000 queries a second",
    "Filters + ratio compaction; 30 s measured after 10 s warm-up; 0 errors, 0 shed, 0 wrong at every point",
    "milliseconds", "queries a second offered", passing.map((p) => Number(p.config.readRate).toLocaleString("en-US")), byKind, null));
}

console.log(`charts in ${CHARTS}`);
