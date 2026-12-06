import { SkeletonLine } from "@cloudflare/kumo";
import { lazy, Suspense, useEffect } from "react";
import { Divider, Page, PageHeader } from "./layout.tsx";
import { AgentsPage } from "./pages/agents.tsx";
import { EntityPage } from "./pages/entity.tsx";
import { TermPage } from "./pages/term.tsx";
import { GrantsPage } from "./pages/grants.tsx";
import { GraphPage, type GraphTab } from "./pages/graph.tsx";
import { GraphsPage } from "./pages/graphs.tsx";
import { NewGraphPage } from "./pages/new-graph.tsx";
import { PlaygroundPage } from "./pages/playground.tsx";
import { ProjectionDetailPage } from "./pages/projection-detail.tsx";
import { ProjectionsPage } from "./pages/projections.tsx";
import type { ObservabilityTab } from "./pages/observability/observability.tsx";
import { SettingsPage } from "./pages/settings.tsx";
import { interceptLinks, useLocation } from "./router.ts";
import { Shell, type Section } from "./shell.tsx";

// Observability brings its charts, so it loads when it is opened, not with the console.
const ObservabilityPage = lazy(() => import("./pages/observability/observability.tsx").then((m) => ({ default: m.ObservabilityPage })));

type Route =
  | { page: "graphs" }
  | { page: "projections" }
  | { page: "projection"; name: string }
  | { page: "new-graph" }
  | { page: "graph"; graph: string; tab: GraphTab }
  | { page: "entity"; graph: string; entity: string }
  | { page: "term"; graph: string; term: string }
  | { page: "query"; saved?: string }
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
    const t = tab ?? "overview";
    if (t === "overview" || t === "schema" || t === "entities" || t === "query" || t === "projections" || t === "settings") {
      return { page: "graph", graph, tab: t };
    }
  }
  if (first === "projections" && graph && parts.length === 2) return { page: "projection", name: graph };
  if (first === "query" && parts.length <= 2) return graph ? { page: "query", saved: graph } : { page: "query" };
  if (parts.length === 1 && (first === "projections" || first === "grants" || first === "agents" || first === "settings")) return { page: first };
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
    case "graph": return "graphs";
    case "projections":
    case "projection": return "projections";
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

  useEffect(() => interceptLinks(), []);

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
    case "projections": return <ProjectionsPage />;
    case "projection": return <ProjectionDetailPage projectionName={current.name} url={url} />;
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
    case "query": return <PlaygroundPage savedId={current.saved} url={url} />;
    case "missing": return (
      <Page>
        <PageHeader title="Nothing here" subtitle={<>This instance has no page at <span className="font-mono">{url.pathname}</span>. <a className="text-kumo-link underline" href="/graphs">See its graphs</a>.</>} />
        <Divider />
      </Page>
    );
  }
}
