// Shared workerd helpers for closed-loop vitest-spock conformance suites.
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { vi } from "vitest";
import type { TraceLine } from "vitest-spock";
import { startSpockSession } from "vitest-spock/cloudflare/setup";
import { parseFactDrafts, type FactDraft } from "../../src/domain/fact.js";
import { partitionStub, rootStub, shardStub, type StorageEnv } from "../../src/storage/environment.js";
import { hash32 } from "../../src/storage/keys.js";
import { homeOf } from "../../src/storage/layout.js";
import { createGraph, forgetLayouts, status } from "../../src/storage/operations.js";
import type { GraphRootDO } from "../../src/storage/root.js";
import { callInternal, getTestEnv } from "../storage/support/graphs.js";

export const testEnv: StorageEnv = getTestEnv();

let counter = 0;

/** Creates a fresh graph and opens its live `runtime:<graph>` Spock trace session. */
export async function startTracedGraph(prefix: string, partitions = 1, shards = 1) {
  forgetLayouts();
  const graph = `spk-${prefix}-${counter++}-${Date.now().toString(36)}`;
  const session = await startSpockSession(`runtime:${graph}`);
  await createGraph(testEnv, graph, { partitions, shards });
  return { graph, session };
}

/** Convenience fact draft constructor parsed into branded `Uri` fields. */
export function textFact(entity: string, value: string, field = "app:v", retraction = false): FactDraft {
  const parsed = parseFactDrafts([{ source: "app:test", entity, field, value: { type: "text", value }, retraction }]);
  if (!parsed.ok || parsed.value[0] === undefined) throw new Error(`invalid test fact: ${entity} ${field}`);
  return parsed.value[0];
}

/**
 * Installs a controllable virtual clock on `Date.now` so tests can advance past 50 ms epochs,
 * 1 s manifest gaps, token windows, and GC grace periods with zero real sleeps.
 */
export function useVirtualClock(startMs = Date.now()) {
  let now = startMs;
  const spy = vi.spyOn(Date, "now").mockImplementation(() => now);
  return {
    now: () => now,
    advance(ms: number) {
      now += ms;
      return now;
    },
    restore() {
      spy.mockRestore();
    },
  };
}

/**
 * Advances the virtual clock past the current open epoch + manifest gap and runs all active
 * index shard alarms and the graph root manifest alarm to publish a new watermark deterministically.
 */
export async function flushAndPublish(
  graph: string,
  clock: ReturnType<typeof useVirtualClock>,
  shardPrefixes: readonly number[] = [0],
): Promise<number> {
  clock.advance(200);
  await rootStub(testEnv, graph).ensureIndexing({ graph, immediate: true, force: true });
  await Promise.all(shardPrefixes.map((prefix) => runDurableObjectAlarm(shardStub(testEnv, graph, prefix))));
  clock.advance(1_100);
  await runDurableObjectAlarm(rootStub(testEnv, graph));
  const st = await status(testEnv, graph);
  return st.root.watermark;
}

/** Triggers `GraphRootDO.grow(partitions)` directly via `runInDurableObject`. */
export async function growGraph(graph: string, partitions: number) {
  return runInDurableObject(rootStub(testEnv, graph), (r: GraphRootDO) => callInternal(r, "grow", partitions));
}

/** Finds a `clientRequestToken` whose home partition changes from 0 (in 1 partition) to 1 (in 2 partitions) for `graph`. */
export async function findMovedToken(graph: string, prefix: string): Promise<{ token: string; tokenHash: string }> {
  const enc = new TextEncoder();
  const candidates = await Promise.all(
    Array.from({ length: 32 }, async (_, i) => {
      const token = `${prefix}-${i}`;
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(`${graph}\u0000${token}`))).slice(0, 16);
      const tokenHash = Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
      return { token, tokenHash };
    }),
  );
  const found = candidates.find((c) => homeOf(hash32(c.tokenHash), 2) === 1);
  if (found === undefined) throw new Error("could not find a token hashing to partition 1");
  return found;
}

/** Filters live runtime events emitted by DOs via `traceSpock` by action name. */
export function eventsNamed(lines: readonly TraceLine[], action: string): readonly TraceLine[] {
  return lines.filter((l) => l.action === action);
}

/** Returns the first live runtime event with `action`, failing loudly if missing. */
export function firstEvent(lines: readonly TraceLine[], action: string): TraceLine {
  const found = lines.find((l) => l.action === action);
  if (found === undefined) throw new Error(`expected at least one ${action} runtime event`);
  return found;
}

/** Returns the last live runtime event with `action`, failing loudly if missing. */
export function lastEvent(lines: readonly TraceLine[], action: string): TraceLine {
  const list = eventsNamed(lines, action);
  const found = list[list.length - 1];
  if (found === undefined) throw new Error(`expected at least one ${action} runtime event`);
  return found;
}

/** Reads a numeric property from a runtime trace line's state record. */
export function numField(line: TraceLine, key: string): number {
  const v = line.state?.[key];
  if (typeof v !== "number") throw new Error(`expected numeric state.${key} on ${line.action ?? "init"}`);
  return v;
}

/** Reads a boolean property from a runtime trace line's state record. */
export function boolField(line: TraceLine, key: string): boolean {
  const v = line.state?.[key];
  if (typeof v !== "boolean") throw new Error(`expected boolean state.${key} on ${line.action ?? "init"}`);
  return v;
}

export { partitionStub, rootStub, shardStub };
