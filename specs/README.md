# Poneglyph specs

Executable [tsmodel](https://tsmodel.leostera.dev) specs of how Poneglyph behaves. Each spec is a
TypeScript model of the actors in the code, with the properties they must keep; `tsmodel check`
explores every interleaving within its bounds, faults included, and checks them.

| Spec | What it covers |
| --- | --- |
| [`write-publication.ts`](write-publication.ts) | How a committed write becomes visible on every owner at once: publication gates, owner revisions, the facade's safe vector, and queries that read one cut. Ledger crashes and lost calls included. |
| [`observe-graph-schema.ts`](observe-graph-schema.ts) | How `getSchema` derives fields and value tags from the active facts at one leased snapshot. |

```sh
bunx tsmodel check            # every spec, every property and rule
bunx tsmodel run <spec>       # the scenarios, as traces
bunx tsmodel dev              # the explorer
bunx tsmodel lock             # after changing a spec or the code its steps name
```

`write-publication` explores about 8.3 million states in full (about 25 s), which is why
`tsmodel.config.ts` raises the state limit.

The TLA+/PlusCal models, TLAPS proofs and their results that came before these specs are in Git
history at `f938848` (`specs/`); see RFD0004.
