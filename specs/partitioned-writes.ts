// A write (`transact`, which earlier RFDs call stateFacts) is one entry in one partition's log.
// Queries read R2 at a watermark and add the caller's own writes that the watermark does not cover
// yet. RFD0008; none of it is built, so no step has sources.
//
// The Worker hashes the call's client request token to one of the graph's partitions and forwards
// the call. The partition stamps it with its current epoch and the next offset, stores it, and
// answers with its key: (epoch, partition, offset). Keys put every transaction of the graph in one
// order. A partition closes an epoch when its clock moves past it (every 50 ms in the design) and
// never stamps a closed epoch again; closing it sends the epoch's entries to the indexer. Once
// every partition has closed epoch e, the indexer writes e to R2 and moves the manifest's
// watermark to e, then tells the partitions, which delete their copies once a few minutes (the
// client request token window) have passed too. Until then a retry with the same token gets the
// original key; after, it is a new write. A query reads R2 at the watermark, then asks the
// partitions for the writes its caller's read-your-writes token names above it; the SDK keeps
// that token. A fact is active when its last write in key order asserts it: retracting an
// inactive fact does nothing.
//
// Two partitions (P1, P2) and one fact (x), which each write toggles. The Worker only forwards
// writes, so clients call the partition directly. One indexer stands for the index shards; each
// runs this protocol over its own key range. Compaction of R2 segments, partition resizes and the
// change feed are left out and get their own specs.
import { atMost, budget, crash, defineActor, defineCall, defineGroup, defineMessage, defineProperty, defineRule, defineScenario, defineSpec, defineZone, failed, input, listOf, lose, oneOf, type Ctx, type WorldView } from "@tsmodel/tsmodel";

const faults = budget("faults", 1);

type Part = "P1" | "P2";
type Op = "assert" | "retract";
type Key = { epoch: number; partition: Part; offset: number };
type Entry = { tx: string; client: string; op: Op; key: Key };

const PARTS: readonly Part[] = ["P1", "P2"]; // also their order inside one epoch
const LAST_EPOCH = 2; // the partitions close epochs 1 and 2 here
const NOTHING: Key = { epoch: 0, partition: "P1", offset: -1 }; // below every key

const PartId = oneOf("P1", "P2");
const OpS = oneOf("assert", "retract");
const KeyS = { epoch: Number, partition: PartId, offset: Number };
const EntryS = { tx: String, client: String, op: OpS, key: KeyS };

function before(a: Key, b: Key): boolean {
  if (a.epoch !== b.epoch) return a.epoch < b.epoch;
  if (a.partition !== b.partition) return PARTS.indexOf(a.partition) < PARTS.indexOf(b.partition);
  return a.offset < b.offset;
}
function later(a: Key, b: Key): Key {
  return before(a, b) ? b : a;
}
/** Whether x is active after these writes: the last one in key order decides. */
function active(entries: readonly Entry[]): boolean {
  const last = entries.reduce<Entry | null>((top, e) => (top === null || before(top.key, e.key) ? e : top), null);
  return last?.op === "assert";
}
function showKey(k: Key): string {
  return `${k.epoch}.${k.partition}.${k.offset}`;
}

// --- Rules -------------------------------------------------------------------------------------

const dependentWritesAfter = defineRule("dependentWritesAfter", {
  description: "A write carries the highest epoch its caller has seen, and the partition stamps it in a later epoch.",
});
const closedEpochsStayClosed = defineRule("closedEpochsStayClosed", {
  description: "A partition stores the highest epoch it has reported closed and never stamps a write at or below it, even after a restart on a machine whose clock is behind.",
});
const appendsAreIdempotent = defineRule("appendsAreIdempotent", {
  description: "A partition answers a retry whose client request token is in a row it still holds with that row's key, instead of storing the write again. It looks tokens up in memory, rebuilt from those rows after a restart.",
});
const trimmedTailsRestartReads = defineRule("trimmedTailsRestartReads", {
  description: "A partition answers a tail read with the epoch it has deleted rows up to; a query whose watermark is below it reads R2 again.",
});

// --- Messages ----------------------------------------------------------------------------------

const Append = defineCall("Append", { tx: String, client: String, op: OpS, after: Number }, { name: "POST transactions", over: "https, then DO fetch" });
const Appended = defineMessage("Appended", { tx: String, key: KeyS }, { name: "stored, with its key", tone: "reply" });

