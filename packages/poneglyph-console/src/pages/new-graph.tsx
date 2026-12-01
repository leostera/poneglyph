import { Breadcrumbs, Button, Input, LayerCard, LinkButton, Radio } from "@cloudflare/kumo";
import { GraphIcon } from "@phosphor-icons/react";
import { useState, type FormEvent } from "react";
import { addGraph, graph as findGraph } from "../data.ts";
import { compact } from "../format.ts";
import { Crumbs, Divider, Page, PageHeader } from "../layout.tsx";
import { graphPath, navigate } from "../router.ts";
import { DOCS } from "../ui.tsx";

/** What a graph's id may be, as the instance parses it. */
const GRAPH_ID = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const CAPACITIES = [16, 64, 200] as const;
type Capacity = (typeof CAPACITIES)[number];

/** The id carries the layout: `-p64` gives 64 partitions; no suffix gives the instance's default, 16. */
const graphId = (name: string, partitions: Capacity): string => (partitions === 16 ? name : `${name}-p${partitions}`);

export function NewGraphPage() {
  const [name, setName] = useState("");
  const [partitions, setPartitions] = useState<Capacity>(16);
  const [touched, setTouched] = useState(false);
  const id = graphId(name.trim(), partitions);
  const error = !name.trim() ? "Name the graph."
    : !GRAPH_ID.test(id) ? "Use lowercase letters, digits and hyphens, starting and ending with a letter or digit."
    : /-p\d{1,3}(?:-s\d{1,2})?$/.test(name.trim()) ? "Choose the capacity below instead of writing -p in the name."
    : findGraph(id) ? `${id} exists already.`
    : undefined;

  const create = (event: FormEvent): void => {
    event.preventDefault();
    setTouched(true);
    if (error) return;
    addGraph({ id, partitions, shards: Math.min(32, Math.ceil(partitions / 25)) });
    navigate(graphPath(id));
  };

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
          subtitle="Name the graph and choose how many writes a second it should take. Apps you grant it to can then state facts and query them."
        />
        <Divider />
        <form onSubmit={create} className="flex max-w-[720px] flex-col gap-5">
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
            <Radio.Group
              legend="Write capacity"
              description="Writes spread across this many partitions, each taking about 500 a second. Fixed when the graph is created."
              appearance="card"
              value={String(partitions)}
              onValueChange={(value) => setPartitions(Number(value) as Capacity)}
            >
              {CAPACITIES.map((p) => (
                <Radio.Item
                  key={p}
                  value={String(p)}
                  label={`${p} partitions`}
                  description={`About ${compact(p * 500)} writes a second${p === 16 ? ", the default" : ""}`}
                />
              ))}
            </Radio.Group>
            <div className="flex items-center justify-between gap-4 rounded-lg bg-kumo-recessed px-3 py-2.5">
              <span className="text-kumo-subtle">Graph id</span>
              <span className="truncate font-mono text-sm text-kumo-default">{name.trim() ? id : "…"}</span>
            </div>
          </LayerCard>
          <div className="flex items-center justify-end gap-2">
            <LinkButton variant="secondary" href="/graphs">Cancel</LinkButton>
            <Button variant="primary" type="submit">Create graph</Button>
          </div>
        </form>
      </Page>
    </>
  );
}
