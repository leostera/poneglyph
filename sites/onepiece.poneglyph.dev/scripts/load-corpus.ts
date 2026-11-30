// Bulk loader for the onepiece-wiki playground graph.
//
//   bun run dev:seed                     # terminal 1: loopback operator on 127.0.0.1:8878
//   bun run load:corpus -- plan          # verify every pinned payload offline; write the run manifest
//   bun run load:corpus -- run           # load (resumable); --concurrency=N (1..8, default 6)
//   bun run load:corpus -- status        # summarize the journal
//
// Safety rules (see RFD0006 and RFD0008):
// - Every payload is verified against its pinned SHA-256 before it is sent.
// - Each batch has a stable client request token: its planned ID. An unknown
//   outcome (timeout, 5xx, disconnect) is reconciled by sending the SAME token
//   and payload again. The graph answers with the first write while it holds
//   that write's row: at least 5 minutes, and until the index has it. A retry
//   after that stores the facts again, which changes nothing: they are
//   assertions, and each tuple's last write still asserts it.
// - A definitive refusal (4xx) stops the run for review.
// - Every attempt is journaled with fsync before dispatch and after the answer.
// - The run is complete once the graph's watermark covers every stored batch.
import { createHash } from "node:crypto";
import { mkdir, open, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { encodeReadToken, newReadToken, parseReadToken } from "@leostera/poneglyph";
import { parseApprovedBatch, parseImportPlan, type ImportPlan } from "../src/import-contract.js";
import { GRAPH_ID } from "../src/runtime.js";

const site = resolve(import.meta.dirname, "..");
const importDirectory = resolve(site, ".artifacts/import");
const runDirectory = resolve(importDirectory, GRAPH_ID);
const overlayDirectory = resolve(site, "../../packages/write-path-bench/.data/onepiece-enrichment-v5-1446ff8fca4b");
const OVERLAY_SHA256 = "916662b580009a734426436db0cffbc9e0e9b372155ee312cb08381f8bede359";
const OVERLAY_FACTS = 35_986;
const BASE_FACTS = 1_530_195;
const BATCH_FACTS = 500;
const ENDPOINT = "http://127.0.0.1:8878";
const MAX_UNKNOWN_REPLAYS = 8;
/** How long the graph's index may take to cover the last stored batch. */
const INDEX_WAIT_MS = 15 * 60_000;
const MANIFEST_VERSION = 2;

type Fact = Readonly<{ source: string; entity: string; field: string; value: unknown; retraction: boolean }>;
type Batch = Readonly<{ key: string; segment: "enrichment-v5" | "pages10" | "remainder90"; index: number; requestToken: string; sha256: string; facts: number; load(): Promise<readonly Fact[]> }>;
type Phase = "inflight" | "stored" | "unknown" | "rejected";
type JournalRecord = Readonly<{ at: string; key: string; requestToken: string; attempt: number; phase: Phase; [field: string]: unknown }>;

const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const args = process.argv.slice(2);
const mode = args.find(arg => !arg.startsWith("--")) ?? "status";
const concurrencyArg = args.find(arg => arg.startsWith("--concurrency="))?.split("=")[1];
const concurrency = concurrencyArg === undefined ? 6 : Number(concurrencyArg);
if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 8) throw new Error("--concurrency must be 1..8");

async function basePlan(segment: "pages10" | "remainder90"): Promise<{ plan: ImportPlan; planSha256: string }> {
  const bytes = await readFile(resolve(importDirectory, segment, "manifest.json"));
  return { plan: parseImportPlan(JSON.parse(bytes.toString("utf8")) as unknown), planSha256: sha256(bytes) };
}

function baseBatches(segment: "pages10" | "remainder90", plan: ImportPlan): Batch[] {
  return plan.batches.map((batch, index) => ({
    key: `${segment}:${index}`, segment, index, requestToken: batch.txId, sha256: batch.sha256, facts: batch.facts,
    async load() {
      const bytes = await readFile(resolve(importDirectory, segment, `${index}.json`));
      const approved = await parseApprovedBatch(bytes, plan);
      if (approved.ordinal !== index || approved.requestToken !== batch.txId) throw new Error(`pinned ${segment}:${index} payload identity changed`);
      return approved.facts as readonly Fact[];
    },
  }));
}

