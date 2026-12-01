import { Badge, Breadcrumbs, Button, CodeBlock, Empty, InputArea, LayerCard, Link, Meter, Select, Table, Tabs } from "@cloudflare/kumo";
import { GraphIcon, PlayIcon } from "@phosphor-icons/react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { entities, fields, graph as findGraph, hasEntities, kinds, sampleAnswer, sampleQuery, shardsOf, type GraphRow } from "../data.ts";
import { ago, compact, duration, whole } from "../format.ts";
import { AsideSection, CopyButton, Crumbs, Divider, Figure, Figures, Page, PageHeader, SearchRow, TabBar, TableCard, WithAside } from "../layout.tsx";
import { graphPath, navigate } from "../router.ts";
import { Datalog, EntityLink, NameLink, SortHead, TAG_BADGE, sortBy, type Sort } from "../ui.tsx";
import { ConnectDialog, Lag } from "./graphs.tsx";

export type GraphTab = "overview" | "schema" | "entities" | "query" | "settings";

export function GraphPage({ graphId, tab, url }: { graphId: string; tab: GraphTab; url: URL }) {
  const g = findGraph(graphId);
  if (!g) {
    return (
      <Page>
        <PageHeader
          title={`No graph named ${graphId}`}
          subtitle={<>A graph starts with its first write, and none has gone to {graphId} yet. <Link href="/graphs">See the graphs that exist</Link>.</>}
        />
        <Divider />
      </Page>
    );
  }
  return (
    <>
      <GraphCrumbs g={g} />
      <GraphTabs g={g} tab={tab} />
      {tab === "overview" && <Overview g={g} />}
      {tab === "schema" && <Schema g={g} />}
      {tab === "entities" && <Entities g={g} url={url} />}
      {tab === "query" && <Query g={g} url={url} />}
      {tab === "settings" && <Settings g={g} />}
    </>
  );
}

function GraphCrumbs({ g }: { g: GraphRow }) {
  return (
    <Crumbs>
      <Breadcrumbs>
        <Breadcrumbs.Link href="/graphs" icon={<GraphIcon size={16} />}>Graphs</Breadcrumbs.Link>
        <Breadcrumbs.Separator />
        <Breadcrumbs.Current>{g.id}</Breadcrumbs.Current>
      </Breadcrumbs>
      <CopyButton text={g.id} label="Copy graph id" />
    </Crumbs>
  );
}

/** A graph's tabs, shared by its pages and its entities' pages. */
export function GraphTabs({ g, tab }: { g: GraphRow; tab: GraphTab }) {
  const [connecting, setConnecting] = useState(false);
  return (
    <>
      <TabBar
        value={tab}
        tabs={[
          { value: "overview", label: "Overview", href: graphPath(g.id) },
          { value: "schema", label: "Schema", href: graphPath(g.id, "schema") },
          { value: "entities", label: "Entities", href: graphPath(g.id, "entities") },
          { value: "query", label: "Query", href: graphPath(g.id, "query") },
          { value: "settings", label: "Settings", href: graphPath(g.id, "settings") },
        ]}
        action={<Button variant="primary" className="h-8" onClick={() => setConnecting(true)}>Connect an app</Button>}
      />
      <ConnectDialog open={connecting} onOpenChange={setConnecting} graph={g.id} />
    </>
  );
}

