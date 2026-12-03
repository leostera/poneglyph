import { Banner, Button, InputArea, Link, SkeletonLine, Table, cn } from "@cloudflare/kumo";
import { CodeHighlighted, ShikiProvider, useShikiHighlighter } from "@cloudflare/kumo/code";
import { ArrowClockwiseIcon, CaretDownIcon, CaretUpDownIcon, CaretUpIcon, WarningCircleIcon } from "@phosphor-icons/react";
import type { ReactNode, Ref } from "react";
import type { Value as FactValue } from "./api.ts";
import { graphPath } from "./router.ts";

const REPO = "https://github.com/leostera/poneglyph";
export const DOCS = `${REPO}/tree/main/packages/poneglyph#readme`;
export const RFD = (n: string): string => `${REPO}/blob/main/docs/rfds/${n}.md`;
export const RELEASE = (tag: string): string => `${REPO}/releases/tag/${tag}`;

/** Highlighting for the code the console shows. Shiki loads in the background; code reads as plain text until then. */
export function Highlighting({ children }: { children: ReactNode }) {
  return <ShikiProvider engine="javascript" languages={["typescript", "bash", "json"]}>{children}</ShikiProvider>;
}

export function Code({ code, lang, className }: { code: string; lang: "typescript" | "bash" | "json"; className?: string }) {
  return <CodeHighlighted code={code} lang={lang} showCopyButton {...(className === undefined ? {} : { className })} />;
}

/** Code coloured by Shiki, as a run of text for an editor's coloured layer; plain until Shiki has loaded. */
export function Highlighted({ code, lang }: { code: string; lang: "typescript" | "json" }) {
  const { highlight, isReady } = useShikiHighlighter();
  // Only Shiki's line and token spans are kept, so the layer lays out exactly as the textarea does.
  // Shiki escapes the text it colours.
  const lines = isReady ? highlight(code, lang)?.match(/<code[^>]*>([\s\S]*)<\/code>/)?.[1] : undefined;
  return lines === undefined ? <>{code}</> : <span className="kumo-shiki" dangerouslySetInnerHTML={{ __html: lines }} />;
}

/**
 * An editor for code: a transparent textarea over a coloured copy of its text, laid out alike, so
 * typing, selection and undo stay the browser's. It is as wide as its card and grows with its text,
 * so the two layers never scroll apart.
 */
export function CodeEditor({ value, onChange, onRun, label, colour, placeholder, minHeight = 120, ref }: {
  value: string;
  onChange: (value: string) => void;
  /** On ⌘↵ or Ctrl+↵. */
  onRun: () => void;
  label: string;
  colour: (source: string) => ReactNode;
  placeholder?: string;
  minHeight?: number;
  ref?: Ref<HTMLTextAreaElement>;
}) {
  const text = "px-4 py-3 font-mono text-sm whitespace-pre-wrap break-words";
  return (
    <div className="grid">
      <div aria-hidden className={cn("pointer-events-none col-start-1 row-start-1", text)}>{colour(value + "\n")}</div>
      <InputArea
        ref={ref}
        aria-label={label}
        value={value}
        spellCheck={false}
        {...(placeholder === undefined ? {} : { placeholder })}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => { if ((e.metaKey || e.ctrlKey) && e.key === "Enter") { e.preventDefault(); onRun(); } }}
        style={{ minHeight }}
        className={cn("col-start-1 row-start-1 w-full resize-none overflow-hidden border-0 bg-transparent text-transparent caret-kumo-default shadow-none ring-0 focus:ring-0", text)}
      />
    </div>
  );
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
  // Strings, quoted fields and anything called, so a field such as wiki:page:Category is not read as a variable.
  const outsideStrings = query.replace(/"(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z][A-Za-z0-9:_?+.-]*(?=\s*\()/g, " ");
  return [...new Set(outsideStrings.match(/\b[A-Z][A-Za-z0-9_]*\b/g) ?? [])];
}

/** A string that reads as an entity's id: an absolute URI that is not a web address. */
export function isEntityId(value: string): boolean {
  return value.length <= 512 && /^[a-z][a-z0-9+.-]*:[^\s]+$/i.test(value) && !/^https?:/i.test(value);
}

/**
 * A field as a query names it: as it is when the parser reads it bare (a letter, then letters,
 * digits and : _ ? + . -; datalog/parser.ts), in single quotes otherwise, such as a field with a /,
 * or null for one with a quote. A bare one starts in lower case, so it never reads as a variable.
 */
export const predicate = (field: string): string | null => (/^[a-z][A-Za-z0-9:_?+.-]*$/.test(field) ? field : field.includes("'") ? null : `'${field}'`);

/** An entity, linking to its page, by its id. */
export function EntityLink({ graph, id, children }: { graph: string; id: string; children?: ReactNode }) {
  return (
    <Link href={graphPath(graph, "entities", id)} title={id}>
      {children ?? <span className="font-mono text-sm">{id}</span>}
    </Link>
  );
}

const BYTES_SHOWN = 16;
const hex = (bytes: readonly number[]): string =>
  `0x${bytes.slice(0, BYTES_SHOWN).map((b) => b.toString(16).padStart(2, "0")).join("")}${bytes.length > BYTES_SHOWN ? "…" : ""}`;

/** A value as its type reads: a reference links to its entity, numbers line up, the rest as written. */
export function Value({ graph, value, names }: { graph: string; value: FactValue; names?: Readonly<Record<string, string>> }): ReactNode {
  switch (value.type) {
    case "reference": return <EntityLink graph={graph} id={value.value}>{names?.[value.value]}</EntityLink>;
    case "number": case "decimal": return <span className="tabular-nums">{value.value}</span>;
    case "date": case "date_time": return <time className="tabular-nums" dateTime={value.value}>{value.value}</time>;
    case "boolean": return <span className="font-mono text-sm">{String(value.value)}</span>;
    case "null": return <span className="font-mono text-sm text-kumo-subtle">null</span>;
    case "bytes": return <span className="font-mono text-sm" title={`${value.value.length} bytes`}>{hex(value.value)}</span>;
    case "list": return (
      <span>[{value.value.map((item, i) => <span key={i}>{i > 0 && ", "}<Value graph={graph} value={item} {...(names === undefined ? {} : { names })} /></span>)}]</span>
    );
    case "map": return (
      <span>{"{"}{Object.entries(value.value).map(([key, item], i) => (
        <span key={key}>{i > 0 && ", "}<span className="text-kumo-subtle">{key}:</span> <Value graph={graph} value={item} {...(names === undefined ? {} : { names })} /></span>
      ))}{"}"}</span>
    );
    case "text": return <span className="break-words">{value.value}</span>;
  }
}

export const TAG_BADGE = {
  text: "neutral", number: "blue", decimal: "blue", reference: "purple", boolean: "teal", date: "orange", date_time: "orange", bytes: "neutral", list: "green", map: "green", null: "neutral",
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

export function None() {
  return <span className="text-kumo-inactive" aria-label="none">—</span>;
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
