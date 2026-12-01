import { LayerCard } from "@cloudflare/kumo";
import { ArrowSquareOutIcon } from "@phosphor-icons/react";
import { useInstance } from "../api.ts";
import { Divider, Figure, Figures, Page, PageHeader } from "../layout.tsx";
import { DOCS, Problem } from "../ui.tsx";

export function SettingsPage() {
  const { data: instance, error, reload } = useInstance();
  const mono = (text: string | undefined) => <span className="font-mono text-sm font-normal">{text ?? "…"}</span>;
  return (
    <Page>
      <PageHeader
        title="Instance settings"
        docs={DOCS}
        subtitle={<>What <span className="font-mono">{instance?.name ?? "this instance"}</span> was deployed with. Settings live in its <span className="font-mono">cloudflare.config.ts</span>; change one there and deploy.</>}
      />
      <Divider />
      {error && <Problem error={error} onRetry={reload} />}
      <div className="grid max-w-[860px] gap-5">
        <LayerCard className="px-5 py-3">
          <Figures title="Deployment">
            <Figure label="Worker">
              {instance ? (
                <a href={`https://dash.cloudflare.com/?to=/:account/workers/services/view/${instance.name}/production`} target="_blank" rel="noopener" className="inline-flex items-center gap-1 font-mono text-sm font-normal hover:underline">
                  {instance.name}
                  <ArrowSquareOutIcon size={14} className="text-kumo-subtle" aria-label="Opens in the Cloudflare dashboard" />
                </a>
              ) : mono(undefined)}
            </Figure>
            <Figure label="Poneglyph">{instance?.version ?? "…"}</Figure>
            <Figure label="Index bucket" hint="Never rename it: the index lives here.">{mono(instance?.bucket)}</Figure>
            <Figure label="Location hint" hint="Where new Durable Objects are placed.">{instance ? instance.locationHint ?? "none" : "…"}</Figure>
          </Figures>
        </LayerCard>
        <LayerCard className="px-5 py-3">
          <Figures title="Console">
            <Figure label="Hostname">{mono(instance?.hostname)}</Figure>
            <Figure label="Cloudflare Access team">{mono(instance?.access.teamDomain)}</Figure>
            <Figure label="Access application" hint="The AUD tag of the Access application on the hostname. The instance refuses requests without its token.">
              <span className="font-mono text-sm font-normal" title={instance?.access.aud}>{instance ? `${instance.access.aud.slice(0, 12)}…` : "…"}</span>
            </Figure>
            <Figure label="Acts as client" hint="The console and agents on the hostname use this client id; the grants decide what it sees.">{mono(instance?.clientId)}</Figure>
          </Figures>
        </LayerCard>
        <LayerCard className="px-5 py-3">
          <Figures title="Limits">
            <Figure label="Facts per write">1,000</Figure>
            <Figure label="Bytes per write">1 MB</Figure>
            <Figure label="Rows per answer">10,000</Figure>
            <Figure label="Query time">10 s</Figure>
            <Figure label="Agent code time">30 s</Figure>
            <Figure label="Partitions per graph">512</Figure>
          </Figures>
        </LayerCard>
      </div>
    </Page>
  );
}
