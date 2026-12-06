import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { AGENTS, CREATE_CMD, LINKS, ONBOARD_PROMPT, SCREENS, USE_CASES } from "../src/content.ts";
import { esc, renderBody } from "../src/render.ts";

describe("fatedb.leostera.dev", () => {
  it("ships a 404 page, llms.txt, agent logos, and control plane screenshots", () => {
    expect(readFileSync(new URL("../public/404.html", import.meta.url), "utf8")).toContain('href="/"');
    expect(readFileSync(new URL("../public/llms.txt", import.meta.url), "utf8")).toContain("npx fatedb create");
    expect(existsSync(new URL("../public/screens/playground.png", import.meta.url))).toBe(true);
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

  it("renders Linear-style chapters, hero CTA, control plane screens, use cases, and minimal footer", () => {
    const html = renderBody();
    expect(html).toContain("a cloudflare-native graph database for agentic scale");
    expect(html).toContain("Onboard your agent to fatedb");
    expect(html).toContain(esc(ONBOARD_PROMPT));
    expect(html).toContain(CREATE_CMD);
    expect(html).toContain("built with &lt;3 by @leostera at @cloudflare");
    expect(html).not.toContain("Verified before it ships");

    const chapters = [
      "Write immutable facts. Query across hops in Datalog.",
      "Turn every graph change into Workers, Queues, or R2 datasets.",
      "Built for humans and agents from day one.",
      "Self-hosted in your account. Zero idle bill. Scales on its own.",
      "What you can build with it.",
    ];
    let prev = -1;
    for (const heading of chapters) {
      const idx = html.indexOf(heading, prev + 1);
      expect(idx, `expected chapter "${heading}"`).toBeGreaterThan(prev);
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
