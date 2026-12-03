import { describe, expect, it } from "vitest";
import { parseFactDraft } from "../src/domain/fact.js";
import type { FactDraft } from "../src/domain/fact.js";
import type { FactSource, FactTuple, FieldIndex } from "../src/datalog/fact-source.js";
import type { Uri } from "../src/domain/identifiers.js";
import { parseDatalogQuery } from "../src/datalog/parser.js";
import type { DatalogValue } from "../src/datalog/value.js";
import { evaluateDatalog, QueryResultLimitExceeded, type Binding } from "../src/datalog/evaluator.js";
import { InMemoryFactSource } from "./support/in-memory-fact-source.js";

function unwrap<T>(result: { ok: true; value: T } | { ok: false; error: { message: string } }): T {
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
}

function fact(entity: string, field: string, value: unknown, source = "agent:one-piece-test"): FactDraft {
  return unwrap(parseFactDraft({
    source,
    entity,
    field,
    value,
    retraction: false,
  }));
}

function stringValue(binding: Binding, variable: string): string {
  const value = binding.get(variable);
  if (value?.type !== "string") throw new Error(`expected string binding for ${variable}`);
  return value.value;
}

async function collect<T>(values: AsyncIterable<T>): Promise<T[]> {
  const result: T[] = [];
  for await (const value of values) result.push(value);
  return result;
}

const onePieceFacts = [
  fact("wiki:crew:straw-hats", "wiki:crew:captain", { type: "reference", value: "wiki:person:luffy" }),
  fact("wiki:crew:straw-hats", "wiki:crew:second", { type: "reference", value: "wiki:person:zoro" }),
  fact("wiki:person:luffy", "wiki:person:name", { type: "text", value: "Monkey D. Luffy" }),
  fact("wiki:person:zoro", "wiki:person:name", { type: "text", value: "Roronoa Zoro" }),
  fact("wiki:crew:blackbeard", "wiki:crew:captain", { type: "reference", value: "wiki:person:teach" }),
  fact("wiki:crew:blackbeard", "wiki:crew:second", { type: "reference", value: "wiki:person:shiryu" }),
  fact("wiki:person:teach", "wiki:person:name", { type: "text", value: "Marshall D. Teach" }),
  fact("wiki:person:shiryu", "wiki:person:name", { type: "text", value: "Shiryu" }),
];

