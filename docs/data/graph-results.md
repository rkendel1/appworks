# The data model in the capability graph: results on Memos, HedgeDoc and Karakeep

This is step 2 ("Graph") of the milestone in `design.md`. The data model (`appworks.data-model/1`, `extraction-results.md`) is
now a source of the capability graph (format `appworks.capability-graph/3`, spec `spec/capability-graph-1.md` §5d). This page
records one `project map` of each application, the new data queries, and a comparison with `backend-inventory.md` and
`docs/m2/karakeep/manual-findings-highlights-delete.md`.

## How the run was made

- Each application was mapped once in a copy of its existing workspace home, with `project map` and then
  `project graph <id> data [<table>]`.
- Nothing was installed, built in the checkouts, run or fetched. `map` executes no application code: the extractor applies
  only the repository's SQLite SQL migrations, to an in-memory database.
- Node 22.23.5.
- The complete outputs are in `graph-results/`. The excerpts below are copied from those files, with some lists shortened
  where marked.

| App | Revision | Graph | Data model | Tables | FKs | Data-layer edges |
|---|---|---|---|---|---|---|
| Memos | `e0ce856` | `sha256:698d8c9f…` | `sha256:19bfe485…` (same as step 1) | 13 | 1 | 1 `references`, 39 `stored-in` (13 × 3 engines) |
| HedgeDoc | `389206f` | `sha256:77ebcca4…` | `sha256:daf80fb1…` | 17 | 22 | 22 `references`, 0 `stored-in` |
| Karakeep | `27bf814` | `sha256:5a2a2eb9…` | `sha256:75a816a9…` (same as step 1) | 34 | 51 | 49 `references`, 34 `stored-in` |

The HedgeDoc data-model digest differs from step 1's `e8f93188…` because the `excluded` list differs:

- Step 1 read a checkout of the same revision that has `node_modules` directories, and listed 7 excluded paths.
- The workspace's clean clone lists only `.git`.

Everything else is identical.

### Representation choices

- **One node per table name.** Memos declares each table three times, once per engine; Karakeep declares each twice, in the
  Drizzle schema and in the generated SQL. Each declaration is kept whole in `attributes.schemas[]`.
  - The name is what the program's `reads`/`writes` edges use.
  - Which engine serves a query is configuration, which static reading cannot settle.
  - Merging the declarations would hide where they differ. Memos's CHECKs exist only in the SQLite schema, which
    `data memo` shows.
- **One `references` edge per pair of tables.** Each foreign key, identified by its column list, is listed in
  `foreignKeys[]` with every schema that declares it.
  - This is why Karakeep has 49 edges for 51 keys. `listCollaborators → user` carries two keys:
    - `addedBy`, ON DELETE SET NULL;
    - `userId`, ON DELETE CASCADE.
  - The edge id stays `<kind>:<from>-><to>`, as the spec requires.

## Karakeep (`27bf814`)

Overview (excerpt; full in `graph-results/karakeep-overview.txt`):

```
system data:system:sqlite: 34 table(s) stored in it by schema; schemas drizzle:packages/db/drizzle.config.ts, packages/db/drizzle; connections packages/db/drizzle.ts:37 (in-memory, foreign_keys not-set), packages/db/sqlite.ts:17 (application, foreign_keys on)
34 tables (34 declared), 51 foreign keys (ON DELETE {"cascade":45,"set null":6}; enforcement {"database":51}), 0 ORM-only reference(s), 6 declared-vs-applied difference(s)
  highlights (code: highlights)  11  bookmarks(bookmarkId) cascade [database]; user(userId) cascade [database]  0  matches  8/3
  tagsOnBookmarks (code: tagsOnBookmarks)  4  bookmarkTags(tagId) cascade [database]; bookmarks(bookmarkId) cascade [database]  0  differs  6/2
      CONTRADICTORY tagsOnBookmarks: drizzle:packages/db/drizzle.config.ts and the applied schema of packages/db/drizzle disagree: column attachedAt: type declared integer, applied TEXT (declared at packages/db/schema.ts:549; applied from packages/db/drizzle/0000_luxuriant_johnny_blaze.sql:65)
      CONTRADICTORY tagsOnBookmarks: drizzle:packages/db/drizzle.config.ts and the applied schema of packages/db/drizzle disagree: column attachedBy: declared NOT NULL, applied nullable (declared at packages/db/schema.ts:552; applied from packages/db/drizzle/0000_luxuriant_johnny_blaze.sql:66)
  user (code: users)  26  -  22  matches  32/10
```

