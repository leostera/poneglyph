import { Badge, Breadcrumbs, Button, InputGroup, LayerCard, SkeletonLine, Tabs, Toolbar, Tooltip, cn } from "@cloudflare/kumo";
import { ArrowsClockwiseIcon, CheckIcon, CopyIcon, InfoIcon, MagnifyingGlassIcon } from "@phosphor-icons/react";
import { createContext, useContext, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";

// Pages laid out the way Cloudflare dashboard products lay theirs out, so the console feels familiar
// to the people who use it: a breadcrumb in the top bar, a centred column with full-width rules, a
// header, a search tray, tables in layered cards, and a panel of figures on the right.

/** Where the top bar shows where you are. The shell provides it; pages fill it with <Crumbs>. */
export const HeaderTarget = createContext<HTMLElement | null>(null);

function HeaderSlot({ children }: { children: ReactNode }) {
  const target = useContext(HeaderTarget);
  return target ? createPortal(children, target) : null;
}

/** A breadcrumb in the top bar: Kumo's <Breadcrumbs>, and a <CopyButton> that shows on hover. */
export function Crumbs({ children }: { children: ReactNode }) {
  return (
    <HeaderSlot>
      <div className="group flex min-w-0 items-center gap-1 pl-1">{children}</div>
    </HeaderSlot>
  );
}

export function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <Button
      variant="ghost"
      shape="square"
      size="sm"
      aria-label={label}
      title={label}
      className="opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100"
      icon={copied ? <CheckIcon weight="bold" className="text-kumo-success" /> : <CopyIcon />}
      onClick={() => void navigator.clipboard.writeText(text).then(() => setCopied(true))}
    />
  );
}

/** The page grid: a centred column with gutters; children marked data-bleed run the full width. */
export function Page({ children, beside = false }: { children: ReactNode; beside?: boolean }) {
  return (
    <div
      className={cn(
        "grid grow auto-rows-min gap-y-7 py-8 [--pad:16px] md:[--pad:32px]",
        beside ? "[--max:1100px]" : "[--max:1200px]",
        "grid-cols-[minmax(var(--pad),1fr)_minmax(0,var(--max))_minmax(var(--pad),1fr)]",
        "[&>:not([data-bleed])]:col-start-2 [&>[data-bleed]]:col-span-full",
      )}
    >
      {children}
    </div>
  );
}

/** The full-width rule under a page header with no search tray. */
export function Divider() {
  return <div data-bleed className="border-b border-kumo-line" />;
}

/** A page's title, what it is for, and its main action. The title moves into the top bar once scrolled past. */
export function PageHeader({ title, subtitle, docs, actions, inTopBar = true }: {
  title: string;
  subtitle?: ReactNode;
  docs?: string;
  actions?: ReactNode;
  /** False on pages that put their own breadcrumb in the top bar. */
  inTopBar?: boolean;
}) {
  const titleRef = useRef<HTMLDivElement>(null);
  const titleVisible = useVisible(titleRef);
  return (
    <header>
      {inTopBar && <HeaderSlot>
        <div
          aria-hidden={titleVisible}
          className={cn(
            "pl-1 transition-all duration-200 motion-reduce:transition-none",
            titleVisible ? "translate-y-1 opacity-0" : "translate-y-0 opacity-100",
          )}
        >
          <Breadcrumbs>
            <Breadcrumbs.Current>{title}</Breadcrumbs.Current>
          </Breadcrumbs>
        </div>
      </HeaderSlot>}
      <div className="flex grow flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="grid min-w-0 gap-2">
          <div ref={titleRef} className="flex items-center gap-2">
            <h1 className="text-[20px] leading-7 font-semibold text-kumo-default">{title}</h1>
            {docs && (
              <a href={docs} target="_blank" rel="noreferrer" className="shrink-0 no-underline">
                <Badge variant="outline" className="bg-kumo-base">View docs</Badge>
              </a>
            )}
          </div>
          {subtitle && <p className="max-w-[750px] text-pretty text-kumo-subtle">{subtitle}</p>}
        </div>
        {actions && <div className="flex shrink-0 flex-wrap gap-2.5">{actions}</div>}
      </div>
    </header>
  );
}

