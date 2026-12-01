# RFD0015: Operations answer results that cross Workers and Durable Objects

## Status

Draft (2026-12-01); not published. The owner asked for typed results: "the public api of poneglyph should probably use something like better-result for operations like parseQuery ?". When told that better-result's classes cannot cross Workers RPC, the owner set the constraint and left the choice to the assistant: "lets keep things DO-Native so pick the best interface that works best across workers/DOs". The rest is the assistant's design, and the owner has not reviewed it: the shape, the five kinds of failure, a graph handle that never fails to be made, constructors that still throw, the agents' API keeping exceptions, and `QueryResult` renamed `QueryAnswer`.

## Summary

Every parser and every graph operation answers a `Result`: `{ ok: true, value }` or `{ ok: false, error }`. It is a plain object, so the same value comes back in process, over a service binding, and from a Durable Object's method, and no wrapper has to rebuild it. A failure has a `kind` that says what the caller can do: `invalid`, `denied`, `too-large`, `conflict` or `unavailable`. Nothing a caller passes at run time makes an operation throw.

## Context

Before this, the graph handle and the HTTP client threw. The HTTP client had four error classes (`PoneglyphInputError`, `PoneglyphRequestError`, `PoneglyphNetworkError`, `PoneglyphProtocolError`). The RPC handle rebuilt them from what it caught, and a read-only handle's `transact` threw `GraphAuthorizationError`. Over Workers RPC an error keeps its message, but not its class, so `instanceof` failed on the far side, and callers matched on messages. Parsers already answered a plain `ParseResult`, but the package did not export the type.

[better-result](https://github.com/dmmulroy/better-result) models results as `Ok` and `Err` classes with `map`, `andThen` and generators. Workers RPC cannot pass application-defined classes, or objects with custom prototypes, except `RpcTarget` subclasses, which become stubs. So a better-result value would cross as its serialized form, `{ status: "ok", value } | { status: "error", error }`, and every caller would rebuild it with a codec. It would also be the package's first runtime dependency, whose next major release would force one of ours.

## Decision

1. `Result<T, E>` is `Readonly<{ ok: true; value: T }> | Readonly<{ ok: false; error: E }>`, and `ParseResult<T>` is `Result<T, ParseError>`. Both are exported, with `ParseError` (`path`, `message`, `offset?`).
2. A graph operation's failure is a plain object `{ kind, message, … }`. Its kinds say what the caller can do about it:
   - `invalid`: the request cannot be right: facts or a query that do not parse, a malformed read token, unknown options, a graph id that is not one. It fails the same way again. It may carry the `path` and `offset` of the parse error.
   - `denied`: the app's grants do not allow it.
   - `too-large`: past a limit (1,000 facts or 1 MB a write, or a query's tuples or rows). Split the write, or narrow the query.
   - `conflict` (writes only): the client request token was used with different facts.
   - `unavailable`: try again later, after `retryAfter` seconds if given. For a write, the write may have been stored: replay it with the same client request token and facts, and it is stored once.
3. `query` and `getSchema` answer `Result<QueryAnswer | GraphSchemaObservation, ReadFailure>`, where `ReadFailure` is `invalid`, `denied`, `too-large` or `unavailable`. `transact` answers `Result<TransactionReceipt, WriteFailure>`, which adds `conflict`. The graph handle (`env.PONEGLYPH.getGraph`), the one-shot `env.PONEGLYPH.query` and the HTTP client (`createDatabase`) have the same signatures.
4. `getGraph` never fails for what it is given. A graph id that is not one, or a graph the app has no grant for, gives a handle whose operations answer `invalid` or `denied`, so `using graph = await env.PONEGLYPH.getGraph(…)` stays one line. Its `id` is the id it was asked for. The read and read-write handles are one class, `Graph`, and a handle without the write grant answers `denied` from `transact`.
5. The HTTP client maps the instance's answers: 400, 404 and 405 are `invalid`; 401 and 403 are `denied`; 409 is `conflict` on writes (`invalid` on reads); 413 is `too-large`; 429 and 5xx are `unavailable`, with `retry-after` in seconds. A fetch that fails, or an answer that is not what the API returns, is `unavailable`. The server puts only its own messages on the wire: an unexpected error is a 503 ("storage failed; try the read again" for reads, and "storage failed; the write may have been stored: replay it with the same client request token and facts" for writes), logged where it happened.
6. A constructor still throws a `TypeError` on a config that cannot be right (`createDatabase` without a URL or fetch), and so do the helpers whose arguments can only be wrong in code (`encodeBase62Id`, `newReadToken`, `mergeReadTokens`). These are mistakes in the program, like a mistyped argument, and never data.
7. Agents' code (`/mcp`'s `execute`) keeps exceptions: an operation that fails throws an `Error` with the failure's message, which the tool returns. A script an agent writes is short, and the failure belongs in the tool's output.
8. `QueryResult` is renamed `QueryAnswer`, so a query answers `Result<QueryAnswer, ReadFailure>`. The error classes are removed. It is a hard cutover in 0.3: every caller changes once.

## Validation

- `tests/client.test.ts` (13/13) checks each HTTP status, a fetch that fails, malformed JSON/receipt/metrics/schema answers, non-object options and invalid signals, and that `invalid` carries the parse error's `path` and `offset` without calling fetch.
- `tests/node/rpc.test.ts` checks the same plain `Result` values through a real Miniflare service binding: one-shot `query`, held `Graph` handles, read-only handle `transact` (`denied`), ungranted graphs (`denied`), malformed/missing binding props (`denied`), forged options (`invalid`), invalid graph IDs (`invalid`), write replay/conflict (`conflict`), typed JS values, and sanitized storage faults (`unavailable`, without leaking backend detail).
- `tests/node/properties.test.ts`, `examples/quickstart`, `examples/shared-todo`, `packages/poneglyph/src/cli.ts`, and `packages/poneglyph/README.md` use the new result contract; README snippets typecheck against `dist/`, and `bun run check` passes (31 files, 202 tests).

## Alternatives

- **better-result.** Its methods and generators are pleasant in process, but its values cannot cross RPC as they are, and it would be a dependency. Code that wants it can wrap an answer with `r.ok ? Result.ok(r.value) : Result.err(r.error)`.
- **Keep exceptions, with a code on each.** Callers would still need `try`, a failure would carry no type, and the code would have to survive RPC as a property.
- **`getGraph` answers a `Result` of a handle.** That moves `denied` to one place, but a result is not disposable in process, so `using` would work over RPC and fail in tests.
- **A separate kind for a write whose outcome is unknown.** A write's 503 can mean it was never stored (overloaded) or that it was stored and is not yet indexed, and a fetch that fails says nothing. The caller does the same in every case, replaying with the same token and facts, so one kind says it.

## Open

- Whether the instance's HTTP answers should carry the kind themselves, instead of the status the client maps.
- Whether `unavailable` should say how long the graph has been unavailable, for callers that give up.

## References

- Cloudflare Workers, "Remote-procedure call (RPC)": structured clone, `RpcTarget`, and "application-defined classes (or objects with custom prototypes) cannot be passed over RPC".
- better-result 3.0.1, `Result.serialize` and `SerializedResult`.
- RFD0008 (client request tokens, and replaying a write), RFD0009 (grants and the instance's binding), RFD0012 (agents' API).
