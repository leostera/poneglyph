// Beside the query editor: the queries saved in this browser, the ones run lately, and the fields
// of the graphs in scope, to start a query from.
import { Button, SkeletonLine, Tabs } from "@cloudflare/kumo";
import { TrashIcon } from "@phosphor-icons/react";
import { useState } from "react";
import { usedFields, useSchema } from "../api.ts";
import { since, whole } from "../format.ts";
import { navigate } from "../router.ts";
import { deleteQuery, forgetHistory, useHistory, useSaved, type Scope } from "../saved.ts";
import { Datalog, predicate } from "../ui.tsx";

type Panel = "saved" | "history" | "fields";

export const scopeWords = (graphs: Scope): string => (graphs.length === 0 ? "all graphs" : graphs.length === 1 ? (graphs[0] ?? "all graphs") : `${graphs.length} graphs`);

export function PlaygroundAside({ openId, fieldGraphs, onLoad, onField }: {
  openId: string | undefined;
  /** The graphs whose fields to list: those in scope, or a few of all. */
  fieldGraphs: readonly string[];
  onLoad: (query: string, graphs: Scope) => void;
  onField: (field: string) => void;
}) {
  const [panel, setPanel] = useState<Panel>("saved");
  return (
    <div className="flex flex-col gap-3">
      <Tabs variant="underline" value={panel} onValueChange={(v) => { if (v === "saved" || v === "history" || v === "fields") setPanel(v); }}
        tabs={[{ value: "saved", label: "Saved" }, { value: "history", label: "History" }, { value: "fields", label: "Fields" }]} />
      {panel === "saved" && <SavedList openId={openId} />}
      {panel === "history" && <HistoryList onLoad={onLoad} />}
      {panel === "fields" && (fieldGraphs.length === 0
        ? <p className="text-sm text-kumo-subtle">This instance has no graphs yet.</p>
        : fieldGraphs.map((g) => <GraphFields key={g} graph={g} titled={fieldGraphs.length > 1} onField={onField} />))}
    </div>
  );
}

function SavedList({ openId }: { openId: string | undefined }) {
  const saved = useSaved();
  if (saved.length === 0) return <p className="text-sm text-kumo-subtle">Nothing saved yet. Save a query with ⌘S to come back to it here.</p>;
  return (
    <>
      <ul className="-mx-2 flex flex-col">
        {saved.map((s) => (
          <li key={s.id} className={`group flex items-start gap-1 rounded-lg px-2 py-1.5 hover:bg-kumo-tint ${s.id === openId ? "bg-kumo-tint" : ""}`}>
            <a href={`/query/${s.id}`} className="flex min-w-0 grow flex-col gap-0.5">
              <span className="truncate text-sm font-medium">{s.name}</span>
              <span className="truncate font-mono text-xs"><Datalog source={s.query.replace(/\s+/g, " ")} /></span>
              <span className="text-xs text-kumo-subtle">{scopeWords(s.graphs)} · saved {since(s.savedAt)}</span>
            </a>
            <Button variant="ghost" size="sm" shape="square" icon={TrashIcon} aria-label={`Delete ${s.name}`} className="opacity-0 group-hover:opacity-100 focus:opacity-100"
              onClick={() => {
                deleteQuery(s.id);
                if (s.id === openId) navigate("/query");
              }} />
          </li>
        ))}
      </ul>
      <p className="text-xs text-kumo-subtle">Saved in this browser.</p>
    </>
  );
}

function HistoryList({ onLoad }: { onLoad: (query: string, graphs: Scope) => void }) {
  const past = useHistory();
  if (past.length === 0) return <p className="text-sm text-kumo-subtle">The queries you run show up here.</p>;
  return (
    <>
      <ul className="-mx-2 flex flex-col">
        {past.map((r) => (
          <li key={`${r.at}`}>
            <button type="button" onClick={() => onLoad(r.query, r.graphs)} className="flex w-full min-w-0 flex-col gap-0.5 rounded-lg px-2 py-1.5 text-left hover:bg-kumo-tint">
              <span className="line-clamp-3 font-mono text-xs"><Datalog source={r.query.replace(/\s+/g, " ")} /></span>
              <span className="text-xs text-kumo-subtle">{scopeWords(r.graphs)} · {r.failed ? "failed" : `${whole(r.rows)} ${r.rows === 1 ? "row" : "rows"}`} · {whole(r.ms)} ms · {since(r.at)}</span>
            </button>
          </li>
        ))}
      </ul>
      <button type="button" onClick={forgetHistory} className="self-start text-xs text-kumo-subtle hover:underline">Clear history</button>
    </>
  );
}

function GraphFields({ graph, titled, onField }: { graph: string; titled: boolean; onField: (field: string) => void }) {
  const schema = useSchema(graph);
  const fields = usedFields(schema.data).filter((f) => predicate(f) !== null).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return (
    <section className="flex flex-col gap-1">
      {titled && <h3 className="font-mono text-xs text-kumo-subtle">{graph}</h3>}
      {!schema.data && <SkeletonLine minWidth={40} maxWidth={80} />}
      {schema.data && fields.length === 0 && <p className="text-sm text-kumo-subtle">No facts yet.</p>}
      <div className="flex flex-wrap gap-1">
        {fields.map((f) => (
          <button key={f} type="button" title={`Add ${f} to the query`} onClick={() => onField(f)}
            className="rounded-md border border-kumo-line px-1.5 py-0.5 font-mono text-xs hover:bg-kumo-tint">{f}</button>
        ))}
      </div>
    </section>
  );
}