const Query = defineMessage("Query", { client: String, token: listOf(KeyS) }, { name: "query, with the token", over: "https" });
const Answer = defineMessage("Answer", { watermark: Number, txs: listOf(String), overlaid: Number, x: Boolean }, { name: "rows", tone: "reply" });
const ReadSnapshot = defineMessage("ReadSnapshot", { client: String, attempt: Number }, { name: "GET manifest and segments", over: "R2" });
const Snapshot = defineMessage("Snapshot", { client: String, attempt: Number, watermark: Number, entries: listOf(EntryS) }, { name: "segments at the watermark", tone: "reply" });
const ReadTail = defineMessage("ReadTail", { client: String, attempt: Number, offsets: listOf(Number) }, { name: "the token's writes", over: "DO fetch" });
const Tail = defineMessage("Tail", { client: String, attempt: Number, partition: PartId, entries: listOf(EntryS), floor: Number }, { name: "writes, and how far it has deleted", tone: "reply" });

const Closed = defineMessage("Closed", { partition: PartId, epoch: Number, entries: listOf(EntryS) }, { name: "closed epoch", over: "DO fetch" });
const PutEpoch = defineMessage("PutEpoch", { epoch: Number, entries: listOf(EntryS) }, { name: "PUT segment, then manifest", over: "R2" });
const EpochStored = defineMessage("EpochStored", { epoch: Number }, { name: "watermark moved", tone: "reply" });
const Watermark = defineMessage("Watermark", { upTo: Number }, { name: "watermark moved", over: "DO fetch" });

// --- Zones -------------------------------------------------------------------------------------

const apps = defineZone({ name: "Applications", description: "the Poneglyph SDK keeps the token" });
const edge = defineZone({ name: "Poneglyph Worker", description: "routes writes, runs queries" });
const logs = defineZone({ name: "Partitions", description: "one log per partition", place: { arrange: "row" } });
const index = defineZone({ name: "Index", description: "immutable segments in R2" });

// --- Partitions ---------------------------------------------------------------------------------

function partition(name: Part) {
  /** The partition's current epoch, as it would recompute it after a restart. */
  const current = (s: { epoch: number; closed: number; log: Entry[] }): number =>
    Math.max(s.epoch, ...s.log.map((e) => e.key.epoch), closedEpochsStayClosed.on ? s.closed + 1 : 1);
  return defineActor({
    name,
    description: "A Durable Object holding one partition's recent log; one SQLite commit stores a whole transaction.",
    zone: logs,
    singleton: true,
    initialState: () => ({
      epoch: 1, // from the clock: a restart may land on a machine whose clock is behind
      closed: 0, // the last epoch it closed and sent to the indexer
      next: 0,
      log: [] as Entry[], // its rows: not yet indexed, or younger than the token window
      indexed: 0, // the watermark it last heard
      floor: 0, // epochs up to here are deleted from the log
    }),
    display: {
      icon: "queue",
      status: (s) => `epoch ${current(s)} · ${s.log.filter((e) => e.key.epoch > s.indexed).length} unindexed of ${s.log.length}`,
      mood: (s) => (s.log.some((e) => e.key.epoch > s.indexed) ? "busy" : "ok"),
      rows: (s) => s.log.map((e) => ({ label: `${e.tx}: ${e.op} x`, detail: showKey(e.key), owner: e.client })),
    },
    transitions: {
      tick: {
        description: "The clock moves on: closes the current epoch and sends its entries to the indexer.",
        when: (s) => current(s) <= LAST_EPOCH,
        sends: [Closed],
        say: (s) => `Closed epoch ${s.closed}`,
        run(s, _, ctx) {
          const epoch = current(s);
          s.epoch = epoch + 1;
          s.closed = epoch;
          ctx.send(ctx.the(Indexer), Closed, { partition: name, epoch, entries: s.log.filter((e) => e.key.epoch === epoch) });
        },
      },
      append: {
        on: Append,
        description: "Stamps the write with the current epoch and the next offset, and stores it.",
        sends: [Appended],
        say: (s, msg) => `${msg.tx} stored at ${showKey(s.log.findLast((e) => e.tx === msg.tx)?.key ?? NOTHING)}`,
        run(s, msg, ctx) {
          const prior = s.log.find((e) => e.tx === msg.tx);
          if (appendsAreIdempotent.on && prior) return ctx.reply(Appended, { tx: msg.tx, key: prior.key }, "Token still held: the same key.");
          const epoch = Math.max(current(s), dependentWritesAfter.on ? msg.after + 1 : 0);
          const key: Key = { epoch, partition: name, offset: s.next++ };
          s.epoch = epoch;
          s.log.push({ tx: msg.tx, client: msg.client, op: msg.op, key });
          ctx.reply(Appended, { tx: msg.tx, key });
        },
      },
      watermark: {
        on: Watermark,
        description: "Learns that the index holds every epoch up to the watermark.",
        run(s, msg) {
          s.indexed = Math.max(s.indexed, msg.upTo);
        },
      },
      forget: {
        description: "The token window passes (a few minutes): deletes the rows the index holds.",
        after: "5 minutes",
        when: (s) => s.log.some((e) => e.key.epoch <= s.indexed),
        say: (s) => `Deleted rows up to epoch ${s.floor}`,
        run(s) {
          s.floor = s.indexed;
          s.log = s.log.filter((e) => e.key.epoch > s.floor);
        },
      },
      readTail: {
        on: ReadTail,
        description: "Returns the token's writes it still holds, and how far it has trimmed.",
        sends: [Tail],
        run(s, msg, ctx) {
          const entries = s.log.filter((e) => msg.offsets.includes(e.key.offset));
          ctx.reply(Tail, { client: msg.client, attempt: msg.attempt, partition: name, entries, floor: trimmedTailsRestartReads.on ? s.floor : 0 });
        },
      },
      crash: crash({ keeps: ["closed", "next", "log", "indexed", "floor"], spend: faults }),
    },
  });
}

