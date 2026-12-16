# Data model (`appworks.data-model/1`)

**Status:** Draft, owned by AppWorks. Reference implementation: `@appport/assessment` `analyzeDataModel(root, options?)`
(analyzer `appworks-data-model@1`; `src/data-model.ts`, `src/sql-ddl.ts`). Not part of the AppPort protocol. Design:
`docs/data/design.md`; measured on three applications in `docs/data/extraction-results.md`.

## 1. Purpose

A deterministic reading of what an application's relational schema is, from two independent sources, and of whether its
foreign keys are enforced:

- **declared**: what the repository's DDL files, Drizzle schema code and Knex migration code say;
- **applied**: what an empty SQLite holds after the repository's own SQLite SQL migrations are applied to it;
- **enforcement**: what each SQLite connection site of the application sets `foreign_keys` to, cited.

It never evaluates application code, never runs a migration tool and never assumes a library's compiled-in default. Ownership
is never derived from it (design principle 4): a foreign key is a structural reference, nothing more.

## 2. Sources and schemas

A **schema** is one coherent definition: a SQL migration set, a Drizzle schema (per `drizzle.config` or per file), or a Knex
migrations directory. Every entity and reference belongs to exactly one schema (`schema` is its id), so the same table
declared for SQLite, Postgres and MySQL is three entities, and a Drizzle schema and the SQL migrations generated from it are
two schemas, compared.

| Kind | Found | Order | Dialect |
|---|---|---|---|
| `sql` | `.sql` files under a directory named `migration(s)`, `drizzle`, `schema(s)`, `db`, `database` or `sql`, in a set that has at least one CREATE/ALTER/DROP TABLE or INDEX; the set is the deepest such directory, plus a dialect directory under it (`sqlite`, `postgres`, `mysql`, …) | a baseline (`LATEST.sql`, `schema.sql`, `baseline*.sql` at the set root) first, then lexical by path; a Drizzle `meta/_journal.json` is checked against that order | dialect directory, else the `drizzle.config` whose `out` is the set, else the SQL's syntax |
| `drizzle` | code files calling `sqliteTable`/`pgTable`/`mysqlTable` | — | the table function |
| `knex` | code files under a `migrations` directory calling `<x>.schema.createTable/alterTable/table/dropTable/renameTable` | lexical by path; only the `up` function is read | `unknown` (the engine is chosen at run time) |

Test, fixture, seed and example directories, `node_modules`, `vendor` and build output are excluded, and every exclusion is
listed in `excluded` with its reason. Each source records `sha256`, `schema`, `dialect`, `order` and `role`
(`baseline`/`migration`/`schema`); SQL sources also count their statements (`schema`, `data`, `other`, `notModelled`).

## 3. What is read

**SQL** (SQLite/Postgres/MySQL subset): CREATE TABLE (column types as written, NOT NULL, DEFAULT with its text, PRIMARY KEY
inline or table-level with AUTOINCREMENT, UNIQUE inline or table-level, CHECK, REFERENCES and FOREIGN KEY with ON DELETE/ON
UPDATE, GENERATED columns, MySQL KEY/INDEX), CREATE [UNIQUE] INDEX (expressions, WHERE), ALTER TABLE (ADD COLUMN/CONSTRAINT,
RENAME TO, RENAME COLUMN, DROP COLUMN/CONSTRAINT, ALTER COLUMN SET/DROP NOT NULL/DEFAULT/TYPE, MODIFY, CHANGE; comma-separated
actions), RENAME TABLE, DROP TABLE, DROP INDEX. Quoting with `"x"`, `` `x` `` and `[x]`; `--`, `/* */` comments (Drizzle's
`--> statement-breakpoint` is one); `$$` bodies; table constraints SQLite accepts without a separating comma (recorded as an
unknown, since other engines refuse them). Renaming a table rewrites references to it, as SQLite 3.26+, Postgres and MySQL do.
Views, triggers, types, functions and sequences are listed in `unknowns` as not modelled.

