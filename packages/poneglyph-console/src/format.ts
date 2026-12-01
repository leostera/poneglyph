const compactFormat = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 2 });
const wholeFormat = new Intl.NumberFormat("en");

/** 693, 33.8k, 1.57M: the dashboard's counts. */
export const compact = (n: number): string => (n < 1000 ? String(n) : compactFormat.format(n).replace("K", "k"));
export const whole = (n: number): string => wholeFormat.format(n);

export function duration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  return `${Math.round(ms / 60_000)} min`;
}

export function ago(ms: number): string {
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))} s ago`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)} min ago`;
  if (ms < 86_400_000) return `${Math.round(ms / 3_600_000)} h ago`;
  return `${Math.round(ms / 86_400_000)} d ago`;
}

/** The part of a fact's source after its last colon-separated run of hashes: what tells two sources apart. */
export function shortSource(source: string): string {
  const parts = source.split(":").filter((p) => !/^[0-9a-f]{32,}$/.test(p));
  return parts.length > 3 ? parts.slice(-3).join(":") : parts.join(":");
}

export const decodeTitle = (entity: string): string => {
  try {
    return decodeURIComponent(entity.replace(/^wiki:onepiece:page:/, ""));
  } catch {
    return entity;
  }
};