export const P1 = partition("P1");
export const P2 = partition("P2");
const actorOf = (p: Part) => (p === "P1" ? P1 : P2);

// --- R2 ------------------------------------------------------------------------------------------

export const R2 = defineActor({
  name: "R2 index",
  description: "Immutable segments of indexed entries, and the manifest that names them and the watermark.",
  zone: index,
  singleton: true,
  initialState: () => ({ watermark: 0, segments: [] as Entry[] }),
  display: {
    icon: "storage",
    status: (s) => `watermark ${s.watermark} · ${s.segments.length} indexed`,
    rows: (s) => s.segments.map((e) => ({ label: `${e.tx}: ${e.op} x`, detail: showKey(e.key), owner: e.client })),
  },
  transitions: {
    readSnapshot: {
      on: ReadSnapshot,
      description: "Serves the manifest and the segments it names.",
      sends: [Snapshot],
      run(s, msg, ctx) {
        ctx.reply(Snapshot, { client: msg.client, attempt: msg.attempt, watermark: s.watermark, entries: s.segments.filter((e) => e.key.epoch <= s.watermark) });
      },
    },
    putEpoch: {
      on: PutEpoch,
      description: "Stores the epoch's segment, then the manifest naming it with the new watermark.",
      sends: [EpochStored],
      run(s, msg, ctx) {
        s.segments.push(...msg.entries);
        s.watermark = Math.max(s.watermark, msg.epoch);
        ctx.reply(EpochStored, { epoch: msg.epoch });
      },
    },
  },
});

// --- Indexer -------------------------------------------------------------------------------------

export const Indexer = defineActor({
  name: "Indexer",
  description: "Moves the watermark: writes each epoch every partition has closed to R2, then trims the partitions.",
  zone: index,
  singleton: true,
  initialState: () => ({ watermark: 0, writing: false, closed: {} as Record<string, Partial<Record<Part, Entry[]>>> }),
  display: {
    icon: "pipeline",
    status: (s) => (s.writing ? `writing epoch ${s.watermark + 1}` : `indexed to ${s.watermark}`),
    mood: (s) => (s.writing ? "busy" : "ok"),
  },
  transitions: {
    closed: {
      on: Closed,
      description: "Collects a partition's closed epoch; once every partition has closed the next one, writes it to R2.",
      sends: [PutEpoch],
      run(s, msg, ctx) {
        if (msg.epoch <= s.watermark) return;
        (s.closed[msg.epoch] ??= {})[msg.partition] = msg.entries;
        next(s, ctx);
      },
    },
    epochStored: {
      on: EpochStored,
      description: "The watermark moved: tells the partitions.",
      sends: [Watermark, PutEpoch],
      run(s, msg, ctx) {
        s.watermark = msg.epoch;
        s.writing = false;
        delete s.closed[msg.epoch];
        for (const p of PARTS) ctx.send(ctx.the(actorOf(p)), Watermark, { upTo: msg.epoch });
        next(s, ctx);
      },
    },
  },
});

