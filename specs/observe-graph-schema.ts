// getSchema: a graph has no registered field schema. A write publishes typed facts into
// active_facts; getSchema leases a read snapshot and derives the sorted field/value-tag inventory
// from those facts. This slice models one tree root, one unsplit shard, and the single-shard write
// path; production schema reads fan out across all 16 roots and every leaf.
import { atMost, defineActor, defineLimit, defineMessage, defineProperty, defineScenario, defineSpec, defineZone, input, listOf, oneOf } from "@tsmodel/tsmodel";

const valueTags = ["null", "text", "number", "boolean", "bytes", "reference", "date", "date_time", "list", "map"] as const;
type ValueTag = (typeof valueTags)[number];
type StoredFact = { field: string; valueTag: ValueTag; validFrom: number; validTo: number | null };
type ObservedField = { field: string; valueTags: ValueTag[] };

const Tag = oneOf(...valueTags);
const PairSchema = { field: String, valueTag: Tag };
const FieldSchema = { field: String, valueTags: listOf(Tag) };
const Cut = { readId: String, snapshotSeq: Number, directoryEpoch: Number };

function observedFields(facts: readonly StoredFact[], snapshotSeq: number): ObservedField[] {
  const byField = new Map<string, Set<ValueTag>>();
  for (const fact of facts) {
    if (fact.validFrom > snapshotSeq || (fact.validTo !== null && fact.validTo <= snapshotSeq)) continue;
    const tags = byField.get(fact.field) ?? new Set<ValueTag>();
    tags.add(fact.valueTag);
    byField.set(fact.field, tags);
  }
  return [...byField.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([field, tags]) => ({ field, valueTags: [...tags].sort() }));
}

const WriteFact = defineMessage("WriteFact", { field: String, valueTag: Tag, retraction: Boolean }, { name: "transact one fact", over: "https" });
const AtomicWrite = defineMessage("AtomicWrite", { field: String, valueTag: Tag, retraction: Boolean, commitSeq: Number }, { name: "single-shard atomic write", over: "DO RPC" });
const Applied = defineMessage("Applied", { commitSeq: Number }, { name: "fact projection applied", over: "DO RPC", tone: "reply" });
const Publish = defineMessage("Publish", { commitSeq: Number }, { name: "publish the committed sequence", over: "DO RPC" });
const Published = defineMessage("Published", { commitSeq: Number }, { name: "sequence visible", over: "DO RPC", tone: "reply" });
const WriteReceipt = defineMessage("WriteReceipt", { commitSeq: Number }, { name: "write committed", over: "https", tone: "reply" });
const GetSchema = defineMessage("GetSchema", {}, { name: "getSchema", over: "https" });
const SchemaCall = defineMessage("SchemaCall", {}, { name: "POST /v1/graphs/:graph/schema", over: "http" });
const AcquireRead = defineMessage("AcquireRead", {}, { name: "acquire subtree read lease", over: "DO RPC" });
const ReadLease = defineMessage("ReadLease", Cut, { name: "leased snapshot", over: "DO RPC", tone: "reply" });
const ListLeaves = defineMessage("ListLeaves", Cut, { name: "list leaves at the leased directory epoch", over: "DO RPC" });
const LeafList = defineMessage("LeafList", { ...Cut, leaves: listOf(String) }, { name: "leaf addresses", over: "DO RPC", tone: "reply" });
const ReadShardSchema = defineMessage("ReadShardSchema", Cut, { name: "read active field/tag pairs at snapshot", over: "DO RPC" });
const ShardSchema = defineMessage("ShardSchema", { ...Cut, pairs: listOf(PairSchema) }, { name: "distinct active field/tag pairs", over: "DO RPC", tone: "reply" });
const ReleaseRead = defineMessage("ReleaseRead", { readId: String }, { name: "release subtree read lease", over: "DO RPC" });
const Released = defineMessage("Released", { readId: String }, { name: "read lease released", over: "DO RPC", tone: "reply" });
const SchemaObservation = defineMessage(
  "SchemaObservation",
  { snapshotSeq: Number, snapshotVector: listOf({ prefix: String, sequence: Number, epoch: Number }), fields: listOf(FieldSchema) },
  { name: "observed graph schema", over: "http", tone: "reply" },
);

