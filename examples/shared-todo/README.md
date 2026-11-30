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

`vite.config.ts` runs a local instance beside the app, named `my-db` like the one the app binds, with a grant for this app's client id, `todo`. Outside this repository, depend on `@leostera/poneglyph@^0.1.0` instead of `workspace:*`.

## Deploy it

1. Deploy an instance named `my-db` (`bunx @leostera/poneglyph create my-db`), with this grant in its `cloudflare.config.ts`: `todo: { "shared-todo": ["read", "write"] }`.
2. `bun run deploy` here, then set the passphrase, which keeps it out of your shell history:

   ```sh
   read -rs PASSPHRASE && ./node_modules/.bin/cf workers secrets update TODO_SHARED_PASSPHRASE --worker poneglyph-shared-todo --type secret_text --text "$PASSPHRASE"
   ```

   Until it is set, login answers 503.
3. Check it: `PONEGLYPH_APP_URL=https://… PONEGLYPH_TODO_PASSPHRASE=… bun run smoke`. Behind Access, also set `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET` to a service token's.

## Tests

`bun run check` type-checks and runs `test/`, which starts the app, its hub and an instance (the package's own Worker, configured by `devInstance`) in one Miniflare. It runs the smoke against them, and checks the refusals: cross-origin writes and sockets, an unknown consistency, and that no graph route is served.
