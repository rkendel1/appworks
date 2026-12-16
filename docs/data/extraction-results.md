# Data-model extraction: results on Memos, HedgeDoc and Karakeep

Step 1 ("Extractor") of the milestone in `design.md`. The extractor is `@appport/assessment` `analyzeDataModel`
(`appworks.data-model/1`, analyzer `appworks-data-model@1`; spec `spec/data-model-1.md`). This page records one read-only run
on each application and compares it with `backend-inventory.md`.

Run: Node 22.23.5, its built-in SQLite 3.54.1 for the applied schema. Checkouts were read in place, with nothing installed,
built, run or fetched. Revisions (path prefixes as in the inventory):

- **M:** memos (rkendel1/memos) @ `e0ce8569589b2eccafd13e262ea3e320251858f2`
- **H:** hedgedoc (hedgedoc/hedgedoc) @ `389206fce19abb92c8a2490e0ae95c66f1ea0903`
- **K:** karakeep (karakeep-app/karakeep) @ `27bf814dad41e572550b4d0deb9aaaab37f6d0d6`

Labels:

- **Observed**: read from the artifact, then checked against the cited source line.
- **[inference]**: a claim about engine or library behaviour that this run did not observe.

Digests of the three artifacts from this run:

| App | Digest | Time |
|---|---|---|
| Memos | `sha256:19bfe485…3ed38` | 0.13 s |
| HedgeDoc | `sha256:e8f93188…fdafe` | 0.18 s |
| Karakeep | `sha256:75a816a9…37e8b` | 0.38 s |

## Summary

| | Memos (SQLite set) | HedgeDoc (Knex) | Karakeep (Drizzle schema / 99 SQL migrations) |
|---|---|---|---|
| Tables | 13 | 17 | 34 / 34 |
| Fields | 82 | 84 | 298 / 298 |
| Foreign keys | 1 (cascade) | 22: 21 cascade, 1 with no action | 51 / 51: 45 cascade (3 of them composite), 6 set null |
| Primary keys | 10 tables | 15 tables (7 composite) | 34 tables |
| Unique column sets | 12 constraints + 1 unique index | 4 | 17 constraints / 17 unique indexes |
| Other indexes | 7 | 27 | 52 / 52 |
| CHECK | 5 | 0 (4 enum columns, values recorded) | 0 (32 TypeScript-only enum columns) |
| Declared vs applied | 13 match | unknown (code migrations are never run) | SQL: 34 match. Drizzle vs applied: 30 match, **4 differ** |
| FK enforcement | **not-enforced** (`foreign_keys(0)`, M:store/db/sqlite/sqlite.go:61) | **unknown** (no site sets it) | **database** (`foreign_keys = ON`, K:packages/db/sqlite.ts:37) |
| Refused / failed statements | 0 / 0 | — | 0 / 0 (PRAGMA foreign_keys in 0084 is allowed and executed) |

Every count above agrees with the inventory. Each discrepancy that the run did find is explained below.

## Memos

**Schemas.** There are three SQL sets, one per driver directory: `store/migration/{sqlite,postgres,mysql}`. Each set is
ordered with `LATEST.sql` first as its baseline, followed by `26.10/00__add_creator_indexes.sql`. Only the SQLite set is
applied. Postgres and MySQL are declared only.

**Counts (SQLite set, observed).**

- 13 tables and 82 fields.
- One foreign key: `memo_share.memo_id → memo(id) ON DELETE CASCADE` (M:store/migration/sqlite/LATEST.sql:140).
- 12 UNIQUE constraints, plus the unique index `idx_user_email` (:23) and 7 other indexes.
- 5 CHECK constraints: `user.row_status` (:14), `space_member.role` (:48), and `memo.row_status`, `visibility` and `pinned`
  (:61, 63, 64).
- Three tables have no primary key: `system_setting`, `user_setting` and `memo_relation`.

**Applied (observed).**

