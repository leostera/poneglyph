import { Badge, Breadcrumbs, Button, InlineCopyText, InputArea, LayerCard, Link, Meter, Select, Table, Tabs } from "@cloudflare/kumo";
import { GraphIcon, PlayIcon, TerminalWindowIcon } from "@phosphor-icons/react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { entities, fields, graph as findGraph, hasEntities, kinds, sampleAnswer, sampleQuery, shardsOf, type GraphRow } from "../data.ts";
import { ago, compact, duration, whole } from "../format.ts";
import { graphPath, navigate } from "../router.ts";
import { Datalog, EntityLink, RailRow, RailSection, Search, SortHead, TAG_BADGE, WithRail, sortBy, type Sort } from "../ui.tsx";
import { Lag } from "./graphs.tsx";

export type GraphTab = "overview" | "schema" | "entities" | "query" | "settings";

export function GraphPage({ graphId, tab, url }: { graphId: string; tab: GraphTab; url: URL }) {
  const g = findGraph(graphId);
  if (!g) {
    return (
      <div className="px-8 py-7">
        <h1 className="font-heading text-2xl font-semibold">No graph named {graphId}</h1>
        <p className="mt-2 text-kumo-subtle">A graph starts with its first write, and none has gone to {graphId} yet. <Link href="/graphs">See the graphs that exist</Link>.</p>
      </div>
    );
  }
  return (
    <div className="flex min-h-full flex-col">
      <GraphHeader g={g} tab={tab} />
      {tab === "overview" && <Overview g={g} />}
      {tab === "schema" && <Schema g={g} />}
      {tab === "entities" && <Entities g={g} url={url} />}
      {tab === "query" && <Query g={g} url={url} />}
      {tab === "settings" && <Settings g={g} />}
    </div>
  );
}

function GraphHeader({ g, tab }: { g: GraphRow; tab: GraphTab }) {
  return (
    <div className="flex flex-col gap-3 px-8 pt-5">
      <Breadcrumbs>
        <Breadcrumbs.Link href="/graphs" icon={<GraphIcon size={16} />}>Graphs</Breadcrumbs.Link>
        <Breadcrumbs.Separator />
        <Breadcrumbs.Current>{g.id}</Breadcrumbs.Current>
      </Breadcrumbs>
      <div className="flex items-center justify-between gap-4">
        <div className="flex min-w-0 items-center gap-3">
          <h1 className="truncate font-heading text-2xl font-semibold tracking-[-0.01em]">{g.id}</h1>
          <Lag ms={g.lagMs} />
        </div>
        {tab !== "query" && <Button variant="primary" icon={TerminalWindowIcon} onClick={() => navigate(graphPath(g.id, "query"))}>Query</Button>}
      </div>
      <div className="-mx-1 border-b border-kumo-line">
        <Tabs
          variant="underline"
          tabs={[
            { value: "overview", label: "Overview" },
            { value: "schema", label: "Schema" },
            { value: "entities", label: "Entities" },
            { value: "query", label: "Query" },
            { value: "settings", label: "Settings" },
          ]}
          selectedValue={tab}
          onValueChange={(value) => navigate(graphPath(g.id, ...(value === "overview" ? [] : [String(value)])))}
        />
      </div>
    </div>
  );
}

function Overview({ g }: { g: GraphRow }) {
  const shards = shardsOf(g);
  const top = [...fields].sort((a, b) => b.facts - a.facts).slice(0, 6);
  return (
    <WithRail rail={<GraphRail g={g} />}>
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
          <LayerCard className="p-0">
            <Table>
              <Table.Body>
                {top.map((f) => (
                  <Table.Row key={f.field}>
                    <Table.Cell className="w-[45%]"><Link href={graphPath(g.id, "entities") + `?field=${encodeURIComponent(f.field)}`} className="font-mono text-sm">{f.field}</Link></Table.Cell>
                    <Table.Cell className="w-[35%]"><Meter label="" value={(f.facts / g.facts) * 100} showValue={false} /></Table.Cell>
                    <Table.Cell className="text-right">{compact(f.facts)}</Table.Cell>
                  </Table.Row>
                ))}
              </Table.Body>
            </Table>
          </LayerCard>
        </section>
      )}

      <section className="flex flex-col gap-3">
        <SectionTitle title="Index shards" note="Each shard indexes some of the graph's entities; the graph's watermark is the lowest shard's." />
        <LayerCard className="overflow-hidden p-0">
          <Table>
            <Table.Header variant="compact">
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
        </LayerCard>
      </section>
    </WithRail>
  );
}

