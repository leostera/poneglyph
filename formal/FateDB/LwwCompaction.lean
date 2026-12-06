/-
  LWW Compaction & Segmentation Monoid (`packages/fatedb/src/storage/facts.ts` & `storage/shard.ts`).

  Each write to a fact tuple carries a totally ordered commit key `(ts, partition, offset, index)`
  and a polarity (`retraction : Bool`). For a fixed tuple, the state after applying a multiset of
  writes is the write with the maximum key (Last-Write-Wins).

  We prove:
    1. Per-tuple LWW merge (`lwwMerge`) forms a commutative, associative, idempotent monoid with
       identity `none`.
    2. Segment-wise compaction (`lastWrite`) is a monoid homomorphism: compacting any subset of
       segments while retaining tombstones preserves exact active state across all remaining segments.
    3. Full-bucket compaction (once no older segment remains) may safely drop tombstones without
       changing `isActive`.
-/

namespace FateDB.LwwCompaction

/-- Totally ordered write timestamp key (`ts, partition, offset, index` flattened to `Nat`). -/
structure Write where
  key : Nat
  retraction : Bool
  deriving Repr, DecidableEq

/-- LWW resolution of two optional writes to the same tuple (higher key wins). -/
def lwwMerge (a b : Option Write) : Option Write :=
  match a, b with
  | none, y => y
  | x, none => x
  | some wa, some wb => if wa.key ≤ wb.key then some wb else some wa

/-- Whether a resolved tuple state is active (last write exists and is not a retraction). -/
def isActive : Option Write → Bool
  | none => false
  | some w => !w.retraction

/-- Collapse a list of writes (one segment or bucket) to its single LWW winner. -/
def lastWrite : List Write → Option Write
  | [] => none
  | w :: ws => lwwMerge (some w) (lastWrite ws)

/-- Drop a tombstone (used only during full-bucket compaction). -/
def dropTombstone : Option Write → Option Write
  | none => none
  | some w => if w.retraction then none else some w

theorem lwwMerge_none_left (x : Option Write) : lwwMerge none x = x := rfl

theorem lwwMerge_none_right (x : Option Write) : lwwMerge x none = x := by
  cases x <;> rfl

theorem lwwMerge_idem (x : Option Write) : lwwMerge x x = x := by
  cases x with
  | none => rfl
  | some w => simp [lwwMerge]

/-- **Theorem 3a (Associativity):** LWW merge is associative for all writes. -/
theorem lwwMerge_assoc (a b c : Option Write) :
    lwwMerge (lwwMerge a b) c = lwwMerge a (lwwMerge b c) := by
  cases a with
  | none => rfl
  | some wa =>
    cases b with
    | none => rfl
    | some wb =>
      cases c with
      | none => simp [lwwMerge_none_right]
      | some wc =>
        simp only [lwwMerge]
        by_cases h1 : wa.key ≤ wb.key <;> by_cases h2 : wb.key ≤ wc.key
        · have h3 : wa.key ≤ wc.key := Nat.le_trans h1 h2
          simp [h1, h2, h3]
        · simp [h1, h2]
        · by_cases h3 : wa.key ≤ wc.key <;> simp [h1, h2, h3]
        · have h3 : ¬ wa.key ≤ wc.key := by omega
          simp [h1, h2, h3]

/--
  **Theorem 3b (Commutativity on Distinct Keys):**
  Since FateDB commit keys `(ts, partition, offset, index)` are unique across all writes in a graph,
  LWW merge is commutative.
-/
theorem lwwMerge_comm_distinct (a b : Option Write)
    (hDistinct : ∀ wa wb, a = some wa → b = some wb → wa.key = wb.key → wa = wb) :
    lwwMerge a b = lwwMerge b a := by
  cases a with
  | none => cases b <;> rfl
  | some wa =>
    cases b with
    | none => rfl
    | some wb =>
      simp only [lwwMerge]
      by_cases h1 : wa.key ≤ wb.key
      · by_cases h2 : wb.key ≤ wa.key
        · have hEq : wa = wb := hDistinct wa wb rfl rfl (Nat.le_antisymm h1 h2)
          subst hEq; simp
        · simp [h1, h2]
      · have h2 : wb.key ≤ wa.key := Nat.le_of_lt (Nat.lt_of_not_ge h1)
        simp [h1, h2]

/-- **Theorem 3c (`lastWrite` Homomorphism):** `lastWrite (xs ++ ys) = lwwMerge (lastWrite xs) (lastWrite ys)`. -/
theorem lastWrite_append (xs ys : List Write) :
    lastWrite (xs ++ ys) = lwwMerge (lastWrite xs) (lastWrite ys) := by
  induction xs with
  | nil => rfl
  | cons w ws ih =>
    simp only [List.cons_append, lastWrite, ih, lwwMerge_assoc]

/--
  **Main Theorem 3d (Partial Compaction Exactness with Tombstones):**
  Replacing segment slice `segA` by its compacted singleton `[lastWrite segA]` (retaining tombstones)
  preserves the EXACT active state when combined with any older/newer segments `segRest`.
-/
theorem partial_compaction_preserves_active (segA segRest : List Write) :
    isActive (lwwMerge (lastWrite segA) (lastWrite segRest)) =
    isActive (lastWrite (segA ++ segRest)) := by
  rw [lastWrite_append]

/--
  **Main Theorem 3e (Full-Bucket Compaction Tombstone Stripping):**
  When ALL segments of a bucket have been merged (`segRest = []`), stripping tombstones preserves
  `isActive` identically!
-/
theorem full_compaction_dropTombstone_exact (allWrites : List Write) :
    isActive (dropTombstone (lastWrite allWrites)) = isActive (lastWrite allWrites) := by
  cases h : lastWrite allWrites with
  | none => rfl
  | some w =>
    cases hr : w.retraction <;> simp [dropTombstone, isActive, hr]

/--
  **Counterexample Theorem 3f (Why Partial Compaction MUST Keep Tombstones):**
  Dropping a tombstone on `segNew` before merging with an older assertion in `segOld` resurrects
  the retracted fact!
-/
theorem partial_drop_resurrects :
    let segOld := [Write.mk 10 false]
    let segNew := [Write.mk 20 true]
    isActive (lwwMerge (lastWrite segOld) (dropTombstone (lastWrite segNew))) = true ∧
    isActive (lastWrite (segOld ++ segNew)) = false := by
  decide

end FateDB.LwwCompaction
