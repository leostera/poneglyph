# FateDB Lean 4 Formal Proofs

Machine-checked Lean `4.36.0` proofs for FateDB's five pure algorithmic cores — **zero `sorry`**, **zero custom axioms**, and **zero external dependencies** (pure Lean `Init`/`Std` only). Every proof is verified both by `lake build` and independently re-checked by the standalone kernel verifier `lake env leanchecker FateDB`.

These proofs complement FateDB's 73 Spock protocol specifications (`specs/*.spock`, inductively proved with Z3) by covering unbounded data structures and mathematical properties outside finite-state model checking:

| Module | Production Code | Key Mechanized Theorems |
| --- | --- | --- |
| `FateDB/SchemaObservation.lean` | `packages/fatedb/src/storage/operations.ts` (`tagsOf`) | `tagsOf_active_sound` (zero false positives via pigeonhole across layers), `tagsOf_inactive_sound` (zero false negatives), `tagsOf_with_fallback_exact` (exact schema observation with `open` fallback). |
| `FateDB/SegmentBounds.lean` | `packages/fatedb/src/storage/segment.ts` (`loBound`, `hiBound`, `escapeValue`, `blockMayHold`) | `loBound_le`, `loBound_mono`, `hiBound_ge`, **`hiBound_mono`** (monotonicity of `charCodeAt(N) == 0xFFFF` upper bounds for all UTF-16 strings — fixing the silent block-skipping bug caught during audit), `escapeValue_no_nul`, `escapeValue_strict_mono`, `escapeValue_injective`, `blockMayHold_sound`. |
| `FateDB/LwwCompaction.lean` | `packages/fatedb/src/storage/facts.ts`, `storage/shard.ts` | `lwwMerge_assoc`, `lwwMerge_comm_distinct`, `lwwMerge_idem`, `lastWrite_append`, `partial_compaction_preserves_active`, `full_compaction_dropTombstone_exact`, `partial_drop_resurrects`. |
| `FateDB/HlcReadToken.lean` | `packages/fatedb/src/storage/keys.ts`, `domain/read-token.ts` | Unbounded `Nat` proofs of `stampTs_gt_after` (`dependentWritesAfter`), `stampTs_epoch_gt_closed` (`closedEpochsStayClosed`), `stampTs_ge_last`, `stampTs_epoch_ge_wall`, `mergeReadTokens_{comm,assoc,idem}` (join-semilattice), `afterWrite_visible_after_merge`, `afterRead_covers_watermark`. |
| `FateDB/JoinEquivalence.lean` | `packages/fatedb/src/datalog/evaluator.ts`, `storage/source.ts` | `fieldIndex_probe_equiv_nestedLoop` (exact ordered equivalence), `twoClause_mem_iff_entityJoin` (`scanEntityJoin` equivalence), `finalJoinBatched_mem_iff_nested` (batched `scanValues` equivalence). |

## Verification

```sh
cd formal
lake build && lake env leanchecker FateDB
```

Or from the repository root:

```sh
bun run formal:check
```
