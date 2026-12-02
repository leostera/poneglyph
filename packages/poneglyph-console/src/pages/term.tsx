import { Badge, Breadcrumbs, LayerCard, Link, SkeletonLine, Table } from "@cloudflare/kumo";
import { CheckCircleIcon, GraphIcon, WarningIcon } from "@phosphor-icons/react";
import type { ReactNode } from "react";
import { graphUrl, useResource, useSchema, type Fit, type Repeats, type SchemaTerm, type TermUsage } from "../api.ts";
import { whole } from "../format.ts";
import { AsideSection, CopyButton, Crumbs, Figure, Figures, Page, TableCard, WithAside } from "../layout.tsx";
import { graphPath } from "../router.ts";
import { Code, EntityLink, LoadingRows, Problem, Value, predicate } from "../ui.tsx";
import { above, below, SCHEMA, typeFields } from "../../../poneglyph/src/domain/vocabulary.ts";
import { GraphTabs } from "./graph.tsx";
import { classTree, indexOf, KIND_NAME, ObservedTags, TermLink, TermLinks, TermName, TermStatus, termPath, type TermIndex } from "./schema.tsx";

type Props = Readonly<{ graph: string; term: SchemaTerm; terms: readonly SchemaTerm[]; index: TermIndex; usage: TermUsage | undefined }>;

export function TermPage({ graphId, termId }: { graphId: string; termId: string }) {
  const schema = useSchema(graphId);
  const usage = useResource<TermUsage>(graphUrl(graphId, "schema", termId), 30_000);
  const terms = schema.data?.terms ?? [];
  const index = indexOf(terms);
  const term = index.get(termId);
  const name = term?.label ?? termId;
  const props = term === undefined ? null : { graph: graphId, term, terms, index, usage: usage.data };
  return (
    <>
      <Crumbs>
        <Breadcrumbs>
          <Breadcrumbs.Link href="/graphs" icon={<GraphIcon size={16} />}>Graphs</Breadcrumbs.Link>
          <Breadcrumbs.Separator />
          <Breadcrumbs.Link href={graphPath(graphId)}>{graphId}</Breadcrumbs.Link>
          <Breadcrumbs.Separator />
          <Breadcrumbs.Link href={graphPath(graphId, "schema")}>Schema</Breadcrumbs.Link>
          <Breadcrumbs.Separator />
          <Breadcrumbs.Current>{name}</Breadcrumbs.Current>
        </Breadcrumbs>
        <CopyButton text={termId} label="Copy the term's id" />
      </Crumbs>
      <GraphTabs graphId={graphId} tab="schema" />
      <WithAside aside={<TermAside graphId={graphId} termId={termId} props={props} watermark={schema.data?.watermark} />}>
        <Page beside>
          <header className="grid min-w-0 gap-2">
            <div className="flex flex-wrap items-center gap-2">
              {schema.data === undefined && !schema.error ? <SkeletonLine minWidth={30} maxWidth={45} /> : (
                <h1 className={term?.label ? "text-[20px] leading-7 font-semibold text-kumo-default" : "font-mono text-lg font-semibold text-kumo-default"}>{name}</h1>
              )}
              {term && <Badge variant="secondary">{KIND_NAME[term.kind]}</Badge>}
              {term && <TermStatus term={term} />}
            </div>
            {term?.label && <span className="truncate font-mono text-sm text-kumo-subtle" title={termId}>{termId}</span>}
            {term?.doc && <p className="max-w-[75ch] text-pretty">{term.doc}</p>}
          </header>
          {schema.error && <Problem error={schema.error} onRetry={schema.reload} />}
          {usage.error && <Problem error={usage.error} onRetry={usage.reload} title="The instance could not read what this term holds" />}
          {schema.data && term === undefined && (
            <LayerCard className="px-4 py-8 text-center text-kumo-subtle">The graph's schema does not mention <span className="font-mono text-sm">{termId}</span>, and no fact uses it as a field.</LayerCard>
          )}
          {props && !props.term.declared && <Declare {...props} />}
          {props?.term.kind === "class" && <ClassDetail {...props} />}
          {props?.term.kind === "field" && <FieldDetail {...props} />}
          {props?.term.kind === "value" && <ValueDetail {...props} />}
        </Page>
      </WithAside>
    </>
  );
}