describe("bounded positive Datalog subset", () => {
  it("parses the current Poneglyph relation syntax and string builtins", () => {
    const query = unwrap(parseDatalogQuery(
      'wiki:crew:captain(Crew, Captain), wiki:person:name(Captain, Name), contains(Name, "Monkey")',
    ));

    expect(query.facts).toHaveLength(2);
    expect(query.constraints).toHaveLength(1);
    expect(query.constraints[0]?.name).toBe("contains");
  });

  it("reads a field bare or in single quotes as the same relation, and needs the quotes for other characters", () => {
    const bare = unwrap(parseDatalogQuery("todo:task-list(Task, List), app:task.estimate_hours(Task, Hours)"));
    const quoted = unwrap(parseDatalogQuery("'todo:task-list'(Task, List), 'app:task.estimate_hours'(Task, Hours)"));
    expect(bare.facts.map((fact) => fact.predicate)).toEqual(["todo:task-list", "app:task.estimate_hours"]);
    expect(bare.facts).toEqual(quoted.facts);
    expect(parseDatalogQuery("https://schema.org/name(Thing, Name)").ok).toBe(false);
    expect(unwrap(parseDatalogQuery("'https://schema.org/name'(Thing, Name)")).facts[0]?.predicate).toBe("https://schema.org/name");
  });

  it("executes a multi-hop One Piece crew/name query and pushes bound entity keys down", async () => {
    const source = new InMemoryFactSource(onePieceFacts);
    const query = unwrap(parseDatalogQuery(
      'wiki:crew:captain(Crew, Captain), wiki:crew:second(Crew, Second), ' +
      'wiki:person:name(Captain, CaptainName), wiki:person:name(Second, SecondName), ' +
      'contains(CaptainName, "Monkey")',
    ));

    const rows = await collect(evaluateDatalog(query, source));
    expect(rows).toHaveLength(1);
    const first = rows[0];
    if (first === undefined) throw new Error("expected row");
    expect(stringValue(first, "Crew")).toBe("wiki:crew:straw-hats");
    expect(stringValue(first, "CaptainName")).toBe("Monkey D. Luffy");
    expect(stringValue(first, "SecondName")).toBe("Roronoa Zoro");

    expect(source.lookups[0]?.field).toBe("wiki:crew:captain");
    expect(source.lookups).toContainEqual({
      field: "wiki:crew:second",
      entity: { type: "string", value: "wiki:crew:straw-hats" },
    });
    expect(source.lookups).toContainEqual({
      field: "wiki:person:name",
      entity: { type: "string", value: "wiki:person:luffy" },
    });
  });

  it("bounds concurrent final joins and preserves repeated lookup rows", async () => {
    const luffy = "wiki:onepiece:page:luffy";
    const targets = ["Nami", "Zoro", "Robin", "Chopper", "Sanji"];
    const facts = [
      fact(luffy, "wiki:page:title", { type: "text", value: "Monkey D. Luffy" }),
      fact(luffy, "wiki:page:link", { type: "text", value: "Nami" }, "wiki:source:first"),
      fact(luffy, "wiki:page:link", { type: "text", value: "Nami" }, "wiki:source:second"),
      ...targets.slice(1).map((title) => fact(luffy, "wiki:page:link", { type: "text", value: title })),
      ...targets.map((title) => fact(`wiki:onepiece:page:${title.toLowerCase()}`, "wiki:page:title", { type: "text", value: title })),
    ];
    const stored = new InMemoryFactSource(facts);
    let activeFinalScans = 0;
    let maxConcurrentFinalScans = 0;
    let releaseScans!: () => void;
    const scanGate = new Promise<void>((resolve) => { releaseScans = resolve; });
    const scanFallback = setTimeout(releaseScans, 100);
    const source: FactSource = {
      scan(lookup, signal) {
        const finalLookup = lookup.field === "wiki:page:title" && lookup.entity === undefined
          && lookup.value?.type === "string" && lookup.value.value !== "Monkey D. Luffy";
        if (!finalLookup) return stored.scan(lookup, signal);

        activeFinalScans += 1;
        maxConcurrentFinalScans = Math.max(maxConcurrentFinalScans, activeFinalScans);
        if (activeFinalScans === 4) releaseScans();
        return (async function* () {
          try {
            await scanGate;
            yield* stored.scan(lookup, signal);
          } finally {
            activeFinalScans -= 1;
          }
        })();
      },
    };
    const query = unwrap(parseDatalogQuery(
      'wiki:page:title(Page, "Monkey D. Luffy"), wiki:page:link(Page, TargetTitle), wiki:page:title(TargetPage, TargetTitle)',
    ));

    let rows: Binding[];
    try {
      rows = await collect(evaluateDatalog(query, source));
    } finally {
      clearTimeout(scanFallback);
    }
    const triples = rows.map((row) => [stringValue(row, "Page"), stringValue(row, "TargetTitle"), stringValue(row, "TargetPage")]).sort((a, b) => a.join("\0").localeCompare(b.join("\0")));
    const nami = [luffy, "Nami", "wiki:onepiece:page:nami"];
    expect(triples).toEqual([nami, nami, ...targets.slice(1).map((title) => [luffy, title, `wiki:onepiece:page:${title.toLowerCase()}`])].sort((a, b) => a.join("\0").localeCompare(b.join("\0"))));
    expect(maxConcurrentFinalScans).toBe(4);
    expect(activeFinalScans).toBe(0);
  });

  it("batches final lookup values without collapsing duplicate prefix rows", async () => {
    const luffy = "wiki:onepiece:page:luffy";
    const targets = ["Nami", "Zoro", "Robin", "Chopper", "Sanji"];
    const stored = new InMemoryFactSource([
      fact(luffy, "wiki:page:title", {type: "text", value: "Monkey D. Luffy"}),
      fact(luffy, "wiki:page:link", {type: "text", value: "Nami"}, "wiki:source:first"),
      fact(luffy, "wiki:page:link", {type: "text", value: "Nami"}, "wiki:source:second"),
      ...targets.slice(1).map(title => fact(luffy, "wiki:page:link", {type: "text", value: title})),
      ...targets.map(title => fact(`wiki:onepiece:page:${title.toLowerCase()}`, "wiki:page:title", {type: "text", value: title})),
    ]);
    const valueSets: DatalogValue[][] = [];
    const source: FactSource = {
      scan: (lookup, signal) => stored.scan(lookup, signal),
      scanValues(lookup, signal) {
        valueSets.push([...lookup.values]);
        const wanted = new Set(lookup.values.map(value => JSON.stringify([value.type, value.value])));
        return (async function* () {
          for await (const tuple of stored.scan({field: lookup.field}, signal)) {
            if (wanted.has(JSON.stringify([tuple.value.type, tuple.value.value]))) yield tuple;
          }
        })();
      },
    };
    const query = unwrap(parseDatalogQuery(
      'wiki:page:title(Page, "Monkey D. Luffy"), wiki:page:link(Page, TargetTitle), wiki:page:title(TargetPage, TargetTitle)',
    ));

    const rows = await collect(evaluateDatalog(query, source));
    const triples = rows.map(row => [stringValue(row, "Page"), stringValue(row, "TargetTitle"), stringValue(row, "TargetPage")]).sort((a, b) => a.join("\0").localeCompare(b.join("\0")));
    const nami = [luffy, "Nami", "wiki:onepiece:page:nami"];
    expect(triples).toEqual([nami, nami, ...targets.slice(1).map(title => [luffy, title, `wiki:onepiece:page:${title.toLowerCase()}`])].sort((a, b) => a.join("\0").localeCompare(b.join("\0"))));
    expect(valueSets).toHaveLength(1);
    expect(valueSets[0]?.map(value => value.value).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))).toEqual([...targets].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
  });

  it("drains a final-scan wave and rejects instead of emitting partial rows on failure", async () => {
    const luffy = "wiki:onepiece:page:luffy";
    const targets = ["Nami", "Zoro", "Robin", "Chopper"];
    const stored = new InMemoryFactSource([
      fact(luffy, "wiki:page:title", { type: "text", value: "Monkey D. Luffy" }),
      ...targets.map((title) => fact(luffy, "wiki:page:link", { type: "text", value: title })),
      ...targets.map((title) => fact(`wiki:onepiece:page:${title.toLowerCase()}`, "wiki:page:title", { type: "text", value: title })),
    ]);
    let settledFinalScans = 0;
    const source: FactSource = {
      scan(lookup, signal) {
        const finalLookup = lookup.field === "wiki:page:title" && lookup.entity === undefined
          && lookup.value?.type === "string" && lookup.value.value !== "Monkey D. Luffy";
        if (!finalLookup) return stored.scan(lookup, signal);
        return (async function* () {
          try {
            await Promise.resolve();
            if (lookup.value?.type === "string" && lookup.value.value === "Robin") throw new Error("injected final-scan failure");
            yield* stored.scan(lookup, signal);
          } finally {
            settledFinalScans += 1;
          }
        })();
      },
    };
    const query = unwrap(parseDatalogQuery(
      'wiki:page:title(Page, "Monkey D. Luffy"), wiki:page:link(Page, TargetTitle), wiki:page:title(TargetPage, TargetTitle)',
    ));
    let emittedRows = 0;

    const run = async () => {
      for await (const _row of evaluateDatalog(query, source)) emittedRows += 1;
    };
    await expect(run()).rejects.toThrow("injected final-scan failure");
    expect(emittedRows).toBe(0);
    expect(settledFinalScans).toBe(4);
  });

  it("matches the existing One Piece D. name query and prefix/suffix constraints", async () => {
    const source = new InMemoryFactSource([
      fact("wiki:person:luffy", "wiki:page:type", { type: "text", value: "character" }),
      fact("wiki:person:luffy", "wiki:page:title", { type: "text", value: "Monkey D. Luffy" }),
      fact("wiki:person:law", "wiki:page:type", { type: "text", value: "character" }),
      fact("wiki:person:law", "wiki:page:title", { type: "text", value: "Trafalgar D. Water Law" }),
      fact("wiki:person:zoro", "wiki:page:type", { type: "text", value: "character" }),
      fact("wiki:person:zoro", "wiki:page:title", { type: "text", value: "Roronoa Zoro" }),
    ]);
    const nameQuery = unwrap(parseDatalogQuery(
      'wiki:page:type(Person, "character"), wiki:page:title(Person, Name), contains(Name, " D. ")',
    ));
    const nameRows = await collect(evaluateDatalog(nameQuery, source));
    expect(nameRows.map((row) => stringValue(row, "Name")).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))).toEqual([
      "Monkey D. Luffy",
      "Trafalgar D. Water Law",
    ]);

    const prefixSuffixQuery = unwrap(parseDatalogQuery(
      'wiki:page:title(Person, Name), startsWith(Name, "Monkey"), endsWith(Name, "Luffy")',
    ));
    expect(await collect(evaluateDatalog(prefixSuffixQuery, source))).toHaveLength(1);
  });

  it("explodes list-valued facts into one relation tuple per item", async () => {
    const source = new InMemoryFactSource([
      fact("wiki:crew:straw-hats", "wiki:crew:aliases", {
        type: "list",
        value: [
          { type: "text", value: "Straw Hats" },
          { type: "text", value: "Mugiwara" },
        ],
      }),
    ]);
    const query = unwrap(parseDatalogQuery('wiki:crew:aliases(Crew, "Mugiwara")'));

    const rows = await collect(evaluateDatalog(query, source));
    expect(rows).toHaveLength(1);
    const first = rows[0];
    if (first === undefined) throw new Error("expected row");
    expect(stringValue(first, "Crew")).toBe("wiki:crew:straw-hats");
  });

  it("enforces repeated-variable joins and typed integer comparisons", async () => {
    const source = new InMemoryFactSource([
      fact("wiki:person:luffy", "wiki:person:parent", { type: "reference", value: "wiki:person:dragon" }),
      fact("wiki:person:luffy", "wiki:person:age", { type: "number", value: "19" }),
      fact("wiki:person:dragon", "wiki:person:age", { type: "number", value: "55" }),
    ]);
    const query = unwrap(parseDatalogQuery(
      'wiki:person:parent(Person, Parent), wiki:person:age(Person, Age), Age >= 18',
    ));

    const rows = await collect(evaluateDatalog(query, source));
    expect(rows).toHaveLength(1);
    const first = rows[0];
    if (first === undefined) throw new Error("expected row");
    expect(stringValue(first, "Person")).toBe("wiki:person:luffy");
    expect(rows[0]?.get("Age")).toEqual({ type: "integer", value: "19", fact: { type: "number", value: "19" } });
    expect(rows[0]?.get("Parent")?.fact).toEqual({ type: "reference", value: "wiki:person:dragon" });

    const repeated = unwrap(parseDatalogQuery('wiki:person:parent(Person, Person)'));
    expect(await collect(evaluateDatalog(repeated, source))).toHaveLength(0);
  });

  it("compares integers of any size and decimals as numbers, and matches each by its own kind", async () => {
    const big = "1" + "0".repeat(40);
    const source = new InMemoryFactSource([
      fact("shop:item:a", "shop:item:price", { type: "decimal", value: "2" }),
      fact("shop:item:b", "shop:item:price", { type: "decimal", value: "10.5" }),
      fact("shop:item:c", "shop:item:price", { type: "number", value: "2" }),
      fact("shop:item:d", "shop:item:price", { type: "number", value: big }),
    ]);
    const items = async (datalog: string) =>
      (await collect(evaluateDatalog(unwrap(parseDatalogQuery(datalog)), source))).map((row) => stringValue(row, "Item")).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    // A literal matches values of its own kind: 2.0 is the decimal two, and 2 the integer.
    expect(await items("shop:item:price(Item, 2.0)")).toEqual(["shop:item:a"]);
    expect(await items("shop:item:price(Item, 2)")).toEqual(["shop:item:c"]);
    // Comparisons, = among them, take integers and decimals by value.
    expect(await items("shop:item:price(Item, P), P = 2")).toEqual(["shop:item:a", "shop:item:c"]);
    expect(await items("shop:item:price(Item, P), P > 2.25")).toEqual(["shop:item:b", "shop:item:d"]);
    expect(await items(`shop:item:price(Item, P), P >= ${big}`)).toEqual(["shop:item:d"]);
    expect(await items("shop:item:price(Item, P), P < 1.05e1")).toEqual(["shop:item:a", "shop:item:c"]);
  });

  it("rejects unsafe, unsupported, and unbounded query forms during parsing", () => {
    expect(parseDatalogQuery("contains(Name, \"D.\")").ok).toBe(false);
    expect(parseDatalogQuery("!wiki:crew:captain(Crew, Captain)").ok).toBe(false);
    expect(parseDatalogQuery("wiki:crew:captain(Crew)").ok).toBe(false);
    expect(parseDatalogQuery("wiki:crew:captain(Crew, Captain), Captain > Unknown").ok).toBe(false);
    expect(parseDatalogQuery("wiki:crew:captain(Crew, Captain), contains(_, \"D.\")").ok).toBe(false);
    expect(parseDatalogQuery("wiki:crew:captain(Crew, Captain), matchesRegex(Captain, \".*\")").ok).toBe(false);
  });

  it("streams results and enforces a caller-visible result cap", async () => {
    const source = new InMemoryFactSource([
      fact("wiki:person:luffy", "wiki:person:name", { type: "text", value: "Monkey D. Luffy" }),
      fact("wiki:person:zoro", "wiki:person:name", { type: "text", value: "Roronoa Zoro" }),
    ]);
    const query = unwrap(parseDatalogQuery("wiki:person:name(Person, Name)"));
    const rows = evaluateDatalog(query, source, { maxResults: 1 });

    await expect(collect(rows)).rejects.toBeInstanceOf(QueryResultLimitExceeded);
  });

  it("joins over a field index across batches, in the order lookups per entity give", async () => {
    // More entities than one batch of bindings holds, each with a name and two kinds, some without.
    const facts = Array.from({ length: 5_000 }, (_, i) => [
      fact(`app:e:${i}`, "app:name", { type: "text", value: `entity ${i}` }),
      ...(i % 7 === 0 ? [] : [fact(`app:e:${i}`, "app:kind", { type: "text", value: `kind ${i % 3}` }), fact(`app:e:${i}`, "app:kind", { type: "text", value: "any" })]),
    ]).flat();
    const lookups: string[] = [];
    class Indexed extends InMemoryFactSource {
      async fieldIndex(lookup: Readonly<{ field: Uri; lookups: number }>): Promise<FieldIndex | null> {
        lookups.push(`${lookup.field} ${lookup.lookups}`);
        const index = new Map<string, FactTuple[]>();
        for await (const tuple of this.scan({ field: lookup.field })) index.set(tuple.entity.value, [...(index.get(tuple.entity.value) ?? []), tuple]);
        return index;
      }
    }
    const query = unwrap(parseDatalogQuery(`app:name(S, N), app:kind(S, K), K = "any"`));
    const rows = (bindings: Binding[]) => bindings.map((b) => [stringValue(b, "S"), stringValue(b, "N"), stringValue(b, "K")].join(" | "));
    const indexed = rows(await collect(evaluateDatalog(query, new Indexed(facts), { maxResults: 100_000 })));
    const perEntity = rows(await collect(evaluateDatalog(query, new InMemoryFactSource(facts), { maxResults: 100_000 })));

    expect(indexed).toEqual(perEntity);
    expect(indexed).toHaveLength(5_000 - Math.ceil(5_000 / 7));
    // Batches of 256, then 4,096 bindings: the kinds' index served each, asked with the lookups so far.
    expect(lookups).toEqual(["app:kind 256", "app:kind 4352", "app:kind 5000"]);
  });
});
