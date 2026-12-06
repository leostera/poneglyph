import { Badge, Button, LayerCard, Link, Table, Tabs, cn } from "@cloudflare/kumo";
import { ChartPalette } from "@cloudflare/kumo/components/chart";
import { useState } from "react";
import { graphUrl, useGraphs, useResource, type GraphDetail, type PartitionSummary, type ShardSummary } from "../../api.ts";
import { bytes, compact, duration, latency, perSecond, since, whole } from "../../format.ts";
import { Page, SectionTitle, Stat, TableCard } from "../../layout.tsx";
import { ShareBar, change, param } from "../../observe.tsx";
import { graphPath } from "../../router.ts";
import { LoadingRows, None, Problem, SortHead, sortBy, type Sort } from "../../ui.tsx";
import { Lag } from "../graphs.tsx";

// Each graph's storage as it is now: its partitions, which take the writes, and its index shards,
// which read the partitions' logs and keep the graph's fields in R2. Partitions only grow, and a
// shard that falls behind splits in two, so both change shape under load.

/** Field buckets per graph (storage/facts.ts): a shard at depth d holds 64 / 2^d of them. */
const BUCKETS = 64;
/** Partitions listed before "Show all"; the map shows every one. */
const LISTED = 16;
const BLUES = ChartPalette.sequential("blues");

export function TopologyTab({ url }: { url: URL }) {
  const graphs = useGraphs();
  const graphId = param(url, "graph") ?? graphs.data?.[0]?.id;
  const detail = useResource<GraphDetail>(graphId === undefined ? null : graphUrl(graphId), 5_000);
  const graph = detail.data;
  return (
    <Page>
      {graphs.error && <Problem error={graphs.error} onRetry={graphs.reload} />}
      <section className="flex flex-col gap-3">
        <SectionTitle title="Graphs" note="Pick a graph to see its partitions and index shards." />
        <TableCard>
          <Table className="whitespace-nowrap">
            <Table.Header>
              <Table.Row>
                <Table.Head>Graph</Table.Head>
                <Table.Head>Partitions</Table.Head>
                <Table.Head>Index shards</Table.Head>
                <Table.Head>Facts</Table.Head>
                <Table.Head>Segments</Table.Head>
                <Table.Head>Index lag</Table.Head>
              </Table.Row>
            </Table.Header>
            <Table.Body>
              {graphs.data === undefined && <LoadingRows columns={6} rows={2} />}
              {graphs.data?.map((g) => (
                <Table.Row key={g.id} variant={g.id === graphId ? "selected" : "default"} aria-selected={g.id === graphId}>
                  <Table.Cell>
                    <a href={`/observability/topology?graph=${encodeURIComponent(g.id)}`} onClick={(e) => { e.preventDefault(); change(url, { graph: g.id }); }} className="font-mono text-sm">{g.id}</a>
                  </Table.Cell>
                  <Table.Cell className="tabular-nums">{g.partitions}</Table.Cell>
                  <Table.Cell className="tabular-nums">{g.shards}</Table.Cell>
                  <Table.Cell className="tabular-nums" title={whole(g.facts)}>{compact(g.facts)}</Table.Cell>
                  <Table.Cell className="tabular-nums">{whole(g.segments)}</Table.Cell>
                  <Table.Cell>{g.lagMs === null ? <None /> : <Lag ms={g.lagMs} />}</Table.Cell>
                </Table.Row>
              ))}
            </Table.Body>
          </Table>
        </TableCard>
      </section>

      {detail.error && <Problem error={detail.error} onRetry={detail.reload} />}
      {graphId !== undefined && (
        <>
          <div className="flex items-baseline justify-between gap-3 border-t border-kumo-line pt-6">
            <h2 className="font-mono text-lg font-semibold text-kumo-default">{graphId}</h2>
            <Link href={graphPath(graphId)}>Open the graph</Link>
          </div>
          <Summary graph={graph} />
          <Partitions graph={graph} />
          <Shards graph={graph} />
        </>
      )}
    </Page>
  );
}

