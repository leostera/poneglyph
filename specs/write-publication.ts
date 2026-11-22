// A committed write becomes visible to queries all at once, across every owner it touches.
//
// The ledger drives a transaction whose decision is already durable: it takes each owner's
// publication gate in owner order (the tree hands back the owner's next revision), applies the
// facts on every participant shard at that revision, finishes each owner, merges all the
// revisions into the facade's safe vector in one SQLite transaction, releases the gates, and only
// then answers. A query captures the facade's vector and scans every shard at it, so it sees a
// transaction on all of its owners or on none, and sees every write answered before it began.
//
// Two owners (A and B) and three transactions: T0 touches both, T1 only A, T2 only B. Planning,
// entity reservations, prepare, abort, splits, read leases and history pruning are left out: they
// do not decide what a query sees here. The facade's safe-vector merge is modelled as a per-owner
// maximum; the code refuses a regression instead, which the gates keep from happening.
import { atMost, budget, crash, defineActor, defineCall, defineGroup, defineMessage, defineProperty, defineRule, defineScenario, defineSpec, defineZone, failed, input, lose, oneOf, recordOf, listOf, type Ctx, type Source, type WorldView } from "@tsmodel/tsmodel";

const faults = budget("faults", 1);

type Owner = "A" | "B";
type Tx = "T0" | "T1" | "T2";
const OWNERS: readonly Owner[] = ["A", "B"]; // also the order gates are taken in
const TXS: readonly Tx[] = ["T0", "T1", "T2"];
const PARTICIPANTS: Record<Tx, readonly Owner[]> = { T0: ["A", "B"], T1: ["A"], T2: ["B"] };

const OwnerId = oneOf("A", "B");
const TxId = oneOf("T0", "T1", "T2");

// --- Rules -------------------------------------------------------------------------------------

const publicationGates = defineRule("publicationGates", {
  description: "An owner hands out its next revision only to the one transaction holding its publication gate, released after the safe vector is published.",
});
const answerAfterPublication = defineRule("answerAfterPublication", {
  description: "The ledger answers a write only after the facade's safe vector includes it.",
});

// --- Messages ----------------------------------------------------------------------------------

const Transact = defineMessage("Transact", { tx: TxId }, { name: "transact", over: "https" });
const Receipt = defineMessage("Receipt", { tx: TxId }, { name: "write committed", over: "https", tone: "reply" });

const Gate = defineCall("Gate", { tx: TxId, owner: OwnerId }, { name: "_tree-gate", over: "DO fetch" });
const GateGranted = defineMessage("GateGranted", { tx: TxId, owner: OwnerId, seq: Number }, { name: "gate and revision", tone: "reply" });
const GateBusy = defineMessage("GateBusy", { tx: TxId, owner: OwnerId }, { name: "423: gate held", tone: "refused" });
const GateRefused = defineMessage("GateRefused", { tx: TxId, owner: OwnerId }, { name: "409: reservation already published", tone: "refused" });
const Commit = defineCall("Commit", { tx: TxId, owner: OwnerId, seq: Number }, { name: "_commit", over: "DO fetch" });
const Committed = defineMessage("Committed", { tx: TxId, owner: OwnerId }, { name: "facts applied", tone: "reply" });
const Finish = defineCall("Finish", { tx: TxId, owner: OwnerId, seq: Number }, { name: "_tree-finish", over: "DO fetch" });
const Finished = defineMessage("Finished", { tx: TxId, owner: OwnerId }, { name: "owner published", tone: "reply" });
const PublishVector = defineCall("PublishVector", { tx: TxId, seqs: recordOf(Number) }, { name: "_publish-vector", over: "DO fetch" });
const VectorPublished = defineMessage("VectorPublished", { tx: TxId }, { name: "safe vector advanced", tone: "reply" });
const ReleaseGate = defineCall("ReleaseGate", { tx: TxId, owner: OwnerId }, { name: "_tree-release-gate", over: "DO fetch" });
const GateReleased = defineMessage("GateReleased", { tx: TxId, owner: OwnerId }, { name: "gate released", tone: "reply" });

