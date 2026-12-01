# RFD0013: Schemas, declared as facts

## Status

Draft (2026-12-01), built in the console and shown on a local instance; not published. The owner asked for schema definitions "in more RDF/OWL style", so the Schema tab shows "what are fields, what are entity classes, what are values", with a page for each: a field's docstring, label, domain, range and transitivity, and a class's docstring, label and hierarchy. The owner also chose the namespace: "a schema:* namespace that has all the vocabulary we support for describing schemas", not `rdfs:*` or `owl:*`. The rest is the assistant's design, and the owner has not reviewed it.

## Summary

A graph's schema is facts. Its classes, fields and value types are entities, and facts in the `schema:*` fields describe them: a label, a doc, a class's superclasses, a field's domain, range and characteristics. An app writes them with `transact`, like any facts, and reads them with Datalog. Each `schema:*` term means what one RDF Schema or OWL term means. A schema describes a graph and never refuses a write: the console reads it, and checks the graph's facts against it.

## Context

Until now, the Schema tab listed the fields a graph's active facts use, with the tags of their values (`getSchema`, [RFD0008](RFD0008-fast-state-facts.md)). It said "Poneglyph has no schema to declare". Nothing told a reader what a field means, which entities it describes, or what its values should be, and nothing named a graph's kinds of entities.

Three facts shaped the design:

