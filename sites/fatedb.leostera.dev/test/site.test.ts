import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { AGENTS, CREATE_CMD, HERO_NODES, LINKS, ONBOARD_PROMPT, SCREENS, USE_CASES } from "../src/content.ts";
import { esc, renderBody } from "../src/render.ts";

describe("fatedb.leostera.dev", () => {
  it("ships a 404 page, llms.txt, agent logos, and control plane screenshots", () => {
    expect(readFileSync(new URL("../public/404.html", import.meta.url), "utf8")).toContain('href="/"');
    expect(readFileSync(new URL("../public/llms.txt", import.meta.url), "utf8")).toContain("npx fatedb create");
    expect(existsSync(new URL("../public/screens/schema.png", import.meta.url))).toBe(true);
    for (const agent of AGENTS) {
      expect(existsSync(new URL(`../public/logos/${agent}.svg`, import.meta.url))).toBe(true);
    }
    for (const screen of SCREENS) {
      expect(existsSync(new URL(`../public${screen.src}`, import.meta.url))).toBe(true);
    }
  });

  it("links only to https destinations and never references dead domains", () => {
    for (const url of Object.values(LINKS)) {
      const parsed = new URL(url);
      expect(parsed.protocol).toBe("https:");
      expect(parsed.hostname).not.toBe("fatedb.dev");
      expect(parsed.hostname).not.toContain("poneglyph");
    }
  });

  it("renders the hero graph, 5 narrative acts in order, control plane screens, use cases, and minimal footer", () => {
    const html = renderBody();
    expect(html).toContain("a cloudflare-native graph database for agentic scale");
    expect(html).toContain("agent memory system, media catalog, or code analysis tool");
    expect(html).toContain("Onboard your agent to fatedb");
    expect(html).toContain(esc(ONBOARD_PROMPT));
    expect(html).toContain(CREATE_CMD);
    expect(html).toContain("built with &lt;3 by @leostera at @cloudflare");
    expect(html).not.toContain("Verified before it ships");

    for (const node of HERO_NODES) {
      expect(html).toContain(esc(node.label));
    }

    const chapters = [
      "Built for Agentic Scale on Cloudflare",
      "Start with facts, or define a schema upfront. Query in Datalog.",
      "React to every graph change. Build real-time data systems.",
      "Built for both your team and your agents.",
      "What you can build with it.",
    ];
    let prev = -1;
    for (const heading of chapters) {
      const idx = html.indexOf(heading, prev + 1);
      expect(idx, `expected chapter "${heading}"`).toBeGreaterThan(prev);
      prev = idx;
    }

    // Keep storage implementation details off the public product landing page
    expect(html.toLowerCase()).not.toContain("watermark");
    expect(html.toLowerCase()).not.toContain("sealed r2");
    expect(html).not.toContain("PartitionDO");
    expect(html).not.toContain("ProjectionDO");
    expect(html).not.toContain("DO + R2");
    expect(html).toContain("onepiece.leostera.dev");
    expect(html).toContain("Replay");

    for (const uc of USE_CASES) {
      expect(html).toContain(esc(uc.title));
    }
  });

  it("enforces a strict same-origin CSP without blocking site scripts", () => {
    const headers = readFileSync(new URL("../public/_headers", import.meta.url), "utf8");
    expect(headers).toContain("script-src 'self'");
    expect(headers).toContain("style-src 'self'");
    expect(headers).not.toContain("unsafe-inline");
  });
});
