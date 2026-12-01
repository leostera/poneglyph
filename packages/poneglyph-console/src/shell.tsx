import { Button, CommandPalette, DropdownMenu, LinkButton, Sidebar, SkeletonLine, Tooltip, TooltipProvider } from "@cloudflare/kumo";
import {
  ArrowSquareOutIcon, CaretUpDownIcon, ChartLineIcon, CopyIcon, CubeIcon, GearIcon, GraphIcon, MagnifyingGlassIcon, QuestionIcon,
  RobotIcon, ShieldCheckIcon, TerminalWindowIcon,
} from "@phosphor-icons/react";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useGraphs, useInstance } from "./api.ts";
import { HeaderTarget } from "./layout.tsx";
import { graphPath, navigate } from "./router.ts";
import { DOCS, Highlighting, isEntityId } from "./ui.tsx";

// The console's frame, in the style of the Cloudflare dashboard: a sidebar of Poneglyph's own pages
// and a top bar. It is the instance's own console, so nothing in it poses as part of Cloudflare's.

export type Section = "graphs" | "query" | "grants" | "agents" | "observability" | "settings";

export function Shell({ section, graph, children }: { section?: Section; graph?: string; children: ReactNode }) {
  const [crumbs, setCrumbs] = useState<HTMLElement | null>(null);
  const [searching, setSearching] = useState(false);
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setSearching((open) => !open);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return (
    <Highlighting>
      <TooltipProvider>
        <HeaderTarget.Provider value={crumbs}>
          <Sidebar.Provider defaultOpen collapsible="icon" peekable className="h-full">
            <div className="flex h-full w-full">
              <Navigation section={section} graph={graph} onSearch={() => setSearching(true)} />
              <div className="flex min-w-0 flex-1 flex-col">
                <header className="z-20 flex h-[58px] shrink-0 items-center gap-2 border-b border-kumo-line bg-kumo-canvas px-4">
                  <Sidebar.Trigger className="md:hidden" />
                  <div ref={setCrumbs} className="flex min-w-0 flex-1 items-center" />
                  <HeaderActions />
                </header>
                <main className="flex min-h-0 flex-1 flex-col overflow-y-auto">{children}</main>
              </div>
            </div>
          </Sidebar.Provider>
          <Palette open={searching} onOpenChange={setSearching} graph={graph} />
        </HeaderTarget.Provider>
      </TooltipProvider>
    </Highlighting>
  );
}

function Navigation({ section, graph, onSearch }: { section?: Section; graph?: string; onSearch: () => void }) {
  return (
    <Sidebar className="[--sidebar-active-bg:var(--color-kumo-recessed)] [--sidebar-bg:var(--color-kumo-canvas)]">
      <Sidebar.Header>
        <div className="flex w-full items-center gap-1">
          <a href="/graphs" aria-label="Poneglyph" className="flex shrink-0 items-center px-0.5">
            <img src="/poneglyph.svg" alt="" className="size-8 scale-[1.75]" />
          </a>
          <div className="min-w-0 grow group-data-[state=collapsed]/sidebar:hidden">
            <InstanceMenu />
          </div>
        </div>
      </Sidebar.Header>
      <Sidebar.Content>
        <div className="shrink-0 px-0.5 pt-px pb-1">
          <Button
            aria-label="Quick search"
            className="h-8 w-full justify-start gap-2.5 bg-kumo-base px-3 text-sm font-normal group-data-[state=collapsed]/sidebar:px-2"
            onClick={onSearch}
          >
            <MagnifyingGlassIcon size={16} className="shrink-0 text-kumo-subtle" />
            <span className="truncate text-kumo-placeholder group-data-[state=collapsed]/sidebar:hidden">Quick search...</span>
            <kbd className="ml-auto font-sans text-xs text-kumo-subtle group-data-[state=collapsed]/sidebar:hidden">
              <span className="opacity-50">⌘</span>K
            </kbd>
          </Button>
        </div>
        <Sidebar.Group>
          <Sidebar.Menu>
            <Sidebar.MenuButton icon={GraphIcon} href="/graphs" active={section === "graphs"}>Graphs</Sidebar.MenuButton>
            <Sidebar.MenuButton icon={TerminalWindowIcon} href={graph ? graphPath(graph, "query") : "/query"} active={section === "query"}>
              Query
            </Sidebar.MenuButton>
          </Sidebar.Menu>
        </Sidebar.Group>
        <Sidebar.Group>
          <Sidebar.GroupLabel>Access</Sidebar.GroupLabel>
          <Sidebar.Menu>
            <Sidebar.MenuButton icon={ShieldCheckIcon} href="/grants" active={section === "grants"}>Grants</Sidebar.MenuButton>
            <Sidebar.MenuButton icon={RobotIcon} href="/agents" active={section === "agents"}>
              Agents (MCP)
              <Sidebar.MenuBadge>New</Sidebar.MenuBadge>
            </Sidebar.MenuButton>
          </Sidebar.Menu>
        </Sidebar.Group>
        <Sidebar.Group>
          <Sidebar.GroupLabel>Instance</Sidebar.GroupLabel>
          <Sidebar.Menu>
            <Sidebar.MenuButton icon={ChartLineIcon} href="/observability" active={section === "observability"}>Observability</Sidebar.MenuButton>
            <Sidebar.MenuButton icon={GearIcon} href="/settings" active={section === "settings"}>Settings</Sidebar.MenuButton>
          </Sidebar.Menu>
        </Sidebar.Group>
      </Sidebar.Content>
      <Sidebar.Footer>
        <Tooltip content="Collapse sidebar" side="top" align="start" render={<Sidebar.Trigger />} />
      </Sidebar.Footer>
    </Sidebar>
  );
}