const AcquireCut = defineMessage("AcquireCut", {}, { name: "query read cut", over: "DO fetch" });
const CutIs = defineMessage("CutIs", { A: Number, B: Number }, { name: "safe vector", tone: "reply" });
const Scan = defineMessage("Scan", { owner: OwnerId, seq: Number }, { name: "_scan at the cut", over: "DO fetch" });
const Scanned = defineMessage("Scanned", { owner: OwnerId, txs: listOf(TxId) }, { name: "rows at the cut", tone: "reply" });

// --- Zones -------------------------------------------------------------------------------------

const edge = defineZone({ name: "Poneglyph Worker", description: "transactions in, queries planned and joined" });
const control = defineZone({ name: "Graph control", description: "transaction ledger and safe vector" });
const owners = defineZone({ name: "Owner roots", description: "publication gates and revisions", place: { arrange: "row" } });
const leaves = defineZone({ name: "Shards", description: "facts, versioned by revision", place: { arrange: "row" } });

// --- The Worker: writes in, queries out --------------------------------------------------------

type Query = { phase: "idle" | "cutting" | "scanning" | "done"; answeredBefore: Set<Tx>; cut: Record<Owner, number>; seen: Record<Owner, Tx[] | null> };

export const Worker = defineActor({
  name: "Poneglyph Worker",
  description: "Sends transactions to the ledger and runs Datalog queries over one read cut.",
  zone: edge,
  singleton: true,
  initialState: () => ({
    submitted: new Set<Tx>(),
    answered: new Set<Tx>(),
    query: { phase: "idle", answeredBefore: new Set(), cut: { A: 0, B: 0 }, seen: { A: null, B: null } } as Query,
  }),
  display: {
    icon: "cloud",
    status: (s) => (s.query.phase === "scanning" || s.query.phase === "cutting" ? "querying" : `${s.answered.size}/${s.submitted.size} write(s) answered`),
    mood: (s) => (s.answered.size < s.submitted.size || s.query.phase === "scanning" ? "busy" : "ok"),
    rows: (s) => [
      ...[...s.submitted].map((tx) => ({ group: "writes", label: tx, detail: `${PARTICIPANTS[tx].join("+")} · ${s.answered.has(tx) ? "answered" : "waiting"}`, mood: s.answered.has(tx) ? ("ok" as const) : ("busy" as const) })),
      ...(s.query.phase === "idle" ? [] : [{ group: "query", label: `cut A${s.query.cut.A} B${s.query.cut.B}`, detail: OWNERS.map((o) => `${o}: ${s.query.seen[o]?.join(",") || (s.query.seen[o] ? "∅" : "…")}`).join("  "), mood: s.query.phase === "done" ? ("ok" as const) : ("busy" as const) }]),
    ],
  },
  actions: {
    write: {
      with: [atMost(2)],
      label: "Write",
      description: "Sends a transaction to the graph's ledger.",
      inputs: { tx: input(TxId, { examples: (w): Tx[] => TXS.filter((tx) => !w.the(Worker).state.submitted.has(tx)) }) },
      sources: ["packages/poneglyph/src/client.ts#HttpGraphClient.transact"],
      sends: [Transact],
      run(s, { tx }, ctx) {
        if (s.submitted.has(tx)) return;
        s.submitted.add(tx);
        ctx.send(ctx.the(Ledger), Transact, { tx });
      },
    },
    query: {
      with: [atMost(1)],
      label: "Query",
      description: "Asks the facade for a read cut, then scans every shard at it.",
      when: (s) => s.query.phase === "idle",
      sources: ["packages/poneglyph/src/client.ts#HttpGraphClient.query", "packages/poneglyph/src/storage/coordinator-facade.ts#GraphCoordinatorDO.acquireWorkerQueryCut"],
      sends: [AcquireCut],
      run(s, _inputs, ctx) {
        s.query = { phase: "cutting", answeredBefore: new Set(s.answered), cut: { A: 0, B: 0 }, seen: { A: null, B: null } };
        ctx.send(ctx.the(Facade), AcquireCut, {});
      },
    },
  },
  transitions: {
    receipt: {
      on: Receipt,
      description: "The write is answered.",
      sources: ["packages/poneglyph/src/client.ts#HttpGraphClient.transact"],
      say: (_s, msg) => `${msg.tx} answered`,
      run: (s, msg) => void s.answered.add(msg.tx),
    },
    cutIs: {
      on: CutIs,
      description: "Scans each shard at the cut's revision for its owner.",
      sources: ["packages/poneglyph/src/storage/coordinator-facade.ts#GraphCoordinatorDO.evaluateQuery"],
      sends: [Scan],
      run(s, msg, ctx) {
        s.query.phase = "scanning";
        s.query.cut = { A: msg.A, B: msg.B };
        ctx.send(ctx.the(ShardA), Scan, { owner: "A", seq: msg.A });
        ctx.send(ctx.the(ShardB), Scan, { owner: "B", seq: msg.B });
      },
    },
    scanned: {
      on: Scanned,
      description: "Joins a shard's rows; the query is done once every shard has answered.",
      sources: ["packages/poneglyph/src/storage/coordinator-facade.ts#GraphCoordinatorDO.evaluateQuery"],
      say: (s) => (s.query.phase === "done" ? `Query done: A sees ${s.query.seen.A?.join(",") || "nothing"}, B sees ${s.query.seen.B?.join(",") || "nothing"}` : "One shard answered"),
      run(s, msg) {
        s.query.seen[msg.owner] = [...msg.txs].sort();
        if (OWNERS.every((o) => s.query.seen[o] !== null)) s.query.phase = "done";
      },
    },
  },
});