/** Writes the next epoch to R2 once every partition has closed it. */
function next(s: { watermark: number; writing: boolean; closed: Record<string, Partial<Record<Part, Entry[]>>> }, ctx: Ctx) {
  const epoch = s.watermark + 1, got = s.closed[epoch];
  if (s.writing || !got || !PARTS.every((p) => got[p] !== undefined)) return;
  s.writing = true;
  ctx.send(ctx.the(R2), PutEpoch, { epoch, entries: PARTS.flatMap((p) => got[p]!) });
}

// --- The Worker: queries -------------------------------------------------------------------------

type Running = { token: Key[]; attempt: number; watermark: number; entries: Entry[]; waiting: Part[] };

export const Worker = defineActor({
  name: "Poneglyph Worker",
  description: "Answers a query from R2 at the watermark, plus the caller's writes its token names above it.",
  zone: edge,
  singleton: true,
  initialState: () => ({ queries: {} as Record<string, Running> }),
  display: {
    icon: "cloud",
    status: (s) => `${Object.keys(s.queries).length} query(ies) running`,
    mood: (s) => (Object.keys(s.queries).length ? "busy" : "ok"),
  },
  transitions: {
    query: {
      on: Query,
      description: "Reads R2 first.",
      sends: [ReadSnapshot],
      run(s, msg, ctx) {
        s.queries[msg.client] = { token: msg.token, attempt: 0, watermark: 0, entries: [], waiting: [] };
        ctx.send(ctx.the(R2), ReadSnapshot, { client: msg.client, attempt: 0 });
      },
    },
    snapshot: {
      on: Snapshot,
      description: "Asks each partition the token names above the watermark for those writes.",
      sends: [ReadTail, Answer],
      run(s, msg, ctx) {
        const q = s.queries[msg.client];
        if (!q || q.attempt !== msg.attempt) return;
        q.watermark = msg.watermark;
        q.entries = msg.entries;
        const above = q.token.filter((k) => k.epoch > msg.watermark);
        q.waiting = PARTS.filter((p) => above.some((k) => k.partition === p));
        for (const p of q.waiting) {
          ctx.send(ctx.the(actorOf(p)), ReadTail, { client: msg.client, attempt: q.attempt, offsets: above.filter((k) => k.partition === p).map((k) => k.offset) });
        }
        if (q.waiting.length === 0) answer(s, msg.client, ctx);
      },
    },
    tail: {
      on: Tail,
      description: "Adds the caller's writes; reads R2 again when the partition has deleted rows past the watermark.",
      sends: [ReadSnapshot, Answer],
      run(s, msg, ctx) {
        const q = s.queries[msg.client];
        if (!q || q.attempt !== msg.attempt || !q.waiting.includes(msg.partition)) return;
        if (msg.floor > q.watermark) {
          q.attempt++;
          q.waiting = [];
          ctx.note(`${msg.partition} deleted rows up to ${msg.floor}, above watermark ${q.watermark}: reads R2 again`);
          return ctx.send(ctx.the(R2), ReadSnapshot, { client: msg.client, attempt: q.attempt });
        }
        q.entries.push(...msg.entries);
        q.waiting = q.waiting.filter((p) => p !== msg.partition);
        if (q.waiting.length === 0) answer(s, msg.client, ctx);
      },
    },
  },
});

function answer(s: { queries: Record<string, Running> }, client: string, ctx: Ctx) {
  const q = s.queries[client]!;
  delete s.queries[client];
  ctx.send({ id: client }, Answer, {
    watermark: q.watermark,
    txs: [...q.entries].sort((a, b) => (before(a.key, b.key) ? -1 : 1)).map((e) => e.tx),
    overlaid: q.entries.filter((e) => e.key.epoch > q.watermark).length,
    x: active(q.entries),
  });
}

// --- Clients -------------------------------------------------------------------------------------

type Pending = { tx: string; partition: Part; op: Op; sawWatermark: number; sawKey: Key };
type Acked = { tx: string; key: Key; sawWatermark: number; sawKey: Key };
type Read = { watermark: number; txs: string[]; overlaid: number; x: boolean; expected: string[] };