/** Which instance this console belongs to, and what to do with it. */
function InstanceMenu() {
  const { data: instance } = useInstance();
  return (
    <DropdownMenu>
      <DropdownMenu.Trigger
        render={
          <button type="button" aria-label="Instance menu" className="flex w-full min-w-0 items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-kumo-tint">
            <span className="flex min-w-0 grow flex-col overflow-hidden">
              <span className="truncate text-xs leading-tight text-kumo-subtle">Poneglyph {instance?.version}</span>
              {instance ? <span className="truncate text-sm leading-snug font-medium text-kumo-default">{instance.name}</span> : <SkeletonLine minWidth={50} maxWidth={70} />}
            </span>
            <CaretUpDownIcon size={14} className="shrink-0 text-kumo-subtle" />
          </button>
        }
      />
      <DropdownMenu.Content align="start">
        <DropdownMenu.Item icon={GearIcon} onClick={() => navigate("/settings")}>Instance settings</DropdownMenu.Item>
        <DropdownMenu.Item icon={CopyIcon} onClick={() => void navigator.clipboard.writeText(`PONEGLYPH: bindings.worker({ worker: "${instance?.name ?? "my-db"}", props: { clientId: "my-app" } })`)}>
          Copy the binding for an app
        </DropdownMenu.Item>
        <DropdownMenu.Separator />
        <DropdownMenu.Item icon={ArrowSquareOutIcon} onClick={() => window.open(`https://dash.cloudflare.com/?to=/:account/workers/services/view/${instance?.name ?? ""}/production`, "_blank", "noopener")}>
          Open its Worker in the Cloudflare dashboard
        </DropdownMenu.Item>
      </DropdownMenu.Content>
    </DropdownMenu>
  );
}

function HeaderActions() {
  return (
    <div className="ml-auto flex shrink-0 items-center gap-1">
      <LinkButton variant="ghost" href="/agents" className="group h-8 text-sm" icon={<RobotIcon size={16} className="opacity-50 group-hover:opacity-100" />}>
        Connect an agent
      </LinkButton>
      <LinkButton variant="ghost" href={DOCS} external className="group h-8 text-sm" icon={<QuestionIcon size={16} className="opacity-50 group-hover:opacity-100" />}>
        Docs
      </LinkButton>
    </div>
  );
}

type PaletteItem = Readonly<{ id: string; title: string; breadcrumbs?: string[]; href: string; icon: ReactNode }>;
type PaletteGroup = Readonly<{ id: string; label: string; items: PaletteItem[] }>;