- 22 statements were executed, with nothing refused and nothing failing. All 13 tables match their declaration.
- The FK is present in `pragma_foreign_key_list`.
- `26.10` is a single `CREATE INDEX IF NOT EXISTS idx_attachment_creator_id`, which `LATEST.sql` already creates, so it
  changes nothing.

**Enforcement (observed).**

- The one application connection is M:store/db/sqlite/sqlite.go:61, `sql.Open("sqlite", profile.DSN+"?_pragma=foreign_keys(0)&…")`.
  It is `off`, so the memo_share FK is **not-enforced**.
- Four test connections open `":memory:"` without setting the pragma: M:filter/engine_test.go:309, 628, 705 and
  M:store/db/sqlite/memo_validation_test.go:14.
  - The inventory's "SQLite tests run with the production DSN" refers to `NewTestingStore` (M:store/test/store.go:34). These
    four tests do not use it.
  - The extractor reports these sites as `not-set` and does not conclude what the modernc driver's default is.

**Discrepancies with the inventory.**

1. *CHECK constraints are SQLite-only.*
   - The inventory lists CHECKs on row_status, visibility, pinned and role, citing SQLite line numbers.
   - The Postgres and MySQL `LATEST.sql` files have only one CHECK, `space_member.role` (M:store/migration/postgres/LATEST.sql:47,
     M:store/migration/mysql/LATEST.sql:47).
   - So the SQLite engine accepts fewer values for those three columns than Postgres and MySQL do. This is observed from the
     declared schemas.
2. *`system_setting` differs by dialect.*
   - On Postgres and MySQL, `name` is the PRIMARY KEY (LATEST.sql:3).
   - On SQLite it is only `UNIQUE(name)`, and the table has no primary key.
3. *The MySQL 26.10 migration would fail after LATEST.*
   - M:store/migration/mysql/26.10/00__add_creator_indexes.sql:1-2 creates `idx_memo_creator_id` and
     `idx_attachment_creator_id` without `IF NOT EXISTS`.
   - M:store/migration/mysql/LATEST.sql:69 and :99 already create both indexes, so the extractor records the statements as
     ones the database would refuse.
   - This is not a live defect. Per M:store/migration/README.md, fresh installs run `LATEST.sql` only, and 26.10 runs only on
     databases at the 0.31.8 baseline, which lack these indexes. Applying "baseline then migrations" is the extractor's model,
     not Memos's (a limitation).
4. The inventory's UNIQUE list is partial. The extractor also finds `system_setting(name)`, `space.uid`, `attachment.uid`,
   `idp.uid` and `memo_share.uid`.

## HedgeDoc

**Schema.** One Knex migration, H:backend/src/database/migrations/20250312211152_initial.js. Only its `up` function is read;
the `dropTableIfExists` calls in `down` are ignored. Table and column names come from `require('@hedgedoc/database')`.

- They resolve through the workspace package H:database (its package.json `source: src/index.ts`).
- They then pass through `export *` chains to `const TableX = '…'` and `enum FieldNameX { … }`.
- For example, `TableVisitedNote` resolves to `visited_notes` (H:database/src/types/visited-note.ts:28).
- No name was left unresolved, and there are no unknowns.

**Counts (observed).**

- 17 tables and 84 fields.
- 22 foreign keys: 21 `ON DELETE CASCADE` and 1 with no action, `media_upload.user_id → user.id` (…_initial.js:327). This
  matches the inventory's :323-328.
- 15 tables have a primary key, 7 of them composite: :207, 247, 293, 315, 369, 393, 419, exactly the inventory's list.
  - `identity` and `authorship_info` have none.
- 4 uniques: `user.username` (:53), `user.guest_uuid` (:58), `alias(note_id,is_primary)` (:117) and
  `identity(user_id,provider_type,provider_identifier)` (:170).
- 27 indexes, among them the non-unique `idx_group_name` (:70).
- 4 enum columns with their values: `identity.provider_type`, `revision.note_type`, `media_upload.backend_type` and
  `session.login_auth_provider_type`.

**Applied and enforcement.**

