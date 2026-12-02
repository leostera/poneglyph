import { Badge, Link, Table, Tabs, Tooltip } from "@cloudflare/kumo";
import { WarningIcon } from "@phosphor-icons/react";
import { Fragment, useState, type ReactNode } from "react";
import { usedFields, useSchema, type SchemaTerm, type TermKind } from "../api.ts";
import { whole } from "../format.ts";
import { Page, SearchRow, TableCard } from "../layout.tsx";
import { graphPath, navigate } from "../router.ts";
import { LoadingRows, Problem, TAG_BADGE } from "../ui.tsx";
import { SCHEMA } from "../../../poneglyph/src/domain/vocabulary.ts";

export type TermIndex = ReadonlyMap<string, SchemaTerm>;

export const termPath = (graph: string, id: string): string => graphPath(graph, "schema", id);
export const KIND_NAME: Readonly<Record<TermKind, string>> = { class: "Class", field: "Field", value: "Value type" };
const KIND_PLURAL: Readonly<Record<TermKind, string>> = { class: "Classes", field: "Fields", value: "Value types" };
const VALUE_PREFIX = "schema:value:";

export const indexOf = (terms: readonly SchemaTerm[]): TermIndex => new Map(terms.map((t) => [t.id, t]));

/** A term's name: its label, else its id. */
export function TermName({ term, id }: { term: SchemaTerm | undefined; id: string }) {
  return term?.label ? <>{term.label}</> : <span className="font-mono text-sm">{id}</span>;
}

function countObservedTag(terms: readonly SchemaTerm[], tag: string): number {
  let count = 0;
  for (const term of terms) {
    if (term.observed.some((o) => o === tag)) count++;
  }
  return count;
}

function badgeForTag(tag: string): (typeof TAG_BADGE)[keyof typeof TAG_BADGE] | "neutral" {
  for (const [k, v] of Object.entries(TAG_BADGE)) if (k === tag) return v;
  return "neutral";
}

/** A term, linking to its page: a value type as its tag, anything else by its label. */
export function TermLink({ graph, id, index }: { graph: string; id: string; index: TermIndex }) {
  const term = index.get(id);
  if (term?.kind === "value" && id.startsWith(VALUE_PREFIX)) {
    const tag = id.slice(VALUE_PREFIX.length);
    return (
      <a href={termPath(graph, id)} title={id} className="no-underline">
        <Badge variant={badgeForTag(tag)}>{tag}</Badge>
      </a>
    );
  }
  return <Link href={termPath(graph, id)} title={id}><TermName term={term} id={id} /></Link>;
}

export function TermLinks({ graph, ids, index }: { graph: string; ids: readonly string[]; index: TermIndex }) {
  if (ids.length === 0) return <span className="text-kumo-subtle">—</span>;
  return (
    <span className="inline-flex flex-wrap items-center gap-x-1.5 gap-y-1">
      {ids.map((id, i) => (
        <span key={id} className="inline-flex items-center">
          <TermLink graph={graph} id={id} index={index} />
          {i < ids.length - 1 && index.get(id)?.kind !== "value" && <span className="text-kumo-subtle">,</span>}
        </span>
      ))}
    </span>
  );
}

/** The value tags a field's range allows: a value type's own, or references for a class. Null with no range. */
export function expectedTags(term: SchemaTerm, index: TermIndex): ReadonlySet<string> | null {
  if (term.range.length === 0) return null;
  return new Set(term.range.map((r) => (index.get(r)?.kind === "value" && r.startsWith(VALUE_PREFIX) ? r.slice(VALUE_PREFIX.length) : "reference")));
}

/** The tags of a field's facts, marking those its range does not allow. */
export function ObservedTags({ term, index }: { term: SchemaTerm; index: TermIndex }) {
  const expected = expectedTags(term, index);
  if (term.observed.length === 0) return <span className="text-kumo-subtle">{term.declared ? "No facts yet" : "—"}</span>;
  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      {term.observed.map((tag) => {
        const outside = expected !== null && !expected.has(tag);
        const badge = <Badge variant={badgeForTag(tag)}>{tag}</Badge>;
        if (!outside) return <span key={tag}>{badge}</span>;
        return (
          <Tooltip
            key={tag}
            content={<span className="block max-w-72">The range allows {[...expected].join(" or ")} values, but some facts hold {tag}.</span>}
            render={<span className="inline-flex items-center gap-1 text-kumo-warning">{badge}<WarningIcon size={14} weight="fill" aria-label="Outside the range" /></span>}
          />
        );
      })}
    </span>
  );
}

