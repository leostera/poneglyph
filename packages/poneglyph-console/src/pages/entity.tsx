import { Badge, Breadcrumbs, LayerCard, Link, SkeletonLine, Table } from "@cloudflare/kumo";
import { GraphIcon } from "@phosphor-icons/react";
import { graphUrl, idOf, textOf, useResource, useSchema, type EntityFacts, type Value as FactValue } from "../api.ts";
import { typeFields } from "../../../poneglyph/src/domain/vocabulary.ts";
import { whole } from "../format.ts";
import { AsideSection, CopyButton, Crumbs, Figure, Figures, Page, WithAside } from "../layout.tsx";
import { graphPath } from "../router.ts";
import { EntityLink, LoadingRows, Problem, Value, predicate } from "../ui.tsx";
import { GraphTabs, nameField } from "./graph.tsx";
import { indexOf, termPath, type TermIndex } from "./schema.tsx";

export function EntityPage({ graphId, entityId }: { graphId: string; entityId: string }) {
  const entity = useResource<EntityFacts>(graphUrl(graphId, "entities", entityId), 5_000);
  const facts = entity.data?.facts ?? [];
  const incoming = entity.data?.referencedBy ?? [];
  const names = entity.data?.names ?? {};
  const byField = group(facts);
  const named = nameField(byField.map(([field]) => field));
  const name = named === undefined ? undefined : textOf(byField.find(([field]) => field === named)?.[1][0]?.value);
  const schema = useSchema(graphId);
  const index = indexOf(schema.data?.terms ?? []);
  // Its classes, by the graph's type fields; without any, a field that reads as a kind.
  const types = new Set(typeFields(schema.data?.terms ?? []));
  const declared = facts.filter((f) => types.has(f.field)).flatMap((f) => idOf(f.value) ?? []);
  const guessed = idOf(byField.find(([field]) => /(^|[:/._-])(kind|type)$/i.test(field))?.[1][0]?.value);
  const classes = declared.length > 0 ? [...new Set(declared)] : guessed === undefined ? [] : [guessed];
  const firstField = byField[0]?.[0];
  const ask = firstField && predicate(firstField) ? `${predicate(firstField)}(${JSON.stringify(entityId)}, Value)` : undefined;

  return (
    <>
      <Crumbs>
        <Breadcrumbs>
          <Breadcrumbs.Link href="/graphs" icon={<GraphIcon size={16} />}>Graphs</Breadcrumbs.Link>
          <Breadcrumbs.Separator />
          <Breadcrumbs.Link href={graphPath(graphId)}>{graphId}</Breadcrumbs.Link>
          <Breadcrumbs.Separator />
          <Breadcrumbs.Link href={graphPath(graphId, "entities")}>Entities</Breadcrumbs.Link>
          <Breadcrumbs.Separator />
          <Breadcrumbs.Current>{name ?? entityId}</Breadcrumbs.Current>
        </Breadcrumbs>
        <CopyButton text={entityId} label="Copy entity id" />
      </Crumbs>
      <GraphTabs graphId={graphId} tab="entities" />

      <WithAside
        aside={
          <AsideSection>
            <Figures title="Entity">
              <Figure label="Facts">{entity.data ? whole(facts.length) : "…"}</Figure>
              <Figure label="Fields">{entity.data ? whole(byField.length) : "…"}</Figure>
              <Figure label="Referenced by" hint="Facts on other entities whose value is this entity.">{entity.data ? whole(incoming.length) : "…"}</Figure>
              <Figure label="Read at" hint="The index watermark the facts were read at.">
                <span className="font-mono text-sm font-normal">{entity.data?.watermark ?? "…"}</span>
              </Figure>
            </Figures>
            {ask && <p className="text-sm text-kumo-subtle"><Link href={graphPath(graphId, "query") + `?q=${encodeURIComponent(ask)}`}>Query from this entity</Link></p>}
          </AsideSection>
        }
      >
        <Page beside>
          <header className="grid min-w-0 gap-2">
            <div className="flex flex-wrap items-center gap-2">
              {entity.data === undefined && !entity.error ? <SkeletonLine minWidth={30} maxWidth={45} /> : (
                <h1 className="text-[20px] leading-7 font-semibold text-kumo-default">{name ?? entityId}</h1>
              )}
              {classes.map((c) => (
                <a key={c} href={termPath(graphId, c)} title={c} className="no-underline"><Badge variant="secondary">{index.get(c)?.label ?? c.replace(/^.*[:/]/, "")}</Badge></a>
              ))}
            </div>
            {name && <span className="truncate font-mono text-sm text-kumo-subtle" title={entityId}>{entityId}</span>}
          </header>
          {entity.error && <Problem error={entity.error} onRetry={entity.reload} />}
          {entity.data?.truncated && <p className="text-sm text-kumo-subtle">Some fields hold more facts than a page shows: these are the first 500 of each. Query the field for all of them.</p>}

          <section className="flex flex-col gap-3">
            <h2 className="text-base font-semibold">Facts</h2>
            {entity.data && facts.length === 0 ? (
              <LayerCard className="px-4 py-8 text-center text-kumo-subtle">No active facts are about this entity.</LayerCard>
            ) : (
              <LayerCard className="overflow-clip p-0">
                <Table>
                  <Table.Header variant="compact">
                    <Table.Row>
                      <Table.Head className="w-[36%]">Field</Table.Head>
                      <Table.Head>Value</Table.Head>
                    </Table.Row>
                  </Table.Header>
                  <Table.Body>
                    {entity.data === undefined && <LoadingRows columns={2} rows={6} />}
                    {byField.map(([field, values]) => (
                      <Table.Row key={field}>
                        <Table.Cell className="align-top"><FieldName graph={graphId} field={field} index={index} /></Table.Cell>
                        <Table.Cell className="align-top">
                          {values.length === 1 && values[0] !== undefined ? <Value graph={graphId} value={values[0].value} names={names} /> : (
                            <ul className="flex flex-wrap gap-x-1.5 gap-y-1">
                              {values.map((f, i) => (
                                <li key={i} className="after:text-kumo-subtle after:content-[','] last:after:content-['']"><Value graph={graphId} value={f.value} names={names} /></li>
                              ))}
                            </ul>
                          )}
                        </Table.Cell>
                      </Table.Row>
                    ))}
                  </Table.Body>
                </Table>
              </LayerCard>
            )}
          </section>

          <section className="flex flex-col gap-3">
            <h2 className="text-base font-semibold">Referenced by <span className="font-normal text-kumo-subtle">{entity.data ? whole(incoming.length) : ""}</span></h2>
            {entity.data && incoming.length === 0 ? (
              <LayerCard className="px-4 py-6 text-center text-kumo-subtle">No other entity points at this one.</LayerCard>
            ) : (
              <LayerCard className="overflow-clip p-0">
                <Table>
                  <Table.Header variant="compact">
                    <Table.Row>
                      <Table.Head>Entity</Table.Head>
                      <Table.Head>Through</Table.Head>
                    </Table.Row>
                  </Table.Header>
                  <Table.Body>
                    {entity.data === undefined && <LoadingRows columns={2} rows={3} />}
                    {[...incoming].sort((a, b) => a.field.localeCompare(b.field) || (names[a.entity] ?? a.entity).localeCompare(names[b.entity] ?? b.entity)).map((f, i) => (
                      <Table.Row key={i}>
                        <Table.Cell><EntityLink graph={graphId} id={f.entity}>{names[f.entity]}</EntityLink></Table.Cell>
                        <Table.Cell><FieldName graph={graphId} field={f.field} index={index} /></Table.Cell>
                      </Table.Row>
                    ))}
                  </Table.Body>
                </Table>
              </LayerCard>
            )}
          </section>
        </Page>
      </WithAside>
    </>
  );
}

/** A field, linking to its definition: by its label when the schema declares one. */
function FieldName({ graph, field, index }: { graph: string; field: string; index: TermIndex }) {
  const label = index.get(field)?.label;
  return (
    <a href={termPath(graph, field)} title={field} className="grid min-w-0 text-inherit no-underline hover:underline">
      {label ? <><span>{label}</span><span className="truncate font-mono text-xs text-kumo-subtle">{field}</span></> : <span className="truncate font-mono text-sm">{field}</span>}
    </a>
  );
}

type FieldFacts = readonly Readonly<{ field: string; value: FactValue }>[];

/** Facts by field: names and kinds first, then the rest in order. */
function group(facts: FieldFacts): [string, Readonly<{ field: string; value: FactValue }>[]][] {
  const rank = (field: string): number => (/(^|[:/._-])(name|title)$/i.test(field) ? 0 : /(^|[:/._-])(kind|type)$/i.test(field) ? 1 : 2);
  const map = new Map<string, Readonly<{ field: string; value: FactValue }>[]>();
  for (const f of facts) map.set(f.field, [...(map.get(f.field) ?? []), f]);
  return [...map].sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b));
}
