import { Badge, Button, CommandPalette, DropdownMenu, Sidebar, Tooltip, TooltipProvider } from "@cloudflare/kumo";
import {
  ArrowSquareOutIcon, BookOpenIcon, CaretUpDownIcon, CopyIcon, DatabaseIcon, GearIcon, GraphIcon, MagnifyingGlassIcon,
  RobotIcon, ShieldCheckIcon, TerminalWindowIcon, UserCircleIcon,
} from "@phosphor-icons/react";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { entities, graphs, instance } from "./data.ts";
import { AgentsPage } from "./pages/agents.tsx";
import { EntityPage } from "./pages/entity.tsx";
import { GrantsPage } from "./pages/grants.tsx";
import { GraphPage, type GraphTab } from "./pages/graph.tsx";
import { GraphsPage } from "./pages/graphs.tsx";
import { SettingsPage } from "./pages/settings.tsx";
import { graphPath, interceptLinks, navigate, useLocation } from "./router.ts";
import { DOCS, Kbd } from "./ui.tsx";

type Route =
  | { page: "graphs" }
  | { page: "graph"; graph: string; tab: GraphTab }
  | { page: "entity"; graph: string; entity: string }
  | { page: "query" }
  | { page: "grants" }
  | { page: "agents" }
  | { page: "settings" }
  | { page: "missing" };

function route(url: URL): Route {
  const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  const [first, graph, tab, entity] = parts;
  if (!first) return { page: "graphs" };
  if (first === "graphs" && !graph) return { page: "graphs" };
  if (first === "graphs" && graph && tab === "entities" && entity) return { page: "entity", graph, entity };
  if (first === "graphs" && graph && parts.length <= 3) {
    const t = (tab ?? "overview") as GraphTab;
    if (["overview", "schema", "entities", "query", "settings"].includes(t)) return { page: "graph", graph, tab: t };
  }
  if (parts.length === 1 && (first === "query" || first === "grants" || first === "agents" || first === "settings")) return { page: first };
  return { page: "missing" };
}

export function App() {
  const url = useLocation();
  const current = route(url);
  const [paletteOpen, setPaletteOpen] = useState(false);

  useEffect(() => interceptLinks(), []);
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setPaletteOpen((open) => !open);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  // The query console has one home per graph; /query opens the first graph's.
  useEffect(() => {
    if (current.page === "query") navigate(graphPath(graphs[0]!.id, "query"), { replace: true });
  }, [current.page]);

  const selectedGraph = current.page === "graph" || current.page === "entity" ? current.graph : undefined;

  return (
    <TooltipProvider>
      <Sidebar.Provider defaultOpen collapsible="icon" className="h-full">
        <div className="flex h-full w-full">
          <Navigation current={current} selectedGraph={selectedGraph} onSearch={() => setPaletteOpen(true)} />
          <div className="flex min-w-0 flex-1 flex-col bg-kumo-base">
            <TopBar />
            <main className="min-h-0 flex-1 overflow-y-auto">
              <Page current={current} url={url} />
            </main>
          </div>
        </div>
      </Sidebar.Provider>
      <Palette open={paletteOpen} onOpenChange={setPaletteOpen} />
    </TooltipProvider>
  );
}

function Page({ current, url }: { current: Route; url: URL }) {
  switch (current.page) {
    case "graphs": return <GraphsPage />;
    case "graph": return <GraphPage graphId={current.graph} tab={current.tab} url={url} />;
    case "entity": return <EntityPage graphId={current.graph} entityId={current.entity} />;
    case "grants": return <GrantsPage />;
    case "agents": return <AgentsPage />;
    case "settings": return <SettingsPage />;
    case "query": return null;
    case "missing": return (
      <div className="px-8 py-7">
        <h1 className="font-heading text-2xl font-semibold">Nothing here</h1>
        <p className="mt-2 text-kumo-subtle">This instance has no page at <span className="font-mono">{url.pathname}</span>. <a className="text-kumo-link underline" href="/graphs">See its graphs</a>.</p>
      </div>
    );
  }
}

