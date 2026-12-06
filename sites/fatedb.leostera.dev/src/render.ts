import {
  AGENTS,
  CONTROL_SUBS,
  CREATE_CMD,
  GRAPH_CODE,
  GRAPH_SUBS,
  HERO_EDGES,
  HERO_NODES,
  INFRA_CODE,
  INFRA_GRANTS_CODE,
  INFRA_SUBS,
  LINKS,
  ONBOARD_PROMPT,
  PROJECTION_CODE,
  PROJECTION_SUBS,
  SCREENS,
  USE_CASES,
  type HeroGraphNode,
  type SubFeature,
} from "./content.ts";

export function esc(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/** Lightweight, zero-dependency syntax painter for TS/Datalog/shell snippets. */
export function paintCode(source: string): string {
  return source
    .split("\n")
    .map((line) => paintLine(line))
    .join("\n");
}

function paintLine(line: string): string {
  const trimmed = line.trimStart();
  if (trimmed.startsWith("//") || trimmed.startsWith("#")) {
    return `<span class="tok-com">${esc(line)}</span>`;
  }
  if (trimmed.startsWith("$ ")) {
    const idx = line.indexOf("$ ");
    return `${esc(line.slice(0, idx))}<span class="tok-prompt">$</span> <span class="tok-cmd">${esc(line.slice(idx + 2))}</span>`;
  }

  let out = "";
  let i = 0;
  while (i < line.length) {
    const ch = line.charAt(i);
    if (ch === "/" && line.charAt(i + 1) === "/") {
      out += `<span class="tok-com">${esc(line.slice(i))}</span>`;
      break;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      let j = i + 1;
      while (j < line.length && line.charAt(j) !== ch) {
        if (line.charAt(j) === "\\") j += 2;
        else j += 1;
      }
      const end = j < line.length ? j + 1 : line.length;
      out += `<span class="tok-str">${esc(line.slice(i, end))}</span>`;
      i = end;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < line.length && /[A-Za-z0-9_:-]/.test(line.charAt(j))) j += 1;
      const word = line.slice(i, j);
      if (word.includes(":") && !word.endsWith(":")) {
        out += `<span class="tok-pred">${esc(word)}</span>`;
      } else if (KEYWORDS.has(word)) {
        out += `<span class="tok-kw">${esc(word)}</span>`;
      } else if (/^[A-Z][A-Za-z0-9_]*$/.test(word)) {
        out += `<span class="tok-var">${esc(word)}</span>`;
      } else {
        out += esc(word);
      }
      i = j;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let j = i + 1;
      while (j < line.length && /[0-9._]/.test(line.charAt(j))) j += 1;
      out += `<span class="tok-num">${esc(line.slice(i, j))}</span>`;
      i = j;
      continue;
    }
    out += esc(ch);
    i += 1;
  }
  return out;
}

const KEYWORDS = new Set([
  "await",
  "const",
  "default",
  "export",
  "import",
  "from",
  "using",
  "return",
  "true",
  "false",
]);

function renderSubGrid(items: readonly SubFeature[]): string {
  const cells = items
    .map(
      (item) => `      <div class="sub-item">
        <h3>${esc(item.title)}</h3>
        <p>${esc(item.body)}</p>
      </div>`,
    )
    .join("\n");
  return `    <div class="sub-grid">
${cells}
    </div>`;
}

function renderCodeWindow(title: string, code: string): string {
  return `<figure class="panel">
      <div class="chrome" aria-hidden="true"><i></i><i></i><i></i><span>${esc(title)}</span></div>
      <pre><code>${paintCode(code)}</code></pre>
    </figure>`;
}