function useVisible(ref: RefObject<Element | null>): boolean {
  const [visible, setVisible] = useState(true);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const observer = new IntersectionObserver(([entry]) => setVisible(entry?.isIntersecting ?? true), {
      root: element.closest("main"),
      threshold: 0.5,
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref]);
  return visible;
}

type SearchProps = Readonly<{
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  onRefresh?: () => void;
}>;

/** The search tray, on a rule across the page. */
export function SearchRow(props: SearchProps) {
  return (
    <div data-bleed className="relative flex items-center px-[var(--pad)]">
      <div aria-hidden className="absolute inset-x-0 hidden border-b border-kumo-line sm:block" />
      <div className="relative mx-auto min-w-0 max-w-[var(--max)] grow">
        <SearchBar {...props} />
      </div>
    </div>
  );
}

export function SearchBar({ value, onChange, placeholder, onRefresh }: SearchProps) {
  const [refreshing, setRefreshing] = useState(false);
  useEffect(() => {
    if (!refreshing) return;
    const timer = setTimeout(() => setRefreshing(false), 600);
    return () => clearTimeout(timer);
  }, [refreshing]);
  return (
    <div className="relative -mx-2 p-2">
      <div aria-hidden className="absolute inset-0 rounded-xl bg-kumo-elevated ring ring-kumo-line" />
      <Toolbar className="relative w-full shadow-md">
        <Toolbar.InputGroup className="flex-1" aria-label={placeholder}>
          <InputGroup.Addon className="pl-2.5">
            <MagnifyingGlassIcon size={16} className="text-kumo-subtle" />
          </InputGroup.Addon>
          <InputGroup.Input
            placeholder={placeholder}
            value={value}
            onChange={(event) => onChange(event.target.value)}
            onKeyDown={(event) => { if (event.key === "Escape") onChange(""); }}
          />
        </Toolbar.InputGroup>
        {onRefresh && (
          <Toolbar.Button
            shape="square"
            aria-label="Refresh"
            disabled={refreshing}
            onClick={() => { setRefreshing(true); onRefresh(); }}
          >
            <ArrowsClockwiseIcon size={16} className={refreshing ? "animate-spin" : undefined} />
          </Toolbar.Button>
        )}
      </Toolbar>
    </div>
  );
}

/** The work on the left, what to know about it on the right; below it on narrow screens. */
export function WithAside({ children, aside }: { children: ReactNode; aside: ReactNode }) {
  return (
    <div className="@container flex grow flex-col">
      <div className="grow @5xl:grid @5xl:grid-cols-[minmax(0,1fr)_400px]">
        <div className="flex min-w-0 flex-col">{children}</div>
        <aside className="border-t border-kumo-line @5xl:border-t-0 @5xl:border-l">
          <div className="flex flex-col @5xl:sticky @5xl:top-0 [&>*+*]:border-t [&>*+*]:border-kumo-line">{aside}</div>
        </aside>
      </div>
    </div>
  );
}

export function AsideSection({ children, className }: { children: ReactNode; className?: string }) {
  return <section className={cn("flex flex-col gap-3 px-6 py-6", className)}>{children}</section>;
}

/** Labelled figures on dashed rules, as the dashboard lists usage. */
export function Figures({ title, meta, children }: { title?: ReactNode; meta?: ReactNode; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1">
      {title && (
        <div className="flex items-baseline justify-between gap-3 pb-1">
          <h2 className="text-lg font-medium text-kumo-default">{title}</h2>
          {meta && <span className="text-kumo-subtle">{meta}</span>}
        </div>
      )}
      <dl className="flex flex-col divide-y divide-dashed divide-kumo-line">{children}</dl>
    </div>
  );
}

