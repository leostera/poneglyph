// Offline verifier for the pinned, audited corpus batches. These plans are
// historical source manifests; the corpus loader re-verifies their bytes.
//
// A batch's `txId` was its transaction ID in the storage RFD0008 replaced,
// which let callers choose one. It still names the batch, and the loader sends
// it as the batch's client request token.
import { parseFactDrafts, type FactDraft } from "@leostera/poneglyph";

export const IMPORT_BODY_BYTES = 800_000;
export const IMPORT_BATCH_FACTS = 500;
export type ImportSegment = "pages10" | "remainder90";
export type ImportBatch = Readonly<{ txId: string; sha256: string; facts: number; pages: number; bytes: number }>;
export type ImportRetry = Readonly<{ batch: number; attempt: 1; txId: string; sha256: string; facts: number; pages: number; bytes: number; supersedesTxId: string; supersedesSha256: string }>;
export type ImportPlan = Readonly<{
  version: 1 | 2; segment: ImportSegment; graphId: "onepiece"; service: "poneglyph-service-worker";
  corpusSha256: string; xmlSha256: string; source: string;
  totalPages: number; selectedPages: number; selectedFacts: number;
  openedAt: string; expiresAt: string; batches: readonly ImportBatch[]; retry?: ImportRetry;
}>;

const digest = /^[a-f0-9]{64}$/;
export function parseImportPlan(input: unknown): ImportPlan {
  const plan = input as Partial<ImportPlan> | null;
  const segment = plan?.version === 1 ? "pages10" : plan?.segment;
  if (!plan || (plan.version !== 1 && plan.version !== 2) || (segment !== "pages10" && segment !== "remainder90")
    || plan.graphId !== "onepiece" || plan.service !== "poneglyph-service-worker"
    || typeof plan.corpusSha256 !== "string" || !digest.test(plan.corpusSha256)
    || typeof plan.xmlSha256 !== "string" || !digest.test(plan.xmlSha256)
    || plan.source !== `wiki:onepiece:dump:${plan.xmlSha256}`
    || !Number.isSafeInteger(plan.totalPages) || !Number.isSafeInteger(plan.selectedPages)
    || plan.totalPages! <= 0 || plan.selectedPages! <= 0
    || plan.selectedPages !== (segment === "pages10" ? Math.floor(plan.totalPages! / 10) : plan.totalPages! - Math.floor(plan.totalPages! / 10))
    || !Number.isSafeInteger(plan.selectedFacts) || plan.selectedFacts! <= 0
    || typeof plan.openedAt !== "string" || typeof plan.expiresAt !== "string"
    || !Number.isFinite(Date.parse(plan.openedAt)) || !Number.isFinite(Date.parse(plan.expiresAt))
    || Date.parse(plan.expiresAt) <= Date.parse(plan.openedAt)
    || Date.parse(plan.expiresAt) - Date.parse(plan.openedAt) > 2 * 86_400_000
    || !Array.isArray(plan.batches) || plan.batches.length === 0) throw new Error("Invalid approved import plan");
  let pages = 0, facts = 0;
  const batches = plan.batches.map((batch, index) => {
    if (!batch || batch.txId !== `wiki:import:${plan.corpusSha256}:${segment}:${index}`
      || typeof batch.sha256 !== "string" || !digest.test(batch.sha256)
      || !Number.isSafeInteger(batch.facts) || batch.facts <= 0 || batch.facts > IMPORT_BATCH_FACTS
      || !Number.isSafeInteger(batch.pages) || batch.pages <= 0 || batch.pages > batch.facts
      || !Number.isSafeInteger(batch.bytes) || batch.bytes <= 0 || batch.bytes > IMPORT_BODY_BYTES) throw new Error("Invalid approved import batch");
    pages += batch.pages; facts += batch.facts;
    return Object.freeze({ txId: batch.txId, sha256: batch.sha256, facts: batch.facts, pages: batch.pages, bytes: batch.bytes });
  });
  if (pages !== plan.selectedPages || facts !== plan.selectedFacts) throw new Error("Import plan totals disagree");
  let retry: ImportRetry | undefined;
  if (plan.retry !== undefined) {
    const candidate = plan.retry as Partial<ImportRetry> | null;
    const original = typeof candidate?.batch === "number" ? batches[candidate.batch] : undefined;
    if (!candidate || !Number.isSafeInteger(candidate.batch) || candidate.batch! < 0 || !original
      || candidate.attempt !== 1 || typeof candidate.supersedesTxId !== "string" || candidate.supersedesTxId !== original.txId
      || typeof candidate.supersedesSha256 !== "string" || candidate.supersedesSha256 !== original.sha256
      || typeof candidate.txId !== "string" || candidate.txId !== `${original.txId}:retry:1`
      || typeof candidate.sha256 !== "string" || !digest.test(candidate.sha256)
      || candidate.facts !== original.facts || candidate.pages !== original.pages
      || !Number.isSafeInteger(candidate.bytes) || candidate.bytes! <= 0 || candidate.bytes! > IMPORT_BODY_BYTES) {
      throw new Error("Invalid explicitly approved import retry");
    }
    retry = Object.freeze({ batch: candidate.batch!, attempt: 1, txId: candidate.txId, sha256: candidate.sha256,
      facts: candidate.facts!, pages: candidate.pages!, bytes: candidate.bytes!, supersedesTxId: candidate.supersedesTxId, supersedesSha256: candidate.supersedesSha256 });
  }
  return Object.freeze({ version: plan.version, segment, graphId: "onepiece", service: "poneglyph-service-worker", corpusSha256: plan.corpusSha256,
    xmlSha256: plan.xmlSha256, source: plan.source, totalPages: plan.totalPages!, selectedPages: pages, selectedFacts: facts,
    openedAt: plan.openedAt, expiresAt: plan.expiresAt, batches: Object.freeze(batches), ...(retry === undefined ? {} : { retry }) });
}

export type ApprovedBatch = Readonly<{ ordinal: number; requestToken: string; facts: readonly FactDraft[] }>;

export async function parseApprovedBatch(bytes: Uint8Array, plan: ImportPlan): Promise<ApprovedBatch> {
  if (bytes.byteLength > IMPORT_BODY_BYTES) throw new Error("Import body exceeds byte limit");
  const input: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  if (typeof input !== "object" || input === null || Array.isArray(input)
    || Object.keys(input).sort().join(",") !== "batch,facts,txId" || !("batch" in input) || !("txId" in input)
    || typeof input.batch !== "number" || !Number.isSafeInteger(input.batch) || input.batch < 0
    || typeof input.txId !== "string") throw new Error("Expected an approved batch ordinal");
  const retry = plan.retry?.batch === input.batch && input.txId === plan.retry.txId ? plan.retry : undefined;
  const approved = retry ?? plan.batches[input.batch];
  if (!approved || bytes.byteLength !== approved.bytes) throw new Error("Batch is not in the approved plan");
  const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", Uint8Array.from(bytes))), byte => byte.toString(16).padStart(2, "0")).join("");
  if (hash !== approved.sha256) throw new Error("Batch payload does not match approved SHA-256");
  const facts = parseFactDrafts((input as { facts?: unknown }).facts);
  if (!facts.ok || input.txId !== approved.txId || facts.value.length !== approved.facts
    || facts.value.some(fact => fact.source !== plan.source || fact.retraction)) throw new Error("Invalid approved fact batch");
  return { ordinal: input.batch, requestToken: approved.txId, facts: facts.value };
}