function TermAside({ graphId, termId, props, watermark }: { graphId: string; termId: string; props: Props | null; watermark: number | undefined }) {
  const term = props?.term;
  const usage = props?.usage;
  const count = usage ? `${whole(usage.count)}${usage.truncated ? "+" : ""}` : "…";
  const p = predicate(termId);
  return (
    <AsideSection>
      <Figures title={term ? KIND_NAME[term.kind] : "Term"}>
        <Figure label="Declared">{term === undefined ? "…" : term.builtIn ? "By Poneglyph" : term.declared ? "Yes" : "No"}</Figure>
        {term?.kind === "class" && <Figure label="Instances" hint="Entities that name this class, or a class below it, in a type field: Type, or a subfield of it.">{count}</Figure>}
        {term?.kind === "class" && usage && usage.count > usage.direct && <Figure label="Directly">{whole(usage.direct)}</Figure>}
        {term?.kind === "class" && props !== null && <Figure label="Subclasses">{whole(props.terms.filter((t) => t.subclassOf.includes(termId)).length)}</Figure>}
        {term?.kind === "field" && <Figure label="Active facts">{count}</Figure>}
        {term?.kind === "value" && props !== null && <Figure label="Fields with this range">{whole(props.terms.filter((t) => t.range.includes(termId)).length)}</Figure>}
        <Figure label="Read at" hint="The index watermark the schema was read at."><span className="font-mono text-sm font-normal">{watermark ?? "…"}</span></Figure>
      </Figures>
      {term?.kind === "field" && p && (
        <p className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
          <Link href={graphPath(graphId, "query") + `?q=${encodeURIComponent(`${p}(Entity, Value)`)}`}>Query this field</Link>
          <Link href={graphPath(graphId, "entities") + `?field=${encodeURIComponent(termId)}`}>Browse its values</Link>
        </p>
      )}
    </AsideSection>
  );
}

function Definitions({ children }: { children: ReactNode }) {
  return (
    <section className="flex flex-col gap-3">
      <h2 className="text-base font-semibold">Definition</h2>
      <LayerCard className="p-0">
        <dl className="divide-y divide-kumo-line">{children}</dl>
      </LayerCard>
    </section>
  );
}

/** One declaration, with the schema:* field that states it. */
function Row({ graph, label, field, children }: { graph: string; label: string; field?: string; children: ReactNode }) {
  return (
    <div className="grid gap-1 px-4 py-3 sm:grid-cols-[250px_minmax(0,1fr)] sm:gap-4">
      <dt className="grid min-w-0 content-start">
        <span>{label}</span>
        {field && <a href={termPath(graph, field)} title="The field that declares it" className="w-fit max-w-full truncate font-mono text-xs text-kumo-subtle no-underline hover:underline">{field}</a>}
      </dt>
      <dd className="min-w-0 self-center">{children}</dd>
    </div>
  );
}

const None = () => <span className="text-kumo-subtle">—</span>;

function Flag({ on, yes, no }: { on: boolean; yes: string; no: string }) {
  return on ? <span><span className="font-medium">Yes.</span> {yes}</span> : <span className="text-kumo-subtle">No. {no}</span>;
}

function ClassDetail({ graph, term, terms, index, usage }: Props) {
  const lineage = new Set(above(terms, term.id, (t) => t.subclassOf));
  const subclasses = terms.filter((t) => t.subclassOf.includes(term.id)).map((t) => t.id);
  const fields = terms.filter((t) => t.kind === "field" && !t.builtIn && t.domain.some((d) => lineage.has(d)));
  const pointing = terms.filter((t) => t.kind === "field" && !t.builtIn && t.range.some((r) => lineage.has(r)));
  return (
    <>
      <Definitions>
        <Row graph={graph} label="Label" field={SCHEMA.label}>{term.label ?? <None />}</Row>
        <Row graph={graph} label="Doc" field={SCHEMA.doc}>{term.doc ?? <None />}</Row>
        <Row graph={graph} label="Subclass of" field={SCHEMA.subclassOf}><TermLinks graph={graph} ids={term.subclassOf} index={index} /></Row>
        <Row graph={graph} label="Subclasses"><TermLinks graph={graph} ids={subclasses} index={index} /></Row>
        {term.rdf && <Row graph={graph} label="In RDF Schema and OWL"><code className="font-mono text-sm">{term.rdf}</code></Row>}
      </Definitions>
      <Hierarchy graph={graph} term={term} terms={terms} index={index} />
      <FieldTable graph={graph} index={index} title="Fields" note="Fields whose domain is this class or a class above it." rows={fields} column="range" lineage={lineage} self={term.id} />
      <FieldTable graph={graph} index={index} title="Pointed at by" note="Fields whose range is this class or a class above it: their values can be its instances." rows={pointing} column="domain" lineage={lineage} self={term.id} />
      {!term.builtIn && <Instances graph={graph} term={term} terms={terms} index={index} usage={usage} />}
    </>
  );
}

