import { Link, Select, Table } from "@cloudflare/kumo";
import { CaretDownIcon, CaretRightIcon } from "@phosphor-icons/react";
import { Fragment, useState } from "react";
import { ApiError, useGraphs, useResource, type QueryStat, type QueryStats } from "../api.ts";
import { compact, duration, latency, perSecond, whole } from "../format.ts";
import { Page, SectionTitle, TableCard } from "../layout.tsx";
import { ErrorRate, NotRecorded, SampleBanner, ShareBar, change, param, rangeOf, rangeWords } from "../observe.tsx";
import { graphPath } from "../router.ts";
import { Datalog, LoadingRows, Problem, SortHead, sortBy, type Sort } from "../ui.tsx";
import { None } from "./graphs.tsx";

// Queries by shape: each with its literals as ?, so one shape counts every call that differs only in
// its constants. The shapes that take the most of the instance's time come first: speeding those
// up helps the most.

type QueryKey = "datalog" | "graph" | "calls" | "meanMs" | "p99" | "totalMs" | "tuples" | "errors";

export function QueriesTab({ url }: { url: URL }) {
  const range = rangeOf(url), graph = param(url, "graph"), client = param(url, "client");
  const stats = useResource<QueryStats>(`/api/observability/queries?${new URLSearchParams({ range, ...(graph ? { graph } : {}), ...(client ? { client } : {}) })}`, 15_000);
  const graphs = useGraphs();
  const [sort, setSort] = useState<Sort<QueryKey>>({ key: "totalMs", dir: -1 });
  const [open, setOpen] = useState<string | null>(null);
  if (stats.error instanceof ApiError && stats.error.status === 404) return <NotRecorded />;
  const queries = stats.data?.queries ?? [];
  const seconds = stats.data ? (stats.data.to - stats.data.from) / 1_000 : 1;
  const time = queries.reduce((n, q) => n + q.totalMs, 0);
  return (
    <Page>
      {stats.data?.sample && <SampleBanner />}
      {stats.error && <Problem error={stats.error} onRetry={stats.reload} />}
      <SectionTitle
        title="Queries by shape"
        note={`Each query with its literals as ?, and its calls in ${rangeWords(range)}. The ones that took the most time come first.`}
        action={
          <Select
            aria-label="Only one graph"
            className="min-w-40"
            value={graph ?? "*"}
            onValueChange={(v) => change(url, { graph: String(v) === "*" ? undefined : String(v) })}
            items={{ "*": "Every graph", ...Object.fromEntries((graphs.data ?? []).map((g) => [g.id, g.id])) }}
          />
        }
      />
      <TableCard>
        <Table className="whitespace-nowrap">
          <Table.Header>
            <Table.Row>
              <SortHead k="datalog" sort={sort} onSort={setSort} className="min-w-[20rem]">Query</SortHead>
              <SortHead k="graph" sort={sort} onSort={setSort}>Graph</SortHead>
              <SortHead k="calls" sort={sort} onSort={setSort}>Calls</SortHead>
              <SortHead k="meanMs" sort={sort} onSort={setSort}>Mean</SortHead>
              <SortHead k="p99" sort={sort} onSort={setSort}>p99</SortHead>
              <SortHead k="totalMs" sort={sort} onSort={setSort} className="w-44">Time taken</SortHead>
              <SortHead k="tuples" sort={sort} onSort={setSort}>Each call</SortHead>
              <SortHead k="errors" sort={sort} onSort={setSort}>Errors</SortHead>
            </Table.Row>
          </Table.Header>
          <Table.Body>
            {stats.data === undefined && <LoadingRows columns={8} rows={5} />}
            {sortBy(queries, sort, (q, k) => (k === "datalog" || k === "graph" ? q[k] : q[k] ?? 0)).map((q) => (
              <QueryRow key={q.id} q={q} seconds={seconds} time={time} open={open === q.id} onToggle={() => setOpen(open === q.id ? null : q.id)} />
            ))}
            {stats.data !== undefined && queries.length === 0 && (
              <Table.Row><Table.Cell colSpan={8} className="py-10 text-center text-kumo-subtle">No queries in {rangeWords(range)}.</Table.Cell></Table.Row>
            )}
          </Table.Body>
        </Table>
      </TableCard>
    </Page>
  );
}

function QueryRow({ q, seconds, time, open, onToggle }: { q: QueryStat; seconds: number; time: number; open: boolean; onToggle: () => void }) {
  const Caret = open ? CaretDownIcon : CaretRightIcon;
  return (
    <Fragment>
      <Table.Row className="hover:bg-kumo-tint">
        <Table.Cell className="max-w-[30rem] whitespace-normal">
          <button type="button" className="flex w-full items-start gap-2 text-left" aria-expanded={open} onClick={onToggle}>
            <Caret size={12} weight="bold" className="mt-1 shrink-0 text-kumo-subtle" />
            <Datalog source={q.datalog} className="line-clamp-2 [overflow-wrap:anywhere]" />
          </button>
        </Table.Cell>
        <Table.Cell><span className="font-mono text-sm">{q.graph}</span></Table.Cell>
        <Table.Cell className="tabular-nums" title={`${whole(q.calls)} calls`}>{perSecond(q.calls / seconds)}/s</Table.Cell>
        <Table.Cell className="tabular-nums">{latency(q.meanMs)}</Table.Cell>
        <Table.Cell className="tabular-nums">{latency(q.p99)}</Table.Cell>
        <Table.Cell><ShareBar part={q.totalMs} of={time} label="Its share of the time queries took" /></Table.Cell>
        <Table.Cell className="tabular-nums" title="Facts it read, and the rows it answered">{compact(q.tuples)} <span className="text-kumo-subtle">{q.tuples === 1 ? "fact" : "facts"} → {compact(q.rows)} {q.rows === 1 ? "row" : "rows"}</span></Table.Cell>
        <Table.Cell>{q.errors === 0 ? <None /> : <ErrorRate errors={q.errors} requests={q.calls} />}</Table.Cell>
      </Table.Row>
      {open && (
        <Table.Row className="bg-kumo-recessed">
          <Table.Cell colSpan={8} className="whitespace-normal">
            <dl className="grid grid-cols-[max-content_1fr] gap-x-6 gap-y-2 py-2 text-sm">
              <dt className="text-kumo-subtle">For example</dt>
              <dd className="flex flex-wrap items-center gap-3">
                <Datalog source={q.example} />
                <Link href={`${graphPath(q.graph, "query")}?q=${encodeURIComponent(q.example)}`}>Run it</Link>
              </dd>
              <dt className="text-kumo-subtle">From</dt>
              <dd className="font-mono">{q.clients.join(", ")}</dd>
              <dt className="text-kumo-subtle">Took</dt>
              <dd className="tabular-nums">{duration(q.totalMs)} in all, over {whole(q.calls)} calls: p50 {latency(q.p50)}, mean {latency(q.meanMs)}, p99 {latency(q.p99)}</dd>
              <dt className="text-kumo-subtle">Each call</dt>
              <dd className="tabular-nums">read {whole(q.tuples)} {q.tuples === 1 ? "fact" : "facts"} to answer {whole(q.rows)} {q.rows === 1 ? "row" : "rows"}</dd>
            </dl>
          </Table.Cell>
        </Table.Row>
      )}
    </Fragment>
  );
}
