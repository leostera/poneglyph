import { Badge, Button, Dialog, DropdownMenu, Empty, LayerCard, LinkButton, Table } from "@cloudflare/kumo";
import { ArrowRightIcon, CopyIcon, DotsThreeIcon, GraphIcon, TerminalWindowIcon } from "@phosphor-icons/react";
import { useState } from "react";
import { useGraphs, useInstance, type GraphSummary } from "../api.ts";
import { compact, duration, since, whole } from "../format.ts";
import { AsideSection, Changelog, Figure, Figures, Page, PageHeader, SearchRow, TableCard, WithAside } from "../layout.tsx";
import { graphPath, navigate } from "../router.ts";
import { Code, DOCS, LoadingRows, NameLink, None, Problem, RELEASE, RFD, SortHead, sortBy, type Sort } from "../ui.tsx";

type Key = "id" | "facts" | "segments" | "lag" | "updated";
const keyOf = (g: GraphSummary, k: Key): string | number =>
  k === "id" ? g.id : k === "facts" ? g.facts : k === "segments" ? g.segments : k === "lag" ? g.lagMs ?? -1 : g.updatedAt;

const RELEASES = [
  { title: "FateDB 0.10: Rebranded to FateDB (`fatedb` on npm & CLI)", date: "Dec 5, 2026", href: RELEASE("v0.10.0"), badge: "New" },
  { title: "FateDB 0.9: Manifest SWR + maxStalenessMs, queryMany, packed L0 segments, Analytics Engine telemetry mode, and Spock 0.13 proofs", date: "Dec 5, 2026", href: RELEASE("v0.9.0") },
  { title: "FateDB 0.8: Faster queries and cold starts, DO reliability fixes, and 20/20 closed-loop Spock trace conformance", date: "Dec 4, 2026", href: RELEASE("v0.8.0") },
  { title: "FateDB 0.7: Live observability, free cached reads, zero-burn idle graphs, and cheaper high-throughput writes", date: "Dec 3, 2026", href: RELEASE("v0.7.0") },
  { title: "FateDB 0.6: Cloudflare Agents SDK /mcp server, live instance observability, and dual-solver Spock formal proofs", date: "Dec 2, 2026", href: RELEASE("v0.6.0") },
  { title: "FateDB 0.5: Projections console, detail view, time-range backfill, and default R2 entity paths", date: "Dec 2, 2026", href: RELEASE("v0.5.0") },
  { title: "FateDB 0.4: Watermark-driven projections and built-in R2 exporter", date: "Dec 2, 2026", href: RFD("RFD0016-projections") },
  { title: "FateDB 0.3: Typed fact values and Result API across RPC and client", date: "Dec 1, 2026", href: RFD("RFD0015-results") },
  { title: "FateDB 0.2: Auto-growing graphs, self-hosted console, and /mcp for agents", date: "Dec 1, 2026", href: RFD("RFD0012-console-and-agents") },
  { title: "FateDB 0.1: Self-hosted instances — fatedb create, then bind from your Workers", date: "Dec 1, 2026", href: RFD("RFD0009-self-hosted-instances") },
] as const;

export function GraphsPage() {
  const graphs = useGraphs();
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<Sort<Key>>({ key: "id", dir: 1 });
  const [connecting, setConnecting] = useState(false);
  const needle = search.trim().toLowerCase();
  const rows = sortBy((graphs.data ?? []).filter((g) => g.id.includes(needle)), sort, keyOf);
  const none = graphs.data !== undefined && graphs.data.length === 0;

  return (
    <WithAside aside={<Aside graphs={graphs.data} onConnect={() => setConnecting(true)} />}>
      <Page beside>
        <PageHeader
          title="Graphs"
          docs={DOCS}
          subtitle="Each graph holds the facts your apps state, indexed for Datalog queries. Graphs grow their partitions and index shards as they are written."
          actions={<LinkButton variant="primary" href="/graphs/new">Create graph</LinkButton>}
        />
        <SearchRow value={search} onChange={setSearch} placeholder="Search graphs" onRefresh={graphs.reload} />
        {graphs.error && <Problem error={graphs.error} onRetry={graphs.reload} />}
        {none ? (
          <LayerCard className="p-6">
            <Empty
              icon={<GraphIcon size={48} className="text-kumo-subtle" />}
              title="No graphs yet"
              description="Create one here, or let an app make one with its first write."
              contents={
                <div className="flex gap-2">
                  <LinkButton variant="primary" href="/graphs/new">Create graph</LinkButton>
                  <Button variant="secondary" onClick={() => setConnecting(true)}>Connect an app</Button>
                </div>
              }
            />
          </LayerCard>
        ) : (
          <TableCard>
            <Table className="whitespace-nowrap">
              <Table.Header>
                <Table.Row>
                  <SortHead k="id" sort={sort} onSort={setSort}>Name</SortHead>
                  <Table.Head>Layout</Table.Head>
                  <SortHead k="facts" sort={sort} onSort={setSort}>Facts</SortHead>
                  <SortHead k="segments" sort={sort} onSort={setSort}>Segments</SortHead>
                  <SortHead k="lag" sort={sort} onSort={setSort}><span title="How far the index trailed the writes when it last updated">Index lag</span></SortHead>
                  <SortHead k="updated" sort={sort} onSort={setSort}>Index updated</SortHead>
                  <Table.Head className="w-14"><span className="sr-only">Actions</span></Table.Head>
                </Table.Row>
              </Table.Header>
              <Table.Body>
                {graphs.data === undefined && !graphs.error && <LoadingRows columns={7} />}
                {rows.map((g) => (
                  <Table.Row key={g.id}>
                    <Table.Cell className="max-w-64"><NameLink href={graphPath(g.id)}>{g.id}</NameLink></Table.Cell>
                    <Table.Cell className="text-kumo-subtle">{g.partitions} {g.partitions === 1 ? "partition" : "partitions"} · {g.shards} {g.shards === 1 ? "shard" : "shards"}</Table.Cell>
                    <Table.Cell title={whole(g.facts)}>{g.facts === 0 ? <None /> : compact(g.facts)}</Table.Cell>
                    <Table.Cell>{g.segments === 0 ? <None /> : whole(g.segments)}</Table.Cell>
                    <Table.Cell>{g.lagMs === null ? <None /> : <Lag ms={g.lagMs} />}</Table.Cell>
                    <Table.Cell className="text-kumo-subtle">{g.watermark === 0 ? "No writes yet" : since(g.updatedAt)}</Table.Cell>
                    <Table.Cell className="text-right"><RowMenu graph={g.id} /></Table.Cell>
                  </Table.Row>
                ))}
                {graphs.data !== undefined && graphs.data.length > 0 && rows.length === 0 && (
                  <Table.Row>
                    <Table.Cell colSpan={7} className="py-10 text-center text-kumo-subtle">No graph is named like “{search}”.</Table.Cell>
                  </Table.Row>
                )}
              </Table.Body>
            </Table>
          </TableCard>
        )}
      </Page>
      <ConnectDialog open={connecting} onOpenChange={setConnecting} />
    </WithAside>
  );
}

