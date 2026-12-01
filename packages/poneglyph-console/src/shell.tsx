import { Badge, Button, CommandPalette, DropdownMenu, LinkButton, Sidebar, Tooltip, TooltipProvider } from "@cloudflare/kumo";
import {
  ArrowSquareOutIcon, CaretUpDownIcon, CopyIcon, DatabaseIcon, GearIcon, GraphIcon, MagnifyingGlassIcon, QuestionIcon,
  RobotIcon, ShieldCheckIcon, SignOutIcon, TerminalWindowIcon, UserIcon,
} from "@phosphor-icons/react";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { entities, graphs, instance } from "./data.ts";
import { HeaderTarget } from "./layout.tsx";
import { graphPath, navigate } from "./router.ts";
import { DOCS } from "./ui.tsx";

// The console's frame, in the style of the Cloudflare dashboard: a sidebar of Poneglyph's own pages
// and a top bar. It is the instance's own console, so nothing in it poses as part of Cloudflare's.

export type Section = "graphs" | "query" | "grants" | "agents" | "settings";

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
        <Palette open={searching} onOpenChange={setSearching} />
      </HeaderTarget.Provider>
    </TooltipProvider>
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
            <Sidebar.MenuButton icon={TerminalWindowIcon} href={graphPath(graph ?? graphs[0]!.id, "query")} active={section === "query"}>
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
  return (
    <DropdownMenu>
      <DropdownMenu.Trigger
        render={
          <button type="button" aria-label="Instance menu" className="flex w-full min-w-0 items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-kumo-tint">
            <span className="flex min-w-0 flex-col overflow-hidden">
              <span className="truncate text-xs leading-tight text-kumo-subtle">Poneglyph {instance.version}</span>
              <span className="truncate text-sm leading-snug font-medium text-kumo-default">{instance.name}</span>
            </span>
            <CaretUpDownIcon size={14} className="shrink-0 text-kumo-subtle" />
          </button>
        }
      />
      <DropdownMenu.Content align="start">
        <DropdownMenu.Item icon={GearIcon} onClick={() => navigate("/settings")}>Instance settings</DropdownMenu.Item>
        <DropdownMenu.Item icon={CopyIcon} onClick={() => void navigator.clipboard.writeText(`PONEGLYPH: bindings.worker({ worker: "${instance.name}", props: { clientId: "my-app" } })`)}>
          Copy the binding for an app
        </DropdownMenu.Item>
        <DropdownMenu.Separator />
        <DropdownMenu.Item icon={ArrowSquareOutIcon} onClick={() => window.open(`https://dash.cloudflare.com/?to=/:account/workers/services/view/${instance.name}/production`, "_blank", "noopener")}>
          Open its Worker in the Cloudflare dashboard
        </DropdownMenu.Item>
      </DropdownMenu.Content>
    </DropdownMenu>
  );
}

function HeaderActions() {
  return (
    <div className="ml-auto flex shrink-0 items-center gap-1">
      <Tooltip
        content={<span className="block max-w-72">One Piece counts, schema and entities are real, from the corpus. The other graphs, index lag, shards and segments are illustrative until the console API exists.</span>}
        render={<span className="mr-2 inline-flex"><Badge variant="outline">Sample data</Badge></span>}
      />
      <LinkButton variant="ghost" href="/agents" className="group h-8 text-sm" icon={<RobotIcon size={16} className="opacity-50 group-hover:opacity-100" />}>
        Connect an agent
      </LinkButton>
      <LinkButton variant="ghost" href={DOCS} external className="group h-8 text-sm" icon={<QuestionIcon size={16} className="opacity-50 group-hover:opacity-100" />}>
        Docs
      </LinkButton>
      <UserMenu />
    </div>
  );
}

function UserMenu() {
  return (
    <DropdownMenu>
      <DropdownMenu.Trigger
        render={<Button variant="ghost" shape="square" aria-label="Your account" className="group size-8" icon={<UserIcon size={17} className="opacity-50 group-hover:opacity-100" />} />}
      />
      <DropdownMenu.Content align="end">
        <div className="max-w-56 truncate px-2 py-1.5 text-xs text-kumo-subtle">{instance.access.user}</div>
        <DropdownMenu.Separator />
        <DropdownMenu.Item icon={GearIcon} onClick={() => navigate("/settings")}>Instance settings</DropdownMenu.Item>
        <DropdownMenu.Item icon={SignOutIcon} onClick={() => window.location.assign("/cdn-cgi/access/logout")}>Sign out</DropdownMenu.Item>
      </DropdownMenu.Content>
    </DropdownMenu>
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