- Applied: `unknown` for every table, because code-defined migrations are never run.
- Three SQLite connection sites set nothing:
  - H:backend/knexfile.ts:11 and H:backend/src/config/database.config.ts:172 (application);
  - H:backend/test/test-setup.ts:212 (test).
- All 22 FKs are therefore **unknown**, for two reasons: the engine is chosen at run time, and no site sets `foreign_keys`.
- This agrees with the inventory: "HedgeDoc never sets the pragma". The better-sqlite3 build default is the inventory's
  **[inference]**, and the extractor does not use it.

**Discrepancies.**

- The `nullable` flags describe the Knex declaration only. Example: `alias.alias` is `.primary()` without
  `.notNullable()`, so it shows as nullable.
  - What NOT NULL Knex emits for a primary key on each engine is library behaviour, and was not observed.
  - The same holds for enums: the inventory's [inference] that `enu` becomes a CHECK on SQLite is not taken as a constraint.
- `backend/knexfile.ts` is development tooling (seeds), but it is classified as an application site. This makes no
  difference here, because both application sites are `not-set`.

## Karakeep

**Schemas.**

- The Drizzle schema K:packages/db/schema.ts, grouped by K:packages/db/drizzle.config.ts.
- The SQL set K:packages/db/drizzle, 99 files, dialect `sqlite` from the config.
- The config's `out: "./drizzle"` links the two, so the Drizzle schema is compared with the applied migrations.
- `meta/_journal.json` lists 99 entries in the same order as the files.

**Counts (observed; schema.ts and the applied migrations agree on all of these).**

- 34 tables and 298 fields.
- 51 foreign keys:
  - 42 single-column `cascade`;
  - 3 composite `cascade` (`ruleEngineRules(userId,tagId)` at :877, and `ruleEngineActions(userId,tagId)` and `(userId,listId)`
    at :908 and :913);
  - 6 `set null`, at :578, 638, 670, 803, 1023, 1117.
    - The inventory cites the same six FKs one or two lines later, on the `onDelete` option line. The extractor cites the
      `.references(` line.
- 17 unique column sets (Drizzle `unique` / `.unique()`; drizzle-kit emits them as unique indexes) and 52 other indexes.
- No CHECK. 32 enum columns exist only in TypeScript.
- 69 columns have application-side defaults (`$defaultFn`), which are not database defaults.
- 1 virtual generated column: `bookmarkTags.normalizedName`.
- 60 `relations()` entries, recorded as ORM relations.

**Applied (observed).**

- 300 statements: 271 executed, of them 269 DDL statements and the two `PRAGMA foreign_keys` statements of 0084; 29 data
  statements skipped; 0 refused; 0 failed.
- All 34 tables match their SQL declaration, and every FK is present.

**Enforcement (observed).**

- K:packages/db/sqlite.ts:17 opens `new Database(filename, …)`, and the same function sets `sqlite.pragma("foreign_keys = ON")`
  (:37). This makes it `on`, so all 51 FKs are **database**.
- K:packages/db/drizzle.ts:37 `new Database(":memory:")` (`getInMemoryDB`) is `in-memory` and `not-set`. It is not counted
  as the application connection.

