import "./styles.css";

// Copy buttons with ephemeral toast feedback.
for (const button of document.querySelectorAll<HTMLButtonElement>("[data-copy]")) {
  const toast = button.parentElement?.querySelector<HTMLElement>(".copy-toast");
  let timer: ReturnType<typeof setTimeout> | undefined;
  button.addEventListener("click", async () => {
    const text = button.dataset["copy"] ?? "";
    let copied = false;
    try {
      await navigator.clipboard.writeText(text);
      copied = true;
    } catch {
      const field = document.createElement("textarea");
      field.value = text;
      field.style.position = "fixed";
      field.style.left = "-9999px";
      field.style.opacity = "0";
      document.body.append(field);
      field.select();
      copied = document.execCommand("copy");
      field.remove();
    }
    if (!toast) return;
    toast.textContent = copied ? (button.dataset["toast"] ?? "Copied") : "Couldn't copy. Please try again.";
    toast.hidden = false;
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => {
      toast.hidden = true;
    }, 2400);
  });
}

// Accessible tablists (control plane views and use cases) with arrow-key navigation.
for (const root of document.querySelectorAll<HTMLElement>("[data-tablist]")) {
  const tabs = [...root.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
  const activate = (tab: HTMLButtonElement) => {
    for (const t of tabs) {
      const active = t === tab;
      t.setAttribute("aria-selected", String(active));
      t.tabIndex = active ? 0 : -1;
      const panelId = t.getAttribute("aria-controls");
      if (panelId) {
        const panel = document.getElementById(panelId);
        if (panel) panel.hidden = !active;
      }
    }
  };
  for (const tab of tabs) {
    tab.addEventListener("click", () => activate(tab));
    tab.addEventListener("keydown", (event) => {
      const deltas: Record<string, number> = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 };
      const step = deltas[event.key];
      if (step === undefined) return;
      event.preventDefault();
      const next = tabs[(tabs.indexOf(tab) + step + tabs.length) % tabs.length];
      if (!next) return;
      activate(next);
      next.focus();
    });
  }
}

// Interactive Hero Knowledge Graph: click or focus any entity node to inspect its immutable facts.
const graphNodes = [...document.querySelectorAll<SVGGElement>(".g-node[data-node]")];
const graphEdges = [...document.querySelectorAll<SVGGElement>(".g-edge")];
const factBodies = [...document.querySelectorAll<HTMLElement>(".g-inspector-body[data-facts]")];

function selectGraphNode(id: string): void {
  for (const node of graphNodes) {
    const active = node.dataset["node"] === id;
    node.classList.toggle("is-active", active);
    node.setAttribute("aria-pressed", String(active));
  }
  for (const edge of graphEdges) {
    const linked = edge.dataset["from"] === id || edge.dataset["to"] === id;
    edge.classList.toggle("is-linked", linked);
  }
  for (const body of factBodies) {
    body.hidden = body.dataset["facts"] !== id;
  }
}

for (const node of graphNodes) {
  const id = node.dataset["node"];
  if (!id) continue;
  node.addEventListener("click", () => selectGraphNode(id));
  node.addEventListener("mouseenter", () => selectGraphNode(id));
  node.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      selectGraphNode(id);
    }
  });
}
selectGraphNode("repo");

// Real recorded deploy terminal playback (auto-plays on scroll, respects reduced motion).
const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
for (const panel of document.querySelectorAll<HTMLElement>("[data-recording]")) {
  const lines = [...panel.querySelectorAll<HTMLElement>(".rec-line")];
  const replayBtn = panel.querySelector<HTMLButtonElement>("[data-replay]");
  let timers: ReturnType<typeof setTimeout>[] = [];

  const stopTimers = () => {
    for (const t of timers) clearTimeout(t);
    timers = [];
  };

  const play = () => {
    stopTimers();
    if (reducedMotion) {
      for (const line of lines) line.classList.remove("is-hidden");
      return;
    }
    for (const line of lines) line.classList.add("is-hidden");
    let elapsed = 120;
    for (const line of lines) {
      const delay = Number(line.dataset["delay"] ?? "250");
      elapsed += delay;
      timers.push(
        setTimeout(() => {
          line.classList.remove("is-hidden");
        }, elapsed),
      );
    }
  };

  replayBtn?.addEventListener("click", play);

  if (!reducedMotion && "IntersectionObserver" in window) {
    let started = false;
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting && !started) {
            started = true;
            play();
            observer.disconnect();
          }
        }
      },
      { threshold: 0.35 },
    );
    observer.observe(panel);
  }
}