`data highlights` (complete):

```
references (2):
  -> bookmarks(id) by (bookmarkId) ON DELETE cascade ON UPDATE no action; declared by drizzle, sql at packages/db/schema.ts:428, packages/db/drizzle/0035_gorgeous_may_parker.sql:10; database: enforced by the database
  -> user(id) by (userId) ON DELETE cascade ON UPDATE no action; declared by drizzle, sql at packages/db/schema.ts:433, packages/db/drizzle/0035_gorgeous_may_parker.sql:11; database: enforced by the database
referenced by (0):
operations writing (3):
  operation:trpc.highlights.create [inferred] insert: via packages/trpc/models/highlights.repo.ts:HighlightsRepo.create (depth 2) insert at packages/trpc/models/highlights.repo.ts:46
  operation:trpc.highlights.delete [inferred] delete: via packages/trpc/models/highlights.repo.ts:HighlightsRepo.delete (depth 2) delete at packages/trpc/models/highlights.repo.ts:172
  operation:trpc.highlights.update [inferred] update: via packages/trpc/models/highlights.repo.ts:HighlightsRepo.update (depth 2) update at packages/trpc/models/highlights.repo.ts:184
deleting one row of this table: STATIC PREDICTION from declared foreign keys, not observed behaviour (a run confirms or contradicts it):
  no declared foreign key references this table: by declaration, the delete affects no other table
operations that can delete rows of this table:
  operation:trpc.highlights.delete [inferred] deletes directly: via packages/trpc/models/highlights.repo.ts:HighlightsRepo.delete (depth 2) delete at packages/trpc/models/highlights.repo.ts:172
  operation:trpc.users.delete deletes user, which by declared cascade (highlights -> bookmarks -> user) deletes rows here [database, database] (prediction)
  operation:trpc.users.delete deletes user, which by declared cascade (highlights -> user) deletes rows here [database] (prediction)
structure only: no ownership is derived from foreign keys or column names
```

The file also lists the schema declarations and 8 reading operations.

`data bookmarks`: the cascade prediction (excerpt; full in `graph-results/karakeep-bookmarks.txt`):

```
  assets rows whose (bookmarkId) reference it would be deleted (ON DELETE CASCADE)  [database: enforced by the database]
    then backups rows whose (assetId) reference it would be deleted (ON DELETE CASCADE)  [database: enforced by the database]
  bookmarkAssets / bookmarkLinks / bookmarkTexts / bookmarksInLists / highlights / importSessionBookmarks / tagsOnBookmarks / userReadingProgress: deleted (CASCADE) [database]
  importStagingBookmarks (resultBookmarkId), rssFeedImports (bookmarkId): set to NULL (SET NULL) [database]
operations that can delete rows of this table:
  operation:trpc.users.delete deletes user, which by declared cascade (bookmarks -> user) deletes rows here [database] (prediction)
```

The middle lines are condensed here; the file has one line per table.

`data users` resolves through the code name to the table `user`. Its cascade prediction goes three levels below `user`, for example
user → bookmarkLists → listCollaborators → bookmarksInLists. The only direct deleter is `trpc.users.delete`
(`User.deleteInternal`, packages/trpc/models/users.ts:188). Full output: `graph-results/karakeep-users.txt`.

**Compared with the manual findings for `highlights.delete`:**

