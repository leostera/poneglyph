import {
  AGENTS,
  CREATE_CMD,
  DEPLOY_RECORDING,
  GRAPH_CODE,
  GRAPH_SUBS,
  HERO_EDGES,
  HERO_NODES,
  INFERRED_SCHEMA,
  INFRA_GRANTS_CODE,
  INFRA_SUBS,
  LINKS,
  ONBOARD_PROMPT,
  PERF_SHAPES,
  PERF_STATS,
  PERF_THROUGHPUT,
  PROJECTION_CODE,
  PROJECTION_SUBS,
  SCREENS,
  UPFRONT_SCHEMA_CODE,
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

function renderThroughputChart(): string {
  const width = 520;
  const height = 264;
  const padL = 44;
  const padR = 20;
  const padT = 22;
  const padB = 38;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;
  const maxY = 200;

  const xAt = (i: number): number =>
    padL + (PERF_THROUGHPUT.length > 1 ? (i / (PERF_THROUGHPUT.length - 1)) * plotW : 0);
  const yAt = (ms: number): number => padT + plotH - (Math.min(ms, maxY) / maxY) * plotH;

  const yTicks = [0, 50, 100, 150, 200];
  const gridLines = yTicks
    .map((tick) => {
      const y = yAt(tick).toFixed(1);
      return `          <line class="ch-grid" x1="${padL}" y1="${y}" x2="${width - padR}" y2="${y}" />
          <text class="ch-axis" x="${padL - 8}" y="${(yAt(tick) + 3.5).toFixed(1)}" text-anchor="end">${tick}ms</text>`;
    })
    .join("\n");

  const xLabels = PERF_THROUGHPUT.map((pt, i) => {
    const x = xAt(i).toFixed(1);
    return `          <text class="ch-axis" x="${x}" y="${height - 14}" text-anchor="middle">${esc(pt.label)}</text>`;
  }).join("\n");

  const linePath = (pick: (p: (typeof PERF_THROUGHPUT)[number]) => number): string =>
    PERF_THROUGHPUT.map((pt, i) => `${i === 0 ? "M" : "L"} ${xAt(i).toFixed(1)} ${yAt(pick(pt)).toFixed(1)}`).join(" ");

  const areaPath = `${linePath((p) => p.p50)} L ${xAt(PERF_THROUGHPUT.length - 1).toFixed(1)} ${yAt(0).toFixed(1)} L ${xAt(0).toFixed(1)} ${yAt(0).toFixed(1)} Z`;

  const dots = (
    pick: (p: (typeof PERF_THROUGHPUT)[number]) => number,
    cls: string,
    showVal: boolean,
  ): string =>
    PERF_THROUGHPUT.map((pt, i) => {
      const x = xAt(i).toFixed(1);
      const y = yAt(pick(pt));
      const valLabel = showVal
        ? `<text class="ch-val ${cls}-txt" x="${x}" y="${(y - 9).toFixed(1)}" text-anchor="middle">${pick(pt)}ms</text>`
        : "";
      return `          <circle class="ch-dot ${cls}" cx="${x}" cy="${y.toFixed(1)}" r="4" />${valLabel}`;
    }).join("\n");

  return `<figure class="panel chart-panel">
      <div class="chrome chart-chrome">
        <div class="chrome-dots" aria-hidden="true"><i></i><i></i><i></i><span>query latency vs throughput (1.56M facts)</span></div>
        <div class="ch-legend" aria-hidden="true">
          <span class="leg-p50">p50</span>
          <span class="leg-p95">p95</span>
          <span class="leg-p99">p99</span>
        </div>
      </div>
      <div class="chart-body">
        <svg class="chart-svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="Query latency stays at 6 to 7 milliseconds median from 250 to 8,000 queries per second on a 1.56 million fact graph">
          <defs>
            <linearGradient id="p50-fill" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stop-color="#c4b0ff" stop-opacity="0.22" />
              <stop offset="100%" stop-color="#c4b0ff" stop-opacity="0" />
            </linearGradient>
          </defs>
${gridLines}
${xLabels}
          <text class="ch-axis-title" x="${padL + plotW / 2}" y="${height - 1}" text-anchor="middle">queries / second</text>
          <path d="${areaPath}" fill="url(#p50-fill)" />
          <path class="ch-line ch-p99" d="${linePath((p) => p.p99)}" />
          <path class="ch-line ch-p95" d="${linePath((p) => p.p95)}" />
          <path class="ch-line ch-p50" d="${linePath((p) => p.p50)}" />
${dots((p) => p.p99, "ch-p99", true)}
${dots((p) => p.p95, "ch-p95", false)}
${dots((p) => p.p50, "ch-p50", true)}
        </svg>
        <p class="chart-note">Mixed 2k q/s + 2k writes/s: read p50 <strong>8 ms</strong> · write p99 <strong>97 ms</strong> · 0 errors.</p>
      </div>
    </figure>`;
}

function renderQueryShapesChart(): string {
  const width = 520;
  const rowH = 34;
  const padT = 18;
  const padB = 34;
  const padL = 136;
  const padR = 72;
  const height = padT + PERF_SHAPES.length * rowH + padB;
  const plotW = width - padL - padR;
  const maxX = 200;

  const xAt = (ms: number): number => padL + (Math.min(ms, maxX) / maxX) * plotW;

  const ticks = [0, 50, 100, 150, 200];
  const grid = ticks
    .map((t) => {
      const x = xAt(t).toFixed(1);
      return `          <line class="ch-grid" x1="${x}" y1="${padT}" x2="${x}" y2="${height - padB}" />
          <text class="ch-axis" x="${x}" y="${height - 14}" text-anchor="middle">${t}ms</text>`;
    })
    .join("\n");

  const rows = PERF_SHAPES.map((s, i) => {
    const cy = padT + i * rowH + rowH / 2;
    const x0 = xAt(0).toFixed(1);
    const x50 = xAt(s.p50).toFixed(1);
    const x95 = xAt(s.p95).toFixed(1);
    const x99 = xAt(s.p99).toFixed(1);
    return `          <g class="sh-row">
            <text class="sh-label" x="${padL - 10}" y="${(cy + 3.5).toFixed(1)}" text-anchor="end">${esc(s.label)}</text>
            <line class="sh-whisker" x1="${x0}" y1="${cy.toFixed(1)}" x2="${x99}" y2="${cy.toFixed(1)}" />
            <line class="sh-p95-bar" x1="${x0}" y1="${cy.toFixed(1)}" x2="${x95}" y2="${cy.toFixed(1)}" />
            <circle class="ch-dot ch-p99" cx="${x99}" cy="${cy.toFixed(1)}" r="3" />
            <circle class="ch-dot ch-p50" cx="${x50}" cy="${cy.toFixed(1)}" r="4.5" />
            <text class="sh-num" x="${width - 10}" y="${(cy + 3.5).toFixed(1)}" text-anchor="end">${s.p50} / ${s.p99}ms</text>
          </g>`;
  }).join("\n");

  return `<figure class="panel chart-panel">
      <div class="chrome chart-chrome">
        <div class="chrome-dots" aria-hidden="true"><i></i><i></i><i></i><span>latency by Datalog query shape @ 8,000 q/s</span></div>
        <span class="sh-colhead" aria-hidden="true">p50 / p99</span>
      </div>
      <div class="chart-body">
        <svg class="chart-svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="Datalog query latency by shape at 8,000 queries per second ranging from 4 milliseconds median for joins and prefix search to 23 milliseconds for two-hop traversals">
${grid}
${rows}
        </svg>
        <p class="chart-note">Measured on Cloudflare (1.56M facts, 1,612 verified queries, 0 wrong answers).</p>
      </div>
    </figure>`;
}

function renderPerfStats(): string {
  const items = PERF_STATS.map(
    (s) => `        <div class="perf-stat">
          <div class="perf-val">${esc(s.value)}</div>
          <div class="perf-label">${esc(s.label)}</div>
          <p class="perf-detail">${esc(s.detail)}</p>
        </div>`,
  ).join("\n");
  return `      <div class="perf-stats">
${items}
      </div>`;
}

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

function renderTerminalRecording(): string {
  const lines = DEPLOY_RECORDING.map((frame, i) => {
    if (frame.kind === "blank") {
      return `<span class="rec-line rec-blank" data-delay="${frame.delayMs}" data-idx="${i}">\n</span>`;
    }
    const content =
      frame.kind === "cmd"
        ? `<span class="tok-prompt">$</span> <span class="tok-cmd">${esc(frame.text.slice(2))}</span>`
        : esc(frame.text);
    return `<span class="rec-line rec-${frame.kind}" data-delay="${frame.delayMs}" data-idx="${i}">${content}\n</span>`;
  }).join("");

  return `<figure class="panel rec-panel" data-recording>
      <div class="chrome rec-chrome">
        <div class="chrome-dots" aria-hidden="true"><i></i><i></i><i></i><span>onepiece-db — deploy</span></div>
        <button type="button" class="rec-replay" data-replay aria-label="Replay terminal recording">Replay</button>
      </div>
      <pre class="rec-pre"><code>${lines}<span class="rec-cursor" aria-hidden="true"></span></code></pre>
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
    const lx = Math.round(0.25 * a.x + 0.5 * mx + 0.25 * b.x) + (isSteep ? 36 : 0);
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

  return `<figure class="hero-stage" aria-label="Interactive FateDB knowledge graph">
      <div class="graph-canvas">
        <svg class="graph-svg" viewBox="0 0 1000 352" role="img" aria-label="Connected entities across agents, repositories, memory, modules, and projections">
          <defs>
            <pattern id="g-grid" width="32" height="32" patternUnits="userSpaceOnUse">
              <circle cx="1" cy="1" r="1" fill="#2a2840" />
            </pattern>
            <radialGradient id="g-glow" cx="50%" cy="46%" r="52%">
              <stop offset="0%" stop-color="#9d7bff" stop-opacity="0.18" />
              <stop offset="100%" stop-color="#9d7bff" stop-opacity="0" />
            </radialGradient>
          </defs>
          <rect width="1000" height="352" fill="url(#g-grid)" />
          <rect width="1000" height="352" fill="url(#g-glow)" />
${edgeSvg}
${nodeSvg}
        </svg>
        <div class="g-inspector" aria-live="polite">
${factPanels}
        </div>
      </div>
    </figure>`;
}

function renderSchemaPanel(): string {
  const rows = INFERRED_SCHEMA.map(
    (item) => `        <tr>
          <td><code class="tok-pred">${esc(item.field)}</code></td>
          <td><span class="type-pill">${esc(item.valueType)}</span></td>
          <td><code class="schema-ex">${esc(item.example)}</code></td>
        </tr>`,
  ).join("\n");

  return `<div class="schema-card" data-tablist>
      <div class="schema-bar">
        <div class="schema-tabs" role="tablist" aria-label="Schema modes">
          <button type="button" role="tab" class="schema-tab" id="sc-tab-inferred" aria-controls="sc-panel-inferred" aria-selected="true" tabindex="0">Inferred live</button>
          <button type="button" role="tab" class="schema-tab" id="sc-tab-upfront" aria-controls="sc-panel-upfront" aria-selected="false" tabindex="-1">Defined upfront</button>
        </div>
      </div>
      <div class="schema-pane" role="tabpanel" id="sc-panel-inferred" aria-labelledby="sc-tab-inferred">
        <p class="schema-note">Observed automatically from the facts you write — zero upfront DDL.</p>
        <table class="schema-table">
          <thead>
            <tr><th>Field</th><th>Type</th><th>Seen value</th></tr>
          </thead>
          <tbody>
${rows}
          </tbody>
        </table>
        <div class="schema-result">
          <span class="schema-result-label">Datalog result</span>
          <pre><code>[{
  Film:   "film:spirited-away",
  Person: "person:miyazaki",
  Title:  "Spirited Away"
}]</code></pre>
        </div>
      </div>
      <div class="schema-pane" role="tabpanel" id="sc-panel-upfront" aria-labelledby="sc-tab-upfront" hidden>
        <p class="schema-note">Want explicit structure? Schemas are just facts too — declare classes, domains, and ranges upfront.</p>
        <pre class="schema-code"><code>${paintCode(UPFRONT_SCHEMA_CODE)}</code></pre>
      </div>
    </div>`;
}

function renderAnimatedProjectionGraph(): string {
  return `<div class="proj-canvas" aria-label="Animated projection flow: new facts stream through projections to Cloudflare Workers, Queues, R2 datasets, and downstream apps">
      <svg class="proj-svg" viewBox="0 0 540 420" role="img" aria-label="New facts flow from the graph through projections to Workers, Queues, R2 datasets, and custom systems">
        <defs>
          <pattern id="p-grid" width="28" height="28" patternUnits="userSpaceOnUse">
            <circle cx="1" cy="1" r="1" fill="#28263d" />
          </pattern>
          <radialGradient id="p-glow" cx="50%" cy="46%" r="54%">
            <stop offset="0%" stop-color="#9d7bff" stop-opacity="0.2" />
            <stop offset="100%" stop-color="#9d7bff" stop-opacity="0" />
          </radialGradient>
        </defs>
        <rect width="540" height="420" fill="url(#p-grid)" />
        <rect width="540" height="420" fill="url(#p-glow)" />

        <!-- Base static tracks -->
        <path class="p-track" d="M 154 84 C 188 84, 192 178, 212 194" />
        <path class="p-track" d="M 154 202 C 182 202, 190 202, 212 202" />
        <path class="p-track" d="M 154 320 C 188 320, 192 226, 212 210" />

        <path class="p-track" d="M 358 188 C 384 166, 384 68, 408 68" />
        <path class="p-track" d="M 358 198 C 384 192, 386 158, 408 158" />
        <path class="p-track" d="M 358 208 C 384 214, 386 248, 408 248" />
        <path class="p-track" d="M 358 218 C 384 240, 384 338, 408 338" />

        <!-- Animated traveling fact pulses -->
        <path class="p-pulse p-d1" d="M 154 84 C 188 84, 192 178, 212 194" />
        <path class="p-pulse p-d2" d="M 154 202 C 182 202, 190 202, 212 202" />
        <path class="p-pulse p-d3" d="M 154 320 C 188 320, 192 226, 212 210" />

        <path class="p-pulse p-out p-d1" d="M 358 188 C 384 166, 384 68, 408 68" />
        <path class="p-pulse p-out p-d2" d="M 358 198 C 384 192, 386 158, 408 158" />
        <path class="p-pulse p-out p-d3" d="M 358 208 C 384 214, 386 248, 408 248" />
        <path class="p-pulse p-out p-d4" d="M 358 218 C 384 240, 384 338, 408 338" />

        <!-- Incoming facts -->
        <g class="p-node">
          <rect x="18" y="58" width="136" height="52" rx="11" />
          <text class="p-kind" x="32" y="77">NEW FACT</text>
          <text class="p-label" x="32" y="96">media:title</text>
        </g>
        <g class="p-node">
          <rect x="18" y="176" width="136" height="52" rx="11" />
          <text class="p-kind" x="32" y="195">NEW FACT</text>
          <text class="p-label" x="32" y="214">media:rights</text>
        </g>
        <g class="p-node">
          <rect x="18" y="294" width="136" height="52" rx="11" />
          <text class="p-kind" x="32" y="313">RETRACTION</text>
          <text class="p-label" x="32" y="332">media:draft</text>
        </g>

        <!-- Center projection hub -->
        <g class="p-hub">
          <rect x="210" y="156" width="150" height="92" rx="16" />
          <text class="p-kind" x="285" y="182" text-anchor="middle">PROJECTIONS</text>
          <text class="p-hub-title" x="285" y="205" text-anchor="middle">Filter &amp; Fan Out</text>
          <text class="p-sub" x="285" y="226" text-anchor="middle">backfill · retries · DLQ</text>
        </g>

        <!-- Downstream targets (evenly spaced) -->
        <g class="p-dest">
          <rect x="408" y="40" width="116" height="56" rx="11" />
          <text class="p-label" x="466" y="65" text-anchor="middle">Workers</text>
          <text class="p-sub" x="466" y="83" text-anchor="middle">Search &amp; hooks</text>
        </g>
        <g class="p-dest">
          <rect x="408" y="130" width="116" height="56" rx="11" />
          <text class="p-label" x="466" y="155" text-anchor="middle">Queues</text>
          <text class="p-sub" x="466" y="173" text-anchor="middle">Async jobs</text>
        </g>
        <g class="p-dest">
          <rect x="408" y="220" width="116" height="56" rx="11" />
          <text class="p-label" x="466" y="245" text-anchor="middle">R2 Datasets</text>
          <text class="p-sub" x="466" y="263" text-anchor="middle">JSON exports</text>
        </g>
        <g class="p-dest">
          <rect x="408" y="310" width="116" height="56" rx="11" />
          <text class="p-label" x="466" y="335" text-anchor="middle">Your Apps</text>
          <text class="p-sub" x="466" y="353" text-anchor="middle">Live views</text>
        </g>
      </svg>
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
      from zero to billions of facts.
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
        <h2 id="ch-infra">Built for Agentic Scale on Cloudflare</h2>
        <p class="chapter-lead">
          One command deploys your private graph database, web control plane, and /mcp server
          straight into your own Cloudflare account — up and ready to build with in seconds, with zero idle bill.
        </p>
      </div>
      <div class="chapter-split">
        ${renderTerminalRecording()}
        ${renderCodeWindow(INFRA_GRANTS_CODE.title, INFRA_GRANTS_CODE.code)}
      </div>
      <div class="cp-wrap cp-after-deploy" data-tablist>
        <div class="cp-intro">
          <span class="cp-step">Ready right after deploy</span>
          <div class="uc-tabs cp-inline-tabs" role="tablist" aria-label="Control plane views">
            ${screenTabs}
          </div>
        </div>
${screenPanels}
      </div>
${renderSubGrid(INFRA_SUBS)}
    </section>

    <section class="chapter" aria-labelledby="ch-graph">
      <div class="chapter-head">
        <p class="eyebrow"><span class="eyebrow-num">02</span> Immutable facts, schemas &amp; Datalog</p>
        <h2 id="ch-graph">Start with facts, or define a schema upfront. Query in Datalog.</h2>
        <p class="chapter-lead">
          Write immutable, typed facts and watch FateDB infer your schema live — or declare classes,
          fields, and value types upfront whenever you want explicit contracts. Join across hops in Datalog.
        </p>
      </div>
      <div class="chapter-split">
        ${renderCodeWindow(GRAPH_CODE.title, GRAPH_CODE.code)}
        ${renderSchemaPanel()}
      </div>
${renderSubGrid(GRAPH_SUBS)}
    </section>

    <section class="chapter" aria-labelledby="ch-projections">
      <div class="chapter-head">
        <p class="eyebrow"><span class="eyebrow-num">03</span> Projections</p>
        <h2 id="ch-projections">React to every graph change. Build real-time data systems.</h2>
        <p class="chapter-lead">
          Your graph isn't a dead end. As new facts land, projections stream changed entities into
          Cloudflare Workers, Queues, R2 datasets, or any downstream system you build.
        </p>
      </div>
      <div class="chapter-split">
        ${renderCodeWindow(PROJECTION_CODE.title, PROJECTION_CODE.code)}
        ${renderAnimatedProjectionGraph()}
      </div>
${renderSubGrid(PROJECTION_SUBS)}
    </section>

    <section class="chapter" aria-labelledby="ch-perf">
      <div class="chapter-head">
        <p class="eyebrow"><span class="eyebrow-num">04</span> Performance</p>
        <h2 id="ch-perf">Single-digit ms queries at 8,000 q/s. Nearly 100k writes/s.</h2>
        <p class="chapter-lead">
          Measured live on Cloudflare over a 1.56-million-fact knowledge graph with 1,612 verified Datalog queries
          (0 errors, 0 wrong answers). Median latency stays flat at 6–7 ms as load climbs 32×.
        </p>
      </div>
${renderPerfStats()}
      <div class="chapter-split perf-split">
        ${renderThroughputChart()}
        ${renderQueryShapesChart()}
      </div>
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
    <p>built with &lt;3 by <a href="https://x.com/leostera" target="_blank" rel="noopener noreferrer">@leostera</a> at <a href="https://x.com/cloudflare" target="_blank" rel="noopener noreferrer">@cloudflare</a></p>
  </footer>
</div>`;
}
