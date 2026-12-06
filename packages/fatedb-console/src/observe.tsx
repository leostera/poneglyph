import { Badge, Banner, Empty, LayerCard, Link, Select } from "@cloudflare/kumo";
import { ChartLegend, ChartPalette, TimeseriesChart, type TimeseriesData } from "@cloudflare/kumo/components/chart";
import { ChartLineIcon, FlaskIcon } from "@phosphor-icons/react";
import { LineChart } from "echarts/charts";
import { BrushComponent, GridComponent, ToolboxComponent, TooltipComponent } from "echarts/components";
import * as echarts from "echarts/core";
import { CanvasRenderer } from "echarts/renderers";
import type { ReactNode } from "react";
import type { Range, TrafficGroup, TrafficPoint } from "./api.ts";
import { percent } from "./format.ts";
import { Hint, Page } from "./layout.tsx";
import { navigate } from "./router.ts";

// What the Observability pages share: their time range and filters in the URL, so every view has a
// link, a chart card in the dashboard's style, and the notes for an instance that records no traffic.

echarts.use([LineChart, GridComponent, TooltipComponent, BrushComponent, ToolboxComponent, CanvasRenderer]);

export const RANGES: Readonly<Record<Range, string>> = {
  "15m": "Last 15 minutes", "1h": "Last hour", "6h": "Last 6 hours", "24h": "Last 24 hours", "7d": "Last 7 days",
};

export const param = (url: URL, name: string): string | undefined => url.searchParams.get(name) || undefined;

export function rangeOf(url: URL): Range {
  const range = param(url, "range") ?? "1h";
  if (range === "15m" || range === "1h" || range === "6h" || range === "24h" || range === "7d") return range;
  return "1h";
}

export const rangeWords = (range: Range): string => RANGES[range].replace("Last ", "the last ");

/** Sets or clears search parameters, staying on the page and where it is scrolled to. */
export function change(url: URL, changes: Readonly<Record<string, string | undefined>>): void {
  const next = new URLSearchParams(url.searchParams);
  for (const [name, value] of Object.entries(changes)) {
    if (value === undefined) next.delete(name);
    else next.set(name, value);
  }
  navigate(next.size === 0 ? url.pathname : `${url.pathname}?${next}`, { replace: true, keepScroll: true });
}

export function RangePicker({ url }: { url: URL }) {
  return (
    <Select
      aria-label="Time range"
      className="min-w-44"
      value={rangeOf(url)}
      onValueChange={(v) => change(url, { range: String(v) === "1h" ? undefined : String(v) })}
      items={RANGES}
    />
  );
}

/** The chart colour of the series at `index`; Kumo's categorical palette has six. */
export const color = (index: number): string => ChartPalette.categorical(index);
export const ATTENTION = ChartPalette.semantic("Attention");
/** How many groups a chart draws; the table under it lists them all. */
export const CHARTED = 6;

export function series(name: string, color: string, points: readonly TrafficPoint[], value: (p: TrafficPoint) => number | null): TimeseriesData {
  return {
    name,
    color,
    data: points.flatMap((p): [number, number][] => {
      const v = value(p);
      return v === null ? [] : [[p.at, v]];
    }),
  };
}

const clock = new Intl.DateTimeFormat("en", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const day = new Intl.DateTimeFormat("en", { weekday: "short", day: "numeric" });
const moment = new Intl.DateTimeFormat("en", { weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

export type LegendItem = Readonly<{ name: string; color: string; value: string }>;

/** A chart in a card: a title, a legend of what each line totals, and the lines over the range. */
export function ChartCard({ title, unit, hint, legend, data, format, range, loading, action, more = 0 }: {
  title: string; unit?: string | undefined; hint?: string; legend: readonly LegendItem[]; data: readonly TimeseriesData[];
  format: (n: number) => string; range: Range; loading: boolean; action?: ReactNode; more?: number;
}) {
  const empty = !loading && data.every((s) => s.data.length === 0);
  return (
    <LayerCard className="flex min-w-0 flex-col gap-3 p-4">
      <div className="flex min-h-8 items-center justify-between gap-3">
        <h2 className="flex items-center gap-2 font-semibold text-kumo-default">
          {title}
          {unit && <span className="font-normal text-kumo-subtle">{unit}</span>}
          {hint && <Hint text={hint} />}
        </h2>
        {action}
      </div>
      <div className="flex min-h-5 flex-wrap items-center gap-x-4 gap-y-1">
        {loading ? <ChartLegend.SmallItem loading /> : legend.map((item) => <ChartLegend.SmallItem key={item.name} name={item.name} color={item.color} value={item.value} />)}
        {more > 0 && <span className="text-xs text-kumo-subtle">and {more} more, in the table</span>}
      </div>
      {empty ? (
        <div className="flex h-[220px] items-center justify-center rounded-md bg-kumo-recessed text-sm text-kumo-subtle">Nothing in {rangeWords(range)}.</div>
      ) : (
        <TimeseriesChart
          echarts={echarts}
          data={[...data]}
          height={220}
          loading={loading}
          yAxisTickFormat={format}
          tooltipValueFormat={format}
          xAxisTickFormat={(at) => (range === "7d" ? day : clock).format(at)}
          tooltipTimestampFormat={(at) => moment.format(at)}
          tooltipFollowCursor="x"
          gradient={data.length === 1}
          ariaDescription={`${title} over ${rangeWords(range)}`}
        />
      )}
    </LayerCard>
  );
}

/** Groups to chart: the busiest few, each with its colour, which the table under the chart keeps. */
export function charted(groups: readonly TrafficGroup[]): { shown: readonly { group: TrafficGroup; color: string }[]; more: number } {
  return { shown: groups.slice(0, CHARTED).map((group, i) => ({ group, color: color(i) })), more: Math.max(0, groups.length - CHARTED) };
}

/** A share as a thin bar and its figure, on one line: of the requests, of the time, of the data. */
export function ShareBar({ part, of, text, label }: { part: number; of: number; text?: string; label: string }) {
  const share = of === 0 ? 0 : Math.min(1, part / of);
  return (
    <span className="flex min-w-36 items-center gap-2">
      <span role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(100 * share)} className="relative h-1.5 flex-1 overflow-hidden rounded-full bg-kumo-fill">
        <span className="absolute inset-y-0 left-0 rounded-full bg-kumo-brand" style={{ width: `${100 * share}%` }} />
      </span>
      <span className="min-w-14 text-right text-sm tabular-nums">{text ?? percent(part, of)}</span>
    </span>
  );
}

export function ErrorRate({ errors, requests }: { errors: number; requests: number }) {
  const rate = requests === 0 ? 0 : errors / requests;
  return <Badge variant={rate < 0.001 ? "neutral" : rate < 0.01 ? "warning" : "error"} appearance="dot">{percent(errors, requests)}</Badge>;
}

export function SampleBanner() {
  return (
    <Banner
      icon={<FlaskIcon weight="fill" />}
      title="Sample traffic"
      description="This instance does not record its calls yet. The local console makes these numbers up, to show what this page will show once it does."
    />
  );
}

/** What a page of traffic says on an instance that does not record it. */
export function NotRecorded() {
  return (
    <Page>
      <LayerCard className="p-6">
        <Empty
          icon={<ChartLineIcon size={48} className="text-kumo-subtle" />}
          title="This instance does not record its traffic yet"
          description="Topology shows how each graph's partitions and index shards are doing now."
          contents={<Link href="/observability/topology">See the topology</Link>}
        />
      </LayerCard>
    </Page>
  );
}
