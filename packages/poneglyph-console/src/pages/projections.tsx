import { Badge, Banner, Breadcrumbs, Button, Dialog, Empty, Input, LayerCard, Table } from "@cloudflare/kumo";
import { ArrowsClockwiseIcon, ClockCounterClockwiseIcon, PauseIcon, PlayIcon, TrashIcon } from "@phosphor-icons/react";
import { useEffect, useState } from "react";
import {
  backfillProjectionApi, discardDeadLettersApi, loadDeadLettersApi, replayProjectionApi,
  startProjectionApi, stopProjectionApi, useAllProjections, useGraphs, useProjections,
  type GraphDetail, type ProjectionBackfillSince, type ProjectionDeadLetter, type ProjectionState, type Resource,
} from "../api.ts";
import { compact, duration, since, whole } from "../format.ts";
import { Crumbs, Page, PageHeader, SectionTitle, Stat, TableCard } from "../layout.tsx";
import { graphPath } from "../router.ts";
import { Code, LoadingRows, None, Problem } from "../ui.tsx";
import { Lag } from "./graphs.tsx";

const EXAMPLE_CONFIG = `// cloudflare.config.ts
export default defineConfig({
  worker: poneglyph({
    name: "my-db",
    entrypoint,
    grants,
    projections: {
      "entities-r2": {
        graph: "onepiece",
        select: { entityKind: "onepiece:class:crew" },
        // Writes entities/{ns}/{kind}/{id}.json by default
        sink: { kind: "r2", bucket: "my-entities-export" },
      },
      "crew-sync": {
        graph: "onepiece",
        select: { entityKind: "onepiece:class:crew", fields: ["onepiece:bounty"] },
        sink: { kind: "worker", worker: "crew-projector", entrypoint: "CrewProjector" },
      },
    },
  }),
});`;

type SelectedDlq = Readonly<{ graph: string; name: string }>;
type BackfillTarget = Readonly<{ graph: string; name: string }>;

export function projectionHref(name: string, graph?: string, includeGraphQuery = false): string {
  const base = `/projections/${encodeURIComponent(name)}`;
  if (!includeGraphQuery || graph === undefined) return base;
  return `${base}?graph=${encodeURIComponent(graph)}`;
}

export function ProjectionsPage() {
  const projections = useAllProjections();
  const graphs = useGraphs();
  const writableGraphs = new Set((graphs.data ?? []).filter((g) => g.permissions.includes("write")).map((g) => g.id));

  return (
    <Page>
      <Crumbs>
        <Breadcrumbs>
          <Breadcrumbs.Current>Projections</Breadcrumbs.Current>
        </Breadcrumbs>
      </Crumbs>
      <PageHeader
        title="Projections"
        subtitle="Asynchronous pipelines watching published watermarks across graphs to push entity changes to Worker RPC sinks or R2."
      />
      <ProjectionsPanel
        projections={projections}
        showGraphColumn
        canWriteGraph={(graphId) => writableGraphs.has(graphId)}
        emptyTitle="No projections configured"
      />
    </Page>
  );
}

export function ProjectionsTab({ graphId, graph }: { graphId: string; graph: GraphDetail | undefined }) {
  const projections = useProjections(graphId);
  const canWrite = graph?.permissions.includes("write") ?? false;

  return (
    <Page>
      <ProjectionsPanel
        projections={projections}
        showGraphColumn={false}
        canWriteGraph={() => canWrite}
        emptyTitle="No projections configured for this graph"
      />
    </Page>
  );
}

