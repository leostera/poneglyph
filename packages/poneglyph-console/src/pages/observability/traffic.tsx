import { Badge, LayerCard, Select, Table, Tabs, cn } from "@cloudflare/kumo";
import { XIcon } from "@phosphor-icons/react";
import { useState } from "react";
import { ApiError, useResource, type Dimension, type Range, type Traffic, type TrafficGroup } from "../../api.ts";
import { compact, latency, percent, perSecond } from "../../format.ts";
import { Page, SectionTitle, Stat, TableCard } from "../../layout.tsx";
import { ATTENTION, ChartCard, ErrorRate, NotRecorded, SampleBanner, ShareBar, change, charted, color, param, rangeOf, rangeWords, series } from "../../observe.tsx";
import { LoadingRows, None, Problem, SortHead, sortBy, type Sort } from "../../ui.tsx";

// The instance's calls over a time range: how many, how fast, how many failed and how many facts
// they wrote, split by one dimension and narrowed by the others. A row of the table under the
// charts narrows to its group and splits it by the next dimension: graph, client, operation, outcome.

const DIMENSIONS: Readonly<Record<Dimension, string>> = { graph: "Graph", client: "Client", operation: "Operation", outcome: "Outcome" };
const NEXT: Readonly<Record<Dimension, Dimension | null>> = { graph: "client", client: "operation", operation: "outcome", outcome: null };
const FILTERS = ["graph", "client", "operation", "outcome"] as const;

function byOf(url: URL): Dimension | null {
  const by = param(url, "by") ?? "graph";
  if (by === "none") return null;
  if (by === "graph" || by === "client" || by === "operation" || by === "outcome") return by;
  return "graph";
}