const FAMILY_ROWS = 40;

/** The class among its kin: the whole tree it is in, from the class at its top; for a big tree, its line above and every class below it. */
function Hierarchy({ graph, term, terms, index }: Omit<Props, "usage">) {
  const chain: string[] = [];
  for (let at: SchemaTerm | undefined = term; at?.subclassOf[0] !== undefined && !chain.includes(at.subclassOf[0]) && at.subclassOf[0] !== term.id;) {
    chain.unshift(at.subclassOf[0]);
    at = index.get(at.subclassOf[0]);
  }
  const tree = (top: string) => classTree(below(terms, top, (t) => t.subclassOf).map((id) => index.get(id)).filter((t): t is SchemaTerm => t !== undefined && t.kind === "class"));
  const family = tree(chain[0] ?? term.id);
  const rows = family.length <= FAMILY_ROWS
    ? family.map((r) => ({ id: r.term.id, depth: r.depth }))
    : [...chain.map((id, depth) => ({ id, depth })), ...tree(term.id).map((r) => ({ id: r.term.id, depth: chain.length + r.depth }))];
  return (
    <section className="flex flex-col gap-3">
      <h2 className="text-base font-semibold">Hierarchy</h2>
      <LayerCard className="px-4 py-3">
        <ul className="flex flex-col gap-1.5">
          {rows.map(({ id, depth }) => (
            <li key={id} className="flex items-center gap-2" style={{ paddingLeft: `${Math.max(0, depth - 1) * 22}px` }}>
              {depth > 0 && <span aria-hidden className="-mt-2 h-3 w-3.5 shrink-0 rounded-bl-sm border-b border-l border-kumo-line" />}
              {id === term.id ? <span className="font-semibold"><TermName term={term} id={id} /></span> : <TermLink graph={graph} id={id} index={index} />}
              {id === term.id && <span className="text-sm text-kumo-subtle">this class</span>}
            </li>
          ))}
        </ul>
      </LayerCard>
    </section>
  );
}

function FieldTable({ graph, index, title, note, rows, column, lineage, self }: {
  graph: string; index: TermIndex; title: string; note: string; rows: readonly SchemaTerm[]; column: "range" | "domain"; lineage: ReadonlySet<string>; self: string;
}) {
  const from = (t: SchemaTerm): string | undefined => (column === "range" ? t.domain : t.range).find((c) => lineage.has(c));
  return (
    <section className="flex flex-col gap-3">
      <div className="flex flex-wrap items-baseline gap-x-3">
        <h2 className="text-base font-semibold">{title} <span className="font-normal text-kumo-subtle tabular-nums">{whole(rows.length)}</span></h2>
        <p className="text-sm text-kumo-subtle">{note}</p>
      </div>
      <TableCard>
        <Table>
          <Table.Header variant="compact">
            <Table.Row>
              <Table.Head className="w-[34%]">Field</Table.Head>
              <Table.Head>{column === "range" ? "Range" : "Domain"}</Table.Head>
              <Table.Head>{column === "range" ? "Declared on" : "Its range"}</Table.Head>
            </Table.Row>
          </Table.Header>
          <Table.Body>
            {rows.map((t) => {
              const via = from(t);
              return (
                <Table.Row key={t.id}>
                  <Table.Cell><TermLink graph={graph} id={t.id} index={index} /></Table.Cell>
                  <Table.Cell><TermLinks graph={graph} ids={column === "range" ? t.range : t.domain} index={index} /></Table.Cell>
                  <Table.Cell className="text-kumo-subtle">{via === undefined ? <None /> : via === self ? "This class" : column === "range" ? <>Inherited from <TermLink graph={graph} id={via} index={index} /></> : <><TermLink graph={graph} id={via} index={index} />, a class above it</>}</Table.Cell>
                </Table.Row>
              );
            })}
            {rows.length === 0 && (
              <Table.Row><Table.Cell colSpan={3} className="py-5 text-center text-kumo-subtle">None declared.</Table.Cell></Table.Row>
            )}
          </Table.Body>
        </Table>
      </TableCard>
    </section>
  );
}

