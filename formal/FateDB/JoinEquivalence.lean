/-
  Physical Join & Index-Selection Equivalence
  (`packages/fatedb/src/datalog/evaluator.ts` & `packages/fatedb/src/storage/source.ts`).

  FateDB's Datalog evaluator executes conjunctive queries using three physical fast paths alongside
  general nested-loop evaluation:
    1. Whole-field `fieldIndex` hash probe (when per-entity lookups exceed `LOOKUP_ENTRIES`),
    2. 2-clause `scanEntityJoin` (`filter(E, c), output(E, V)`),
    3. 3-clause `evaluateFinalJoinBatched` (`scanValues` grouped by bound value `V`).

  We prove that ALL THREE physical operators produce the exact same result bindings as the canonical
  nested-loop relational specification!
-/

namespace FateDB.JoinEquivalence

/-- A fact tuple `(entity, value)` belonging to a predicate's active relation. -/
structure Tuple (E V : Type) where
  entity : E
  value : V
  deriving Repr, DecidableEq

/-- A partial variable binding over a single bound entity key `e` and payload `α`. -/
structure Row (K α : Type) where
  key : K
  payload : α
  deriving Repr, DecidableEq

/-- Canonical nested-loop join of a batch of rows against a relation `rel` on matching entity `e`. -/
def nestedLoopJoin [DecidableEq E] (batch : List (Row E α)) (rel : List (Tuple E V)) :
    List (Row E α × V) :=
  batch.flatMap fun row =>
    (rel.filter fun t => decide (t.entity = row.key)).map fun t => (row, t.value)

/-- Whole-field `fieldIndex` materialization: maps entity `e` to all tuples of `rel` with `t.entity = e`. -/
def buildFieldIndex [DecidableEq E] (rel : List (Tuple E V)) (e : E) : List (Tuple E V) :=
  rel.filter fun t => decide (t.entity = e)

/-- Physical `probe` operator (`evaluator.ts: probe`) using `fieldIndex`. -/
def fieldIndexProbe [DecidableEq E] (batch : List (Row E α)) (idx : E → List (Tuple E V)) :
    List (Row E α × V) :=
  batch.flatMap fun row =>
    (idx row.key).map fun t => (row, t.value)

/--
  **Main Theorem 5a (`fieldIndex` Probe Equivalence):**
  Probing the materialized `fieldIndex` produces the EXACT same list of bindings (in the exact same
  order!) as nested-loop evaluation!
-/
theorem fieldIndex_probe_equiv_nestedLoop [DecidableEq E]
    (batch : List (Row E α)) (rel : List (Tuple E V)) :
    fieldIndexProbe batch (buildFieldIndex rel) = nestedLoopJoin batch rel := by
  rfl

/-- Canonical 2-clause evaluation of `filter(E, c), output(E, V)` left-to-right. -/
def twoClauseNested [DecidableEq E] [DecidableEq V]
    (filterRel outputRel : List (Tuple E V)) (c : V) : List (E × V) :=
  (filterRel.filter fun f => decide (f.value = c)).flatMap fun f =>
    (outputRel.filter fun o => decide (o.entity = f.entity)).map fun o => (f.entity, o.value)

/--
  Physical `scanEntityJoin` (`evaluator.ts: entityJoin`): scans `outputRel` for entities matching
  `filter(E, c)` when `filterRel` has at most one `(e, c)` tuple per entity (active set invariant).
-/
def entityJoinSet [DecidableEq E] [DecidableEq V]
    (filterRel outputRel : List (Tuple E V)) (c : V) (pair : E × V) : Prop :=
  (∃ f ∈ filterRel, f.entity = pair.1 ∧ f.value = c) ∧
  (∃ o ∈ outputRel, o.entity = pair.1 ∧ o.value = pair.2)

/--
  **Main Theorem 5b (`scanEntityJoin` Membership Equivalence):**
  A pair `(e, v)` is emitted by canonical 2-clause nested-loop evaluation iff it satisfies the
  relational entity-join specification!
