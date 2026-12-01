# RFD0012: The console and agents

## Status

Built for 0.2 (2026-12-01). The owner asked for the console ("a pgAdmin-like interface that gets deployed with the standard worker"), its look ("an extension of the Cloudflare dashboard", with a sidebar of its own and no sign-out), an optional `/mcp` endpoint, and for MCP to be "codemode first". The mechanisms below (Access checked in the Worker, one client id for the console, a single `execute` tool run in a Dynamic Worker) are the assistant's design, and the owner has not reviewed them.

## Summary

An instance can serve a console and an MCP endpoint on a hostname of its own, behind Cloudflare Access. `poneglyph({ …, console: { hostname, access: { teamDomain, aud } } })` gives the Worker that hostname. The instance checks the Access token on every request and acts as one client id, `console` by default, so the instance's grants decide what the console and its agents see. `/mcp` has one tool, `execute`: an agent writes JavaScript against a typed, read-only API of the instance, and the instance runs it in a Dynamic Worker with no network. Apps in the account reach `/mcp` through their service binding, as their own client id. Without `console`, the instance has no URL, as in 0.1.

## Context

[RFD0009](RFD0009-self-hosted-instances.md) left the control plane to its own RFD. It needed an authenticated way into an instance, which 0.1 did not have: the instance had no URL, and `fetch` answered 404.

Three facts shaped the design:

