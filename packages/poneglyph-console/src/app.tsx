import { LinkButton, SkeletonLine } from "@cloudflare/kumo";
import { lazy, Suspense, useEffect } from "react";
import { useGraphs } from "./api.ts";
import { Divider, Page, PageHeader } from "./layout.tsx";
import { AgentsPage } from "./pages/agents.tsx";
import { EntityPage } from "./pages/entity.tsx";
import { TermPage } from "./pages/term.tsx";
import { GrantsPage } from "./pages/grants.tsx";
import { GraphPage, type GraphTab } from "./pages/graph.tsx";
import { GraphsPage } from "./pages/graphs.tsx";
import { NewGraphPage } from "./pages/new-graph.tsx";
import type { ObservabilityTab } from "./pages/observability.tsx";
import { SettingsPage } from "./pages/settings.tsx";
import { graphPath, interceptLinks, navigate, useLocation } from "./router.ts";
import { Shell, type Section } from "./shell.tsx";

// Observability brings its charts, so it loads when it is opened, not with the console.
const ObservabilityPage = lazy(() => import("./pages/observability.tsx").then((m) => ({ default: m.ObservabilityPage })));

type Route =
  | { page: "graphs" }
  | { page: "new-graph" }
  | { page: "graph"; graph: string; tab: GraphTab }
  | { page: "entity"; graph: string; entity: string }
  | { page: "term"; graph: string; term: string }
  | { page: "query" }
  | { page: "grants" }
  | { page: "agents" }
  | { page: "settings" }
  | { page: "observability"; tab: ObservabilityTab }
  | { page: "missing" };

function route(url: URL): Route {
  const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  const [first, graph, tab, entity] = parts;
  if (!first) return { page: "graphs" };
  if (first === "graphs" && !graph) return { page: "graphs" };
  if (first === "graphs" && graph === "new" && parts.length === 2) return { page: "new-graph" };
  if (first === "graphs" && graph && tab === "entities" && entity) return { page: "entity", graph, entity };
  if (first === "graphs" && graph && tab === "schema" && entity) return { page: "term", graph, term: entity };
  if (first === "graphs" && graph && parts.length <= 3) {
    const t = (tab ?? "overview") as GraphTab;
    if (["overview", "schema", "entities", "query", "settings"].includes(t)) return { page: "graph", graph, tab: t };
  }
  if (parts.length === 1 && (first === "query" || first === "grants" || first === "agents" || first === "settings")) return { page: first };
  if (first === "observability" && parts.length <= 2) {
    const tab = graph ?? "traffic";
    if (tab === "traffic" || tab === "queries" || tab === "topology") return { page: "observability", tab };
  }
  return { page: "missing" };
}

function sectionOf(current: Route): Section | undefined {
  switch (current.page) {
    case "graphs":
    case "new-graph":
    case "entity":
    case "term": return "graphs";
    case "graph": return current.tab === "query" ? "query" : "graphs";
    case "query":
    case "grants":
    case "agents":
    case "settings":
    case "observability": return current.page;
    case "missing": return undefined;
  }
}

export function App() {
  const url = useLocation();
  const current = route(url);

  const graphs = useGraphs();
  useEffect(() => interceptLinks(), []);
  // The query console has one home per graph; /query opens the first graph's.
  const first = graphs.data?.[0]?.id;
  useEffect(() => {
    if (current.page === "query" && first !== undefined) navigate(graphPath(first, "query"), { replace: true });
  }, [current.page, first]);

  const graph = current.page === "graph" || current.page === "entity" || current.page === "term" ? current.graph : undefined;
  return (
    <Shell section={sectionOf(current)} graph={graph}>
      <Content current={current} url={url} />
    </Shell>
  );
}

function Content({ current, url }: { current: Route; url: URL }) {
  switch (current.page) {
    case "graphs": return <GraphsPage />;
    case "new-graph": return <NewGraphPage />;
    case "graph": return <GraphPage graphId={current.graph} tab={current.tab} url={url} />;
    case "entity": return <EntityPage graphId={current.graph} entityId={current.entity} />;
    case "term": return <TermPage graphId={current.graph} termId={current.term} />;
    case "grants": return <GrantsPage />;
    case "agents": return <AgentsPage />;
    case "settings": return <SettingsPage />;
    case "observability": return (
      <Suspense fallback={<Page><SkeletonLine className="h-40" /></Page>}>
        <ObservabilityPage tab={current.tab} url={url} />
      </Suspense>
    );
    case "query": return <NoGraphToQuery />;
    case "missing": return (
      <Page>
        <PageHeader title="Nothing here" subtitle={<>This instance has no page at <span className="font-mono">{url.pathname}</span>. <a className="text-kumo-link underline" href="/graphs">See its graphs</a>.</>} />
        <Divider />
      </Page>
    );
  }
}

/** /query before the graphs have answered, or on an instance with none. */
function NoGraphToQuery() {
  const { data } = useGraphs();
  if (data === undefined || data.length > 0) return null;
  return (
    <Page>
      <PageHeader title="Query" subtitle="Queries run against one graph, and this instance has none yet." actions={<LinkButton variant="primary" href="/graphs/new">Create graph</LinkButton>} />
      <Divider />
    </Page>
  );
}