function GraphRail({ g }: { g: GraphRow }) {
  return (
    <>
      <RailSection title="Graph">
        <RailRow label="Id"><InlineCopyText labels={{ copyAction: "Copy graph id", copied: "Graph id copied" }}>{g.id}</InlineCopyText></RailRow>
        <RailRow label="Partitions" hint="Writes spread across this many logs. Fixed at the graph's first write.">{g.partitions}</RailRow>
        <RailRow label="Index shards" hint="Fixed at the graph's first write.">{g.shards}</RailRow>
        <RailRow label="Segments">{g.segments}</RailRow>
        <RailRow label="Write capacity" hint="About 500 calls a second per partition at p99 under 100 ms, measured in RFD0008.">~{compact(g.partitions * 500)} calls/s</RailRow>
      </RailSection>
      {hasEntities(g.id) && (
        <RailSection title="Kinds" meta="onepiece:kind">
          {kinds.map((k) => (
            <RailRow key={k.id} label={<Link href={graphPath(g.id, "entities") + `?kind=${k.kind}`}>{k.kind}</Link>}>{whole(k.entities)}</RailRow>
          ))}
        </RailSection>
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
    <div className="flex flex-col gap-4 px-8 py-6">
      <p className="max-w-[80ch] text-kumo-subtle">
        The fields facts use, and the types of their values. Poneglyph has no schema to declare: this is what your apps have written.
      </p>
      <Search value={search} onChange={setSearch} placeholder="Search fields" />
      <LayerCard className="overflow-hidden p-0">
        <Table>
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
                <Table.Cell><Link href={graphPath(g.id, "entities") + `?field=${encodeURIComponent(f.field)}`} className="font-mono text-sm">{f.field}</Link></Table.Cell>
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
      </LayerCard>
    </div>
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
    <div className="flex flex-col gap-4 px-8 py-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Tabs
          variant="segmented"
          tabs={[{ value: "all", label: `All ${compact(g.entities)}` }, ...kinds.map((k) => ({ value: k.kind, label: `${k.kind} ${compact(k.entities)}` }))]}
          selectedValue={kind}
          onValueChange={(value) => navigate(graphPath(g.id, "entities") + (value === "all" ? "" : `?kind=${String(value)}`))}
        />
        {field && (
          <span className="flex items-center gap-2 text-sm text-kumo-subtle">
            With <span className="font-mono text-kumo-default">{field}</span>
            <Link href={graphPath(g.id, "entities")}>Clear</Link>
          </span>
        )}
      </div>
      <Search value={search} onChange={setSearch} placeholder="Search by name or id" />
      <LayerCard className="overflow-hidden p-0">
        <Table>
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
              <Table.Row key={e.id} className="cursor-pointer" onClick={(ev) => { if (!(ev.target as Element).closest("a,button")) navigate(graphPath(g.id, "entities", e.id)); }}>
                <Table.Cell><EntityLink graph={g.id} id={e.id} /></Table.Cell>
                <Table.Cell><Badge variant="secondary">{e.kind}</Badge></Table.Cell>
                <Table.Cell className="max-w-[280px]"><span className="block truncate font-mono text-xs text-kumo-subtle" title={e.id}>{e.id}</span></Table.Cell>
                <Table.Cell>{e.facts}</Table.Cell>
                <Table.Cell>{e.referencedBy}</Table.Cell>
              </Table.Row>
            ))}
          </Table.Body>
        </Table>
        <div className="border-t border-kumo-line px-4 py-2.5 text-sm text-kumo-subtle">
          {rows.length} of {whole(kind === "all" ? g.entities : counts.get(kind) ?? 0)} — the draft carries a sample; the console API pages through the index.
        </div>
      </LayerCard>
    </div>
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
    <div className="flex flex-col gap-4 px-8 py-6">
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
        <LayerCard className="overflow-hidden p-0">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-kumo-line px-4 py-2.5 text-sm">
            <span className="font-medium">{answer.rows.length} rows</span>
            <span className="text-kumo-subtle">{answer.metrics.totalMs} ms · manifest {answer.metrics.manifestMs} ms · tail {answer.metrics.tailMs} ms · evaluation {answer.metrics.evaluationMs} ms</span>
            <span className="ml-auto font-mono text-xs text-kumo-subtle">watermark {answer.watermark}</span>
          </div>
          <Table>
            <Table.Header variant="compact">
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
    </div>
  );
}

function Settings({ g }: { g: GraphRow }) {
  return (
    <div className="flex max-w-[760px] flex-col gap-6 px-8 py-6">
      <RailSection title="Layout" meta="fixed at the first write">
        <RailRow label="Graph id"><span className="font-mono text-sm">{g.id}</span></RailRow>
        <RailRow label="Partitions">{g.partitions}</RailRow>
        <RailRow label="Index shards">{g.shards}</RailRow>
      </RailSection>
      <p className="text-kumo-subtle">
        A graph keeps the layout of its first write. Growing it is planned (RFD0008, resizing); until then, a graph that needs more write capacity starts under a new id with <span className="font-mono">-p64</span>.
      </p>
    </div>
  );
}

function Stat({ label, value, note }: { label: string; value: ReactNode; note?: string }) {
  return (
    <div className="flex flex-col gap-1 px-5 py-4">
      <span className="text-sm text-kumo-subtle">{label}</span>
      <span className="tabular text-xl font-semibold text-kumo-default">{value}</span>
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
    <div className="px-8 py-10 text-kumo-subtle">
      The draft carries entities for the One Piece graph only. Open <Link href={graphPath("onepiece-wiki-p16-s16", "entities")}>onepiece-wiki-p16-s16</Link>.
    </div>
  );
}