// --- The ledger: drives each transaction to its answer -----------------------------------------

type TxState = {
  seq: Partial<Record<Owner, number>>;
  applied: Set<Owner>;
  finished: Set<Owner>;
  vector: boolean;
  released: Set<Owner>;
  answered: boolean;
};
type LedgerState = { txs: Partial<Record<Tx, TxState>>; inFlight: Set<string> };
type Next =
  | { kind: "gate" | "commit" | "finish" | "release"; tx: Tx; owner: Owner; key: string }
  | { kind: "vector" | "answer"; tx: Tx; key: string };

const callKey = (tx: Tx, stage: string, owner?: Owner) => `${tx}:${stage}${owner ? `:${owner}` : ""}`;
const busy = (s: LedgerState, tx: Tx) => [...s.inFlight].some((key) => key.startsWith(`${tx}:`));

// What the ledger's durable phase says to do next for one transaction, as `advance` in the code:
// gates in owner order, every participant's commit at once, each owner's finish, the vector,
// the gates' release, the answer. Each call is idempotent, so a retry after a crash or a lost
// reply sends the same call again.
function nextFor(s: LedgerState, tx: Tx): Next | null {
  const t = s.txs[tx];
  if (!t || (t.answered && t.released.size === PARTICIPANTS[tx].length)) return null;
  const parts = PARTICIPANTS[tx];
  const sequential = (kind: "gate" | "finish" | "release", owner: Owner): Next | null => (busy(s, tx) ? null : { kind, tx, owner, key: callKey(tx, kind, owner) });
  const gate = parts.find((o) => t.seq[o] === undefined);
  if (gate) return sequential("gate", gate);
  const commit = parts.find((o) => !t.applied.has(o) && !s.inFlight.has(callKey(tx, "commit", o)));
  if (commit) return { kind: "commit", tx, owner: commit, key: callKey(tx, "commit", commit) };
  if (t.applied.size < parts.length) return null; // commits in flight
  const finish = parts.find((o) => !t.finished.has(o));
  if (finish) return sequential("finish", finish);
  if (!answerAfterPublication.on && !t.answered) return { kind: "answer", tx, key: callKey(tx, "answer") };
  if (!t.vector) return busy(s, tx) ? null : { kind: "vector", tx, key: callKey(tx, "vector") };
  const release = parts.find((o) => !t.released.has(o));
  if (release) return sequential("release", release);
  if (!t.answered) return { kind: "answer", tx, key: callKey(tx, "answer") };
  return null;
}
const done = (s: LedgerState, key: string) => void s.inFlight.delete(key);