**Drizzle**: each `const X = sqliteTable("name", { key: builder(...)... }, extras?)`. Builders give the type (for SQLite the
SQL type drizzle-kit emits: `text`, `integer`, `real`, `blob`, `numeric`); `.notNull()`, `.primaryKey()` (which makes the column
NOT NULL), `.unique()`, `.default(x)` (`literal` or `sql` text, never evaluated), `.$defaultFn`/`.$default` (an
`applicationDefault`: not a database default), `.$onUpdate` (`applicationOnUpdate`), `.generatedAlwaysAs`, `.references(() =>
T.col, { onDelete, onUpdate })`, the `enum` option (values recorded, not a constraint). A builder returned by a same-file helper
function (`createdAtField("lastSavedAt")`) is inlined with its arguments or parameter defaults. Extras: `index`/`uniqueIndex(name)
.on(...)[.where()]`, `unique(name?).on(...)`, `primaryKey({ columns })`, `foreignKey({ columns, foreignColumns, name })
.onDelete().onUpdate()`, `check(name, sql)`. `relations(T, ({ one, many }) => ({...}))` entries are `ormRelations`
(`declaredBy: "orm-relation"`), never references.

**Knex**: `createTable(name, (t) => {...})`, `alterTable`/`table`, `dropTable(IfExists)`, `renameTable`. Column builders
(`increments`, `integer`, `string`, `text`, `boolean`, `timestamp`, `uuid`, `enu`/`enum` with its values, `specificType`, …;
the type is the builder's name), `.notNullable()`/`.nullable()`, `.defaultTo()` (`literal`, `now` for `knex.fn.now()`, `raw`),
`.primary()`, `.unique()`, `.index()`, `.references('c').inTable('t')` and `.references('t.c')`, `.onDelete()`, `.onUpdate()`,
`t.timestamps()`, `t.primary([...])`, `t.unique([...], { indexName })`, `t.index([...], name)`, `t.foreign([...]).references([...])
.inTable(t)`, `dropColumn`, `renameColumn`, `dropForeign/Unique/Index/Primary`. Names may be strings, module constants, enum
members or members of const objects, in the file or in a module it imports (relative paths and workspace packages by their
package.json `name`, `source` or `src/index`, through `export *` and `export { }`). An unresolved table name is kept as `?` plus
the expression and the entity has `nameResolved: false`. `knex.raw` is an unknown.

Every entity, field, key, unique, index, check and foreign key carries `declaredAt: { path, line }`.

## 4. Applied schema and comparison

Only `sql` schemas of dialect `sqlite` are applied, with Node's `node:sqlite` (`DatabaseSync(":memory:")`, extensions off,
foreign-key enforcement off unless the files turn it on), statement by statement in source order. Refused, never executed,
each recorded in `refused` with file, line, statement index and reason: ATTACH, DETACH, VACUUM INTO, `load_extension`,
`WITH RECURSIVE`, and PRAGMAs other than `foreign_keys` and `defer_foreign_keys`. Data statements (INSERT, UPDATE, DELETE, SELECT,
WITH) are not executed: on an empty database they cannot change the schema (`skippedData`). A statement that fails is recorded
in `failures` and the rest still run. The result is read back from `sqlite_master`, `pragma_table_xinfo` (generated columns
included), `pragma_foreign_key_list`, `pragma_index_list`/`pragma_index_info`; CHECK constraints and index expressions, which no
pragma exposes, are read from the stored CREATE text.

Each entity's `applied` is `matches`, `differs` (with `differences`, one sentence each) or `unknown` (with `reason`):

- a SQL entity is compared with the same table in its own set's applied schema;
- a Drizzle entity is compared with the applied schema of the SQL set its `drizzle.config` names as `out` (or the one
  `drizzle` SQL directory of its package), recorded in the schema's `applied.against` and `link`;
- Knex, Postgres and MySQL entities are `unknown`.