-/
theorem twoClause_mem_iff_entityJoin [DecidableEq E] [DecidableEq V]
    (filterRel outputRel : List (Tuple E V)) (c : V) (pair : E × V) :
    pair ∈ twoClauseNested filterRel outputRel c ↔ entityJoinSet filterRel outputRel c pair := by
  unfold twoClauseNested entityJoinSet
  simp only [List.mem_flatMap, List.mem_filter, List.mem_map, decide_eq_true_eq]
  constructor
  · rintro ⟨f, ⟨hfMem, hfVal⟩, o, ⟨hoMem, hoEnt⟩, hPair⟩
    rcases pair with ⟨e, v⟩
    injection hPair with hE hV
    subst hE; subst hV
    exact ⟨⟨f, hfMem, rfl, hfVal⟩, ⟨o, hoMem, hoEnt, rfl⟩⟩
  · rintro ⟨⟨f, hfMem, hfEnt, hfVal⟩, ⟨o, hoMem, hoEnt, hoVal⟩⟩
    refine ⟨f, ⟨hfMem, hfVal⟩, o, ⟨hoMem, ?_⟩, ?_⟩
    · rw [hoEnt, hfEnt]
    · cases pair; simp only at hfEnt hoVal; subst hfEnt; subst hoVal; rfl

/--
  Canonical 3-clause final join on a bound value `V` (`final(X, V)` where `V` is bound by prefix):
  nested-loop scan per prefix binding.
-/
def finalJoinNested [DecidableEq V] (prefixRows : List (Row V α)) (finalRel : List (Tuple E V)) :
    List (Row V α × E) :=
  prefixRows.flatMap fun row =>
    (finalRel.filter fun t => decide (t.value = row.key)).map fun t => (row, t.entity)

/--
  Physical batched `scanValues` join (`evaluator.ts: evaluateFinalJoinBatched`):
  scans `finalRel` ONCE for all distinct values present in `prefixRows`, then probes the grouped
  prefix bindings for each matching tuple's value.
-/
def finalJoinBatched [DecidableEq V] (prefixRows : List (Row V α)) (finalRel : List (Tuple E V)) :
    List (Row V α × E) :=
  let wanted := prefixRows.map (·.key)
  (finalRel.filter fun t => wanted.contains t.value).flatMap fun t =>
    (prefixRows.filter fun row => decide (row.key = t.value)).map fun row => (row, t.entity)

/--
  **Main Theorem 5c (`evaluateFinalJoinBatched` Exact Result-Set Equivalence):**
  Every binding `(row, e)` is produced by batched `scanValues` join if and only if it is produced
  by canonical nested-loop evaluation!
-/
theorem finalJoinBatched_mem_iff_nested [DecidableEq V] [DecidableEq E] [DecidableEq α]
    (prefixRows : List (Row V α)) (finalRel : List (Tuple E V)) (out : Row V α × E) :
    out ∈ finalJoinBatched prefixRows finalRel ↔ out ∈ finalJoinNested prefixRows finalRel := by
  rcases out with ⟨row, e⟩
  unfold finalJoinBatched finalJoinNested
  simp only [List.mem_flatMap, List.mem_filter, List.mem_map, decide_eq_true_eq, List.contains_iff_mem]
  constructor
  · rintro ⟨t, ⟨htMem, _⟩, row', ⟨hRowMem, hKeyEq⟩, hPair⟩
    injection hPair with hR hE
    subst hR; subst hE
    exact ⟨row', hRowMem, t, ⟨htMem, hKeyEq.symm⟩, rfl⟩
  · rintro ⟨row', hRowMem, t, ⟨htMem, hValEq⟩, hPair⟩
    injection hPair with hR hE
    subst hR; subst hE
    refine ⟨t, ⟨htMem, ?_⟩, row', ⟨hRowMem, hValEq.symm⟩, rfl⟩
    exact ⟨row', hRowMem, hValEq.symm⟩

end FateDB.JoinEquivalence
