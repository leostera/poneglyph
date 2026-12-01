import { Badge, Button, CodeBlock, Dialog, DropdownMenu, LayerCard, LinkButton, Table } from "@cloudflare/kumo";
import { ArrowRightIcon, CopyIcon, DotsThreeIcon, TerminalWindowIcon } from "@phosphor-icons/react";
import { useState } from "react";
import { graphs, instance, releases, type GraphRow } from "../data.ts";
import { ago, compact, duration } from "../format.ts";
import { AsideSection, Changelog, Figure, Figures, Page, PageHeader, SearchRow, TableCard, WithAside } from "../layout.tsx";
import { graphPath, navigate } from "../router.ts";
import { DOCS, NameLink, SortHead, sortBy, type Sort } from "../ui.tsx";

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
    <WithAside aside={<Aside onConnect={() => setConnecting(true)} />}>
      <Page beside>
        <PageHeader
          title="Graphs"
          docs={DOCS}
          subtitle="Each graph holds the facts your apps state, indexed for Datalog queries. A graph starts with its first write."
          actions={<LinkButton variant="primary" href="/graphs/new">Create graph</LinkButton>}
        />
        <SearchRow value={search} onChange={setSearch} placeholder="Search graphs" onRefresh={() => undefined} />
        <TableCard>
          <Table className="whitespace-nowrap">
            <Table.Header>
              <Table.Row>
                <SortHead k="id" sort={sort} onSort={setSort}>Name</SortHead>
                <Table.Head>Layout</Table.Head>
                <SortHead k="facts" sort={sort} onSort={setSort}>Facts</SortHead>
                <SortHead k="entities" sort={sort} onSort={setSort}>Entities</SortHead>
                <SortHead k="lag" sort={sort} onSort={setSort}>Index lag</SortHead>
                <SortHead k="write" sort={sort} onSort={setSort}>Last write</SortHead>
                <Table.Head className="w-14"><span className="sr-only">Actions</span></Table.Head>
              </Table.Row>
            </Table.Header>
            <Table.Body>
              {rows.map((g) => (
                <Table.Row key={g.id}>
                  <Table.Cell className="max-w-64"><NameLink href={graphPath(g.id)}>{g.id}</NameLink></Table.Cell>
                  <Table.Cell className="text-kumo-subtle">{g.partitions} partitions · {g.shards} {g.shards === 1 ? "shard" : "shards"}</Table.Cell>
                  <Table.Cell title={g.facts.toLocaleString("en")}>{compact(g.facts)}</Table.Cell>
                  <Table.Cell title={g.entities.toLocaleString("en")}>{compact(g.entities)}</Table.Cell>
                  <Table.Cell>{g.facts === 0 ? <None /> : <Lag ms={g.lagMs} />}</Table.Cell>
                  <Table.Cell className="text-kumo-subtle">{g.facts === 0 ? "No writes yet" : ago(g.lastWriteMs)}</Table.Cell>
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
        </TableCard>
      </Page>
      <ConnectDialog open={connecting} onOpenChange={setConnecting} />
    </WithAside>
  );
}

/** A cell with nothing to show yet. */
export function None() {
  return <span className="text-kumo-inactive" aria-label="none">—</span>;
}

export function Lag({ ms }: { ms: number }) {
  const variant = ms < 2_000 ? "success" : ms < 10_000 ? "warning" : "error";
  return <Badge variant={variant} appearance="dot">{duration(ms)}</Badge>;
}

function RowMenu({ graph }: { graph: string }) {
  return (
    <DropdownMenu>
      <DropdownMenu.Trigger render={<Button variant="ghost" size="sm" shape="square" icon={<DotsThreeIcon weight="bold" size={16} />} aria-label={`Actions for ${graph}`} />} />
      <DropdownMenu.Content align="end">
        <DropdownMenu.Item icon={ArrowRightIcon} onClick={() => navigate(graphPath(graph))}>Open</DropdownMenu.Item>
        <DropdownMenu.Item icon={TerminalWindowIcon} onClick={() => navigate(graphPath(graph, "query"))}>Query</DropdownMenu.Item>
        <DropdownMenu.Item icon={CopyIcon} onClick={() => void navigator.clipboard.writeText(graph)}>Copy graph id</DropdownMenu.Item>
      </DropdownMenu.Content>
    </DropdownMenu>
  );
}

function Aside({ onConnect }: { onConnect: () => void }) {
  const facts = graphs.reduce((n, g) => n + g.facts, 0);
  const entities = graphs.reduce((n, g) => n + g.entities, 0);
  const slowest = Math.max(...graphs.map((g) => g.lagMs));
  return (
    <>
      <AsideSection>
        <Figures title="This instance" meta={`${instance.name} · ${instance.locationHint}`}>
          <Figure label="Graphs">{graphs.length}</Figure>
          <Figure label="Facts" hint="Every fact stated, including retractions: the log is append-only.">{compact(facts)}</Figure>
          <Figure label="Entities">{compact(entities)}</Figure>
          <Figure label="Slowest index" hint="How far the slowest graph's index is behind its newest write. Reads with a read token see your own writes at once regardless.">{duration(slowest)}</Figure>
          <Figure label="Index bucket"><span className="font-mono text-sm font-normal">{instance.bucket}</span></Figure>
        </Figures>
      </AsideSection>
      <AsideSection>
        <LayerCard>
          <LayerCard.Secondary className="flex items-center justify-between">
            <span>Connect an app</span>
            <Button variant="ghost" size="sm" shape="square" icon={ArrowRightIcon} aria-label="Connect an app" onClick={onConnect} />
          </LayerCard.Secondary>
          <LayerCard.Primary className="flex flex-col gap-2.5 text-sm">
            <p className="text-kumo-subtle">Bind this instance from any Worker in the account, then grant it a graph.</p>
            <code className="block overflow-x-auto rounded-md bg-kumo-recessed px-2.5 py-2 font-mono text-xs whitespace-pre text-kumo-default">{`PONEGLYPH: bindings.worker({\n  worker: "${instance.name}",\n  props: { clientId: "my-app" },\n})`}</code>
          </LayerCard.Primary>
        </LayerCard>
      </AsideSection>
      <Changelog entries={releases} />
    </>
  );
}

export function ConnectDialog({ open, onOpenChange, graph = "tasks" }: { open: boolean; onOpenChange: (open: boolean) => void; graph?: string }) {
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
            <p className="mb-2 font-medium">2. In this instance’s <span className="font-mono text-sm">cloudflare.config.ts</span>, grant it the graph:</p>
            <CodeBlock lang="ts" code={`grants: {\n  "my-app": { ${JSON.stringify(graph)}: ["read", "write"] },\n}`} />
          </li>
        </ol>
        <p className="mt-5 text-sm text-kumo-subtle">
          Then <span className="font-mono">using graph = await env.PONEGLYPH.getGraph({"{"} graphId: {JSON.stringify(graph)} {"}"})</span>. A graph starts with its first write.
        </p>
        <div className="mt-6 flex justify-end">
          <Dialog.Close render={<Button variant="secondary">Done</Button>} />
        </div>
      </Dialog>
    </Dialog.Root>
  );
}