Compared: columns (type — exact for SQL, SQLite type for Drizzle —, nullability, default presence and normalized text,
generated), primary key, foreign keys (an omitted action is NO ACTION; an omitted target is the parent's primary key), unique
column sets (constraint or unique index alike), other indexes by name, columns and WHERE, CHECK texts. Each reference records
`applied: present | absent | unknown`. Tables only the applied schema has are listed in the schema's `applied.onlyApplied`.

## 5. Enforcement

`connections` lists SQLite connection sites: Go `sql.Open`/`sqlx.Open` with a sqlite driver name (setting read from the DSN —
`_pragma=foreign_keys(n)`, `_foreign_keys=`, `_fk=` — or a `PRAGMA foreign_keys` string in the same file), `new X(...)` with X
imported from `better-sqlite3`, `node:sqlite` or `sqlite3` (setting read from a `foreign_keys = …` string in the enclosing
function), and Knex configs with a SQLite `client` (setting read from the enclosing config object). Each is `on`, `off` or
`not-set`, with `setAt` when set; `role` is `test` (test path), `in-memory` (`":memory:"`) or `application`.

A reference's `enforced`:

- `database` when every application SQLite site sets `foreign_keys` on;
- `not-enforced` when every one sets it off;
- `unknown` otherwise: a site that sets nothing (the library default is not assumed), sites that disagree, no site, a
  non-SQLite dialect, or a Knex schema (engine chosen at run time).

`enforcement.basis` says which, and `enforcement.sites` cites the sites. Runtime evidence (a probe reading
`PRAGMA foreign_keys` on a live connection) is what settles `unknown`; this artifact does not.

## 6. The artifact

```
{ format: "appworks.data-model/1", analyzer: "appworks-data-model@1",
  schemas:    [{ id, kind, dialect, dialectBasis, sources, applied: { status, reason?, against?, link?, sqlite?, executed?, skippedData?, refused?, failed?, onlyApplied? } }],
  sources:    [{ kind, path, sha256, schema, dialect, order?, role?, statements? }],
  entities:   [{ schema, name, nameResolved?, declaredBy, declaredAt, fields: [{ name, type, nullable, default?: { kind, text }, applicationDefault?, applicationOnUpdate?, generated?, autoIncrement?, enum?, primaryKey?, unique?, declaredAt }],
                 primaryKey, uniques, indexes, checks, applied: { status, against?, differences?, reason? } }],
  references: [{ schema, from: { table, columns }, to: { table, columns }, toPrimaryKey?, name?, onDelete?, onUpdate?, declaredBy, declaredAt, enforced, enforcement: { basis, sites }, applied }],
  ormRelations: [{ schema, declaredBy: "orm-relation", from, name, kind, to, fields?, references?, relationName?, declaredAt }],
  connections: [{ path, line, engine, via, role, foreignKeys, setAt?, text }],
  refused, failures, unknowns: [{ path, line, text, reason }], excluded: [{ path, reason }], limitations, digest }
```

`nullable` means "not declared NOT NULL"; `onDelete`/`onUpdate` are omitted when not written. Lists are sorted (schemas,
sources by schema and order, entities by schema and name, references by schema and source table, everything else by path and
line); fields and key columns keep declaration order, which is meaningful. There is no timestamp. `digest` is `digestOf`
(RFC 8785, sha256) of everything else, as for the other AppWorks artifacts; it includes the SQLite version that applied the
migrations (`schemas[].applied.sqlite`), since the applied schema is that engine's answer.

## 7. Safety

The extractor reads only regular files inside the repository (the assessment's walker: no symbolic links, no writes). The one
thing it executes is SQL text from the repository, in a `:memory:` database with the refusals above; the boundary check allows
`node:sqlite` in `src/sql-ddl.ts` only, and only on `":memory:"`. Without `node:sqlite` (Node before 22.5), or with
`{ apply: false }`, nothing is applied and every applied status is `unknown` with the reason.

## 8. Limitations

`limitations` in the artifact lists them; in short: builder calls whose names or arguments are computed are unknowns; views,
triggers and engine-specific objects are not modelled; migration order is lexical (plus a baseline), not the migration tool's
own; migrations are applied without the tool's transaction wrapping; a `foreign_keys` setting made outside the connection's
function or config object is not seen; only SQLite enforcement is read.