/** What sets a term apart from a declared one in use: built in, not declared, or deprecated. */
export function TermStatus({ term }: { term: SchemaTerm }) {
  return (
    <span className="inline-flex flex-wrap justify-end gap-1">
      {term.deprecated && <Badge variant="neutral">Deprecated</Badge>}
      {term.builtIn ? <Badge variant="outline">Built in</Badge> : !term.declared && <Badge variant="warning" appearance="dot">Not declared</Badge>}
    </span>
  );
}

/** The characteristics a field declares. */
export function Traits({ term, index }: { term: SchemaTerm; index: TermIndex }) {
  const traits: ReactNode[] = [];
  for (const parent of term.subfieldOf) traits.push(<Badge key={`sub-${parent}`} variant="outline">Subfield of&nbsp;<TermName term={index.get(parent)} id={parent} /></Badge>);
  if (term.functional) traits.push(<Badge key="functional" variant="outline">Functional</Badge>);
  if (term.inverseFunctional) traits.push(<Badge key="inverse-functional" variant="outline">Inverse functional</Badge>);
  if (term.transitive) traits.push(<Badge key="transitive" variant="outline">Transitive</Badge>);
  if (term.symmetric) traits.push(<Badge key="symmetric" variant="outline">Symmetric</Badge>);
  for (const inverse of term.inverseOf) traits.push(<Badge key={`inv-${inverse}`} variant="outline">Inverse of&nbsp;<TermName term={index.get(inverse)} id={inverse} /></Badge>);
  if (traits.length === 0) return <span className="text-kumo-subtle">—</span>;
  return <span className="inline-flex flex-wrap gap-1">{traits}</span>;
}

/** A term's first column: its label, linking to its page, over its id. */
function NameCell({ graph, term, depth = 0 }: { graph: string; term: SchemaTerm; depth?: number }) {
  return (
    <div className="flex min-w-0 items-start gap-2" style={{ paddingLeft: `${Math.max(0, depth - 1) * 20}px` }}>
      {depth > 0 && <span aria-hidden className="mt-1 h-2.5 w-3 shrink-0 rounded-bl-sm border-b border-l border-kumo-line" />}
      <div className="grid min-w-0">
        <a href={termPath(graph, term.id)} className="truncate text-inherit underline underline-offset-[3px]" title={term.id}>
          {term.label ?? <span className="font-mono text-sm">{term.id}</span>}
        </a>
        {term.label && <span className="truncate font-mono text-xs text-kumo-subtle">{term.id}</span>}
      </div>
    </div>
  );
}

type Filter = "all" | TermKind;
const FILTERS: readonly Filter[] = ["all", "class", "field", "value"];

/** The terms a graph's schema list shows: its own, all value types, and Poneglyph's other terms where they are used. */
function listed(terms: readonly SchemaTerm[]): SchemaTerm[] {
  const referenced = new Set(terms.filter((t) => !t.builtIn).flatMap((t) => [...t.domain, ...t.range, ...t.subclassOf, ...t.subfieldOf, ...t.inverseOf]));
  return terms.filter((t) => !t.builtIn || t.kind === "value" || t.observed.length > 0 || referenced.has(t.id));
}

/** Classes in hierarchy order: each under its first parent in the list, at its depth. */
export function classTree(classes: readonly SchemaTerm[]): { term: SchemaTerm; depth: number }[] {
  const ids = new Set(classes.map((c) => c.id));
  const children = new Map<string, SchemaTerm[]>();
  const roots: SchemaTerm[] = [];
  for (const c of classes) {
    const parent = c.subclassOf.find((p) => ids.has(p) && p !== c.id);
    if (parent === undefined) roots.push(c);
    else children.set(parent, [...(children.get(parent) ?? []), c]);
  }
  const out: { term: SchemaTerm; depth: number }[] = [];
  const seen = new Set<string>();
  const walk = (term: SchemaTerm, depth: number): void => {
    if (seen.has(term.id)) return;
    seen.add(term.id);
    out.push({ term, depth });
    for (const child of children.get(term.id) ?? []) walk(child, depth + 1);
  };
  for (const root of roots) walk(root, 0);
  for (const c of classes) walk(c, 0);
  return out;
}