// Each transaction is driven by its own pooled ledger object, so each advances on its own.
function advance(tx: Tx) {
  return {
    description: `Sends the next call ${tx}'s phase asks for.`,
    when: (s: LedgerState) => nextFor(s, tx) !== null,
    sources: ["packages/poneglyph/src/storage/transaction.ts#DistributedTransaction.advance"] as Source[],
    sends: [Gate, Commit, Finish, PublishVector, ReleaseGate, Receipt],
    say: (s: LedgerState) => (s.txs[tx]?.answered ? `Answered ${tx}` : `${tx}: ${[...s.inFlight].filter((key) => key.startsWith(`${tx}:`)).join(", ")}`),
    run(s: LedgerState, _: unknown, ctx: Ctx) {
      const next = nextFor(s, tx)!;
      const t = s.txs[tx]!;
      if (next.kind === "answer") {
        t.answered = true;
        return ctx.send(ctx.the(Worker), Receipt, { tx });
      }
      s.inFlight.add(next.key);
      switch (next.kind) {
        case "gate": return ctx.send(next.owner === "A" ? ctx.the(TreeA) : ctx.the(TreeB), Gate, { tx, owner: next.owner });
        case "commit": return ctx.send(next.owner === "A" ? ctx.the(ShardA) : ctx.the(ShardB), Commit, { tx, owner: next.owner, seq: t.seq[next.owner]! });
        case "finish": return ctx.send(next.owner === "A" ? ctx.the(TreeA) : ctx.the(TreeB), Finish, { tx, owner: next.owner, seq: t.seq[next.owner]! });
        case "release": return ctx.send(next.owner === "A" ? ctx.the(TreeA) : ctx.the(TreeB), ReleaseGate, { tx, owner: next.owner });
        case "vector": return ctx.send(ctx.the(Facade), PublishVector, { tx, seqs: t.seq as Record<string, number> });
      }
    },
  };
}