function Summary({ graph }: { graph: GraphDetail | undefined }) {
  const held = graph?.shardStatus.reduce((n, s) => n + s.bytes, 0);
  const eras = graph?.layout?.eras.length ?? 0;
  return (
    <LayerCard className="p-0">
      <div className="grid grid-cols-2 divide-kumo-line md:grid-cols-6 md:divide-x">
        <Stat label="Partitions" value={graph && whole(graph.partitions)} note={graph?.layout ? `${eras} ${eras === 1 ? "era" : "eras"}, layout version ${graph.layout.version}` : undefined} />
        <Stat label="Writes now" value={graph && (graph.growth.callsPerSecond === null ? "—" : `${perSecond(graph.growth.callsPerSecond)}/s`)} note={graph && (graph.growth.installing ? "adding partitions" : "over the last few seconds")} />
        <Stat label="Index shards" value={graph && whole(graph.shards)} note={graph && `${whole(graph.segments)} segments`} />
        <Stat label="Facts" value={graph && compact(graph.facts)} note="in the index" />
        <Stat label="Data" value={held === undefined ? undefined : bytes(held)} note="in R2" />
        <Stat label="Index lag" value={graph && (graph.lagMs === null ? "—" : <Lag ms={graph.lagMs} />)} note="how far reads trail writes" />
      </div>
    </LayerCard>
  );
}

type PartitionKey = "partition" | "calls" | "log" | "txs" | "append" | "retries" | "last" | "started";
type MapMetric = "log" | "calls" | "append";
const METRICS: Readonly<Record<MapMetric, string>> = { log: "Log rows", calls: "Writes, last 5 s", append: "Append p99" };

const logRows = (p: PartitionSummary): number => p.archived + p.rows;
const metric = (p: PartitionSummary, m: MapMetric): number => (m === "log" ? logRows(p) : m === "calls" ? p.calls : (p.service?.p99 ?? 0));
const shown = (n: number, m: MapMetric): string => (m === "append" ? latency(n) : whole(n));