export const Client = defineActor({
  name: "Client",
  description: "An application calling transact and query through the Poneglyph SDK.",
  zone: apps,
  symmetric: true,
  initialState: () => ({
    writes: 0,
    pending: null as Pending | null,
    acked: [] as Acked[],
    token: [] as Key[], // keys of its writes the last watermark it read does not cover
    watermark: 0, // the highest watermark it has read at
    asking: null as string[] | null, // the writes acknowledged when the query was sent
    read: null as Read | null, // its last answer
  }),
  display: {
    icon: "code",
    names: ["Alice", "Bob"],
    status: (s) => (s.pending ? `writing ${s.pending.tx}` : s.asking ? "querying" : `${s.acked.length} written · token ${s.token.map(showKey).join(" ") || "empty"}`),
    mood: (s) => (s.pending || s.asking ? "busy" : "ok"),
    rows: (s) => (s.read ? [{ label: `read at watermark ${s.read.watermark}`, detail: `x ${s.read.x ? "active" : "inactive"} · ${s.read.txs.join(", ") || "nothing"}`, mood: s.read.expected.every((tx) => s.read!.txs.includes(tx)) ? ("ok" as const) : ("bad" as const) }] : []),
  },
  actions: {
    transact: {
      with: [atMost(2)],
      label: "Toggle x",
      description: "Asserts x, or retracts it if its last write asserted it, in one transaction whose client request token hashes to a partition.",
      inputs: { partition: input(PartId, { examples: ["P1", "P2"] }) },
      when: (s) => s.pending === null && s.asking === null,
      sends: [Append],
      run(s, { partition }, ctx) {
        const sawKey = s.acked.reduce((top, a) => later(top, a.key), NOTHING);
        const op: Op = s.writes % 2 === 0 ? "assert" : "retract";
        s.pending = { tx: `${ctx.id}.${++s.writes}`, partition, op, sawWatermark: s.watermark, sawKey };
        send(s.pending, ctx);
      },
    },
    query: {
      with: [atMost(1)],
      label: "Query x",
      description: "Queries with the read-your-writes token.",
      when: (s) => s.pending === null && s.asking === null,
      sends: [Query],
      run(s, _, ctx) {
        s.asking = s.acked.map((a) => a.tx);
        ctx.send(ctx.the(Worker), Query, { client: ctx.id, token: s.token });
      },
    },
  },
  transitions: {
    appended: {
      on: Appended,
      description: "The write is stored: its key joins the token.",
      run(s, msg) {
        const p = s.pending;
        if (!p || p.tx !== msg.tx) return;
        s.acked.push({ tx: p.tx, key: msg.key, sawWatermark: p.sawWatermark, sawKey: p.sawKey });
        s.token.push(msg.key);
        s.pending = null;
      },
    },
    appendFailed: {
      on: failed(Append),
      description: "No answer: the caller retries with the same client request token, which hashes to the same partition.",
      sends: [Append],
      run(s, _f, ctx) {
        if (s.pending) send(s.pending, ctx);
      },
    },
    answered: {
      on: Answer,
      description: "Reads the rows; drops from the token the writes the watermark now covers.",
      run(s, msg) {
        s.read = { ...msg, expected: s.asking ?? [] };
        s.asking = null;
        s.watermark = Math.max(s.watermark, msg.watermark);
        s.token = s.token.filter((k) => k.epoch > s.watermark);
      },
    },
    appendedLost: lose(Appended, { fails: Append, spend: faults }),
  },
});

function send(p: Pending, ctx: Ctx) {
  const after = Math.max(p.sawWatermark, p.sawKey.epoch);
  ctx.send(ctx.the(actorOf(p.partition)), Append, { tx: p.tx, client: ctx.id, op: p.op, after });
}

// --- Properties ----------------------------------------------------------------------------------

/** Every write that exists anywhere: in R2, or still in its partition's log. */
function written(w: WorldView): Entry[] {
  return [...w.the(R2).state.segments, ...w.the(P1).state.log, ...w.the(P2).state.log];
}
const reads = (w: WorldView) => w.all(Client).flatMap((c) => (c.state.read ? [c.state.read] : []));