function Instances({ graph, term, terms, usage }: Props) {
  const types = typeFields(terms).filter((f) => (terms.find((t) => t.id === f)?.observed.length ?? 0) > 0);
  const p = types[0] === undefined ? null : predicate(types[0]);
  const names = usage?.names ?? {};
  return (
    <section className="flex flex-col gap-3">
      <div className="flex flex-wrap items-baseline gap-x-3">
        <h2 className="text-base font-semibold">Instances <span className="font-normal text-kumo-subtle tabular-nums">{usage ? `${whole(usage.count)}${usage.truncated ? "+" : ""}` : ""}</span></h2>
        <p className="text-sm text-kumo-subtle">
          {types.length === 0 ? "No field of this graph names classes yet: declare one a subfield of Type." : <>Entities that name it, or a class below it, in {types.map((f, i) => <span key={f}>{i > 0 && " or "}<span className="font-mono">{f}</span></span>)}.</>}
          {usage && usage.count > usage.direct && <> {whole(usage.direct)} name it directly.</>}
          {p && <> <Link href={graphPath(graph, "query") + `?q=${encodeURIComponent(`${p}(Entity, ${JSON.stringify(term.id)})`)}`}>Query them</Link></>}
        </p>
      </div>
      {types.length > 0 && (
        <TableCard>
          <Table>
            <Table.Header variant="compact">
              <Table.Row>
                <Table.Head className="w-[40%]">Name</Table.Head>
                <Table.Head>ID</Table.Head>
              </Table.Row>
            </Table.Header>
            <Table.Body>
              {usage === undefined && <LoadingRows columns={2} rows={5} />}
              {usage?.sample.map(({ entity }) => (
                <Table.Row key={entity}>
                  <Table.Cell>{names[entity] ? <EntityLink graph={graph} id={entity}>{names[entity]}</EntityLink> : <span className="text-kumo-subtle">No name</span>}</Table.Cell>
                  <Table.Cell><EntityLink graph={graph} id={entity} /></Table.Cell>
                </Table.Row>
              ))}
              {usage && usage.count === 0 && <Table.Row><Table.Cell colSpan={2} className="py-5 text-center text-kumo-subtle">No entity names this class.</Table.Cell></Table.Row>}
            </Table.Body>
          </Table>
          {usage && usage.count > usage.sample.length && <div className="border-t border-kumo-line px-4 py-2.5 text-sm text-kumo-subtle">The first {whole(usage.sample.length)} by name, of {whole(usage.count)}{usage.truncated ? "+" : ""}.</div>}
        </TableCard>
      )}
    </section>
  );
}

