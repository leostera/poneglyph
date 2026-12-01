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
const cache = new Map<string, unknown>();

function read<T>(key: string): readonly T[] {
  if (!cache.has(key)) {
    let value: unknown = [];
    try {
      value = JSON.parse(localStorage.getItem(key) ?? "[]");
    } catch {
      // A list this console cannot read starts again.
    }
    cache.set(key, Array.isArray(value) ? value : []);
  }
  return cache.get(key) as readonly T[];
}

function write<T>(key: string, value: readonly T[]): void {
  cache.set(key, value);
  localStorage.setItem(key, JSON.stringify(value));
  for (const listener of listeners) listener();
}

// Another tab of this console changed a list.
window.addEventListener("storage", (event) => {
  if (event.key === null || !event.key.startsWith("poneglyph:")) return;
  cache.delete(event.key);
  for (const listener of listeners) listener();
});

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export const useSaved = (): readonly SavedQuery[] => useSyncExternalStore(subscribe, () => read<SavedQuery>(SAVED));
export const useHistory = (): readonly PastRun[] => useSyncExternalStore(subscribe, () => read<PastRun>(HISTORY));

/** Saves a query, or a new version of a saved one; the latest comes first. */
export function saveQuery(query: Readonly<{ id?: string; name: string; query: string; graphs: Scope }>): SavedQuery {
  const saved: SavedQuery = { id: query.id ?? Math.random().toString(36).slice(2, 10), name: query.name, query: query.query, graphs: [...query.graphs], savedAt: Date.now() };
  write(SAVED, [saved, ...read<SavedQuery>(SAVED).filter((s) => s.id !== saved.id)]);
  return saved;
}

export function deleteQuery(id: string): void {
  write(SAVED, read<SavedQuery>(SAVED).filter((s) => s.id !== id));
}

export const sameScope = (a: Scope, b: Scope): boolean => a.length === b.length && a.every((g) => b.includes(g));

/** Notes a run; running the same query on the same graphs again replaces its last run. */
export function remember(run: PastRun): void {
  const past = read<PastRun>(HISTORY).filter((r) => !(r.query === run.query && sameScope(r.graphs, run.graphs)));
  write(HISTORY, [run, ...past].slice(0, MAX_HISTORY));
}

export function forgetHistory(): void {
  write(HISTORY, []);
}