function ProjectionsPanel({
  projections,
  showGraphColumn,
  canWriteGraph,
  emptyTitle,
}: {
  projections: Resource<readonly ProjectionState[]>;
  showGraphColumn: boolean;
  canWriteGraph: (graphId: string) => boolean;
  emptyTitle: string;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState<Error | null>(null);
  const [expanded, setExpanded] = useState<SelectedDlq | null>(null);
  const [deadLetters, setDeadLetters] = useState<readonly ProjectionDeadLetter[] | null>(null);
  const [loadingDlq, setLoadingDlq] = useState(false);
  const [backfillTarget, setBackfillTarget] = useState<BackfillTarget | null>(null);

  const items = projections.data ?? [];
  const runningCount = items.filter((p) => p.status === "running").length;
  const deliveredEntities = items.reduce((n, p) => n + p.counters.deliveredEntities, 0);
  const totalDeadLetters = items.reduce((n, p) => n + p.counters.deadLetters, 0);

  // If a wildcard projection name appears on multiple graphs, include ?graph= in its link.
  const nameCounts = new Map<string, number>();
  for (const item of items) nameCounts.set(item.name, (nameCounts.get(item.name) ?? 0) + 1);

  async function refreshDeadLetters(target: SelectedDlq) {
    setLoadingDlq(true);
    try {
      setDeadLetters(await loadDeadLettersApi(target.graph, target.name));
    } catch (error) {
      setActionError(error instanceof Error ? error : new Error(String(error)));
    } finally {
      setLoadingDlq(false);
    }
  }

  useEffect(() => {
    if (expanded !== null) void refreshDeadLetters(expanded);
    else setDeadLetters(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- re-fetch only when the selected (graph, projection) identity changes
  }, [expanded?.graph, expanded?.name]);

  async function runAction(key: string, fn: () => Promise<unknown>, reloadDlqFor?: SelectedDlq) {
    setBusy(key);
    setActionError(null);
    try {
      await fn();
      projections.reload();
      if (reloadDlqFor !== undefined && expanded !== null && expanded.graph === reloadDlqFor.graph && expanded.name === reloadDlqFor.name) {
        await refreshDeadLetters(reloadDlqFor);
      }
    } catch (error) {
      setActionError(error instanceof Error ? error : new Error(String(error)));
    } finally {
      setBusy(null);
    }
  }

  function triggerAction(key: string, fn: (graph: string, name: string) => Promise<unknown>, graph: string, name: string) {
    void runAction(key, () => fn(graph, name));
  }

  function triggerDeadLetterReplay(target: SelectedDlq, deliveryId: string) {
    void runAction(
      `replay-one:${deliveryId}`,
      () => replayProjectionApi(target.graph, target.name, { mode: "dead-letters", deliveryIds: [deliveryId] }),
      target,
    );
  }

  function triggerDeadLetterDiscard(target: SelectedDlq, deliveryId: string) {
    void runAction(
      `discard-one:${deliveryId}`,
      () => discardDeadLettersApi(target.graph, target.name, [deliveryId]),
      target,
    );
  }

  if (projections.error && projections.data === undefined) {
    return <Problem error={projections.error} onRetry={projections.reload} />;
  }

  if (projections.data !== undefined && items.length === 0) {
    return (
      <Empty
        title={emptyTitle}
        description="Declare projections statically in cloudflare.config.ts to stream watermark-sealed entity changes to a bound Worker RPC sink or an R2 bucket."
        contents={<Code lang="typescript" code={EXAMPLE_CONFIG} />}
      />
    );
  }

  const colCount = showGraphColumn ? 10 : 9;

  return (
    <>
      <LayerCard className="p-0">
        <div className="grid grid-cols-2 divide-kumo-line md:grid-cols-4 md:divide-x">
          <Stat label="Projections" value={projections.data ? whole(items.length) : undefined} note={showGraphColumn ? "across readable graphs" : "configured for this graph"} />
          <Stat label="Running" value={projections.data ? whole(runningCount) : undefined} note={projections.data ? `${items.length - runningCount} paused or errored` : undefined} />
          <Stat label="Delivered entities" value={projections.data ? compact(deliveredEntities) : undefined} note="across live, backfill, and replay" />
          <Stat label="Dead letters" value={projections.data ? whole(totalDeadLetters) : undefined} note="batches awaiting replay or discard" />
        </div>
      </LayerCard>

      {actionError && <Problem error={actionError} onRetry={() => setActionError(null)} />}

      <section className="flex flex-col gap-3">
        <div className="flex items-center justify-between gap-3">
          <SectionTitle
            title="Configured projections"
            note="Projections watch each graph's published watermark, deduplicate changed entity IDs per batch, and deliver them asynchronously without slowing writes."
          />
          <Button
            variant="secondary"
            size="sm"
            icon={<ArrowsClockwiseIcon />}
            onClick={() => {
              projections.reload();
              if (expanded !== null) void refreshDeadLetters(expanded);
            }}
          >
            Refresh
          </Button>
        </div>

        <TableCard>
          <Table className="whitespace-nowrap">
            <Table.Header>
              <Table.Row>
                <Table.Head>Projection</Table.Head>
                {showGraphColumn && <Table.Head>Graph</Table.Head>}
                <Table.Head>Status</Table.Head>
                <Table.Head>Sink</Table.Head>
                <Table.Head>Selector</Table.Head>
                <Table.Head>Lag</Table.Head>
                <Table.Head>Backfill</Table.Head>
                <Table.Head>Delivered</Table.Head>
                <Table.Head>Dead letters</Table.Head>
                <Table.Head className="text-right">Controls</Table.Head>
              </Table.Row>
            </Table.Header>
            <Table.Body>
              {projections.data === undefined && <LoadingRows columns={colCount} rows={2} />}
              {items.map((p) => {
                const rowKey = `${p.graph}/${p.name}`;
                const canWrite = canWriteGraph(p.graph);
                const isOpen = expanded !== null && expanded.graph === p.graph && expanded.name === p.name;
                const multiGraph = (nameCounts.get(p.name) ?? 0) > 1;
                const detailHref = projectionHref(p.name, p.graph, multiGraph || !showGraphColumn);
                return (
                  <Table.Row key={rowKey}>
                    <Table.Cell className="font-mono text-sm font-medium text-kumo-default">
                      <div>
                        <a className="text-kumo-link hover:underline" href={detailHref}>
                          {p.name}
                        </a>
                      </div>
                      {p.lastDeliveryAt !== null && (
                        <div className="text-xs font-normal text-kumo-subtle">last delivered {since(p.lastDeliveryAt)}</div>
                      )}
                    </Table.Cell>
                    {showGraphColumn && (
                      <Table.Cell className="font-mono text-sm">
                        <a className="text-kumo-link hover:underline" href={graphPath(p.graph, "projections")}>
                          {p.graph}
                        </a>
                      </Table.Cell>
                    )}
                    <Table.Cell>
                      <StatusBadge status={p.status} />
                    </Table.Cell>
                    <Table.Cell className="font-mono text-xs text-kumo-subtle">
                      {p.sink.kind === "worker"
                        ? `worker:${p.sink.worker}${p.sink.entrypoint ? `.${p.sink.entrypoint}` : ""}`
                        : `r2:${p.sink.bucket}${p.sink.prefix ? `/${p.sink.prefix}` : ""}`}
                    </Table.Cell>
                    <Table.Cell className="text-xs text-kumo-subtle">
                      <SelectorSummary select={p.select} />
                    </Table.Cell>
                    <Table.Cell>
                      <ProjectionLag projection={p} />
                      <div className="font-mono text-xs text-kumo-subtle">
                        wm {whole(p.cursorWatermark)} / {whole(p.graphWatermark)}
                      </div>
                    </Table.Cell>
                    <Table.Cell>
                      <BackfillBadge backfill={p.backfill} />
                    </Table.Cell>
                    <Table.Cell>
                      <div className="text-sm">{compact(p.counters.deliveredEntities)} entities</div>
                      <div className="text-xs text-kumo-subtle">
                        {whole(p.counters.deliveredBatches)} batches
                        {p.counters.pendingBatches > 0 ? ` · ${whole(p.counters.pendingBatches)} pending` : ""}
                      </div>
                    </Table.Cell>
                    <Table.Cell>
                      {p.counters.deadLetters === 0 ? (
                        <None />
                      ) : (
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => setExpanded(isOpen ? null : { graph: p.graph, name: p.name })}
                        >
                          <Badge variant="error">{whole(p.counters.deadLetters)}</Badge>
                          <span className="ml-1.5">{isOpen ? "Hide" : "Inspect"}</span>
                        </Button>
                      )}
                    </Table.Cell>
                    <Table.Cell className="text-right">
                      <div className="flex justify-end gap-1.5">
                        {p.status === "running" ? (
                          <Button
                            variant="secondary"
                            size="sm"
                            disabled={!canWrite || busy !== null}
                            icon={<PauseIcon />}
                            onClick={() => triggerAction(`stop:${rowKey}`, stopProjectionApi, p.graph, p.name)}
                          >
                            Stop
                          </Button>
                        ) : (
                          <Button
                            variant="primary"
                            size="sm"
                            disabled={!canWrite || busy !== null}
                            icon={<PlayIcon />}
                            onClick={() => triggerAction(`start:${rowKey}`, startProjectionApi, p.graph, p.name)}
                          >
                            Start
                          </Button>
                        )}
                        <Button
                          variant="secondary"
                          size="sm"
                          disabled={!canWrite || busy !== null}
                          icon={<ClockCounterClockwiseIcon />}
                          onClick={() => setBackfillTarget({ graph: p.graph, name: p.name })}
                        >
                          Backfill
                        </Button>
                      </div>
                    </Table.Cell>
                  </Table.Row>
                );
              })}
            </Table.Body>
          </Table>
        </TableCard>

        {items.filter((p) => p.lastError !== null).map((p) => (
          <Banner key={`err-${p.graph}/${p.name}`} variant="alert">
            <span className="font-mono font-medium">{showGraphColumn ? `${p.graph}/${p.name}` : p.name}</span>: {p.lastError}
          </Banner>
        ))}
      </section>

      {expanded !== null && (
        <section className="flex flex-col gap-3">
          <div className="flex items-center justify-between gap-3">
            <SectionTitle
              title={`Dead letters · ${showGraphColumn ? `${expanded.graph}/${expanded.name}` : expanded.name}`}
              note="Batches that exhausted delivery retries. Fix the downstream sink Worker, then replay or discard them."
            />
            <div className="flex gap-2">
              <Button
                variant="primary"
                size="sm"
                disabled={!canWriteGraph(expanded.graph) || busy !== null || (deadLetters?.length ?? 0) === 0}
                onClick={() => void runAction(`replay-dlq:${expanded.graph}/${expanded.name}`, () => replayProjectionApi(expanded.graph, expanded.name, { mode: "dead-letters" }), expanded)}
              >
                Replay all
              </Button>
              <Button
                variant="outline"
                size="sm"
                icon={<TrashIcon />}
                disabled={!canWriteGraph(expanded.graph) || busy !== null || (deadLetters?.length ?? 0) === 0}
                onClick={() => void runAction(`discard-dlq:${expanded.graph}/${expanded.name}`, () => discardDeadLettersApi(expanded.graph, expanded.name), expanded)}
              >
                Discard all
              </Button>
            </div>
          </div>

          <TableCard>
            <Table className="whitespace-nowrap">
              <Table.Header>
                <Table.Row>
                  <Table.Head>Delivery</Table.Head>
                  <Table.Head>Reason</Table.Head>
                  <Table.Head>Entities</Table.Head>
                  <Table.Head>Attempts</Table.Head>
                  <Table.Head>Last error</Table.Head>
                  <Table.Head>Failed</Table.Head>
                  <Table.Head className="text-right">Actions</Table.Head>
                </Table.Row>
              </Table.Header>
              <Table.Body>
                {loadingDlq && deadLetters === null && <LoadingRows columns={7} rows={2} />}
                {deadLetters?.length === 0 && (
                  <Table.Row>
                    <Table.Cell colSpan={7} className="text-center text-kumo-subtle">
                      No dead letters remaining.
                    </Table.Cell>
                  </Table.Row>
                )}
                {deadLetters?.map((d) => (
                  <Table.Row key={d.deliveryId}>
                    <Table.Cell className="font-mono text-xs">{d.deliveryId.slice(0, 8)}…</Table.Cell>
                    <Table.Cell><Badge variant="outline">{d.reason}</Badge></Table.Cell>
                    <Table.Cell className="font-mono text-xs" title={d.entities.join(", ")}>
                      {d.entities.slice(0, 3).join(", ")}
                      {d.entities.length > 3 ? ` (+${d.entities.length - 3})` : ""}
                    </Table.Cell>
                    <Table.Cell>{whole(d.attempts)}</Table.Cell>
                    <Table.Cell className="max-w-[340px] truncate text-xs text-kumo-danger" title={d.lastError}>
                      {d.lastError}
                    </Table.Cell>
                    <Table.Cell className="text-xs text-kumo-subtle">{since(d.failedAt)}</Table.Cell>
                    <Table.Cell className="text-right">
                      <div className="flex justify-end gap-1.5">
                        <Button
                          variant="secondary"
                          size="sm"
                          disabled={!canWriteGraph(expanded.graph) || busy !== null}
                          onClick={() => triggerDeadLetterReplay(expanded, d.deliveryId)}
                        >
                          Replay
                        </Button>
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={!canWriteGraph(expanded.graph) || busy !== null}
                          onClick={() => triggerDeadLetterDiscard(expanded, d.deliveryId)}
                        >
                          Discard
                        </Button>
                      </div>
                    </Table.Cell>
                  </Table.Row>
                ))}
              </Table.Body>
            </Table>
          </TableCard>
        </section>
      )}

      <BackfillDialog
        open={backfillTarget !== null}
        onOpenChange={(open) => { if (!open) setBackfillTarget(null); }}
        graph={backfillTarget?.graph ?? ""}
        projection={backfillTarget?.name ?? ""}
        busy={busy !== null}
        onConfirm={async (sinceValue) => {
          if (backfillTarget === null) return;
          const target = backfillTarget;
          await runAction(`backfill:${target.graph}/${target.name}`, () => backfillProjectionApi(target.graph, target.name, sinceValue));
          setBackfillTarget(null);
        }}
      />
    </>
  );
}

type BackfillPreset = "current" | "1h" | "24h" | "7d" | "custom" | "beginning";

const BACKFILL_OPTIONS: readonly Readonly<{
  id: BackfillPreset;
  label: string;
  description: string;
}>[] = [
  {
    id: "current",
    label: "Current state (active entities)",
    description: "Scan the published index once and deliver every active matching entity. Fastest; skips retracted entities.",
  },
  {
    id: "1h",
    label: "Last 1 hour",
    description: "Reprocess every write and retraction in the partition log from the past hour.",
  },
  {
    id: "24h",
    label: "Last 24 hours",
    description: "Reprocess every write and retraction in the partition log from the past 24 hours.",
  },
  {
    id: "7d",
    label: "Last 7 days",
    description: "Reprocess every write and retraction in the partition log from the past 7 days.",
  },
  {
    id: "custom",
    label: "Custom date & time",
    description: "Pick an exact point in time to replay the partition log from.",
  },
  {
    id: "beginning",
    label: "From the beginning",
    description: "Reset partition cursors to 0 and replay every historical write and retraction from watermark 0.",
  },
];

function defaultCustomLocal(): string {
  const d = new Date(Date.now() - 3_600_000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function BackfillDialog({
  open,
  onOpenChange,
  graph,
  projection,
  busy,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  graph: string;
  projection: string;
  busy: boolean;
  onConfirm: (since: ProjectionBackfillSince) => Promise<void>;
}) {
  const [preset, setPreset] = useState<BackfillPreset>("current");
  const [customTime, setCustomTime] = useState<string>(defaultCustomLocal);
  const [validationError, setValidationError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setPreset("current");
      setCustomTime(defaultCustomLocal());
      setValidationError(null);
    }
  }, [open]);

  function resolveSince(): ProjectionBackfillSince | null {
    const now = Date.now();
    switch (preset) {
      case "current": return "current";
      case "1h": return Math.max(0, now - 3_600_000);
      case "24h": return Math.max(0, now - 86_400_000);
      case "7d": return Math.max(0, now - 7 * 86_400_000);
      case "beginning": return 0;
      case "custom": {
        const parsed = Date.parse(customTime);
        if (!Number.isFinite(parsed) || parsed < 0) {
          setValidationError("Choose a valid date and time.");
          return null;
        }
        return Math.floor(parsed);
      }
    }
  }

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog className="w-[540px] max-w-[calc(100vw-2rem)] p-6">
        <Dialog.Title className="text-lg font-semibold">Backfill {projection}</Dialog.Title>
        <Dialog.Description className="mt-1 text-sm text-kumo-subtle">
          Choose how far back to backfill <span className="font-mono text-kumo-default">{graph}</span>. Live updates continue while the backfill runs.
        </Dialog.Description>

        <div className="mt-4 flex flex-col gap-2">
          {BACKFILL_OPTIONS.map((opt) => {
            const selected = preset === opt.id;
            return (
              <label
                key={opt.id}
                className={`flex cursor-pointer items-start gap-3 rounded-lg border px-3 py-2.5 transition-colors ${
                  selected
                    ? "border-kumo-brand bg-kumo-elevated"
                    : "border-kumo-line hover:bg-kumo-recessed"
                }`}
              >
                <input
                  type="radio"
                  name="backfill-range"
                  className="mt-1 accent-kumo-brand"
                  checked={selected}
                  onChange={() => {
                    setPreset(opt.id);
                    setValidationError(null);
                  }}
                />
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-medium text-kumo-default">{opt.label}</div>
                  <div className="text-xs text-kumo-subtle">{opt.description}</div>
                  {opt.id === "custom" && selected && (
                    <div className="mt-2">
                      <Input
                        type="datetime-local"
                        aria-label="Backfill start date and time"
                        value={customTime}
                        onChange={(e) => {
                          setCustomTime(e.target.value);
                          setValidationError(null);
                        }}
                      />
                    </div>
                  )}
                </div>
              </label>
            );
          })}
        </div>

        {validationError && <div className="mt-2 text-xs text-kumo-danger">{validationError}</div>}

        <div className="mt-5 flex justify-end gap-2">
          <Dialog.Close render={<Button variant="secondary" disabled={busy}>Cancel</Button>} />
          <Button
            variant="primary"
            disabled={busy}
            icon={<ClockCounterClockwiseIcon />}
            onClick={() => {
              const value = resolveSince();
              if (value !== null) void onConfirm(value);
            }}
          >
            {busy ? "Starting…" : "Start backfill"}
          </Button>
        </div>
      </Dialog>
    </Dialog.Root>
  );
}

