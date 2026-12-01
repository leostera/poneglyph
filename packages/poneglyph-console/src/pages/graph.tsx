import { Badge, Breadcrumbs, Button, Empty, InputArea, LayerCard, Link, LinkButton, Select, SkeletonLine, Table } from "@cloudflare/kumo";
import { GraphIcon, PlayIcon } from "@phosphor-icons/react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { api, graphUrl, usePost, useResource, type GraphDetail, type QueryAnswer, type Schema } from "../api.ts";
import { compact, duration, since, whole } from "../format.ts";
import { AsideSection, CopyButton, Crumbs, Divider, Figure, Figures, Page, PageHeader, SearchRow, TabBar, TableCard, WithAside } from "../layout.tsx";
import { graphPath, navigate } from "../router.ts";
import { Code, Datalog, EntityLink, LoadingRows, NameLink, Problem, RFD, TAG_BADGE, Value, predicate, variablesOf } from "../ui.tsx";
import { ConnectDialog, Lag, None } from "./graphs.tsx";

export type GraphTab = "overview" | "schema" | "entities" | "query" | "settings";

/** Measured in RFD0008: a partition takes about 500 writes a second with p99 under 100 ms. */
const WRITES_PER_PARTITION = 500;

export const useGraph = (graphId: string) => useResource<GraphDetail>(graphUrl(graphId), 5_000);
export const useSchema = (graphId: string) => useResource<Schema>(graphUrl(graphId, "schema"), 30_000);

export function GraphPage({ graphId, tab, url }: { graphId: string; tab: GraphTab; url: URL }) {
  const graph = useGraph(graphId);
  if (graph.error && graph.data === undefined) {
    return (
      <Page>
        <PageHeader title={graphId} subtitle="This graph could not be read." />
        <Problem error={graph.error} onRetry={graph.reload} />
      </Page>
    );
  }
  if (graph.data && graph.data.layout === null && graph.data.watermark === 0) return <NoSuchGraph graphId={graphId} />;
  return (
    <>
      <GraphCrumbs graphId={graphId} />
      <GraphTabs graphId={graphId} tab={tab} />
      {tab === "overview" && <Overview graphId={graphId} graph={graph.data} />}
      {tab === "schema" && <SchemaTab graphId={graphId} />}
      {tab === "entities" && <Entities graphId={graphId} url={url} />}
      {tab === "query" && <Query graphId={graphId} url={url} />}
      {tab === "settings" && <Settings graph={graph.data} graphId={graphId} />}
    </>
  );
}

function NoSuchGraph({ graphId }: { graphId: string }) {
  return (
    <Page>
      <PageHeader
        title={`No graph named ${graphId}`}
        subtitle={<>Nothing has been written to {graphId}, and it was not created. <Link href="/graphs">See the graphs that exist</Link>.</>}
        actions={<LinkButton variant="primary" href={`/graphs/new?name=${encodeURIComponent(graphId)}`}>Create {graphId}</LinkButton>}
      />
      <Divider />
    </Page>
  );
}

function GraphCrumbs({ graphId }: { graphId: string }) {
  return (
    <Crumbs>
      <Breadcrumbs>
        <Breadcrumbs.Link href="/graphs" icon={<GraphIcon size={16} />}>Graphs</Breadcrumbs.Link>
        <Breadcrumbs.Separator />
        <Breadcrumbs.Current>{graphId}</Breadcrumbs.Current>
      </Breadcrumbs>
      <CopyButton text={graphId} label="Copy graph id" />
    </Crumbs>
  );
}

/** A graph's tabs, shared by its pages and its entities' pages. */
export function GraphTabs({ graphId, tab }: { graphId: string; tab: GraphTab }) {
  const [connecting, setConnecting] = useState(false);
  return (
    <>
      <TabBar
        value={tab}
        tabs={[
          { value: "overview", label: "Overview", href: graphPath(graphId) },
          { value: "schema", label: "Schema", href: graphPath(graphId, "schema") },
          { value: "entities", label: "Entities", href: graphPath(graphId, "entities") },
          { value: "query", label: "Query", href: graphPath(graphId, "query") },
          { value: "settings", label: "Settings", href: graphPath(graphId, "settings") },
        ]}
        action={<Button variant="primary" className="h-8" onClick={() => setConnecting(true)}>Connect an app</Button>}
      />
      <ConnectDialog open={connecting} onOpenChange={setConnecting} graph={graphId} />
    </>
  );
}

