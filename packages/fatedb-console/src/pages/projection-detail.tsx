import { Badge, Banner, Breadcrumbs, Button, Empty, LayerCard, Select, Table } from "@cloudflare/kumo";
import { ArrowsClockwiseIcon, ClockCounterClockwiseIcon, PauseIcon, PlayIcon, TrashIcon } from "@phosphor-icons/react";
import { useEffect, useState } from "react";
import {
  backfillProjectionApi, discardDeadLettersApi, replayProjectionApi, startProjectionApi, stopProjectionApi,
  useAllProjections, useGraphs, useProjectionDetail,
  type ProjectionEvent, type ProjectionState,
} from "../api.ts";
import { compact, duration, since, whole } from "../format.ts";
import { Crumbs, Divider, Page, PageHeader, SectionTitle, Stat, TableCard } from "../layout.tsx";
import { graphPath, navigate } from "../router.ts";
import { LoadingRows, None, Problem } from "../ui.tsx";
import {
  BackfillBadge, BackfillDialog, ProjectionLag, projectionHref, SelectorSummary, StatusBadge,
} from "./projections.tsx";

export function ProjectionDetailPage({ projectionName, url }: { projectionName: string; url: URL }) {
  const all = useAllProjections();
  const graphs = useGraphs();
  const matches = (all.data ?? []).filter((p) => p.name === projectionName);
  const requestedGraph = url.searchParams.get("graph");
  const activeMatch: ProjectionState | undefined =
    (requestedGraph !== null ? matches.find((m) => m.graph === requestedGraph) : undefined) ?? matches[0];
  const graphId = activeMatch?.graph ?? requestedGraph;

  const detail = useProjectionDetail(graphId, activeMatch ? projectionName : null);
  const [live, setLive] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState<Error | null>(null);
  const [backfillOpen, setBackfillOpen] = useState(false);

  const writableGraphs = new Set((graphs.data ?? []).filter((g) => g.permissions.includes("write")).map((g) => g.id));
  const canWrite = graphId !== null && writableGraphs.has(graphId);
  const state = detail.data?.state ?? activeMatch;
  const shouldPoll = live && graphId !== null && (
    state?.status === "running"
    || state?.backfill.status === "running"
    || (state?.counters.pendingBatches ?? 0) > 0
  );

  useEffect(() => {
    if (!shouldPoll) return;
    const timer = window.setInterval(() => { detail.reload(); }, 2_000);
    return () => window.clearInterval(timer);
  }, [shouldPoll, detail]);

  async function runAction(key: string, fn: () => Promise<unknown>) {
    setBusy(key);
    setActionError(null);
    try {
      await fn();
      detail.reload();
      all.reload();
    } catch (error) {
      setActionError(error instanceof Error ? error : new Error(String(error)));
    } finally {
      setBusy(null);
    }
  }

  function triggerReplayOne(deliveryId: string) {
    if (graphId === null) return;
    const g = graphId;
    void runAction(
      `replay:${deliveryId}`,
      () => replayProjectionApi(g, projectionName, { mode: "dead-letters", deliveryIds: [deliveryId] }),
    );
  }

  function triggerDiscardOne(deliveryId: string) {
    if (graphId === null) return;
    const g = graphId;
    void runAction(
      `discard:${deliveryId}`,
      () => discardDeadLettersApi(g, projectionName, [deliveryId]),
    );
  }

  if (all.error && all.data === undefined) {
    return (
      <Page>
        <Crumbs>
          <Breadcrumbs>
            <Breadcrumbs.Link href="/projections">Projections</Breadcrumbs.Link>
            <Breadcrumbs.Separator />
            <Breadcrumbs.Current>{projectionName}</Breadcrumbs.Current>
          </Breadcrumbs>
        </Crumbs>
        <Problem error={all.error} onRetry={all.reload} />
      </Page>
    );
  }

  if (all.data !== undefined && matches.length === 0) {
    return (
      <Page>
        <Crumbs>
          <Breadcrumbs>
            <Breadcrumbs.Link href="/projections">Projections</Breadcrumbs.Link>
            <Breadcrumbs.Separator />
            <Breadcrumbs.Current>{projectionName}</Breadcrumbs.Current>
          </Breadcrumbs>
        </Crumbs>
        <PageHeader
          title={projectionName}
          subtitle={<>No projection named <span className="font-mono">{projectionName}</span> is configured on this instance. <a className="text-kumo-link underline" href="/projections">See all projections</a>.</>}
        />
        <Divider />
      </Page>
    );
  }

  const sinkLabel = state === undefined
    ? "…"
    : state.sink.kind === "worker"
      ? `worker:${state.sink.worker}${state.sink.entrypoint ? `.${state.sink.entrypoint}` : ""}`
      : `r2:${state.sink.bucket}${state.sink.prefix ? `/${state.sink.prefix}` : ""}`;

  const events = detail.data?.events ?? [];
  const pending = detail.data?.pending ?? [];
  const deadLetters = detail.data?.deadLetters ?? [];
  const partitions = detail.data?.partitions ?? [];
  const config = detail.data?.config;

  return (
    <Page>
      <Crumbs>
        <Breadcrumbs>
          <Breadcrumbs.Link href="/projections">Projections</Breadcrumbs.Link>
          <Breadcrumbs.Separator />
          <Breadcrumbs.Current>{projectionName}</Breadcrumbs.Current>
        </Breadcrumbs>
      </Crumbs>

      <PageHeader
        title={projectionName}
        subtitle={(
          <span className="inline-flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
            {state && <StatusBadge status={state.status} />}
            {graphId && (
              <span>
                Graph{" "}
                <a className="font-mono text-kumo-link hover:underline" href={graphPath(graphId, "projections")}>
                  {graphId}
                </a>
              </span>
            )}
            <span className="font-mono text-xs text-kumo-subtle">{sinkLabel}</span>
            {state && <span className="text-xs text-kumo-subtle"><SelectorSummary select={state.select} /></span>}
          </span>
        )}
        actions={(
          <div className="flex flex-wrap items-center gap-2">
            {matches.length > 1 && graphId !== null && (
              <Select
                aria-label="Graph"
                value={graphId}
                onValueChange={(nextGraph) => {
                  if (typeof nextGraph === "string") navigate(projectionHref(projectionName, nextGraph, true));
                }}
              >
                {matches.map((m) => (
                  <Select.Option key={m.graph} value={m.graph}>{m.graph}</Select.Option>
                ))}
              </Select>
            )}
            <Button
              variant={live ? "secondary" : "outline"}
              size="sm"
              onClick={() => setLive((v) => !v)}
            >
              {shouldPoll ? "Live · 2s" : live ? "Auto-refresh on" : "Auto-refresh off"}
            </Button>
            <Button
              variant="secondary"
              size="sm"
              icon={<ArrowsClockwiseIcon />}
              onClick={() => { detail.reload(); all.reload(); }}
            >
              Refresh
            </Button>
            {state && graphId && (
              state.status === "running" ? (
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={!canWrite || busy !== null}
                  icon={<PauseIcon />}
                  onClick={() => void runAction("stop", () => stopProjectionApi(graphId, projectionName))}
                >
                  Stop
                </Button>
              ) : (
                <Button
                  variant="primary"
                  size="sm"
                  disabled={!canWrite || busy !== null}
                  icon={<PlayIcon />}
                  onClick={() => void runAction("start", () => startProjectionApi(graphId, projectionName))}
                >
                  Start
                </Button>
              )
            )}
            {graphId && (
              <Button
                variant="secondary"
                size="sm"
                disabled={!canWrite || busy !== null}
                icon={<ClockCounterClockwiseIcon />}
                onClick={() => setBackfillOpen(true)}
              >
                Backfill
              </Button>
            )}
          </div>
        )}
      />

      {detail.error && detail.data === undefined && <Problem error={detail.error} onRetry={detail.reload} />}
      {actionError && <Problem error={actionError} onRetry={() => setActionError(null)} />}
      {state?.lastError && (
        <Banner variant="alert">
          <span className="font-medium">Last error:</span> {state.lastError}
        </Banner>
      )}

      <LayerCard className="p-0">
        <div className="grid grid-cols-2 divide-kumo-line md:grid-cols-4 md:divide-x">
          <Stat
            label="Lag"
            value={state ? <ProjectionLag projection={state} /> : undefined}
            note={state ? `wm ${whole(state.cursorWatermark)} / ${whole(state.graphWatermark)}` : undefined}
          />
          <Stat
            label="Delivered"
            value={state ? `${compact(state.counters.deliveredEntities)} entities` : undefined}
            note={state ? `${whole(state.counters.deliveredBatches)} batches${state.lastDeliveryAt ? ` · ${since(state.lastDeliveryAt)}` : ""}` : undefined}
          />
          <Stat
            label="Backfill"
            value={state ? <BackfillBadge backfill={state.backfill} /> : undefined}
            note={state?.backfill.startedAt ? `started ${since(state.backfill.startedAt)}` : "no index backfill yet"}
          />
          <Stat
            label="Queue & DLQ"
            value={state ? `${whole(state.counters.pendingBatches)} pending · ${whole(state.counters.deadLetters)} DLQ` : undefined}
            note={state ? `${whole(state.counters.failedDeliveries)} failed attempts` : undefined}
          />
        </div>
      </LayerCard>

      {pending.length > 0 && (
        <section className="flex flex-col gap-3">
          <SectionTitle
            title={`Pending batches (${whole(pending.length)})`}
            note="Queued or backing off for retry. Processed in order by the projection alarm."
          />
          <TableCard>
            <Table className="whitespace-nowrap">
              <Table.Header>
                <Table.Row>
                  <Table.Head>Delivery</Table.Head>
                  <Table.Head>Reason</Table.Head>
                  <Table.Head>Entities</Table.Head>
                  <Table.Head>Watermark</Table.Head>
                  <Table.Head>Attempts</Table.Head>
                  <Table.Head>Next attempt</Table.Head>
                  <Table.Head>Last error</Table.Head>
                </Table.Row>
              </Table.Header>
              <Table.Body>
                {pending.map((b) => (
                  <Table.Row key={b.deliveryId}>
                    <Table.Cell className="font-mono text-xs">{b.deliveryId.slice(0, 8)}…</Table.Cell>
                    <Table.Cell><Badge variant="outline">{b.reason}</Badge></Table.Cell>
                    <Table.Cell>
                      <EntitySample graphId={graphId} count={b.entityCount} sample={b.sampleEntities} />
                    </Table.Cell>
                    <Table.Cell className="font-mono text-xs text-kumo-subtle">{whole(b.watermark)}</Table.Cell>
                    <Table.Cell>{whole(b.attempts)}</Table.Cell>
                    <Table.Cell className="text-xs text-kumo-subtle">
                      {b.nextAttemptAt <= Date.now() ? "now" : `in ${duration(b.nextAttemptAt - Date.now())}`}
                    </Table.Cell>
                    <Table.Cell className="max-w-[300px] truncate text-xs text-kumo-danger" title={b.lastError ?? undefined}>
                      {b.lastError ?? <None />}
                    </Table.Cell>
                  </Table.Row>
                ))}
              </Table.Body>
            </Table>
          </TableCard>
        </section>
      )}

      {deadLetters.length > 0 && graphId && (
        <section className="flex flex-col gap-3">
          <div className="flex items-center justify-between gap-3">
            <SectionTitle
              title={`Dead letters (${whole(deadLetters.length)})`}
              note="Batches that exhausted delivery retries. Fix the sink, then replay or discard them."
            />
            <div className="flex gap-2">
              <Button
                variant="primary"
                size="sm"
                disabled={!canWrite || busy !== null}
                onClick={() => void runAction("replay-dlq", () => replayProjectionApi(graphId, projectionName, { mode: "dead-letters" }))}
              >
                Replay all
              </Button>
              <Button
                variant="outline"
                size="sm"
                icon={<TrashIcon />}
                disabled={!canWrite || busy !== null}
                onClick={() => void runAction("discard-dlq", () => discardDeadLettersApi(graphId, projectionName))}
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
                {deadLetters.map((d) => (
                  <Table.Row key={d.deliveryId}>
                    <Table.Cell className="font-mono text-xs">{d.deliveryId.slice(0, 8)}…</Table.Cell>
                    <Table.Cell><Badge variant="outline">{d.reason}</Badge></Table.Cell>
                    <Table.Cell>
                      <EntitySample graphId={graphId} count={d.entities.length} sample={d.entities.slice(0, 3)} />
                    </Table.Cell>
                    <Table.Cell>{whole(d.attempts)}</Table.Cell>
                    <Table.Cell className="max-w-[320px] truncate text-xs text-kumo-danger" title={d.lastError}>
                      {d.lastError}
                    </Table.Cell>
                    <Table.Cell className="text-xs text-kumo-subtle">{since(d.failedAt)}</Table.Cell>
                    <Table.Cell className="text-right">
                      <div className="flex justify-end gap-1.5">
                        <Button
                          variant="secondary"
                          size="sm"
                          disabled={!canWrite || busy !== null}
                          onClick={() => triggerReplayOne(d.deliveryId)}
                        >
                          Replay
                        </Button>
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={!canWrite || busy !== null}
                          onClick={() => triggerDiscardOne(d.deliveryId)}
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

      <section className="flex flex-col gap-3">
        <SectionTitle
          title="Recent events"
          note="Ring buffer of the latest 200 lifecycle, backfill, and batch delivery events recorded in this projection's Durable Object."
        />
        {detail.data !== undefined && events.length === 0 ? (
          <Empty
            title="No events recorded yet"
            description="Start the projection or run a backfill to see batch deliveries and lifecycle transitions here."
          />
        ) : (
          <TableCard>
            <Table className="whitespace-nowrap">
              <Table.Header>
                <Table.Row>
                  <Table.Head>Time</Table.Head>
                  <Table.Head>Event</Table.Head>
                  <Table.Head>Reason</Table.Head>
                  <Table.Head>Entities</Table.Head>
                  <Table.Head>Watermark</Table.Head>
                  <Table.Head>Duration</Table.Head>
                  <Table.Head>Detail</Table.Head>
                </Table.Row>
              </Table.Header>
              <Table.Body>
                {detail.data === undefined && <LoadingRows columns={7} rows={4} />}
                {events.map((ev) => (
                  <Table.Row key={ev.id}>
                    <Table.Cell className="text-xs text-kumo-subtle" title={new Date(ev.at).toISOString()}>
                      {since(ev.at)}
                    </Table.Cell>
                    <Table.Cell><EventBadge kind={ev.kind} /></Table.Cell>
                    <Table.Cell>{ev.reason ? <Badge variant="outline">{ev.reason}</Badge> : <None />}</Table.Cell>
                    <Table.Cell>
                      {ev.entityCount !== null ? (
                        <EntitySample graphId={graphId} count={ev.entityCount} sample={ev.sampleEntities} />
                      ) : <None />}
                    </Table.Cell>
                    <Table.Cell className="font-mono text-xs text-kumo-subtle">
                      {ev.watermark !== null ? whole(ev.watermark) : <None />}
                    </Table.Cell>
                    <Table.Cell className="font-mono text-xs text-kumo-subtle">
                      {ev.durationMs !== null ? duration(ev.durationMs) : <None />}
                    </Table.Cell>
                    <Table.Cell
                      className={`max-w-[340px] truncate text-xs ${
                        ev.kind === "batch_failed" || ev.kind === "batch_dead_lettered" ? "text-kumo-danger" : "text-kumo-subtle"
                      }`}
                      title={ev.detail ?? undefined}
                    >
                      {ev.detail ?? (ev.deliveryId ? <span className="font-mono">{ev.deliveryId.slice(0, 8)}…</span> : <None />)}
                    </Table.Cell>
                  </Table.Row>
                ))}
              </Table.Body>
            </Table>
          </TableCard>
        )}
      </section>

      <div className="grid gap-6 lg:grid-cols-2">
        <section className="flex flex-col gap-3">
          <SectionTitle
            title="Partition cursors"
            note="Durable log sequence and archived R2 chunk progress per graph partition."
          />
          {detail.data !== undefined && partitions.length === 0 ? (
            <LayerCard className="p-4 text-sm text-kumo-subtle">
              No partition cursors committed yet. Cursors initialize once live scanning or a backfill runs.
            </LayerCard>
          ) : (
            <TableCard>
              <Table className="whitespace-nowrap">
                <Table.Header>
                  <Table.Row>
                    <Table.Head>Partition</Table.Head>
                    <Table.Head>Last seq</Table.Head>
                    <Table.Head>Last write</Table.Head>
                    <Table.Head>Chunk cursor</Table.Head>
                  </Table.Row>
                </Table.Header>
                <Table.Body>
                  {detail.data === undefined && <LoadingRows columns={4} rows={3} />}
                  {partitions.map((c) => (
                    <Table.Row key={c.partition}>
                      <Table.Cell className="font-mono text-sm">p{c.partition}</Table.Cell>
                      <Table.Cell className="font-mono text-xs">{whole(c.lastSeq)}</Table.Cell>
                      <Table.Cell className="text-xs text-kumo-subtle">
                        {c.lastTs > 0 ? since(c.lastTs) : <None />}
                      </Table.Cell>
                      <Table.Cell className="max-w-[200px] truncate font-mono text-xs text-kumo-subtle" title={c.lastChunkKey || undefined}>
                        {c.lastChunkKey || <None />}
                      </Table.Cell>
                    </Table.Row>
                  ))}
                </Table.Body>
              </Table>
            </TableCard>
          )}
        </section>

        <section className="flex flex-col gap-3">
          <SectionTitle
            title="Configuration"
            note="Declared statically in cloudflare.config.ts."
          />
          <LayerCard className="divide-y divide-kumo-line p-0 text-sm">
            <ConfigRow label="Sink" value={<span className="font-mono text-xs">{sinkLabel}</span>} />
            <ConfigRow label="Selector" value={state ? <SelectorSummary select={state.select} /> : "…"} />
            <ConfigRow label="Graphs" value={<span className="font-mono text-xs">{config ? config.graphs.join(", ") : "…"}</span>} />
            <ConfigRow label="Batch size" value={config ? `up to ${whole(config.batch.maxEntities)} entities` : "…"} />
            <ConfigRow
              label="Retries"
              value={config ? `${whole(config.retry.maxAttempts)} attempts · ${duration(config.retry.initialBackoffMs)} → ${duration(config.retry.maxBackoffMs)}` : "…"}
            />
            <ConfigRow label="Dead letters" value={config ? (config.deadLetter ? "Enabled" : "Disabled (pause on failure)") : "…"} />
            <ConfigRow label="Auto-start" value={config ? (config.autoStart ? "Enabled" : "Manual") : "…"} />
          </LayerCard>
        </section>
      </div>

      {graphId && (
        <BackfillDialog
          open={backfillOpen}
          onOpenChange={setBackfillOpen}
          graph={graphId}
          projection={projectionName}
          busy={busy !== null}
          onConfirm={async (sinceValue) => {
            await runAction("backfill", () => backfillProjectionApi(graphId, projectionName, sinceValue));
            setBackfillOpen(false);
          }}
        />
      )}
    </Page>
  );
}

function ConfigRow({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-4 px-4 py-2.5">
      <span className="text-kumo-subtle">{label}</span>
      <span className="text-right text-kumo-default">{value}</span>
    </div>
  );
}

function EntitySample({ graphId, count, sample }: { graphId: string | null; count: number; sample: readonly string[] }) {
  const shown = sample.slice(0, 2);
  const rest = count - shown.length;
  return (
    <div className="flex flex-col">
      <span className="text-xs font-medium text-kumo-default">{whole(count)}</span>
      {shown.length > 0 && (
        <span className="max-w-[260px] truncate font-mono text-xs text-kumo-subtle" title={sample.join(", ")}>
          {shown.map((id, idx) => (
            <span key={id}>
              {idx > 0 ? ", " : ""}
              {graphId ? (
                <a className="text-kumo-link hover:underline" href={graphPath(graphId, "entities", id)}>{id}</a>
              ) : id}
            </span>
          ))}
          {rest > 0 ? ` (+${whole(rest)})` : ""}
        </span>
      )}
    </div>
  );
}

function EventBadge({ kind }: { kind: ProjectionEvent["kind"] }) {
  switch (kind) {
    case "batch_delivered": return <Badge variant="primary" appearance="dot">Delivered</Badge>;
    case "batch_failed": return <Badge variant="warning" appearance="dot">Retry failed</Badge>;
    case "batch_dead_lettered": return <Badge variant="error" appearance="dot">Dead-lettered</Badge>;
    case "backfill_started": return <Badge variant="outline">Backfill started</Badge>;
    case "backfill_page": return <Badge variant="outline">Backfill page</Badge>;
    case "backfill_completed": return <Badge variant="primary">Backfill done</Badge>;
    case "started": return <Badge variant="primary">Started</Badge>;
    case "stopped": return <Badge variant="neutral">Stopped</Badge>;
    case "dead_letters_replayed": return <Badge variant="outline">DLQ replayed</Badge>;
    case "dead_letters_discarded": return <Badge variant="neutral">DLQ discarded</Badge>;
  }
}
