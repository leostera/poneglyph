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

// Install runner switcher (npx / bunx / pnpm).
const installTabs = [...document.querySelectorAll<HTMLButtonElement>(".install-tab")];
const installCmd = document.querySelector<HTMLElement>(".install-cmd");
const installCopy = document.querySelector<HTMLButtonElement>(".install-copy");
for (const tab of installTabs) {
  tab.addEventListener("click", () => {
    for (const t of installTabs) t.setAttribute("aria-pressed", String(t === tab));
    const cmd = tab.dataset["installCmd"] ?? "";
    if (installCmd) installCmd.textContent = cmd;
    if (installCopy) installCopy.dataset["copy"] = cmd;
  });
}

// Accessible tablists (walkthrough steps and use cases) with arrow-key navigation.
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
