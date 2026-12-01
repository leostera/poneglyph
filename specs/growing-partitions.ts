// A graph adds partitions as its writes grow (RFD0011). A write still goes to one partition, and
// the index's watermark still covers every partition; what changes is how many partitions there are.
//
// The root decides to grow, and installs the new layout in partition 0 before anyone else hears of
// it. Partition 0 starts the layout one epoch past the last it has closed. Every index shard reads
// partition 0 on every flush, so no shard's watermark is ever past what partition 0 has closed:
// from then on, partition 0 holds the watermark of a shard that does not know the layout below the
// epoch it starts at, and tells it the layout. Only then does the root publish it to the Workers
// that route writes, and the partitions it adds never stamp a write below that epoch.
//
// A write with a client request token goes to the token's home, by jump consistent hashing: growing
// moves a token only to one of the new partitions. A new home claims a token that moved there
// within the token window from its earlier home before storing it. If the earlier home holds it,
// the retry is answered with that write. If not, the earlier home refuses, from then on, writes of
// tokens the new layout moved away from it, so a late first attempt cannot land there too.
//
// P0 is the graph's first partition, and growing adds P1. The token's home is P0 in the first
// layout and P1 in the second. One index shard stands for all of them; shards split by field
// buckets, which this spec leaves out. So are shrinking, and the trimming partitioned-writes covers.
import { atMost, budget, crash, defineActor, defineCall, defineGroup, defineMessage, defineProperty, defineRule, defineScenario, defineSpec, defineZone, failed, listOf, lose, nullable, oneOf, type Ctx, type WorldView } from "@tsmodel/tsmodel";

const faults = budget("faults", 1);

type Part = "P0" | "P1";
type Key = { epoch: number; partition: Part; offset: number };
type Entry = { tx: string; key: Key };

const LAST_EPOCH = 2; // partition clocks run from epoch 1 to here
const PartId = oneOf("P0", "P1");
const KeyS = { epoch: Number, partition: PartId, offset: Number };
const EntryS = { tx: String, key: KeyS };

/** The partitions of a layout: the first has P0, growing adds P1. */
const partsOf = (version: number): Part[] => (version >= 2 ? ["P0", "P1"] : ["P0"]);
/** The token's home in a layout. */
const homeOf = (version: number): Part => (version >= 2 ? "P1" : "P0");
const showKey = (k: Key): string => `${k.epoch}.${k.partition}.${k.offset}`;
const sameWrite = (a: Entry, b: Entry): boolean => a.tx === b.tx && a.key.partition === b.key.partition && a.key.offset === b.key.offset;

// --- Rules -------------------------------------------------------------------------------------

const layoutThroughPartitionZero = defineRule("layoutThroughPartitionZero", {
  description: "The root installs a new layout in partition 0 before publishing it. Partition 0 starts it one epoch past the last it closed, and holds a shard that does not know the layout below that epoch, telling it the layout.",
});
const newPartitionsStartAtTheirEpoch = defineRule("newPartitionsStartAtTheirEpoch", {
  description: "A partition a layout adds never stamps a write below the epoch the layout starts at, whatever its clock says.",
});
const movedTokensAreClaimed = defineRule("movedTokensAreClaimed", {
  description: "A partition that became a token's home asks the token's earlier home before storing it, and answers with the write the earlier home holds.",
});
const claimsFence = defineRule("claimsFence", {
  description: "A partition that answered a claim refuses, as moved, later writes of tokens the new layout moved away from it.",
});

// --- Messages ----------------------------------------------------------------------------------