// Deterministic overlay batching: whole entities, file order, ≤500 facts.
async function overlayBatches(): Promise<{ batches: Batch[]; planSha256: string }> {
  const bytes = await readFile(resolve(overlayDirectory, "facts.ndjson"));
  if (sha256(bytes) !== OVERLAY_SHA256) throw new Error("overlay facts.ndjson does not match the pinned SHA-256");
  const facts = bytes.toString("utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as Fact);
  if (facts.length !== OVERLAY_FACTS) throw new Error("overlay fact count changed");
  const byEntity = new Map<string, Fact[]>();
  for (const fact of facts) {
    if (fact.retraction !== false || !fact.source.startsWith("wiki:onepiece:derived:")) throw new Error("overlay contains an unexpected fact");
    const group = byEntity.get(fact.entity) ?? [];
    group.push(fact);
    byEntity.set(fact.entity, group);
  }
  const groups: Fact[][] = [];
  let current: Fact[] = [];
  for (const group of byEntity.values()) {
    if (group.length > BATCH_FACTS) throw new Error("one overlay entity exceeds a batch");
    if (current.length + group.length > BATCH_FACTS) { groups.push(current); current = []; }
    current.push(...group);
  }
  if (current.length) groups.push(current);
  const planned = groups.map((group, index) => ({ txId: `wiki:import:${OVERLAY_SHA256}:enrichment-v5:${index}`, sha256: sha256(JSON.stringify(group)), facts: group.length, group }));
  const planSha256 = sha256(JSON.stringify(planned.map(({ group: _group, ...batch }) => batch)));
  return {
    planSha256,
    batches: planned.map(({ group, txId, ...batch }, index) => ({
      key: `enrichment-v5:${index}`, segment: "enrichment-v5", index, requestToken: txId, ...batch,
      async load() { if (sha256(JSON.stringify(group)) !== batch.sha256) throw new Error("overlay batch changed in memory"); return group; },
    })),
  };
}

async function allBatches() {
  const pages10 = await basePlan("pages10");
  const remainder90 = await basePlan("remainder90");
  if (pages10.plan.corpusSha256 !== remainder90.plan.corpusSha256 || pages10.plan.selectedFacts + remainder90.plan.selectedFacts !== BASE_FACTS) {
    throw new Error("base plans do not describe the complete pinned corpus");
  }
  const overlay = await overlayBatches();
  // Overlay first: it is small and powers the curated demo queries.
  const batches = [...overlay.batches, ...baseBatches("pages10", pages10.plan), ...baseBatches("remainder90", remainder90.plan)];
  return { batches, sources: {
    corpusSha256: pages10.plan.corpusSha256, xmlSha256: pages10.plan.xmlSha256,
    plans: { pages10: pages10.planSha256, remainder90: remainder90.planSha256, "enrichment-v5": overlay.planSha256 },
    overlaySha256: OVERLAY_SHA256,
  } };
}

const manifestPath = resolve(runDirectory, "manifest.json");
const journalPath = resolve(runDirectory, "journal.ndjson");

/** `readToken`: the stored answer's, which a snapshot read uses to wait for the index to cover the batch. */
type BatchState = { stored: boolean; attempt: number; unresolved: boolean; txId?: string; readToken?: string };
async function readJournal(): Promise<Map<string, BatchState>> {
  const text = await readFile(journalPath, "utf8").catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return ""; throw error; });
  const state = new Map<string, BatchState>();
  for (const line of text.split("\n").filter(Boolean)) {
    const record = JSON.parse(line) as JournalRecord;
    const entry = state.get(record.key) ?? { stored: false, attempt: 0, unresolved: false };
    if (entry.stored) throw new Error(`journal records activity after ${record.key} was stored`);
    entry.attempt = record.attempt;
    if (record.phase === "inflight" || record.phase === "unknown") entry.unresolved = true;
    if (record.phase === "stored") { entry.stored = true; entry.unresolved = false; entry.txId = record["txId"] as string; entry.readToken = record["readToken"] as string; }
    if (record.phase === "rejected") entry.unresolved = false;
    state.set(record.key, entry);
  }
  return state;
}

