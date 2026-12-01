# Quickstart

The smallest app that uses Poneglyph: a Worker that binds an instance, and writes and reads one graph.

- `POST /release` writes three facts about a release, with a client request token, then asks in the same graph handle which services are blocked by an open task, and who owns it. The handle reads its own write at once.
- `GET /blocked` asks again on its own. It reads the graph's index, which trails writes by a few seconds; with `?readToken=` from a write's answer, it reads that write too.

## Run it

```sh
bun install
bun run dev
curl -X POST http://localhost:5173/release
curl http://localhost:5173/blocked
```

`vite.config.ts` runs a local instance beside the app, named `my-db` like the one the app binds, with a grant for this app's client id, `quickstart`. Outside this repository, depend on `@leostera/poneglyph@^0.2.0` instead of `workspace:*`.

## Deploy it

1. Deploy an instance named `my-db` (`bunx @leostera/poneglyph create my-db`), with this grant in its `cloudflare.config.ts`: `quickstart: { "release-assistant": ["read", "write"] }`.
2. `bun run deploy` here. The routes only ever write the same three facts, but anyone who can reach the app can call them: put [Access](https://developers.cloudflare.com/cloudflare-one/policies/access/) in front of it, or delete it once you have tried it.
3. Check it: `PONEGLYPH_APP_URL=https://… bun run smoke`. Behind Access, also set `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET` to a service token's.

## Tests

`bun run check` type-checks and runs `test/`, which starts the app and an instance (the package's own Worker, configured by `devInstance`) in one Miniflare and runs the smoke against them.
