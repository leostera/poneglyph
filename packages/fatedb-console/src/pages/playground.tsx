// The query playground (/query): Datalog against one graph, several or all of them, with the
// queries saved in this browser, the ones run lately, and the graphs' fields beside it. A saved
// query has its own address, /query/<id>; an unsaved one travels in ?q= and ?graphs=.
import { Badge, Button, Combobox, Dialog, Input, LayerCard, Select } from "@cloudflare/kumo";
import { FloppyDiskIcon, LinkIcon, PlayIcon, PlusIcon } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import { useGraphs } from "../api.ts";
import { AsideSection, Divider, Page, PageHeader, WithAside } from "../layout.tsx";
import { Results, rowCount, runOn, type Consistency, type Run } from "../query.tsx";
import { navigate } from "../router.ts";
import { remember, sameScope, saveQuery, useSaved, type Scope } from "../saved.ts";
import { CodeEditor, Datalog, DOCS, predicate, variablesOf } from "../ui.tsx";
import { since } from "../format.ts";
import { PlaygroundAside, scopeWords } from "./playground-aside.tsx";

/** Graphs whose fields are listed when the query runs on all of them. */
const FIELD_GRAPHS = 6;

const linkTo = (query: string, graphs: Scope): string =>
  `/query?q=${encodeURIComponent(query)}${graphs.length > 0 ? `&graphs=${graphs.map(encodeURIComponent).join(",")}` : ""}`;
const scopeFrom = (param: string | null): Scope | null => (param === null ? null : param.split(",").filter(Boolean));