export const Ledger = defineActor({
  name: "GraphLedgerDO",
  description: "Holds each transaction's durable phase and drives it, retrying from that phase after a crash or a failed call.",
  zone: control,
  singleton: true,
  initialState: (): LedgerState => ({ txs: {}, inFlight: new Set() }),
  display: {
    icon: "database",
    status: (s) => `${Object.values(s.txs).filter((t) => t && !t.answered).length} transaction(s) in progress`,
    mood: (s) => (Object.values(s.txs).some((t) => t && !t.answered) ? "busy" : "ok"),
    rows: (s) =>
      TXS.flatMap((tx) => {
        const t = s.txs[tx];
        if (!t) return [];
        const step = t.answered ? "answered" : t.vector ? "releasing gates" : t.finished.size ? "finishing owners" : t.applied.size ? "applying" : "taking gates";
        return [{ group: "transactions", label: tx, detail: `${step} · revisions ${PARTICIPANTS[tx].map((o) => `${o}${t.seq[o] ?? "?"}`).join(" ")}`, mood: t.answered ? ("ok" as const) : ("busy" as const) }];
      }),
  },
  transitions: {
    transact: {
      on: Transact,
      description: "Records the committed transaction; from here on it can only finish.",
      sources: ["packages/poneglyph/src/storage/ledger.ts#TransactionLedger.executeBatch"],
      run(s, msg) {
        s.txs[msg.tx] ??= { seq: {}, applied: new Set(), finished: new Set(), vector: false, released: new Set(), answered: false };
      },
    },
    advanceT0: advance("T0"),
    advanceT1: advance("T1"),
    advanceT2: advance("T2"),
    gateGranted: {
      on: GateGranted,
      description: "Stores the owner's revision in the plan before taking the next gate.",
      sources: ["packages/poneglyph/src/storage/transaction.ts#DistributedTransaction.acquirePublicationGates"],
      run(s, msg) {
        s.txs[msg.tx]!.seq[msg.owner] ??= msg.seq;
        done(s, callKey(msg.tx, "gate", msg.owner));
      },
    },
    gateBusy: {
      on: GateBusy,
      description: "Another transaction holds the gate: tries again.",
      sources: ["packages/poneglyph/src/storage/transaction.ts#DistributedTransaction.acquirePublicationGates"],
      run: (s, msg) => done(s, callKey(msg.tx, "gate", msg.owner)),
    },
    gateRefused: {
      on: GateRefused,
      description: "A stale gate call for a published transaction: the plan already has its revision.",
      sources: ["packages/poneglyph/src/storage/transaction.ts#DistributedTransaction.acquirePublicationGates"],
      run: (s, msg) => done(s, callKey(msg.tx, "gate", msg.owner)),
    },
    committed: {
      on: Committed,
      description: "A participant has applied the facts.",
      sources: ["packages/poneglyph/src/storage/transaction.ts#DistributedTransaction.applyParticipants"],
      run(s, msg) {
        s.txs[msg.tx]!.applied.add(msg.owner);
        done(s, callKey(msg.tx, "commit", msg.owner));
      },
    },
    finished: {
      on: Finished,
      description: "An owner has published the transaction's revision.",
      sources: ["packages/poneglyph/src/storage/transaction.ts#DistributedTransaction.publish"],
      run(s, msg) {
        s.txs[msg.tx]!.finished.add(msg.owner);
        done(s, callKey(msg.tx, "finish", msg.owner));
      },
    },
    vectorPublished: {
      on: VectorPublished,
      description: "The facade's safe vector includes every revision of the transaction.",
      sources: ["packages/poneglyph/src/storage/transaction.ts#DistributedTransaction.publishSafeVector"],
      run(s, msg) {
        s.txs[msg.tx]!.vector = true;
        done(s, callKey(msg.tx, "vector"));
      },
    },
    gateReleased: {
      on: GateReleased,
      description: "An owner's gate is free for the next transaction.",
      sources: ["packages/poneglyph/src/storage/transaction.ts#DistributedTransaction.releasePublicationGates"],
      run(s, msg) {
        s.txs[msg.tx]!.released.add(msg.owner);
        done(s, callKey(msg.tx, "release", msg.owner));
      },
    },
    gateFailed: { on: failed(Gate), description: "The call failed: the phase is retried.", sources: ["packages/poneglyph/src/storage/ledger.ts#TransactionLedger.alarm"], run: (s, f) => done(s, callKey(f.payload.tx, "gate", f.payload.owner)) },
    commitFailed: { on: failed(Commit), description: "The call failed: the phase is retried.", sources: ["packages/poneglyph/src/storage/ledger.ts#TransactionLedger.alarm"], run: (s, f) => done(s, callKey(f.payload.tx, "commit", f.payload.owner)) },
    finishFailed: { on: failed(Finish), description: "The call failed: the phase is retried.", sources: ["packages/poneglyph/src/storage/ledger.ts#TransactionLedger.alarm"], run: (s, f) => done(s, callKey(f.payload.tx, "finish", f.payload.owner)) },
    vectorFailed: { on: failed(PublishVector), description: "The call failed: the phase is retried.", sources: ["packages/poneglyph/src/storage/ledger.ts#TransactionLedger.alarm"], run: (s, f) => done(s, callKey(f.payload.tx, "vector")) },
    releaseFailed: { on: failed(ReleaseGate), description: "The call failed: the phase is retried.", sources: ["packages/poneglyph/src/storage/ledger.ts#TransactionLedger.alarm"], run: (s, f) => done(s, callKey(f.payload.tx, "release", f.payload.owner)) },
    gateGrantedLost: lose(GateGranted, { fails: Gate, spend: faults }),
    gateBusyLost: lose(GateBusy, { fails: Gate, spend: faults }),
    committedLost: lose(Committed, { fails: Commit, spend: faults }),
    finishedLost: lose(Finished, { fails: Finish, spend: faults }),
    vectorPublishedLost: lose(VectorPublished, { fails: PublishVector, spend: faults }),
    gateReleasedLost: lose(GateReleased, { fails: ReleaseGate, spend: faults }),
    crash: crash({ keeps: ["txs"], spend: faults }),
  },
});

// --- The facade: the graph's safe vector -------------------------------------------------------

