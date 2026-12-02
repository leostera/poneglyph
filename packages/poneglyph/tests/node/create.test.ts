import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test, vi } from "vitest";
import { createInstance, main, packageVersion, workerNameFor } from "../../src/cli.js";

const scratch: string[] = [];
function directory(): string {
  const path = mkdtempSync(join(tmpdir(), "poneglyph-create-"));
  scratch.push(path);
  return path;
}
afterEach(() => { for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true }); });

test("create writes an instance project named after its directory", () => {
  const target = join(directory(), "my_db");
  const created = createInstance({ directory: target });
  assert.equal(created.name, "my-db");
  assert.deepEqual([...created.files].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)), [".gitignore", "README.md", "cloudflare.config.ts", "index.ts", "package.json", "tsconfig.json", "vite.config.ts"]);

  const manifest = JSON.parse(readFileSync(join(target, "package.json"), "utf8"));
  assert.equal(manifest.name, "my-db");
  assert.equal(manifest.dependencies["@leostera/poneglyph"], `^${packageVersion()}`);
  assert.deepEqual(Object.keys(manifest.devDependencies).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)), ["@cloudflare/vite-plugin", "cf", "vite"]);
  assert.equal(manifest.scripts.deploy, "cf deploy");

  const index = readFileSync(join(target, "index.ts"), "utf8");
  assert.match(index, /^export \* from "@leostera\/poneglyph\/server";$/m);
  assert.match(index, /^export \{ default \} from "@leostera\/poneglyph\/server";$/m);
  const config = readFileSync(join(target, "cloudflare.config.ts"), "utf8");
  assert.match(config, /import \* as entrypoint from "\.\/index\.ts" with \{ type: "cf-worker" \};/);
  assert.match(config, /name: "my-db",/);
  assert.match(readFileSync(join(target, "README.md"), "utf8"), /bindings\.worker\(\{ worker: "my-db", props: \{ clientId: "my-app" \} \}\)/);
});

test("create takes another name, and refuses one Cloudflare would reject", () => {
  assert.equal(createInstance({ directory: join(directory(), "x"), name: "graphs" }).name, "graphs");
  assert.equal(workerNameFor("/tmp/My Graph DB!"), "my-graph-db");
  assert.throws(() => createInstance({ directory: join(directory(), "___") }), /"" is not a usable Worker name/);
  assert.throws(() => createInstance({ directory: join(directory(), "x"), name: "a".repeat(58) }), /is not a usable Worker name/);
});

test("create never writes into a directory that has files", () => {
  const target = directory();
  writeFileSync(join(target, "notes.txt"), "mine");
  assert.throws(() => createInstance({ directory: target }), /already exists and is not an empty directory/);
  const empty = join(directory(), "empty");
  mkdirSync(empty);
  assert.equal(createInstance({ directory: empty }).name, "empty");
});

test("the command line prints the next steps for the package manager that ran it", () => {
  const log = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const target = join(directory(), "my_db");
  assert.equal(main(["create", target], "bun/1.3.0 npm/? node/v24.0.0 darwin arm64"), 0);
  const printed = log.mock.calls.map((call) => String(call[0])).join("\n");
  assert.match(printed, /bun install\n  bun run deploy/);
  assert.match(printed, /bindings\.worker\(\{ worker: "my-db", props: \{ clientId: "my-app" \} \}\)/);
  assert.equal(main(["create", target]), 1, "the directory is no longer empty");
  assert.equal(main(["drop", target]), 2);
  assert.equal(main([]), 2);
  assert.equal(main(["--version"]), 0);
  assert.equal(error.mock.calls.length, 2);
});