let journalChain: Promise<void> = Promise.resolve();
let journalHandle: Awaited<ReturnType<typeof open>> | undefined;
function journal(record: Omit<JournalRecord, "at">): Promise<void> {
  journalChain = journalChain.then(async () => {
    journalHandle ??= await open(journalPath, "a");
    await journalHandle.write(JSON.stringify({ at: new Date().toISOString(), ...record }) + "\n");
    await journalHandle.sync();
  });
  return journalChain;
}

type LoadAnswer = { kind: "stored"; txId: string; replayed: boolean; readToken: string } | { kind: "rejected"; status: number; message?: string } | { kind: "unknown"; status?: number; message?: string };
async function send(requestToken: string, facts: readonly Fact[], readToken: string): Promise<LoadAnswer> {
  let response: Response;
  try {
    response = await fetch(`${ENDPOINT}/load`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ requestToken, facts, readToken }), signal: AbortSignal.timeout(120_000) });
  } catch (error) { return { kind: "unknown", message: error instanceof Error ? error.name : "fetch failed" }; }
  const body = await response.json().catch(() => undefined) as { txId?: string; replayed?: boolean; readToken?: string; delivery?: string; error?: { status?: number; message?: string } } | undefined;
  if (response.ok && typeof body?.txId === "string" && typeof body.replayed === "boolean" && parseReadToken(body.readToken).ok) {
    return { kind: "stored", txId: body.txId, replayed: body.replayed, readToken: body.readToken! };
  }
  const status = body?.error?.status;
  if (body?.delivery === "rejected" && status !== undefined) return { kind: "rejected", status, message: body.error?.message };
  return { kind: "unknown", status: status ?? response.status, message: body?.error?.message };
}

class Stop extends Error {}
/** Unknown after the replay budget. Stays pending under the SAME token. */
class Deferred extends Error {}
const MAX_DEFERRED = 25;
const RECONCILE_ROUNDS = 3;
async function loadBatch(batch: Batch, entry: BatchState): Promise<number> {
  const facts = await batch.load();
  if (facts.length !== batch.facts) throw new Stop(`${batch.key}: payload has ${facts.length} facts, plan says ${batch.facts}`);
  let attempt = entry.attempt;
  let replays = 0;
  // One session for every attempt: the graph answers a replay to the session that wrote at once.
  const readToken = encodeReadToken(newReadToken());
  for (;;) {
    attempt++;
    await journal({ key: batch.key, requestToken: batch.requestToken, attempt, phase: "inflight", facts: batch.facts, sha256: batch.sha256 });
    const started = performance.now();
    const answer = await send(batch.requestToken, facts, readToken);
    const elapsedMs = Math.round(performance.now() - started);
    if (answer.kind === "stored") {
      await journal({ key: batch.key, requestToken: batch.requestToken, attempt, phase: "stored", txId: answer.txId, replayed: answer.replayed, readToken: answer.readToken, elapsedMs });
      return elapsedMs;
    }
    if (answer.kind === "rejected") {
      await journal({ key: batch.key, requestToken: batch.requestToken, attempt, phase: "rejected", status: answer.status, message: answer.message, elapsedMs });
      throw new Stop(`${batch.key}: rejected with HTTP ${answer.status}: ${answer.message ?? ""}`);
    }
    await journal({ key: batch.key, requestToken: batch.requestToken, attempt, phase: "unknown", status: answer.status, message: answer.message, elapsedMs });
    replays++;
    if (replays > MAX_UNKNOWN_REPLAYS) throw new Deferred(`${batch.key}: outcome still unknown after ${MAX_UNKNOWN_REPLAYS} same-token replays; resume later to keep reconciling it`);
    await sleep(Math.min(30_000, 1_000 * 2 ** replays));
  }
}

