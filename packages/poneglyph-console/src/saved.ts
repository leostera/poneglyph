// Saved queries and the queries run, kept in this browser's storage: each instance's console has
// its own hostname, so its own lists. A prototype: the instance could keep them instead, for its
// whole team and its agents.
import { useSyncExternalStore } from "react";

/** The graphs a query runs against; none means every graph. */
export type Scope = readonly string[];
export type SavedQuery = Readonly<{ id: string; name: string; query: string; graphs: Scope; savedAt: number }>;
export type PastRun = Readonly<{ query: string; graphs: Scope; at: number; rows: number; ms: number; failed: boolean }>;

const SAVED = "poneglyph:saved-queries";
const HISTORY = "poneglyph:query-history";
const MAX_HISTORY = 50;

const listeners = new Set<() => void>();
let savedCache: readonly SavedQuery[] | null = null;
let historyCache: readonly PastRun[] | null = null;

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === "string");
}

function isSavedQuery(value: unknown): value is SavedQuery {
  if (typeof value !== "object" || value === null) return false;
  return "id" in value && typeof value.id === "string" &&
    "name" in value && typeof value.name === "string" &&
    "query" in value && typeof value.query === "string" &&
    "graphs" in value && isStringArray(value.graphs) &&
    "savedAt" in value && typeof value.savedAt === "number";
}

function isPastRun(value: unknown): value is PastRun {
  if (typeof value !== "object" || value === null) return false;
  return "query" in value && typeof value.query === "string" &&
    "graphs" in value && isStringArray(value.graphs) &&
    "at" in value && typeof value.at === "number" &&
    "rows" in value && typeof value.rows === "number" &&
    "ms" in value && typeof value.ms === "number" &&
    "failed" in value && typeof value.failed === "boolean";
}

function readFromStorage<T>(key: string, guard: (value: unknown) => value is T): readonly T[] {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    return Array.isArray(raw) ? raw.filter(guard) : [];
  } catch {
    // A list this console cannot read starts again.
    return [];
  }
}

function readSaved(): readonly SavedQuery[] {
  if (savedCache === null) savedCache = readFromStorage(SAVED, isSavedQuery);
  return savedCache;
}

function readHistory(): readonly PastRun[] {
  if (historyCache === null) historyCache = readFromStorage(HISTORY, isPastRun);
  return historyCache;
}

function writeSaved(value: readonly SavedQuery[]): void {
  savedCache = value;
  localStorage.setItem(SAVED, JSON.stringify(value));
  for (const listener of listeners) listener();
}

function writeHistory(value: readonly PastRun[]): void {
  historyCache = value;
  localStorage.setItem(HISTORY, JSON.stringify(value));
  for (const listener of listeners) listener();
}

// Another tab of this console changed a list.
window.addEventListener("storage", (event) => {
  if (event.key === SAVED) savedCache = null;
  else if (event.key === HISTORY) historyCache = null;
  else return;
  for (const listener of listeners) listener();
});

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export const useSaved = (): readonly SavedQuery[] => useSyncExternalStore(subscribe, readSaved);
export const useHistory = (): readonly PastRun[] => useSyncExternalStore(subscribe, readHistory);

/** Saves a query, or a new version of a saved one; the latest comes first. */
export function saveQuery(query: Readonly<{ id?: string; name: string; query: string; graphs: Scope }>): SavedQuery {
  const saved: SavedQuery = { id: query.id ?? Math.random().toString(36).slice(2, 10), name: query.name, query: query.query, graphs: [...query.graphs], savedAt: Date.now() };
  writeSaved([saved, ...readSaved().filter((s) => s.id !== saved.id)]);
  return saved;
}

export function deleteQuery(id: string): void {
  writeSaved(readSaved().filter((s) => s.id !== id));
}

export const sameScope = (a: Scope, b: Scope): boolean => a.length === b.length && a.every((g) => b.includes(g));

/** Notes a run; running the same query on the same graphs again replaces its last run. */
export function remember(run: PastRun): void {
  const past = readHistory().filter((r) => !(r.query === run.query && sameScope(r.graphs, run.graphs)));
  writeHistory([run, ...past].slice(0, MAX_HISTORY));
}

export function forgetHistory(): void {
  writeHistory([]);
}
