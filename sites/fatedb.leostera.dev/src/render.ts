import { AGENTS, INSTALLS, LINKS, ONBOARD_PROMPT, PILLARS, SCREENS, USE_CASES, WALKTHROUGH } from "./content.ts";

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

export function renderBody(): string {
  const firstInstall = INSTALLS[0] ?? { id: "npx", label: "npx", cmd: "npx fatedb create my-db" };

  const agentMarks = AGENTS.map(
    (agent) => `<img src="/logos/${agent}.svg" width="20" height="20" alt="" />`,
  ).join("");

  const installTabs = INSTALLS.map(
    (item, i) =>
      `<button type="button" class="install-tab" data-install-cmd="${esc(item.cmd)}" aria-pressed="${String(i === 0)}">${esc(item.label)}</button>`,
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

  const walkTabs = WALKTHROUGH.map(
    (step, i) =>
      `<button type="button" role="tab" id="walk-tab-${step.id}" aria-controls="walk-panel-${step.id}" aria-selected="${String(i === 0)}" tabindex="${i === 0 ? "0" : "-1"}"><span class="n">${i + 1}</span><span><b>${esc(step.name)}</b><small>${esc(step.caption)}</small></span></button>`,
  ).join("\n          ");

  const walkPanels = WALKTHROUGH.map(
    (step, i) =>
      `<figure class="panel" role="tabpanel" id="walk-panel-${step.id}" aria-labelledby="walk-tab-${step.id}"${i === 0 ? "" : " hidden"}>
            <div class="chrome" aria-hidden="true"><i></i><i></i><i></i><span>${esc(step.title)}</span></div>
            <pre><code>${paintCode(step.code)}</code></pre>
          </figure>`,
  ).join("\n          ");

  const pillarsHtml = PILLARS.map(
    (p) => `        <li class="pillar">
          <span class="pillar-num" aria-hidden="true">${esc(p.num)}</span>
          <div class="pillar-body">
            <h3>${esc(p.title)}</h3>
            <p class="pillar-lead">${esc(p.lead)}</p>
            <p>${esc(p.detail)}</p>
          </div>
        </li>`,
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
          <figure class="panel">
            <div class="chrome" aria-hidden="true"><i></i><i></i><i></i><span>${esc(uc.titleBar)}</span></div>
            <pre><code>${paintCode(uc.code)}</code></pre>
          </figure>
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
    <img class="mark" src="/fatedb.svg" width="84" height="84" alt="" />
    <h1 id="title">fatedb</h1>
    <p class="tagline">a cloudflare-native graph database for agentic scale</p>
    <p class="description">
      Build knowledge graphs at Cloudflare scale with a real Datalog query language,
      replayable projections to Workers, Queues, and R2, full self-hosted privacy,
      and pay-as-you-go pricing.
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
      <div class="install" aria-label="Create a FateDB instance">
        <div class="install-tabs" role="group" aria-label="Package runner">${installTabs}</div>
        <div class="install-cmd-wrap">
          <code class="install-cmd">${esc(firstInstall.cmd)}</code>
          <button type="button" class="install-copy" data-copy="${esc(firstInstall.cmd)}" data-toast="Command copied">Copy</button>
          <p class="copy-toast" role="status" hidden></p>
        </div>
      </div>
    </div>
  </header>

  <main>
    <section class="section" aria-labelledby="walkthrough-heading">
      <h2 id="walkthrough-heading">A knowledge graph you own</h2>
      <p class="section-intro">
        Assert facts, traverse connections in Datalog, stream changes into Workers or R2 datasets,
        and deploy the entire stack into your own Cloudflare account.
      </p>
      <div class="turn" data-tablist>
        <div class="steps" role="tablist" aria-orientation="vertical" aria-label="Walkthrough steps">
          ${walkTabs}
        </div>
        <div class="screen">
          ${walkPanels}
        </div>
      </div>
    </section>

    <section class="section" aria-labelledby="console-heading">
      <h2 id="console-heading">Built-in control plane</h2>
      <p class="section-intro">
        Every instance ships with its own private web console behind Cloudflare Access — query graphs in Datalog,
        inspect observed schemas, wire up agents over MCP, and watch live latency and throughput.
      </p>
      <div class="cp-wrap" data-tablist>
        <div class="uc-tabs cp-tabs" role="tablist" aria-label="Control plane views">
          ${screenTabs}
        </div>
${screenPanels}
      </div>
    </section>

    <section class="section" aria-labelledby="why-heading">
      <h2 id="why-heading">Why FateDB</h2>
      <ol class="pillars">
${pillarsHtml}
      </ol>
    </section>

    <section class="section" aria-labelledby="use-cases-heading">
      <h2 id="use-cases-heading">What you can build with it</h2>
      <p class="section-intro">
        Anywhere relationships evolve faster than rigid tables — and downstream systems need to react as the graph changes.
      </p>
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
