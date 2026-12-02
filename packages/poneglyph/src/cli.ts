// `poneglyph create <directory>`: a project that deploys a Poneglyph instance to your own
// Cloudflare account. Its index.ts re-exports the instance Worker from this package, and its
// cloudflare.config.ts binds the instance's Durable Objects and R2 bucket. Apps bind to it by name.

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";

/** The tooling the generated project builds and deploys with: the versions this release is tested with. */
const TOOLING = {
  "@cloudflare/vite-plugin": "2.0.0-beta.sha-91c870c02",
  cf: "1.0.0-beta.14",
  vite: "8.3.4",
} as const;

const WORKER_NAME = /^[a-z0-9](?:[a-z0-9-]{0,55}[a-z0-9])?$/; // leaves room for the bucket's "-index"

export type CreateOptions = Readonly<{ directory: string; name?: string }>;
export type Created = Readonly<{ directory: string; name: string; files: readonly string[] }>;

export function packageVersion(): string {
  const raw: unknown = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  if (typeof raw !== "object" || raw === null || !("version" in raw) || typeof raw.version !== "string") {
    throw new Error("package.json is missing a string version");
  }
  return raw.version;
}

/** A Worker name from a directory name: `my_db` → `my-db`. */
export function workerNameFor(directory: string): string {
  return basename(resolve(directory)).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

export function createInstance(options: CreateOptions): Created {
  const directory = resolve(options.directory);
  const name = options.name ?? workerNameFor(directory);
  if (!WORKER_NAME.test(name)) {
    throw new RangeError(`${JSON.stringify(name)} is not a usable Worker name: use 1 to 57 lowercase letters, digits and hyphens (--name)`);
  }
  if (existsSync(directory) && (!statSync(directory).isDirectory() || readdirSync(directory).length > 0)) {
    throw new RangeError(`${directory} already exists and is not an empty directory`);
  }
  const files = templates(name, packageVersion());
  mkdirSync(directory, { recursive: true });
  for (const [file, contents] of Object.entries(files)) writeFileSync(join(directory, file), contents);
  return { directory, name, files: Object.keys(files) };
}

export function templates(name: string, version: string): Readonly<Record<string, string>> {
  return {
    "package.json": `${JSON.stringify({
      name,
      private: true,
      type: "module",
      scripts: { dev: "cf dev", deploy: "cf deploy", types: "cf workers types" },
      dependencies: { "@leostera/poneglyph": `^${version}` },
      devDependencies: TOOLING,
    }, null, 2)}\n`,

    "index.ts": `// This Worker is your Poneglyph instance: your apps bind to it, and its Durable Objects and R2
// bucket hold your graphs. All of it comes from the package, so an upgrade is a version bump and a
// deploy, with no change here.
export * from "@leostera/poneglyph/server";
export { default } from "@leostera/poneglyph/server";
`,

    "cloudflare.config.ts": `import { defineConfig } from "cf/config";
import { poneglyph } from "@leostera/poneglyph/cloudflare";
import * as entrypoint from "./index.ts" with { type: "cf-worker" };

export default defineConfig({
  worker: poneglyph({
    // Apps bind to this name. The Worker owns the Durable Objects that hold your graphs: never
    // change the name once there is data, or the instance starts empty.
    name: ${JSON.stringify(name)},
    entrypoint,
    // Which apps may use which graphs. An app binds this Worker with props: { clientId: "my-app" },
    // and "*" covers every graph.
    grants: {
      "my-app": { "*": ["read", "write"] },
      // The console and its agents read as this client id.
      // console: { "*": ["read"] },
    },
    // A console, and /mcp for agents, on a hostname of one of your zones. Put a Cloudflare Access
    // application on the hostname first: the instance refuses every request without its token.
    // console: {
    //   hostname: "db.example.com",
    //   access: { teamDomain: "<team>.cloudflareaccess.com", aud: "<the application's AUD tag>" },
    // },
  }),
});
`,

    "vite.config.ts": `import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

// cf dev and cf build run through Vite.
export default defineConfig({ plugins: [cloudflare()] });
`,

    "tsconfig.json": `${JSON.stringify({
      compilerOptions: {
        target: "ES2024", module: "ESNext", moduleResolution: "Bundler", allowImportingTsExtensions: true,
        strict: true, noEmit: true, skipLibCheck: true, types: [],
      },
      include: ["*.ts", ".cloudflare/types/**/*.d.ts"],
    }, null, 2)}\n`,

    ".gitignore": "node_modules/\n.cloudflare/\n.wrangler/\n",

    "README.md": `# ${name}

A [Poneglyph](https://github.com/leostera/poneglyph) instance: a graph database that runs in your own
Cloudflare account. Your apps bind to this Worker and call it over RPC.

## Deploy

\`\`\`sh
bun install
bun run deploy
\`\`\`

The first deploy creates the Worker \`${name}\`, its Durable Objects and the R2 bucket \`${name}-index\`.
It needs the Workers Paid plan: the instance raises its CPU and subrequest limits for large queries.
\`bun run dev\` runs it locally.

## Use it from an app

Bind it in the app's \`cloudflare.config.ts\`, with the client id its grant names:

\`\`\`ts
env: {
  PONEGLYPH: bindings.worker({ worker: "${name}", props: { clientId: "my-app" } }),
},
\`\`\`

Then, with \`@leostera/poneglyph\` installed in the app for its types:

\`\`\`ts
import type PoneglyphService from "@leostera/poneglyph/server";

type Env = { PONEGLYPH: Service<PoneglyphService> };

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    using tasks = await env.PONEGLYPH.getGraph({ graphId: "tasks" });
    const written = await tasks.transact([
      { source: "my-app:api", entity: "my-app:task:1", field: "my-app:task:title", value: { type: "text", value: "Ship it" } },
    ]);
    if (!written.ok) return Response.json(written.error, { status: 400 });
    // A graph handle reads its own writes. To read them in a later request, pass that request
    // the readToken of this one's answers: query(source, { readToken }).
    const read = await tasks.query("my-app:task:title(Task, Title)");
    if (!read.ok) return Response.json(read.error, { status: 400 });
    return Response.json(read.value.rows);
  },
};
\`\`\`

## Local development

\`bun run dev\` runs the instance on its own. An app's own \`cf dev\` session should run it too, so
that its binding's props reach it (a call from another dev session arrives without them, and is
denied). In the app's \`vite.config.ts\`:

\`\`\`ts
import { devInstance } from "@leostera/poneglyph/cloudflare";

export default defineConfig({
  plugins: [cloudflare({
    auxiliaryWorkers: [devInstance({ name: "${name}", grants: { "my-app": { "*": ["read", "write"] } } })],
  })],
});
\`\`\`

It runs only in dev: the app deploys alone, and binds to the instance this project deploys.

## Grants

\`grants\` in \`cloudflare.config.ts\` says which apps may read or write which graphs, by the
\`clientId\` each app binds with. \`"*"\` covers every graph the client has no entry of its own for.
Change them and deploy again.

## Console and agents

With \`console\` set in \`cloudflare.config.ts\`, the instance serves a console on that hostname:
its graphs, their layout and index, schemas, entities and a query console. Agents connect to
\`https://<hostname>/mcp\`, where they read the graphs by writing code. Put a Cloudflare Access
application on the hostname before you deploy, and copy its AUD tag into the config. The console
and agents read as the client id \`console\`, so grant it the graphs they may see. Apps in the
account reach /mcp through their binding instead, as their own client id.

## Upgrade

\`\`\`sh
bun add @leostera/poneglyph@<version>
bun run deploy
\`\`\`

Releases are MAJOR.minor. Before 1.0 a minor release may break, so read its notes first.

## Never change once there is data

- The Worker name, \`${name}\`: it owns the Durable Objects of every graph.
- The bucket, \`${name}-index\`.
`,
  };
}

const USAGE = `Usage: poneglyph create <directory> [--name <worker-name>]

Creates a project that deploys a Poneglyph instance to your Cloudflare account. The Worker's name
defaults to the directory's name, in lowercase letters, digits and hyphens.`;

export function main(argv: readonly string[], userAgent = process.env["npm_config_user_agent"] ?? ""): number {
  const [command, ...rest] = argv;
  if (command === undefined || command === "-h" || command === "--help") {
    process.stdout.write(`${USAGE}\n`);
    return command === undefined ? 2 : 0;
  }
  if (command === "-v" || command === "--version") {
    process.stdout.write(`${packageVersion()}\n`);
    return 0;
  }
  if (command !== "create") {
    console.error(`Unknown command ${JSON.stringify(command)}.\n\n${USAGE}`);
    return 2;
  }
  let directory: string | undefined;
  let name: string | undefined;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === undefined) break;
    if (arg === "--name") name = rest[++i];
    else if (arg.startsWith("--name=")) name = arg.slice("--name=".length);
    else if (!arg.startsWith("-") && directory === undefined) directory = arg;
    else {
      console.error(`Unexpected argument ${JSON.stringify(arg)}.\n\n${USAGE}`);
      return 2;
    }
  }
  if (directory === undefined) {
    console.error(USAGE);
    return 2;
  }

  let created: Created;
  try {
    created = createInstance({ directory, ...(name === undefined ? {} : { name }) });
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    console.error(`poneglyph: ${error.message}`);
    return 1;
  }
  const run = userAgent.startsWith("bun") ? "bun" : userAgent.startsWith("pnpm") ? "pnpm" : userAgent.startsWith("yarn") ? "yarn" : "npm";
  const where = relative(process.cwd(), created.directory) || ".";
  process.stdout.write(`Created ${where}: the Poneglyph instance "${created.name}".

  cd ${where}
  ${run} install
  ${run} run deploy

Then bind it from your app's cloudflare.config.ts:

  PONEGLYPH: bindings.worker({ worker: "${created.name}", props: { clientId: "my-app" } }),

and use it: \`using graph = await env.PONEGLYPH.getGraph({ graphId: "tasks" })\`. See ${where}/README.md.\n`);
  return 0;
}