const roots = defineLimit({ name: "Independent tree roots in a graph", value: 16, unit: "roots", sources: ["packages/poneglyph/src/storage/forest.ts#TREE_PREFIXES"] });
const fanout = defineLimit({ name: "Leaf fan-out per root", value: 256, unit: "leaves", sources: ["packages/poneglyph/src/storage/constants.ts#MAX_QUERY_SHARD_FANOUT"] });
const scanTimeout = defineLimit({ name: "Per-leaf schema scan phase timeout", value: 20_000, unit: "milliseconds", sources: ["packages/poneglyph/src/storage/constants.ts#QUERY_TIMEOUT_MS"] });
const leaseLifetime = defineLimit({ name: "Read snapshot lease lifetime", value: 30_000, unit: "milliseconds", sources: ["packages/poneglyph/src/storage/constants.ts#READ_LEASE_TTL_MS"] });
const maxPairs = defineLimit({ name: "Distinct field/tag pairs", value: 2_000, unit: "pairs", sources: ["packages/poneglyph/src/storage/constants.ts#MAX_QUERY_RESULTS"] });
const maxResponse = defineLimit({ name: "Serialized response", value: 2_000_000, unit: "bytes", sources: ["packages/poneglyph/src/storage/constants.ts#MAX_QUERY_RESPONSE_BYTES"] });

const outside = defineZone({ name: "Application", description: "writes typed facts and asks what fields currently have data" });
const service = defineZone({ name: "Poneglyph Worker", description: "routes graph requests to its Durable Objects" });
const storage = defineZone({ name: "Graph Durable Objects", description: "ledger, snapshot owner, and shard projections" });

export const Application = defineActor({
  name: "Application",
  description: "A typed Poneglyph client. It can write a field without registering it first, then ask which fields are present.",
  zone: outside,
  singleton: true,
  initialState: () => ({ waitingForSchema: false, writing: false, lastSchema: null as null | { snapshotSeq: number; fields: ObservedField[] } }),
  display: {
    icon: "browser",
    status: (s) => (s.waitingForSchema ? "observing fields" : s.lastSchema ? `${s.lastSchema.fields.length} observed field(s)` : "connected"),
    mood: (s) => (s.waitingForSchema || s.writing ? "busy" : "ok"),
  },
  actions: {
    write: {
      with: [atMost(2)],
      label: "Write a fact",
      description: "Adds or retracts a typed assertion. A new field name is just data; it needs no schema registration.",
      inputs: {
        field: input(String, { examples: ["wiki:page:crew", "wiki:page:title"] }),
        valueTag: input(Tag, { examples: ["text", "reference"] }),
        retraction: input(Boolean, { examples: [false, true] }),
      },
      sources: ["packages/poneglyph/src/client.ts#HttpGraphClient.transact"],
      sends: [WriteFact],
      when: (s) => !s.writing,
      run(s, inputs, ctx) {
        s.writing = true;
        ctx.send(ctx.the(Worker), WriteFact, inputs);
      },
    },
    getSchema: {
      with: [atMost(2)],
      label: "Get observed fields",
      description: "Asks for the field/value-tag inventory at one leased subtree snapshot.",
      when: (s) => !s.waitingForSchema,
      sources: ["packages/poneglyph/src/client.ts#HttpGraphClient.getSchema"],
      sends: [GetSchema],
      run(s, _inputs, ctx) {
        s.waitingForSchema = true;
        s.lastSchema = null;
        ctx.send(ctx.the(Worker), GetSchema, {});
      },
    },
  },
  transitions: {
    writeReceipt: {
      on: WriteReceipt,
      description: "Gets a receipt only after the single-shard write is published.",
      sources: ["packages/poneglyph/src/client.ts#HttpGraphClient.transact"],
      run: (s) => void (s.writing = false),
    },
    schemaObservation: {
      on: SchemaObservation,
      description: "Checks the complete observation and its snapshot vector before showing it.",
      sources: ["packages/poneglyph/src/client.ts#HttpGraphClient.getSchema", "packages/poneglyph/src/domain/schema-observation.ts#parseGraphSchemaObservation"],
      say: (s) => `Sees ${s.lastSchema?.fields.length ?? 0} field(s) at snapshot ${s.lastSchema?.snapshotSeq ?? 0}`,
      run(s, msg) {
        s.waitingForSchema = false;
        s.lastSchema = { snapshotSeq: msg.snapshotSeq, fields: msg.fields };
      },
    },
  },
});

