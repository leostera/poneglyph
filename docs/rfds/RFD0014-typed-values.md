# RFD0014: Typed values, from the write to the answer

## Status

Draft (2026-12-01), built and tested locally; not published. The owner asked why the code API modelled values as strings: "I expected Value to be like `type Value = { type: "number", value: integer } | same for string, bool, uri, etc` like all the values we support in poneglyph first-class". Then the owner decided the types and the API: "we should make a distinction between a Number (an integer of any size, basically a BigInt), or a Decimal (a float of any precision) too, and returned values via the typed api should be casted to their closest typed values (so a bool value becomes an actual javascript true/false and not a stringy version of it)". The rest is the assistant's design, and the owner has not reviewed it: the canonical forms, instants in UTC, decimals as strings in code, how queries match and compare, and how agents' results encode what JSON cannot hold.

## Summary

A value keeps its own type from the write to the answer. `number` is an integer of any size and `decimal`, new, a decimal of any precision. Each type is stored in one canonical form, so equal values are one value, however a write gave them. The typed API returns each value as the JavaScript value closest to it: graph handles, the one-shot query, the HTTP client and agents' code. That means a bigint, a boolean, a Date, a Uint8Array, or a string for text, references and decimals. HTTP and the console's API carry the tagged values as stored. Queries match each kind as its own, and compare integers and decimals by value.

## Context

Until now, `number` was a signed 64-bit integer, and the query layer saw every value as `{ type: "string" | "integer", value: string }`. Rows returned that shape. A boolean came back as the string `"true"`, a date as a string, and a reference looked the same as text. The agents' API typed values the same way. A `date_time` kept the offset it was written with, so one instant written with two offsets was two values, and `before` and `after`, which compare strings, ordered such values wrongly.

JavaScript sets the limits:

- **It has no exact decimal.** A `number` keeps 15 to 17 significant digits, and `0.1 + 0.2` is not `0.3`.
- **A `number` is exact up to 2^53.** A bigint is exact at any size, but `JSON.stringify` and `Response.json` throw on one: "TypeError: Do not know how to serialize a BigInt".
- **workerd has no `Temporal`** (`typeof Temporal` is `"undefined"`), so instants are `Date`s.
- **Workers RPC carries bigints, Dates and Uint8Arrays both ways, nested too.** This was probed in Miniflare at compatibility date 2026-10-13.

In Node, BigInt parses 1,000 digits in 0.01 ms and prints them in 0.03 ms. At 1,000,000 digits it takes 66 ms and 165 ms. A transaction's 1,000,000 bytes and a query's 8,192 characters bound how large an integer gets.

## Decision

1. **Eleven value types:** `text`, `number`, `decimal`, `boolean`, `date`, `date_time`, `bytes`, `reference`, `list`, `map` and `null`. `decimal` is new, and so is its value type, `schema:value:decimal` ([RFD0013](RFD0013-schemas.md)). `number` is like `xsd:integer`, and `decimal` like `xsd:decimal`.
2. **Each type has one canonical form, and a write may give it in several:**

   | Type | A write gives | Stored as |
   | --- | --- | --- |
   | `number` | a bigint, a safe integer, or its digits: `2n ** 70n`, `42`, `"-42"` | its digits, `-?(0\|[1-9][0-9]*)`, never `-0` |
   | `decimal` | a finite number, or a string in JSON's number syntax: `1.5`, `"19.90"`, `"15e-1"` | written out, with no exponent and no trailing zero: `"1.5"`, `"19.9"`, `"0"` |
   | `date_time` | a `Date`, or RFC 3339 with an offset: `"1997-07-22T09:00:00+09:00"` | UTC to the millisecond: `"1997-07-22T00:00:00.000Z"` |
   | `date` | a `Date`, which gives its UTC day, or `"YYYY-MM-DD"` | `"YYYY-MM-DD"` |
   | `bytes` | a `Uint8Array`, or byte values | byte values |

   A write is refused if it gives a JavaScript number past 2^53 or a fraction as a `number`, a decimal of more than 1,000,000 digits written out, or an instant outside the years 0000 to 9999. The error says what to pass instead. Digits below a millisecond, and the offset, are dropped.
3. **The typed API returns JavaScript values:**

   | Type | Code gets |
   | --- | --- |
   | `text`, `reference` | a string |
   | `number` | a bigint |
   | `decimal` | a string of its digits, since JavaScript has no exact decimal |
   | `boolean` | `true` or `false` |
   | `date` | a `Date` at its midnight in UTC |
   | `date_time` | a `Date` |
   | `bytes` | a `Uint8Array` |
   | `list`, `map` | an array, or an object, of values |
   | `null` | `null` |

   Every such value can be written back as itself, and is then the same value. `Value`, `FactValueInput` and `toValue` are exported from `@leostera/poneglyph`.
4. **The wire carries tagged values, as stored.** HTTP, the console's API and storage's rows hold FactValues. A row holds, for each variable, the fact value from the first atom that binds the variable, in query order. Entities come back as references, and a list fact gives the item that matched. The HTTP client turns rows into JavaScript values. An app's handle does so in the instance, and RPC carries them.
5. **Queries match each kind as its own, and compare numbers by value.**
   - An atom matches an integer literal against integers, a decimal literal (one with a point or an exponent) against decimals, and a string against everything else by its text. `2` is not `2.0`.
   - `"open"` matches text and references alike, `"true"` matches a boolean, and a date or an instant matches its canonical text.
   - `=`, `<`, `<=`, `>` and `>=` compare integers and decimals by value, whatever their sizes, so `2 = 2.0` holds. Strings compare by Unicode scalar value.
   - Instants have one fixed-width UTC form, so `before` and `after` order them in time.
   - Integer literals may be of any size.