function renderHeroGraph(): string {
  const byId = new Map<string, HeroGraphNode>();
  for (const n of HERO_NODES) byId.set(n.id, n);

  const edgeSvg = HERO_EDGES.map((edge) => {
    const a = byId.get(edge.from);
    const b = byId.get(edge.to);
    if (!a || !b) return "";
    const mx = (a.x + b.x) / 2;
    const my = (a.y + b.y) / 2 + (edge.curve ?? 0);
    const isSteep = Math.abs(b.x - a.x) < 120;
    const lx = Math.round(0.25 * a.x + 0.5 * mx + 0.25 * b.x) + (isSteep ? 34 : 0);
    const ly = Math.round(0.25 * a.y + 0.5 * my + 0.25 * b.y) - (isSteep ? 0 : 8);
    return `      <g class="g-edge" data-from="${esc(edge.from)}" data-to="${esc(edge.to)}">
        <path d="M ${a.x} ${a.y} Q ${mx} ${my} ${b.x} ${b.y}" />
        <text x="${lx}" y="${ly}" text-anchor="middle">${esc(edge.label)}</text>
      </g>`;
  }).join("\n");

  const nodeSvg = HERO_NODES.map((node) => {
    const w = Math.max(134, node.label.length * 8.6 + 34);
    const x = Math.round(node.x - w / 2);
    const y = Math.round(node.y - 24);
    const active = node.accent === true;
    return `      <g class="g-node${active ? " is-active" : ""}" data-node="${esc(node.id)}" tabindex="0" role="button" aria-pressed="${String(active)}" aria-label="Inspect facts for ${esc(node.label)}">
        <rect x="${x}" y="${y}" width="${w}" height="48" rx="12" />
        <text class="g-kind" x="${node.x}" y="${y + 18}" text-anchor="middle">${esc(node.kind)}</text>
        <text class="g-label" x="${node.x}" y="${y + 36}" text-anchor="middle">${esc(node.label)}</text>
      </g>`;
  }).join("\n");

  const factPanels = HERO_NODES.map((node) => {
    const active = node.accent === true;
    const lines = node.facts.map((f) => `<code>${esc(f)}</code>`).join("");
    return `      <div class="g-inspector-body" data-facts="${esc(node.id)}"${active ? "" : " hidden"}>
        <span class="g-inspector-tag">${esc(node.label)}</span>
        <div class="g-inspector-facts">${lines}</div>
      </div>`;
  }).join("\n");

  return `<figure class="hero-stage" aria-label="Interactive FateDB knowledge graph preview">
      <div class="graph-canvas">
        <div class="graph-bar" aria-hidden="true">
          <span class="graph-bar-left"><i class="diagram-dot"></i><span>knowledge graph · click any entity to inspect its immutable facts</span></span>
          <span class="graph-bar-right">DO + R2 · Datalog · Projections</span>
        </div>
        <svg class="graph-svg" viewBox="0 0 1000 370" role="img" aria-label="Connected entities across agents, repositories, memory, modules, and projections">
          <defs>
            <pattern id="g-grid" width="32" height="32" patternUnits="userSpaceOnUse">
              <circle cx="1" cy="1" r="1" fill="#2a2840" />
            </pattern>
            <radialGradient id="g-glow" cx="50%" cy="46%" r="52%">
              <stop offset="0%" stop-color="#9d7bff" stop-opacity="0.18" />
              <stop offset="100%" stop-color="#9d7bff" stop-opacity="0" />
            </radialGradient>
          </defs>
          <rect width="1000" height="370" fill="url(#g-grid)" />
          <rect width="1000" height="370" fill="url(#g-glow)" />
${edgeSvg}
${nodeSvg}
        </svg>
        <div class="g-inspector" aria-live="polite">
${factPanels}
        </div>
      </div>
    </figure>`;
}

function renderProjectionDiagram(): string {
  return `<div class="diagram" aria-label="Projection pipeline: Graph watermark to ProjectionDO selector to Worker RPC Queues or R2 JSON datasets">
      <div class="diagram-head">
        <span class="diagram-dot"></span>
        <span>Real-time watermark pipeline</span>
      </div>
      <div class="flow">
        <div class="flow-node">
          <span class="flow-tag">Source</span>
          <strong>Graph Watermark</strong>
          <small>Sealed R2 segments · immutable fact log</small>
        </div>
        <div class="flow-arrow" aria-hidden="true">↓</div>
        <div class="flow-node flow-node-accent">
          <span class="flow-tag">ProjectionDO</span>
          <strong>Select &amp; Batch Changed Entities</strong>
          <small>entityKind · fields · Datalog where · backfill · retries · DLQ</small>
        </div>
        <div class="flow-arrow" aria-hidden="true">↓</div>
        <div class="flow-split">
          <div class="flow-node">
            <span class="flow-tag">Worker RPC Sink</span>
            <strong>Queues &amp; Workers</strong>
            <small>Fan out to Cloudflare Queues, search, webhooks</small>
          </div>
          <div class="flow-node">
            <span class="flow-tag">R2 Sink</span>
            <strong>Datasets in R2</strong>
            <small>entities/{ns}/{kind}/{id}.json materialized</small>
          </div>
        </div>
      </div>
    </div>`;
}