export function SchemaTab({ graphId, url }: { graphId: string; url: URL }) {
  const schema = useSchema(graphId);
  const [search, setSearch] = useState("");
  const param = url.searchParams.get("kind");
  const filter: Filter = param === "class" || param === "field" || param === "value" ? param : "all";
  const terms = schema.data?.terms ?? [];
  const index = indexOf(terms);
  const q = search.trim().toLowerCase();
  const matches = (t: SchemaTerm): boolean => !q || t.id.toLowerCase().includes(q) || (t.label ?? "").toLowerCase().includes(q) || (t.doc ?? "").toLowerCase().includes(q);
  const all = listed(terms);
  const shown = all.filter(matches);
  const of = (kind: TermKind, list: readonly SchemaTerm[]) => list.filter((t) => t.kind === kind);
  const undeclared = of("field", all).filter((t) => !t.declared && !t.builtIn).length;
  const loading = schema.data === undefined && !schema.error;
  const show = (kind: TermKind): boolean => filter === "all" || filter === kind;
  const choose = (value: string): void => navigate(graphPath(graphId, "schema") + (value === "all" ? "" : `?kind=${value}`), { replace: true });

  return (
    <Page>
      <div className="-mb-2 flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
        <p className="max-w-[80ch] text-kumo-subtle">
          The classes, fields and value types of this graph. A schema is facts in the <span className="font-mono text-sm text-kumo-default">schema:*</span> fields,
          written like any other: it describes the data and never refuses a write.
          {schema.data && (undeclared === 0
            ? " Every field the facts use is declared."
            : ` ${whole(undeclared)} ${undeclared === 1 ? "field the facts use is" : "fields the facts use are"} not declared.`)}
        </p>
        <Tabs
          variant="segmented"
          value={filter}
          onValueChange={choose}
          tabs={FILTERS.map((f) => ({
            value: f,
            label: f === "all" ? "All" : <>{KIND_PLURAL[f]} <span className="ml-1 text-kumo-subtle tabular-nums">{loading ? "" : of(f, all).length}</span></>,
          }))}
        />
      </div>
      <SearchRow value={search} onChange={setSearch} placeholder="Search classes, fields and value types" onRefresh={schema.reload} />
      {schema.error && <Problem error={schema.error} onRetry={schema.reload} />}

      {show("class") && (
        <Section title="Classes" count={loading ? null : of("class", shown).length} note="Kinds of entities. A class is a subclass of the class above it.">
          <TableCard>
            <Table>
              <Table.Header>
                <Table.Row>
                  <Table.Head className="w-[34%]">Class</Table.Head>
                  <Table.Head>Description</Table.Head>
                  <Table.Head className="w-28">Fields</Table.Head>
                  <Table.Head className="w-32"><span className="sr-only">Status</span></Table.Head>
                </Table.Row>
              </Table.Header>
              <Table.Body>
                {loading && <LoadingRows columns={4} rows={4} />}
                {[...classTree(of("class", shown).filter((t) => !t.builtIn)), ...of("class", shown).filter((t) => t.builtIn).map((term) => ({ term, depth: 0 }))].map(({ term, depth }, i, list) => (
                  <Fragment key={term.id}>
                  {term.builtIn && !list[i - 1]?.term.builtIn && <Vocabulary colSpan={4} />}
                  <Table.Row>
                    <Table.Cell className="align-top"><NameCell graph={graphId} term={term} depth={q ? 0 : depth} /></Table.Cell>
                    <Table.Cell className="align-top text-kumo-subtle"><span className="line-clamp-2">{term.doc ?? "—"}</span></Table.Cell>
                    <Table.Cell className="align-top tabular-nums">{fieldsOn(term.id, terms) || <span className="text-kumo-subtle">—</span>}</Table.Cell>
                    <Table.Cell className="align-top text-right"><TermStatus term={term} /></Table.Cell>
                  </Table.Row>
                  </Fragment>
                ))}
                {!loading && of("class", shown).length === 0 && <Nothing colSpan={4}>{q ? "No class matches." : "No classes are declared."}</Nothing>}
              </Table.Body>
            </Table>
          </TableCard>
        </Section>
      )}

      {show("field") && (
        <Section title="Fields" count={loading ? null : of("field", shown).length} note="What facts say. A field's domain is the class it describes; its range, the class or value type of its values.">
          <TableCard>
            <Table>
              <Table.Header>
                <Table.Row>
                  <Table.Head className="w-[26%]">Field</Table.Head>
                  <Table.Head>Domain</Table.Head>
                  <Table.Head>Range</Table.Head>
                  <Table.Head>Values in use</Table.Head>
                  <Table.Head>Characteristics</Table.Head>
                  <Table.Head className="w-32"><span className="sr-only">Status</span></Table.Head>
                </Table.Row>
              </Table.Header>
              <Table.Body>
                {loading && <LoadingRows columns={6} rows={8} />}
                {of("field", shown).map((term, i, list) => (
                  <Fragment key={term.id}>
                  {term.builtIn && !list[i - 1]?.builtIn && <Vocabulary colSpan={6} />}
                  <Table.Row>
                    <Table.Cell className="align-top"><NameCell graph={graphId} term={term} /></Table.Cell>
                    <Table.Cell className="align-top"><TermLinks graph={graphId} ids={term.domain} index={index} /></Table.Cell>
                    <Table.Cell className="align-top"><TermLinks graph={graphId} ids={term.range} index={index} /></Table.Cell>
                    <Table.Cell className="align-top"><ObservedTags term={term} index={index} /></Table.Cell>
                    <Table.Cell className="align-top"><Traits term={term} index={index} /></Table.Cell>
                    <Table.Cell className="align-top text-right"><TermStatus term={term} /></Table.Cell>
                  </Table.Row>
                  </Fragment>
                ))}
                {!loading && of("field", shown).length === 0 && <Nothing colSpan={6}>{q ? "No field matches." : "No facts yet, and no fields declared."}</Nothing>}
              </Table.Body>
            </Table>
          </TableCard>
        </Section>
      )}

      {show("value") && (
        <Section title="Value types" count={loading ? null : of("value", shown).length} note="The values a fact can hold. Poneglyph defines them; a field's range names the one it expects.">
          <TableCard>
            <Table>
              <Table.Header>
                <Table.Row>
                  <Table.Head className="w-[26%]">Value type</Table.Head>
                  <Table.Head>As a fact holds it</Table.Head>
                  <Table.Head className="w-36">Range of</Table.Head>
                  <Table.Head className="w-36">Held by</Table.Head>
                </Table.Row>
              </Table.Header>
              <Table.Body>
                {loading && <LoadingRows columns={4} rows={4} />}
                {of("value", shown).map((term) => {
                  const tag = term.id.slice(VALUE_PREFIX.length);
                  const ranged = all.filter((t) => t.range.includes(term.id)).length;
                  const held = countObservedTag(all, tag);
                  return (
                    <Table.Row key={term.id}>
                      <Table.Cell className="align-top"><NameCell graph={graphId} term={term} /></Table.Cell>
                      <Table.Cell className="align-top"><code className="font-mono text-sm text-kumo-subtle">{term.example}</code></Table.Cell>
                      <Table.Cell className="align-top tabular-nums">{ranged ? `${whole(ranged)} ${ranged === 1 ? "field" : "fields"}` : <span className="text-kumo-subtle">—</span>}</Table.Cell>
                      <Table.Cell className="align-top tabular-nums">{held ? `${whole(held)} ${held === 1 ? "field" : "fields"}` : <span className="text-kumo-subtle">—</span>}</Table.Cell>
                    </Table.Row>
                  );
                })}
              </Table.Body>
            </Table>
          </TableCard>
        </Section>
      )}
      {schema.data && <p className="-mt-3 text-sm text-kumo-subtle">{whole(usedFields(schema.data).length)} fields hold active facts, read at watermark {schema.data.watermark}. Declarations of <Link href={termPath(graphId, SCHEMA.field)}>fields</Link> and <Link href={termPath(graphId, SCHEMA.class)}>classes</Link> are facts too.</p>}
    </Page>
  );
}

