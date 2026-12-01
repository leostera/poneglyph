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

/** How long ago `at` (ms since the epoch) was. */
export const since = (at: number): string => ago(Math.max(0, Date.now() - at));

/** A rate: 0.32, 4.5, 9, 231, 12.4k. */
export const perSecond = (n: number): string => (n < 10 ? String(Number(n.toFixed(n < 1 ? 2 : 1))) : compact(Math.round(n)));

/** A latency, finer than `duration` below 10 ms: 4.2 ms, 42 ms, 1.3 s. Null is no calls. */
export const latency = (ms: number | null): string => (ms === null ? "—" : ms < 10 ? `${Number(ms.toFixed(1))} ms` : duration(ms));

/** A share: 0.12%, <0.01%, 0%. */
export function percent(part: number, of: number): string {
  if (of === 0 || part === 0) return "0%";
  const p = (100 * part) / of;
  return p < 0.01 ? "<0.01%" : p < 1 ? `${p.toFixed(2)}%` : `${p.toFixed(1)}%`;
}

/** Bytes in powers of 1,000, as the dashboard shows storage: 812 B, 42.3 kB, 1.25 MB. */
export function bytes(n: number): string {
  const units = ["B", "kB", "MB", "GB", "TB"];
  let value = n, unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit++;
  }
  return unit === 0 ? `${value} B` : `${value.toFixed(value < 10 ? 2 : 1)} ${units[unit]}`;
}