function Navigation({ current, selectedGraph, onSearch }: { current: Route; selectedGraph?: string; onSearch: () => void }) {
  const inGraphs = current.page === "graphs" || current.page === "graph" || current.page === "entity";
  return (
    <Sidebar className="border-r border-kumo-line bg-kumo-elevated">
      <Sidebar.Header className="flex items-center gap-2.5 px-4 pt-4 pb-2">
        <img src="/poneglyph.svg" alt="" className="size-7 shrink-0" />
        <div className="flex min-w-0 flex-1 flex-col leading-tight">
          <span className="truncate text-base font-semibold text-kumo-default">{instance.name}</span>
          <span className="truncate text-xs text-kumo-subtle">Poneglyph {instance.version}</span>
        </div>
        <InstanceMenu />
      </Sidebar.Header>
      <div className="px-3 pb-2">
        <button
          type="button"
          onClick={onSearch}
          className="flex h-9 w-full items-center gap-2 rounded-lg bg-kumo-base px-2.5 text-left text-kumo-placeholder ring ring-kumo-line hover:ring-kumo-focus/40"
        >
          <MagnifyingGlassIcon size={16} />
          <span className="flex-1 truncate">Quick search…</span>
          <Kbd>⌘K</Kbd>
        </button>
      </div>
      <Sidebar.Content>
        <Sidebar.Group>
          <Sidebar.Menu>
            <Sidebar.MenuItem>
              <Sidebar.Collapsible defaultOpen>
                <Sidebar.CollapsibleTrigger
                  render={<Sidebar.MenuButton icon={GraphIcon} active={current.page === "graphs"} href="/graphs">Graphs<Sidebar.MenuChevron /></Sidebar.MenuButton>}
                />
                <Sidebar.CollapsibleContent>
                  <Sidebar.MenuSub>
                    {graphs.map((g) => (
                      <Sidebar.MenuSubButton key={g.id} href={graphPath(g.id)} active={selectedGraph === g.id}>
                        <span className="truncate">{g.id}</span>
                      </Sidebar.MenuSubButton>
                    ))}
                  </Sidebar.MenuSub>
                </Sidebar.CollapsibleContent>
              </Sidebar.Collapsible>
            </Sidebar.MenuItem>
            <Sidebar.MenuButton icon={TerminalWindowIcon} href={graphPath(selectedGraph ?? graphs[0]!.id, "query")}
              active={current.page === "graph" && current.tab === "query"}>
              Query
            </Sidebar.MenuButton>
          </Sidebar.Menu>
        </Sidebar.Group>
        <Sidebar.Group>
          <Sidebar.GroupLabel>Access</Sidebar.GroupLabel>
          <Sidebar.Menu>
            <Sidebar.MenuButton icon={ShieldCheckIcon} href="/grants" active={current.page === "grants"}>Grants</Sidebar.MenuButton>
            <Sidebar.MenuButton icon={RobotIcon} href="/agents" active={current.page === "agents"}>
              Agents (MCP)
              <Badge variant="outline" className="ml-auto">New</Badge>
            </Sidebar.MenuButton>
          </Sidebar.Menu>
        </Sidebar.Group>
        <Sidebar.Group>
          <Sidebar.GroupLabel>Instance</Sidebar.GroupLabel>
          <Sidebar.Menu>
            <Sidebar.MenuButton icon={GearIcon} href="/settings" active={current.page === "settings"}>Settings</Sidebar.MenuButton>
            <Sidebar.MenuButton icon={BookOpenIcon} href={DOCS} target="_blank">Docs</Sidebar.MenuButton>
          </Sidebar.Menu>
        </Sidebar.Group>
      </Sidebar.Content>
      <Sidebar.Footer className="flex items-center justify-between px-3 py-3">
        <Sidebar.Trigger />
        {inGraphs && <span className="text-xs text-kumo-subtle">{graphs.length} graphs</span>}
      </Sidebar.Footer>
    </Sidebar>
  );
}