/** A variable named after a field's last segment: onepiece:name gives Name. */
function variableFor(field: string): string {
  const word = (field.split(/[:/#]/).filter(Boolean).at(-1) ?? "").replace(/[^A-Za-z0-9]/g, "");
  return /^[A-Za-z]/.test(word) ? word.slice(0, 1).toUpperCase() + word.slice(1) : "Value";
}

export function PlaygroundPage({ savedId, url }: { savedId: string | undefined; url: URL }) {
  const graphs = useGraphs();
  const ids = (graphs.data ?? []).map((g) => g.id);
  const opened = useSaved().find((s) => s.id === savedId);
  const [text, setText] = useState(() => url.searchParams.get("q") ?? opened?.query ?? "");
  const [scope, setScope] = useState<Scope>(() => scopeFrom(url.searchParams.get("graphs")) ?? opened?.graphs ?? []);
  const [consistency, setConsistency] = useState<Consistency>("own-writes");
  const [run, setRun] = useState<Run | null>(null);
  const [naming, setNaming] = useState(false);
  const [copied, setCopied] = useState(false);
  const editor = useRef<HTMLTextAreaElement>(null);
  const runs = useRef(0);
  useEffect(() => editor.current?.focus(), []);

  // A query in the address, or a saved one opened, runs once the graphs it needs are known.
  type Pending = Readonly<{ query: string; graphs: Scope }>;
  const pending = useRef<Pending | null>(text.trim() !== "" && (url.searchParams.has("q") || opened !== undefined) ? { query: text.trim(), graphs: scope } : null);

  // Opening a saved query loads it and runs it; leaving one for /query starts afresh.
  const shown = useRef(savedId);
  useEffect(() => {
    if (shown.current === savedId) return;
    if (opened !== undefined) {
      setText(opened.query);
      setScope(opened.graphs);
      pending.current = { query: opened.query, graphs: opened.graphs };
    } else if (savedId === undefined && !url.searchParams.has("q")) {
      setText("");
      setScope([]);
      setRun(null);
    }
    shown.current = savedId;
  }, [savedId]);

  const execute = (query: string = text.trim(), chosen: Scope = scope): void => {
    const on = chosen.length > 0 ? chosen : ids;
    if (!query || on.length === 0) return;
    if (savedId === undefined) history.replaceState(null, "", linkTo(query, chosen));
    const n = ++runs.current;
    const started = performance.now();
    setRun({ query, graphs: on, running: true, answers: [] });
    void runOn(on, query, consistency).then((answers) => {
      if (n !== runs.current) return;
      const ms = Math.round(performance.now() - started);
      setRun({ query, graphs: on, running: false, ms, answers });
      let failed = true;
      for (const a of answers) if (a.error === undefined) { failed = false; break; }
      remember({ query, graphs: chosen, at: Date.now(), rows: rowCount(answers), ms, failed });
    });
  };

  useEffect(() => {
    const next = pending.current;
    if (next === null || (next.graphs.length === 0 && graphs.data === undefined)) return;
    pending.current = null;
    execute(next.query, next.graphs);
  });

  const dirty = opened !== undefined && (opened.query !== text.trim() || !sameScope(opened.graphs, scope));
  const afresh = (): void => {
    setText("");
    setScope([]);
    setRun(null);
    navigate("/query");
    editor.current?.focus();
  };
  const save = (name?: string): void => {
    const query = text.trim();
    if (!query || (opened !== undefined && !dirty && name === undefined)) return;
    if (name === undefined && opened === undefined) return setNaming(true);
    const target = name !== undefined ? { name } : opened !== undefined ? { id: opened.id, name: opened.name } : { name: "My query" };
    const saved = saveQuery({ ...target, query, graphs: scope });
    setNaming(false);
    if (saved.id !== savedId) navigate(`/query/${saved.id}`);
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "s") {
        e.preventDefault();
        save();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const addField = (field: string): void => {
    const p = predicate(field);
    if (p === null) return;
    setText((current) => {
      const used = new Set(variablesOf(current));
      let v = variableFor(field);
      for (let i = 2; used.has(v); i++) v = `${variableFor(field)}${i}`;
      const atom = `${p}(Entity, ${v})`;
      return current.trim() === "" ? atom : `${current.replace(/\s+$/, "")},\n${atom}`;
    });
    editor.current?.focus();
  };

  return (
    <WithAside aside={
      <AsideSection>
        <PlaygroundAside openId={savedId} fieldGraphs={(scope.length > 0 ? scope : ids).slice(0, FIELD_GRAPHS)} onField={addField}
          onLoad={(query, graphs) => {
            setText(query);
            setScope(graphs);
            setRun(null);
            navigate(linkTo(query, graphs));
          }} />
      </AsideSection>
    }>
      <Page beside>
        <PageHeader
          title={opened?.name ?? "Query"}
          {...(opened === undefined ? { docs: DOCS } : {})}
          subtitle={opened
            ? <span className="flex items-center gap-2">On {scopeWords(opened.graphs)} · saved {since(opened.savedAt)}{dirty && <Badge variant="outline">Unsaved changes, ⌘S saves them</Badge>}</span>
            : savedId !== undefined
              ? "This browser has no saved query by that address. It may have been saved in another browser, or deleted."
              : "Run Datalog against one graph, several or all of them, and save what you will run again."}
          actions={
            <div className="flex gap-2">
              <Button variant="ghost" icon={PlusIcon} onClick={afresh}>New</Button>
              <Button variant="secondary" icon={LinkIcon} disabled={!text.trim()} onClick={() => {
                void navigator.clipboard.writeText(location.origin + linkTo(text.trim(), scope));
                setCopied(true);
                setTimeout(() => setCopied(false), 2_000);
              }}>{copied ? "Copied" : "Copy link"}</Button>
              <Button variant="secondary" icon={FloppyDiskIcon} disabled={!text.trim() || (opened !== undefined && !dirty)} onClick={() => save()}>
                {opened !== undefined && !dirty ? "Saved" : "Save"}
              </Button>
            </div>
          }
        />
        <Divider />
        <div className="flex flex-wrap items-center gap-3">
          <span className="text-sm font-medium">Graphs</span>
          <Combobox multiple items={ids} value={[...scope]} onValueChange={(v, details) => {
            // Escape in a closed chooser would clear it, which widens the query to every graph.
            if (details.reason !== "escape-key" && Array.isArray(v)) setScope(v.filter((item): item is string => typeof item === "string"));
          }}>
            <Combobox.TriggerMultipleWithInput aria-label="Graphs to query" value={[...scope]} className="min-w-[320px] grow"
              placeholder={scope.length === 0 ? `All ${ids.length} graphs: type to choose some` : "Add a graph"}
              renderItem={(g: string) => <Combobox.Chip removeLabel={`Remove ${g}`}>{g}</Combobox.Chip>} />
            <Combobox.Content>
              <Combobox.List>{(g: unknown) => <Combobox.Item value={g}>{String(g)}</Combobox.Item>}</Combobox.List>
              <Combobox.Empty>No graph by that name</Combobox.Empty>
            </Combobox.Content>
          </Combobox>
        </div>
        <LayerCard className="p-0">
          <CodeEditor ref={editor} label="Datalog query" value={text} onChange={setText} onRun={() => execute()} placeholder="app:title(Task, Title)" colour={(source) => <Datalog source={source} />} />
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-kumo-line px-3 py-2">
            <span className="text-sm text-kumo-subtle">Capitalised words are variables; one in two atoms joins them.</span>
            <div className="flex items-center gap-2">
              <Select aria-label="Consistency" value={consistency} onValueChange={(v) => { if (v === "own-writes" || v === "snapshot") setConsistency(v); }} items={{ "own-writes": "Own writes", snapshot: "Snapshot" }} />
              <Button variant="primary" icon={PlayIcon} onClick={() => execute()} loading={run?.running ?? false} disabled={ids.length === 0 && scope.length === 0} title="Run (⌘↵)">
                Run <span className="text-xs opacity-75">⌘↵</span>
              </Button>
            </div>
          </div>
        </LayerCard>
        {run !== null && !run.running && <Results run={run} />}
        <SaveDialog open={naming} onOpenChange={setNaming} suggested={suggestName(text)} onSave={save} />
      </Page>
    </WithAside>
  );
}

/** A name to start from: the fields the query reads. */
function suggestName(query: string): string {
  const fields = [...query.matchAll(/([a-z][A-Za-z0-9:_?+.-]*|'[^']*')\s*\(/g)].map((m) => (m[1] ?? "").replace(/'/g, "").split(/[:/#]/).at(-1));
  return [...new Set(fields)].slice(0, 3).join(", ") || "My query";
}

function SaveDialog({ open, onOpenChange, suggested, onSave }: { open: boolean; onOpenChange: (open: boolean) => void; suggested: string; onSave: (name: string) => void }) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog className="w-[440px] max-w-[calc(100vw-2rem)] p-6">
        <Dialog.Title className="text-lg font-semibold">Save this query</Dialog.Title>
        <form className="mt-4 flex flex-col gap-4" onSubmit={(e) => {
          e.preventDefault();
          const name = new FormData(e.currentTarget).get("name");
          if (typeof name === "string" && name.trim() !== "") onSave(name.trim());
        }}>
          <Input name="name" label="Name" defaultValue={suggested} autoFocus />
          <div className="flex justify-end gap-2">
            <Button type="button" variant="secondary" onClick={() => onOpenChange(false)}>Cancel</Button>
            <Button type="submit" variant="primary">Save</Button>
          </div>
        </form>
      </Dialog>
    </Dialog.Root>
  );
}
