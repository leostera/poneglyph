import { useSyncExternalStore } from "react";

// Path-based routes on the History API: every view has a URL that reproduces it.
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  window.addEventListener("popstate", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("popstate", listener);
  };
}

/** Goes to `href` in place. `keepScroll` stays where the page is, for a change of what it shows, such as a filter. */
export function navigate(href: string, options: { replace?: boolean; keepScroll?: boolean } = {}): void {
  if (href === location.pathname + location.search) return;
  history[options.replace ? "replaceState" : "pushState"](null, "", href);
  for (const listener of listeners) listener();
  if (!options.keepScroll) document.querySelector("main")?.scrollTo({ top: 0 });
}

export function useLocation(): URL {
  const href = useSyncExternalStore(subscribe, () => location.pathname + location.search);
  return new URL(href, location.origin);
}

/** Same-origin links navigate in place; modified clicks and other origins keep the browser's behaviour. */
export function interceptLinks(): () => void {
  const onClick = (event: MouseEvent): void => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const anchor = event.target instanceof Element ? event.target.closest("a[href]") : null;
    if (!(anchor instanceof HTMLAnchorElement) || anchor.target || anchor.hasAttribute("download")) return;
    const url = new URL(anchor.href);
    if (url.origin !== location.origin) return;
    event.preventDefault();
    navigate(url.pathname + url.search);
  };
  document.addEventListener("click", onClick);
  return () => document.removeEventListener("click", onClick);
}

export const graphPath = (graph: string, ...rest: string[]): string =>
  ["/graphs", graph, ...rest].map((part, i) => (i === 0 ? part : encodeURIComponent(part))).join("/");
