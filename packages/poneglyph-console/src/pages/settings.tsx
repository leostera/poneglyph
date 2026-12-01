import { LayerCard } from "@cloudflare/kumo";
import { instance } from "../data.ts";
import { whole } from "../format.ts";
import { DOCS, PageTitle, RailRow, RailSection } from "../ui.tsx";

export function SettingsPage() {
  return (
    <div className="flex max-w-[860px] flex-col gap-6 px-8 py-7">
      <PageTitle
        title="Instance settings"
        docs={DOCS}
        description={<>What <span className="font-mono">{instance.name}</span> was deployed with. Settings live in its <span className="font-mono">cloudflare.config.ts</span>; change one there and deploy.</>}
      />
      <LayerCard className="px-5 py-2">
        <RailSection title="Deployment">
          <RailRow label="Worker"><span className="font-mono text-sm">{instance.name}</span></RailRow>
          <RailRow label="Poneglyph">{instance.version}</RailRow>
          <RailRow label="Compatibility date">{instance.compatibilityDate}</RailRow>
          <RailRow label="Location hint">{instance.locationHint}</RailRow>
          <RailRow label="Index bucket" hint="Never rename: the index lives here."><span className="font-mono text-sm">{instance.bucket}</span></RailRow>
        </RailSection>
      </LayerCard>
      <LayerCard className="px-5 py-2">
        <RailSection title="Console">
          <RailRow label="Hostname"><span className="font-mono text-sm">{instance.hostname}</span></RailRow>
          <RailRow label="Cloudflare Access team"><span className="font-mono text-sm">{instance.access.team}</span></RailRow>
          <RailRow label="Acts as client"><span className="font-mono text-sm">console</span></RailRow>
        </RailSection>
      </LayerCard>
      <LayerCard className="px-5 py-2">
        <RailSection title="Limits">
          <RailRow label="CPU per request">{whole(instance.limits.cpuMs / 1000)} s</RailRow>
          <RailRow label="Subrequests per request">{whole(instance.limits.subrequests)}</RailRow>
          <RailRow label="Facts per write">1,000</RailRow>
          <RailRow label="Rows per answer">10,000</RailRow>
        </RailSection>
      </LayerCard>
    </div>
  );
}