const readYourWrites = defineProperty("readYourWrites", {
  description: "A query includes every write its caller had acknowledged when it asked.",
  always: (w) => reads(w).every((r) => r.expected.every((tx) => r.txs.includes(tx))),
  needs: [trimmedTailsRestartReads, closedEpochsStayClosed],
});
const watermarksAreFinal = defineProperty("watermarksAreFinal", {
  description: "A query includes every write stamped at or below its watermark, even one stamped after it answered.",
  always: (w) => {
    const all = written(w);
    return reads(w).every((r) => all.every((e) => e.key.epoch > r.watermark || r.txs.includes(e.tx)));
  },
  needs: [closedEpochsStayClosed],
});
const writesFollowWhatTheirCallerSaw = defineProperty("writesFollowWhatTheirCallerSaw", {
  description: "A write's key comes after the caller's earlier writes and after everything its earlier reads covered.",
  always: (w) => w.all(Client).every((c) => c.state.acked.every((a) => a.key.epoch > a.sawWatermark && before(a.sawKey, a.key))),
  needs: [dependentWritesAfter],
});
const noAcknowledgedWriteIsLost = defineProperty("noAcknowledgedWriteIsLost", {
  description: "Every acknowledged write is in R2 or still in its partition's log.",
  always: (w) => {
    const all = written(w);
    return w.all(Client).every((c) => c.state.acked.every((a) => all.some((e) => e.tx === a.tx)));
  },
  needs: [closedEpochsStayClosed],
});
const heldRows = (w: WorldView) => [w.the(P1).state.log, w.the(P2).state.log];
const retriesInTheWindowAreStoredOnce = defineProperty("retriesInTheWindowAreStoredOnce", {
  description: "A partition never stores a transaction again while it still holds the first copy.",
  everyStep: (before, after) => {
    const held = heldRows(before);
    return heldRows(after).every((log, i) => log.every((e) => held[i]!.some((h) => h.key.offset === e.key.offset) || !held[i]!.some((h) => h.tx === e.tx)));
  },
  needs: [appendsAreIdempotent],
});
const callsAreAnswered = defineProperty("callsAreAnswered", {
  description: "Every write and every query gets an answer.",
  leadsTo: {
    whenever: (w) => w.all(Client).some((c) => c.state.pending !== null || c.state.asking !== null),
    then: (w) => w.all(Client).every((c) => c.state.pending === null && c.state.asking === null),
  },
});
const readSeesUnindexedWrite = defineProperty("readSeesUnindexedWrite", {
  description: "A query shows its caller's write before the watermark covers it.",
  reachable: (w) => reads(w).some((r) => r.overlaid > 0),
});
const readRestartsAfterTrim = defineProperty("readRestartsAfterTrim", {
  description: "A query reads R2 again because a partition deleted rows past its watermark.",
  reachable: (w) => Object.values(w.the(Worker).state.queries).some((q) => q.attempt > 0),
});
const writeIsIndexed = defineProperty("writeIsIndexed", {
  description: "A write reaches R2 and a query at the watermark sees it there.",
  reachable: (w) => reads(w).some((r) => r.overlaid === 0 && r.txs.length > 0),
});

// --- Scenarios -----------------------------------------------------------------------------------

