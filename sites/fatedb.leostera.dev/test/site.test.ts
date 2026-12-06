import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { INSTALLS, LINKS, PILLARS, USE_CASES, VERSION } from "../src/content.ts";
import { esc, renderBody } from "../src/render.ts";

describe("fatedb.leostera.dev", () => {
  it("ships a 404 page and llms.txt", () => {
    expect(readFileSync(new URL("../public/404.html", import.meta.url), "utf8")).toContain('href="/"');
    expect(readFileSync(new URL("../public/llms.txt", import.meta.url), "utf8")).toContain("npx fatedb create");
  });

  it("links only to https destinations and never references dead domains", () => {
    for (const url of Object.values(LINKS)) {
      const parsed = new URL(url);
      expect(parsed.protocol).toBe("https:");
      expect(parsed.hostname).not.toBe("fatedb.dev");
      expect(parsed.hostname).not.toContain("poneglyph");
    }
  });

  it("renders all 5 value pillars in priority order and all 3 use cases", () => {
    const html = renderBody();
    expect(html).toContain(`v${VERSION}`);
    expect(PILLARS).toHaveLength(5);
    expect(USE_CASES).toHaveLength(3);
    expect(INSTALLS.length).toBeGreaterThanOrEqual(2);

    const order = [
      "proper graph database",
      "Projections built in",
      "Self-hosted and completely private",
      "Pay-as-you-go",
      "Fast enough to stay out of your way",
    ];
    let prev = -1;
    for (const phrase of order) {
      const idx = html.indexOf(phrase);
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
