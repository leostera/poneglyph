import { Button, ClipboardText, LayerCard, SkeletonLine, Tabs } from "@cloudflare/kumo";
import { PlayIcon } from "@phosphor-icons/react";
import { useEffect, useState } from "react";
import { ApiError, useResource, type Agents } from "../api.ts";
import { AsideSection, Divider, Figure, Figures, Page, PageHeader, WithAside } from "../layout.tsx";
import { Code, CodeEditor, DOCS, Highlighted, Problem, RFD } from "../ui.tsx";

type Client = "claude" | "json" | "worker";

function snippets(agents: Agents, name: string): Record<Client, { code: string; lang: "bash" | "json" | "typescript" }> {
  return {
    claude: { lang: "bash", code: `claude mcp add --transport http ${name} ${agents.endpoint} \\
  --header "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" \\
  --header "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET"` },
    json: { lang: "json", code: JSON.stringify({
      mcpServers: { [name]: { url: agents.endpoint, headers: { "CF-Access-Client-Id": "${CF_ACCESS_CLIENT_ID}", "CF-Access-Client-Secret": "${CF_ACCESS_CLIENT_SECRET}" } } },
    }, null, 2) },
    worker: { lang: "typescript", code: `// A Worker in the account reaches /mcp through its binding, as the binding's clientId.
const response = await env.PONEGLYPH.fetch("https://poneglyph/mcp", {
  method: "POST",
  headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
  body: JSON.stringify({
    jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "execute", arguments: { code: \`return (await poneglyph.graphs()).map((g) => g.id)\` } },
  }),
});` },
  };
}

type Outcome = Readonly<{ ok: boolean; text: string; ms: number }>;

/** Calls execute as an agent would, through this hostname's /mcp. */
async function execute(code: string): Promise<Outcome> {
  const started = performance.now();
  let response: Response;
  try {
    response = await fetch("/mcp", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "execute", arguments: { code } } }),
      signal: AbortSignal.timeout(35_000),
    });
  } catch {
    throw new ApiError(0, "The instance did not answer. If your Cloudflare Access session has expired, reload the page to sign in again.");
  }
  const rawText = await response.text();
  const payload = response.headers.get("content-type")?.includes("text/event-stream")
    ? rawText.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).filter(Boolean).pop() ?? ""
    : rawText;
  const body = parseMcpPayload(payload);
  const ms = Math.round(performance.now() - started);
  if (!response.ok || body === null) throw new ApiError(response.status, `/mcp answered ${response.status}`);
  if (body.error !== undefined) return { ok: false, text: body.error.message, ms };
  if (body.result === undefined) throw new ApiError(response.status, "/mcp answered without result or error");
  return { ok: !body.result.isError, text: body.result.content[0]?.text ?? "", ms };
}

type McpPayload = { result?: { isError: boolean; content: { text: string }[] }; error?: { message: string } };

function parseMcpPayload(text: string): McpPayload | null {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return null; }
  if (typeof raw !== "object" || raw === null) return null;
  const out: McpPayload = {};
  if ("error" in raw && typeof raw.error === "object" && raw.error !== null && "message" in raw.error && typeof raw.error.message === "string") {
    out.error = { message: raw.error.message };
  }
  if ("result" in raw && typeof raw.result === "object" && raw.result !== null) {
    const isError = "isError" in raw.result && raw.result.isError === true;
    const content: { text: string }[] = [];
    if ("content" in raw.result && Array.isArray(raw.result.content)) {
      for (const item of raw.result.content) {
        if (typeof item === "object" && item !== null && "text" in item && typeof item.text === "string") content.push({ text: item.text });
      }
    }
    out.result = { isError, content };
  }
  return out;
}

