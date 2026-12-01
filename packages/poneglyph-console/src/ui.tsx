import { Banner, Button, Link, SkeletonLine, Table, cn } from "@cloudflare/kumo";
import { CodeHighlighted, ShikiProvider } from "@cloudflare/kumo/code";
import { ArrowClockwiseIcon, CaretDownIcon, CaretUpDownIcon, CaretUpIcon, WarningCircleIcon } from "@phosphor-icons/react";
import type { ReactNode } from "react";
import type { Value as DatalogValue } from "./api.ts";
import { graphPath } from "./router.ts";

export const DOCS = "https://github.com/leostera/poneglyph/tree/main/packages/poneglyph#readme";
export const RFD = (n: string): string => `https://github.com/leostera/poneglyph/blob/main/docs/rfds/${n}.md`;

/** Highlighting for the code the console shows. Shiki loads in the background; code reads as plain text until then. */
export function Highlighting({ children }: { children: ReactNode }) {
  return <ShikiProvider engine="javascript" languages={["typescript", "bash", "json"]}>{children}</ShikiProvider>;
}

export function Code({ code, lang, className }: { code: string; lang: "typescript" | "bash" | "json"; className?: string }) {
  return <CodeHighlighted code={code} lang={lang} showCopyButton {...(className === undefined ? {} : { className })} />;
}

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
  const parts = source.split(/("(?:[^"\\]|\\.)*"|'[^']*'(?=\s*\()|\b[A-Z][A-Za-z0-9_]*\b|[a-z][A-Za-z0-9_:./-]*(?=\())/g);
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

/** The variables of a query, in the order they first appear: an answer's columns. */
export function variablesOf(query: string): string[] {
  const outsideStrings = query.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, " ");
  return [...new Set(outsideStrings.match(/\b[A-Z][A-Za-z0-9_]*\b/g) ?? [])];
}

/** A string that reads as an entity's id: an absolute URI that is not a web address. */
export function isEntityId(value: string): boolean {
  return value.length <= 512 && /^[a-z][a-z0-9+.-]*:[^\s]+$/i.test(value) && !/^https?:/i.test(value);
}

/** A field as a Datalog predicate, or null for one a query cannot name. */
export const predicate = (field: string): string | null => (field.includes("'") ? null : `'${field}'`);

/** An entity, linking to its page, by its id. */
export function EntityLink({ graph, id, children }: { graph: string; id: string; children?: ReactNode }) {
  return (
    <Link href={graphPath(graph, "entities", id)} title={id}>
      {children ?? <span className="font-mono text-sm">{id}</span>}
    </Link>
  );
}

export function Value({ graph, value, names }: { graph: string; value: DatalogValue; names?: Readonly<Record<string, string>> }) {
  if (value.type === "integer") return <span className="tabular-nums">{value.value}</span>;
  if (isEntityId(value.value)) return <EntityLink graph={graph} id={value.value}>{names?.[value.value]}</EntityLink>;
  return <span className="break-words">{value.value}</span>;
}

export const TAG_BADGE = {
  text: "neutral", number: "blue", reference: "purple", boolean: "teal", date: "orange", date_time: "orange", bytes: "neutral", list: "green", map: "green", null: "neutral",
} as const;

/** What went wrong, from the instance, with a way to try again. */
export function Problem({ error, onRetry, title = "The instance could not answer" }: { error: Error; onRetry?: () => void; title?: string }) {
  return (
    <Banner
      variant="error"
      icon={<WarningCircleIcon weight="fill" />}
      title={title}
      description={
        <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span>{error.message}</span>
          {onRetry && <Button size="sm" variant="secondary" icon={ArrowClockwiseIcon} onClick={onRetry}>Try again</Button>}
        </span>
      }
    />
  );
}

/** Rows of a table that has not answered yet. */
export function LoadingRows({ columns, rows = 4 }: { columns: number; rows?: number }) {
  return (
    <>
      {Array.from({ length: rows }, (_, r) => (
        <Table.Row key={r} aria-hidden>
          {Array.from({ length: columns }, (_, c) => (
            <Table.Cell key={c}><SkeletonLine minWidth={c === 0 ? 60 : 30} maxWidth={c === 0 ? 90 : 60} /></Table.Cell>
          ))}
        </Table.Row>
      ))}
    </>
  );
}
