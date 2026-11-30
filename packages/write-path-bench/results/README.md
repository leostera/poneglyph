# Final write-path results

These reports measured the storage [RFD0008](../../../docs/rfds/RFD0008-fast-state-facts.md) replaced. The harness that produced them was deleted in the cutover; read it at the revisions the reports record.

Measurement tables, audit scope, retention rules, and interpretation are reflected in [RFD0005](../../../docs/rfds/RFD0005-write-path-experiment.md#final-evidence-retention-and-interpretation). This README also indexes the final JSON files.

## Pre-fix Version A: 100k concurrent matrix

[Final report](2026-10-11T17-19-03-682Z-64195105/final.json) retains source/dataset/artifact digests, final metrics, response classifications, and persisted fact/index audits before/after restart. Raw journals, SQLite state, reference ledgers, bundles, progress samples, and console logs were removed at the user's request. This is **local Miniflare evidence, not Cloudflare performance**.

Each case attempted the same 100,000 facts through four application Workers into one fresh graph/database, using the packaged client and unchanged pre-fix storage implementation.

| Facts/call × concurrency | Acknowledged facts | Exhausted/unknown calls | Local acknowledged facts/s | Persistence + restart audits |
| --- | ---: | ---: | ---: | --- |
| 100 × 10 | 93,900 | 61 | 1,292.44 | Passed |
| 10 × 100 | 67,940 | 3,206 | 303.61 | Passed |
| 10 × 1,000 | 5,740 | 9,426 | 29.13 | Passed |
| 2 × 10,000 | 2,398 | 48,801 | 8.39 | Passed |

Every planned call was attempted. **None completed the full load.** Audits found all acknowledged facts, no extra unacknowledged commits, complete transaction membership, consistent scalar fact/value indices, and no unresolved transaction phases. All caller-unknown calls were uncommitted at the quiescent audit. Successful persistence does not make an incomplete load a throughput winner. Local transport/runtime limits may contribute to high-concurrency failures.

## Corrected implementation / next baseline

The next revision fixes SQL binding-page limits, participant prepare replay ordering, retained coordinator outcome replay under pressure, explicit server retryability handling, and post-commit maintenance error handling. Global coordinator architecture and storage/transaction/retention limits are unchanged. The pre-fix final report remains a historical comparison, not evidence for the corrected revision.

[Corrected final report](2026-10-11T17-58-33-656Z-8f2fb877/final.json) identifies revision `a21b9a6`. Package checks passed **39 tests (one skipped)** and the harness passed **6 tests**, including final-only retention. All four new corpus cases passed fact/index/transaction and restart audits with no additional unacknowledged commits or unresolved decisions.

| Facts/call × concurrency | Acknowledged facts | Exhausted/unknown calls | Local acknowledged facts/s |
| --- | ---: | ---: | ---: |
| 100 × 10 | 93,700 | 63 | 1,286.11 |
| 10 × 100 | 68,780 | 3,122 | 310.48 |
| 10 × 1,000 | 5,820 | 9,418 | 30.14 |
| 2 × 10,000 | 2,298 | 48,851 | 8.03 |

**This is the correctness baseline for the exercised invariants, not a successful full-load or universal correctness guarantee.** None of the four cases completed its full input. Small throughput differences from the pre-fix run are not evidence of improvement from a single local pair; coordinator contention and local transport limitations remain. Future architectural changes must match or strengthen these durable-write/replay/recovery checks and improve complete-load behavior.

Completed matrices retain only `final.json`, including final audit evidence; temporary state is removed only after runtimes/ledgers close and the final report is saved. Both matrices' intermediates and runtime logs have been removed.

## B1 independent subtrees: first 100k candidate trial

[Final report](2026-10-11T19-06-36-247Z-041e975c/final.json) identifies clean bundled revision `c6b5680` and `B1-independent-subtrees`. Protocol, audit-adapter differences, the complete A/B1 comparison, and limitations are recorded in [RFD0005](../../../docs/rfds/RFD0005-write-path-experiment.md#first-b1-100k-result--2026-10-11).

All planned calls were attempted and all four persistence/restart audits passed. Acknowledged facts were **94,300 / 85,930 / 12,840 / 4,446**; acknowledged facts/s were **1,032.86 / 449.55 / 84.28 / 13.21**. Compared with the historical corrected A run, rates changed **−19.69% / +44.79% / +179.60% / +64.50%**. None delivered all 100k facts. One local run with a medium-batch regression is not a throughput winner, repeatable improvement, or cloud performance evidence. Version A remains the default; candidate transaction-object storage cost is not fully accounted by these reports. Raw artifacts and console logs were removed after final retention.

Keep the same 100k cohort for matched iterations. Scale to 1M only after repeated improvement without integrity/recovery regressions. At 100k the two-fact case uses 50,000 transactions, below the unchanged 100,000-outcome quota; the 1M case uses 500,000 and must separately exercise that limitation. No cloud performance or public npm release is claimed.

## C comparison: first nearby B1 control

[Control 1 final](2026-10-11T21-03-13-418Z-60d4bcdd/final.json) identifies clean source composition `c08e89c` and the unchanged B1 runtime. It begins the planned **B1 → C → B1 → C** fresh-persistence comparison, documented in [RFD0005](../../../docs/rfds/RFD0005-write-path-experiment.md#matched-c-comparison-trial-order-and-first-control).

Acknowledged facts: **95,400 / 85,500 / 12,780 / 3,572**. Acknowledged facts/s: **1,139.03 / 441.63 / 68.95 / 9.69**. All planned calls were attempted; admitted-write and restart audits passed, with no additional unacknowledged commits. **None completed full delivery.** This control is neither a C result nor evidence of promotion. Compact final evidence is retained; the historical B1 run does not replace the planned second nearby control.

## C pooled ledgers: first repeat

[C repeat 1 final](2026-10-11T21-25-46-207Z-39cf9027/final.json) identifies `2772a54` / `C-pooled-coordinator-ledgers`; [interpretation](../../../docs/rfds/RFD0005-write-path-experiment.md#c-repeat-1-mixed-partial-delivery-result-no-promotion).

Acknowledged facts: **92,100 / 84,200 / 21,070 / 13,410**. Acknowledged facts/s: **983.55 / 432.01 / 139.67 / 44.43**. Relative to nearby B1 control 1: **−13.65% / −2.18% / +102.56% / +358.35%**. All planned calls and admitted-write/restart audits passed; no additional unacknowledged commits or unresolved ledger decisions were found. **All four loads remained incomplete, so C cannot be promoted.** Both repeats are now retained below. Mixed acknowledged rates on incomplete local loads are not successful-load throughput or cloud performance wins; B1 remains the experimental incumbent.

## C comparison: second nearby B1 control

[Control 2 final](2026-10-11T21-44-24-640Z-05e4566c/final.json) identifies `3a8c849`; both Worker bundle digests exactly match control 1. Acknowledged facts: **96,200 / 86,140 / 10,250 / 3,630**. Acknowledged facts/s: **1,297.79 / 474.49 / 50.45 / 10.00**. Every planned call was attempted; admitted-write/restart audits passed without extra unacknowledged commits. All four loads remained incomplete. The identical-bundle controls show local variability, especially at high concurrency; see [RFD0005](../../../docs/rfds/RFD0005-write-path-experiment.md#matched-c-comparison-second-b1-control).

## C pooled ledgers: second repeat and decision

[Repeat 2 final](2026-10-11T22-04-33-078Z-9cf5a858/final.json) identifies `4010c8f`; both Worker bundles exactly match C repeat 1. Acknowledged facts: **92,700 / 87,160 / 20,460 / 14,088**. Acknowledged facts/s: **1,090.08 / 470.69 / 117.43 / 47.42**. Rate changes against nearby B1 control 2: **−16.00% / −0.80% / +132.76% / +374.45%**. Every planned call was attempted; admitted-write/restart audits passed with no additional unacknowledged commits or unresolved decisions.

**C evaluation complete; C is not promoted.** Neither repeat delivered all 100k facts in any scenario. Keep the mixed partial-delivery results and all four fresh-persistence finals, rather than treating high-concurrency acknowledged-rate gains as successful-load throughput wins. [Decision and limitations](../../../docs/rfds/RFD0005-write-path-experiment.md#c-repeat-2-and-promotion-decision): B1 remains the incumbent and is D's base. A is restored as default outside explicit tests/trials.

## D comparison: first nearby B1 control

[Control 1 final](2026-10-11T22-49-05-774Z-35078d69/final.json) identifies `a5c70a3`; both Worker bundles match the earlier B1 controls. It begins the fresh **B1 → D → B1 → D** comparison. Acknowledged facts: **96,900 / 85,130 / 13,120 / 5,146**. Acknowledged facts/s: **1,347.34 / 435.10 / 89.12 / 15.57**. Every planned call was attempted; admitted-write/restart audits passed without extra unacknowledged commits. All four loads remained incomplete. See [RFD0005](../../../docs/rfds/RFD0005-write-path-experiment.md#matched-d-comparison-first-b1-control); this is not a D result or promotion.

## D entity conflicts: first repeat

[Repeat 1 final](2026-10-11T23-07-35-051Z-bfaf2f2a/final.json) identifies `7efbcbd` / `D-narrower-conflict-locks`. Acknowledged facts: **100,000 / 100,000 / 99,580 / 49,384**. Acknowledged facts/s: **1,532.62 / 541.70 / 473.26 / 167.07**. All planned calls and admitted-write/restart audits passed, with no extra unacknowledged commits, leaked entity locks or unresolved decisions.

The first two scenarios completed their full input; the last two did not. **D is not promoted:** the mandatory all-four delivery gate fails in this repeat. High-concurrency acknowledged-rate changes cannot turn incomplete delivery into a successful-load win; tail latency and transport failures remain material. [Qualified comparison](../../../docs/rfds/RFD0005-write-path-experiment.md#d-repeat-1-full-delivery-in-two-cases-no-promotion). The second repeat and decision are retained below.

## D comparison: second nearby B1 control

[Control 2 final](2026-10-11T23-29-04-964Z-7ec0666d/final.json) identifies `09fbb45`; both Worker bundles exactly match D's first B1 control. Acknowledged facts: **96,900 / 86,830 / 12,800 / 5,018**. Acknowledged facts/s: **1,573.40 / 488.93 / 86.06 / 15.23**. Every planned call was attempted; admitted-write/restart audits passed without extra unacknowledged commits. All four loads remained incomplete. [Control details](../../../docs/rfds/RFD0005-write-path-experiment.md#matched-d-comparison-second-b1-control).

## D entity conflicts: second repeat and decision

[Repeat 2 final](2026-10-11T23-46-28-059Z-71e7d580/final.json) identifies `60e42b9`; both Worker bundles exactly match repeat 1. Acknowledged facts: **100,000 / 100,000 / 99,930 / 53,758**. Acknowledged facts/s: **1,636.56 / 636.93 / 600.07 / 183.07**. Every planned call was attempted; admitted-write/restart audits passed without extra unacknowledged commits, leaked entity locks or unresolved decisions.

**D evaluation complete; D is not promoted.** Both repeats completed the medium/small workloads, but neither completed the other two. Preserve the large partial-delivery improvement alongside the higher high-concurrency/saturation caller p95 and remaining transport failures. [Decision and limitations](../../../docs/rfds/RFD0005-write-path-experiment.md#d-repeat-2-and-promotion-decision): the all-four delivery gate fails, so E starts from B1. A remains the default outside explicit trials.

## E comparison: first nearby B1 control

[Control 1 final](2026-10-12T00-36-54-973Z-94051e91/final.json) identifies `d6c085f`. Acknowledged facts: **97,200 / 85,370 / 12,930 / 5,104**. Acknowledged facts/s: **1,553.12 / 463.31 / 88.46 / 15.37**. All planned calls and admitted-write/restart audits passed; no extra unknown commits were reconciled. All loads remained incomplete. [RFD details](../../../docs/rfds/RFD0005-write-path-experiment.md#matched-e-comparison-first-b1-control). This begins B1 → E → B1 → E, not an E result or promotion.

## E atomic leaf authority: first repeat

[Repeat 1 final](2026-10-12T00-54-16-107Z-34414cc8/final.json) identifies `ed69538`. Acknowledged facts: **97,100 / 86,810 / 13,150 / 4,892**. Acknowledged facts/s: **1,420.95 / 492.29 / 90.24 / 14.57**. Every planned call and admitted-write/atomic-membership/restart audit passed; no extra unknown commits were reconciled. All workloads were incomplete. **No promotion:** mixed partial acknowledged rates do not satisfy the all-four delivery gate. [Qualified first pair](../../../docs/rfds/RFD0005-write-path-experiment.md#e-repeat-1-incomplete-delivery-mixed-admitted-rates). The second repeat and decision are retained below.

## E comparison: second nearby B1 control

[Control 2 final](2026-10-12T01-12-49-018Z-a98c4096/final.json) identifies `47cf04d`; both Worker bundles exactly match control 1. Acknowledged facts: **96,800 / 85,910 / 12,560 / 4,688**. Acknowledged facts/s: **1,505.24 / 460.14 / 77.59 / 14.56**. All planned calls and admitted-write/restart audits passed; no extra unknown commits were reconciled. All loads remained incomplete. [Control details](../../../docs/rfds/RFD0005-write-path-experiment.md#matched-e-comparison-second-b1-control).

## E atomic authority: second repeat and decision

[Repeat 2 final](2026-10-12T01-31-18-399Z-482b2d6f/final.json) identifies `7cf5b67`; both Worker bundles exactly match repeat 1. Acknowledged facts: **97,100 / 86,920 / 12,810 / 4,672**. Acknowledged facts/s: **1,543.08 / 490.86 / 83.81 / 14.26**. Every planned call and admitted-write/atomic-membership/restart audit passed; no extra unknown commits were reconciled and no decisions remained unresolved.

**E evaluation complete; no promotion.** All four workloads were incomplete in both repeats. Small/high partial acknowledged rates improved in both pairs, medium direction differed, and saturation rates/delivery fell. Preserve tail latency and transport failures alongside rates; this is not successful-load throughput. [Qualified decision](../../../docs/rfds/RFD0005-write-path-experiment.md#e-repeat-2-and-promotion-decision). F starts from B1; A remains default outside explicit trials.

## F comparison: first nearby B1 control

[Control 1 final](2026-10-12T02-15-00-285Z-e24a464c/final.json) identifies `428e540`. Acknowledged facts: **97,000 / 85,520 / 12,860 / 5,272**. Acknowledged facts/s: **1,329.45 / 441.91 / 82.93 / 15.67**. All planned calls and admitted-write/restart audits passed; no extra unknown commits were reconciled. All loads remained incomplete. [Control details](../../../docs/rfds/RFD0005-write-path-experiment.md#matched-f-comparison-first-b1-control). Begins B1 → F → B1 → F; not an F result or promotion.

## F provisional planning: first repeat

[Repeat 1 final](2026-10-12T02-33-52-343Z-a00ec2c3/final.json) identifies `cfcb98c`. Acknowledged facts: **98,300 / 85,940 / 37,010 / 10,552**. Acknowledged facts/s: **1,528.58 / 477.35 / 145.60 / 30.75**. Every planned call and admitted-write/restart audit passed; no extra unknown commits were reconciled or decisions remained unresolved. All workloads were incomplete. **No promotion:** all rates/partial delivery increased vs nearby B1, but small/high/saturation p95 and high/saturation transport failures were higher. [Qualified first pair](../../../docs/rfds/RFD0005-write-path-experiment.md#f-repeat-1-greater-partial-delivery-no-promotion). The second repeat and decision are retained below.

## F comparison: second nearby B1 control

[Control 2 final](2026-10-12T02-54-15-303Z-ba9568e6/final.json) identifies `f8ed048`; both Worker bundles match control 1. Acknowledged facts: **96,900 / 86,270 / 13,000 / 5,060**. Acknowledged facts/s: **1,555.90 / 481.49 / 87.49 / 15.23**. All planned calls and admitted-write/restart audits passed; no extra unknown commits were reconciled. All loads remained incomplete. [Control details](../../../docs/rfds/RFD0005-write-path-experiment.md#matched-f-comparison-second-b1-control).

## F provisional planning: second repeat and decision

[Repeat 2 final](2026-10-12T03-11-29-100Z-2fd794c1/final.json) identifies `7529e1f`; both Worker bundles exactly match repeat 1. Acknowledged facts: **98,300 / 86,340 / 37,150 / 10,722**. Acknowledged facts/s: **1,617.19 / 508.01 / 149.97 / 32.19**. All planned calls and admitted-write/restart audits passed; no extra unknown commits were reconciled or decisions remained unresolved.

**F evaluation complete; no promotion.** All four workloads were incomplete in both repeats despite repeatably higher partial acknowledged rates/delivery and fewer busy responses. Medium p95 fell, small/high p95 rose, saturation p95 direction differed; high/saturation transport failures increased in both pairs. [Qualified decision](../../../docs/rfds/RFD0005-write-path-experiment.md#f-repeat-2-and-promotion-decision). B1 stays incumbent and A remains default; independent C–F evaluations are complete, not successful-load or cloud certification.

## Final C–F comparison

**All four independent evaluations are complete. No candidate qualifies for promotion.** Each started from B1 and has two unchanged fresh matrices plus two nearby B1 controls. All 16 finals / 64 scenario loads passed admitted-write persistence/index/transaction and restart audits, attempted every planned call, and reconciled zero extra unknown commits. Corpus/reference/settings, application bundle and packaged client are identical across the comparison; all B1 bundles and each candidate's repeated bundles match.

Acknowledged facts out of 100k, repeat 1 / repeat 2:

| Candidate | 100 × 10 | 10 × 100 | 10 × 1,000 | 2 × 10,000 | Full cases / 8 |
| --- | ---: | ---: | ---: | ---: | ---: |
| C | 92,100 / 92,700 | 84,200 / 87,160 | 21,070 / 20,460 | 13,410 / 14,088 | 0 |
| D | **100,000 / 100,000** | **100,000 / 100,000** | 99,580 / 99,930 | 49,384 / 53,758 | 4 |
| E | 97,100 / 97,100 | 86,810 / 86,920 | 13,150 / 12,810 | 4,892 / 4,672 | 0 |
| F | 98,300 / 98,300 | 85,940 / 86,340 | 37,010 / 37,150 | 10,552 / 10,722 | 0 |

The gate requires **8/8 full cases** per candidate, not the best admitted rate or a near-100% high-concurrency load. D's stronger delivery signal and F's repeatable partial-rate gains remain useful evidence, not winners. Preserve each pair's latency, retries/transport and delivery tradeoffs; no successful-load or cloud ranking follows. B1 stays experimental incumbent; A is restored as default. Sources, controlled tests, historical A/B1 finals, corpus cache and final identities remain; only authorized completed-run intermediates/logs were removed after final retention. No push/deployment/publication/1M/default cutover occurred.

[Authoritative final comparison, source/input identities and limitations](../../../docs/rfds/RFD0005-write-path-experiment.md#final-cf-comparison-and-retained-incumbent). G is now separately confirmed after C–F, not part of this completed evaluation. Its amended goal permits experimental promotion on repeatable delivery/rate gains in all four scenarios in both pairs, subject to correctness and mixed-tradeoff judgment; full-delivery certification remains distinct. G's 34 controlled / 56 controlled-plus-shared tests and package/typecheck/seven harness gates pass. Its independent source/protocol and subsequent measured results are in RFD0005.

## G: accepted experimental incumbent with documented tradeoffs

Fresh sequence (source selections `60972a1` → `e435551` → `99558d5` → `241c5ec`, G corrected gate `f02ddeb`):

- [B1 control 1](./2026-10-12T13-55-23-715Z-4bd7e0b8/final.json)
- [G repeat 1](./2026-10-12T14-18-45-346Z-612f8f61/final.json)
- [B1 control 2](./2026-10-12T14-37-48-924Z-f60c2d09/final.json)
- [Unchanged G repeat 2](./2026-10-12T14-58-03-344Z-04075d57/final.json)

| Frozen scenario | G acknowledged/persisted facts, repeat 1 / 2 (of 100k) | Rate gains against paired B1 controls |
| --- | --- | --- |
| 100 × 10 | 100,000 / 100,000 | +28.2% / +42.4% |
| 10 × 100 | 100,000 / 100,000 | +36.2% / +22.8% |
| 10 × 1,000 | 99,980 / 100,000 | +737.0% / +847.6% |
| 2 × 10,000 | 66,908 / 67,910 | +1,994.5% / +2,352.7% |

All 284,000 planned logical calls across 16 cases were attempted; hot/restart audits pass with persisted=acknowledged, zero extra unacknowledged commits reconciled and no unresolved decisions/owner-ticket anomalies. Both controls and both G bundles/source maps repeat unchanged; corpus, client, application, retry/transport/runtime identities are frozen. Only **5/8 G cases** fully delivered, controls **0/8**. These are paired partial-delivery/rate comparisons, **not full-delivery, equal-success throughput or cloud certification**.

**The user accepted G's experimental promotion** after the comparative numerical gate passed, acknowledging the tradeoffs: high logical p95 worsened +66.6% / +33.2% and transport failures grew from 36 / 0 to 6,219 / 5,342; saturation p95 rose +0.6% / +4.7%; small repeat 2 added 49 transport failures. Busy/retries/unknown calls fell markedly. Attempt percentile mixtures and full per-scenario counts, physical pooled-ledger accounting and limitations are in the [authoritative G results](../../../docs/rfds/RFD0005-write-path-experiment.md#g-two-repeat-local-results-and-accepted-experimental-promotion) and linked finals. The accepted experimental lineage is **B1 → G**; follow-up candidates derive independently from G. A remains default. Further independent improvements/full-delivery proof are still required.

Compact finals and identities are retained; authorized completed intermediates/logs are removed only afterward. Corpus cache and earlier results/implementations stay intact. No retrospective raw replay claim or cloud/default cutover.

## H: rejected, G retained

Fresh sequence: [G control 1](./2026-10-12T16-02-44-816Z-da078bbe/final.json) → [H repeat 1](./2026-10-12T16-20-12-241Z-306ba82f/final.json) → [G control 2](./2026-10-12T16-39-08-772Z-ca5946c1/final.json) → [unchanged H repeat 2](./2026-10-12T16-57-09-584Z-23d64f9e/final.json). H protocol/gate `c595ec0` / `e86c0f6`: 47 controlled / 69 controlled-plus-shared tests, package/typechecks/seven harness gates pass.

| Frozen scenario | H acknowledged and durable facts, repeat 1 / 2 (of 100k) | Rate change against paired G |
| --- | --- | --- |
| 100 × 10 | 100,000 / 100,000 | +47.0% / **−17.3%** |
| 10 × 100 | 100,000 / 100,000 | **−14.6%** / +12.9% |
| 10 × 1,000 | 99,990 / 99,990 | +9.5% / +15.0% |
| 2 × 10,000 | 67,350 / 65,954 | +8.5% / +21.8% |

All 284,000 planned calls / sixteen loads were attempted; frozen source/bundle/input/client/application/runtime/transport settings repeat, and hot/restart integrity audits pass with no missing acknowledged facts/partial/unexplained transactions or unresolved decisions/owner anomalies. **G control 1 saturation reconciles eight additional caller-unknown commits / sixteen facts** (64,110 total persisted, **64,094 acknowledged**), not caller delivery; all other cases reconcile zero. This is distinct from the earlier G cohort's zero extra commits.

**No H promotion:** small pair 1 and medium pair 2 rates regress; high pair 2 ties incomplete delivery, which does not qualify. Both H and its controls fully deliver only **4/8** cases. Saturation/high partial gains and verified route reuse do not override the comparative/full-delivery gates. [Full paired retries/busy/transport/latency/reconciliation decision](../../../docs/rfds/RFD0005-write-path-experiment.md#h-repeated-local-result-reject-promotion-retain-g). Preserve losing H; subsequent independent candidates start from **G**, not H. A remains default; the improvement goal continues, with no cloud/default/resource/workload expansion.

## I: rejected, G retained

Fresh sequence: [G control 1](./2026-10-12T17-46-35-909Z-6221fd41/final.json) → [I repeat 1](./2026-10-12T18-03-20-639Z-f2425527/final.json) → [G control 2](./2026-10-12T18-22-57-878Z-438edf9c/final.json) → [unchanged I repeat 2](./2026-10-12T18-46-40-827Z-2da50008/final.json). I protocol/gate `ae13692` / `40e4c21`: **44 selected controlled / 66 with shared tests**, package/typechecks and seven harness gates pass. I independently removes G's post-publication inline finalization notice in favor of prearmed, indexed, fair 100/six exact-owner proof maintenance. It does not remove any application/publication/release prerequisite.

| Frozen scenario | I acknowledged facts, repeat 1 / 2 (of 100k) | Rate change against paired G |
| --- | --- | --- |
| 100 × 10 | 100,000 / 100,000 | **−22.78% / −5.30%** |
| 10 × 100 | 100,000 / 100,000 | **−21.38%** / +50.02% |
| 10 × 1,000 | 97,810 / 99,950 | **−23.87%** / +56.04% |
| 2 × 10,000 | 49,912 / 57,700 | **−35.86%** / +77.52% |

All 284,000 planned calls / sixteen loads were attempted, frozen identities/settings repeat, and hot/restart integrity audits pass with no missing acknowledged facts, partial/unexplained transactions or unresolved decisions/owner anomalies. **I repeat 1 high/saturation reconcile 59 / 227 additional caller-unknown complete commits (590 / 454 facts); G control 2 high/saturation reconcile 42 / 74 (420 / 148 facts)**. All other twelve cases reconcile zero. These extra persisted facts are not caller acknowledgment and are not in the table's delivery counts.

**No I promotion:** pair 1 regresses throughout, medium rate regresses in both; pair 2's partial benefits do not meet the all-scenario/two-pair rule. Only **4/8 I cases** fully deliver, paired controls **5/8**. [Authoritative complete result/latency/transport/reconciliation decision](../../../docs/rfds/RFD0005-write-path-experiment.md#i-matched-comparison-and-rejection). Preserve I and every final; accepted lineage stays **B1 → G**. A is restored outside trials. Subsequent independent candidates derive from unchanged G, not I/H. Rejection is not a blocker or goal completion; workload/limits/transport and cloud/default authorization remain unchanged.

## J: rejected, G retained

Fresh sequence: [G control 1](./2026-10-12T19-20-49-498Z-a9268621/final.json) → [J repeat 1](./2026-10-12T19-36-44-908Z-6b7f9504/final.json) → [G control 2](./2026-10-12T19-54-26-081Z-98948c8e/final.json) → [unchanged J repeat 2](./2026-10-12T20-11-53-774Z-0e85b4ab/final.json). J protocol/gate `41f70ed` / `ee05bd4`: **42 controlled / 64 with shared tests**, package/typechecks/seven harness gates pass. J skips only one-leaf provisional capacity hints while retaining actual fenced admission and the existing 5GB projected split trigger/8GB accounted limit. All distributed preflight/decision/publication/cleanup behavior stays G.

| Frozen scenario | J acknowledged facts, repeat 1 / 2 (of 100k) | Rate change against paired G |
| --- | --- | --- |
| 100 × 10 | 100,000 / 100,000 | **−44.53%** / +2.72% |
| 10 × 100 | 100,000 / 100,000 | **−31.37% / −10.33%** |
| 10 × 1,000 | 99,940 / 98,570 | +0.60% / **−11.34%** |
| 2 × 10,000 | 65,598 / 62,454 | **−16.27%** / +45.13% |

All 284,000 planned calls / sixteen loads were attempted; frozen identities/settings repeat, with passing hot/restart integrity audits and no missing acknowledged facts, partial/unexplained commits or unresolved decisions/owner anomalies. Additional complete caller-unknown commits reconcile in **J1 saturation 1 / 2 facts; G2 saturation 380 / 760; J2 high 37 / 370; J2 saturation 46 / 92**. All other twelve cases reconcile zero. Extra persisted facts are not caller acknowledgment or delivery credit.

**J is rejected:** high delivery is lower in both pairs, small rates regress in both, and other directions are mixed. J and its controls fully acknowledged only **4/8 cases** each. [Authoritative latency/transport/reconciliation decision](../../../docs/rfds/RFD0005-write-path-experiment.md#j-matched-comparison-and-rejection). Preserve J and all finals. **B1 → G** remains accepted lineage, A is restored as default, and the improvement goal continues independently from G without workload/limit/transport/cloud/default expansion.

## K: rejected, G retained

Fresh sequence: [G control 1](./2026-10-12T20-41-33-371Z-7d64f1bc/final.json) → [K repeat 1](./2026-10-12T20-58-06-706Z-5547e1d9/final.json) → [G control 2](./2026-10-12T21-15-00-080Z-104f91bf/final.json) → [unchanged K repeat 2](./2026-10-12T21-30-10-978Z-1c67692c/final.json). K protocol/gate `1c06c8d` / `64f3111`: **48 controlled / 70 with shared tests**, package/typechecks/seven harness gates pass. Only call-local entity hash reuse and routing with an already-derived key change; all G entry/hash/range/ordering/identity/decision/admission/publication/query/cleanup checks remain.

| Frozen scenario | K acknowledged facts, repeat 1 / 2 (of 100k) | Rate change against paired G |
| --- | --- | --- |
| 100 × 10 | 100,000 / 100,000 | **−26.22%** / +8.95% |
| 10 × 100 | 100,000 / 100,000 | +12.97% / +3.54% |
| 10 × 1,000 | 99,890 / 100,000 | **−3.46%** / +0.42% |
| 2 × 10,000 | 68,650 / 70,734 | **−0.085% / −0.0075%** |

All 284,000 planned calls / sixteen loads were attempted; frozen identities/settings repeat and hot/restart integrity audits pass. Persisted=acknowledged in every case, **zero extra unknown commits reconciled**, no partial/missing/unexplained outcomes or unresolved decisions/owner anomalies. These zero extras apply to this cohort only.

**K is rejected:** pair 1 medium/high regress; saturation rates do not improve, even where receipt counts rise. Do not round tiny negative deltas into gains. Both candidate and nearby controls fully deliver only **5/8 cases**, not full certification. [Authoritative latency/transport/decision](../../../docs/rfds/RFD0005-write-path-experiment.md#k-matched-comparison-and-rejection). Preserve K and every final; G remains accepted incumbent (**B1 → G**), A is restored as default. Continue independently from G with the same limits/workload/transport and no cloud/default cutover.
