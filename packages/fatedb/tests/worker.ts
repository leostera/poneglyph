// The Worker the package's own tests run in (vitest.config.ts): the storage's Durable Objects, and
// the graph routes over HTTP, which tests/storage/http.test.ts and the client tests call. Instances
// deploy src/server/index.ts instead, which serves no HTTP.

import type { StorageEnv } from "../src/storage/environment.js";
import { handleGraphRequest, jsonResponse } from "../src/storage/http.js";

export { PartitionDO } from "../src/storage/partition.js";
export { IndexShardDO } from "../src/storage/shard.js";
export { GraphRootDO } from "../src/storage/root.js";
export { ProjectionDO } from "../src/storage/projection.js";
export { TelemetryDO } from "../src/server/telemetry-do.js";

export default {
  async fetch(request: Request, env: StorageEnv): Promise<Response> {
    return (await handleGraphRequest(request, env)) ?? jsonResponse({ error: "not found", retryable: false }, 404);
  },
} satisfies ExportedHandler<StorageEnv>;