- **Poneglyph's facts are RDF's triples.** A fact is an entity, a field and a value; any id can be an entity, fields included (the owner's identifier shape, to be written up as RFD0010: `onepiece:pirate:affiliation` is "a field _and_ an entity"). RDF Schema and OWL describe vocabularies with triples about classes and properties, so a schema can be facts with no new storage.
- **Graphs already name their kinds.** The One Piece corpus types every subject with `onepiece:kind`, whose values are `onepiece:kind:character` and three more, and names it with `onepiece:name`. The console guessed both by the fields' names.
- **Writes are blind and partitioned** ([RFD0008](RFD0008-fast-state-facts.md)). A partition commits a write without reading the graph, so checking each write against a schema would put the schema on the write path.

## Decision

1. **A schema is facts in the `schema:*` fields.** Nothing is registered and nothing new is stored. Re-stating a schema changes nothing, since a fact is active when its last write asserts it; retracting a declaration retires it. A schema's facts name their schema as their source, such as `onepiece:schema:v1`.
2. **The vocabulary**, each term in the `{ns}:{kind}:{path}` shape the owner chose for identifiers (RFD0010, not yet written), exported as `SCHEMA` and `valueType(tag)` from `@leostera/poneglyph`:

   | Term | Says | Like |
   | --- | --- | --- |
   | `schema:kind:class` | a class: a kind of entity | `owl:Class` |
   | `schema:kind:field` | a field | `rdf:Property` |
   | `schema:kind:value` | a value type | `rdfs:Datatype` |
   | `schema:kind:entity` | anything | `owl:Thing` |
   | `schema:entity:type` | a class the entity is an instance of | `rdf:type` |
   | `schema:entity:label` | the name people know it by | `rdfs:label` |
   | `schema:entity:doc` | what it is | `rdfs:comment` |
   | `schema:entity:deprecated` | no longer to be used | `owl:deprecated` |
   | `schema:class:subclass_of` | a class it is a kind of; transitive | `rdfs:subClassOf` |
   | `schema:field:domain` | the class of the entities it describes | `rdfs:domain` |
   | `schema:field:range` | a class, or a value type, of its values | `rdfs:range` |
   | `schema:field:subfield_of` | a broader field; transitive | `rdfs:subPropertyOf` |
   | `schema:field:inverse_of` | the field that says it from the other end | `owl:inverseOf` |
   | `schema:field:functional` | true: one value per entity at most | `owl:FunctionalProperty` |
   | `schema:field:inverse_functional` | true: a value identifies its entity | `owl:InverseFunctionalProperty` |
   | `schema:field:transitive` | true: A to B and B to C mean A to C | `owl:TransitiveProperty` |
   | `schema:field:symmetric` | true: A to B means B to A | `owl:SymmetricProperty` |
   | `schema:value:text` and the rest | one per fact value tag: `text`, `number`, `decimal`, `boolean`, `date`, `date_time`, `bytes`, `reference`, `list`, `map`, `null` ([RFD0014](RFD0014-typed-values.md)) | `xsd:string`, `xsd:integer`, `xsd:decimal`, … |

   Poneglyph defines these terms, and no graph's facts change them.
3. **A term's kind is its type fact, else what the schema's use of it implies,** as RDF Schema infers it: what has a domain, a range or a characteristic is a field; what is a domain, a range or a superclass is a class, or a value type when it is one; a field the facts use is a field. A term the facts use but the schema says nothing of is *not declared*.
4. **A graph says which fields type and name its entities by subfields.** `onepiece:kind` is a subfield of `schema:entity:type`, and `onepiece:name` of `schema:entity:label`. A class's instances are the entities that name it, or a class below it, in Type or any field below it. Names come from Label and the fields below it, and from a field that reads as a name only when a graph declares none.
5. **A schema describes; it never refuses a write.** The world is open, as in RDF: a fact outside a field's domain or range is a finding, not an error. The console checks a field's first 10,000 facts against its declarations: their entities' classes against the domain, their values' classes against a class range, their value tags against a value type range, repeated values of a functional field and shared values of an inverse functional one.
6. **Queries see stated facts only.** Transitive fields, subclasses, subfields and inverses are declared and shown; the query engine draws no inferences from them (its Datalog has no rules). The console computes a class's instances and hierarchy itself.
7. **Reading a schema is 21 queries.** One per kind for the type facts; labels, docs and deprecation on typed terms only, since instances may hold labels by the million; and one per definition field, which only schema terms hold. A term's labels and docs are read only once it has a type fact.
8. **The console shows it.** The Schema tab lists classes as a tree, fields with domain, range, the value tags in use and their characteristics, and every value type; Poneglyph's own terms that a graph uses are listed apart. Each term has a page: a class's definition, hierarchy, fields (inherited ones too), the fields that point at it, and its instances; a field's definition, how its facts fit, and its facts; a value type's literal and the fields that use it. An undeclared term's page shows the facts that would declare it. An entity's page names its classes and its fields by their labels, linking to their definitions.

## Validation

`tests/node/vocabulary.test.ts` covers reading schema facts into terms: declared, inferred, built-in and undeclared terms, symmetric inverses, type and label fields, and cycles. `tests/node/http.test.ts` declares a library's schema through a binding and reads it back through the console's API: a subclass's instances counted in its superclass, names from a subfield of Label, a functional field with two values, a fact outside the domain, an entity with no class, a reference outside the range, and a text in a field whose range is Number. Each check was disabled once to see its test fail.

On the local console (`bun run dev -- --schema`), the One Piece schema of 115 facts declares 5 classes and 17 fields. It reads in under 0.1 s; a class's or a field's usage in 30 to 390 ms, Subject's 4,246 instances (1,537 direct) in 0.17 s. The checks found what the corpus holds: 16 of `onepiece:member_of`'s 635 facts are about subjects of no narrower kind and 4 about crews, one of `onepiece:captain`'s 133 is about a subject, 3 point at subjects, and no wiki page names a class.

## Alternatives

- **The W3C terms, `rdfs:label` and `owl:Class`.** RDF tools and models know them, but they are not Poneglyph's identifier shape, and the owner chose a `schema:*` namespace of Poneglyph's own. Each term names its RDF or OWL counterpart instead.
- **A `poneglyph:*` namespace.** The first draft. Replaced by the owner's `schema:*`.
- **Checking writes against the schema.** A partition would read the schema before committing, on the path that takes 500 writes a second per partition, and a schema change would race the writes it checks. In RDF, validation is a layer of its own (SHACL); here it is the console's checks, and could become an app's or an agent's.
- **A schema registry, apart from the facts.** A second store, with its own writes, versions and reads. Facts are already append-only, queryable and carried by every graph.

## Open

- **"Values".** This draft reads the owner's "what are values" as value types. Named values that a field's facts pick from, such as `todo:list:todo`, are entities; an enumeration (`owl:oneOf`) would be a further term.
- **Apps and agents.** `getSchema()` and the agents' `schema()` still return the fields in use. Both could return the declared terms, so an agent reads what each field means before it queries.
- **Writing a schema.** A typed helper, such as `defineSchema({ classes, fields })`, could produce these facts and check their references.
- **Inference.** Transitive closure, subclass instances and inverses in queries need rules in the Datalog engine.
- **The namespace.** `examples/shared-todo` names tasks with `schema:name`, a field this vocabulary does not define. Whether writes may use undefined `schema:*` terms is open, and lands with RFD0010's identifiers.

## References

- `packages/poneglyph/src/domain/vocabulary.ts`: the vocabulary, and reading schema facts into terms.
- `packages/poneglyph/src/server/admin.ts`: `graphSchema` and `describeTerm`.
- `packages/poneglyph-console/src/pages/{schema,term}.tsx`: the Schema tab and the term pages.
- `packages/poneglyph-console/scripts/onepiece-schema.ts`: the One Piece schema.
- [RDF Schema 1.1](https://www.w3.org/TR/rdf-schema/) and [OWL 2](https://www.w3.org/TR/owl2-primer/).