- **An instance lives in its owner's account, and Access protects hostnames there.** An Access application in front of a hostname signs a JWT for every request it lets through (`cf-access-jwt-assertion`). Checking that token in the Worker as well means a deleted or misconfigured Access application exposes nothing. The bench's Access gate (`packages/poneglyph-bench/src/access.ts`) already did this, with `jose`. The package has no dependencies, and RS256 verification with a JWKS needs about 60 lines of WebCrypto.
- **Grants already say who reads what.** The console is one more client of the instance. Giving it a client id of its own keeps one authorization model: the instance's `grants`.
- **Agents call many tools per question.** Listing graphs, reading a schema, then running several queries and joining them takes one model round trip per tool call with plain MCP tools. [Code Mode](https://blog.cloudflare.com/code-mode/) replaces the tools with one: the model writes code against a typed API, which runs in a sandbox, and gets back only what the code returns. [Dynamic Workers](https://developers.cloudflare.com/dynamic-workers/) run such code: `env.LOADER.get(id, code)` makes a Worker from a module, with the bindings it is given and `globalOutbound: null` for no network. The deleted `packages/poneglyph-mcp` had five plain tools over the MCP SDK.

## Decision

1. **The console is opt-in, per instance.** `console: { hostname, access: { teamDomain, aud }, clientId? }` adds `domains: [hostname]` and binds `CONSOLE` with the hostname, the Access team and application, the client id and the instance's names. The config helper refuses a hostname that is not one, a team domain outside `*.cloudflareaccess.com`, an AUD that is not 64 hexadecimal characters, and a malformed client id. Without `console` the Worker has no domains, no `workers.dev` URL and no preview URLs.
2. **Access is checked in the Worker, on every request.** The token must be RS256, signed by a key from `https://<team>/cdn-cgi/access/certs` (cached for 5 minutes, fetched again for an unknown key id), issued by the team, for the application's AUD, and current within 30 s of clock skew. A person's token names an email; a service token's names its client id. A missing or bad token answers 401, another application's or team's 403. A request for another hostname, or without a binding's props, answers 404. A browser write from another site (`sec-fetch-site` or `origin`) answers 403, whoever is signed in.
3. **Who may sign in is Access's policy; what they see is the grants'.** Every caller on the hostname acts as the console's client id (`console` by default), and the instance's `grants` decide which graphs it reads and whether it may make one. The viewer's identity is shown, not used for authorization. There is no sign-out or account control in the console: Access owns the session.
4. **The console is built into the package.** `packages/poneglyph-console` is a React app on Kumo, the Cloudflare design system. The package's build embeds its files in `dist/server/console-assets.js` (32 files, 1.65 MB, fonts as base64), and the instance serves them from memory: hashed files as immutable, the page for every other path, with a content security policy of `'self'`. The scaffolded project needs no build of its own. Its look follows the Cloudflare dashboard's patterns, rewritten on Kumo, under Poneglyph's own name and sidebar; the only link to Cloudflare opens the instance's Worker in the dashboard and says so.
5. **The console's API reads what storage already computes.** `GET /api/graphs` lists every graph with an index in the bucket (`graphs/<id>/`), with the manifest's layout, facts, segments, watermark, and index lag. While the index works, its root publishes about once a second, and the lag is how far the watermark trailed real time then; an index stops 10 minutes after its last write, and a manifest more than 10 s old reads as caught up. `GET /api/graphs/:id` adds the root's layout and growth and every shard's and partition's status; once the index has stopped, it is caught up only if no partition holds a write newer than the watermark. Then the schema: the classes, fields and value types its schema facts declare and the fields its facts use, and for one term its instances or facts and how they fit it ([RFD0013](RFD0013-schemas.md)); a query (`POST …/query { query, consistency?, limit? }`), an entity's facts and the facts that reference it, with the names of both ends, and `GET /api/instance` and `GET /api/agents`. Only `PUT /api/graphs/:id { partitions? }` writes: it makes a graph through `GraphRootDO.create` ([RFD0011](RFD0011-growing-graphs.md)), and needs the write grant.
6. **Reads in the console and by agents are capped, not refused.** `query` takes an internal `limit` (1,000 by default, at most 10,000): the answer is the first rows and says `truncated`, where the app API refuses an answer over 10,000 rows. An entity's page reads at most 500 facts per field. Apps' calls keep 0.1's behaviour.
7. **`/mcp` is MCP's streamable HTTP, stateless, with one tool.** Each POST is one JSON-RPC message, answered with JSON: `initialize` (protocol versions 2025-11-25, 2025-06-18, 2025-03-26), `ping`, `tools/list` and `tools/call`. Notifications answer 202. No session, no server-sent stream, no batches. The tool is `execute({ code })`, read-only, and its description carries the API's TypeScript types and an example. The server's `instructions` tell agents to treat what graphs hold as data, not instructions.
8. **Agents' code runs in a Dynamic Worker with no network.** The code is the body of an async function; Markdown fences are stripped and an async arrow function is called. The instance wraps it in a module whose only binding, `PONEGLYPH`, is `ctx.exports.CodemodeApi({ props: { clientId } })`: `graphs()`, and per graph `query`, `schema`, `status` and `entity`, all read-only and checked against the grants. `globalOutbound: null` cuts the network. Isolates are cached by client id and a hash of the module, so a repeated call reuses one. A run that takes over 30 s is answered as failed. The API returns values as JavaScript holds them, and the result goes back as JSON, with bigints as numbers while exact and as their digits past 2^53, Dates as ISO strings and bytes as arrays ([RFD0014](RFD0014-typed-values.md)), with up to 200 logged lines, at most 2,000,000 bytes. An error inside the API reaches the code as its message, without storage's internals.
9. **Through a binding, `/mcp` acts as the binding's client id.** `env.PONEGLYPH.fetch("https://poneglyph/mcp", …)` reaches it from any Worker in the account, without the console. That is the endpoint's only other caller: other paths answer 404 for bindings.
10. **`packages/poneglyph-mcp` is deleted** (leo-code-legacy: one implementation). Its tools' reads are the code API's, and nothing bound it.

## Validation

`packages/poneglyph/tests/node/http.test.ts` runs the built instance in Miniflare with a stand-in Access team (`tests/node/access-keys.ts` signs tokens and serves the certs), real Dynamic Workers, partitions, shards and R2. Its 11 tests cover: initialize and the one tool; code that lists graphs and joins two fields in one call, seeing only its grant's graph; a refusal inside the code; no network, logs, fences and arrow functions; `limit` and `truncated`; no token, a malformed, forged, expired, other-application and other-team token; another hostname; the console API as the console's client id; a create refused for a read-only grant, and a cross-site write; `/mcp` on the hostname; and serving the console's files. Each mechanism was mutation-checked: accepting any signature, giving the sandbox the network, and ignoring the caller's client id in the code API each fail their test. `tests/node/cloudflare.test.ts` covers the config: the loader, the hostname, the `CONSOLE` binding and each refusal.

Locally (`bun run dev` in the console, on a 50,000-fact One Piece slice): the Straw Hat Pirates' members query answers 13 rows in 3 ms; an entity with 500+ references answers its first 500, with names, in 163 ms; `execute` returns the same 13 names in one call.

## Alternatives

- **Plain tools, as `packages/poneglyph-mcp` had.** One round trip through the model per tool call, and every row the tools return goes through the model's context. Code joins and filters before anything comes back.
- **Both: plain tools and `execute`.** Two ways to do one thing; agents pick the worse one often enough. Rejected, so the description of one tool carries the whole API.
- **Authorizing people, not one client id.** Per-person grants need identities in the instance's config, which is deployed. Deferred with stored grants (RFD0009, Open).
- **Serving the console from Workers static assets.** The instance Worker would need an assets directory in the user's project, built from the package. Embedding keeps the project at five files.
- **`jose` for the token check.** The package's first dependency, for one RS256 check.

## Open

- **Writes from agents and the console.** Both are read-only except making a graph. Writes through `execute` would need the write grant and client request tokens in the code API.
- **Stored grants, and grants per person**, so that the console can change them without a deploy.
- **The console's bundle**, 0.82 MB of JavaScript (React, Kumo, Shiki's JavaScript engine and three grammars), is in every instance's Worker. It could be loaded from a CDN or trimmed.
- **Entities' names are found by a heuristic:** the first field named `name`, then `title`.

## References

- [RFD0009](RFD0009-self-hosted-instances.md), self-hosted instances; [RFD0011](RFD0011-growing-graphs.md), growing graphs.
- `packages/poneglyph/src/server/{access,admin,console,mcp,index}.ts`, `packages/poneglyph/src/cloudflare.ts`, `packages/poneglyph-console/`.
- Cloudflare: [Validate the Access JWT](https://developers.cloudflare.com/cloudflare-one/identity/authorization-cookie/validating-json/), [Dynamic Workers](https://developers.cloudflare.com/dynamic-workers/), [Code Mode](https://blog.cloudflare.com/code-mode/).
- MCP: [streamable HTTP transport](https://modelcontextprotocol.io/specification/2025-06-18/basic/transports#streamable-http).