/**
 * Waits until the graph's watermark covers every stored batch: a snapshot read with the read token
 * of the latest one waits up to 5 s for it, and answers 503 until then.
 */
async function waitForIndex(state: ReadonlyMap<string, BatchState>): Promise<number> {
  const tokens = [...state.values()].flatMap(entry => entry.readToken === undefined ? [] : [entry.readToken]);
  const clock = (token: string) => { const parsed = parseReadToken(token); return parsed.ok ? parsed.value.after : 0; };
  const latest = tokens.reduce<string | undefined>((best, token) => best === undefined || clock(token) > clock(best) ? token : best, undefined);
  if (latest === undefined) return 0;
  const started = Date.now();
  for (;;) {
    const response = await fetch(`${ENDPOINT}/query`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: 'wiki:page:title(Page, "Monkey D. Luffy")', readToken: latest, consistency: "snapshot" }), signal: AbortSignal.timeout(60_000) }).catch(() => undefined);
    const body = await response?.json().catch(() => undefined) as { watermark?: number } | undefined;
    if (response?.ok && typeof body?.watermark === "number") return body.watermark;
    if (Date.now() - started > INDEX_WAIT_MS) throw new Error(`the index did not cover the last stored batch in ${INDEX_WAIT_MS / 60_000} minutes`);
    await sleep(5_000);
  }
}

async function run(): Promise<void> {
  const { batches, sources } = await allBatches();
  const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as { version: number; sources: unknown; batches: number; facts: number };
  if (manifest.version !== MANIFEST_VERSION) throw new Error(`run manifest version ${manifest.version} is from the storage RFD0008 replaced; move ${runDirectory} aside and run \`plan\` again`);
  if (JSON.stringify(manifest.sources) !== JSON.stringify(sources) || manifest.batches !== batches.length) throw new Error("run manifest does not match the pinned sources; run `plan` again in a new directory");
  const probe = await fetch(`${ENDPOINT}/query`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ query: 'wiki:page:title(Page, "Monkey D. Luffy")' }), signal: AbortSignal.timeout(60_000) });
  if (!probe.ok) throw new Error(`operator readiness query failed with HTTP ${probe.status}`);
  await probe.body?.cancel();
  const state = await readJournal();
  // Previously unresolved batches go last so one stuck write cannot block
  // independent batches; they are still replayed with their own token.
  const pending = batches.filter(batch => !state.get(batch.key)?.stored);
  const todo = [...pending.filter(batch => !state.get(batch.key)?.unresolved), ...pending.filter(batch => state.get(batch.key)?.unresolved)];
  const deferred: string[] = [];
  const totalFacts = batches.reduce((sum, batch) => sum + batch.facts, 0);
  let storedFacts = batches.filter(batch => state.get(batch.key)?.stored).reduce((sum, batch) => sum + batch.facts, 0);
  console.log(JSON.stringify({ event: "start", graphId: GRAPH_ID, pendingBatches: todo.length, totalBatches: batches.length, storedFacts, totalFacts, concurrency }));
  const started = Date.now();
  let cursor = 0, completed = 0, stop: Error | undefined;
  const timings: number[] = [];
  const worker = async () => {
    while (!stop) {
      const batch = todo[cursor++];
      if (!batch) return;
      try {
        timings.push(await loadBatch(batch, state.get(batch.key) ?? { stored: false, attempt: 0, unresolved: false }));
        completed++; storedFacts += batch.facts;
        if (completed % 25 === 0 || completed === todo.length) {
          const rate = completed / ((Date.now() - started) / 1000);
          const sorted = timings.toSorted((a, b) => a - b);
          console.log(JSON.stringify({ event: "progress", completed, pending: todo.length - completed, storedFacts, totalFacts,
            batchesPerSecond: Math.round(rate * 100) / 100, etaMinutes: Math.round((todo.length - completed) / rate / 60),
            batchMs: { p50: sorted[Math.floor(sorted.length / 2)], p95: sorted[Math.floor(sorted.length * 0.95)] } }));
        }
      } catch (error) {
        if (error instanceof Deferred && deferred.length < MAX_DEFERRED) {
          deferred.push(error.message);
          console.log(JSON.stringify({ event: "deferred", message: error.message, deferred: deferred.length }));
          continue;
        }
        stop = error instanceof Error ? error : new Error(String(error));
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, todo.length) }, worker));
  await journalChain;
  if (stop) { await journalHandle?.close(); throw stop; }
  // Reconcile set-aside batches serially, still with their own tokens.
  for (let round = 1; round <= RECONCILE_ROUNDS && deferred.length > 0; round++) {
    const keys = new Set(deferred.map(message => message.split(":").slice(0, 2).join(":")));
    deferred.length = 0;
    console.log(JSON.stringify({ event: "reconcile", round, batches: [...keys] }));
    await sleep(120_000);
    const latest = await readJournal();
    for (const batch of batches.filter(candidate => keys.has(candidate.key) && !latest.get(candidate.key)?.stored)) {
      try { await loadBatch(batch, latest.get(batch.key)!); storedFacts += batch.facts; console.log(JSON.stringify({ event: "reconciled", key: batch.key })); }
      catch (error) { if (error instanceof Deferred) deferred.push(error.message); else throw error; }
    }
    await journalChain;
  }
  if (deferred.length > 0) {
    console.log(JSON.stringify({ event: "incomplete", deferred, note: "every other batch is stored; resume to keep reconciling with the same tokens" }));
    process.exitCode = 2;
    await journalHandle?.close();
    return;
  }
  await journalHandle?.close();
  const watermark = await waitForIndex(await readJournal());
  console.log(JSON.stringify({ event: "complete", graphId: GRAPH_ID, batches: batches.length, storedFacts, totalFacts, watermark, minutes: Math.round((Date.now() - started) / 60_000) }));
}