export const Facade = defineActor({
  name: "GraphCoordinatorDO",
  description: "Keeps the safe vector, one revision per owner, that every query reads at.",
  zone: control,
  singleton: true,
  initialState: () => ({ vector: { A: 0, B: 0 } as Record<Owner, number>, published: new Set<Tx>() }),
  display: {
    icon: "shield",
    status: (s) => `safe vector A${s.vector.A} B${s.vector.B}`,
    rows: (s) => [...s.published].map((tx) => ({ group: "published", label: tx, mood: "ok" as const })),
  },
  transitions: {
    publishVector: {
      on: PublishVector,
      description: "Merges every revision of the transaction into the safe vector in one SQLite transaction.",
      sources: ["packages/poneglyph/src/storage/coordinator-facade.ts#GraphCoordinatorDO.publishSafeVector"],
      sends: [VectorPublished],
      say: (s, msg) => `${msg.tx} published: safe vector A${s.vector.A} B${s.vector.B}`,
      run(s, msg, ctx) {
        for (const o of OWNERS) {
          const seq = msg.seqs[o];
          if (seq !== undefined) s.vector[o] = Math.max(s.vector[o], seq);
        }
        s.published.add(msg.tx);
        ctx.reply(VectorPublished, { tx: msg.tx });
      },
    },
    acquireCut: {
      on: AcquireCut,
      description: "Answers the query with the safe vector as it is now.",
      sources: ["packages/poneglyph/src/storage/coordinator-facade.ts#GraphCoordinatorDO.cachedSafeVector"],
      sends: [CutIs],
      run: (s, _msg, ctx) => ctx.reply(CutIs, { ...s.vector }),
    },
    publishVectorLost: lose(PublishVector, { spend: faults }),
  },
});

// --- Owner roots: publication gates ------------------------------------------------------------

type TreeState = { visible: number; gate: { tx: Tx; seq: number } | null; published: Set<Tx>; tickets: Partial<Record<Tx, number>>; nextTicket: number };

function tree(owner: Owner) {
  return defineActor({
    name: `GraphTreeDO ${owner}`,
    description: `Owner root ${owner}: its visible revision and the publication gate.`,
    zone: owners,
    singleton: true,
    place: { order: owner === "A" ? 0 : 1 },
    initialState: (): TreeState => ({ visible: 0, gate: null, published: new Set(), tickets: {}, nextTicket: 0 }),
    display: {
      icon: "key",
      status: (s) => `visible ${s.visible}${s.gate ? ` · gate: ${s.gate.tx} at ${s.gate.seq}` : ""}`,
      mood: (s) => (s.gate ? "busy" : "ok"),
    },
    transitions: {
      gate: {
        on: Gate,
        description: "Gives the transaction the gate and the owner's next revision; refuses while another holds it, or once this one is published.",
        sources: ["packages/poneglyph/src/storage/coordinator.ts#GraphTreeDO.treeControl", "packages/poneglyph/src/storage/owner-writes.ts#OwnerWrites.acquirePublicationGate"],
        sends: [GateGranted, GateBusy, GateRefused],
        run(s, msg, ctx) {
          // A late or repeated call for a transaction this owner already published finds its
          // reservation complete, not preparing.
          if (s.published.has(msg.tx)) return ctx.reply(GateRefused, { tx: msg.tx, owner: owner });
          if (!publicationGates.on) {
            // Without gates: a revision per transaction from a counter, whoever else is publishing.
            const seq = (s.tickets[msg.tx] ??= ++s.nextTicket);
            return ctx.reply(GateGranted, { tx: msg.tx, owner: owner, seq });
          }
          if (s.gate && s.gate.tx !== msg.tx) return ctx.reply(GateBusy, { tx: msg.tx, owner: owner });
          s.gate ??= { tx: msg.tx, seq: s.visible + 1 };
          ctx.reply(GateGranted, { tx: msg.tx, owner: owner, seq: s.gate.seq });
        },
      },
      finish: {
        on: Finish,
        description: "Makes the transaction's revision the owner's visible one.",
        sources: ["packages/poneglyph/src/storage/owner-writes.ts#OwnerWrites.publish"],
        sends: [Finished],
        run(s, msg, ctx) {
          s.visible = Math.max(s.visible, msg.seq);
          s.published.add(msg.tx);
          ctx.reply(Finished, { tx: msg.tx, owner: owner });
        },
      },
      releaseGate: {
        on: ReleaseGate,
        description: "Frees the gate if this transaction holds it.",
        sources: ["packages/poneglyph/src/storage/owner-writes.ts#OwnerWrites.releasePublicationGate"],
        sends: [GateReleased],
        run(s, msg, ctx) {
          if (s.gate?.tx === msg.tx) s.gate = null;
          ctx.reply(GateReleased, { tx: msg.tx, owner: owner });
        },
      },
      gateLost: lose(Gate, { spend: faults }),
      finishLost: lose(Finish, { spend: faults }),
      releaseGateLost: lose(ReleaseGate, { spend: faults }),
    },
  });
}
export const TreeA = tree("A");
export const TreeB = tree("B");

