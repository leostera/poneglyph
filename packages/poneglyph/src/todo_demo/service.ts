import { isRecord } from "../domain/result.js";
import type { StorageEnv } from "../storage/environment.js";
import { graphFailure, jsonResponse, readJsonBody } from "../storage/http.js";
import { query, transact } from "../storage/operations.js";
import type { TodoInvalidation } from "./hub.js";

export const TODO_GRAPH_ID = "todo-shared-2026";
export const TODO_LISTS = Object.freeze({
  todo: "todo:list:todo",
  done: "todo:list:done",
});

const TODO_SOURCE = "agent:shared-todo-demo";

/**
 * A page reads its own writes: every answer carries the read token to send next, in this header.
 * An invalidation carries its write's token instead, which another page reads with snapshot
 * consistency (the other header): once the graph's watermark has passed the write, so every page
 * converges on the same snapshot.
 */
export const READ_TOKEN_HEADER = "poneglyph-read-token";
export const CONSISTENCY_HEADER = "poneglyph-consistency";

type TodoEnv = Env & StorageEnv;
type ReadContext = Readonly<{ readToken?: string; consistency?: string }>;

export async function handleTodoApi(request: Request, env: TodoEnv): Promise<Response> {
  const path = new URL(request.url).pathname;
  if (path === "/api/todo/snapshot" && request.method === "GET") return await readSnapshot(env, readContext(request));
  if (path === "/api/todo/tasks" && request.method === "POST") return await createTask(request, env);
  const move = /^\/api\/todo\/tasks\/([0-9a-f-]{36})\/move$/.exec(path);
  if (move !== null && request.method === "POST") return await moveTask(request, env, move[1] ?? "");
  return jsonResponse({ error: "not found" }, 404);
}

function readContext(request: Request): ReadContext {
  const readToken = request.headers.get(READ_TOKEN_HEADER);
  const consistency = request.headers.get(CONSISTENCY_HEADER);
  return { ...(readToken === null ? {} : { readToken }), ...(consistency === null ? {} : { consistency }) };
}

async function readSnapshot(env: TodoEnv, context: ReadContext): Promise<Response> {
  const query = await runQuery(env, "todo:task-list(Task, List), schema:name(Task, Title)", context);
  if (!query.ok) return query.response;
  const tasks: Readonly<{ id: string; title: string; list: string }>[] = [];
  for (const row of query.rows) {
    const task = bindingString(row["Task"]);
    const title = bindingString(row["Title"]);
    const list = bindingString(row["List"]);
    if (task === undefined || title === undefined || list === undefined) continue;
    tasks.push({ id: task.slice("todo:task:".length), title, list });
  }
  return jsonResponse({
    graphId: TODO_GRAPH_ID,
    watermark: query.watermark,
    readToken: query.readToken,
    tasks,
    lists: [
      { id: TODO_LISTS.todo, label: "To do" },
      { id: TODO_LISTS.done, label: "Done" },
    ],
    metrics: query.metrics,
  });
}

async function createTask(request: Request, env: TodoEnv): Promise<Response> {
  const input = await readJsonBody(request, 4_096);
  if (!input.ok || !isRecord(input.value)) return jsonResponse({ error: "expected a task object" }, 400);
  const title = input.value["title"];
  const list = input.value["list"];
  if (typeof title !== "string" || title.trim().length === 0 || title.trim().length > 200 || !isTodoList(list)) {
    return jsonResponse({ error: "title (1–200 characters) and a supported list are required" }, 400);
  }
  const taskId = crypto.randomUUID();
  const task = `todo:task:${taskId}`;
  const transaction = await commitFacts(env, [
    fact(task, "schema:name", { type: "text", value: title.trim() }),
    fact(task, "todo:task-list", { type: "reference", value: list }),
    fact(list, "todo:contains", { type: "reference", value: task }),
  ], readContext(request).readToken);
  if (!transaction.ok) return transaction.response;
  await publishInvalidation(env, transaction, [list]);
  return jsonResponse({ taskId, title: title.trim(), list, ...transaction });
}