export function TrafficTab({ url }: { url: URL }) {
  const range = rangeOf(url), by = byOf(url);
  const filters: Partial<Record<Dimension, string>> = {};
  for (const name of FILTERS) {
    const val = param(url, name);
    if (val !== undefined) filters[name] = val;
  }
  const traffic = useResource<Traffic>(`/api/observability/traffic?${new URLSearchParams({ range, by: by ?? "none", ...filters })}`, 15_000);
  if (traffic.error instanceof ApiError && traffic.error.status === 404) return <NotRecorded />;
  const data = traffic.data, loading = data === undefined;
  const seconds = data ? (data.to - data.from) / 1_000 : 1;
  const split = data?.by ?? by;
  const groups = data === undefined ? [] : split === null ? [data.total] : data.groups;
  const { shown, more } = charted(groups);
  const name = (g: TrafficGroup): string => (split === null ? "All calls" : g.key);
  const total = data?.total;
  const writers = shown.filter(({ group }) => group.facts > 0);
  // Split by outcome, every group but "ok" is all errors: show how often each happened instead.
  const failing = split === "outcome" ? shown.filter(({ group }) => group.key !== "ok") : shown;
  const errorValue = (g: TrafficGroup): string => (split === "outcome" ? `${perSecond(g.errors / seconds)}/s` : percent(g.errors, g.requests));

  return (
    <Page>
      {data?.sample && <SampleBanner />}
      {traffic.error && <Problem error={traffic.error} onRetry={traffic.reload} />}
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm text-kumo-subtle">Split by</span>
        <Tabs
          variant="segmented"
          value={by ?? "none"}
          onValueChange={(v) => change(url, { by: String(v) === "graph" ? undefined : String(v) })}
          tabs={[...Object.entries(DIMENSIONS).map(([value, label]) => ({ value, label })), { value: "none", label: "Nothing" }]}
        />
        <span className="ml-3 text-sm text-kumo-subtle">Only</span>
        {(["graph", "client", "operation"] as const).map((dimension) => (
          <Select
            key={dimension}
            aria-label={`Only one ${dimension}`}
            className="min-w-36"
            value={filters[dimension] ?? "*"}
            onValueChange={(v) => change(url, { [dimension]: String(v) === "*" ? undefined : String(v) })}
            items={{ "*": `Every ${dimension}`, ...Object.fromEntries((data?.dimensions[dimension] ?? (filters[dimension] ? [filters[dimension]] : [])).map((v) => [v, v])) }}
          />
        ))}
        {filters.outcome && (
          <Badge variant="outline">
            <span className="flex items-center gap-1">
              Outcome: {filters.outcome}
              <button type="button" aria-label="Every outcome" className="rounded-sm hover:text-kumo-default" onClick={() => change(url, { outcome: undefined })}><XIcon size={12} /></button>
            </span>
          </Badge>
        )}
      </div>

      <LayerCard className="p-0">
        <div className="grid grid-cols-2 divide-kumo-line md:grid-cols-5 md:divide-x">
          <Stat label="Requests" value={total && `${perSecond(total.requests / seconds)}/s`} note={total && `${compact(total.requests)} in ${rangeWords(range)}`} />
          <Stat label="Latency, p50" value={total && latency(total.p50)} note="half the calls answered faster" />
          <Stat label="Latency, p99" value={total && latency(total.p99)} note={total && `p95 ${latency(total.p95)}`} />
          <Stat label="Errors" value={total && percent(total.errors, total.requests)} note={total && `${compact(total.errors)} calls`} />
          <Stat label="Facts written" value={total && `${perSecond(total.facts / seconds)}/s`} note={total && `${compact(total.facts)} facts`} />
        </div>
      </LayerCard>

      <div className="grid gap-4 xl:grid-cols-2">
        <ChartCard
          title="Requests" unit="a second" range={range} loading={loading} format={perSecond} more={more}
          legend={shown.map(({ group, color }) => ({ name: name(group), color, value: `${perSecond(group.requests / seconds)}/s` }))}
          data={shown.map(({ group, color }) => series(name(group), color, group.points, (p) => p.requests))}
        />
        <LatencyCard shown={shown} split={split} range={range} loading={loading} more={more} />
        <ChartCard
          title="Errors" unit="a second" range={range} loading={loading} format={perSecond} more={more}
          hint="Calls that did not answer: refused as invalid or denied, or failed in storage. Split by outcome to tell them apart."
          legend={failing.map(({ group, color }) => ({ name: name(group), color: split === null ? ATTENTION : color, value: errorValue(group) }))}
          data={failing.map(({ group, color }) => series(name(group), split === null ? ATTENTION : color, group.points, (p) => p.errors))}
        />
        <ChartCard
          title="Facts written" unit="a second" range={range} loading={loading} format={perSecond}
          hint="The facts in the transactions the partitions committed. One transaction holds up to 1,000."
          legend={writers.map(({ group, color }) => ({ name: name(group), color, value: `${perSecond(group.facts / seconds)}/s` }))}
          data={writers.map(({ group, color }) => series(name(group), color, group.points, (p) => (group.requests === 0 ? 0 : (p.requests * group.facts) / group.requests)))}
        />
      </div>

      {split !== null && <GroupTable url={url} split={split} traffic={data} seconds={seconds} />}
    </Page>
  );
}

function LatencyCard({ shown, split, range, loading, more }: {
  shown: ReturnType<typeof charted>["shown"]; split: Dimension | null; range: Range; loading: boolean; more: number;
}) {
  const [quantile, setQuantile] = useState<"p50" | "p99">("p99");
  const all = shown[0]?.group;
  // Unsplit, both quantiles of every call; split, the chosen quantile of each group.
  const lines = split === null
    ? all === undefined ? [] : [
      { ...series("p50", color(0), all.points, (p) => p.p50), value: latency(all.p50) },
      { ...series("p99", color(3), all.points, (p) => p.p99), value: latency(all.p99) },
    ]
    : shown.map(({ group, color }) => ({ ...series(group.key, color, group.points, (p) => p[quantile]), value: latency(group[quantile]) }));
  return (
    <ChartCard
      title="Latency" unit={split === null ? undefined : quantile} range={range} loading={loading} format={latency} more={split === null ? 0 : more}
      hint="From a call reaching the instance to its answer. It does not count the network between your app and the instance."
      legend={lines}
      data={lines.map(({ name, color, data }) => ({ name, color, data }))}
      action={split !== null && (
        <Tabs variant="segmented" value={quantile} onValueChange={(v) => setQuantile(v === "p50" ? "p50" : "p99")} tabs={[{ value: "p50", label: "p50" }, { value: "p99", label: "p99" }]} />
      )}
    />
  );
}

