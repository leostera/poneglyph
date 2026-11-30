// What the laptop-side scripts share: the Access service token, the targets, and results files.
import { execSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const API_ORIGIN = process.env.PONEGLYPH_API ?? "https://poneglyph.lostera.me.cloudflare.dev";
export const BENCH_ORIGIN = process.env.PONEGLYPH_BENCH ?? "https://poneglyph-bench.lostera.me.cloudflare.dev";
export const RESULTS_DIR = join(import.meta.dirname, "results");

/** The harness's Access service token, created for this experiment; never printed or saved in results. */
export function accessHeaders(): Record<string, string> {
  const path = join(homedir(), ".config/poneglyph-partitioned/gate-token.json");
  const token = JSON.parse(readFileSync(path, "utf8")) as { client_id: string; client_secret: string };
  return { "CF-Access-Client-Id": token.client_id, "CF-Access-Client-Secret": token.client_secret };
}

export function provenance() {
  const sha = execSync("git rev-parse HEAD", { encoding: "utf8" }).trim();
  const dirty = execSync("git status --porcelain", { encoding: "utf8" }).trim().length > 0;
  return { commit: sha, dirty, runner: { platform: process.platform, arch: process.arch, bun: process.versions.bun ?? null } };
}

export async function versions() {
  const response = await fetch(`${BENCH_ORIGIN}/version`, { headers: accessHeaders() });
  if (!response.ok) throw new Error(`bench /version: HTTP ${response.status}`);
  return response.json();
}

export const ENVIRONMENT = {
  account: "lostera-individual-account",
  locationHint: "weur",
  compatibilityDate: "2026-10-06",
  api: API_ORIGIN,
  bench: BENCH_ORIGIN,
};

/** Writes atomically, so an interrupted run never leaves half a file. */
export function save(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.tmp`, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(`${path}.tmp`, path);
}

export function stamp(): string {
  return new Date().toISOString().replaceAll(":", "").replace(/\.\d+Z$/, "Z");
}
