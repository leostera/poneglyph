# Deployed smoke example

Private workspace HTTP smoke example consuming the packaged client. `build`, `typecheck`, `check` and `test` run offline; tests verify same-token/exact-payload replay and exact typed rows with fake responses. The query reads the smoke's own writes through the client's read token, so it does not wait for the graph's watermark. The target is explicit and credential-free, and transport is not silently retried. They do **not** establish cloud durability or certify a deployed topology.

```sh
bun run --cwd examples/deployed-smoke check
# Only after explicit cloud validation authorization:
PONEGLYPH_CLOUDFLARE_URL=https://your-approved-host.poneglyph.leostera.dev bun run --cwd examples/deployed-smoke run
```

Do not reuse a recorded deployment blindly. See [RFD0004's resource gates](../../docs/rfds/RFD0004-expandable-cloudflare-sharding.md#isolated-cloudflare-procedure-and-detailed-evidence).