function Overview({ graphId, graph }: { graphId: string; graph: GraphDetail | undefined }) {
  const schema = useSchema(graphId);
  if (graph && graph.watermark === 0 && graph.facts === 0) return <FirstWrite graph={graph} />;
  return (
    <WithAside aside={<GraphAside graph={graph} />}>
      <Page beside>
        <LayerCard className="p-0">
          <div className="grid grid-cols-2 divide-kumo-line md:grid-cols-4 md:divide-x">
            <Stat label="Indexed facts" value={graph ? whole(graph.facts) : undefined} note="retractions included, until compaction" />
            <Stat label="Fields" value={schema.data ? whole(schema.data.fields.length) : undefined} note="that hold active facts" />
            <Stat label="Partitions" value={graph ? whole(graph.partitions) : undefined} note={graph ? `${graph.shards} index ${graph.shards === 1 ? "shard" : "shards"}` : undefined} />
            <Stat label="Index lag" value={graph ? (graph.lagMs === null ? "—" : graph.lagMs === 0 ? "Caught up" : duration(graph.lagMs)) : undefined} note={graph && graph.updatedAt > 0 ? `index updated ${since(graph.updatedAt)}` : undefined} />
          </div>
        </LayerCard>

        <section className="flex flex-col gap-3">
          <SectionTitle title="Index shards" note="Each shard indexes some of the graph's fields. The graph's watermark is the lowest shard's; a shard that falls behind splits in two." />
          <TableCard>
            <Table className="whitespace-nowrap">
              <Table.Header>
                <Table.Row>
                  <Table.Head>Shard</Table.Head>
                  <Table.Head>Buckets</Table.Head>
                  <Table.Head>Behind</Table.Head>
                  <Table.Head>Facts</Table.Head>
                  <Table.Head>Segments</Table.Head>
                  <Table.Head>Errors</Table.Head>
                </Table.Row>
              </Table.Header>
              <Table.Body>
                {graph === undefined && <LoadingRows columns={6} rows={2} />}
                {graph?.shardStatus.map((s) => (
                  <Table.Row key={`${s.depth}:${s.shard}`}>
                    <Table.Cell className="font-mono text-sm">{s.shard < 0 ? "not started" : s.shard}</Table.Cell>
                    <Table.Cell className="text-kumo-subtle">{64 / 2 ** s.depth} of 64</Table.Cell>
                    <Table.Cell>{s.lagMs === null ? <None /> : <Lag ms={s.lagMs} />}</Table.Cell>
                    <Table.Cell title={whole(s.facts)}>{compact(s.facts)}</Table.Cell>
                    <Table.Cell>{whole(s.segments)}</Table.Cell>
                    <Table.Cell>{s.errors === 0 ? <None /> : <Badge variant="error">{s.errors}</Badge>}</Table.Cell>
                  </Table.Row>
                ))}
              </Table.Body>
            </Table>
          </TableCard>
        </section>

        <section className="flex flex-col gap-3">
          <SectionTitle title="Partitions" note="Writes spread across the partitions' logs; the index shards read them. A graph adds partitions when its writes need more." />
          <TableCard>
            <Table className="whitespace-nowrap">
              <Table.Header>
                <Table.Row>
                  <Table.Head>Partition</Table.Head>
                  <Table.Head>Writes, last 5 s</Table.Head>
                  <Table.Head>Rows in its log</Table.Head>
                  <Table.Head>Layout it knows</Table.Head>
                  <Table.Head>Restarts</Table.Head>
                </Table.Row>
              </Table.Header>
              <Table.Body>
                {graph === undefined && <LoadingRows columns={5} rows={4} />}
                {graph?.partitionStatus.map((p) => (
                  <Table.Row key={p.partition}>
                    <Table.Cell className="font-mono text-sm">{p.partition}</Table.Cell>
                    <Table.Cell>{p.calls === 0 ? <None /> : whole(p.calls)}</Table.Cell>
                    <Table.Cell title={whole(p.rows)}>{compact(p.rows)}</Table.Cell>
                    <Table.Cell className="text-kumo-subtle">version {p.layoutVersion}</Table.Cell>
                    <Table.Cell>{p.restarts === 0 ? <None /> : whole(p.restarts)}</Table.Cell>
                  </Table.Row>
                ))}
              </Table.Body>
            </Table>
          </TableCard>
        </section>
      </Page>
    </WithAside>
  );
}

