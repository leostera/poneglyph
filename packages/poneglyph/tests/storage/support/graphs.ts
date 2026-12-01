// New graphs for storage tests, laid out through their root as an operator would.
import { env } from "cloudflare:workers";
import { rootStub, type StorageEnv } from "../../../src/storage/environment.js";

const testEnv = env as unknown as StorageEnv;
let graphs = 0;

/** A graph nobody has written, with `partitions` partitions and `shards` index shards (a power of two) to start with. */
export async function freshGraph(prefix: string, partitions = 4, shards = 1): Promise<string> {
  const graph = `${prefix}${Date.now().toString(36)}-${graphs++}`;
  await rootStub(testEnv, graph).create({ graph, partitions, shards });
  return graph;
}