const readBeforeIndexed = defineScenario("Read a write back before it is indexed", {
  description: "Alice asserts x and queries at once: R2 is still at watermark 0, so the Worker adds her write from P1.",
  run(s) {
    const alice = s.spawn(Client, "Alice");
    s.act(alice, "transact", { partition: "P1" });
    s.deliver(s.the(P1), Append);
    s.deliver(alice, Appended);
    s.act(alice, "query");
    s.settle({ until: (w) => w.all(Client).every((c) => c.state.asking === null) });
    s.settle();
  },
});
const dependentAcrossPartitions = defineScenario("A retraction in another partition", {
  description: "Alice asserts x in P2, then retracts it through P1. P1 is still in epoch 1, so it stamps the retraction in epoch 2, after the assertion, and every read agrees x is gone.",
  run(s) {
    const alice = s.spawn(Client, "Alice");
    s.act(alice, "transact", { partition: "P2" });
    s.deliver(s.the(P2), Append);
    s.deliver(alice, Appended);
    s.act(alice, "transact", { partition: "P1" });
    s.deliver(s.the(P1), Append);
    s.deliver(alice, Appended);
    s.act(alice, "query");
    s.settle();
  },
});
const raceWithTrim = defineScenario("A query races a trim", {
  description: "Alice's query reads R2 at watermark 0; the indexer then moves to 1 and P1 deletes her write's row. P1's answer says so, and the query reads R2 again.",
  run(s) {
    const alice = s.spawn(Client, "Alice");
    s.act(alice, "transact", { partition: "P1" });
    s.deliver(s.the(P1), Append);
    s.deliver(alice, Appended);
    s.act(alice, "query");
    s.deliver(s.the(Worker), Query);
    s.deliver(s.the(R2), ReadSnapshot);
    s.deliver(s.the(Worker), Snapshot); // asks P1 for Alice's write
    s.step(s.the(P1), "tick");
    s.step(s.the(P2), "tick");
    s.deliver(s.the(Indexer), Closed);
    s.deliver(s.the(Indexer), Closed);
    s.deliver(s.the(R2), PutEpoch);
    s.deliver(s.the(Indexer), EpochStored);
    s.deliver(s.the(P1), Watermark);
    s.step(s.the(P1), "forget");
    s.settle();
  },
});
const lateRetry = defineScenario("A retry after the token window", {
  description: "Alice's answer is lost. By the time she retries, her write is indexed and P1 has deleted its row, so the retry is stored again under a new key. Intended: a client request token is honoured for a few minutes.",
  run(s) {
    const alice = s.spawn(Client, "Alice");
    s.act(alice, "transact", { partition: "P1" });
    s.deliver(s.the(P1), Append);
    s.step(alice, "appendedLost");
    s.step(s.the(P1), "tick");
    s.step(s.the(P2), "tick");
    s.deliver(s.the(Indexer), Closed);
    s.deliver(s.the(Indexer), Closed);
    s.deliver(s.the(R2), PutEpoch);
    s.deliver(s.the(Indexer), EpochStored);
    s.deliver(s.the(P1), Watermark);
    s.step(s.the(P1), "forget");
    s.step(alice, "appendFailed");
    s.settle();
  },
});
const partitionRestarts = defineScenario("A partition restarts behind", {
  description: "P1 closes epoch 1, then restarts on a clock still in epoch 1. It stamps Alice's next write in epoch 2, so the closed epoch never changes.",
  run(s) {
    const alice = s.spawn(Client, "Alice");
    s.step(s.the(P1), "tick");
    s.step(s.the(P1), "crash");
    s.act(alice, "transact", { partition: "P1" });
    s.deliver(s.the(P1), Append);
    s.settle();
    s.act(alice, "query");
    s.settle();
  },
});
const twoCallers = defineScenario("Two callers, each sees its own write", {
  description: "Alice asserts x in P1; Bob asserts it in P2, then retracts it. Before the indexer moves, each query adds only its caller's writes: Alice sees x, Bob does not. Once epoch 1 is indexed, every read sees Bob's retraction, which is last in key order. Intended: a token adds the caller's writes, not everyone's.",
  run(s) {
    const alice = s.spawn(Client, "Alice");
    const bob = s.spawn(Client, "Bob");
    s.act(bob, "transact", { partition: "P2" });
    s.deliver(s.the(P2), Append);
    s.deliver(bob, Appended);
    s.act(alice, "transact", { partition: "P1" });
    s.act(bob, "transact", { partition: "P2" });
    s.deliver(s.the(P1), Append);
    s.deliver(s.the(P2), Append);
    s.deliver(alice, Appended);
    s.deliver(bob, Appended);
    s.act(alice, "query");
    s.act(bob, "query");
    s.settle({ until: (w) => w.all(Client).every((c) => c.state.asking === null) });
    s.settle();
  },
});

export default defineSpec({
  name: "Partitioned writes",
  description: "How a write commits in one partition and becomes visible: epochs, the watermark in R2, and the read-your-writes token (RFD0008).",
  actors: [Client, Worker, P1, P2, Indexer, R2],
  groups: [defineGroup({ name: "Partitions", actors: [P1, P2], icon: "queue", collapsed: false })],
  properties: [readYourWrites, watermarksAreFinal, writesFollowWhatTheirCallerSaw, noAcknowledgedWriteIsLost, retriesInTheWindowAreStoredOnce, callsAreAnswered, readSeesUnindexedWrite, readRestartsAfterTrim, writeIsIndexed],
  scenarios: [readBeforeIndexed, dependentAcrossPartitions, raceWithTrim, lateRetry, partitionRestarts, twoCallers],
  finalState: {
    description: "Every call is answered and nothing is in flight.",
    when: (w) => w.quiet && w.all(Client).every((c) => c.state.pending === null && c.state.asking === null),
  },
});