**Drift between schema.ts and the applied migrations (new findings, observed).** The inventory listed this as unknown ("that
the replayed migrations equal schema.ts").

| Table | Difference | Source |
|---|---|---|
| `tagsOnBookmarks` | `attachedAt`: schema.ts `integer(…, {mode:"timestamp"})` (:549); the database column is `text` | created `text` in K:packages/db/drizzle/0000_luxuriant_johnny_blaze.sql:65, never altered |
| `tagsOnBookmarks` | `attachedBy`: schema.ts `.notNull()` (:552); the database column is nullable | 0000…sql:66 `text`, never rebuilt. The `attachedBy … NOT NULL` in 0027 belongs to `customPrompts` (later renamed `appliesTo`, 0038) |
| `bookmarks` | `type`: the database has `DEFAULT "text"`; schema.ts has none (:273) | K:…/0025_aspiring_skaar.sql:1 |
| `bookmarks` | `lastSavedAt`: the database has `DEFAULT 0`; schema.ts uses `$defaultFn` (:252, via `createdAtField("lastSavedAt")`) | K:…/0092_add_last_saved_at.sql:5 (needed to add a NOT NULL column) |
| `bookmarkLists` | `type`: the database has `DEFAULT "manual"`; schema.ts has none (:575) | K:…/0037_daily_smiling_tiger.sql:1 |
| `apiKey` | `scopes`: the database has `DEFAULT '["fullaccess"]'`; schema.ts uses `$defaultFn` (:225-228) | K:…/0083_add_api_key_scopes.sql:1 |

- The four default differences are benign. The database supplies a default that the application also supplies.
- The two `tagsOnBookmarks` differences are real schema drift.
  - The database accepts NULL `attachedBy`, which schema.ts forbids.
  - **[inference]** A TEXT-affinity column stores Drizzle's integer timestamps as text. That is SQLite's affinity rule, and
    reads may return strings that Drizzle's timestamp mode then converts. This run did not observe it.
- The `"text"` and `"manual"` defaults are double-quoted. SQLite reads a double-quoted DEFAULT as a string, and this applied
  without error under node:sqlite's strict double-quote setting.

**Discrepancies with the inventory.**

1. *A composite FK the inventory missed.*
   - The inventory lists "nullable `ruleEngineActions.listId` (:901)" among relationships that exist only in application code.
   - `listId` is covered by the composite FK `(userId, listId) → bookmarkLists(userId, id)` (K:packages/db/schema.ts:913).
   - **[inference]** Because `listId` is nullable, SQLite does not check the FK for rows where it is NULL (MATCH SIMPLE).
2. *A migration quirk.*
   - K:packages/db/drizzle/0029_short_gunslinger.sql:6-7 has two `FOREIGN KEY` clauses with no comma between them. SQLite
     accepts this; Postgres and MySQL do not.
   - Before the fix described below, the extractor read only the first clause. The declared-vs-applied comparison exposed
     this: `assets.userId → user.id` was present in the applied schema but not declared.
   - The reader now continues past such a clause and records it as an unknown.

## False positives and negatives found while measuring

Both of these were found by the declared-vs-applied comparison and fixed before this run.

- **False negative, fixed: the comma-less FK in Karakeep 0029.** See above. It is covered by a test and a mutation check.
- **False positives, fixed: migrations without CREATE or ALTER.**
  - Discovery first required CREATE/ALTER content, so 4 of Karakeep's 99 files were left out. One of them is 0091, which
    contains only `DROP INDEX`.
  - Five indexes that 0091 drops were therefore reported as drift.
  - A set now includes every SQL file in its directory once any file has DDL, and DROP counts as DDL.

What remains:

- **Noise.** M:web/tests/memo-detail-access.test.tsx:23 is recorded as "not tokenized". It is a test file read only for
  connection sites, and the JS tokenizer takes the JSX closing tag `</article>` for the start of a regular expression.
- **Classification.** H:backend/knexfile.ts counts as an application connection site (see above).
- **Not modelled, by design.**
  - Knex's per-engine DDL: NOT NULL on primary keys, and CHECK for enums.
  - Engine-default FK actions.
  - Whether the Drizzle migrator wraps 0084 in a transaction. If it does, SQLite ignores the PRAGMA there **[inference]**.
    The extractor executes the PRAGMA, with no effect on an empty database.

## Limitations that matter for these apps

- Memos's real construction (`LATEST.sql` only on fresh installs) is not the extractor's "baseline then migrations" order.
  For the SQLite set the two give the same schema.
- HedgeDoc's applied schema and FK enforcement can only come from a run. That is step 3 of `design.md`: read
  `PRAGMA foreign_keys` and the schema on the test database.
- Karakeep's test connection (`getInMemoryDB`) does not set the pragma. Whether cascades fire in its tests depends on the
  better-sqlite3 build, which is a runtime question.