async function moveTask(request: Request, env: TodoEnv, taskId: string): Promise<Response> {
  const input = await readJsonBody(request, 4_096);
  if (!input.ok || !isRecord(input.value) || !isTodoList(input.value["toList"])) {
    return jsonResponse({ error: "expected a supported toList" }, 400);
  }
  const toList = input.value["toList"];
  const task = `todo:task:${taskId}`;
  // Read with the caller's token, so a task it just made is there; write with the read's, so the
  // retraction is ordered after the assertion the read saw (rule dependentWritesAfter).
  const current = await runQuery(env, `todo:task-list("${task}", List)`, { ...readContext(request), consistency: "own-writes" });
  if (!current.ok) return current.response;
  const rows = current.rows.filter((row) => bindingString(row["List"]) !== undefined);
  if (rows.length !== 1) return jsonResponse({ error: "task not found or has an invalid list projection" }, 404);
  const fromList = bindingString(rows[0]?.["List"]);
  if (!isTodoList(fromList)) return jsonResponse({ error: "task list is outside the shared demo" }, 409);
  if (fromList === toList) return jsonResponse({ error: "task is already in that list" }, 409);

  const transaction = await commitFacts(env, [
    fact(task, "todo:task-list", { type: "reference", value: fromList }, true),
    fact(task, "todo:task-list", { type: "reference", value: toList }),
    fact(fromList, "todo:contains", { type: "reference", value: task }, true),
    fact(toList, "todo:contains", { type: "reference", value: task }),
  ], current.readToken);
  if (!transaction.ok) return transaction.response;
  await publishInvalidation(env, transaction, [fromList, toList]);
  return jsonResponse({ taskId, fromList, toList, ...transaction });
}

async function commitFacts(env: TodoEnv, facts: readonly unknown[], readToken: string | undefined): Promise<
  | Readonly<{ ok: true; txId: string; readToken: string }>
  | Readonly<{ ok: false; response: Response }>
> {
  try {
    const receipt = await transact(env, TODO_GRAPH_ID, { facts, ...(readToken === undefined ? {} : { readToken }) });
    return { ok: true, txId: receipt.txId, readToken: receipt.readToken };
  } catch (error) {
    return { ok: false, response: failureResponse(error) };
  }
}

async function runQuery(env: TodoEnv, source: string, context: ReadContext): Promise<
  | Readonly<{ ok: true; rows: readonly Record<string, unknown>[]; watermark: number; readToken: string; metrics: unknown }>
  | Readonly<{ ok: false; response: Response }>
> {
  try {
    const answer = await query(env, TODO_GRAPH_ID, { query: source, ...context });
    return { ok: true, rows: answer.rows, watermark: answer.watermark, readToken: answer.readToken, metrics: answer.metrics };
  } catch (error) {
    return { ok: false, response: failureResponse(error) };
  }
}

function failureResponse(error: unknown): Response {
  const failure = graphFailure(error);
  return jsonResponse({ error: failure.message, retryable: failure.retryable }, failure.status);
}

async function publishInvalidation(
  env: TodoEnv,
  transaction: Readonly<{ txId: string; readToken: string }>,
  changedLists: readonly string[],
): Promise<void> {
  const hub = env.TODO_HUBS.getByName("shared-todo");
  const message: TodoInvalidation = {
    type: "invalidate",
    graphId: TODO_GRAPH_ID,
    txId: transaction.txId,
    readToken: transaction.readToken,
    changedLists,
  };
  try {
    const response = await hub.fetch("https://todo-hub.internal/broadcast", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(message),
    });
    if (!response.ok) console.error("TODO invalidation was not delivered", { txId: transaction.txId, status: response.status });
  } catch (error) {
    console.error("TODO invalidation was not delivered", { txId: transaction.txId, error: String(error) });
  }
}

function fact(entity: string, field: string, value: Readonly<{ type: "text" | "reference"; value: string }>, retraction = false) {
  return { source: TODO_SOURCE, entity, field, value, retraction };
}

function isTodoList(input: unknown): input is string {
  return input === TODO_LISTS.todo || input === TODO_LISTS.done;
}

function bindingString(input: unknown): string | undefined {
  return isRecord(input) && input["type"] === "string" && typeof input["value"] === "string"
    ? input["value"]
    : undefined;
}