/** A cell with nothing to show yet. */
export function Lag({ ms }: { ms: number }) {
  const variant = ms < 5_000 ? "success" : ms < 30_000 ? "warning" : "error";
  return <Badge variant={variant} appearance="dot">{ms === 0 ? "Caught up" : duration(ms)}</Badge>;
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

function Aside({ graphs, onConnect }: { graphs: readonly GraphSummary[] | undefined; onConnect: () => void }) {
  const { data: instance } = useInstance();
  const facts = graphs?.reduce((n, g) => n + g.facts, 0) ?? 0;
  const lags = graphs?.flatMap((g) => (g.lagMs === null ? [] : [g.lagMs])) ?? [];
  return (
    <>
      <AsideSection>
        <Figures title="This instance" meta={instance?.locationHint ? `${instance.name} · ${instance.locationHint}` : instance?.name}>
          <Figure label="Graphs">{graphs === undefined ? "…" : graphs.length}</Figure>
          <Figure label="Indexed facts" hint="Facts in the graphs' index segments, retractions included, until compaction merges them.">{graphs === undefined ? "…" : compact(facts)}</Figure>
          <Figure label="Slowest index" hint="How far the slowest graph's index trails its newest writes. Apps read their own writes at once regardless, through read tokens.">{lags.length === 0 ? "—" : duration(Math.max(...lags))}</Figure>
          <Figure label="Index bucket"><span className="font-mono text-sm font-normal">{instance?.bucket ?? "…"}</span></Figure>
          <Figure label="Console acts as" hint="The client id this console's requests use: the instance's grants decide what it sees.">
            <span className="font-mono text-sm font-normal">{instance?.clientId ?? "…"}</span>
          </Figure>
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
            <Code lang="typescript" code={`FATEDB: bindings.worker({\n  worker: "${instance?.name ?? "my-db"}",\n  props: { clientId: "my-app" },\n})`} />
          </LayerCard.Primary>
        </LayerCard>
      </AsideSection>
      <Changelog entries={RELEASES} />
    </>
  );
}

export function ConnectDialog({ open, onOpenChange, graph = "tasks" }: { open: boolean; onOpenChange: (open: boolean) => void; graph?: string }) {
  const { data: instance } = useInstance();
  const name = instance?.name ?? "my-db";
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog className="w-[600px] max-w-[calc(100vw-2rem)] p-6">
        <Dialog.Title className="text-lg font-semibold">Connect an app</Dialog.Title>
        <Dialog.Description className="mt-1 text-kumo-subtle">
          Apps reach this instance through a service binding, in the same account. Two steps, then a deploy of each.
        </Dialog.Description>
        <ol className="mt-5 flex flex-col gap-5">
          <li>
            <p className="mb-2 font-medium">1. In the app’s <span className="font-mono text-sm">cloudflare.config.ts</span>, bind it:</p>
            <Code lang="typescript" code={`env: {\n  FATEDB: bindings.worker({ worker: "${name}", props: { clientId: "my-app" } }),\n}`} />
          </li>
          <li>
            <p className="mb-2 font-medium">2. In this instance’s <span className="font-mono text-sm">cloudflare.config.ts</span>, grant it the graph:</p>
            <Code lang="typescript" code={`grants: {\n  "my-app": { ${JSON.stringify(graph)}: ["read", "write"] },\n}`} />
          </li>
          <li>
            <p className="mb-2 font-medium">3. Open the graph, and state facts:</p>
            <Code lang="typescript" code={`using graph = await env.FATEDB.getGraph({ graphId: ${JSON.stringify(graph)} });\nconst receipt = await graph.transact([\n  { source: "app:my-app", entity: "tasks:task:1", field: "tasks:title", value: { type: "text", value: "Write the first fact" } },\n]);`} />
          </li>
        </ol>
        <div className="mt-6 flex justify-end">
          <Dialog.Close render={<Button variant="secondary">Done</Button>} />
        </div>
      </Dialog>
    </Dialog.Root>
  );
}