const Append = defineCall("Append", { tx: String, client: String, version: Number, since: Number }, { name: "append, with the layout it was routed by", over: "DO RPC" });
const Appended = defineMessage("Appended", { tx: String, key: KeyS, replayed: Boolean }, { name: "stored, with its key", tone: "reply" });
const Moved = defineMessage("Moved", { tx: String, version: Number, since: Number }, { name: "moved: the token's home is elsewhere", tone: "refused" });
const Claim = defineMessage("Claim", { tx: String, version: Number, since: Number }, { name: "do you hold this token?", over: "DO RPC" });
const Claimed = defineMessage("Claimed", { tx: String, key: nullable(KeyS) }, { name: "held, or not", tone: "reply" });
const Install = defineMessage("Install", { version: Number }, { name: "install the layout", over: "DO RPC" });
const Installed = defineMessage("Installed", { version: Number, since: Number }, { name: "it starts at this epoch", tone: "reply" });
const Handoff = defineMessage("Handoff", { from: Number, version: Number, since: Number }, { name: "hand over closed epochs", over: "DO RPC" });
const Handed = defineMessage("Handed", { partition: PartId, covered: Number, entries: listOf(EntryS), version: Number, since: Number }, { name: "writes up to the covered epoch, and the layout", tone: "reply" });
const Report = defineMessage("Report", { watermark: Number }, { name: "the shard's watermark", over: "DO RPC" });
const ReportAnswer = defineMessage("ReportAnswer", { version: Number, since: Number }, { name: "the published layout", tone: "reply" });
const ReadLayout = defineMessage("ReadLayout", { client: String }, { name: "which partitions?", over: "DO RPC" });
const Layout = defineMessage("Layout", { version: Number, since: Number }, { name: "the published layout", tone: "reply" });

// --- Zones -------------------------------------------------------------------------------------

const apps = defineZone({ name: "Applications", description: "write through the instance Worker, which routes by the layout it cached" });
const logs = defineZone({ name: "Partitions", description: "one log per partition", place: { arrange: "row" } });
const control = defineZone({ name: "Graph root", description: "decides the layout, publishes the manifest" });
const index = defineZone({ name: "Index", description: "segments in R2" });

// --- Partitions ----------------------------------------------------------------------------------

type Claiming = { tx: string; clients: string[] };
type PartState = { epoch: number; closed: number; next: number; log: Entry[]; version: number; since: number; fenced: boolean; claiming: Claiming | null };