// --- Shards: facts versioned by revision -------------------------------------------------------

type ShardState = { facts: Partial<Record<Tx, number>>; conflicts: number };

function shard(owner: Owner) {
  return defineActor({
    name: `GraphShardDO ${owner}`,
    description: `The leaf under owner ${owner}: facts tagged with the revision they were committed at.`,
    zone: leaves,
    singleton: true,
    place: { order: owner === "A" ? 0 : 1 },
    initialState: (): ShardState => ({ facts: {}, conflicts: 0 }),
    display: {
      icon: "database",
      status: (s) => `${Object.keys(s.facts).length} transaction(s) applied`,
      rows: (s) => TXS.filter((tx) => s.facts[tx] !== undefined).map((tx) => ({ label: tx, detail: `revision ${s.facts[tx]}`, owner: undefined })),
    },
    transitions: {
      commit: {
        on: Commit,
        description: "Applies the transaction's facts at its revision; a retry finds them applied.",
        sources: ["packages/poneglyph/src/storage/shard.ts#GraphShardDO.commit", "packages/poneglyph/src/storage/shard.ts#GraphShardDO.applyParticipantBatch"],
        sends: [Committed],
        run(s, msg, ctx) {
          const at = s.facts[msg.tx];
          if (at === undefined) s.facts[msg.tx] = msg.seq;
          else if (at !== msg.seq) s.conflicts += 1;
          ctx.reply(Committed, { tx: msg.tx, owner: owner });
        },
      },
      scan: {
        on: Scan,
        description: "Returns the rows committed at or below the cut's revision.",
        sources: ["packages/poneglyph/src/storage/shard.ts#GraphShardDO.scan"],
        sends: [Scanned],
        run: (s, msg, ctx) => ctx.reply(Scanned, { owner: owner, txs: TXS.filter((tx) => s.facts[tx] !== undefined && s.facts[tx]! <= msg.seq) }),
      },
      commitLost: lose(Commit, { spend: faults }),
    },
  });
}
export const ShardA = shard("A");
export const ShardB = shard("B");

// --- Properties --------------------------------------------------------------------------------

type W = WorldView;
const shardOf = (w: W, o: Owner) => (o === "A" ? w.the(ShardA) : w.the(ShardB)).state;

const queryIsAtomic = defineProperty("queryIsAtomic", {
  description: "A query sees a transaction on every owner it touches, or on none.",
  needs: [publicationGates],
  always: (w) => {
    const q = w.the(Worker).state.query;
    if (q.phase !== "done") return true;
    return TXS.every((tx) => {
      const seenOn = PARTICIPANTS[tx].filter((o) => q.seen[o]!.includes(tx)).length;
      return seenOn === 0 || seenOn === PARTICIPANTS[tx].length;
    });
  },
});
const answeredWritesAreSeen = defineProperty("answeredWritesAreSeen", {
  description: "A query sees every write answered before it began.",
  needs: [answerAfterPublication],
  always: (w) => {
    const q = w.the(Worker).state.query;
    return q.phase !== "done" || [...q.answeredBefore].every((tx) => PARTICIPANTS[tx].every((o) => q.seen[o]!.includes(tx)));
  },
});
const safeVectorIsClosed = defineProperty("safeVectorIsClosed", {
  description: "Every applied revision at or below the safe vector belongs to a transaction published in full.",
  needs: [publicationGates],
  always: (w) => {
    const f = w.the(Facade).state;
    return TXS.every((tx) =>
      PARTICIPANTS[tx].every((o) => {
        const at = shardOf(w, o).facts[tx];
        return at === undefined || at > f.vector[o] || f.published.has(tx);
      }),
    );
  },
});
const factsAppliedOnce = defineProperty("factsAppliedOnce", {
  description: "A retried commit never applies a transaction at a second revision.",
  always: (w) => OWNERS.every((o) => shardOf(w, o).conflicts === 0),
});
const safeVectorOnlyGrows = defineProperty("safeVectorOnlyGrows", {
  description: "The safe vector never goes back.",
  everyStep: (before, after) => OWNERS.every((o) => after.the(Facade).state.vector[o] >= before.the(Facade).state.vector[o]),
});
const writesAreAnswered = defineProperty("writesAreAnswered", {
  description: "Every write sent is answered.",
  leadsTo: {
    whenever: (w) => w.the(Worker).state.submitted.size > w.the(Worker).state.answered.size,
    then: (w) => w.the(Worker).state.submitted.size === w.the(Worker).state.answered.size,
  },
});
const independentOwnersPublishTogether = defineProperty("independentOwnersPublishTogether", {
  description: "Transactions on different owners hold their gates at the same time.",
  reachable: (w) => w.the(TreeA).state.gate?.tx === "T1" && w.the(TreeB).state.gate?.tx === "T2",
});
const queryDuringCrossOwnerWrite = defineProperty("queryDuringCrossOwnerWrite", {
  description: "A query can finish while a write across both owners is applied but not yet published.",
  reachable: (w) => w.the(Worker).state.query.phase === "done" && w.the(ShardA).state.facts.T0 !== undefined && w.the(ShardB).state.facts.T0 !== undefined && !w.the(Facade).state.published.has("T0"),
});
const everythingAnswered = defineProperty("everythingAnswered", {
  description: "Two writes can be answered and seen by a query.",
  reachable: (w) => w.the(Worker).state.answered.size === 2 && w.the(Worker).state.query.phase === "done" && [...w.the(Worker).state.answered].every((tx) => PARTICIPANTS[tx].every((o) => w.the(Worker).state.query.seen[o]!.includes(tx))),
});