export const Worker = defineActor({
  name: "Poneglyph Worker",
  description: "Checks the graph route and hands the HTTP request to the graph's coordinator facade.",
  zone: service,
  singleton: true,
  initialState: () => ({}),
  display: { icon: "cloud", status: () => "routing graph requests" },
  transitions: {
    writeFact: { on: WriteFact, description: "Routes the transaction to the graph facade.", sources: ["packages/poneglyph/src/worker.ts:10-21"], sends: [WriteFact], run: (_s, m, ctx) => ctx.send(ctx.the(Facade), WriteFact, m) },
    writeReceipt: { on: WriteReceipt, description: "Returns the transaction receipt to the client.", sources: ["packages/poneglyph/src/worker.ts:10-21"], sends: [WriteReceipt], run: (_s, m, ctx) => ctx.send(ctx.the(Application), WriteReceipt, m) },
    getSchema: { on: GetSchema, description: "Routes the schema request to the graph facade.", sources: ["packages/poneglyph/src/worker.ts:10-21"], sends: [SchemaCall], run: (_s, _m, ctx) => ctx.send(ctx.the(Facade), SchemaCall, {}) },
    schemaObservation: { on: SchemaObservation, description: "Returns the complete schema observation to the client.", sources: ["packages/poneglyph/src/worker.ts:10-21"], sends: [SchemaObservation], run: (_s, m, ctx) => ctx.send(ctx.the(Application), SchemaObservation, m) },
  },
});

export const Facade = defineActor({
  name: "GraphCoordinatorDO",
  description: "The graph's facade: it leases a cut, lists the shard leaves, scans each, merges the results, and releases the cut.",
  zone: storage,
  singleton: true,
  initialState: () => ({ readId: null as string | null, snapshotSeq: 0, directoryEpoch: 0, pairs: [] as { field: string; valueTag: ValueTag }[] }),
  display: { icon: "cloud", status: (s) => (s.readId ? "schema scan in progress" : "idle"), mood: (s) => (s.readId ? "busy" : "off") },
  transitions: {
    writeFact: { on: WriteFact, description: "Hands the transaction to the graph's ledger.", sources: ["packages/poneglyph/src/storage/coordinator-facade.ts:51-89"], sends: [WriteFact], run: (_s, m, ctx) => ctx.send(ctx.the(Ledger), WriteFact, m) },
    writeReceipt: { on: WriteReceipt, description: "Returns the ledger's write receipt.", sources: ["packages/poneglyph/src/storage/coordinator-facade.ts:51-89"], sends: [WriteReceipt], run: (_s, m, ctx) => ctx.send(ctx.the(Worker), WriteReceipt, m) },
    schemaCall: {
      on: SchemaCall,
      description: "Takes only an empty schema request and asks the tree owner for a read lease.",
      sources: ["packages/poneglyph/src/storage/coordinator-facade.ts#GraphCoordinatorDO.observeGraphSchema"],
      sends: [AcquireRead],
      run: (_s, _m, ctx) => ctx.send(ctx.the(Tree), AcquireRead, {}),
    },
    readLease: {
      on: ReadLease,
      description: "Pins the exact sequence and directory epoch before looking up shard leaves.",
      sources: ["packages/poneglyph/src/storage/coordinator-facade.ts#GraphCoordinatorDO.acquireReadCut"],
      sends: [ListLeaves],
      run(s, m, ctx) {
        s.readId = m.readId;
        s.snapshotSeq = m.snapshotSeq;
        s.directoryEpoch = m.directoryEpoch;
        ctx.send(ctx.the(Shard), ListLeaves, m);
      },
    },
    leafList: {
      on: LeafList,
      description: "Scans each leaf at the leased snapshot.",
      sources: ["packages/poneglyph/src/storage/routing.ts#listShardLeaves"],
      sends: [ReadShardSchema],
      run: (s, m, ctx) => ctx.send(ctx.the(Shard), ReadShardSchema, { readId: m.readId, snapshotSeq: s.snapshotSeq, directoryEpoch: s.directoryEpoch }),
    },
    shardSchema: {
      on: ShardSchema,
      description: "Deduplicates the leaf's field/tag pairs, then releases the read lease before answering.",
      sources: ["packages/poneglyph/src/storage/coordinator-facade.ts#GraphCoordinatorDO.observeGraphSchema"],
      sends: [ReleaseRead],
      run(s, m, ctx) {
        s.pairs = m.pairs;
        ctx.send(ctx.the(Tree), ReleaseRead, { readId: m.readId });
      },
    },
    released: {
      on: Released,
      description: "Sorts the field and value-tag inventory, attaches the exact snapshot vector, and answers once.",
      sources: ["packages/poneglyph/src/storage/coordinator-facade.ts#GraphCoordinatorDO.observeGraphSchema"],
      sends: [SchemaObservation],
      run(s, _m, ctx) {
        const fields = observedFields(s.pairs.map((pair) => ({ ...pair, validFrom: 0, validTo: null })), s.snapshotSeq);
        ctx.send(ctx.the(Worker), SchemaObservation, { snapshotSeq: s.snapshotSeq, snapshotVector: [{ prefix: "0111", sequence: s.snapshotSeq, epoch: s.directoryEpoch }], fields });
        s.readId = null;
        s.pairs = [];
      },
    },
  },
});

