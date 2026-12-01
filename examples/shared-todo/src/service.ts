import type { WriteFailure } from "@leostera/poneglyph";
import type PoneglyphService from "@leostera/poneglyph/server";
import type { AuthEnv } from "./auth.ts";
import type { TodoHubDO, TodoInvalidation } from "./hub.ts";
import { isRecord, jsonResponse, readJsonBody } from "./http.ts";

export type TodoEnv = AuthEnv & {
  PONEGLYPH: Service<PoneglyphService>;
  TODO_HUBS: DurableObjectNamespace<TodoHubDO>;
};

export const TODO_GRAPH_ID = "shared-todo";
export const TODO_LISTS = Object.freeze({ todo: "todo:list:todo", done: "todo:list:done" });
const TODO_SOURCE = "agent:shared-todo";

/**
 * A page reads its own writes: every answer carries the read token to send next, in this header.
 * An invalidation carries its write's token instead, which another page reads with snapshot
 * consistency (the other header): once the graph's watermark has passed the write, so every page
 * converges on the same snapshot.
 */
export const READ_TOKEN_HEADER = "poneglyph-read-token";
export const CONSISTENCY_HEADER = "poneglyph-consistency";

type ReadContext = Readonly<{ readToken?: string; consistency?: "own-writes" | "snapshot" }>;
type Fact = Readonly<{ source: string; entity: string; field: string; value: Readonly<{ type: "text" | "reference"; value: string }>; retraction: boolean }>;

export async function handleTodoApi(request: Request, env: TodoEnv): Promise<Response> {
  const path = new URL(request.url).pathname;
  const context = readContext(request);
  if (context === undefined) return jsonResponse({ error: `${CONSISTENCY_HEADER} is "own-writes" or "snapshot"` }, 400);
  try {
    if (path === "/api/todo/snapshot" && request.method === "GET") return await readSnapshot(env, context);
    if (path === "/api/todo/tasks" && request.method === "POST") return await createTask(request, env, context);
    const move = /^\/api\/todo\/tasks\/([0-9a-f-]{36})\/move$/.exec(path);
    if (move !== null && request.method === "POST") return await moveTask(request, env, context, move[1] ?? "");
    return jsonResponse({ error: "not found" }, 404);
  } catch {
    // Operations answer their failures; a call that throws is the binding's, which could not reach the instance.
    return jsonResponse({ error: "the graph could not be reached", kind: "unavailable" }, 503);
  }
}

function readContext(request: Request): ReadContext | undefined {
  const readToken = request.headers.get(READ_TOKEN_HEADER);
  const consistency = request.headers.get(CONSISTENCY_HEADER);
  if (consistency !== null && consistency !== "own-writes" && consistency !== "snapshot") return undefined;
  return { ...(readToken === null ? {} : { readToken }), ...(consistency === null ? {} : { consistency }) };
}

async function readSnapshot(env: TodoEnv, context: ReadContext): Promise<Response> {
  const read = await env.PONEGLYPH.query({ graphId: TODO_GRAPH_ID, query: "todo:task-list(Task, List), schema:name(Task, Title)", ...context });
  if (!read.ok) return failureResponse(read.error);
  const answer = read.value;
  const tasks: Readonly<{ id: string; title: string; list: string }>[] = [];
  for (const row of answer.rows) {
    const task = bindingString(row["Task"]), title = bindingString(row["Title"]), list = bindingString(row["List"]);
    if (task === undefined || title === undefined || list === undefined) continue;
    tasks.push({ id: task.slice("todo:task:".length), title, list });
  }
  return jsonResponse({
    graphId: TODO_GRAPH_ID,
    watermark: answer.watermark,
    readToken: answer.readToken,
    tasks,
    lists: [{ id: TODO_LISTS.todo, label: "To do" }, { id: TODO_LISTS.done, label: "Done" }],
    metrics: answer.metrics,
  });
}

