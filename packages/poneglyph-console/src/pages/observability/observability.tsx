import { Breadcrumbs } from "@cloudflare/kumo";
import { ChartLineIcon } from "@phosphor-icons/react";
import { Crumbs, TabBar } from "../../layout.tsx";
import { RangePicker } from "../../observe.tsx";
import { QueriesTab } from "./queries.tsx";
import { TopologyTab } from "./topology.tsx";
import { TrafficTab } from "./traffic.tsx";

// How the instance is doing: its traffic by graph, client, operation and outcome, its queries by
// shape, and each graph's partitions and index shards. Topology is what storage reports now.

export type ObservabilityTab = "traffic" | "queries" | "topology";

export function ObservabilityPage({ tab, url }: { tab: ObservabilityTab; url: URL }) {
  // Each tab keeps the parameters it understands, so moving between them keeps the range and graph.
  const keep = (path: string, names: readonly string[]): string => {
    const next = new URLSearchParams();
    for (const name of names) {
      const value = url.searchParams.get(name);
      if (value) next.set(name, value);
    }
    return next.size === 0 ? path : `${path}?${next}`;
  };
  const tabs = [
    { value: "traffic", label: "Traffic", href: keep("/observability", ["range", "by", "graph", "client", "operation", "outcome"]) },
    { value: "queries", label: "Queries", href: keep("/observability/queries", ["range", "graph", "client"]) },
    { value: "topology", label: "Topology", href: keep("/observability/topology", ["graph"]) },
  ];
  return (
    <>
      <Crumbs>
        <Breadcrumbs>
          <Breadcrumbs.Current icon={<ChartLineIcon size={16} />}>Observability</Breadcrumbs.Current>
        </Breadcrumbs>
      </Crumbs>
      <TabBar tabs={tabs} value={tab} action={tab === "topology" ? undefined : <RangePicker url={url} />} />
      {tab === "traffic" && <TrafficTab url={url} />}
      {tab === "queries" && <QueriesTab url={url} />}
      {tab === "topology" && <TopologyTab url={url} />}
    </>
  );
}
