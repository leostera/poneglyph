import { Badge, Breadcrumbs, InlineCopyText, LayerCard, Link, Table } from "@cloudflare/kumo";
import { GraphIcon } from "@phosphor-icons/react";
import { entity as findEntity, factsAbout, factsReferencing, label, type Fact } from "../data.ts";
import { decodeTitle, shortSource } from "../format.ts";
import { graphPath } from "../router.ts";
import { EntityLink, RailRow, RailSection, Value, WithRail } from "../ui.tsx";

export function EntityPage({ graphId, entityId }: { graphId: string; entityId: string }) {
  const e = findEntity(entityId);
  const facts = factsAbout(entityId);
  const incoming = factsReferencing(entityId);
  const name = e?.name ?? label(entityId) ?? (entityId.startsWith("wiki:onepiece:page:") ? decodeTitle(entityId) : entityId);
  const byField = group(facts);
  const sourcePage = facts.find((f) => f.field === "onepiece:source_page");

  return (
    <div className="flex min-h-full flex-col">
      <div className="flex flex-col gap-3 px-8 pt-5 pb-1">
        <Breadcrumbs>
          <Breadcrumbs.Link href="/graphs" icon={<GraphIcon size={16} />}>Graphs</Breadcrumbs.Link>
          <Breadcrumbs.Separator />
          <Breadcrumbs.Link href={graphPath(graphId)}>{graphId}</Breadcrumbs.Link>
          <Breadcrumbs.Separator />
          <Breadcrumbs.Link href={graphPath(graphId, "entities")}>Entities</Breadcrumbs.Link>
          <Breadcrumbs.Separator />
          <Breadcrumbs.Current>{name}</Breadcrumbs.Current>
        </Breadcrumbs>
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="font-heading text-2xl font-semibold tracking-[-0.01em]">{name}</h1>
          {e && <Badge variant="secondary">{e.kind}</Badge>}
        </div>
        <InlineCopyText labels={{ copyAction: "Copy entity id", copied: "Entity id copied" }}>{entityId}</InlineCopyText>
      </div>

      <WithRail
        rail={
          <>
            <RailSection title="Entity">
              <RailRow label="Facts">{facts.length}</RailRow>
              <RailRow label="Fields">{byField.length}</RailRow>
              <RailRow label="Referenced by" hint="Facts on other entities whose value is this entity.">{incoming.length}</RailRow>
              <RailRow label="Sources">{new Set(facts.map((f) => f.source)).size}</RailRow>
            </RailSection>
            {sourcePage && (
              <RailSection title="Wiki page">
                <RailRow label="Page"><EntityLink graph={graphId} id={String(sourcePage.value.value)} /></RailRow>
              </RailSection>
            )}
          </>
        }
      >
        <section className="flex flex-col gap-3">
          <h2 className="text-base font-semibold">Facts</h2>
          {facts.length === 0 ? (
            <LayerCard className="px-4 py-8 text-center text-kumo-subtle">The draft has no facts about this entity; the console API reads them from the index.</LayerCard>
          ) : (
            <LayerCard className="overflow-hidden p-0">
              <Table>
                <Table.Header variant="compact">
                  <Table.Row>
                    <Table.Head className="w-[32%]">Field</Table.Head>
                    <Table.Head>Value</Table.Head>
                    <Table.Head className="w-[26%]">Source</Table.Head>
                  </Table.Row>
                </Table.Header>
                <Table.Body>
                  {byField.map(([field, fs]) => (
                    <Table.Row key={field}>
                      <Table.Cell className="align-top font-mono text-sm">{field}</Table.Cell>
                      <Table.Cell>
                        {fs.length === 1 ? <Value graph={graphId} value={fs[0]!.value} /> : (
                          <ul className="flex flex-wrap gap-x-1.5 gap-y-1">
                            {fs.map((f, i) => (
                              <li key={i} className="after:text-kumo-subtle after:content-[','] last:after:content-['']"><Value graph={graphId} value={f.value} /></li>
                            ))}
                          </ul>
                        )}
                      </Table.Cell>
                      <Table.Cell className="align-top">
                        <span className="block truncate font-mono text-xs text-kumo-subtle" title={[...new Set(fs.map((f) => f.source))].join("\n")}>
                          {shortSource(fs[0]!.source)}{new Set(fs.map((f) => f.source)).size > 1 ? ` +${new Set(fs.map((f) => f.source)).size - 1}` : ""}
                        </span>
                      </Table.Cell>
                    </Table.Row>
                  ))}
                </Table.Body>
              </Table>
            </LayerCard>
          )}
        </section>

        <section className="flex flex-col gap-3">
          <h2 className="text-base font-semibold">Referenced by <span className="font-normal text-kumo-subtle">{incoming.length}</span></h2>
          {incoming.length === 0 ? (
            <LayerCard className="px-4 py-6 text-center text-kumo-subtle">No other entity points at this one.</LayerCard>
          ) : (
            <LayerCard className="overflow-hidden p-0">
              <Table>
                <Table.Header variant="compact">
                  <Table.Row>
                    <Table.Head>Entity</Table.Head>
                    <Table.Head>Through</Table.Head>
                  </Table.Row>
                </Table.Header>
                <Table.Body>
                  {[...incoming].sort((a, b) => a.field.localeCompare(b.field) || (label(a.entity) ?? a.entity).localeCompare(label(b.entity) ?? b.entity)).map((f, i) => (
                    <Table.Row key={i}>
                      <Table.Cell><EntityLink graph={graphId} id={f.entity} /></Table.Cell>
                      <Table.Cell className="font-mono text-sm text-kumo-subtle">{f.field}</Table.Cell>
                    </Table.Row>
                  ))}
                </Table.Body>
              </Table>
            </LayerCard>
          )}
          <p className="text-sm text-kumo-subtle">
            Every row links to the entity it names. <Link href={graphPath(graphId, "query")}>Ask a question</Link> that follows these references further.
          </p>
        </section>
      </WithRail>
    </div>
  );
}

function group(facts: readonly Fact[]): [string, Fact[]][] {
  const order = ["onepiece:name", "onepiece:kind", "wiki:page:title"];
  const map = new Map<string, Fact[]>();
  for (const f of facts) map.set(f.field, [...(map.get(f.field) ?? []), f]);
  return [...map].sort(([a], [b]) => {
    const x = order.indexOf(a), y = order.indexOf(b);
    return (x < 0 ? 99 : x) - (y < 0 ? 99 : y) || a.localeCompare(b);
  });
}
