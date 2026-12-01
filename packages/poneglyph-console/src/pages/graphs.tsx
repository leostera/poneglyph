import { Badge, Button, CodeBlock, Dialog, DropdownMenu, LayerCard, Link, Table } from "@cloudflare/kumo";
import { ArrowRightIcon, CopyIcon, DotsThreeIcon, PlugsConnectedIcon, TerminalWindowIcon } from "@phosphor-icons/react";
import { useState } from "react";
import { graphs, instance, releases, type GraphRow } from "../data.ts";
import { ago, compact, duration } from "../format.ts";
import { graphPath, navigate } from "../router.ts";
import { DOCS, PageTitle, RailRow, RailSection, Search, SortHead, WithRail, sortBy, type Sort } from "../ui.tsx";

type Key = "id" | "facts" | "entities" | "lag" | "write";
const keyOf = (g: GraphRow, k: Key): string | number =>
  k === "id" ? g.id : k === "facts" ? g.facts : k === "entities" ? g.entities : k === "lag" ? g.lagMs : g.lastWriteMs;

export function GraphsPage() {
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<Sort<Key>>({ key: "id", dir: 1 });
  const [connecting, setConnecting] = useState(false);
  const needle = search.trim().toLowerCase();
  const rows = sortBy(graphs.filter((g) => g.id.includes(needle)), sort, keyOf);

  return (
    <WithRail rail={<Rail onConnect={() => setConnecting(true)} />}>
      <PageTitle
        title="Graphs"
        docs={DOCS}
        description="Each graph holds the facts your apps state, indexed for Datalog queries. A graph starts with its first write."
        actions={<Button variant="primary" icon={PlugsConnectedIcon} onClick={() => setConnecting(true)}>Connect an app</Button>}
      />
      <Search value={search} onChange={setSearch} placeholder="Search graphs" onRefresh={() => setSearch("")} />
      <LayerCard className="overflow-hidden p-0">
        <Table>
          <Table.Header>
            <Table.Row>
              <SortHead k="id" sort={sort} onSort={setSort}>Name</SortHead>
              <Table.Head>Layout</Table.Head>
              <SortHead k="facts" sort={sort} onSort={setSort}>Facts</SortHead>
              <SortHead k="entities" sort={sort} onSort={setSort}>Entities</SortHead>
              <SortHead k="lag" sort={sort} onSort={setSort}>Index lag</SortHead>
              <SortHead k="write" sort={sort} onSort={setSort}>Last write</SortHead>
              <Table.Head className="w-12"><span className="sr-only">Actions</span></Table.Head>
            </Table.Row>
          </Table.Header>
          <Table.Body>
            {rows.map((g) => (
              <Table.Row key={g.id} className="cursor-pointer" onClick={(e) => { if (!(e.target as Element).closest("a,button")) navigate(graphPath(g.id)); }}>
                <Table.Cell><Link href={graphPath(g.id)} className="font-medium">{g.id}</Link></Table.Cell>
                <Table.Cell className="text-kumo-subtle">{g.partitions} partitions · {g.shards} {g.shards === 1 ? "shard" : "shards"}</Table.Cell>
                <Table.Cell title={g.facts.toLocaleString("en")}>{compact(g.facts)}</Table.Cell>
                <Table.Cell title={g.entities.toLocaleString("en")}>{compact(g.entities)}</Table.Cell>
                <Table.Cell><Lag ms={g.lagMs} /></Table.Cell>
                <Table.Cell className="text-kumo-subtle">{ago(g.lastWriteMs)}</Table.Cell>
                <Table.Cell className="text-right"><RowMenu graph={g.id} /></Table.Cell>
              </Table.Row>
            ))}
            {rows.length === 0 && (
              <Table.Row>
                <Table.Cell colSpan={7} className="py-10 text-center text-kumo-subtle">
                  No graph is named like “{search}”. A graph appears here after an app’s first write to it.
                </Table.Cell>
              </Table.Row>
            )}
          </Table.Body>
        </Table>
      </LayerCard>
      <ConnectDialog open={connecting} onOpenChange={setConnecting} />
    </WithRail>
  );
}

export function Lag({ ms }: { ms: number }) {
  const variant = ms < 2_000 ? "success" : ms < 10_000 ? "warning" : "error";
  return <Badge variant={variant} appearance="dot">{duration(ms)}</Badge>;
}