function partition(name: Part) {
  const added = name !== "P0";
  /** What a message tells it about the layout. A partition the layout adds closes the epochs before it starts. */
  const learn = (s: PartState, version: number, since: number): void => {
    if (version <= s.version) return;
    s.version = version;
    s.since = since;
    if (added && newPartitionsStartAtTheirEpoch.on) s.closed = Math.max(s.closed, since - 1);
  };
  const store = (s: PartState, tx: string): Key => {
    const epoch = Math.max(s.epoch, s.closed + 1);
    const key: Key = { epoch, partition: name, offset: s.next++ };
    s.epoch = epoch;
    s.log.push({ tx, key });
    return key;
  };
  return defineActor({
    name,
    description: added ? "The partition growing adds." : "The graph's first partition: every index shard reads it on every flush.",
    zone: logs,
    singleton: true,
    initialState: (): PartState => ({ epoch: 1, closed: 0, next: 0, log: [], version: 1, since: 0, fenced: false, claiming: null }),
    display: {
      icon: "queue",
      status: (s) => `epoch ${s.epoch} · closed ${s.closed} · layout ${s.version}${s.fenced ? " · fenced" : ""}`,
      mood: (s) => (s.claiming ? "busy" : "ok"),
      rows: (s) => s.log.map((e) => ({ label: e.tx, detail: showKey(e.key) })),
    },
    transitions: {
      tick: {
        description: "Its clock moves to the next epoch. The two clocks are not in step.",
        when: (s) => s.epoch < LAST_EPOCH,
        run(s) {
          s.epoch++;
        },
      },
      install: {
        on: Install,
        description: "Installs the layout and starts it one epoch past the last it closed.",
        sources: ["packages/poneglyph/src/storage/partition.ts#PartitionDO.install", "packages/poneglyph/src/storage/partition.ts#PartitionDO.learn"],
        sends: [Installed],
        run(s, msg, ctx) {
          if (msg.version > s.version) {
            s.version = msg.version;
            s.since = s.closed + 1;
          }
          ctx.reply(Installed, { version: s.version, since: s.since });
        },
      },
      append: {
        on: Append,
        description: "Stores the write, unless its token is already here, its home is elsewhere, or it must ask the token's earlier home first.",
        sources: ["packages/poneglyph/src/storage/partition.ts#PartitionDO.append", "packages/poneglyph/src/storage/partition.ts#PartitionDO.learn", "packages/poneglyph/src/storage/partition.ts#PartitionDO.claimThenStore"],
        sends: [Appended, Moved, Claim],
        run(s, msg, ctx) {
          learn(s, msg.version, msg.since);
          const prior = s.log.find((e) => e.tx === msg.tx);
          if (prior) return ctx.reply(Appended, { tx: msg.tx, key: prior.key, replayed: true }, "The token is here: the first write.");
          if (claimsFence.on && s.fenced && homeOf(s.version) !== name) return ctx.reply(Moved, { tx: msg.tx, version: s.version, since: s.since }, "Answered a claim: the token's home is elsewhere now.");
          if (s.claiming?.tx === msg.tx) return void s.claiming.clients.push(msg.client);
          if (added && movedTokensAreClaimed.on && homeOf(1) !== name) {
            s.claiming = { tx: msg.tx, clients: [msg.client] };
            return ctx.send(ctx.the(P0), Claim, { tx: msg.tx, version: s.version, since: s.since });
          }
          ctx.reply(Appended, { tx: msg.tx, key: store(s, msg.tx), replayed: false });
        },
      },
      claim: {
        on: Claim,
        description: "Says whether it holds the token, and refuses moved tokens from now on.",
        sources: ["packages/poneglyph/src/storage/partition.ts#PartitionDO.claim", "packages/poneglyph/src/storage/partition.ts#PartitionDO.learn"],
        sends: [Claimed],
        run(s, msg, ctx) {
          if (msg.version > s.version) {
            s.version = msg.version;
            s.since = msg.since;
          }
          if (claimsFence.on) s.fenced = true;
          ctx.reply(Claimed, { tx: msg.tx, key: s.log.find((e) => e.tx === msg.tx)?.key ?? null });
        },
      },
      claimed: {
        on: Claimed,
        description: "Answers the write: with the earlier home's copy, or by storing it.",
        sources: ["packages/poneglyph/src/storage/partition.ts#PartitionDO.claimThenStore"],
        sends: [Appended],
        run(s, msg, ctx) {
          const c = s.claiming;
          if (!c || c.tx !== msg.tx) return;
          s.claiming = null;
          const key = msg.key ?? store(s, msg.tx);
          for (const client of c.clients) ctx.send({ id: client }, Appended, { tx: msg.tx, key, replayed: msg.key !== null });
        },
      },
      handoff: {
        on: Handoff,
        description: "Closes the epochs before its clock's and hands over what it holds up to the covered epoch.",
        sources: ["packages/poneglyph/src/storage/partition.ts#PartitionDO.handoff", "packages/poneglyph/src/storage/partition.ts#PartitionDO.learn"],
        sends: [Handed],
        run(s, msg, ctx) {
          learn(s, msg.version, msg.since);
          s.closed = Math.max(s.closed, s.epoch - 1);
          let covered = s.closed;
          if (!added && layoutThroughPartitionZero.on && msg.version < s.version) covered = Math.min(covered, s.since - 1);
          const entries = s.log.filter((e) => e.key.epoch > msg.from && e.key.epoch <= covered);
          ctx.reply(Handed, { partition: name, covered, entries, version: s.version, since: s.since });
        },
      },
      // A restart fails the calls the object was answering, and the Worker retries them with the
      // same token, which claims again. The spec keeps the claim instead: it ends the same.
      crash: crash({ keeps: ["closed", "next", "log", "version", "since", "fenced", "claiming"], spend: faults }),
    },
  });
}