function Overview({ g }: { g: GraphRow }) {
  if (g.facts === 0) return <FirstWrite g={g} />;
  const shards = shardsOf(g);
  const top = [...fields].sort((a, b) => b.facts - a.facts).slice(0, 6);
  return (
    <WithAside aside={<GraphAside g={g} />}>
      <Page beside>
        <LayerCard className="p-0">
          <div className="grid grid-cols-2 divide-kumo-line md:grid-cols-4 md:divide-x">
            <Stat label="Facts" value={whole(g.facts)} />
            <Stat label="Entities" value={whole(g.entities)} />
            <Stat label="Fields" value={whole(g.fields)} />
            <Stat label="Index lag" value={duration(g.lagMs)} note={`last write ${ago(g.lastWriteMs)}`} />
          </div>
        </LayerCard>

        {hasEntities(g.id) && (
          <section className="flex flex-col gap-3">
            <SectionTitle title="Largest fields" action={<Link href={graphPath(g.id, "schema")}>All {fields.length} fields</Link>} />
            <TableCard>
              <Table className="whitespace-nowrap">
                <Table.Body>
                  {top.map((f) => (
                    <Table.Row key={f.field}>
                      <Table.Cell className="w-[45%]"><NameLink href={graphPath(g.id, "entities") + `?field=${encodeURIComponent(f.field)}`}><span className="font-mono text-sm">{f.field}</span></NameLink></Table.Cell>
                      <Table.Cell className="w-[35%]"><Meter label="" value={(f.facts / g.facts) * 100} showValue={false} /></Table.Cell>
                      <Table.Cell className="text-right">{compact(f.facts)}</Table.Cell>
                    </Table.Row>
                  ))}
                </Table.Body>
              </Table>
            </TableCard>
          </section>
        )}

        <section className="flex flex-col gap-3">
          <SectionTitle title="Index shards" note="Each shard indexes some of the graph's entities; the graph's watermark is the lowest shard's." />
          <TableCard>
            <Table className="whitespace-nowrap">
              <Table.Header>
                <Table.Row>
                  <Table.Head>Shard</Table.Head>
                  <Table.Head>Behind</Table.Head>
                  <Table.Head>Facts</Table.Head>
                  <Table.Head>Segments</Table.Head>
                  <Table.Head>Last flush</Table.Head>
                </Table.Row>
              </Table.Header>
              <Table.Body>
                {shards.map((s) => (
                  <Table.Row key={s.shard}>
                    <Table.Cell className="font-mono text-sm">{s.shard}</Table.Cell>
                    <Table.Cell>{duration(s.behindMs)}</Table.Cell>
                    <Table.Cell>{compact(s.facts)}</Table.Cell>
                    <Table.Cell>{s.segments}</Table.Cell>
                    <Table.Cell className="text-kumo-subtle">{ago(s.lastFlushMs)}</Table.Cell>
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
function FirstWrite({ g }: { g: GraphRow }) {
  return (
    <WithAside aside={<GraphAside g={g} />}>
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
                  <CodeBlock lang="ts" code={`grants: {\n  "my-app": { ${JSON.stringify(g.id)}: ["read", "write"] },\n}`} />
                </li>
                <li>
                  <p className="mb-2 font-medium">2. State its first facts, from the app:</p>
                  <CodeBlock lang="ts" code={`using graph = await env.PONEGLYPH.getGraph({ graphId: ${JSON.stringify(g.id)} });\nawait graph.transact([\n  {\n    source: "app:my-app",\n    entity: "tasks:task:1",\n    field: "tasks:title",\n    value: { type: "text", value: "Write the first fact" },\n  },\n]);`} />
                </li>
              </ol>
            }
          />
        </LayerCard>
      </Page>
    </WithAside>
  );
}

function GraphAside({ g }: { g: GraphRow }) {
  return (
    <>
      <AsideSection>
        <Figures title="Layout" meta="fixed at the first write">
          <Figure label="Partitions" hint="Writes spread across this many logs.">{g.partitions}</Figure>
          <Figure label="Index shards">{g.shards}</Figure>
          <Figure label="Segments">{g.segments}</Figure>
          <Figure label="Write capacity" hint="About 500 calls a second per partition at p99 under 100 ms, measured in RFD0008.">~{compact(g.partitions * 500)} calls/s</Figure>
        </Figures>
      </AsideSection>
      {hasEntities(g.id) && (
        <AsideSection>
          <Figures title="Kinds" meta={<span className="font-mono text-sm">onepiece:kind</span>}>
            {kinds.map((k) => (
              <Figure key={k.id} label={<Link href={graphPath(g.id, "entities") + `?kind=${k.kind}`}>{k.kind}</Link>}>{whole(k.entities)}</Figure>
            ))}
          </Figures>
        </AsideSection>
      )}
    </>
  );
}

type FieldKey = "field" | "facts" | "entities";

function Schema({ g }: { g: GraphRow }) {
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<Sort<FieldKey>>({ key: "facts", dir: -1 });
  if (!hasEntities(g.id)) return <NoSample />;
  const rows = sortBy(fields.filter((f) => f.field.includes(search.trim())), sort, (f, k) => (k === "field" ? f.field : k === "facts" ? f.facts : f.entities));
  return (
    <Page>
      <p className="-mb-2 max-w-[80ch] text-kumo-subtle">
        The fields facts use, and the types of their values. Poneglyph has no schema to declare: this is what your apps have written.
      </p>
      <SearchRow value={search} onChange={setSearch} placeholder="Search fields" />
      <TableCard>
        <Table className="whitespace-nowrap">
          <Table.Header>
            <Table.Row>
              <SortHead k="field" sort={sort} onSort={setSort}>Field</SortHead>
              <Table.Head>Values</Table.Head>
              <SortHead k="facts" sort={sort} onSort={setSort}>Facts</SortHead>
              <SortHead k="entities" sort={sort} onSort={setSort}>Entities</SortHead>
              <Table.Head>Per entity</Table.Head>
            </Table.Row>
          </Table.Header>
          <Table.Body>
            {rows.map((f) => (
              <Table.Row key={f.field}>
                <Table.Cell><NameLink href={graphPath(g.id, "entities") + `?field=${encodeURIComponent(f.field)}`}><span className="font-mono text-sm">{f.field}</span></NameLink></Table.Cell>
                <Table.Cell>
                  <span className="inline-flex gap-1">
                    {f.tags.map((t) => <Badge key={t.tag} variant={TAG_BADGE[t.tag as keyof typeof TAG_BADGE] ?? "neutral"}>{t.tag}</Badge>)}
                  </span>
                </Table.Cell>
                <Table.Cell title={whole(f.facts)}>{compact(f.facts)}</Table.Cell>
                <Table.Cell title={whole(f.entities)}>{compact(f.entities)}</Table.Cell>
                <Table.Cell className="text-kumo-subtle">{(f.facts / f.entities).toFixed(f.facts === f.entities ? 0 : 1)}</Table.Cell>
              </Table.Row>
            ))}
          </Table.Body>
        </Table>
      </TableCard>
    </Page>
  );
}

function Entities({ g, url }: { g: GraphRow; url: URL }) {
  const kind = url.searchParams.get("kind") ?? "all";
  const field = url.searchParams.get("field");
  const [search, setSearch] = useState("");
  if (!hasEntities(g.id)) return <NoSample />;
  const needle = search.trim().toLowerCase();
  const rows = entities.filter((e) => (kind === "all" || e.kind === kind) && (!needle || e.name.toLowerCase().includes(needle) || e.id.includes(needle)));
  const counts = new Map(kinds.map((k) => [k.kind, k.entities]));
  return (
    <Page>
      <div className="-mb-2 flex flex-wrap items-center justify-between gap-3">
        <Tabs
          variant="segmented"
          tabs={[{ value: "all", label: `All ${compact(g.entities)}` }, ...kinds.map((k) => ({ value: k.kind, label: `${k.kind} ${compact(k.entities)}` }))]}
          value={kind}
          onValueChange={(value) => navigate(graphPath(g.id, "entities") + (value === "all" ? "" : `?kind=${value}`))}
        />
        {field && (
          <span className="flex items-center gap-2 text-sm text-kumo-subtle">
            With <span className="font-mono text-kumo-default">{field}</span>
            <Link href={graphPath(g.id, "entities")}>Clear</Link>
          </span>
        )}
      </div>
      <SearchRow value={search} onChange={setSearch} placeholder="Search by name or id" />
      <TableCard
        footer={
          <div className="border-t border-kumo-line px-4 py-2.5 text-sm text-kumo-subtle">
            {rows.length} of {whole(kind === "all" ? g.entities : counts.get(kind) ?? 0)}. The draft carries a sample; the console API pages through the index.
          </div>
        }
      >
        <Table className="whitespace-nowrap">
          <Table.Header>
            <Table.Row>
              <Table.Head>Name</Table.Head>
              <Table.Head>Kind</Table.Head>
              <Table.Head>Id</Table.Head>
              <Table.Head>Facts</Table.Head>
              <Table.Head>Referenced by</Table.Head>
            </Table.Row>
          </Table.Header>
          <Table.Body>
            {rows.map((e) => (
              <Table.Row key={e.id}>
                <Table.Cell className="max-w-64"><NameLink href={graphPath(g.id, "entities", e.id)} title={e.id}>{e.name}</NameLink></Table.Cell>
                <Table.Cell><Badge variant="secondary">{e.kind}</Badge></Table.Cell>
                <Table.Cell className="max-w-[280px]"><span className="block truncate font-mono text-sm text-kumo-subtle" title={e.id}>{e.id}</span></Table.Cell>
                <Table.Cell>{e.facts}</Table.Cell>
                <Table.Cell>{e.referencedBy}</Table.Cell>
              </Table.Row>
            ))}
          </Table.Body>
        </Table>
      </TableCard>
    </Page>
  );
}

function Query({ g, url }: { g: GraphRow; url: URL }) {
  const [text, setText] = useState(url.searchParams.get("q") ?? sampleQuery);
  const [consistency, setConsistency] = useState("own-writes");
  const [ran, setRan] = useState(hasEntities(g.id));
  const editor = useRef<HTMLTextAreaElement>(null);
  useEffect(() => editor.current?.focus(), []);
  const run = (): void => {
    setRan(true);
    history.replaceState(null, "", graphPath(g.id, "query") + `?q=${encodeURIComponent(text)}`);
  };
  const answer = hasEntities(g.id) && text.trim() === sampleQuery.trim() ? sampleAnswer : undefined;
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
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => { if ((e.metaKey || e.ctrlKey) && e.key === "Enter") { e.preventDefault(); run(); } }}
            className="col-start-1 row-start-1 min-h-[120px] resize-y border-0 bg-transparent px-4 py-3 font-mono text-sm text-transparent caret-kumo-default shadow-none ring-0 focus:ring-0"
          />
        </div>
        <div className="flex items-center justify-between gap-3 border-t border-kumo-line px-3 py-2">
          <span className="text-sm text-kumo-subtle">Fields are predicates; capitalised words are variables.</span>
          <div className="flex items-center gap-2">
            <Select aria-label="Consistency" value={consistency} onValueChange={(v) => setConsistency(String(v))} items={{ "own-writes": "Own writes", snapshot: "Snapshot" }} />
            <Button variant="primary" icon={PlayIcon} onClick={run} title="Run (⌘↵)">Run <span className="text-xs opacity-75">⌘↵</span></Button>
          </div>
        </div>
      </LayerCard>

      {ran && answer && (
        <LayerCard className="overflow-clip p-0">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-kumo-line px-4 py-2.5 text-sm">
            <span className="font-medium">{answer.rows.length} rows</span>
            <span className="text-kumo-subtle">{answer.metrics.totalMs} ms · manifest {answer.metrics.manifestMs} ms · tail {answer.metrics.tailMs} ms · evaluation {answer.metrics.evaluationMs} ms</span>
            <span className="ml-auto font-mono text-xs text-kumo-subtle">watermark {answer.watermark}</span>
          </div>
          <Table>
            <Table.Header>
              <Table.Row>{answer.columns.map((c) => <Table.Head key={c}><span className="dl-variable font-mono">{c}</span></Table.Head>)}</Table.Row>
            </Table.Header>
            <Table.Body>
              {answer.rows.map((row) => (
                <Table.Row key={row[1]}>
                  <Table.Cell><EntityLink graph={g.id} id={row[0]!} /></Table.Cell>
                  <Table.Cell><EntityLink graph={g.id} id={row[1]!} /></Table.Cell>
                  <Table.Cell>{row[2]}</Table.Cell>
                </Table.Row>
              ))}
            </Table.Body>
          </Table>
        </LayerCard>
      )}
      {ran && !answer && (
        <LayerCard className="px-4 py-8 text-center text-kumo-subtle">
          The draft answers one query, the one it opens with. The console API runs any query against the instance, with your read token.
        </LayerCard>
      )}
    </Page>
  );
}

function Settings({ g }: { g: GraphRow }) {
  return (
    <Page>
      <LayerCard className="max-w-[760px] px-5 py-3">
        <Figures title="Layout" meta="fixed at the first write">
          <Figure label="Graph id"><span className="font-mono text-sm font-normal">{g.id}</span></Figure>
          <Figure label="Partitions">{g.partitions}</Figure>
          <Figure label="Index shards">{g.shards}</Figure>
        </Figures>
      </LayerCard>
      <p className="max-w-[760px] text-kumo-subtle">
        A graph keeps the layout of its first write. Growing it is planned (RFD0008, resizing); until then, a graph that needs more write capacity starts under a new id with <span className="font-mono">-p64</span>.
      </p>
    </Page>
  );
}

function Stat({ label, value, note }: { label: string; value: ReactNode; note?: string }) {
  return (
    <div className="flex flex-col gap-1 px-5 py-4">
      <span className="text-sm text-kumo-subtle">{label}</span>
      <span className="text-xl font-semibold tabular-nums text-kumo-default">{value}</span>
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

function NoSample() {
  return (
    <Page>
      <p className="text-kumo-subtle">
        The draft carries entities for the One Piece graph only. Open <Link href={graphPath("onepiece-wiki-p16-s16", "entities")}>onepiece-wiki-p16-s16</Link>.
      </p>
    </Page>
  );
}