| Manual finding | What the graph shows | Agrees? |
|---|---|---|
| K2: deletes from `highlights` (`highlights.repo.ts:171-174`) | a `writes` edge with effect `delete`, via `HighlightsRepo.delete` at :172 (depth 2) | yes |
| K3: reads `highlights` first (`highlights.repo.ts:35-37`) | a `reads` edge via `HighlightsRepo.get` at :35 (depth 3) | yes |
| Expected: "owner deletes → exactly one `highlights` row removed, nothing else changes" | no key references `highlights`; by declaration, deleting one affects no other table | yes, as a prediction; a run is still needed |
| `highlights` references `user` and `bookmarks` with cascade | both keys, CASCADE, `database` (packages/db/sqlite.ts:37 sets `foreign_keys = ON`) | yes |
| K4: ownership is checked in the `ensureHighlightOwnership` middleware, not in the delete statement | the data layer asserts no ownership. `highlights.userId → user.id` is a `references` edge only; no edge from data is anything but `references` or `stored-in`. Ownership stays where the program put it: a `guarded-by` middleware edge | yes: the schema does not assert ownership |

**Compared with the inventory:**

- 51 FKs: 45 cascade (3 composite) and 6 set null. Agrees.
- Enforced by the database. Agrees.
- One SQLite system. Agrees.
- The tagsOnBookmarks drift is visible as a `contradictory` node. Both differences appear, each with both sides:
  `attachedAt` integer vs TEXT, and `attachedBy` NOT NULL vs nullable.
- The four benign default differences (`apiKey.scopes`, `bookmarks.type`, `bookmarks.lastSavedAt`, `bookmarkLists.type`) are
  also contradictions. Correctly so: the declarations disagree, even though the application supplies the value either way.
  As a result, `bookmarks`, `apiKey` and `bookmarkLists` are `contradictory` too.
- Of the 60 `relations()` entries, the 36 `one(…, { fields })` entries all coincide with a foreign key. 3 of them
  (`bookmarks.asset`, `.link`, `.text`) are written on the referenced side of a one-to-one and are recorded as the inverse of
  the key, not as a reverse reference. So there is no ORM-only reference.

**False negatives:**

1. **`bookmarks.deleteBookmark` is not found as a deleter of `bookmarks`.**
   - The handler calls `bookmark.delete()` on `const bookmark = await Bookmark.fromId(…)` (packages/trpc/routers/bookmarks.ts:780-781).
   - That is an untyped local, which the program analysis does not resolve (spec §5c).
   - `Bookmark.delete` (packages/trpc/models/bookmarks.ts:1082-1084) does `db.delete(bookmarks)`.
   - As a result, the "deleters by cascade" of `highlights` and the other bookmark children miss this operation too. Only
     `users.delete` appears.
2. **State outside the relational schema is not shown.** The inventory lists Liteque's `queue.db` (a second SQLite database),
   assets on disk or S3, and the search index. None of them is a `data:system` node, because the data model does not show
   them. This is by design for this step.

## HedgeDoc (`389206f`)

Overview (excerpt; full in `graph-results/hedgedoc-overview.txt`):

```
system data:system:sqlite: 0 table(s) stored in it by schema; schemas none; connections backend/knexfile.ts:11 (application, foreign_keys not-set), backend/src/config/database.config.ts:172 (application, foreign_keys not-set), backend/test/test-setup.ts:212 (test, foreign_keys not-set)
17 tables (17 declared), 22 foreign keys (ON DELETE {"cascade":21,"no action":1}; enforcement {"unknown":22}), 0 ORM-only reference(s), 0 declared-vs-applied difference(s)
  note (code: TableNote)  5  user(owner_id) cascade [unknown]  7  unknown  52/6
  user (code: TableUser)  8  -  10  unknown  49/6
```

`data note`: the cascade prediction and deleters (excerpt; full in `graph-results/hedgedoc-note.txt`):