export const P0 = partition("P0");
export const P1 = partition("P1");
const actorOf = (p: Part) => (p === "P0" ? P0 : P1);

// --- The root ------------------------------------------------------------------------------------

export const Root = defineActor({
  name: "Root",
  description: "Decides the graph's layout and serves it to the Workers that route writes.",
  zone: control,
  singleton: true,
  initialState: () => ({ version: 1, since: 0, installing: false }),
  display: {
    icon: "cloud",
    status: (s) => (s.installing ? "installing layout 2" : `layout ${s.version}${s.version > 1 ? ` from epoch ${s.since}` : ""}`),
    mood: (s) => (s.installing ? "busy" : "ok"),
  },
  actions: {
    grow: {
      with: [atMost(1)],
      label: "Grow",
      description: "The writes outgrow the partitions: adds P1.",
      sources: ["packages/poneglyph/src/storage/root.ts#GraphRootDO.considerGrowth", "packages/poneglyph/src/storage/root.ts#GraphRootDO.grow", "packages/poneglyph/src/storage/root.ts#GraphRootDO.publishGrowth"],
      when: (s) => s.version === 1 && !s.installing,
      sends: [Install],
      run(s, _, ctx) {
        if (!layoutThroughPartitionZero.on) {
          s.version = 2;
          s.since = 1;
          return ctx.note("Publishes the layout from epoch 1 without asking partition 0.");
        }
        s.installing = true;
        ctx.send(ctx.the(P0), Install, { version: 2 });
      },
    },
  },
  transitions: {
    installed: {
      on: Installed,
      description: "Partition 0 has the layout: publishes it.",
      sources: ["packages/poneglyph/src/storage/root.ts#GraphRootDO.publishGrowth"],
      run(s, msg) {
        s.installing = false;
        s.version = msg.version;
        s.since = msg.since;
      },
    },
    readLayout: {
      on: ReadLayout,
      description: "Answers with the published layout.",
      sources: ["packages/poneglyph/src/storage/root.ts#GraphRootDO.layout"],
      sends: [Layout],
      run(s, _, ctx) {
        ctx.reply(Layout, { version: s.version, since: s.since });
      },
    },
    report: {
      on: Report,
      description: "Answers a shard's report with the published layout.",
      sources: ["packages/poneglyph/src/storage/root.ts#GraphRootDO.report"],
      sends: [ReportAnswer],
      run(s, _, ctx) {
        ctx.reply(ReportAnswer, { version: s.version, since: s.since });
      },
    },
  },
});

// --- The index shard -----------------------------------------------------------------------------

type Flush = { waiting: Part[]; covered: number[]; entries: Entry[]; learned: { version: number; since: number } | null };
type ShardState = { version: number; since: number; watermark: number; indexed: Entry[]; flushing: Flush | null; reported: boolean; heard: { version: number; since: number } | null };

function adopt(s: ShardState, layout: { version: number; since: number } | null): void {
  if (layout === null || layout.version <= s.version) return;
  s.version = layout.version;
  s.since = layout.since;
}