async function createTask(request: Request, env: TodoEnv, context: ReadContext): Promise<Response> {
  const input = await readJsonBody(request, 4_096);
  if (!isRecord(input)) return jsonResponse({ error: "expected a task object" }, 400);
  const title = input["title"], list = input["list"];
  if (typeof title !== "string" || title.trim().length === 0 || title.trim().length > 200 || !isTodoList(list)) {
    return jsonResponse({ error: "title (1–200 characters) and a supported list are required" }, 400);
  }
  const taskId = crypto.randomUUID();
  const task = `todo:task:${taskId}`;
  using graph = await env.PONEGLYPH.getGraph({ graphId: TODO_GRAPH_ID });
  const written = await graph.transact([
    fact(task, "schema:name", { type: "text", value: title.trim() }),
    fact(task, "todo:task-list", { type: "reference", value: list }),
    fact(list, "todo:contains", { type: "reference", value: task }),
  ], context.readToken === undefined ? {} : { readToken: context.readToken });
  if (!written.ok) return failureResponse(written.error);
  const { txId, readToken } = written.value;
  await publishInvalidation(env, { txId, readToken }, [list]);
  return jsonResponse({ taskId, title: title.trim(), list, txId, readToken });
}

async function moveTask(request: Request, env: TodoEnv, context: ReadContext, taskId: string): Promise<Response> {
  const input = await readJsonBody(request, 4_096);
  if (!isRecord(input) || !isTodoList(input["toList"])) return jsonResponse({ error: "expected a supported toList" }, 400);
  const toList = input["toList"];
  const task = `todo:task:${taskId}`;
  using graph = await env.PONEGLYPH.getGraph({ graphId: TODO_GRAPH_ID });
  // Read with the caller's token, so a task it just made is there; write with the read's, so the
  // retraction is ordered after the assertion the read saw.
  const current = await graph.query(`todo:task-list("${task}", List)`, {
    ...(context.readToken === undefined ? {} : { readToken: context.readToken }), consistency: "own-writes",
  });
  if (!current.ok) return failureResponse(current.error);
  const lists = current.value.rows.map((row) => bindingString(row["List"])).filter((list) => list !== undefined);
  if (lists.length !== 1) return jsonResponse({ error: "task not found or has an invalid list projection" }, 404);
  const fromList = lists[0];
  if (!isTodoList(fromList)) return jsonResponse({ error: "task list is outside the shared demo" }, 409);
  if (fromList === toList) return jsonResponse({ error: "task is already in that list" }, 409);

  // One transaction: the task leaves one list and joins the other, so no reader sees it in both.
  const moved = await graph.transact([
    fact(task, "todo:task-list", { type: "reference", value: fromList }, true),
    fact(task, "todo:task-list", { type: "reference", value: toList }),
    fact(fromList, "todo:contains", { type: "reference", value: task }, true),
    fact(toList, "todo:contains", { type: "reference", value: task }),
  ], { readToken: current.value.readToken });
  if (!moved.ok) return failureResponse(moved.error);
  const { txId, readToken } = moved.value;
  await publishInvalidation(env, { txId, readToken }, [fromList, toList]);
  return jsonResponse({ taskId, fromList, toList, txId, readToken });
}

/** A graph's failure as an HTTP answer. Its kind says what the caller can do: only `unavailable` is worth a retry. */
function failureResponse(failure: WriteFailure): Response {
  const status = { invalid: 400, denied: 403, conflict: 409, "too-large": 413, unavailable: 503 }[failure.kind];
  return jsonResponse({ error: failure.message, kind: failure.kind }, status);
}

async function publishInvalidation(env: TodoEnv, transaction: Readonly<{ txId: string; readToken: string }>, changedLists: readonly string[]): Promise<void> {
  const message: TodoInvalidation = { type: "invalidate", graphId: TODO_GRAPH_ID, ...transaction, changedLists };
  try {
    const response = await env.TODO_HUBS.getByName("shared-todo").fetch("https://todo-hub.internal/broadcast", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(message),
    });
    if (!response.ok) console.error("TODO invalidation was not delivered", { txId: transaction.txId, status: response.status });
  } catch (error) {
    console.error("TODO invalidation was not delivered", { txId: transaction.txId, error: String(error) });
  }
}

function fact(entity: string, field: string, value: Fact["value"], retraction = false): Fact {
  return { source: TODO_SOURCE, entity, field, value, retraction };
}

function isTodoList(input: unknown): input is string {
  return input === TODO_LISTS.todo || input === TODO_LISTS.done;
}

// A row holds each value as JavaScript does: a reference or a text is a string.
function bindingString(input: unknown): string | undefined {
  return typeof input === "string" ? input : undefined;
}
