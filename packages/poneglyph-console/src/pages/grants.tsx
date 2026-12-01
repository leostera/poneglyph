import { Badge, CodeBlock, LayerCard, Link, Table } from "@cloudflare/kumo";
import { grants, graphs, instance } from "../data.ts";
import { graphPath } from "../router.ts";
import { DOCS, PageTitle, RailRow, RailSection, WithRail } from "../ui.tsx";

export function GrantsPage() {
  return (
    <WithRail
      rail={
        <>
          <RailSection title="How grants work">
            <RailRow label="Who">An app’s <span className="font-mono text-sm">clientId</span></RailRow>
            <RailRow label="Exact graph">wins over <span className="font-mono text-sm">"*"</span></RailRow>
            <RailRow label="Write">needs read</RailRow>
            <RailRow label="No grant">every call denied</RailRow>
          </RailSection>
          <p className="text-sm text-kumo-subtle">
            Grants are part of this instance’s config, so changing one is a deploy. It takes effect as soon as the deploy is live.
          </p>
        </>
      }
    >
      <PageTitle
        title="Grants"
        docs={DOCS}
        description="Which apps may read and write which graphs. An app names itself with the clientId in its binding."
      />
      <LayerCard className="overflow-hidden p-0">
        <Table>
          <Table.Header>
            <Table.Row>
              <Table.Head>App</Table.Head>
              <Table.Head>Graph</Table.Head>
              <Table.Head>Access</Table.Head>
            </Table.Row>
          </Table.Header>
          <Table.Body>
            {grants.map((g) => (
              <Table.Row key={`${g.client}:${g.graph}`}>
                <Table.Cell className="font-mono text-sm">{g.client}</Table.Cell>
                <Table.Cell>
                  {g.graph === "*" ? <span className="text-kumo-subtle">Every graph ({graphs.length} today)</span>
                    : <Link href={graphPath(g.graph)}>{g.graph}</Link>}
                </Table.Cell>
                <Table.Cell>
                  <span className="inline-flex gap-1">
                    {g.permissions.map((p) => <Badge key={p} variant={p === "write" ? "orange" : "blue"}>{p}</Badge>)}
                  </span>
                </Table.Cell>
              </Table.Row>
            ))}
          </Table.Body>
        </Table>
      </LayerCard>
      <section className="flex flex-col gap-2">
        <h2 className="text-base font-semibold">Change a grant</h2>
        <p className="text-kumo-subtle">Edit <span className="font-mono text-sm">grants</span> in {instance.name}’s <span className="font-mono text-sm">cloudflare.config.ts</span>, then <span className="font-mono text-sm">bun run deploy</span>.</p>
        <CodeBlock lang="ts" code={`worker: poneglyph({\n  name: "${instance.name}",\n  entrypoint,\n  grants: {\n${grants.map((g) => `    ${JSON.stringify(g.client)}: { ${JSON.stringify(g.graph)}: ${JSON.stringify(g.permissions)} },`).join("\n")}\n  },\n})`} />
      </section>
    </WithRail>
  );
}