export function AgentsPage() {
  const agents = useResource<Agents>("/api/agents", 60_000);
  const instance = useResource<{ name: string }>("/api/instance", 60_000);
  const [client, setClient] = useState<Client>("claude");
  const [code, setCode] = useState("");
  const [running, setRunning] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [failure, setFailure] = useState<Error | null>(null);
  useEffect(() => {
    if (agents.data && code === "") setCode(agents.data.example);
  }, [agents.data, code]);
  const run = (): void => {
    setRunning(true);
    setFailure(null);
    execute(code).then(setOutcome, setFailure).finally(() => setRunning(false));
  };
  const shown = agents.data ? snippets(agents.data, instance.data?.name ?? "poneglyph")[client] : undefined;
  return (
    <WithAside
      aside={
        <AsideSection>
          <Figures title="Endpoint">
            <Figure label="Tool" hint="One tool: the agent writes code against the API, and gets back what it returns.">
              <span className="font-mono text-sm font-normal">execute</span>
            </Figure>
            <Figure label="Sandbox" hint="Each run is a Dynamic Worker with no network. Its only way out is the API, which is read-only.">No network</Figure>
            <Figure label="Transport">Streamable HTTP</Figure>
            <Figure label="Sign-in" hint="This hostname sits behind Cloudflare Access. Agents outside the account use an Access service token.">Cloudflare Access</Figure>
            <Figure label="Acts as" hint="Agents on this hostname are this client id in the instance's grants. Through a binding, they are the binding's.">
              <span className="font-mono text-sm font-normal">{agents.data?.clientId ?? "…"}</span>
            </Figure>
            <Figure label="Writes">Off</Figure>
          </Figures>
          <p className="text-sm text-kumo-subtle">
            Code first: one call can list graphs, read a schema, run several queries and join them, where separate tools take a round trip through the model each.
          </p>
        </AsideSection>
      }
    >
      <Page beside>
        <PageHeader
          title="Connect an agent"
          docs={RFD("RFD0012-console-and-agents")}
          subtitle="Agents read this instance by writing code. /mcp has one tool, execute: the agent sends JavaScript that calls the API below, and Poneglyph runs it in a sandbox and returns what it returns."
        />
        <Divider />
        {agents.error && <Problem error={agents.error} onRetry={agents.reload} />}
        {agents.data ? <ClipboardText text={agents.data.endpoint} /> : <SkeletonLine minWidth={40} maxWidth={60} />}
        <LayerCard className="p-0">
          <div className="border-b border-kumo-line px-3 pt-2">
            <Tabs
              variant="underline"
              tabs={[{ value: "claude", label: "Claude Code" }, { value: "json", label: "Other MCP clients" }, { value: "worker", label: "A Worker" }]}
              value={client}
              onValueChange={(v) => { if (v === "claude" || v === "json" || v === "worker") setClient(v); }}
            />
          </div>
          <div className="p-3">{shown && <Code lang={shown.lang} code={shown.code} />}</div>
        </LayerCard>

        <section className="flex flex-col gap-3">
          <div>
            <h2 className="text-base font-semibold">The API the code sees</h2>
            <p className="mt-0.5 text-sm text-kumo-subtle">The tool's description carries these types, so agents write against them.</p>
          </div>
          {agents.data ? <Code lang="typescript" code={agents.data.types} /> : <SkeletonLine />}
        </section>

        <section className="flex flex-col gap-3">
          <div>
            <h2 className="text-base font-semibold">Try it</h2>
            <p className="mt-0.5 text-sm text-kumo-subtle">Runs through this hostname's /mcp, as an agent's call would, and as the same client id.</p>
          </div>
          <LayerCard className="p-0">
            <CodeEditor label="Code to run" value={code} onChange={setCode} onRun={run} minHeight={140} colour={(source) => <Highlighted code={source} lang="typescript" />} />
            <div className="flex items-center justify-between gap-3 border-t border-kumo-line px-3 py-2">
              <span className="text-sm text-kumo-subtle">The body of an async function: <span className="font-mono">return</span> what you want back.</span>
              <Button variant="primary" icon={PlayIcon} onClick={run} loading={running} title="Run (⌘↵)">Run <span className="text-xs opacity-75">⌘↵</span></Button>
            </div>
          </LayerCard>
          {failure && <Problem title="The call failed" error={failure} />}
          {outcome && (
            <div className="flex flex-col gap-2">
              <span className="text-sm text-kumo-subtle">{outcome.ok ? "Returned" : "Failed"} in {outcome.ms} ms</span>
              <Code lang="json" code={outcome.text} />
            </div>
          )}
        </section>
      </Page>
    </WithAside>
  );
}
