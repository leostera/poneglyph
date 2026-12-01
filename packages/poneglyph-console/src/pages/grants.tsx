import { Badge, Table } from "@cloudflare/kumo";
import { useGraphs, useInstance } from "../api.ts";
import { AsideSection, Divider, Figure, Figures, Page, PageHeader, TableCard, WithAside } from "../layout.tsx";
import { graphPath } from "../router.ts";
import { Code, DOCS, LoadingRows, NameLink, Problem } from "../ui.tsx";

export function GrantsPage() {
  const instance = useInstance();
  const { data: graphs } = useGraphs();
  const grants = Object.entries(instance.data?.grants ?? {}).flatMap(([client, byGraph]) =>
    Object.entries(byGraph).map(([graph, permissions]) => ({ client, graph, permissions })),
  );
  const name = instance.data?.name ?? "my-db";
  return (
    <WithAside
      aside={
        <AsideSection>
          <Figures title="How grants work">
            <Figure label="Who">An app’s <span className="font-mono text-sm font-normal">clientId</span></Figure>
            <Figure label="Exact graph">wins over <span className="font-mono text-sm font-normal">"*"</span></Figure>
            <Figure label="Write">needs read</Figure>
            <Figure label="No grant">every call denied</Figure>
          </Figures>
          <p className="text-sm text-kumo-subtle">
            Grants are part of this instance’s config, so changing one is a deploy. It takes effect as soon as the deploy is live.
          </p>
        </AsideSection>
      }
    >
      <Page beside>
        <PageHeader
          title="Grants"
          docs={DOCS}
          subtitle="Which apps may read and write which graphs. An app names itself with the clientId in its binding; this console and its agents use their own."
        />
        <Divider />
        {instance.error && <Problem error={instance.error} onRetry={instance.reload} />}
        <TableCard>
          <Table className="whitespace-nowrap">
            <Table.Header>
              <Table.Row>
                <Table.Head>Client</Table.Head>
                <Table.Head>Graph</Table.Head>
                <Table.Head>Access</Table.Head>
              </Table.Row>
            </Table.Header>
            <Table.Body>
              {instance.data === undefined && !instance.error && <LoadingRows columns={3} rows={3} />}
              {grants.map((g) => (
                <Table.Row key={`${g.client}:${g.graph}`}>
                  <Table.Cell>
                    <span className="inline-flex items-center gap-2">
                      <span className="font-mono text-sm">{g.client}</span>
                      {g.client === instance.data?.clientId && <Badge variant="outline">this console</Badge>}
                    </span>
                  </Table.Cell>
                  <Table.Cell>
                    {g.graph === "*" ? <span className="text-kumo-subtle">Every graph{graphs ? ` (${graphs.length} today)` : ""}</span>
                      : <NameLink href={graphPath(g.graph)}>{g.graph}</NameLink>}
                  </Table.Cell>
                  <Table.Cell>
                    {g.permissions.length === 0 ? <Badge variant="neutral">none</Badge> : (
                      <span className="inline-flex gap-1">
                        {g.permissions.map((p) => <Badge key={p} variant={p === "write" ? "orange" : "blue"}>{p}</Badge>)}
                      </span>
                    )}
                  </Table.Cell>
                </Table.Row>
              ))}
              {instance.data && grants.length === 0 && (
                <Table.Row>
                  <Table.Cell colSpan={3} className="py-10 text-center text-kumo-subtle">No grants: every call is denied.</Table.Cell>
                </Table.Row>
              )}
            </Table.Body>
          </Table>
        </TableCard>
        <section className="flex flex-col gap-2">
          <h2 className="text-base font-semibold">Change a grant</h2>
          <p className="text-kumo-subtle">Edit <span className="font-mono text-sm">grants</span> in {name}’s <span className="font-mono text-sm">cloudflare.config.ts</span>, then <span className="font-mono text-sm">bun run deploy</span>.</p>
          <Code lang="typescript" code={`worker: poneglyph({\n  name: "${name}",\n  entrypoint,\n  grants: {\n${grants.map((g) => `    ${JSON.stringify(g.client)}: { ${JSON.stringify(g.graph)}: ${JSON.stringify(g.permissions).replace(/","/g, '", "')} },`).join("\n")}\n  },\n})`} />
        </section>
      </Page>
    </WithAside>
  );
}