type GroupKey = "key" | "requests" | "p50" | "p95" | "p99" | "rate" | "errors" | "facts";

function GroupTable({ url, split, traffic, seconds }: { url: URL; split: Dimension; traffic: Traffic | undefined; seconds: number }) {
  const [sort, setSort] = useState<Sort<GroupKey>>({ key: "requests", dir: -1 });
  const groups = traffic?.groups ?? [];
  const total = traffic?.total.requests ?? 0;
  const next = NEXT[split];
  const href = (g: TrafficGroup): string => {
    const params = new URLSearchParams(url.searchParams);
    params.set(split, g.key);
    if (next === null) params.delete("by");
    else params.set("by", next);
    return `${url.pathname}?${params}`;
  };
  const value = (g: TrafficGroup, k: GroupKey): string | number =>
    k === "key" ? g.key : k === "rate" ? (g.requests === 0 ? 0 : g.errors / g.requests) : (g[k] ?? 0);
  return (
    <section className="flex flex-col gap-3">
      <SectionTitle title={`By ${split}`} note={next === null ? "How the calls ended." : `Pick one to narrow to it and see its calls by ${next}.`} />
      <TableCard>
        <Table className="whitespace-nowrap">
          <Table.Header>
            <Table.Row>
              <SortHead k="key" sort={sort} onSort={setSort}>{DIMENSIONS[split]}</SortHead>
              <SortHead k="requests" sort={sort} onSort={setSort}>Requests</SortHead>
              <Table.Head className="w-56">Share of the requests</Table.Head>
              <SortHead k="p50" sort={sort} onSort={setSort}>p50</SortHead>
              <SortHead k="p95" sort={sort} onSort={setSort}>p95</SortHead>
              <SortHead k="p99" sort={sort} onSort={setSort}>p99</SortHead>
              <SortHead k="rate" sort={sort} onSort={setSort}>Error rate</SortHead>
              <SortHead k="errors" sort={sort} onSort={setSort}>Errors</SortHead>
              <SortHead k="facts" sort={sort} onSort={setSort}>Facts written</SortHead>
            </Table.Row>
          </Table.Header>
          <Table.Body>
            {traffic === undefined && <LoadingRows columns={9} rows={3} />}
            {sortBy(groups, sort, value).map((g) => {
              const index = groups.indexOf(g);
              return (
                <Table.Row key={g.key} className={cn(next !== null && "hover:bg-kumo-tint")}>
                  <Table.Cell>
                    <span className="flex items-center gap-2">
                      <span aria-hidden className={cn("size-2 shrink-0 rounded-full", index >= 6 && "opacity-0")} style={{ background: color(index) }} />
                      {next === null ? <span className="font-mono text-sm">{g.key}</span> : <a href={href(g)} className="font-mono text-sm">{g.key}</a>}
                    </span>
                  </Table.Cell>
                  <Table.Cell className="tabular-nums">{perSecond(g.requests / seconds)}/s</Table.Cell>
                  <Table.Cell><ShareBar part={g.requests} of={total} label={`The share of the requests from ${g.key}`} /></Table.Cell>
                  <Table.Cell className="tabular-nums">{latency(g.p50)}</Table.Cell>
                  <Table.Cell className="tabular-nums">{latency(g.p95)}</Table.Cell>
                  <Table.Cell className="tabular-nums">{latency(g.p99)}</Table.Cell>
                  <Table.Cell>{g.errors === 0 ? <None /> : <ErrorRate errors={g.errors} requests={g.requests} />}</Table.Cell>
                  <Table.Cell className="tabular-nums">{g.errors === 0 ? <None /> : compact(g.errors)}</Table.Cell>
                  <Table.Cell className="tabular-nums">{g.facts === 0 ? <None /> : `${perSecond(g.facts / seconds)}/s`}</Table.Cell>
                </Table.Row>
              );
            })}
            {traffic !== undefined && groups.length === 0 && (
              <Table.Row><Table.Cell colSpan={9} className="py-10 text-center text-kumo-subtle">No calls in the range.</Table.Cell></Table.Row>
            )}
          </Table.Body>
        </Table>
      </TableCard>
    </section>
  );
}