/** A graph with no facts yet: how to give it its first. */
function FirstWrite({ graph }: { graph: GraphDetail }) {
  return (
    <WithAside aside={<GraphAside graph={graph} />}>
      <Page beside>
        <LayerCard className="p-6">
          <Empty
            icon={<GraphIcon size={48} className="text-kumo-subtle" />}
            title="No writes yet"
            description="Grant an app this graph, then make its first write. Facts show here as soon as the index has them."
            contents={
              <ol className="flex w-full max-w-[640px] flex-col gap-5 text-left">
                <li>
                  <p className="mb-2 font-medium">1. Grant an app the graph, in this instance’s <span className="font-mono text-sm">cloudflare.config.ts</span>, and deploy:</p>
                  <Code lang="typescript" code={`grants: {\n  "my-app": { ${JSON.stringify(graph.id)}: ["read", "write"] },\n}`} />
                </li>
                <li>
                  <p className="mb-2 font-medium">2. State its first facts, from the app:</p>
                  <Code lang="typescript" code={`using graph = await env.PONEGLYPH.getGraph({ graphId: ${JSON.stringify(graph.id)} });\nawait graph.transact([\n  {\n    source: "app:my-app",\n    entity: "tasks:task:1",\n    field: "tasks:title",\n    value: { type: "text", value: "Write the first fact" },\n  },\n]);`} />
                </li>
              </ol>
            }
          />
        </LayerCard>
      </Page>
    </WithAside>
  );
}

function GraphAside({ graph }: { graph: GraphDetail | undefined }) {
  const eras = graph?.layout?.eras ?? [];
  return (
    <>
      <AsideSection>
        <Figures title="Layout" meta={graph?.layout ? `version ${graph.layout.version}` : undefined}>
          <Figure label="Partitions" hint="Writes spread across this many logs. The graph adds more when its writes need them, and never removes any.">{graph?.partitions ?? "…"}</Figure>
          <Figure label="Index shards" hint="A shard that falls behind the writes splits in two.">{graph?.shards ?? "…"}</Figure>
          <Figure label="Segments">{graph ? whole(graph.segments) : "…"}</Figure>
          <Figure label="Writes now" hint="Calls a second over the last few seconds, as the partitions report them.">
            {graph?.growth.callsPerSecond == null ? "—" : `${whole(Math.round(graph.growth.callsPerSecond))}/s`}
          </Figure>
          <Figure label="Capacity now" hint={`About ${WRITES_PER_PARTITION} calls a second per partition with p99 under 100 ms, as measured in RFD0008. It grows with the partitions.`}>
            {graph ? `~${compact(graph.partitions * WRITES_PER_PARTITION)} calls/s` : "…"}
          </Figure>
        </Figures>
        <p className="text-sm text-kumo-subtle">
          Graphs grow on their own: partitions double when writes stay high or partitions report overload, up to 512. <Link href={RFD("RFD0011-growing-graphs")}>How graphs grow</Link>
        </p>
      </AsideSection>
      {eras.length > 0 && (
        <AsideSection>
          <h2 className="text-lg font-medium text-kumo-default">Growth</h2>
          <ul className="relative ml-2 flex flex-col border-l border-dashed border-kumo-line">
            {[...eras].reverse().map((era) => (
              <li key={era.version} className="relative flex flex-col gap-0.5 pb-3 pl-5 last:pb-0">
                <span aria-hidden className="absolute top-1.5 -left-1 size-2 rounded-full bg-kumo-interact" />
                <span className="text-kumo-default">{era.from === 0 ? `Started with ${era.count} ${era.count === 1 ? "partition" : "partitions"}` : `Added partitions ${era.from}–${era.from + era.count - 1}`}</span>
                <span className="text-kumo-placeholder">{era.at > 0 ? since(era.at) : "with 0.1"} · layout version {era.version}</span>
              </li>
            ))}
          </ul>
        </AsideSection>
      )}
    </>
  );
}

