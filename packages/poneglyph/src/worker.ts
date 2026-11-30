// The Worker that hosts Poneglyph's storage (RFD0008): the graph routes (storage/http.ts), the
// Durable Objects behind them, and the shared TODO demo.

import type { StorageEnv } from "./storage/environment.js";
import { handleGraphRequest, jsonResponse } from "./storage/http.js";
import { handleTodoRequest } from "./todo_demo/worker.js";

export { PartitionDO } from "./storage/partition.js";
export { IndexShardDO } from "./storage/shard.js";
export { GraphRootDO } from "./storage/root.js";
export { TodoHubDO } from "./todo_demo/hub.js";

export default {
  async fetch(request: Request, env: Env & StorageEnv): Promise<Response> {
    const todo = await handleTodoRequest(request, env);
    if (todo !== undefined) return todo;
    return (await handleGraphRequest(request, env)) ?? jsonResponse({ error: "not found", retryable: false }, 404);
  },
} satisfies ExportedHandler<Env & StorageEnv>;
