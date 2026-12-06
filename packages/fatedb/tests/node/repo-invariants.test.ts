// Executable repository invariants mechanized from prose rules:
//   - Single root `bun.lock` (no nested lockfiles anywhere).
//   - Workspace consumers depend on `fatedb` via `"workspace:*"`, never `file:` or `.tgz`.
//   - Default `test`/`check` scripts stay offline (never invoke `deploy` or `smoke`).
//   - `sites/fatedb.leostera.dev` stays a static landing page (no bindings, no `fatedb` dependency).
//   - Published `fatedb` runtime dependencies remain strictly limited to the Agents SDK MCP stack.
//   - Markdown placement: outside `docs/rfds/` and benchmark `results/`, only standard repo docs
//     (`README.md`, `AGENTS.md`, `CONTRIBUTING.md`, `HACKING.md`, `LICENSE.md`) exist.
//   - Every `specs/*.spock` file has at least one `model fixed*` and one failing bug model (`expect =`).

import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { describe, expect, test } from "vitest";

const REPO_ROOT = resolve(import.meta.dirname, "../../../..");

function trackedFiles(): string[] {
  return execFileSync("git", ["ls-files", "-z"], { cwd: REPO_ROOT, encoding: "utf8" })
    .split("\0")
    .filter(Boolean);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

describe("repository invariants", () => {
  test("single root bun.lock and no nested lockfiles", () => {
    const lockfiles = trackedFiles().filter((file) =>
      /(^|\/)(bun\.lock|bun\.lockb|package-lock\.json|pnpm-lock\.yaml|yarn\.lock)$/.test(file),
    );
    expect(lockfiles).toEqual(["bun.lock"]);
  });

  test("workspace consumers use workspace:* for fatedb and keep default check/test offline", async () => {
    const pkgFiles = trackedFiles().filter((file) => file === "package.json" || /^(packages|examples|sites)\/[^/]+\/package\.json$/.test(file));
    const parsed = await Promise.all(
      pkgFiles.map(async (file): Promise<{ file: string; pkg: unknown }> => ({
        file,
        pkg: JSON.parse(await readFile(resolve(REPO_ROOT, file), "utf8")),
      })),
    );

    const depSections = ["dependencies", "devDependencies"];
    const offlineScripts = ["test", "check"];
    for (const { file, pkg } of parsed) {
      if (!isRecord(pkg)) continue;
      for (const section of depSections) {
        const deps = pkg[section];
        if (!isRecord(deps)) continue;
        const spec = deps["fatedb"];
        if (typeof spec === "string") {
          expect(spec, `${file} (${section}.fatedb) must use workspace:*`).toBe("workspace:*");
        }
        for (const [depName, depSpec] of Object.entries(deps)) {
          if (typeof depSpec !== "string") continue;
          expect(depSpec.startsWith("file:"), `${file} ${depName} must not use a local file: dependency`).toBe(false);
          expect(depSpec.endsWith(".tgz"), `${file} ${depName} must not point at a tarball`).toBe(false);
        }
      }
      const scripts = pkg["scripts"];
      if (isRecord(scripts) && (file.startsWith("examples/") || file.startsWith("sites/"))) {
        for (const key of offlineScripts) {
          const cmd = scripts[key];
          if (typeof cmd === "string") {
            expect(/\b(deploy|smoke)\b/.test(cmd), `${file} scripts.${key} must stay offline`).toBe(false);
          }
        }
      }
    }
  });

  test("published fatedb package limits runtime dependencies to the Agents SDK MCP stack and durability", async () => {
    const pkg: unknown = JSON.parse(await readFile(resolve(REPO_ROOT, "packages/fatedb/package.json"), "utf8"));
    expect(isRecord(pkg)).toBe(true);
    if (!isRecord(pkg)) return;
    const deps = pkg["dependencies"];
    expect(isRecord(deps)).toBe(true);
    if (!isRecord(deps)) return;
    const names = Object.keys(deps).sort((a, b) => a.localeCompare(b));
    expect(names).toEqual(["@modelcontextprotocol/server", "agents", "durability", "zod"]);
  });

  test("sites/fatedb.leostera.dev stays a static landing page with zero bindings and zero fatedb dependency", async () => {
    const [pkgRaw, cfgRaw] = await Promise.all([
      readFile(resolve(REPO_ROOT, "sites/fatedb.leostera.dev/package.json"), "utf8"),
      readFile(resolve(REPO_ROOT, "sites/fatedb.leostera.dev/cloudflare.config.ts"), "utf8"),
    ]);
    const pkg: unknown = JSON.parse(pkgRaw);
    expect(isRecord(pkg)).toBe(true);
    if (isRecord(pkg)) {
      const deps = isRecord(pkg["dependencies"]) ? pkg["dependencies"] : {};
      const devDeps = isRecord(pkg["devDependencies"]) ? pkg["devDependencies"] : {};
      expect("fatedb" in deps).toBe(false);
      expect("fatedb" in devDeps).toBe(false);
    }
    expect(/\b(bindings|durableObjects|r2Buckets|d1Databases|kvNamespaces)\b/.test(cfgRaw)).toBe(false);
  });

  test("standard markdown placement: no sprawling standalone topic guides outside docs/rfds/", () => {
    const allowed = new Set(["README.md", "AGENTS.md", "CONTRIBUTING.md", "HACKING.md", "LICENSE.md"]);
    const disallowed = trackedFiles().filter((file) => {
      if (!file.endsWith(".md")) return false;
      if (file.startsWith("docs/rfds/")) return false;
      if (/^sites\/[^/]+\/public\/[^/]+\.md$/.test(file)) return false;
      if (/\/results\//.test(file)) return false;
      return !allowed.has(basename(file));
    });
    expect(disallowed).toEqual([]);
  });

  test("every Spock spec has at least one fixed* model and one failing bug model", async () => {
    const specs = trackedFiles().filter((file) => /^specs\/[^/]+\.spock$/.test(file));
    expect(specs.length).toBeGreaterThanOrEqual(23);
    const contents = await Promise.all(
      specs.map(async (file) => ({ file, text: await readFile(resolve(REPO_ROOT, file), "utf8") })),
    );
    for (const { file, text } of contents) {
      expect(/^model fixed[A-Za-z0-9_]*\s*\{/m.test(text), `${file} must declare a model fixed*`).toBe(true);
      expect(/^\s*expect\s*=\s*(invariant|property|deadlock|step_property)\b/m.test(text), `${file} must include a failing bug model`).toBe(true);
    }
  });

  test("every public Worker RPC method on Graph and FateDBService is exercised by rpc tests", async () => {
    const [serverSrc, driverSrc, rpcTestSrc] = await Promise.all([
      readFile(resolve(REPO_ROOT, "packages/fatedb/src/server/index.ts"), "utf8"),
      readFile(resolve(REPO_ROOT, "packages/fatedb/tests/node/support/driver.ts"), "utf8"),
      readFile(resolve(REPO_ROOT, "packages/fatedb/tests/node/rpc.test.ts"), "utf8"),
    ]);
    const combinedTests = `${driverSrc}\n${rpcTestSrc}`;
    const methods = new Set<string>();
    for (const match of serverSrc.matchAll(/^\s{2}async\s+([a-zA-Z0-9_]+)\(/gm)) {
      const name = match[1];
      if (name && name !== "fetch") methods.add(name);
    }
    expect(methods.size).toBeGreaterThanOrEqual(5);
    for (const method of methods) {
      expect(
        combinedTests.includes(`.${method}(`),
        `Worker RPC method ${method}() in src/server/index.ts must be exercised by tests/node/rpc.test.ts or support/driver.ts`,
      ).toBe(true);
    }
  });
});
