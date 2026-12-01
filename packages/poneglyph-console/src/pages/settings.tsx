import { LayerCard } from "@cloudflare/kumo";
import { instance } from "../data.ts";
import { whole } from "../format.ts";
import { Divider, Figure, Figures, Page, PageHeader } from "../layout.tsx";
import { DOCS } from "../ui.tsx";

export function SettingsPage() {
  return (
    <Page>
      <PageHeader
        title="Instance settings"
        docs={DOCS}
        subtitle={<>What <span className="font-mono">{instance.name}</span> was deployed with. Settings live in its <span className="font-mono">cloudflare.config.ts</span>; change one there and deploy.</>}
      />
      <Divider />
      <div className="grid max-w-[860px] gap-5">
        <LayerCard className="px-5 py-3">
          <Figures title="Deployment">
            <Figure label="Worker"><span className="font-mono text-sm font-normal">{instance.name}</span></Figure>
            <Figure label="Poneglyph">{instance.version}</Figure>
            <Figure label="Compatibility date">{instance.compatibilityDate}</Figure>
            <Figure label="Location hint">{instance.locationHint}</Figure>
            <Figure label="Index bucket" hint="Never rename: the index lives here."><span className="font-mono text-sm font-normal">{instance.bucket}</span></Figure>
          </Figures>
        </LayerCard>
        <LayerCard className="px-5 py-3">
          <Figures title="Console">
            <Figure label="Hostname"><span className="font-mono text-sm font-normal">{instance.hostname}</span></Figure>
            <Figure label="Cloudflare Access team"><span className="font-mono text-sm font-normal">{instance.access.team}</span></Figure>
            <Figure label="Acts as client"><span className="font-mono text-sm font-normal">console</span></Figure>
          </Figures>
        </LayerCard>
        <LayerCard className="px-5 py-3">
          <Figures title="Limits">
            <Figure label="CPU per request">{whole(instance.limits.cpuMs / 1000)} s</Figure>
            <Figure label="Subrequests per request">{whole(instance.limits.subrequests)}</Figure>
            <Figure label="Facts per write">1,000</Figure>
            <Figure label="Rows per answer">10,000</Figure>
          </Figures>
        </LayerCard>
      </div>
    </Page>
  );
}
