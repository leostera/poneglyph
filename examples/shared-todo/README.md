# Shared TODO

A shared TODO list on a Poneglyph graph. Pages log in with a shared passphrase, add tasks, move them between two lists, and hear about each other's moves over a WebSocket.

It shows how an app uses read tokens across pages:

- Every answer carries the read token to send next, in the `poneglyph-read-token` header, so a page reads its own writes at once.
- Moving a task reads its list with the page's token and writes with the read's, so the retraction is ordered after the assertion the read saw. The move is one transaction, so no page sees the task in both lists.
- After a write, a Durable Object hub tells every open page, with the write's read token. The other pages read with it as a snapshot (`poneglyph-consistency: snapshot`), which waits until the graph's index has the write, so they all converge on the same list.

## Run it

```sh
bun install
cp .dev.vars.example .dev.vars   # the shared passphrase, for local dev only
bun run dev
open http://localhost:5173
```

`vite.config.ts` runs a local instance beside the app, named `my-db` like the one the app binds, with a grant for this app's client id, `todo`. Outside this repository, depend on `@leostera/poneglyph@^0.2.0` instead of `workspace:*`.

## Deploy it

1. Deploy an instance named `my-db` (`bunx @leostera/poneglyph create my-db`), with this grant in its `cloudflare.config.ts`: `todo: { "shared-todo": ["read", "write"] }`.
2. Deploy it with the passphrase: `cf deploy` refuses to deploy until the secret it declares has a value. This keeps the passphrase out of your shell history, and deletes the file it is uploaded from:

   ```sh
   read -rs PASSPHRASE && printf 'TODO_SHARED_PASSPHRASE=%s\n' "$PASSPHRASE" > .secrets
   bun run deploy --secrets-file .secrets; rm .secrets
   ```

   Later deploys keep it; deploy the same way to change it.
3. Check it: `PONEGLYPH_APP_URL=https://… PONEGLYPH_TODO_PASSPHRASE=… bun run smoke`. Behind Access, also set `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET` to a service token's.

## Tests

`bun run check` type-checks and runs `test/`, which starts the app, its hub and an instance (the package's own Worker, configured by `devInstance`) in one Miniflare. It runs the smoke against them, and checks the refusals: cross-origin writes and sockets, an unknown consistency, and that no graph route is served.