export const Shard = defineActor({
  name: "Index shard",
  description: "Once a second, asks every partition of its layout for what it closed above the watermark; its next watermark is the lowest covered epoch.",
  zone: index,
  singleton: true,
  initialState: (): ShardState => ({ version: 1, since: 0, watermark: 0, indexed: [], flushing: null, reported: false, heard: null }),
  display: {
    icon: "pipeline",
    status: (s) => `watermark ${s.watermark} · layout ${s.version}${s.flushing ? " · flushing" : ""}`,
    mood: (s) => (s.flushing ? "busy" : "ok"),
    rows: (s) => s.indexed.map((e) => ({ label: e.tx, detail: showKey(e.key) })),
  },
  transitions: {
    flush: {
      description: "Asks each partition of its layout to hand over its closed epochs.",
      sources: ["packages/poneglyph/src/storage/shard.ts#IndexShardDO.flush"],
      when: (s) => s.flushing === null && s.watermark < LAST_EPOCH,
      sends: [Handoff],
      run(s, _, ctx) {
        adopt(s, s.heard);
        s.heard = null;
        const parts = partsOf(s.version);
        s.flushing = { waiting: parts, covered: [], entries: [], learned: null };
        for (const p of parts) ctx.send(ctx.the(actorOf(p)), Handoff, { from: s.watermark, version: s.version, since: s.since });
      },
    },
    handed: {
      on: Handed,
      description: "Once every partition has answered, indexes up to the lowest covered epoch, then takes any newer layout for its next flush.",
      sources: ["packages/poneglyph/src/storage/shard.ts#IndexShardDO.flush", "packages/poneglyph/src/storage/shard.ts#IndexShardDO.takeLayout"],
      run(s, msg) {
        const f = s.flushing;
        if (!f || !f.waiting.includes(msg.partition)) return;
        f.waiting = f.waiting.filter((p) => p !== msg.partition);
        f.covered.push(msg.covered);
        f.entries.push(...msg.entries);
        if (msg.version > (f.learned?.version ?? s.version)) f.learned = { version: msg.version, since: msg.since };
        if (f.waiting.length > 0) return;
        const next = Math.min(...f.covered);
        if (next > s.watermark) {
          for (const e of f.entries) if (e.key.epoch <= next && !s.indexed.some((i) => sameWrite(i, e))) s.indexed.push(e);
          s.watermark = next;
        }
        adopt(s, f.learned);
        s.flushing = null;
      },
    },
    report: {
      description: "Reports its watermark to the root, which answers with the layout it publishes. It does after every flush; once is enough to hear of a layout at any moment.",
      sources: ["packages/poneglyph/src/storage/shard.ts#IndexShardDO.report"],
      when: (s) => !s.reported,
      sends: [Report],
      run(s, _, ctx) {
        s.reported = true;
        ctx.send(ctx.the(Root), Report, { watermark: s.watermark });
      },
    },
    reportAnswer: {
      on: ReportAnswer,
      description: "Takes a newer layout for its next flush.",
      sources: ["packages/poneglyph/src/storage/shard.ts#IndexShardDO.report", "packages/poneglyph/src/storage/shard.ts#IndexShardDO.takeLayout"],
      run(s, msg) {
        if (msg.version > s.version) s.heard = { version: msg.version, since: msg.since };
      },
    },
  },
});

// --- Clients -------------------------------------------------------------------------------------

type Pending = { tx: string };
type Acked = { tx: string; key: Key; replayed: boolean };

