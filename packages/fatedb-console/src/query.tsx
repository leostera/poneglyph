// Running a query on one graph or several, and its answer. Each graph answers on its own, at its
// own watermark: a query does not join facts across graphs.
import { Badge, LayerCard, Table } from "@cloudflare/kumo";
import { api, graphUrl, textOf, type QueryAnswer } from "./api.ts";
import { whole } from "./format.ts";
import { graphPath } from "./router.ts";
import { None, Problem, Value, variablesOf } from "./ui.tsx";

export type Consistency = "own-writes" | "snapshot";
export type GraphAnswer = Readonly<{ graph: string; answer?: QueryAnswer; error?: Error }>;
export type Run = Readonly<{ query: string; graphs: readonly string[]; running: boolean; ms?: number; answers: readonly GraphAnswer[] }>;

/** Rows each graph returns at most; past it, its answer says it was cut. */
export const ROW_LIMIT = 1_000;
/** Graphs asked at once. */
const AT_ONCE = 4;

/** Runs the query on each graph, a few at a time, and answers in the graphs' order. */
export async function runOn(graphs: readonly string[], query: string, consistency: Consistency): Promise<GraphAnswer[]> {
  const answers = new Map<string, GraphAnswer>();
  const queue = [...graphs];
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, queue.length) }, async () => {
    for (let graph = queue.shift(); graph !== undefined; graph = queue.shift()) {
      try {
        const answer = await api<QueryAnswer>(graphUrl(graph, "query"), { method: "POST", body: JSON.stringify({ query, consistency, limit: ROW_LIMIT }) });
        answers.set(graph, { graph, answer });
      } catch (error) {
        answers.set(graph, { graph, error: error instanceof Error ? error : new Error(String(error)) });
      }
    }
  }));
  return graphs.map((graph) => answers.get(graph) ?? { graph, error: new Error("no answer recorded") });
}

export const rowCount = (answers: readonly GraphAnswer[]): number => answers.reduce((n, a) => n + (a.answer?.rows.length ?? 0), 0);

type AnsweredGraph = Readonly<{ graph: string; answer: QueryAnswer }>;
type FailedGraph = Readonly<{ graph: string; error: Error }>;

export function Results({ run }: { run: Run }) {
  const answered: AnsweredGraph[] = run.answers.flatMap((a) => (a.answer === undefined ? [] : [{ graph: a.graph, answer: a.answer }]));
  const failed: FailedGraph[] = run.answers.flatMap((a) => (a.error === undefined ? [] : [{ graph: a.graph, error: a.error }]));
  // A query the parser refuses fails alike on every graph: one problem, not one per graph.
  const messages = new Set(failed.map((a) => a.error.message));
  const firstFailed = failed[0];
  if (answered.length === 0 && firstFailed !== undefined && messages.size === 1) return <Problem title="The query failed" error={firstFailed.error} />;

  const several = run.graphs.length > 1;
  const rows = answered.flatMap((a) => a.answer.rows.map((row) => ({ graph: a.graph, row })));
  const columns = variablesOf(run.query).filter((v) => rows.some(({ row }) => v in row));
  const cut = answered.filter((a) => a.answer.truncated);
  // Ids run long: past two columns, each gets less room, and its whole value on hover.
  const cell = columns.length <= 2 ? "max-w-[480px] truncate" : "max-w-[240px] truncate";
  const singleAnswered = answered[0];
  return (
    <LayerCard className="overflow-clip p-0">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-kumo-line px-4 py-2.5 text-sm">
        <span className="font-medium">
          {whole(rows.length)} {rows.length === 1 ? "row" : "rows"}
        </span>
        {several && (
          <span className="flex flex-wrap gap-x-3 text-kumo-subtle">
            {answered.map((a) => (
              <span key={a.graph} title={`Read at watermark ${a.answer.watermark}`}><span className="font-mono">{a.graph}</span> {whole(a.answer.rows.length)}</span>
            ))}
          </span>
        )}
        {run.ms !== undefined && <span className="text-kumo-subtle">{whole(run.ms)} ms</span>}
        {cut.length > 0 && <Badge variant="warning">{cut.length === 1 && !several ? `the first ${whole(ROW_LIMIT)}` : `${cut.length} cut at ${whole(ROW_LIMIT)} rows`}</Badge>}
        {!several && singleAnswered !== undefined && (
          <span className="ml-auto font-mono text-xs text-kumo-subtle" title="Every write in an epoch at or below this one is in the answer.">watermark {singleAnswered.answer.watermark}</span>
        )}
      </div>
      {failed.length > 0 && (
        <ul className="flex flex-col gap-1 border-b border-kumo-line px-4 py-2.5 text-sm">
          {failed.map((a) => (
            <li key={a.graph}><span className="font-mono">{a.graph}</span> <span className="text-kumo-danger">{a.error.message}</span></li>
          ))}
        </ul>
      )}
      {rows.length === 0 ? (
        <div className="px-4 py-8 text-center text-kumo-subtle">No facts match{several ? " in any of them" : ""}.</div>
      ) : (
        <div className="overflow-x-auto">
          <Table>
            <Table.Header>
              <Table.Row>
                {several && <Table.Head>Graph</Table.Head>}
                {columns.map((c) => <Table.Head key={c}><span className="dl-variable font-mono">{c}</span></Table.Head>)}
              </Table.Row>
            </Table.Header>
            <Table.Body>
              {rows.map(({ graph, row }, i) => (
                <Table.Row key={i}>
                  {several && <Table.Cell><a href={graphPath(graph)} className="font-mono text-sm hover:underline">{graph}</a></Table.Cell>}
                  {columns.map((c) => <Table.Cell key={c} className={cell} title={textOf(row[c])}>{row[c] ? <Value graph={graph} value={row[c]} /> : <None />}</Table.Cell>)}
                </Table.Row>
              ))}
            </Table.Body>
          </Table>
        </div>
      )}
    </LayerCard>
  );
}