// --- Scenarios ---------------------------------------------------------------------------------

const sharedOwner = defineScenario("Two writes share an owner", {
  description: "T0 (A and B) and T1 (A) race for owner A's gate: one waits for the other, and the query sees both.",
  run(s) {
    const worker = s.the(Worker);
    s.act(worker, "write", { tx: "T0" });
    s.act(worker, "write", { tx: "T1" });
    s.settle();
    s.act(worker, "query");
    s.settle();
  },
});
const midWrite = defineScenario("A query while a write is half published", {
  description: "T0 is applied on both shards but the safe vector does not include it yet: the query sees it on neither.",
  run(s) {
    const worker = s.the(Worker);
    s.act(worker, "write", { tx: "T0" });
    s.settle({ until: (w) => w.the(ShardA).state.facts.T0 !== undefined && w.the(ShardB).state.facts.T0 !== undefined });
    s.act(worker, "query");
    s.settle();
  },
});
const disjoint = defineScenario("Writes on different owners", {
  description: "T1 (A) and T2 (B) take their gates at the same time and publish independently.",
  run(s) {
    const worker = s.the(Worker);
    s.act(worker, "write", { tx: "T1" });
    s.act(worker, "write", { tx: "T2" });
    s.settle();
  },
});
const ledgerRestarts = defineScenario("The ledger restarts mid-publication", {
  description: "The ledger crashes after T0's commits; its alarm resumes from the stored phase with the same revisions.",
  run(s) {
    const worker = s.the(Worker);
    s.act(worker, "write", { tx: "T0" });
    s.settle({ until: (w) => w.the(Ledger).state.txs.T0?.applied.size === 2 });
    s.step(s.the(Ledger), "crash");
    s.settle();
    s.act(worker, "query");
    s.settle();
  },
});

export default defineSpec({
  name: "Write publication",
  description: "How a committed write becomes visible to queries on every owner at once: publication gates, owner revisions and the facade's safe vector.",
  actors: [Worker, Ledger, Facade, TreeA, TreeB, ShardA, ShardB],
  groups: [
    defineGroup({ name: "Owner roots", actors: [TreeA, TreeB], icon: "key", collapsed: false }),
    defineGroup({ name: "Shards", actors: [ShardA, ShardB], icon: "database", collapsed: false }),
  ],
  properties: [queryIsAtomic, answeredWritesAreSeen, safeVectorIsClosed, factsAppliedOnce, safeVectorOnlyGrows, writesAreAnswered, independentOwnersPublishTogether, queryDuringCrossOwnerWrite, everythingAnswered],
  scenarios: [sharedOwner, midWrite, disjoint, ledgerRestarts],
  finalState: {
    description: "Every write sent is answered and nothing is in flight.",
    when: (w) => w.quiet && w.the(Worker).state.submitted.size === w.the(Worker).state.answered.size,
  },
});