function Partitions({ graph }: { graph: GraphDetail | undefined }) {
  const [sort, setSort] = useState<Sort<PartitionKey>>({ key: "partition", dir: 1 });
  const [all, setAll] = useState(false);
  const [mapped, setMapped] = useState<MapMetric>("log");
  const [hovered, setHovered] = useState<PartitionSummary | null>(null);
  const partitions = graph?.partitionStatus ?? [];
  const most = Math.max(0, ...partitions.map((p) => metric(p, mapped)));
  const value = (p: PartitionSummary, k: PartitionKey): number => {
    switch (k) {
      case "log": return logRows(p);
      case "append": return p.service?.p99 ?? 0;
      case "retries": return p.replays + p.conflicts;
      case "last": return p.lastWriteAt ?? 0;
      case "started": return p.startedAt;
      default: return p[k];
    }
  };
  const rows = sortBy(partitions, sort, value);
  return (
    <section className="flex flex-col gap-3">
      <SectionTitle
        title="Partitions"
        note="Writes spread across the partitions' logs. A graph adds partitions when its writes need more, and never removes one. A partition counts its transactions and append times from when it last started; it stops after 10 idle minutes."
      />
      <LayerCard className="flex flex-col gap-3 p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <Tabs variant="segmented" value={mapped} onValueChange={(v) => setMapped(v === "calls" || v === "append" ? v : "log")} tabs={Object.entries(METRICS).map(([value, label]) => ({ value, label }))} />
          <div className="flex items-center gap-1.5 text-xs text-kumo-subtle" aria-hidden>
            {most === 0 ? "None yet" : <>
              fewer
              {BLUES.slice(0, 4).map((c) => <span key={c} className="size-3 rounded-sm" style={{ background: c }} />)}
              more, up to {shown(most, mapped)}
            </>}
          </div>
        </div>
        <div className="grid gap-1" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(2rem, 1fr))" }} onPointerLeave={() => setHovered(null)}>
          {graph === undefined && Array.from({ length: 16 }, (_, i) => <span key={i} className="aspect-square animate-pulse rounded-sm bg-kumo-recessed" />)}
          {partitions.map((p) => {
            const share = most === 0 ? 0 : metric(p, mapped) / most;
            return (
              <span
                key={p.partition}
                aria-label={`Partition ${p.partition}: ${shown(metric(p, mapped), mapped)}`}
                onPointerEnter={() => setHovered(p)}
                className={cn(
                  "flex aspect-square items-center justify-center rounded-sm font-mono text-[10px] tabular-nums",
                  share === 0 && "border border-kumo-line bg-kumo-recessed text-kumo-subtle",
                  hovered?.partition === p.partition && "outline-2 outline-offset-1 outline-kumo-line",
                )}
                style={share === 0 ? undefined : { background: shade(share), color: share > 0.5 ? "white" : undefined }}
              >
                {p.partition}
              </span>
            );
          })}
        </div>
        <p className="min-h-5 text-sm text-kumo-subtle">
          {hovered === null ? "Point at a partition to see how it is doing." : <PartitionLine p={hovered} />}
        </p>
      </LayerCard>
      <TableCard footer={rows.length > LISTED && (
        <Button variant="ghost" size="sm" onClick={() => setAll(!all)}>{all ? `Show the first ${LISTED}` : `Show all ${rows.length} partitions`}</Button>
      )}>
        <Table className="whitespace-nowrap">
          <Table.Header>
            <Table.Row>
              <SortHead k="partition" sort={sort} onSort={setSort}>Partition</SortHead>
              <SortHead k="calls" sort={sort} onSort={setSort}>Writes, last 5 s</SortHead>
              <SortHead k="log" sort={sort} onSort={setSort}>Log rows</SortHead>
              <SortHead k="txs" sort={sort} onSort={setSort}>Transactions</SortHead>
              <SortHead k="append" sort={sort} onSort={setSort}>Append time</SortHead>
              <SortHead k="retries" sort={sort} onSort={setSort}>Retries</SortHead>
              <SortHead k="last" sort={sort} onSort={setSort}>Last write</SortHead>
              <SortHead k="started" sort={sort} onSort={setSort}>Started</SortHead>
              <Table.Head>Location</Table.Head>
            </Table.Row>
          </Table.Header>
          <Table.Body>
            {graph === undefined && <LoadingRows columns={9} rows={4} />}
            {(all ? rows : rows.slice(0, LISTED)).map((p) => (
              <Table.Row key={p.partition}>
                <Table.Cell className="font-mono text-sm">{p.partition}</Table.Cell>
                <Table.Cell className="tabular-nums">{p.calls === 0 ? <None /> : whole(p.calls)}</Table.Cell>
                <Table.Cell className="tabular-nums" title={`${whole(p.archived)} in the graph's log in R2, ${whole(p.rows)} held here`}>{compact(logRows(p))}</Table.Cell>
                <Table.Cell className="tabular-nums" title={`${whole(p.txs)} transactions in ${whole(p.commits)} commits`}>{p.txs === 0 ? <None /> : compact(p.txs)}</Table.Cell>
                <Table.Cell className="tabular-nums">{p.service === null ? <None /> : <>{latency(p.service.p50)} <span className="text-kumo-subtle">p50 · {latency(p.service.p99)} p99</span></>}</Table.Cell>
                <Table.Cell>
                  {p.replays + p.conflicts === 0 ? <None /> : (
                    <span className="flex gap-1.5">
                      {p.replays > 0 && <Badge variant="neutral">{compact(p.replays)} replayed</Badge>}
                      {p.conflicts > 0 && <Badge variant="warning">{compact(p.conflicts)} conflicts</Badge>}
                    </span>
                  )}
                </Table.Cell>
                <Table.Cell className="text-kumo-subtle">{p.lastWriteAt === null ? <None /> : since(p.lastWriteAt)}</Table.Cell>
                <Table.Cell className="text-kumo-subtle">{since(p.startedAt)}</Table.Cell>
                <Table.Cell className="font-mono text-sm text-kumo-subtle">{p.colo ?? <None />}</Table.Cell>
              </Table.Row>
            ))}
          </Table.Body>
        </Table>
      </TableCard>
    </section>
  );
}

function PartitionLine({ p }: { p: PartitionSummary }) {
  return (
    <span className="tabular-nums">
      Partition <span className="font-mono text-kumo-default">{p.partition}</span>: {whole(logRows(p))} log rows, {whole(p.calls)} writes in the last 5 s,{" "}
      {p.service === null ? "no appends since it started" : `appends in ${latency(p.service.p50)} (p50) and ${latency(p.service.p99)} (p99)`}, started {since(p.startedAt)}
      {p.colo ? ` in ${p.colo}` : ""}.
    </span>
  );
}