export const Client = defineActor({
  name: "Client",
  description: "An app writing through the instance Worker, which routes each write by the layout it has cached.",
  zone: apps,
  initialState: () => ({ version: 1, since: 0, writes: 0, pending: null as Pending | null, acked: [] as Acked[], moves: 0 }),
  display: {
    icon: "code",
    names: ["Alice"],
    status: (s) => (s.pending ? `writing ${s.pending.tx}` : `${s.acked.length} written · layout ${s.version}`),
    mood: (s) => (s.pending ? "busy" : "ok"),
    rows: (s) => s.acked.map((a) => ({ label: a.tx, detail: `${showKey(a.key)}${a.replayed ? " (the first write)" : ""}` })),
  },
  actions: {
    write: {
      with: [atMost(1)],
      label: "Write with a token",
      description: "Writes with a client request token, to the token's home in the layout it has cached.",
      sources: ["packages/poneglyph/src/storage/operations.ts#transact"],
      when: (s) => s.pending === null,
      sends: [Append],
      starts: ["retry"],
      run(s, _, ctx) {
        s.pending = { tx: `${ctx.id}.${++s.writes}` };
        send(s, ctx);
        ctx.start("retry");
      },
    },
    refresh: {
      with: [atMost(1)],
      label: "Refresh the layout",
      description: "Its cached layout expires: reads the root's.",
      sources: ["packages/poneglyph/src/storage/operations.ts#layoutFor"],
      sends: [ReadLayout],
      run(_s, _, ctx) {
        ctx.send(ctx.the(Root), ReadLayout, { client: ctx.id });
      },
    },
  },
  transitions: {
    layout: {
      on: Layout,
      description: "Caches the newer layout.",
      sources: ["packages/poneglyph/src/storage/operations.ts#layoutFor"],
      run(s, msg) {
        if (msg.version > s.version) {
          s.version = msg.version;
          s.since = msg.since;
        }
      },
    },
    appended: {
      on: Appended,
      description: "The write is stored.",
      sources: ["packages/poneglyph/src/storage/operations.ts#transact"],
      run(s, msg, ctx) {
        if (s.pending?.tx !== msg.tx) return;
        s.acked.push({ tx: msg.tx, key: msg.key, replayed: msg.replayed });
        s.pending = null;
        ctx.cancel("retry");
      },
    },
    moved: {
      on: Moved,
      description: "Caches the layout the partition sent, and sends the write to the token's home in it.",
      sources: ["packages/poneglyph/src/storage/operations.ts#transact", "packages/poneglyph/src/storage/operations.ts#tookLayout"],
      sends: [Append],
      run(s, msg, ctx) {
        if (s.pending?.tx !== msg.tx) return;
        s.moves++;
        if (msg.version > s.version) {
          s.version = msg.version;
          s.since = msg.since;
        }
        send(s, ctx);
      },
    },
    appendFailed: {
      on: failed(Append),
      description: "No answer: retries with the same token.",
      sends: [Append],
      run(s, _f, ctx) {
        if (s.pending) send(s, ctx);
      },
    },
    retry: {
      after: "the call's timeout",
      description: "Still no answer: sends the write again with the same token, by the layout it has cached now.",
      sends: [Append],
      run(s, _, ctx) {
        if (s.pending) send(s, ctx);
      },
    },
    appendedLost: lose(Appended, { fails: Append, spend: faults }),
  },
});

function send(s: { version: number; since: number; pending: Pending | null }, ctx: Ctx) {
  const p = s.pending!;
  ctx.send(ctx.the(actorOf(homeOf(s.version))), Append, { tx: p.tx, client: ctx.id, version: s.version, since: s.since });
}

// --- Properties ----------------------------------------------------------------------------------

const written = (w: WorldView): Entry[] => [...w.the(P0).state.log, ...w.the(P1).state.log];

const watermarkCoversEveryPartition = defineProperty("watermarkCoversEveryPartition", {
  description: "Every write stamped at or below the shard's watermark, in any partition, is in the index.",
  always: (w) => {
    const shard = w.the(Shard).state;
    return written(w).every((e) => e.key.epoch > shard.watermark || shard.indexed.some((i) => sameWrite(i, e)));
  },
  needs: [layoutThroughPartitionZero, newPartitionsStartAtTheirEpoch],
});
const tokensAreStoredOnce = defineProperty("tokensAreStoredOnce", {
  description: "A write with a client request token is stored once, whichever partitions its attempts reach.",
  always: (w) => {
    const txs = written(w).map((e) => e.tx);
    return new Set(txs).size === txs.length;
  },
  needs: [movedTokensAreClaimed, claimsFence],
});
const acknowledgedWritesAreStored = defineProperty("acknowledgedWritesAreStored", {
  description: "Every acknowledged write is in a partition, at the key its writer was given.",
  always: (w) => w.all(Client).every((c) => c.state.acked.every((a) => written(w).some((e) => e.tx === a.tx && e.key.partition === a.key.partition && e.key.offset === a.key.offset))),
});
const writesAreAnswered = defineProperty("writesAreAnswered", {
  description: "Every write gets an answer.",
  leadsTo: {
    whenever: (w) => w.all(Client).some((c) => c.state.pending !== null),
    then: (w) => w.all(Client).every((c) => c.state.pending === null),
  },
});
const newPartitionIsIndexed = defineProperty("newPartitionIsIndexed", {
  description: "A write stored in the new partition reaches the index.",
  reachable: (w) => w.the(Shard).state.indexed.some((e) => e.key.partition === "P1"),
});
const retryAnsweredThroughAClaim = defineProperty("retryAnsweredThroughAClaim", {
  description: "A retry that reaches the token's new home is answered with the first write, from its earlier home.",
  reachable: (w) => w.all(Client).some((c) => c.state.acked.some((a) => a.replayed && a.key.partition === "P0")),
});
const lateAttemptIsMoved = defineProperty("lateAttemptIsMoved", {
  description: "An attempt routed by the old layout reaches a partition that answered a claim, and is sent to the new home.",
  reachable: (w) => w.all(Client).some((c) => c.state.moves > 0),
});