function FieldDetail({ graph, term, terms, index, usage }: Props) {
  const subfields = terms.filter((t) => t.subfieldOf.includes(term.id)).map((t) => t.id);
  const toValues = term.range.length > 0 && term.range.every((r) => index.get(r)?.kind === "value");
  return (
    <>
      <Definitions>
        <Row graph={graph} label="Label" field={SCHEMA.label}>{term.label ?? <None />}</Row>
        <Row graph={graph} label="Doc" field={SCHEMA.doc}>{term.doc ?? <None />}</Row>
        <Row graph={graph} label="Domain" field={SCHEMA.domain}><TermLinks graph={graph} ids={term.domain} index={index} /></Row>
        <Row graph={graph} label="Range" field={SCHEMA.range}>
          <span className="inline-flex flex-wrap items-center gap-x-3 gap-y-1">
            <TermLinks graph={graph} ids={term.range} index={index} />
            {term.range.length > 0 && <span className="text-sm text-kumo-subtle">{toValues ? "Its facts hold values." : "Its facts point at entities."}</span>}
          </span>
        </Row>
        <Row graph={graph} label="Values in use"><ObservedTags term={term} index={index} /></Row>
        <Row graph={graph} label="Functional" field={SCHEMA.functional}><Flag on={term.functional} yes="An entity has at most one value." no="An entity can have several values." /></Row>
        <Row graph={graph} label="Inverse functional" field={SCHEMA.inverseFunctional}><Flag on={term.inverseFunctional} yes="A value belongs to one entity at most, so it identifies it." no="Entities can share a value." /></Row>
        <Row graph={graph} label="Transitive" field={SCHEMA.transitive}><Flag on={term.transitive} yes="A to B and B to C mean A to C." no="A to B and B to C say nothing of A to C." /></Row>
        <Row graph={graph} label="Symmetric" field={SCHEMA.symmetric}><Flag on={term.symmetric} yes="A to B means B to A." no="A to B says nothing of B to A." /></Row>
        <Row graph={graph} label="Inverse of" field={SCHEMA.inverseOf}><TermLinks graph={graph} ids={term.inverseOf} index={index} /></Row>
        <Row graph={graph} label="Subfield of" field={SCHEMA.subfieldOf}><TermLinks graph={graph} ids={term.subfieldOf} index={index} /></Row>
        <Row graph={graph} label="Subfields"><TermLinks graph={graph} ids={subfields} index={index} /></Row>
        {term.rdf && <Row graph={graph} label="In RDF Schema and OWL"><code className="font-mono text-sm">{term.rdf}</code></Row>}
      </Definitions>
      {term.observed.length > 0 && <Fits graph={graph} term={term} terms={terms} index={index} usage={usage} />}
      {term.observed.length > 0 && <Facts graph={graph} term={term} terms={terms} index={index} usage={usage} />}
    </>
  );
}

/** How the field's facts fit what its schema declares. */
function Fits({ graph, term, index, usage }: Props) {
  const rows: ReactNode[] = [];
  const names = usage?.names ?? {};
  // A range of value types is about what the facts hold; a range of classes, about what they point at.
  const holds = term.range.length > 0 && term.range.every((id) => index.get(id)?.kind === "value");
  if (usage?.domainFit) rows.push(<FitRow key="domain" graph={graph} label="Domain" fit={usage.domainFit} classes={term.domain} index={index} names={names} verb={["is about", "are about"]} show="entity" />);
  if (usage?.rangeFit) rows.push(<FitRow key="range" graph={graph} label="Range" fit={usage.rangeFit} classes={term.range} index={index} names={names} verb={holds ? ["holds", "hold"] : ["points at", "point at"]} show="value" />);
  if (usage?.repeated) rows.push(<RepeatRow key="functional" graph={graph} label="Functional" repeats={usage.repeated} ok="Every entity has one value at most." bad={(n) => `${whole(n)} ${n === 1 ? "entity has" : "entities have"} more than one value`} show={(e) => <EntityLink graph={graph} id={e}>{names[e]}</EntityLink>} />);
  if (usage?.shared) rows.push(<RepeatRow key="inverse" graph={graph} label="Inverse functional" repeats={usage.shared} ok="No two entities share a value." bad={(n) => `${whole(n)} ${n === 1 ? "value is" : "values are"} held by more than one entity`} show={(v) => <Value graph={graph} value={v} names={names} />} />);
  if (usage === undefined || rows.length === 0) return null;
  const checked = usage.domainFit?.checked ?? usage.rangeFit?.checked ?? usage.count;
  return (
    <section className="flex flex-col gap-3">
      <div className="flex flex-wrap items-baseline gap-x-3">
        <h2 className="text-base font-semibold">How the facts fit</h2>
        <p className="text-sm text-kumo-subtle">{usage.truncated ? `Checked the first ${whole(checked)} facts.` : `Checked all ${whole(checked)} facts.`} The classes come from the graph's type fields.</p>
      </div>
      <LayerCard className="p-0"><dl className="divide-y divide-kumo-line">{rows}</dl></LayerCard>
    </section>
  );
}