export const Ledger = defineActor({
  name: "GraphLedgerDO",
  description: "Here the write is already planned and reserved on one shard: it asks the shard to decide, then publishes the decision through the tree owner.",
  zone: storage,
  singleton: true,
  initialState: () => ({ nextSeq: 1 }),
  display: { icon: "database", status: (s) => `next write at ${s.nextSeq}` },
  transitions: {
    writeFact: {
      on: WriteFact,
      description: "Delegates the single-participant batch to the shard's atomic path.",
      sources: ["packages/poneglyph/src/storage/transaction.ts#DistributedTransaction.finishAtomic"],
      sends: [AtomicWrite],
      run: (s, m, ctx) => ctx.send(ctx.the(Shard), AtomicWrite, { ...m, commitSeq: s.nextSeq }),
    },
    applied: {
      on: Applied,
      description: "Publishes the shard's sequence only once its decision is stored.",
      sources: ["packages/poneglyph/src/storage/transaction.ts#DistributedTransaction.finishAtomic", "packages/poneglyph/src/storage/transaction.ts#DistributedTransaction.publish"],
      sends: [Publish],
      run: (_s, m, ctx) => ctx.send(ctx.the(Tree), Publish, m),
    },
    published: {
      on: Published,
      description: "Answers success only once the owner's sequence is visible.",
      sources: ["packages/poneglyph/src/storage/transaction.ts#DistributedTransaction.finishAtomic"],
      sends: [WriteReceipt],
      run(s, m, ctx) {
        s.nextSeq = m.commitSeq + 1;
        ctx.send(ctx.the(Facade), WriteReceipt, m);
      },
    },
  },
});

export const Tree = defineActor({
  name: "GraphTreeDO",
  description: "One owner root: it holds the visible sequence, the directory epoch and the read leases.",
  zone: storage,
  singleton: true,
  initialState: () => ({ visibleSeq: 0, directoryEpoch: 0, leases: [] as string[] }),
  display: { icon: "database", status: (s) => `visible ${s.visibleSeq}; ${s.leases.length} read lease(s)` },
  transitions: {
    publish: {
      on: Publish,
      description: "Makes the applied commit visible to later snapshots.",
      sources: ["packages/poneglyph/src/storage/owner-writes.ts#OwnerWrites.publish"],
      sends: [Published],
      run(s, m, ctx) {
        s.visibleSeq = Math.max(s.visibleSeq, m.commitSeq);
        ctx.reply(Published, m);
      },
    },
    acquireRead: {
      on: AcquireRead,
      description: "Pins the visible sequence and directory epoch with a read lease.",
      sources: ["packages/poneglyph/src/storage/coordinator.ts#GraphTreeDO.beginReadLease"],
      sends: [ReadLease],
      run(s, _m, ctx) {
        const readId = ctx.fresh("read");
        s.leases.push(readId);
        ctx.reply(ReadLease, { readId, snapshotSeq: s.visibleSeq, directoryEpoch: s.directoryEpoch });
      },
    },
    releaseRead: {
      on: ReleaseRead,
      description: "Releases the lease once the schema scan is done.",
      sources: ["packages/poneglyph/src/storage/coordinator.ts#GraphTreeDO.releaseReadLease"],
      sends: [Released],
      run(s, m, ctx) {
        s.leases = s.leases.filter((id) => id !== m.readId);
        ctx.reply(Released, m);
      },
    },
  },
});

