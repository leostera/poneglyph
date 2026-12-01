import { ClipboardText, CodeBlock, LayerCard, Table, Tabs } from "@cloudflare/kumo";
import { useState } from "react";
import { instance } from "../data.ts";
import { AsideSection, Divider, Figure, Figures, Page, PageHeader, WithAside } from "../layout.tsx";
import { DOCS } from "../ui.tsx";

const tools = [
  { name: "list_graphs", does: "The graphs this client may read, with their size and index lag." },
  { name: "get_schema", does: "A graph's fields and the types of their values." },
  { name: "query", does: "Runs a Datalog query and returns rows, the watermark it read at, and a read token." },
  { name: "describe_entity", does: "An entity's facts, and the facts on other entities that reference it." },
  { name: "get_status", does: "A graph's layout, watermark and index lag." },
];

const url = `https://${instance.hostname}/mcp`;

const snippets = {
  claude: `claude mcp add --transport http ${instance.name} ${url} \\
  --header "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" \\
  --header "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET"`,
  json: JSON.stringify({
    mcpServers: {
      [instance.name]: {
        url,
        headers: { "CF-Access-Client-Id": "${CF_ACCESS_CLIENT_ID}", "CF-Access-Client-Secret": "${CF_ACCESS_CLIENT_SECRET}" },
      },
    },
  }, null, 2),
  worker: `// Through the binding: no public URL, and the binding's clientId decides what it may read.
const response = await env.PONEGLYPH.fetch("https://poneglyph/mcp", {
  method: "POST",
  headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "query", arguments: { graphId: "tasks", query: 'task:status(Task, "open")' } } }),
});`,
};

export function AgentsPage() {
  const [client, setClient] = useState<keyof typeof snippets>("claude");
  return (
    <WithAside
      aside={
        <AsideSection>
          <Figures title="Endpoint">
            <Figure label="Transport">Streamable HTTP</Figure>
            <Figure label="Sign-in" hint="The hostname sits behind Cloudflare Access; agents use a service token.">Cloudflare Access</Figure>
            <Figure label="Acts as" hint="Callers on the hostname are this client in the instance's grants.">
              <span className="font-mono text-sm font-normal">console</span>
            </Figure>
            <Figure label="Writes">Off</Figure>
          </Figures>
        </AsideSection>
      }
    >
      <Page beside>
      <PageHeader
        title="Connect an agent"
        docs={DOCS}
        subtitle="Agents and Workers can read this instance over MCP: list graphs, read schemas, follow entities and run queries. Grants decide what each one sees."
      />
      <Divider />
      <ClipboardText text={url} />
      <LayerCard className="p-0">
        <div className="border-b border-kumo-line px-3 pt-2">
          <Tabs
            variant="underline"
            tabs={[{ value: "claude", label: "Claude Code" }, { value: "json", label: "Other MCP clients" }, { value: "worker", label: "A Worker" }]}
            selectedValue={client}
            onValueChange={(v) => setClient(v as keyof typeof snippets)}
          />
        </div>
        <div className="p-3">
          <CodeBlock lang={client === "json" ? "jsonc" : client === "worker" ? "ts" : "bash"} code={snippets[client]} />
        </div>
      </LayerCard>
      <section className="flex flex-col gap-3">
        <h2 className="text-base font-semibold">Tools</h2>
        <LayerCard className="overflow-clip p-0">
          <Table>
            <Table.Body>
              {tools.map((t) => (
                <Table.Row key={t.name}>
                  <Table.Cell className="w-[200px] font-mono text-sm">{t.name}</Table.Cell>
                  <Table.Cell className="text-kumo-subtle">{t.does}</Table.Cell>
                </Table.Row>
              ))}
            </Table.Body>
          </Table>
        </LayerCard>
      </section>
      </Page>
    </WithAside>
  );
}