function Verdict({ ok, children }: { ok: boolean; children: ReactNode }) {
  return (
    <span className="flex items-start gap-2">
      {ok ? <CheckCircleIcon size={16} weight="fill" className="mt-0.5 shrink-0 text-kumo-success" /> : <WarningIcon size={16} weight="fill" className="mt-0.5 shrink-0 text-kumo-warning" />}
      <span>{children}</span>
    </span>
  );
}

/** How facts fit a domain or a range. `show` is the end a misfit is shown by: its entity, or its value. */
function FitRow({ graph, label, fit, classes, index, names, verb, show }: {
  graph: string; label: string; fit: Fit; classes: readonly string[]; index: TermIndex; names: Readonly<Record<string, string>>; verb: readonly [string, string]; show: "entity" | "value";
}) {
  const named = classes.map((c, i) => <span key={c}>{i > 0 && " or "}<TermLink graph={graph} id={c} index={index} /></span>);
  const says = (n: number): string => (n === 1 ? verb[0] : verb[1]);
  const below = classes.some((c) => index.get(c)?.kind === "class") ? ", or a class below it" : "";
  return (
    <Row graph={graph} label={label}>
      <div className="flex flex-col gap-1.5">
        <Verdict ok={fit.fits === fit.checked}>{whole(fit.fits)} of {whole(fit.checked)} facts {says(fit.fits)} a {named}{below}.</Verdict>
        {fit.outside.map((o) => (
          <span key={o.class} className="pl-6 text-sm">
            {whole(o.facts)} {says(o.facts)} a <TermLink graph={graph} id={o.class} index={index} /> instead, such as {o.sample.map((s, i) => (
              <span key={i}>{i > 0 && ", "}{show === "entity" ? <EntityLink graph={graph} id={s.entity}>{names[s.entity]}</EntityLink> : <Value graph={graph} value={s.value} names={names} />}</span>
            ))}.
          </span>
        ))}
        {fit.untyped > 0 && <span className="pl-6 text-sm">{whole(fit.untyped)} {says(fit.untyped)} {fit.untyped === 1 ? "an entity that names" : "entities that name"} no class.</span>}
      </div>
    </Row>
  );
}

function RepeatRow<T>({ graph, label, repeats, ok, bad, show }: {
  graph: string; label: string; repeats: Repeats<T>; ok: string; bad: (n: number) => string; show: (item: T) => ReactNode;
}) {
  return (
    <Row graph={graph} label={label}>
      <Verdict ok={repeats.count === 0}>
        {repeats.count === 0 ? ok : <>{bad(repeats.count)}, such as {repeats.sample.map((item, i) => <span key={i}>{i > 0 && ", "}{show(item)}</span>)}.</>}
      </Verdict>
    </Row>
  );
}

function Facts({ graph, term, usage }: Props) {
  const names = usage?.names ?? {};
  return (
    <section className="flex flex-col gap-3">
      <div className="flex flex-wrap items-baseline gap-x-3">
        <h2 className="text-base font-semibold">Facts <span className="font-normal text-kumo-subtle tabular-nums">{usage ? `${whole(usage.count)}${usage.truncated ? "+" : ""}` : ""}</span></h2>
        <p className="text-sm text-kumo-subtle"><Link href={graphPath(graph, "entities") + `?field=${encodeURIComponent(term.id)}`}>Browse them all</Link></p>
      </div>
      <TableCard>
        <Table>
          <Table.Header variant="compact">
            <Table.Row>
              <Table.Head className="w-[40%]">Entity</Table.Head>
              <Table.Head>Value</Table.Head>
            </Table.Row>
          </Table.Header>
          <Table.Body>
            {usage === undefined && <LoadingRows columns={2} rows={5} />}
            {usage?.sample.map((f, i) => (
              <Table.Row key={i}>
                <Table.Cell><EntityLink graph={graph} id={f.entity}>{names[f.entity]}</EntityLink></Table.Cell>
                <Table.Cell>{f.value && <Value graph={graph} value={f.value} names={names} />}</Table.Cell>
              </Table.Row>
            ))}
          </Table.Body>
        </Table>
        {usage && usage.count > usage.sample.length && <div className="border-t border-kumo-line px-4 py-2.5 text-sm text-kumo-subtle">The first {whole(usage.sample.length)} of {whole(usage.count)}{usage.truncated ? "+" : ""}.</div>}
      </TableCard>
    </section>
  );
}

