import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { devInstance } from "@leostera/poneglyph/cloudflare";
import { build } from "esbuild";
import { Log, LogLevel, Miniflare } from "miniflare";

export const PASSPHRASE = "test-only-shared-passphrase";
export type Running = Readonly<{ url: URL; [Symbol.asyncDispose](): Promise<void> }>;

/**
 * The TODO app, its hub and a Poneglyph instance in one Miniflare, bound as `cf dev` binds them: the
 * instance is the package's own Worker, configured by devInstance as vite.config.ts configures it.
 */
export async function startTodo(): Promise<Running> {
  const directory = await mkdtemp(resolve(tmpdir(), "poneglyph-todo-"));
  const instance = devInstance({ name: "my-db", grants: { todo: { "shared-todo": ["read", "write"] } } }).config;
  await build({
    entryPoints: { app: resolve(import.meta.dirname, "../src/index.ts"), instance: instance.entrypoint },
    outdir: directory, outExtension: { ".js": ".mjs" }, bundle: true, format: "esm", platform: "browser", target: "es2024",
    external: ["cloudflare:*", "node:*"], conditions: ["workerd", "worker", "browser"], logLevel: "silent",
  });
  const manifest = async (name: string) => ({
    mainModule: "index.mjs",
    modules: { "index.mjs": { type: "esm" as const, contents: await readFile(resolve(directory, `${name}.mjs`), "utf8") } },
  });
  const runtime = new Miniflare({
    host: "127.0.0.1", port: 0, resourcePersistencePath: resolve(directory, "state"), telemetry: { enabled: false }, log: new Log(LogLevel.WARN),
    workers: [
      { config: { name: "poneglyph-shared-todo", manifest: await manifest("app"), compatibilityDate: "2026-10-13",
        env: {
          PONEGLYPH: { type: "worker" as const, worker: instance.name, props: { clientId: "todo" } },
          TODO_HUBS: { type: "durable-object" as const, worker: "poneglyph-shared-todo", exportName: "TodoHubDO" },
          TODO_SHARED_PASSPHRASE: { type: "text" as const, value: PASSPHRASE },
        },
        exports: { TodoHubDO: { type: "durable-object" as const, storage: "sqlite" as const } } } },
      { config: { name: instance.name, manifest: await manifest("instance"), compatibilityDate: instance.compatibilityDate,
        compatibilityFlags: instance.compatibilityFlags, env: instance.env, exports: instance.exports } },
    ],
  });
  const url = await runtime.ready;
  return {
    url: new URL(url.origin),
    async [Symbol.asyncDispose]() {
      await runtime.dispose();
      await rm(directory, { recursive: true, force: true });
    },
  };
}