function SchemaTab({ graphId }: { graphId: string }) {
  const schema = useSchema(graphId);
  const [search, setSearch] = useState("");
  const rows = (schema.data?.fields ?? []).filter((f) => f.field.includes(search.trim()));
  return (
    <Page>
      <p className="-mb-2 max-w-[80ch] text-kumo-subtle">
        The fields the graph's active facts use, and the types of their values. Poneglyph has no schema to declare: this is what your apps have written.
      </p>
      <SearchRow value={search} onChange={setSearch} placeholder="Search fields" onRefresh={schema.reload} />
      {schema.error && <Problem error={schema.error} onRetry={schema.reload} />}
      <TableCard footer={schema.data && <div className="border-t border-kumo-line px-4 py-2.5 text-sm text-kumo-subtle">{whole(rows.length)} of {whole(schema.data.fields.length)} fields</div>}>
        <Table className="whitespace-nowrap">
          <Table.Header>
            <Table.Row>
              <Table.Head>Field</Table.Head>
              <Table.Head>Values</Table.Head>
              <Table.Head className="w-40"><span className="sr-only">Actions</span></Table.Head>
            </Table.Row>
          </Table.Header>
          <Table.Body>
            {schema.data === undefined && !schema.error && <LoadingRows columns={3} rows={6} />}
            {rows.map((f) => (
              <Table.Row key={f.field}>
                <Table.Cell><NameLink href={graphPath(graphId, "entities") + `?field=${encodeURIComponent(f.field)}`}><span className="font-mono text-sm">{f.field}</span></NameLink></Table.Cell>
                <Table.Cell>
                  <span className="inline-flex gap-1">
                    {f.valueTags.map((t) => <Badge key={t} variant={TAG_BADGE[t as keyof typeof TAG_BADGE] ?? "neutral"}>{t}</Badge>)}
                  </span>
                </Table.Cell>
                <Table.Cell className="text-right">
                  {predicate(f.field) && <Link href={graphPath(graphId, "query") + `?q=${encodeURIComponent(`${predicate(f.field)}(Entity, Value)`)}`}>Query</Link>}
                </Table.Cell>
              </Table.Row>
            ))}
          </Table.Body>
        </Table>
      </TableCard>
    </Page>
  );
}

const PAGE = 500;

/** The field an entity is best known by: its name or title, if it has one. */
export function nameField(fields: readonly string[]): string | undefined {
  return fields.find((f) => /(^|[:/._-])name$/i.test(f)) ?? fields.find((f) => /(^|[:/._-])title$/i.test(f));
}

function Entities({ graphId, url }: { graphId: string; url: URL }) {
  const schema = useSchema(graphId);
  const fields = (schema.data?.fields ?? []).map((f) => f.field).filter((f) => predicate(f) !== null);
  const field = url.searchParams.get("field") ?? nameField(fields) ?? fields[0];
  const contains = url.searchParams.get("contains") ?? "";
  const [search, setSearch] = useState(contains);
  useEffect(() => setSearch(contains), [contains]);
  // The search runs in the query, so it finds entities beyond the first page.
  useEffect(() => {
    if (search === contains) return;
    const timer = setTimeout(() => {
      const params = new URLSearchParams(url.search);
      if (search.trim()) params.set("contains", search.trim());
      else params.delete("contains");
      navigate(graphPath(graphId, "entities") + (params.size ? `?${params}` : ""), { replace: true });
    }, 350);
    return () => clearTimeout(timer);
  }, [search, contains, graphId, url.search]);
  const query = field === undefined ? null : `${predicate(field)}(Entity, Value)${contains ? `, contains(Value, ${JSON.stringify(contains)})` : ""}`;
  const answer = usePost<QueryAnswer>(graphUrl(graphId, "query"), query === null ? null : { query, limit: PAGE });
  const choose = (value: string): void => navigate(graphPath(graphId, "entities") + `?field=${encodeURIComponent(value)}`);
  return (
    <Page>
      <div className="-mb-2 flex flex-wrap items-center justify-between gap-3">
        <p className="max-w-[70ch] text-kumo-subtle">Entities that hold a field, with its value. Search looks for the text in the value, across the whole graph.</p>
        {fields.length > 0 && field !== undefined && (
          <Select aria-label="Field" className="min-w-72 font-mono text-sm" value={field} onValueChange={(v) => choose(String(v))} items={Object.fromEntries(fields.map((f) => [f, f]))} />
        )}
      </div>
      <SearchRow value={search} onChange={setSearch} placeholder={field ? `Search ${field} values` : "Search values"} onRefresh={answer.reload} />
      {(schema.error ?? answer.error) && <Problem error={(schema.error ?? answer.error)!} onRetry={schema.error ? schema.reload : answer.reload} />}
      {schema.data && fields.length === 0 ? (
        <LayerCard className="px-4 py-8 text-center text-kumo-subtle">This graph has no active facts yet.</LayerCard>
      ) : (
        <TableCard
          footer={answer.data && (
            <div className="border-t border-kumo-line px-4 py-2.5 text-sm text-kumo-subtle">
              {answer.data.truncated ? `The first ${whole(PAGE)} rows. Search to narrow them.` : `${whole(answer.data.rows.length)} ${answer.data.rows.length === 1 ? "row" : "rows"}`} · {answer.data.metrics.totalMs} ms
            </div>
          )}
        >
          <Table className="whitespace-nowrap">
            <Table.Header>
              <Table.Row>
                <Table.Head className="w-[45%]">Entity</Table.Head>
                <Table.Head><span className="font-mono">{field}</span></Table.Head>
              </Table.Row>
            </Table.Header>
            <Table.Body>
              {(answer.data === undefined || answer.loading) && !answer.error && answer.data === undefined && <LoadingRows columns={2} rows={8} />}
              {answer.data?.rows.map((row, i) => (
                <Table.Row key={i}>
                  <Table.Cell className="max-w-[420px] truncate"><EntityLink graph={graphId} id={row["Entity"]!.value} /></Table.Cell>
                  <Table.Cell className="max-w-[520px] truncate"><Value graph={graphId} value={row["Value"]!} /></Table.Cell>
                </Table.Row>
              ))}
              {answer.data?.rows.length === 0 && (
                <Table.Row>
                  <Table.Cell colSpan={2} className="py-10 text-center text-kumo-subtle">{contains ? `No ${field} value contains “${contains}”.` : `No entity holds ${field}.`}</Table.Cell>
                </Table.Row>
              )}
            </Table.Body>
          </Table>
        </TableCard>
      )}
    </Page>
  );
}