function InstanceMenu() {
  return (
    <DropdownMenu>
      <DropdownMenu.Trigger render={<Button variant="ghost" size="sm" shape="square" icon={CaretUpDownIcon} aria-label="Instance menu" />} />
      <DropdownMenu.Content>
        <DropdownMenu.Item icon={ArrowSquareOutIcon} onClick={() => window.open(`https://dash.cloudflare.com/?to=/:account/workers/services/view/${instance.name}/production`, "_blank")}>
          Open in the Cloudflare dashboard
        </DropdownMenu.Item>
        <DropdownMenu.Item icon={CopyIcon} onClick={() => void navigator.clipboard.writeText(`PONEGLYPH: bindings.worker({ worker: "${instance.name}", props: { clientId: "my-app" } })`)}>
          Copy the binding for an app
        </DropdownMenu.Item>
        <DropdownMenu.Item icon={DatabaseIcon} onClick={() => navigate("/settings")}>Instance settings</DropdownMenu.Item>
      </DropdownMenu.Content>
    </DropdownMenu>
  );
}

function TopBar() {
  return (
    <header className="flex h-14 shrink-0 items-center justify-end gap-1 border-b border-kumo-line px-4">
      <Tooltip
        content="One Piece counts, schema and entities are real, from the corpus. The other graphs, index lag, shards and segments are illustrative until the console API exists."
        render={<span className="mr-auto"><Badge variant="warning">Draft · sample data</Badge></span>}
      />
      <Button variant="ghost" icon={RobotIcon} onClick={() => navigate("/agents")}>Connect an agent</Button>
      <Button variant="ghost" icon={BookOpenIcon} onClick={() => window.open(DOCS, "_blank")}>Docs</Button>
      <Tooltip
        content={`Signed in through Cloudflare Access as ${instance.access.user}`}
        render={<span className="ml-1 inline-flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-kumo-subtle"><UserCircleIcon size={20} /></span>}
      />
    </header>
  );
}

type PaletteItem = Readonly<{ id: string; title: string; breadcrumbs?: string[]; href: string; icon: ReactNode }>;
type PaletteGroup = Readonly<{ id: string; label: string; items: PaletteItem[] }>;

function Palette({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const [query, setQuery] = useState("");
  const all = useMemo<PaletteGroup[]>(() => [
    { id: "graphs", label: "Graphs", items: graphs.map((g) => ({ id: `g:${g.id}`, title: g.id, href: graphPath(g.id), icon: <GraphIcon size={16} /> })) },
    { id: "entities", label: "Entities", items: entities.map((e) => ({ id: `e:${e.id}`, title: e.name, breadcrumbs: [graphs[0]!.id, e.kind], href: graphPath(graphs[0]!.id, "entities", e.id), icon: <DatabaseIcon size={16} /> })) },
    { id: "pages", label: "Pages", items: [
      { id: "p:query", title: "Query console", href: graphPath(graphs[0]!.id, "query"), icon: <TerminalWindowIcon size={16} /> },
      { id: "p:grants", title: "Grants", href: "/grants", icon: <ShieldCheckIcon size={16} /> },
      { id: "p:agents", title: "Connect an agent (MCP)", href: "/agents", icon: <RobotIcon size={16} /> },
      { id: "p:settings", title: "Instance settings", href: "/settings", icon: <GearIcon size={16} /> },
    ] },
  ], []);
  const needle = query.trim().toLowerCase();
  const groups = all
    .map((g) => ({ ...g, items: g.items.filter((i) => !needle || i.title.toLowerCase().includes(needle) || i.breadcrumbs?.some((b) => b.includes(needle))) }))
    .filter((g) => g.items.length > 0);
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
      <CommandPalette.Input placeholder="Jump to a graph, an entity or a page…" />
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