export function renderBody(): string {
  const agentMarks = AGENTS.map(
    (agent) => `<img src="/logos/${agent}.svg" width="20" height="20" alt="" />`,
  ).join("");

  const screenTabs = SCREENS.map(
    (screen, i) =>
      `<button type="button" role="tab" class="uc-tab" id="cp-tab-${screen.id}" aria-controls="cp-panel-${screen.id}" aria-selected="${String(i === 0)}" tabindex="${i === 0 ? "0" : "-1"}">${esc(screen.label)}</button>`,
  ).join("\n          ");

  const screenPanels = SCREENS.map(
    (screen, i) => `        <figure class="cp-panel" role="tabpanel" id="cp-panel-${screen.id}" aria-labelledby="cp-tab-${screen.id}"${i === 0 ? "" : " hidden"}>
          <div class="cp-frame">
            <img src="${esc(screen.src)}" width="1280" height="800" alt="${esc(screen.alt)}" loading="${i === 0 ? "eager" : "lazy"}" />
          </div>
          <figcaption>${esc(screen.caption)}</figcaption>
        </figure>`,
  ).join("\n");

  const useCaseTabs = USE_CASES.map(
    (uc, i) =>
      `<button type="button" role="tab" class="uc-tab" id="uc-tab-${uc.id}" aria-controls="uc-panel-${uc.id}" aria-selected="${String(i === 0)}" tabindex="${i === 0 ? "0" : "-1"}">${esc(uc.label)}</button>`,
  ).join("\n          ");

  const useCasePanels = USE_CASES.map(
    (uc, i) => `        <article class="uc-panel" role="tabpanel" id="uc-panel-${uc.id}" aria-labelledby="uc-tab-${uc.id}"${i === 0 ? "" : " hidden"}>
          <div class="uc-copy">
            <h3>${esc(uc.title)}</h3>
            <p>${esc(uc.summary)}</p>
            <p class="uc-why">${esc(uc.why)}</p>
          </div>
          ${renderCodeWindow(uc.titleBar, uc.code)}
        </article>`,
  ).join("\n");

  return `<nav class="topbar" aria-label="Site links">
  <a class="top-link" href="/llms.txt">llms.txt</a>
  <a class="top-link top-github" href="${esc(LINKS.github)}" aria-label="FateDB on GitHub">
    <img src="/github.svg" width="16" height="16" alt="" />
    <span>GitHub</span>
  </a>
</nav>
<div class="page">
  <header class="hero">
    <img class="mark" src="/fatedb.svg" width="80" height="80" alt="" />
    <h1 id="title">fatedb</h1>
    <p class="tagline">a cloudflare-native graph database for agentic scale</p>
    <p class="description">
      Power your next agent memory system, media catalog, or code analysis tool.
      A private graph of immutable facts in your own Cloudflare account — scaling
      from zero to billions of facts on Durable Objects and R2.
    </p>
    <div class="actions">
      <div class="onboard-action">
        <button
          class="onboard"
          type="button"
          data-copy="${esc(ONBOARD_PROMPT)}"
          data-toast="Prompt copied: paste it into your agent"
        >
          <span>Onboard your agent to fatedb</span>
          <span class="marks">${agentMarks}</span>
        </button>
        <p class="copy-toast" role="status" hidden></p>
      </div>
      <p class="actions-or" aria-hidden="true">or</p>
      <div class="install" aria-label="Create a FateDB instance">
        <div class="install-cmd-wrap">
          <code class="install-cmd">${esc(CREATE_CMD)}</code>
          <button type="button" class="install-copy" data-copy="${esc(CREATE_CMD)}" data-toast="Command copied">Copy</button>
          <p class="copy-toast" role="status" hidden></p>
        </div>
      </div>
    </div>
    ${renderHeroGraph()}
  </header>

  <main>
    <section class="chapter" aria-labelledby="ch-infra">
      <div class="chapter-head">
        <p class="eyebrow"><span class="eyebrow-num">01</span> Cloudflare-native &amp; agent-scale</p>
        <h2 id="ch-infra">Runs on Cloudflare. Scales to billions of facts. Ships with MCP &amp; a control plane.</h2>
        <p class="chapter-lead">
          One command deploys storage, private Worker-to-Worker RPC, a web control plane, and an /mcp server
          straight into your own Cloudflare account — with zero idle bill.
        </p>
      </div>
      <div class="chapter-split">
        ${renderCodeWindow(INFRA_CODE.title, INFRA_CODE.code)}
        ${renderCodeWindow(INFRA_GRANTS_CODE.title, INFRA_GRANTS_CODE.code)}
      </div>
${renderSubGrid(INFRA_SUBS)}
    </section>

    <section class="chapter" aria-labelledby="ch-graph">
      <div class="chapter-head">
        <p class="eyebrow"><span class="eyebrow-num">02</span> Immutable facts &amp; Datalog</p>
        <h2 id="ch-graph">Start with facts, not migrations. Query across hops in Datalog.</h2>
        <p class="chapter-lead">
          Once FateDB is running, you never flatten your domain into rigid tables again.
          Assert typed facts with provenance, let schemas emerge automatically, and join relationships in Datalog.
        </p>
      </div>
      <div class="chapter-split">
        ${renderCodeWindow(GRAPH_CODE.title, GRAPH_CODE.code)}
        <figure class="cp-panel cp-inline">
          <div class="cp-frame">
            <img src="/screens/schema.png" width="1280" height="800" alt="FateDB observed schema browser inferring classes, fields, and value types automatically from facts" loading="lazy" />
          </div>
          <figcaption>Observed schema inferred live from facts — zero upfront DDL.</figcaption>
        </figure>
      </div>
${renderSubGrid(GRAPH_SUBS)}
    </section>

    <section class="chapter" aria-labelledby="ch-projections">
      <div class="chapter-head">
        <p class="eyebrow"><span class="eyebrow-num">03</span> Projections</p>
        <h2 id="ch-projections">React to every graph change. Build real-time data systems.</h2>
        <p class="chapter-lead">
          Your graph isn't a dead end. Projections watch sealed watermarks and stream changed entities
          into Cloudflare Workers, Queues, or clean R2 datasets automatically.
        </p>
      </div>
      <div class="chapter-split">
        ${renderCodeWindow(PROJECTION_CODE.title, PROJECTION_CODE.code)}
        ${renderProjectionDiagram()}
      </div>
${renderSubGrid(PROJECTION_SUBS)}
    </section>

    <section class="chapter" aria-labelledby="ch-control">
      <div class="chapter-head">
        <p class="eyebrow"><span class="eyebrow-num">04</span> Control plane &amp; MCP</p>
        <h2 id="ch-control">Built for both your team and your agents.</h2>
        <p class="chapter-lead">
          Explore graphs visually in the built-in Datalog playground, or hand your coding and AI agents
          direct access over /mcp behind Cloudflare Access.
        </p>
      </div>
      <div class="cp-wrap" data-tablist>
        <div class="uc-tabs" role="tablist" aria-label="Control plane views">
          ${screenTabs}
        </div>
${screenPanels}
      </div>
${renderSubGrid(CONTROL_SUBS)}
    </section>

    <section class="chapter" aria-labelledby="ch-use-cases">
      <div class="chapter-head">
        <p class="eyebrow"><span class="eyebrow-num">05</span> Use cases</p>
        <h2 id="ch-use-cases">What you can build with it.</h2>
        <p class="chapter-lead">
          Anywhere relationships evolve faster than rigid tables — and downstream systems need to react as facts arrive.
        </p>
      </div>
      <div class="uc-wrap" data-tablist>
        <div class="uc-tabs" role="tablist" aria-label="Use cases">
          ${useCaseTabs}
        </div>
${useCasePanels}
      </div>
    </section>
  </main>

  <footer class="footer">
    <p>built with &lt;3 by @leostera at @cloudflare</p>
  </footer>
</div>`;
}
