/-
  Unbounded Hybrid Logical Clock Stamping & ReadToken Semilattice
  (`packages/fatedb/src/storage/keys.ts` & `packages/fatedb/src/domain/read-token.ts`).

  Proves FateDB's HLC & ReadToken invariants over UNBOUNDED `Nat` (complementing Spock's finite-state
  model checking):
    1. `stampTs` strictly exceeds the caller's `after` (`dependentWritesAfter`).
    2. `stampTs` never stamps inside or below `closedEpoch` (`closedEpochsStayClosed`).
    3. `stampTs` never regresses below `lastTs` or `wallEpoch`.
    4. `mergeReadTokens` is commutative, associative, and idempotent (a join-semilattice on
       same-session tokens).
    5. `afterRead` advances `after` to at least `lastTsOf watermark`.
-/

namespace FateDB.HlcReadToken

def EPOCH_MS : Nat := 50
def COUNTER : Nat := 65536

def epochOf (ts : Nat) : Nat := ts / COUNTER
def firstTsOf (epoch : Nat) : Nat := epoch * COUNTER
def lastTsOf (epoch : Nat) : Nat := epoch * COUNTER + (COUNTER - 1)
def wallEpoch (nowMs : Nat) : Nat := nowMs / EPOCH_MS

/-- Exact transcription of `stampTs` from `packages/fatedb/src/storage/keys.ts`. -/
def stampTs (lastTs nowMs after closedEpoch : Nat) : Nat :=
  Nat.max (Nat.max lastTs (firstTsOf (wallEpoch nowMs)))
          (Nat.max (after + 1) (firstTsOf (closedEpoch + 1)))

/-- **Theorem 4a (`dependentWritesAfter`):** `stampTs` is strictly greater than caller's `after`. -/
theorem stampTs_gt_after (lastTs nowMs after closedEpoch : Nat) :
    after < stampTs lastTs nowMs after closedEpoch := by
  unfold stampTs
  have h1 : after + 1 ≤ Nat.max (after + 1) (firstTsOf (closedEpoch + 1)) := Nat.le_max_left _ _
  have h2 : Nat.max (after + 1) (firstTsOf (closedEpoch + 1)) ≤
      Nat.max (Nat.max lastTs (firstTsOf (wallEpoch nowMs)))
              (Nat.max (after + 1) (firstTsOf (closedEpoch + 1))) := Nat.le_max_right _ _
  exact Nat.lt_of_lt_of_le (Nat.lt_succ_self after) (Nat.le_trans h1 h2)

/-- **Theorem 4b (`closedEpochsStayClosed`):** `epochOf (stampTs ...)` strictly exceeds `closedEpoch`. -/
theorem stampTs_epoch_gt_closed (lastTs nowMs after closedEpoch : Nat) :
    closedEpoch < epochOf (stampTs lastTs nowMs after closedEpoch) := by
  unfold stampTs epochOf firstTsOf COUNTER
  have h1 : (closedEpoch + 1) * 65536 ≤
      Nat.max (after + 1) ((closedEpoch + 1) * 65536) := Nat.le_max_right _ _
  have h2 : Nat.max (after + 1) ((closedEpoch + 1) * 65536) ≤
      Nat.max (Nat.max lastTs (wallEpoch nowMs * 65536))
              (Nat.max (after + 1) ((closedEpoch + 1) * 65536)) := Nat.le_max_right _ _
  have hDiv := Nat.div_le_div_right (c := 65536) (Nat.le_trans h1 h2)
  have hExact : (closedEpoch + 1) * 65536 / 65536 = closedEpoch + 1 :=
    Nat.mul_div_cancel (closedEpoch + 1) (by decide : 0 < 65536)
  rw [hExact] at hDiv
  exact Nat.lt_of_lt_of_le (Nat.lt_succ_self closedEpoch) hDiv

/-- **Theorem 4c (Local Monotonicity):** `stampTs ≥ lastTs`. -/
theorem stampTs_ge_last (lastTs nowMs after closedEpoch : Nat) :
    lastTs ≤ stampTs lastTs nowMs after closedEpoch := by
  unfold stampTs
  exact Nat.le_trans (Nat.le_max_left _ _) (Nat.le_max_left _ _)