/** The graph's own fields whose domain is the class. */
function fieldsOn(id: string, terms: readonly SchemaTerm[]): number {
  return terms.filter((t) => t.kind === "field" && !t.builtIn && t.domain.includes(id)).length;
}

function Section({ title, count, note, children }: { title: string; count: number | null; note: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-3">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 className="text-base font-semibold">{title} {count !== null && <span className="font-normal text-kumo-subtle tabular-nums">{whole(count)}</span>}</h2>
        <p className="text-sm text-kumo-subtle">{note}</p>
      </div>
      {children}
    </section>
  );
}

/** The row that sets Poneglyph's own terms apart from the graph's. */
function Vocabulary({ colSpan }: { colSpan: number }) {
  return (
    <Table.Row>
      <Table.Cell colSpan={colSpan} className="bg-kumo-recessed py-2 text-sm text-kumo-subtle">
        Built in: the <span className="font-mono text-kumo-default">schema:*</span> vocabulary these declarations are written in.
      </Table.Cell>
    </Table.Row>
  );
}

function Nothing({ colSpan, children }: { colSpan: number; children: ReactNode }) {
  return (
    <Table.Row>
      <Table.Cell colSpan={colSpan} className="py-6 text-center text-kumo-subtle">{children}</Table.Cell>
    </Table.Row>
  );
}