type Run = Readonly<{ query: string; answer?: QueryAnswer; error?: Error; running: boolean; startedAt: number }>;

function Query({ graphId, url }: { graphId: string; url: URL }) {
  const schema = useSchema(graphId);
  const initial = url.searchParams.get("q");
  const [text, setText] = useState(initial ?? "");
  const [consistency, setConsistency] = useState<"own-writes" | "snapshot">("own-writes");
  const [run, setRun] = useState<Run | null>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  useEffect(() => editor.current?.focus(), []);
  // Without a query in the URL, start from the graph's name field.
  useEffect(() => {
    if (initial !== null || text !== "" || !schema.data) return;
    const field = nameField(schema.data.fields.map((f) => f.field)) ?? schema.data.fields[0]?.field;
    const p = field === undefined ? null : predicate(field);
    if (p) setText(`${p}(Entity, Value)`);
  }, [schema.data, initial, text]);
  const execute = (): void => {
    const query = text.trim();
    if (!query) return;
    history.replaceState(null, "", graphPath(graphId, "query") + `?q=${encodeURIComponent(query)}`);
    const startedAt = Date.now();
    setRun({ query, running: true, startedAt });
    api<QueryAnswer>(graphUrl(graphId, "query"), { method: "POST", body: JSON.stringify({ query, consistency, limit: 1_000 }) }).then(
      (answer) => setRun({ query, answer, running: false, startedAt }),
      (error: Error) => setRun({ query, error, running: false, startedAt }),
    );
  };
  // Run a query that arrives in the URL, once.
  const ranInitial = useRef(false);
  useEffect(() => {
    if (initial !== null && !ranInitial.current) {
      ranInitial.current = true;
      execute();
    }
  });
  const columns = run?.answer ? variablesOf(run.query).filter((v) => run.answer!.rows.some((r) => v in r)) : [];
  return (
    <Page>
      <LayerCard className="p-0">
        <div className="grid">
          {/* The coloured layer under a transparent textarea: typing stays native. */}
          <pre aria-hidden className="pointer-events-none col-start-1 row-start-1 m-0 px-4 py-3"><Datalog source={text + "\n"} /></pre>
          <InputArea
            ref={editor}
            aria-label="Datalog query"
            value={text}
            spellCheck={false}
            placeholder="'app:title'(Task, Title)"
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => { if ((e.metaKey || e.ctrlKey) && e.key === "Enter") { e.preventDefault(); execute(); } }}
            className="col-start-1 row-start-1 min-h-[120px] resize-y border-0 bg-transparent px-4 py-3 font-mono text-sm text-transparent caret-kumo-default shadow-none ring-0 focus:ring-0"
          />
        </div>
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-kumo-line px-3 py-2">
          <span className="text-sm text-kumo-subtle">Fields are predicates, in single quotes; capitalised words are variables; strings are in double quotes.</span>
          <div className="flex items-center gap-2">
            <Select aria-label="Consistency" value={consistency} onValueChange={(v) => setConsistency(v as "own-writes" | "snapshot")} items={{ "own-writes": "Own writes", snapshot: "Snapshot" }} />
            <Button variant="primary" icon={PlayIcon} onClick={execute} loading={run?.running ?? false} title="Run (⌘↵)">Run <span className="text-xs opacity-75">⌘↵</span></Button>
          </div>
        </div>
      </LayerCard>

      {run?.error && <Problem title="The query failed" error={run.error} />}
      {run?.answer && (
        <LayerCard className="overflow-clip p-0">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-kumo-line px-4 py-2.5 text-sm">
            <span className="font-medium">{run.answer.truncated ? `The first ${whole(run.answer.rows.length)} rows` : `${whole(run.answer.rows.length)} ${run.answer.rows.length === 1 ? "row" : "rows"}`}</span>
            <span className="text-kumo-subtle">
              {run.answer.metrics.totalMs} ms · manifest {run.answer.metrics.manifestMs} ms · tail {run.answer.metrics.tailMs} ms · evaluation {run.answer.metrics.evaluationMs} ms · {run.answer.metrics.segmentsTouched} segments
            </span>
            <span className="ml-auto font-mono text-xs text-kumo-subtle" title="Every write in an epoch at or below this one is in the answer.">watermark {run.answer.watermark}</span>
          </div>
          {run.answer.rows.length === 0 ? (
            <div className="px-4 py-8 text-center text-kumo-subtle">No facts match.</div>
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <Table.Header>
                  <Table.Row>{columns.map((c) => <Table.Head key={c}><span className="dl-variable font-mono">{c}</span></Table.Head>)}</Table.Row>
                </Table.Header>
                <Table.Body>
                  {run.answer.rows.map((row, i) => (
                    <Table.Row key={i}>
                      {columns.map((c) => <Table.Cell key={c} className="max-w-[480px] truncate">{row[c] ? <Value graph={graphId} value={row[c]} /> : <None />}</Table.Cell>)}
                    </Table.Row>
                  ))}
                </Table.Body>
              </Table>
            </div>
          )}
        </LayerCard>
      )}
    </Page>
  );
}