function ValueDetail({ graph, term, terms, index }: Props) {
  const tag = term.id.slice("schema:value:".length);
  const fields = terms.filter((t) => t.kind === "field" && (t.range.includes(term.id) || t.observed.some((o) => o === tag)));
  return (
    <>
      <Definitions>
        <Row graph={graph} label="Label">{term.label ?? <None />}</Row>
        <Row graph={graph} label="Doc">{term.doc ?? <None />}</Row>
        {term.example && <Row graph={graph} label="As a fact holds it"><Code code={term.example} lang="json" /></Row>}
        {term.rdf && <Row graph={graph} label="In RDF Schema and OWL"><code className="font-mono text-sm">{term.rdf}</code></Row>}
      </Definitions>
      <section className="flex flex-col gap-3">
        <div className="flex flex-wrap items-baseline gap-x-3">
          <h2 className="text-base font-semibold">Fields <span className="font-normal text-kumo-subtle tabular-nums">{whole(fields.length)}</span></h2>
          <p className="text-sm text-kumo-subtle">Fields whose range is {term.label ?? tag}, or whose facts hold it.</p>
        </div>
        <TableCard>
          <Table>
            <Table.Header variant="compact">
              <Table.Row>
                <Table.Head className="w-[34%]">Field</Table.Head>
                <Table.Head>Range</Table.Head>
                <Table.Head>Values in use</Table.Head>
              </Table.Row>
            </Table.Header>
            <Table.Body>
              {fields.map((t) => (
                <Table.Row key={t.id}>
                  <Table.Cell><TermLink graph={graph} id={t.id} index={index} /></Table.Cell>
                  <Table.Cell><TermLinks graph={graph} ids={t.range} index={index} /></Table.Cell>
                  <Table.Cell><ObservedTags term={t} index={index} /></Table.Cell>
                </Table.Row>
              ))}
              {fields.length === 0 && <Table.Row><Table.Cell colSpan={3} className="py-5 text-center text-kumo-subtle">No field uses it.</Table.Cell></Table.Row>}
            </Table.Body>
          </Table>
        </TableCard>
      </section>
    </>
  );
}

/** For a term the facts use but the schema does not declare: the facts that would. */
function Declare({ graph, term }: Props) {
  const tail = term.id.split(/[:/]/).pop() ?? term.id;
  const label = (tail.charAt(0).toUpperCase() + tail.slice(1)).replace(/[_-]+/g, " ");
  const tag = term.observed[0];
  const range = tag === undefined ? null : tag === "reference" ? "SCHEMA.entity" : `valueType(${JSON.stringify(tag)})`;
  const kind = term.kind === "class" ? "SCHEMA.class" : "SCHEMA.field";
  const code = [
    `import { ${range?.startsWith("valueType") ? "SCHEMA, valueType" : "SCHEMA"} } from "@leostera/poneglyph";`,
    ``,
    `const source = ${JSON.stringify(`${graph}:schema:v1`)};`,
    `const entity = ${JSON.stringify(term.id)};`,
    `const ref = (value: string) => ({ type: "reference", value }) as const;`,
    `const text = (value: string) => ({ type: "text", value }) as const;`,
    `await graph.transact([`,
    `  { source, entity, field: SCHEMA.type, value: ref(${kind}) },`,
    `  { source, entity, field: SCHEMA.label, value: text(${JSON.stringify(label)}) },`,
    `  { source, entity, field: SCHEMA.doc, value: text("What it means, for people and agents.") },`,
    ...(term.kind === "field" && range !== null ? [`  { source, entity, field: SCHEMA.range, value: ref(${range}) },`] : []),
    `]);`,
  ].join("\n");
  return (
    <section className="flex flex-col gap-3">
      <div className="flex flex-wrap items-baseline gap-x-3">
        <h2 className="text-base font-semibold">Declare it</h2>
        <p className="text-sm text-kumo-subtle">The graph's facts use this {term.kind === "class" ? "class" : "field"}, but its schema says nothing of it. These facts would, from an app with the write grant:</p>
      </div>
      <LayerCard className="overflow-x-auto p-0"><Code code={code} lang="typescript" className="px-4 py-3" /></LayerCard>
    </section>
  );
}