```
  alias / media_upload_note / note_group_permission / note_user_permission / user_pinned_note / visited_notes: deleted (CASCADE) [unknown: the engine is chosen at run time; enforcement is not read for it]
  revision rows whose (note_id) reference it would be deleted (ON DELETE CASCADE)  [unknown: …]
    then authorship_info rows whose (revision_id) reference it would be deleted (ON DELETE CASCADE)  [unknown: …]
    then revision_tag rows whose (revision_id) reference it would be deleted (ON DELETE CASCADE)  [unknown: …]
operations that can delete rows of this table:
  operation:http.delete-notes-notealias [inferred] deletes directly: via backend/src/notes/note.service.ts:NoteService.deleteNote (depth 1) delete at backend/src/notes/note.service.ts:229
  operation:http.delete-notes-notealias.2 [inferred] deletes directly: (same)
  operation:http.delete-me deletes user, which by declared cascade (note -> user) deletes rows here [unknown] (prediction)
```

The first line condenses six lines of the file.

`data user` (`graph-results/hedgedoc-user.txt`):

- Ten keys reference `user`, nine of them CASCADE.
- The tenth is `media_upload.user_id`, which has no action: "would make the delete fail at the end of the statement (ON
  DELETE NO ACTION, the default) [unknown …]".
- The direct deleter is `http.delete-me` (`UsersService.deleteUser`, backend/src/users/users.service.ts:139).

**Compared with the inventory:**

- 22 FKs (21 cascade, 1 no action) and 17 tables. Agrees.
- Every key is `unknown`: the engine is chosen at run time, and no connection sets `foreign_keys`. Every table's applied
  schema is `unknown`, because Knex migrations are never run. Both are graph unknowns of the tables.
- The `sqlite` system appears only because of the connection sites. It has no `stored-in` edges, because the Knex schema has
  no dialect.
- Postgres and MariaDB, which the inventory lists from configuration, are **not** shown. The data model does not show them,
  and a system is not invented (false negative by design).
- The inventory notes app-side compensation for `media_upload`: `me.controller` deletes the user's uploads before deleting
  the user. The graph shows `http.delete-me` as a direct deleter of `media_upload` (`MediaService.deleteFile`,
  media.service.ts:157; `graph-results/hedgedoc-media_upload.txt`).
  - It does not show the ordering.
  - The cascade prediction for `user` still says the NO ACTION key would refuse the delete if uploads remained. The graph
    does not model that the application removes them first.

## Memos (`e0ce856`)

Overview (excerpt; full in `graph-results/memos-overview.txt`):

```
system data:system:mysql: 13 table(s) stored in it by schema; schemas store/migration/mysql; connections none
system data:system:postgres: 13 table(s) stored in it by schema; schemas store/migration/postgres; connections none
system data:system:sqlite: 13 table(s) stored in it by schema; schemas store/migration/sqlite; connections … store/db/sqlite/sqlite.go:61 (application, foreign_keys off)
13 tables (13 declared), 1 foreign keys (ON DELETE {"cascade":1}; enforcement {"mixed":1}), 0 ORM-only reference(s), 0 declared-vs-applied difference(s)
```

The `sqlite` connections list is shortened; it also has four test sites.

`data memo` (complete in `graph-results/memos-memo.txt`):

```
schema store/migration/sqlite (sqlite, sql) at store/migration/sqlite/LATEST.sql:55; applied: matches
  primary key (id); unique (uid); 2 other index(es); checks row_status IN ('NORMAL', 'ARCHIVED') | visibility IN ('PUBLIC', 'PROTECTED', 'PRIVATE', 'SPACE') | pinned IN (0, 1)
referenced by (1):
  <- memo_share(memo_id) ON DELETE cascade; differs by schema: mysql store/migration/mysql: unknown; postgres store/migration/postgres: unknown; sqlite store/migration/sqlite: not-enforced
operations reading (1):
  operation:memos.api.MemoService.ListMemoReactions [agent] (no access detail recorded)
deleting one row of this table: STATIC PREDICTION from declared foreign keys, not observed behaviour (a run confirms or contradicts it):
  memo_share rows whose (memo_id) reference it would be deleted (ON DELETE CASCADE)  [differs by schema: mysql store/migration/mysql: unknown; postgres store/migration/postgres: unknown; sqlite store/migration/sqlite: not-enforced]
operations that can delete rows of this table:
  none found by static reading
```

