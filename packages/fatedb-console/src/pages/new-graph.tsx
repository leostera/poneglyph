import { Breadcrumbs, Button, Collapsible, Input, LayerCard, LinkButton } from "@cloudflare/kumo";
import { GraphIcon } from "@phosphor-icons/react";
import { useState, type FormEvent } from "react";
import { api, ApiError, graphUrl, invalidate, useGraphs, useInstance } from "../api.ts";
import { Crumbs, Divider, Page, PageHeader } from "../layout.tsx";
import { graphPath, navigate, useLocation } from "../router.ts";
import { Code, DOCS, Problem } from "../ui.tsx";

/** What a graph's id may be, as the instance parses it. */
const GRAPH_ID = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const MAX_PARTITIONS = 512;

type Created = Readonly<{ graph: string; created: boolean; partitions: number; shards: number }>;

export function NewGraphPage() {
  const url = useLocation();
  const { data: instance } = useInstance();
  const { data: graphs } = useGraphs();
  const [name, setName] = useState(url.searchParams.get("name") ?? "");
  const [partitions, setPartitions] = useState("");
  const [touched, setTouched] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<ApiError | null>(null);
  const id = name.trim();
  const count = partitions.trim() === "" ? undefined : Number(partitions);
  const error = !id ? "Name the graph."
    : !GRAPH_ID.test(id) ? "Use lowercase letters, digits and hyphens, starting and ending with a letter or digit."
    : graphs?.some((g) => g.id === id) ? `${id} exists already.`
    : undefined;
  const partitionsError = count === undefined ? undefined
    : !Number.isInteger(count) || count < 1 || count > MAX_PARTITIONS ? `A whole number from 1 to ${MAX_PARTITIONS}.`
    : undefined;

  const create = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    setTouched(true);
    if (error || partitionsError) return;
    setSaving(true);
    setFailure(null);
    try {
      await api<Created>(graphUrl(id), { method: "PUT", body: JSON.stringify(count === undefined ? {} : { partitions: count }) });
      invalidate("/api/graphs");
      navigate(graphPath(id));
    } catch (failed) {
      setFailure(failed instanceof ApiError ? failed : new ApiError(0, String(failed)));
    } finally {
      setSaving(false);
    }
  };

  const client = instance?.clientId ?? "console";
  return (
    <>
      <Crumbs>
        <Breadcrumbs>
          <Breadcrumbs.Link href="/graphs" icon={<GraphIcon size={16} />}>Graphs</Breadcrumbs.Link>
          <Breadcrumbs.Separator />
          <Breadcrumbs.Current>Create a graph</Breadcrumbs.Current>
        </Breadcrumbs>
      </Crumbs>
      <Page>
        <PageHeader
          title="Create a graph"
          inTopBar={false}
          docs={DOCS}
          subtitle="Name the graph. Apps you grant it to can then state facts and query them; it grows its partitions and index shards as they write."
        />
        <Divider />
        <form onSubmit={(e) => void create(e)} className="flex max-w-[720px] flex-col gap-5">
          <LayerCard className="flex flex-col gap-6 p-5">
            <Input
              label="Name"
              description="Lowercase letters, digits and hyphens. Apps open the graph by this id."
              placeholder="tasks"
              autoFocus
              value={name}
              error={touched ? error : undefined}
              onChange={(event) => setName(event.target.value)}
              onBlur={() => setTouched(name.length > 0)}
            />
            <Collapsible.Root>
              <Collapsible.DefaultTrigger>Advanced</Collapsible.DefaultTrigger>
              <Collapsible.DefaultPanel>
                <div className="pt-3">
                  <Input
                    label="Starting partitions"
                    description={`Optional; the instance starts graphs with 16, and they grow on their own. Start with more only when the first minutes bring thousands of writes a second. At most ${MAX_PARTITIONS}.`}
                    placeholder="16"
                    inputMode="numeric"
                    value={partitions}
                    error={partitionsError}
                    onChange={(event) => setPartitions(event.target.value)}
                  />
                </div>
              </Collapsible.DefaultPanel>
            </Collapsible.Root>
          </LayerCard>
          {failure && (failure.status === 403 ? (
            <div className="flex flex-col gap-3">
              <Problem title="The console may not make this graph" error={new Error(`It acts as the client id ${client}, which needs the write grant for ${id}. Add it to this instance's cloudflare.config.ts, and deploy:`)} />
              <Code lang="typescript" code={`grants: {\n  ${JSON.stringify(client)}: { ${JSON.stringify(id)}: ["read", "write"] },\n}`} />
            </div>
          ) : <Problem title="The graph was not made" error={failure} />)}
          <div className="flex items-center justify-end gap-2">
            <LinkButton variant="secondary" href="/graphs">Cancel</LinkButton>
            <Button variant="primary" type="submit" loading={saving}>Create graph</Button>
          </div>
        </form>
      </Page>
    </>
  );
}
