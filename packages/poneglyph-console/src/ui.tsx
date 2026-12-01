import { Link, Table, cn } from "@cloudflare/kumo";
import { CaretDownIcon, CaretUpDownIcon, CaretUpIcon } from "@phosphor-icons/react";
import type { ReactNode } from "react";
import { label, type FactValue } from "./data.ts";
import { decodeTitle } from "./format.ts";
import { graphPath } from "./router.ts";

export const DOCS = "https://github.com/leostera/poneglyph/tree/main/packages/poneglyph#readme";

/** A table's first column: the row's name, a link in the text's own colour. */
export function NameLink({ href, children, title }: { href: string; children: ReactNode; title?: string }) {
  return (
    <a href={href} title={title} className="block min-w-0 truncate text-inherit underline underline-offset-[3px]">
      {children}
    </a>
  );
}

export type Sort<K extends string> = Readonly<{ key: K; dir: 1 | -1 }>;

export function SortHead<K extends string>({ k, sort, onSort, children, className }: {
  k: K;
  sort: Sort<K>;
  onSort: (sort: Sort<K>) => void;
  children: ReactNode;
  className?: string;
}) {
  const active = sort.key === k;
  const Icon = !active ? CaretUpDownIcon : sort.dir === 1 ? CaretUpIcon : CaretDownIcon;
  return (
    <Table.Head className={className} aria-sort={active ? (sort.dir === 1 ? "ascending" : "descending") : "none"}>
      <button
        type="button"
        className="inline-flex items-center gap-1.5 rounded-sm hover:text-kumo-default"
        onClick={() => onSort({ key: k, dir: active ? (sort.dir === 1 ? -1 : 1) : 1 })}
      >
        {children}
        <Icon size={12} weight="bold" className={active ? "text-kumo-default" : "opacity-50"} />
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

/** The name people know an entity by, if it has one. */
export function entityName(id: string): string | undefined {
  return label(id) ?? (id.startsWith("wiki:onepiece:page:") ? decodeTitle(id) : undefined);
}

/** An entity by the name people know it by, linking to it, with its id on hover. */
export function EntityLink({ graph, id }: { graph: string; id: string }) {
  const name = entityName(id);
  return (
    <Link href={graphPath(graph, "entities", id)} title={id}>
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
  if (value.type === "number") return <span className="tabular-nums">{String(value.value)}</span>;
  return <span>{String(value.value)}</span>;
}

export const TAG_BADGE = {
  text: "neutral", number: "blue", reference: "purple", boolean: "teal", date: "orange", date_time: "orange", bytes: "neutral", list: "green", map: "green", null: "neutral",
} as const;