async function plan(): Promise<void> {
  const { batches, sources } = await allBatches();
  // Verify every payload before any write is possible.
  let facts = 0;
  for (const batch of batches) facts += (await batch.load()).length;
  if (facts !== BASE_FACTS + OVERLAY_FACTS) throw new Error(`verified ${facts} facts; expected ${BASE_FACTS + OVERLAY_FACTS}`);
  await mkdir(runDirectory, { recursive: true });
  const manifest = { version: MANIFEST_VERSION, graphId: GRAPH_ID, service: "poneglyph-service-worker", principal: "playground-loader", createdAt: new Date().toISOString(),
    authorization: "Owner requested loading all One Piece graph data into the deployed playground (2026-10-21).",
    sources, batches: batches.length, facts,
    segments: Object.fromEntries(["enrichment-v5", "pages10", "remainder90"].map(segment => [segment, {
      batches: batches.filter(batch => batch.segment === segment).length, facts: batches.filter(batch => batch.segment === segment).reduce((sum, batch) => sum + batch.facts, 0) }])),
    rules: { unknownOutcome: "send the same client request token and payload again", rejected4xx: "stop", complete: "the watermark covers every stored batch" } };
  try { await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + "\n", { flag: "wx", flush: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const existing = JSON.parse(await readFile(manifestPath, "utf8")) as { sources: unknown };
    if (JSON.stringify(existing.sources) !== JSON.stringify(sources)) throw new Error("existing run manifest has different sources");
  }
  console.log(JSON.stringify({ event: "planned", manifestPath, batches: batches.length, facts, segments: manifest.segments }));
}

async function status(): Promise<void> {
  const { batches } = await allBatches();
  const state = await readJournal();
  const stored = batches.filter(batch => state.get(batch.key)?.stored);
  const unresolved = [...state.entries()].filter(([, entry]) => entry.unresolved).map(([key, entry]) => ({ key, attempts: entry.attempt }));
  console.log(JSON.stringify({ graphId: GRAPH_ID, storedBatches: stored.length, totalBatches: batches.length,
    storedFacts: stored.reduce((sum, batch) => sum + batch.facts, 0), totalFacts: batches.reduce((sum, batch) => sum + batch.facts, 0), unresolved }, null, 2));
}

if (mode === "plan") await plan();
else if (mode === "run") await run();
else if (mode === "status") await status();
else throw new Error("Use plan, run or status");