/** A tile's colour for its share of the most any partition has. */
const shade = (share: number): string => BLUES[Math.min(3, Math.max(0, Math.ceil(share * 4) - 1))] ?? "";

type ShardKey = "shard" | "buckets" | "facts" | "bytes" | "segments" | "lag" | "flushes" | "merges" | "errors";

function Shards({ graph }: { graph: GraphDetail | undefined }) {
  const [sort, setSort] = useState<Sort<ShardKey>>({ key: "shard", dir: 1 });
  const shards = graph?.shardStatus ?? [];
  const held = shards.reduce((n, s) => n + s.bytes, 0);
  const value = (s: ShardSummary, k: ShardKey): number => {
    switch (k) {
      case "buckets": return BUCKETS / 2 ** s.depth;
      case "lag": return s.lagMs ?? -1;
      case "flushes": return s.flushes.p50Ms ?? 0;
      case "merges": return s.compactions.runs;
      default: return s[k];
    }
  };
  return (
    <section className="flex flex-col gap-3">
      <SectionTitle title="Index shards" note="Each shard holds the fields whose buckets it owns. Compare its share of the buckets with its share of the data to see a hot shard; a shard that falls behind splits in two." />
      <TableCard>
        <Table className="whitespace-nowrap">
          <Table.Header>
            <Table.Row>
              <SortHead k="shard" sort={sort} onSort={setSort}>Shard</SortHead>
              <SortHead k="buckets" sort={sort} onSort={setSort} className="w-52">Field buckets</SortHead>
              <SortHead k="bytes" sort={sort} onSort={setSort} className="w-52">Data in R2</SortHead>
              <SortHead k="facts" sort={sort} onSort={setSort}>Facts</SortHead>
              <SortHead k="segments" sort={sort} onSort={setSort}>Segments</SortHead>
              <SortHead k="lag" sort={sort} onSort={setSort}>Lag</SortHead>
              <SortHead k="flushes" sort={sort} onSort={setSort}>Flushes</SortHead>
              <SortHead k="merges" sort={sort} onSort={setSort}>Merges</SortHead>
              <SortHead k="errors" sort={sort} onSort={setSort}>Errors</SortHead>
            </Table.Row>
          </Table.Header>
          <Table.Body>
            {graph === undefined && <LoadingRows columns={9} rows={2} />}
            {sortBy(shards, sort, value).map((s) => (
              <Table.Row key={`${s.depth}:${s.shard}`}>
                <Table.Cell className="font-mono text-sm">{s.shard < 0 ? "not started" : s.shard}</Table.Cell>
                <Table.Cell><ShareBar part={1} of={2 ** s.depth} text={`${BUCKETS / 2 ** s.depth} of ${BUCKETS}`} label="Its share of the graph's field buckets" /></Table.Cell>
                <Table.Cell><ShareBar part={s.bytes} of={held} text={bytes(s.bytes)} label="Its share of the index's bytes in R2" /></Table.Cell>
                <Table.Cell className="tabular-nums" title={whole(s.facts)}>{compact(s.facts)}</Table.Cell>
                <Table.Cell className="tabular-nums">{whole(s.segments)}</Table.Cell>
                <Table.Cell>{s.lagMs === null ? <None /> : <Lag ms={s.lagMs} />}</Table.Cell>
                <Table.Cell className="tabular-nums">
                  {s.flushes.count === 0 ? <None /> : (
                    <span title={`${s.flushes.count} recent flushes, the last ${s.flushes.lastAt === null ? "never" : since(s.flushes.lastAt)}`}>
                      {latency(s.flushes.p50Ms)} <span className="text-kumo-subtle">p50 · {latency(s.flushes.maxMs)} max</span>
                      {s.flushes.behind > 0 && <Badge variant="warning" className="ml-2">{s.flushes.behind} behind</Badge>}
                    </span>
                  )}
                </Table.Cell>
                <Table.Cell className="tabular-nums">{s.compactions.runs === 0 ? <None /> : <>{whole(s.compactions.runs)} <span className="text-kumo-subtle">· last {duration(s.compactions.lastMs)}</span></>}</Table.Cell>
                <Table.Cell>{s.errors === 0 ? <None /> : <Badge variant="error">{s.errors}</Badge>}</Table.Cell>
              </Table.Row>
            ))}
          </Table.Body>
        </Table>
      </TableCard>
    </section>
  );
}
