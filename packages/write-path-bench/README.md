# One Piece corpus

Prepares the pinned One Piece wiki corpus, as ordinary facts, from the cached MediaWiki XML dump: the [One Piece playground](../../sites/onepiece.poneglyph.dev/) loads it, and the [hosted benchmarks](../poneglyph-bench/) replay it. It writes nothing to a graph.

The package keeps the name of the write-path benchmark it used to hold, since the corpus paths and RFD0005 name it. That benchmark measured the storage [RFD0008](../../docs/rfds/RFD0008-fast-state-facts.md) replaced and was deleted with it. [`results/`](results/README.md) keeps its final reports, which [RFD0005](../../docs/rfds/RFD0005-write-path-experiment.md) cites.

## Prepare the corpus

From the repository root:

```sh
bun install --frozen-lockfile
bun run build:package
bun run --cwd packages/write-path-bench test
bun run --cwd packages/write-path-bench prepare:corpus       # .data/facts.ndjson, .data/manifest.json
bun run --cwd packages/write-path-bench prepare:enrichment   # .data/onepiece-enrichment-v5-*/
```

`prepare:corpus` uses the cached `tests/fixtures/cache/onepiece-pages-current.xml`, or accepts an XML path as its first argument. It prepares ordinary facts locally; there is no database import API. Exact percent-encoded titles prevent the old extractor's lossy-slug collisions. The manifest records all pages processed, the 8-category/16-link extraction caps, and omission of full wiki text. No hand-authored domain facts are mixed into the corpus.

`prepare:enrichment` is a separate, optional **local-only** pass over the pinned XML dump. It emits opaque page-ID/kind UIDs, names/aliases, provenance, and only the explicitly supported template/category relations into a digest-pinned `.data/onepiece-enrichment-vN-*` directory. It never writes to the hosted graph. See [RFD0006](../../docs/rfds/RFD0006-public-read-only-mcp-playground.md#semantic-identity-enrichment-and-observed-schema-direction-2026-10-14) for extraction limits and the current evidence. Review all issues and generated facts before proposing any separate import plan.

The complete prepared corpus contains **1,530,195 facts from 296,624 pages**.