// --- Scenarios -----------------------------------------------------------------------------------

const growThenWrite = defineScenario("Grow, then write to the new partition", {
  description: "The root installs layout 2 in P0, which starts it one epoch past what it closed. Alice's Worker caches it and writes to the token's new home, P1, which asks P0 first. The shard learns the layout from P0 and indexes P1 too.",
  run(s) {
    const alice = s.spawn(Client, "Alice");
    s.act(s.the(Root), "grow");
    s.settle({ until: (w) => w.the(Root).state.version === 2 });
    s.act(alice, "refresh");
    s.settle({ until: (w) => w.all(Client).every((c) => c.state.version === 2) });
    s.act(alice, "write");
    s.settle();
  },
});
const retryAcrossGrowth = defineScenario("A retry across growing", {
  description: "Alice's write lands in P0 but its answer is lost. The graph grows; her retry goes to the token's new home, P1, which finds the first write in P0 and answers with it.",
  run(s) {
    const alice = s.spawn(Client, "Alice");
    s.act(alice, "write");
    s.deliver(s.the(P0), Append);
    s.step(alice, "appendedLost");
    s.act(s.the(Root), "grow");
    s.deliver(s.the(P0), Install);
    s.deliver(s.the(Root), Installed);
    s.act(alice, "refresh");
    s.deliver(s.the(Root), ReadLayout);
    s.deliver(alice, Layout);
    s.settle();
  },
});
const lateFirstAttempt = defineScenario("A late first attempt", {
  description: "Alice's first attempt, routed by layout 1, is still on its way to P0 when her retry, routed by layout 2, makes P1 claim the token. P0 has not seen it, says so, and refuses the late attempt as moved; P1 stores the write once.",
  run(s) {
    const alice = s.spawn(Client, "Alice");
    s.act(alice, "write");
    s.act(s.the(Root), "grow");
    s.deliver(s.the(P0), Install);
    s.deliver(s.the(Root), Installed);
    s.act(alice, "refresh");
    s.deliver(s.the(Root), ReadLayout);
    s.deliver(alice, Layout);
    s.fire(alice, "retry");
    s.deliver(s.the(P1), Append);
    s.deliver(s.the(P0), Claim);
    s.deliver(s.the(P1), Claimed);
    s.settle();
  },
});

export default defineSpec({
  name: "Growing partitions",
  description: "How a graph adds partitions while it takes writes: the layout through partition 0, the epoch the new partitions start at, and client request tokens that move (RFD0011).",
  actors: [Client, Root, P0, P1, Shard],
  groups: [defineGroup({ name: "Partitions", actors: [P0, P1], icon: "queue", collapsed: false })],
  properties: [watermarkCoversEveryPartition, tokensAreStoredOnce, acknowledgedWritesAreStored, writesAreAnswered, newPartitionIsIndexed, retryAnsweredThroughAClaim, lateAttemptIsMoved],
  scenarios: [growThenWrite, retryAcrossGrowth, lateFirstAttempt],
  finalState: {
    description: "Every write is answered and nothing is in flight.",
    when: (w) => w.quiet && w.all(Client).every((c) => c.state.pending === null),
  },
});