6. **Index segments name a decimal's kind.** An AVE entry's kind is 0 for a string, 1 for an integer and 2 for a decimal, keyed `s:`, `i:` and `d:`. Format-3 segments, which hold only kinds 0 and 1, read as they did. After its key, a lookup checks each entry's kind, so a decimal and a text with the same characters never answer for each other.
7. **Agents' code gets JavaScript values too, and its result is JSON.** In the sandbox, `query` and `entity` return the same values as an app's handle. `execute` encodes what it returns as follows:
   - a bigint becomes a number while exact (up to 2^53 − 1), and a string of its digits past that;
   - a `Date` becomes its ISO string;
   - a `Uint8Array` becomes an array of bytes;
   - a `Map` becomes an object, and a `Set` an array.

   The tool's description says so. Its types give `Value` as `string | bigint | boolean | null | Date | Uint8Array | Value[] | { [key: string]: Value }`.

## Validation

- **`tests/fact-model.test.ts`** covers each canonical form and each refusal: `"01"`, `"-0"`, `2 ** 53` and a fraction as a `number`; `"1."`, `".5"`, `"1e1000001"` as a decimal; an instant without an offset, or out of range once in UTC. It also covers ordering integers and decimals of any size by value, and `toValue` for every type, whose values parse back to the same FactValues.
- **`tests/datalog.test.ts`** covers a 41-digit integer, `1.05e1`, and literals that match only their own kind but compare across kinds.
- **`tests/storage/query.test.ts`** answers like an in-memory oracle across flushes and compaction, on a field that holds integers, decimals and text with the same characters. It caught a bug: the search within a segment's block (`entriesUnder`) read a decimal's kind as text, so lookups missed decimals once they were flushed.
- **`tests/node/rpc.test.ts`** writes a 2^70 bigint, `"19.90"`, an instant at `+09:00`, bytes and a boolean through a binding. It reads them back as JavaScript values, and writing them back retracts the same five facts.
- **`tests/node/properties.test.ts`** runs random histories through the binding against an independent model that writes every scalar type, some in several forms: `7n` and `"7"`, `"1.50"`, `1.5` and `"15e-1"`, an offset and a `Date`. A retraction in one form retracts an assertion in another.
- **`tests/node/http.test.ts`** covers the agents' JSON encoding, and a field whose range is a value type.

Each mechanism was disabled once, to see a test fail:

- decimals keeping trailing zeros;
- instants keeping their offsets;
- integers unifying with equal decimals;
- `=` comparing as atoms match;
- negatives ordered as their magnitudes;
- fractions ordered by length;
- numbers returned as digits;
- agents getting every bigint as digits.

Keying decimals as text in the index fails no test, and cannot: the kind check after the lookup keeps answers right, and the key only narrows what a lookup reads.

In the console, the dev harness's `tasks` graph holds a value of each type, and the entity, query and schema pages show each as its type reads. The One Piece pool's expected answers were computed again from the corpus with `bench/onepiece.ts digests`. All 1,612 queries keep their row counts. 1,505 digests changed with the rows' tags; the 17 empty answers and the 90 queries that bind no variable did not.

## Alternatives

- **A 64-bit integer and a double.** These are native to JavaScript and to many stores. But a double is not exact, and the owner asked for integers of any size.
- **Decimals as JavaScript numbers in code.** They lose digits past about 15 and round in binary: `0.1` is not one tenth. A string keeps every digit, and an app that needs arithmetic picks its own decimal library.
- **Tagged values in code too.** These are exact, and safe to put in JSON. But code reads `.value` everywhere, and a boolean is still not a boolean. The owner asked for JavaScript values.
- **Instants with their offsets.** These keep what the writer said. But they make one instant several values, and their strings misorder. The offset of a meeting is a fact of its own.
- **`Temporal`.** It is not in workerd.
- **Agents' bigints always as strings.** That would be one type for every number. But a count of 3 would read as `"3"`. The description says where the switch happens.

## Open

- **Typed literals in queries.** A date, an instant, a boolean or a reference is written as its text, and an instant only in its canonical UTC form: `"1997-07-22T09:00:00+09:00"` matches nothing. A literal syntax per type would also tell a reference from text.
- **Values stored before this change.** A `date_time` written with an offset, or with digits below a millisecond, keeps that form. A retraction is now given in UTC, so it misses such a fact. This is a hard cutover, and no migration rewrites them. Numbers were already canonical, and decimals did not exist.
- **Range scans.** `<` and `>` filter what a lookup reads. The index has no range scans by value yet.
- **Arithmetic and aggregates.** The Datalog has none, so decimals need none yet.

## References

- `packages/poneglyph/src/domain/numbers.ts`: integers and decimals, their canonical forms, and `compareNumbers`.
- `packages/poneglyph/src/domain/fact-value.ts`: `FactValue`, `FactValueInput`, `Value` and `toValue`.
- `packages/poneglyph/src/datalog/{value,parser,evaluator}.ts`: what a value matches by, literals, and comparisons.
- `packages/poneglyph/src/storage/{segment,source,operations}.ts`: AVE kinds, lookups and rows.
- `packages/poneglyph/src/{client.ts,server/index.ts,server/mcp.ts}`: the HTTP client, the RPC handles, and the agents' API and encoding.
- [RFD0013](RFD0013-schemas.md), schemas; [RFD0012](RFD0012-console-and-agents.md), the console and agents.
- [XML Schema 1.1 datatypes](https://www.w3.org/TR/xmlschema11-2/) (`xsd:integer`, `xsd:decimal`, `xsd:dateTime`), [RFC 3339](https://www.rfc-editor.org/rfc/rfc3339), [RFC 8259](https://www.rfc-editor.org/rfc/rfc8259) (JSON's number syntax).