export function Figure({ label, hint, children }: { label: ReactNode; hint?: string; children: ReactNode }) {
  return (
    <div className="flex h-10 items-center justify-between gap-4">
      <dt className="flex items-center gap-2 text-kumo-subtle">
        {label}
        {hint && <Hint text={hint} />}
      </dt>
      <dd className="min-w-0 truncate text-right font-medium tabular-nums text-kumo-default">{children}</dd>
    </div>
  );
}

export function Hint({ text }: { text: string }) {
  return (
    <Tooltip
      content={<span className="block max-w-72">{text}</span>}
      render={<span className="inline-flex cursor-help text-kumo-subtle" aria-label={text}><InfoIcon size={14} /></span>}
    />
  );
}

export type ChangelogEntry = Readonly<{ title: string; date: string; href: string; badge?: string }>;

export function Changelog({ entries }: { entries: readonly ChangelogEntry[] }) {
  return (
    <AsideSection>
      <h2 className="text-lg font-semibold text-kumo-default">Changelog</h2>
      <ul className="relative ml-2 flex flex-col border-l border-dashed border-kumo-line">
        {entries.map((entry) => (
          <li key={entry.title} className="relative flex flex-col gap-0.5 pb-3 pl-5 last:pb-0">
            <span aria-hidden className="absolute top-1.5 -left-1 size-2 rounded-full bg-kumo-interact" />
            <a href={entry.href} target="_blank" rel="noreferrer" className="line-clamp-2 leading-snug text-kumo-subtle no-underline hover:underline">
              {entry.title}
            </a>
            <span className="flex items-center gap-2 text-kumo-placeholder">
              {entry.date}
              {entry.badge && <Badge variant="outline">{entry.badge}</Badge>}
            </span>
          </li>
        ))}
      </ul>
    </AsideSection>
  );
}

/** A table in a layered card that scrolls sideways when the page is narrower than the table. */
export function TableCard({ children, footer }: { children: ReactNode; footer?: ReactNode }) {
  return (
    <LayerCard className="overflow-clip p-0">
      <div className="overflow-x-auto">{children}</div>
      {footer}
    </LayerCard>
  );
}

export type TabLink = Readonly<{ value: string; label: string; href: string }>;

/** A resource's tabs, pinned under the top bar, with its main action on the right. Each tab is a link. */
export function TabBar({ tabs, value, action }: { tabs: readonly TabLink[]; value: string; action?: ReactNode }) {
  return (
    <div className="sticky top-0 z-10 flex h-[58px] shrink-0 items-center justify-between gap-3 border-b border-kumo-line bg-kumo-canvas px-4">
      <Tabs
        variant="segmented"
        value={value}
        tabs={tabs.map((tab) => ({
          value: tab.value,
          label: tab.label,
          nativeButton: false,
          render: <a href={tab.href} className="no-underline" />,
        }))}
      />
      {action && <div className="shrink-0">{action}</div>}
    </div>
  );
}

/** One figure of a summary strip: what it counts, its value, and a note under it. */
export function Stat({ label, value, note }: { label: string; value: ReactNode | undefined; note?: string | undefined }) {
  return (
    <div className="flex flex-col gap-1 px-5 py-4">
      <span className="text-sm text-kumo-subtle">{label}</span>
      <span className="text-xl font-semibold tabular-nums text-kumo-default">{value ?? <SkeletonLine minWidth={40} maxWidth={60} />}</span>
      {note && <span className="text-xs text-kumo-subtle">{note}</span>}
    </div>
  );
}

/** A section's title, a note on what it shows, and an action on the right. */
export function SectionTitle({ title, note, action }: { title: string; note?: string; action?: ReactNode }) {
  return (
    <div className="flex items-end justify-between gap-4">
      <div>
        <h2 className="text-base font-semibold text-kumo-default">{title}</h2>
        {note && <p className="mt-0.5 text-sm text-kumo-subtle">{note}</p>}
      </div>
      {action && <span className="text-sm">{action}</span>}
    </div>
  );
}
