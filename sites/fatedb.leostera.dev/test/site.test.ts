import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { AGENTS, INSTALLS, LINKS, ONBOARD_PROMPT, PILLARS, SCREENS, USE_CASES } from "../src/content.ts";
import { esc, renderBody } from "../src/render.ts";

describe("fatedb.leostera.dev", () => {
  it("ships a 404 page, llms.txt, agent logos, and control plane screenshots", () => {
    expect(readFileSync(new URL("../public/404.html", import.meta.url), "utf8")).toContain('href="/"');
    expect(readFileSync(new URL("../public/llms.txt", import.meta.url), "utf8")).toContain("npx fatedb create");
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

  it("renders agent onboarding, control plane screens, 9 why cards, 3 use cases, and minimal footer", () => {
    const html = renderBody();
    expect(html).toContain("a cloudflare-native graph database for agentic scale");
    expect(html).toContain("Onboard your agent to fatedb");
    expect(html).toContain(esc(ONBOARD_PROMPT));
    expect(html).toContain("Built-in control plane");
    expect(html).toContain("built with &lt;3 by @leostera at @cloudflare");
    expect(html).not.toContain("Verified before it ships");

    expect(PILLARS).toHaveLength(9);
    expect(USE_CASES).toHaveLength(3);
    expect(INSTALLS.length).toBeGreaterThanOrEqual(2);

    const order = [
      "Cloudflare-native",
      "Web-scale",
      "Built-in MCP",
      "Datalog",
      "Projections",
      "Flexible semantic schemas",
      "Immutable fact history",
      "Fast",
      "Control plane included",
    ];
    let prev = html.indexOf('<ol class="pillars">');
    for (const phrase of order) {
      const idx = html.indexOf(phrase, prev + 1);
      expect(idx, `expected "${phrase}" in rendered HTML`).toBeGreaterThan(prev);
      prev = idx;
    }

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