/-- **Theorem 4d (Wall Clock Floor):** `epochOf (stampTs ...) ≥ wallEpoch nowMs`. -/
theorem stampTs_epoch_ge_wall (lastTs nowMs after closedEpoch : Nat) :
    wallEpoch nowMs ≤ epochOf (stampTs lastTs nowMs after closedEpoch) := by
  unfold stampTs epochOf firstTsOf COUNTER
  have h1 : wallEpoch nowMs * 65536 ≤ Nat.max lastTs (wallEpoch nowMs * 65536) := Nat.le_max_right _ _
  have h2 : Nat.max lastTs (wallEpoch nowMs * 65536) ≤
      Nat.max (Nat.max lastTs (wallEpoch nowMs * 65536))
              (Nat.max (after + 1) ((closedEpoch + 1) * 65536)) := Nat.le_max_left _ _
  have hDiv := Nat.div_le_div_right (c := 65536) (Nat.le_trans h1 h2)
  have hExact : wallEpoch nowMs * 65536 / 65536 = wallEpoch nowMs :=
    Nat.mul_div_cancel (wallEpoch nowMs) (by decide : 0 < 65536)
  rw [hExact] at hDiv
  exact hDiv

/-- Partition-set model of `ReadTokenState` for a fixed session. -/
structure ReadToken where
  after : Nat
  watermark : Nat
  hasPartition : Nat → Bool

def mergeReadTokens (a b : ReadToken) : ReadToken :=
  { after := Nat.max a.after b.after
    watermark := Nat.max a.watermark b.watermark
    hasPartition := fun p => a.hasPartition p || b.hasPartition p }

def afterWrite (tok : ReadToken) (ts partition : Nat) : ReadToken :=
  { after := Nat.max tok.after ts
    watermark := tok.watermark
    hasPartition := fun p => tok.hasPartition p || decide (p = partition) }

def afterRead (tok : ReadToken) (wm : Nat) (stillAbove : Nat → Bool) : ReadToken :=
  { after := Nat.max tok.after (lastTsOf wm)
    watermark := wm
    hasPartition := fun p => tok.hasPartition p && stillAbove p }

/-- **Theorem 4e (`mergeReadTokens` Commutativity):** arrival order of concurrent responses never matters. -/
theorem mergeReadTokens_comm (a b : ReadToken) :
    mergeReadTokens a b = mergeReadTokens b a := by
  cases a; cases b
  simp only [mergeReadTokens, Nat.max_comm]
  congr 1
  funext p
  exact Bool.or_comm _ _

/-- **Theorem 4f (`mergeReadTokens` Associativity):** -/
theorem mergeReadTokens_assoc (a b c : ReadToken) :
    mergeReadTokens (mergeReadTokens a b) c = mergeReadTokens a (mergeReadTokens b c) := by
  cases a; cases b; cases c
  simp only [mergeReadTokens, Nat.max_assoc]
  congr 1
  funext p
  exact Bool.or_assoc _ _ _

/-- **Theorem 4g (`mergeReadTokens` Idempotence):** -/
theorem mergeReadTokens_idem (a : ReadToken) :
    mergeReadTokens a a = a := by
  cases a
  simp only [mergeReadTokens, Nat.max_self]
  congr 1
  funext p
  exact Bool.or_self _

/-- **Theorem 4h (`afterWrite` preserves partition visibility across merges):** -/
theorem afterWrite_visible_after_merge (base : ReadToken) (ts1 p1 ts2 p2 : Nat) :
    let m := mergeReadTokens (afterWrite base ts1 p1) (afterWrite base ts2 p2)
    m.hasPartition p1 = true ∧ m.hasPartition p2 = true ∧ ts1 ≤ m.after ∧ ts2 ≤ m.after := by
  refine ⟨?_, ?_, ?_, ?_⟩
  · simp [mergeReadTokens, afterWrite]
  · simp [mergeReadTokens, afterWrite]
  · exact Nat.le_trans (Nat.le_max_right base.after ts1) (Nat.le_max_left _ _)
  · exact Nat.le_trans (Nat.le_max_right base.after ts2) (Nat.le_max_right _ _)

/-- **Theorem 4i (`afterRead` covers watermark):** -/
theorem afterRead_covers_watermark (tok : ReadToken) (wm : Nat) (stillAbove : Nat → Bool) :
    lastTsOf wm ≤ (afterRead tok wm stillAbove).after ∧
    (∀ p, (afterRead tok wm stillAbove).hasPartition p = true → tok.hasPartition p = true ∧ stillAbove p = true) := by
  constructor
  · exact Nat.le_max_right _ _
  · intro p hp
    simp only [afterRead, Bool.and_eq_true] at hp
    exact hp

end FateDB.HlcReadToken
