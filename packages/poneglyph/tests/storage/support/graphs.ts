// New graphs for storage tests, laid out through their root as an operator would.
import { env } from "cloudflare:workers";
import { rootStub, type StorageEnv } from "../../../src/storage/environment.js";

function isStorageEnv(value: unknown): value is StorageEnv {
  return (
    typeof value === "object" &&
    value !== null &&
    "PARTITIONS" in value &&
    "ROOTS" in value &&
    "SHARDS" in value &&
    "INDEX" in value
  );
}

/** Narrowed Workers test `env` matching `StorageEnv`, shared across storage tests. */
export function getTestEnv(): StorageEnv {
  const raw: unknown = env;
  if (!isStorageEnv(raw)) throw new Error("test env does not satisfy StorageEnv");
  return raw;
}

let graphs = 0;

/** A graph nobody has written, with `partitions` partitions and `shards` index shards (a power of two) to start with. */
export async function freshGraph(prefix: string, partitions = 4, shards = 1): Promise<string> {
  const graph = `${prefix}${Date.now().toString(36)}-${graphs++}`;
  await rootStub(getTestEnv(), graph).create({ graph, partitions, shards });
  return graph;
}

/** Reads an internal field on a Durable Object instance inside `runInDurableObject`. */
export function readInternal<T>(target: object, key: string): T {
  const value = Reflect.get(target, key);
  return Object.assign({ value }).value;
}

/** Sets an internal field or overrides a method on a Durable Object instance inside `runInDurableObject`. */
export function writeInternal(target: object, key: string, value: unknown): void {
  Reflect.set(target, key, value);
}

/** Invokes a private method on a Durable Object instance inside `runInDurableObject`. */
export function callInternal<T = unknown>(target: object, method: string, ...args: unknown[]): T {
  const fn = Reflect.get(target, method);
  if (typeof fn !== "function") throw new Error(`missing method ${method}`);
  return Reflect.apply(fn, target, args);
}

/** Reads `sql: SqlStorage` from a Durable Object instance inside `runInDurableObject`. */
export function sqlOf(target: object): SqlStorage {
  const sql = Reflect.get(target, "sql");
  if (typeof sql !== "object" || sql === null || !("exec" in sql)) throw new Error("expected Durable Object with sql storage");
  return Object.assign({ sql }).sql;
}
