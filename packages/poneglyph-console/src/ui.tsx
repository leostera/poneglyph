import { InputGroup, Link, LinkButton, RefreshButton, Table, Tooltip, cn } from "@cloudflare/kumo";
import { CaretDownIcon, CaretUpDownIcon, CaretUpIcon, InfoIcon, MagnifyingGlassIcon } from "@phosphor-icons/react";
import type { ReactNode } from "react";
import { label, type FactValue } from "./data.ts";
import { decodeTitle } from "./format.ts";
import { graphPath } from "./router.ts";

export const DOCS = "https://github.com/leostera/poneglyph/tree/main/packages/poneglyph#readme";

export function PageTitle({ title, docs, description, actions }: {
  title: ReactNode;
  docs?: string;
  description?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <header className="flex items-start justify-between gap-6">
      <div className="min-w-0">
        <div className="flex items-center gap-2.5">
          <h1 className="font-heading text-2xl font-semibold tracking-[-0.01em] text-kumo-default">{title}</h1>
          {docs && <LinkButton href={docs} external size="sm" variant="outline">View docs</LinkButton>}
        </div>
        {description && <p className="mt-1.5 max-w-[72ch] text-base text-kumo-subtle">{description}</p>}
      </div>
      {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
    </header>
  );
}

/** A page with the dashboard's right-hand rail: the work on the left, what to know about it on the right. */
export function WithRail({ children, rail }: { children: ReactNode; rail: ReactNode }) {
  return (
    <div className="grid min-h-full grid-cols-1 xl:grid-cols-[minmax(0,1fr)_380px]">
      <div className="flex min-w-0 flex-col gap-5 px-8 py-7">{children}</div>
      <aside className="flex flex-col gap-8 border-t border-kumo-line px-7 py-7 xl:border-t-0 xl:border-l">{rail}</aside>
    </div>
  );
}

export function RailSection({ title, meta, children }: { title: ReactNode; meta?: ReactNode; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2">
      <div className="flex items-baseline justify-between gap-3">
        <h2 className="text-base font-semibold text-kumo-default">{title}</h2>
        {meta && <span className="text-sm text-kumo-subtle">{meta}</span>}
      </div>
      <dl className="flex flex-col">{children}</dl>
    </section>
  );
}

export function RailRow({ label: name, hint, children }: { label: ReactNode; hint?: string; children: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-4 border-b border-dashed border-kumo-line py-2.5 last:border-b-0">
      <dt className="flex items-center gap-1.5 text-kumo-subtle">
        {name}
        {hint && (
          <Tooltip content={hint} render={<span className="inline-flex cursor-help" aria-label={hint}><InfoIcon size={14} /></span>} />
        )}
      </dt>
      <dd className="tabular min-w-0 truncate text-right font-medium text-kumo-default">{children}</dd>
    </div>
  );
}

export function Search({ value, onChange, placeholder, onRefresh }: {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  onRefresh?: () => void;
}) {
  return (
    <div className="flex items-center gap-2 rounded-xl bg-kumo-recessed p-1.5">
      <InputGroup className="flex-1">
        <InputGroup.Addon><MagnifyingGlassIcon size={16} className="text-kumo-subtle" /></InputGroup.Addon>
        <InputGroup.Input
          aria-label={placeholder}
          placeholder={placeholder}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={(event) => { if (event.key === "Escape") onChange(""); }}
        />
      </InputGroup>
      {onRefresh && <RefreshButton aria-label="Refresh" onClick={onRefresh} />}
    </div>
  );
}

export type Sort<K extends string> = Readonly<{ key: K; dir: 1 | -1 }>;

export function SortHead<K extends string>({ k, sort, onSort, children, align = "left", className }: {
  k: K;
  sort: Sort<K>;
  onSort: (sort: Sort<K>) => void;
  children: ReactNode;
  align?: "left" | "right";
  className?: string;
}) {
  const active = sort.key === k;
  const Icon = !active ? CaretUpDownIcon : sort.dir === 1 ? CaretUpIcon : CaretDownIcon;
  return (
    <Table.Head className={className} aria-sort={active ? (sort.dir === 1 ? "ascending" : "descending") : "none"}>
      <button
        type="button"
        className={cn("inline-flex items-center gap-1 rounded-sm hover:text-kumo-default", align === "right" && "flex-row-reverse")}
        onClick={() => onSort({ key: k, dir: active ? (sort.dir === 1 ? -1 : 1) : 1 })}
      >
        {children}
        <Icon size={12} className={active ? "text-kumo-default" : "text-kumo-subtle"} />
      </button>
    </Table.Head>
  );
}

export function sortBy<T, K extends string>(rows: readonly T[], sort: Sort<K>, key: (row: T, k: K) => string | number): T[] {
  return [...rows].sort((a, b) => {
    const x = key(a, sort.key), y = key(b, sort.key);
    return (typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y))) * sort.dir;
  });
}

/** Datalog, coloured: fields as predicates, variables, strings. */
export function Datalog({ source, className }: { source: string; className?: string }) {
  const parts = source.split(/("(?:[^"\\]|\\.)*"|'[^']*'|\b[A-Z][A-Za-z0-9_]*\b|[a-z][A-Za-z0-9_:./-]*(?=\())/g);
  return (
    <code className={cn("font-mono text-sm whitespace-pre-wrap", className)}>
      {parts.map((part, i) =>
        i % 2 === 0 ? part
          : part.startsWith("\"") ? <span key={i} className="dl-string">{part}</span>
          : /^[A-Z]/.test(part) ? <span key={i} className="dl-variable">{part}</span>
          : <span key={i} className="dl-predicate">{part}</span>,
      )}
    </code>
  );
}

/** An entity by the name people know it by, linking to it, with its id on hover. */
export function EntityLink({ graph, id }: { graph: string; id: string }) {
  const name = label(id) ?? (id.startsWith("wiki:onepiece:page:") ? decodeTitle(id) : undefined);
  return (
    <Link href={graphPath(graph, "entities", id)} title={id} className="font-medium">
      {name ?? <span className="font-mono text-sm">{id}</span>}
    </Link>
  );
}

export function Value({ graph, value }: { graph: string; value: FactValue }) {
  if (value.type === "reference") {
    const id = String(value.value);
    if (id.startsWith("onepiece:kind:")) return <span className="font-mono text-sm">{id}</span>;
    return <EntityLink graph={graph} id={id} />;
  }
  if (value.type === "number") return <span className="tabular">{String(value.value)}</span>;
  return <span>{String(value.value)}</span>;
}

export const TAG_BADGE = {
  text: "neutral", number: "blue", reference: "purple", boolean: "teal", date: "orange", date_time: "orange", bytes: "neutral", list: "green", map: "green", null: "neutral",
} as const;

export function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="rounded border border-kumo-hairline bg-kumo-base px-1.5 py-0.5 font-sans text-[11px] text-kumo-subtle">{children}</kbd>;
}