export function ProjectionLag({ projection }: { projection: ProjectionState }) {
  if (projection.lagMs === null) {
    return projection.graphWatermark > 0
      ? <Badge variant="outline">Not synced</Badge>
      : <None />;
  }
  return <Lag ms={projection.lagMs} />;
}

export function StatusBadge({ status }: { status: ProjectionState["status"] }) {
  if (status === "running") return <Badge variant="primary" appearance="dot">Running</Badge>;
  if (status === "error") return <Badge variant="error" appearance="dot">Error</Badge>;
  return <Badge variant="neutral" appearance="dot">Stopped</Badge>;
}

export function BackfillBadge({ backfill }: { backfill: ProjectionState["backfill"] }) {
  if (backfill.status === "idle") return <None />;
  if (backfill.status === "running") {
    return <Badge variant="warning" appearance="dot">Running · {compact(backfill.processed)}</Badge>;
  }
  const elapsed = backfill.startedAt !== null && backfill.finishedAt !== null
    ? ` (${duration(Math.max(0, backfill.finishedAt - backfill.startedAt))})`
    : "";
  return <Badge variant="outline">Done · {compact(backfill.processed)}{elapsed}</Badge>;
}

export function SelectorSummary({ select }: { select: ProjectionState["select"] }) {
  const parts: string[] = [];
  if (select.entityKinds.length > 0) parts.push(`kind: ${select.entityKinds.join(", ")}`);
  if (select.fields.length > 0) parts.push(`fields: ${select.fields.join(", ")}`);
  if (select.where !== null) parts.push(`where: ${select.where}`);
  if (parts.length === 0) return <span className="text-kumo-subtle">all entities</span>;
  return <span className="font-mono">{parts.join(" · ")}</span>;
}
