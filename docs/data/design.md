# AppWorks Data & Backend Understanding: design

Status: design for the milestone. Nothing in this document is implemented unless a later section says so with evidence.
The inventory (`backend-inventory.md`) is the starting point.

## What the three applications give us (from the inventory)

| | Memos | HedgeDoc | Karakeep |
|---|---|---|---|
| Engines | SQLite (default), MySQL, Postgres | SQLite, Postgres, MariaDB | SQLite |
| Schema source of truth | hand-written `LATEST.sql` per driver | one Knex JS migration | Drizzle TS schema, 99 generated SQL migrations |
| Foreign keys declared | 1 (`memo_share.memo_id`, cascade) | 22 (21 cascade) | 51 (42 cascade, 6 set null, 3 composite) |
| FK enforcement on SQLite | **off** (`_pragma=foreign_keys(0)`) | not set by the app; better-sqlite3 default on (to verify at run time) | production sets on; tests rely on the library default (to verify at run time) |
| Cascades done by | application code (`space_delete.go`) | the database | the database |
| CHECK constraints | yes | — | none (enums only in TypeScript) |
| State outside the database | in-memory webhook/email queues | files/S3, event bus, cron | queue DB, search index, files/S3, LLM workers |

So the three differ in exactly the ways the milestone cares about: who enforces a relationship (database, ORM,
application), where the schema is defined, and how much state lives outside the relational database. **HedgeDoc and
Karakeep are the relational validation pair**: both depend on database cascades and both have an isolated test database.
Memos is the counter-example: relationships kept by application code with FKs off. None covers Postgres-first features
(triggers, deferrable constraints, row-level security); that is recorded as a gap, not hidden.

## Principles

1. **Extend the capability graph.** `data:table:<name>` nodes already exist (from Knex/Drizzle reads and writes and from
   findings). They gain structure; no second registry.
2. **Two independent structural sources, compared.**
   - *Declared*: read statically from DDL files, Drizzle schema code, Knex migration code.
   - *Applied*: the schema as a database holds it after the app's own SQL migrations are applied to an empty in-memory
     SQLite (`node:sqlite`), read back with `PRAGMA table_info / foreign_key_list / index_list`. Only SQL files are
     applied (never application code); `ATTACH`, `VACUUM INTO` and extension loading are refused. Knex and other
     code-defined migrations cannot be applied this way: their applied schema is `unknown` until a run.
   Agreement makes a structural fact `observed`; disagreement is `contradictory`, with both sides kept.
3. **Declared is not enforced.** A foreign key carries:
   - `declaredBy` (`sql` | `drizzle` | `knex` | `orm-relation`);
   - `enforced` (`database` | `not-enforced` | `unknown`), from the connection's foreign-key setting, cited;
   - `onDelete` / `onUpdate`.
   On SQLite a declared FK with `foreign_keys` off is `not-enforced`. That is Memos.
4. **Relationship kinds stay separate:**
   - `references` (data → data): structural; database, ORM or application;
   - `owned-by` / ownership: **never** from a schema or a field name. Only from a cited authorization check that
     compares a record's field with the caller (finding or deterministic guard reading), or from runtime evidence of a
     denied operation;
   - semantic relationships from agents: `agent` status, as today.
5. **Runtime establishes behaviour.**
   - Before/after table snapshots under approved runs (the HedgeDoc and Karakeep probes) are the evidence for what an
     operation changes, what a cascade removes, and what a denial leaves untouched.
   - Static reading predicts; a run confirms or contradicts.
6. **History is kept.** A schema change makes affected data nodes, references and operation edges stale through the
   existing `impact` / succession mechanism (their evidence cites the changed files); nothing is rewritten.

## Four layers, three kinds of fact

What AppWorks must establish, and from what:

| Layer | Question | Established by |
|---|---|---|
| Schema | what entities, fields, constraints and relationships exist | declared schema and applied migrations, compared |
| Enforcement | which constraints the running backend actually enforces | connection configuration, then a run on the real engine |
| Application behaviour | what the application does itself to keep relationships (Memos deletes a memo's relations in code, with foreign keys off) | static reading of data-access code, then a run |
| Operation effects | which records an operation reads, inserts, updates or deletes | statement predicates, then before/after state in a run |

These are kept as separate kinds of fact, and never substituted for one another:

- **structure**: a foreign key, a unique constraint, a field (`references` edges, table attributes);
- **effect**: what an operation does to records, with its predicate. An ownership predicate (`WHERE userId = ?`) is an access
  constraint on an effect, not a structural relationship;
- **lifecycle**: what happens to related records when one changes or is deleted (cascade by the database, cleanup by the
  application, orphaning), and atomicity boundaries (transactions).

A foreign key with `ON DELETE CASCADE` is structure; that a delete actually removed the children is a lifecycle
observation; that only the owner's row is deleted is an effect predicate.

## Representation (graph format /3 additions, proposed)

- `data:table:<name>` attributes:
  - `engine(s)`;
  - `fields: [{name, type, nullable, default?, primaryKey?}]`;
  - `primaryKey`, `uniques`, `indexes`, `checks`;
  - `declaredAt: {path,line}`;
  - `appliedSchema: "matches" | "differs" | "unknown"`.
- `references` edge (data → data), layer `data`:
  - `{columns, refColumns, onDelete, onUpdate, declaredBy, enforced}`;
  - evidence: the DDL or schema line, the applied PRAGMA row, the pragma/DSN line that decides enforcement.
- Operation → data edges (`reads`, `writes`) gain `effect: insert|update|delete|read` and `via` (direct or transitive
  function), from the existing program readers.
- `data:system:<id>` nodes (backend resources):
  - examples: `sqlite`, `postgres`, `s3`, `meilisearch`, `queue:liteque`;
  - edge `stored-in` (table → system) and `depends-on-system` (application → system), with `required: yes|optional|unknown`
    from configuration code.
- Runtime: probe runs record per-table row deltas (`removed`, `added`) per test, as `runtime.state-change` evidence on the
  operation's `writes` edges, and `runtime.state-unchanged` for denials.

## Artifacts

- `appworks.data-model/1`: the deterministic extraction (declared and applied, per source), content-addressed, an input
  of `buildGraph` like the TypeScript program.
- `appworks.data-contract/1`: what the application requires from its data systems. Derived from the graph, with every
  statement linked to evidence and open questions listed. It describes requirements, never a migration.

## Order of work

1. Extractor: SQL DDL (SQLite/Postgres/MySQL subset), Drizzle schema, Knex migration builder; applied-schema check for SQL
   migrations; fixtures and tests; run on all three apps and compare with the inventory.
2. Graph (implemented: `spec/capability-graph-1.md` §5d, measured in `graph-results.md`): data nodes, `references`, systems; queries "what references X", "which operations can delete X", "what
   cascades when X is deleted" (static prediction, labelled as such).
3. Runtime: generalise the probe's table snapshot into recorded state-change evidence; cascade probes on HedgeDoc
   (note → aliases/permissions/revisions) and Karakeep (bookmark → highlights), with non-owner denials.
4. Lifecycle and integrity analysis, contract, impact analysis, two-application validation, report.