export const Shard = defineActor({
  name: "GraphShardDO",
  description: "One unsplit leaf. Its active_facts are what the schema is read from; fields and value tags are not registered beforehand.",
  zone: storage,
  singleton: true,
  initialState: () => ({ prefix: "0111", activeFacts: [] as StoredFact[] }),
  display: { icon: "database", status: (s) => `${s.activeFacts.filter((fact) => fact.validTo === null).length} active fact(s)` },
  transitions: {
    atomicWrite: {
      on: AtomicWrite,
      description: "Applies the assertion to active_facts; a retraction closes the matching version rather than deleting it.",
      sources: ["packages/poneglyph/src/storage/shard.ts:143-190", "packages/poneglyph/src/storage/shard.ts:712-793"],
      sends: [Applied],
      run(s, m, ctx) {
        const current = s.activeFacts.find((fact) => fact.field === m.field && fact.valueTag === m.valueTag && fact.validTo === null);
        if (current) current.validTo = m.commitSeq;
        if (!m.retraction) s.activeFacts.push({ field: m.field, valueTag: m.valueTag, validFrom: m.commitSeq, validTo: null });
        ctx.reply(Applied, { commitSeq: m.commitSeq });
      },
    },
    listLeaves: {
      on: ListLeaves,
      description: "Returns the leaf address at the leased directory epoch; there are no splits here.",
      sources: ["packages/poneglyph/src/storage/routing.ts#listShardLeaves"],
      sends: [LeafList],
      run: (s, m, ctx) => ctx.reply(LeafList, { ...m, leaves: [s.prefix] }),
    },
    readShardSchema: {
      on: ReadShardSchema,
      description: "Groups active_facts by field and value tag at the requested sequence, leaving out facts outside it.",
      sources: ["packages/poneglyph/src/storage/shard.ts:466-503"],
      sends: [ShardSchema],
      run(s, m, ctx) {
        const visible = s.activeFacts.filter((fact) => fact.validFrom <= m.snapshotSeq && (fact.validTo === null || fact.validTo > m.snapshotSeq));
        const pairs = [...new Map(visible.map((fact) => [`${fact.field}\u0000${fact.valueTag}`, { field: fact.field, valueTag: fact.valueTag }])).values()];
        ctx.reply(ShardSchema, { ...m, pairs });
      },
    },
  },
});

const schemaMatchesItsSnapshot = defineProperty("schemaMatchesItsSnapshot", {
  description: "The inventory is exactly the field/value-tag pairs active at the returned sequence, not the latest schema.",
  always: (w) => {
    const result = w.the(Application).state.lastSchema;
    return !result || JSON.stringify(result.fields) === JSON.stringify(observedFields(w.the(Shard).state.activeFacts, result.snapshotSeq));
  },
});
const responseFollowsLeaseRelease = defineProperty("responseFollowsLeaseRelease", {
  description: "An observation is not returned while its snapshot lease is still held.",
  always: (w) => !w.the(Application).state.lastSchema || w.the(Tree).state.leases.length === 0,
});
const noUnpublishedFactIsObserved = defineProperty("noUnpublishedFactIsObserved", {
  description: "A field written after the snapshot's sequence does not appear in it.",
  always: (w) => {
    const result = w.the(Application).state.lastSchema;
    return !result || result.fields.every((field) => w.the(Shard).state.activeFacts.some((fact) => fact.field === field.field && fact.validFrom <= result.snapshotSeq));
  },
});
const aFieldIsObserved = defineProperty("aFieldIsObserved", {
  description: "A written field can be observed.",
  reachable: (w) => (w.the(Application).state.lastSchema?.fields.length ?? 0) > 0,
});

const writeThenObserve = defineScenario("Write a new field, then observe it", {
  description: "Writing a fact adds its field and value tag; the next getSchema derives the inventory from active_facts at a leased snapshot.",
  run(s) {
    const app = s.the(Application);
    s.act(app, "write", { field: "wiki:page:crew", valueTag: "reference", retraction: false });
    s.settle();
    s.act(app, "getSchema");
    s.settle();
  },
});
const retractLastType = defineScenario("A retraction removes the last observed type", {
  description: "Retracting the only active assertion closes its version: a later snapshot no longer reports that field/tag pair, and the old fact stays.",
  run(s) {
    const app = s.the(Application);
    s.act(app, "write", { field: "wiki:page:crew", valueTag: "reference", retraction: false });
    s.settle();
    s.act(app, "write", { field: "wiki:page:crew", valueTag: "reference", retraction: true });
    s.settle();
    s.act(app, "getSchema");
    s.settle();
  },
});

export default defineSpec({
  name: "Observe the fields present in a Poneglyph graph",
  description: "A graph has no registered schema: getSchema derives its fields and value tags from the active facts at one leased snapshot.",
  actors: [Application, Worker, Facade, Ledger, Tree, Shard],
  limits: [roots, fanout, scanTimeout, leaseLifetime, maxPairs, maxResponse],
  properties: [schemaMatchesItsSnapshot, responseFollowsLeaseRelease, noUnpublishedFactIsObserved, aFieldIsObserved],
  scenarios: [writeThenObserve, retractLastType],
});