function Palette({ open, onOpenChange, graph }: { open: boolean; onOpenChange: (open: boolean) => void; graph?: string }) {
  const [query, setQuery] = useState("");
  const { data: graphs } = useGraphs();
  const needle = query.trim();
  const groups = useMemo<PaletteGroup[]>(() => {
    const all: PaletteGroup[] = [
      { id: "graphs", label: "Graphs", items: (graphs ?? []).map((g) => ({ id: `g:${g.id}`, title: g.id, href: graphPath(g.id), icon: <GraphIcon size={16} /> })) },
      { id: "pages", label: "Pages", items: [
        { id: "p:graphs", title: "Graphs", href: "/graphs", icon: <GraphIcon size={16} /> },
        { id: "p:new", title: "Create a graph", href: "/graphs/new", icon: <GraphIcon size={16} /> },
        { id: "p:query", title: "Query console", href: graph ? graphPath(graph, "query") : "/query", icon: <TerminalWindowIcon size={16} /> },
        { id: "p:grants", title: "Grants", href: "/grants", icon: <ShieldCheckIcon size={16} /> },
        { id: "p:agents", title: "Connect an agent (MCP)", href: "/agents", icon: <RobotIcon size={16} /> },
        { id: "p:traffic", title: "Traffic", breadcrumbs: ["Observability"], href: "/observability", icon: <ChartLineIcon size={16} /> },
        { id: "p:queries", title: "Slow queries", breadcrumbs: ["Observability"], href: "/observability/queries", icon: <ChartLineIcon size={16} /> },
        { id: "p:topology", title: "Partitions and index shards", breadcrumbs: ["Observability"], href: "/observability/topology", icon: <ChartLineIcon size={16} /> },
        { id: "p:settings", title: "Instance settings", href: "/settings", icon: <GearIcon size={16} /> },
      ] },
    ];
    const lower = needle.toLowerCase();
    const matching = all
      .map((g) => ({ ...g, items: g.items.filter((i) => !lower || i.title.toLowerCase().includes(lower)) }))
      .filter((g) => g.items.length > 0);
    // A pasted entity id opens that entity in the graph you are in.
    if (graph && isEntityId(needle)) {
      matching.unshift({ id: "entity", label: "Entity", items: [{ id: `e:${needle}`, title: needle, breadcrumbs: [graph], href: graphPath(graph, "entities", needle), icon: <CubeIcon size={16} /> }] });
    }
    return matching;
  }, [graphs, graph, needle]);
  const go = (item: PaletteItem, newTab = false): void => {
    onOpenChange(false);
    setQuery("");
    if (newTab) window.open(item.href, "_blank");
    else navigate(item.href);
  };
  return (
    <CommandPalette.Root
      open={open}
      onOpenChange={onOpenChange}
      items={groups}
      value={query}
      onValueChange={setQuery}
      itemToStringValue={(g) => g.label}
      getSelectableItems={(gs) => gs.flatMap((g) => g.items)}
      onSelect={(item, { newTab }) => go(item, newTab)}
    >
      <CommandPalette.Input placeholder={graph ? "Jump to a graph or a page, or paste an entity id…" : "Jump to a graph or a page…"} />
      <CommandPalette.List>
        <CommandPalette.Results>
          {(group: PaletteGroup) => (
            <CommandPalette.Group key={group.id} items={group.items}>
              <CommandPalette.GroupLabel>{group.label}</CommandPalette.GroupLabel>
              <CommandPalette.Items>
                {(item: PaletteItem) => (
                  <CommandPalette.ResultItem
                    key={item.id}
                    value={item}
                    title={item.title}
                    breadcrumbs={item.breadcrumbs}
                    icon={item.icon}
                    onClick={(e) => go(item, e.metaKey || e.ctrlKey)}
                  />
                )}
              </CommandPalette.Items>
            </CommandPalette.Group>
          )}
        </CommandPalette.Results>
        <CommandPalette.Empty>Nothing matches “{query}”</CommandPalette.Empty>
      </CommandPalette.List>
      <CommandPalette.Footer />
    </CommandPalette.Root>
  );
}