**Compared with the inventory:**

- The one FK (`memo_share → memo`, CASCADE) and its non-enforcement on SQLite (`foreign_keys(0)`, sqlite.go:61) agree.
- The CHECKs exist on the SQLite schema only. This agrees with step 1's finding.
- The inventory says the key **is** enforced on Postgres, and on MySQL with InnoDB. The graph says `unknown` for both: the
  data model reads only SQLite enforcement. That is conservative, not wrong, but it is less than the inventory knows.
- The graph does not show what Memos does in code: `deleteSQLiteMemoSetTx` deletes `memo_share`, reactions and relations
  itself (inventory, `space_delete.go:94-115`), and `DB.DeleteMemo` deletes reactions after the memo
  (`store/db/sqlite/memo.go:316-319`). The prediction marks the SQLite cascade "not-enforced: only if the application does
  it" for exactly this reason. Application-side cascades are not read (design: "Application behaviour" layer).

**False negative: no deleter of `memo` is found.**

- Go SQL is read per file as `data-access` nodes without tables.
- The query lists a file named like the table only if an operation reaches a DELETE statement in it.
- The assessment records no DELETE persistence edge from `MemoService.DeleteMemo` to `store/db/sqlite/memo.go`. Its edges
  there are SELECT and INSERT, and the DELETE at :316 is not on a recorded edge.
- So the hint is empty. Go tables need the step-3 runtime snapshot or a statement-level reader.

## What works

- **The data model as a source.** It is recorded with its digest. Its sources are digested into `files`, including a
  migration that no table cites.
- **One node per table, with per-schema detail.** Program `reads`/`writes` edges meet the same node by SQL table name, and
  `names` records the code's names: `users` → `user`, `TableNote` → `note`.
- **Declared-vs-applied drift is `contradictory`, with both sides cited.**
- **`references` keep each key's actions, declaring sources, enforcement and basis.** The basis is cited at the connection
  line.
- **ORM relations stay distinct.** They have `declaredBy: "orm-relation"` and `enforced: "application-or-orm"`, an inverse
  one-to-one is recognised, and they are never counted as foreign keys.
- **Systems come only from what the schemas and connections show.**
- **Program `reads`/`writes` edges carry `effects` (insert, update, delete, read) and `via`** (the function, its depth and
  line). The delete queries use these.
- **A static cascade prediction**, labelled as one. It is recursive, labels each step with its enforcement, stops at cycles,
  and names upstream deleters "by declared cascade".
- **Incremental behaviour.** Changing a migration puts its tables in `impact`. A successor graph records new drift as a
  status change in `diff`, and the earlier graph is unchanged.

## Limitations

- **Declarations only.** Whether a cascade fires, and whether a NO ACTION key refuses a delete, is for a run (step 3). The
  Karakeep cascade probe in this repository is the first such evidence; it is not joined to the data layer yet.
- **Application-side cascades and compensations are not read.** This covers Memos's `space_delete.go` and HedgeDoc's
  media-upload cleanup order.
- **Enforcement is read for SQLite only.** Postgres and MySQL keys are `unknown`.
- **Deleters are found only where the program resolves the call to the query.** Untyped locals (Karakeep `deleteBookmark`)
  and Go SQL tables are missed.
- **`impact` sees changes to files the graph already digests.** A newly added migration appears only at the next `map`.
- **The overview's `applied` column** summarises across schemas. Memos shows `matches` because its SQLite schema matches,
  while Postgres and MySQL are `unknown`. `data <table>` shows each schema.