function Settings({ graph, graphId }: { graph: GraphDetail | undefined; graphId: string }) {
  const first = graph?.layout?.eras[0];
  return (
    <Page>
      <LayerCard className="max-w-[760px] px-5 py-3">
        <Figures title="Layout" meta="grows by itself">
          <Figure label="Graph id"><span className="font-mono text-sm font-normal">{graphId}</span></Figure>
          <Figure label="Partitions">{graph?.partitions ?? "…"}</Figure>
          <Figure label="Index shards">{graph?.shards ?? "…"}</Figure>
          <Figure label="Layout version">{graph?.layout?.version ?? "…"}</Figure>
          <Figure label="Made">{first === undefined ? "…" : first.at > 0 ? since(first.at) : "by Poneglyph 0.1"}</Figure>
        </Figures>
      </LayerCard>
      <p className="max-w-[760px] text-kumo-subtle">
        There is nothing to size. A graph adds partitions when its writes stay high or its partitions report overload, and an index shard splits when it falls behind. Partitions are never removed. <Link href={RFD("RFD0011-growing-graphs")}>RFD0011</Link> has the details.
      </p>
    </Page>
  );
}

function Stat({ label, value, note }: { label: string; value: ReactNode | undefined; note?: string | undefined }) {
  return (
    <div className="flex flex-col gap-1 px-5 py-4">
      <span className="text-sm text-kumo-subtle">{label}</span>
      <span className="text-xl font-semibold tabular-nums text-kumo-default">{value ?? <SkeletonLine minWidth={40} maxWidth={60} />}</span>
      {note && <span className="text-xs text-kumo-subtle">{note}</span>}
    </div>
  );
}

function SectionTitle({ title, note, action }: { title: string; note?: string; action?: ReactNode }) {
  return (
    <div className="flex items-end justify-between gap-4">
      <div>
        <h2 className="text-base font-semibold text-kumo-default">{title}</h2>
        {note && <p className="mt-0.5 text-sm text-kumo-subtle">{note}</p>}
      </div>
      {action && <span className="text-sm">{action}</span>}
    </div>
  );
}