function RowMenu({ graph }: { graph: string }) {
  return (
    <DropdownMenu>
      <DropdownMenu.Trigger render={<Button variant="ghost" size="sm" shape="square" icon={<DotsThreeIcon weight="bold" size={16} />} aria-label={`Actions for ${graph}`} />} />
      <DropdownMenu.Content>
        <DropdownMenu.Item icon={ArrowRightIcon} onClick={() => navigate(graphPath(graph))}>Open</DropdownMenu.Item>
        <DropdownMenu.Item icon={TerminalWindowIcon} onClick={() => navigate(graphPath(graph, "query"))}>Query</DropdownMenu.Item>
        <DropdownMenu.Item icon={CopyIcon} onClick={() => void navigator.clipboard.writeText(graph)}>Copy graph id</DropdownMenu.Item>
      </DropdownMenu.Content>
    </DropdownMenu>
  );
}

function Rail({ onConnect }: { onConnect: () => void }) {
  const facts = graphs.reduce((n, g) => n + g.facts, 0);
  const entities = graphs.reduce((n, g) => n + g.entities, 0);
  const slowest = Math.max(...graphs.map((g) => g.lagMs));
  return (
    <>
      <RailSection title="This instance" meta={`${instance.name} · ${instance.locationHint}`}>
        <RailRow label="Graphs">{graphs.length}</RailRow>
        <RailRow label="Facts" hint="Every fact stated, including retractions: the log is append-only.">{compact(facts)}</RailRow>
        <RailRow label="Entities">{compact(entities)}</RailRow>
        <RailRow label="Slowest index" hint="How far the slowest graph's index is behind its newest write. Reads with a read token see your own writes at once regardless.">{duration(slowest)}</RailRow>
        <RailRow label="Index bucket"><span className="font-mono text-sm">{instance.bucket}</span></RailRow>
      </RailSection>

      <LayerCard>
        <LayerCard.Secondary className="flex items-center justify-between">
          <span>Connect an app</span>
          <Button variant="ghost" size="sm" shape="square" icon={ArrowRightIcon} aria-label="Connect an app" onClick={onConnect} />
        </LayerCard.Secondary>
        <LayerCard.Primary className="flex flex-col gap-2 text-sm">
          <p className="text-kumo-subtle">Bind this instance from any Worker in the account, then grant it a graph.</p>
          <code className="block overflow-x-auto rounded-md bg-kumo-recessed px-2.5 py-2 font-mono text-xs whitespace-pre text-kumo-default">{`PONEGLYPH: bindings.worker({\n  worker: "${instance.name}",\n  props: { clientId: "my-app" },\n})`}</code>
        </LayerCard.Primary>
      </LayerCard>

      <section className="flex flex-col gap-3">
        <h2 className="text-base font-semibold text-kumo-default">Release notes</h2>
        <ol className="flex flex-col gap-4 border-l border-kumo-line pl-4">
          {releases.map((r) => (
            <li key={r.version} className="relative">
              <span className="absolute top-1.5 -left-[21px] size-2.5 rounded-full border-2 border-kumo-base bg-[var(--text-color-kumo-subtle)]" />
              <p className="text-kumo-default">{r.title}</p>
              <p className="mt-0.5 flex items-center gap-2 text-sm text-kumo-subtle">
                {r.version} · {r.date} {r.next && <Badge variant="beta">Next</Badge>}
              </p>
            </li>
          ))}
        </ol>
      </section>
    </>
  );
}

function ConnectDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog className="w-[560px] max-w-[calc(100vw-2rem)] p-6">
        <Dialog.Title className="text-lg font-semibold">Connect an app</Dialog.Title>
        <Dialog.Description className="mt-1 text-kumo-subtle">
          Apps reach this instance through a service binding; it has no public API. Two steps, then a deploy of each.
        </Dialog.Description>
        <ol className="mt-5 flex flex-col gap-5">
          <li>
            <p className="mb-2 font-medium">1. In the app’s <span className="font-mono text-sm">cloudflare.config.ts</span>, bind it:</p>
            <CodeBlock lang="ts" code={`env: {\n  PONEGLYPH: bindings.worker({ worker: "${instance.name}", props: { clientId: "my-app" } }),\n}`} />
          </li>
          <li>
            <p className="mb-2 font-medium">2. In this instance’s <span className="font-mono text-sm">cloudflare.config.ts</span>, grant it graphs:</p>
            <CodeBlock lang="ts" code={`grants: {\n  "my-app": { tasks: ["read", "write"] },\n}`} />
          </li>
        </ol>
        <p className="mt-5 text-sm text-kumo-subtle">
          Then <span className="font-mono">using graph = await env.PONEGLYPH.getGraph({"{"} graphId: "tasks" {"}"})</span>. The graph starts with its first write.
        </p>
        <div className="mt-6 flex justify-end">
          <Dialog.Close render={<Button variant="secondary">Done</Button>} />
        </div>
      </Dialog>
    </Dialog.Root>
  );
}
