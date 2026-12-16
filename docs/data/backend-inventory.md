# Backend and data inventory: Memos, HedgeDoc, Karakeep

Method: read-only `grep`/`sed`/`cat` over the three checkouts. No tests run, nothing installed, no network.

Produced by a read-only research agent and spot-checked by hand: the Memos `foreign_keys(0)` DSN (`store/db/sqlite/sqlite.go:61`), the single Memos foreign key (`LATEST.sql:140`), 48 column-level `.references(` in Karakeep's `schema.ts`, and `SQLITE_DEFAULT_FOREIGN_KEYS=1` in better-sqlite3 13.0.3's `deps/defines.gypi:14`, the version both HedgeDoc and Karakeep pin. Other citations have not all been re-checked.
Every claim cites `file:line`. Path prefixes:

- **M:** memos (rkendel1/memos) @ `e0ce8569589b2eccafd13e262ea3e320251858f2`
- **H:** hedgedoc (hedgedoc/hedgedoc) @ `389206fce19abb92c8a2490e0ae95c66f1ea0903`
- **K:** karakeep (karakeep-app/karakeep) @ `27bf814dad41e572550b4d0deb9aaaab37f6d0d6`

The tag **[inference]** marks claims that are not read directly from these checkouts, for example knowledge of how a library behaves.

---

## 1. Memos (Go, `database/sql`, hand-written SQL)

### 1.1 Databases and storage
- **Three SQL engines:** `sqlite`, `mysql` and `postgres` are selected by a switch in M:store/db/db.go:18-26.
- **SQLite is the default:**
  - The default is set in M:cmd/memos/main.go:56 (`viper.SetDefault("driver", "sqlite")`) and M:cmd/memos/main.go:64.
  - When no DSN is given, the SQLite file is `<data>/memos_prod.db` (or `memos_demo.db`), per M:internal/profile/profile.go:114-120.
  - Demo mode requires SQLite (M:internal/profile/profile.go:65-66).
- **Drivers:**
  - SQLite uses `modernc.org/sqlite`, registered under the name `"sqlite"` (M:store/db/sqlite/sqlite.go:9-10, 61).
  - Postgres uses `lib/pq` (M:store/db/postgres/postgres.go:9, 27).
  - MySQL uses the go-sql-driver with `multiStatements` so that migrations work (M:store/db/mysql/mysql.go:22-35).
- **Attachment blob storage** has three types, DATABASE, LOCAL and S3 (M:proto/store/instance_setting.proto:83-90):
  - DATABASE stores the bytes in the `attachment.blob BLOB` column (M:store/migration/sqlite/LATEST.sql:91).
  - LOCAL writes files under the data dir (M:store/attachment.go:278).
  - S3 uses an S3 client (M:provider/storage/s3/s3.go).
  - An unspecified legacy type falls back to LOCAL (M:store/storage.go:370-375, 75).
  - Thumbnails are cached on disk at `<data>/<thumbnailCacheFolder>/<uid>.v2.jpeg` (M:store/attachment.go:391).
- **No external search engine was found.** Filtering is compiled to SQL (M:filter/). The SQLite driver registers custom `unicode lower` and `regexp` scalar functions for this (M:store/db/sqlite/sqlite.go:30-36).
- **In-process caches only:**
  - Three TTL caches (instance settings, users, user settings) use a 10-minute TTL and 1000 items (M:store/store.go:30-33, 50-63; M:store/cache/cache.go).
  - An S3 client cache (M:store/store.go:35-39).
  - No Redis or other external cache was found.

### 1.2 Schema and migrations
- **Format:** raw SQL files, one set per driver, under M:store/migration/{sqlite,mysql,postgres}/. They are embedded into the binary (M:store/migrator.go:46-47).
- **Current schema = `LATEST.sql`:**
  - `preMigrate` checks whether the `memo` table exists (M:store/db/sqlite/sqlite.go:79-86). If it does not, it runs `LATEST.sql` in a single transaction and writes the schema version into `system_setting` (M:store/migrator.go:238-276).
  - Fresh installs therefore **do not replay migrations** (comment at M:store/migrator.go:27, 44).
- **Incremental migrations:**
  - There is exactly **one** per driver: `26.10/00__add_creator_indexes.sql`. For SQLite it is a single `CREATE INDEX IF NOT EXISTS` (M:store/migration/sqlite/26.10/00__add_creator_indexes.sql:1-2).
  - Older migrations were removed from the tree. The baseline is schema 0.31.8, and older databases must first be upgraded with released binaries (M:store/migration/README.md).
- **Upgrade path:** `applyMigrations` runs the pending files and the version write in one transaction (M:store/migrator.go:167-235). The code comments that MySQL commits DDL implicitly (M:store/migrator.go:221-224).
- **Size:** 13 tables in M:store/migration/sqlite/LATEST.sql (157 lines). The MySQL and Postgres files are 156 lines each.

### 1.3 Data-access layering
handler → `store.Store` (validation, caching) → `store.Driver` interface → per-engine driver with hand-written SQL → `database/sql`.
- **Handler:** `APIV1Service.DeleteMemo` calls `s.Store.DeleteMemoWithPolicy` (M:server/api/memo_service.go:534).
- **Store:** validates, then calls `s.driver.DeleteMemoWithPolicy` (M:store/memo_delete_policy.go:47-51).
- **Driver interface:** M:store/driver.go:10-40.
- **Implementations:** three parallel directories, M:store/db/sqlite/, M:store/db/mysql/ and M:store/db/postgres/, with SQL strings such as M:store/db/sqlite/memo.go:59.
- **No ORM.**

### 1.4 Connections and transactions
- Each driver opens one `*sql.DB` pool (M:store/db/sqlite/sqlite.go:61; M:store/db/postgres/postgres.go:27; M:store/db/mysql/mysql.go:35).
- No `SetMaxOpenConns`/`SetConnMaxLifetime` call was found outside tests (grep hits only in M:filter/engine_test.go:311, 630, 707).
- **SQLite DSN pragmas:**
  - `foreign_keys(0)`, `busy_timeout(10000)`, `journal_mode(WAL)`, `mmap_size(0)`, `_txlock=immediate` (M:store/db/sqlite/sqlite.go:61).
  - The rationale for IMMEDIATE is given at M:store/db/sqlite/sqlite.go:45-52.
- **Explicit transactions are pervasive:**
  - 25 `BeginTx` sites in the SQLite driver (for example M:store/db/sqlite/memo.go:17, M:store/db/sqlite/user_delete.go:25, M:store/db/sqlite/space_delete.go:15).
  - 52 sites across MySQL and Postgres.
- **Example, memo deletion** (M:store/db/sqlite/memo_delete_policy.go:12-67), all inside one transaction:
  1. Read the actor and the memo.
  2. Collect the comment subtree.
  3. Delete the memo set.
  4. Commit.
- **Isolation and locking:**
  - The SQLite auth config mutation uses `sql.LevelSerializable` (M:store/db/sqlite/auth_config.go:26).
  - The SQLite memo/attachment mutation issues an explicit `BEGIN IMMEDIATE` (M:store/db/sqlite/memo_attachment.go:16-22).
  - MySQL and Postgres use row locks with `SELECT … FOR UPDATE`, for example M:store/db/postgres/memo_delete_policy.go:28 and M:store/db/postgres/user_delete.go:38. MySQL also uses `LOCK IN SHARE MODE` (M:store/db/mysql/reaction.go:34).
- **Process-level mutexes** add further serialization (M:store/store.go:18-22).

### 1.5 Background and async work, external services
- **Webhooks:** an in-process channel queue (capacity 128) drained by 4 goroutines, with no persistence (M:internal/webhook/webhook.go:38-50). Enqueued from M:server/api/memo_service_webhooks.go:81, 100.
- **Email (SMTP):** an in-process channel queue (capacity 128) drained by 2 goroutines (M:internal/email/email.go:14-18).
- **PAT last-used timestamp:** updated in a fire-and-forget goroutine (M:server/auth/authenticator.go:205-213).
- **Upload sessions:** a per-minute ticker cleans them up in memory (M:server/api/upload_session.go:106-108).
- **AI providers:** OpenAI and Gemini (M:provider/ai/ai.go:7-10). There is also an audio/STT subpackage (M:provider/ai/stt, M:provider/ai/audiollm).
- **Identity:** OAuth2 IdP (M:provider/idp/oauth2/oauth2.go), with `idp` and `user_identity` tables (M:store/migration/sqlite/LATEST.sql:103-110, 146-157).
- **Other:** S3 object storage (M:provider/storage/s3/s3.go) and link-metadata fetching (M:internal/linkmeta).
- **No durable job queue or scheduler:**
  - `core/memopayload.Runner.RunOnce` (a full payload rebuild) is defined at M:core/memopayload/runner.go:19-72.
  - A repository-wide grep finds no caller of `NewRunner`. **[inference]** It is not wired into startup at this revision.

### 1.6 Constraints enforced by the database
- **Foreign keys: exactly one in each schema.**
  - `memo_share.memo_id REFERENCES memo(id) ON DELETE CASCADE` at M:store/migration/sqlite/LATEST.sql:140, M:store/migration/mysql/LATEST.sql:139 and M:store/migration/postgres/LATEST.sql:139.
  - `grep -i "foreign key|references|on delete"` over M:store/migration/ returns only these 3 lines.
- **FK enforcement on SQLite is explicitly off.**
  - The DSN carries `_pragma=foreign_keys(0)`, and the comment reads "No foreign key constraints: it's currently disabled by default, but it's a good practice to be explicit" (M:store/db/sqlite/sqlite.go:40-41, 61).
  - So on SQLite, the default engine, **no FK is enforced at all**, including the memo_share cascade.
  - On Postgres the memo_share FK is enforced. On MySQL it is enforced only if the table engine is InnoDB. **[inference]** No `ENGINE=` clause appears in M:store/migration/mysql/LATEST.sql, so the server default (normally InnoDB) applies.
- **Relationships that exist only in application code** (no FK in the schema):
  - `user_setting.user_id` (sqlite LATEST.sql:28)
  - `space_member.space_id/user_id` (:45-46)
  - `memo.creator_id`, `memo.space_id` (:58, :66)
  - `memo_relation.memo_id/related_memo_id` (:74-75)
  - `attachment.creator_id/memo_id` (:87, :94)
  - `inbox.sender_id/receiver_id` (:116-117)
  - `reaction.creator_id/memo_id` (:126-127)
  - `memo_share.creator_id` (:137)
  - `user_identity.user_id` (:148)
- **Cascades are done by hand in code.**
  - `deleteSQLiteMemoSetTx` deletes `memo_share`, then `memo`, then reactions, attachments and memo relations (M:store/db/sqlite/space_delete.go:94-115).
  - It deletes `memo_share` explicitly (M:store/db/sqlite/space_delete.go:130-137) even though the schema declares a cascade. This is consistent with FKs being disabled.
  - User deletion collects and deletes dependent rows in the same way (M:store/db/sqlite/user_delete.go:42-48, 97-127).
- **What the database does enforce:**
  - UNIQUE constraints: `user.username`, `idx_user_email`, `user_setting(user_id,key)`, `memo.uid`, `memo_relation(memo_id,related_memo_id,type)`, `reaction(creator_id,memo_id,reaction_type)`, `user_identity(provider,extern_uid)` and `(user_id,provider)` (M:store/migration/sqlite/LATEST.sql:15, 24, 31, 57, 77, 129, 153-154).
  - CHECK constraints on `row_status`, `visibility`, `pinned` and `space_member.role` (:14, 48, 61, 63, 64).
  - NOT NULL throughout.

### 1.7 Soft delete, derived data, async-maintained data
- **Soft delete:** `row_status IN ('NORMAL','ARCHIVED')` on `user` and `memo` (M:store/migration/sqlite/LATEST.sql:14, 61; M:store/common.go:16-19). Hard deletes also exist (§1.6).
- **Derived/denormalized column:**
  - `memo.payload` (JSON TEXT, :65) holds `MemoPayload{property{has_link, has_task_list, has_code, has_incomplete_tasks, title}, location, tags}` (M:proto/store/memo.proto:7-29).
  - It is recomputed from content on create, update and import via `memopayload.RebuildMemoPayload` (M:server/api/memo_create_helpers.go:68; M:server/api/memo_service.go:392; M:server/api/user_service_memo_import.go:367; M:core/memopayload/runner.go:74).
- **Other JSON blobs:** `space.payload`, `attachment.payload`, `inbox.message`, `idp.config` (:40, 97, 119, 109).
- **No search index** and no async-maintained table data. Webhook and email delivery are async but not persisted (§1.5).

### 1.8 Source alone vs runtime evidence
- **Established from source:**
  - The schema of a fresh install is `LATEST.sql`.
  - SQLite runs with FKs off (the DSN literal).
  - Cascades are done manually in code.
- **Needs runtime evidence:**
  - The schema version actually recorded in `system_setting` for a given database.
  - Whether an existing deployment's schema matches `LATEST.sql`. It may have come from the older migrations removed from this tree.
  - MySQL engine and FK behaviour.
  - Whether `PRAGMA foreign_keys` reads 0 on a live connection. **[inference]** The modernc driver applies `_pragma` per connection.

### 1.9 Test DB isolation
- `NewTestingStore` builds a new store per test (M:store/test/store.go:21-38).
  - SQLite, the default via the `DRIVER` env var (M:store/test/store.go:120-125), gets a **temp file** `t.TempDir()/memos_prod.db` (M:store/test/store.go:96-103).
  - MySQL and Postgres get a fresh database in a shared **testcontainers** container: `mysql:8.4` and `postgres:18` (M:store/test/containers.go:92-111, 194-210).
- Migration (LATEST.sql) runs in `NewTestingStore` (M:store/test/store.go:34).
- API tests reuse the same helper (M:server/api/test/test_helper.go:30).
- Driver selection is documented in M:store/test/README.md:7, 13-16.
- SQLite tests run with the production DSN, so **FKs are off in tests too**.

---

## 2. HedgeDoc 2 backend (TypeScript, NestJS, Knex)

### 2.1 Databases and storage
- **Three engines:** SQLite (`better-sqlite3`), PostgreSQL (`pg`) and MariaDB (`mysql2`) (H:backend/src/config/database.config.ts:168-223; H:backend/src/config/database-type.enum.ts).
- **No default engine in the app config.** `HD_DATABASE_TYPE` is a required member of a zod discriminated union (H:backend/src/config/database.config.ts:58-83, 93). If it is missing, config parsing fails and the process exits (:111-116).
  - The dev knexfile uses SQLite `./hedgedoc.sqlite` (H:backend/knexfile.ts:9-22).
  - The e2e tests default to SQLite (§2.9).
- **Pinned versions:** better-sqlite3 13.0.3, knex 3.1.0, pg 8.23.0, mysql2 3.24.2 (H:backend/package.json:51, 59, 64, 68).
- **Media blob storage backends:** filesystem, S3, Azure, WebDAV and Imgur (H:backend/src/media/backends/; config at H:backend/src/config/media.config.ts:18-54). Uploads are tracked in table `media_upload` with an enum `backend_type` (H:backend/src/database/migrations/20250312211152_initial.js:321-352).
- **No search engine and no external cache found.** A grep for redis, cache-manager or CacheModule in backend/src returns nothing.
- **Sessions are stored in the DB** via `KnexSessionStore` (H:backend/src/sessions/knex-session-store.ts:28, 43-47).

### 2.2 Schema and migrations
- **Format:** Knex schema-builder JS (CommonJS). There is **one migration**, H:backend/src/database/migrations/20250312211152_initial.js (490 lines, 17 tables, 22 `.references()`). It is CJS because Knex does not load TS here (H:backend/src/database/migrations/README.md).
- **Current schema is produced by replaying Knex migrations** at app startup:
  - `setupApp` → `runMigrations` (H:backend/src/app-init.ts:69).
  - `runMigrations` calls `knex.migrate.list()`, then `knex.migrate.up()` once per pending migration (H:backend/src/migrate.ts:35-50).
  - There is no LATEST/snapshot SQL file.
- **Column/table name constants and row TypeScript interfaces** live in a separate package, H:database/src/types/*.ts (for example H:database/src/types/note.ts:11-36). These are hand-written types, not a schema generator.
- **Seeds:** H:backend/src/database/seeds/01_user.ts, 02_api_token.ts, 03_note.ts (dev only, via knexfile).

### 2.3 Data-access layering
controller → Nest service with an injected `Knex` → Knex query builder → driver.
- **No repository layer and no ORM.**
- **Controller example:** `MeController.deleteUser` calls `mediaService.deleteFile` and `userService.deleteUser` (H:backend/src/api/private/me/me.controller.ts:63-72).
- **Service example:** `UsersService.deleteUser` runs `this.knex(TableUser).where(...).delete()` (H:backend/src/users/users.service.ts:138-139). The Knex instance arrives through `@InjectConnection()` (H:backend/src/users/users.service.ts:26; H:backend/src/notes/note.service.ts:49).
- **Module wiring:** `KnexModule.forRootAsync` from `nest-knexjs` (H:backend/src/app.module.ts:70-93).
- A custom query-builder extension exists at H:backend/src/database/extend-knex-query-builder.ts.

### 2.4 Connections and transactions
- **One Knex instance per app** (H:backend/src/app.module.ts:70).
  - Postgres and MariaDB use a pool of min 0 / max 10 with a validate health check (H:backend/src/config/database.config.ts:194-200, 215-221).
  - SQLite has no explicit pool config (:170-177).
- **23 explicit `knex.transaction(...)` call sites** in non-spec code, for example:
  - `NoteService.createNote` inserts the note, alias, first revision and group permissions in one transaction (H:backend/src/notes/note.service.ts:97-140+).
  - `RevisionsService.purgeRevisions` deletes old revisions and rewrites the latest patch (H:backend/src/revisions/revisions.service.ts:182-200).
  - Others: H:backend/src/permissions/permission.service.ts:175, 268, 302, 420; H:backend/src/alias/alias.service.ts:112, 155; H:backend/src/api-token/api-token.service.ts:61, 108.
- **Transaction propagation:** services accept an optional `transaction` argument (for example `aliasService.addAlias(noteId, newAlias, transaction)`, H:backend/src/notes/note.service.ts:127-130).
- **No explicit isolation level or row locking.** A grep for `forUpdate`, `forShare` and `isolationLevel` in backend/src returns nothing.

### 2.5 Background and async work, external services
- **Schedulers** (`@nestjs/schedule`, H:backend/src/app.module.ts:110):
  - Revision cleanup daily, plus 90 s after start (H:backend/src/revisions/revisions.service.ts:431-440).
  - Invalid API-token cleanup weekly (H:backend/src/api-token/api-token.service.ts:230).
  - OIDC client-config refresh daily (H:backend/src/auth/oidc/oidc.service.ts:115).
  - Periodic persistence of in-memory realtime notes via `setInterval`, registered with SchedulerRegistry (H:backend/src/realtime/realtime-note/realtime-note.service.ts:98-110).
- **In-process event bus** (`@nestjs/event-emitter`): `NoteEvent.DELETION`, `PERMISSION_CHANGE`, `ALIAS_UPDATE`, `CLOSE_REALTIME` (emitted at H:backend/src/notes/note.service.ts:228, 247; H:backend/src/permissions/permission.service.ts:257; H:backend/src/alias/alias.service.ts:68; handled at H:backend/src/realtime/realtime-note/realtime-note.service.ts:126, 144, 184, 198).
- **Realtime:** websocket collaborative editing (H:backend/src/realtime/).
- **Identity:** local, LDAP (`ldapauth-fork`) and OIDC (`openid-client`) (H:backend/package.json:60, 67; H:backend/src/auth/{local,ldap,oidc}).
- **External HTTP:** a PlantUML server and an image proxy (H:backend/src/config/external-services.config.ts:13-14), plus the media backends (§2.1).
- **No durable job queue.**

### 2.6 Constraints enforced by the database
- **Foreign keys:** 22 declared, 21 with `ON DELETE CASCADE` (H:…/20250312211152_initial.js, for example :92-98 `note.owner_id → user.id CASCADE`, :109-115 `alias.note_id → note.id`, :239-245 `revision_tag → revision`).
- **One FK has no ON DELETE action:** `media_upload.user_id → user.id` (:323-328). Engine-default NO ACTION/RESTRICT semantics apply.
  - The app compensates: before deleting a user, the controller deletes every media upload, both backend file and row (H:backend/src/api/private/me/me.controller.ts:67-72; H:backend/src/media/media.service.ts:144-158).
- **Deletes that rely on DB cascade.** No child cleanup appears in code for:
  - `NoteService.deleteNote`, a single `DELETE FROM note` (H:backend/src/notes/note.service.ts:227-234).
  - `UsersService.deleteUser` (H:backend/src/users/users.service.ts:138-139).
  - **If FKs are not enforced, these leave orphan rows.**
- **UNIQUE:** `user.username`, `user.guest_uuid` (:53, 58); `alias(note_id,is_primary)` named `only_one_note_can_be_primary` (:117-120; NULL-able trick, comment at :105-107); `identity(user_id,provider_type,provider_identifier)` (:170-180); composite PKs on the join tables (:207, 247, 293, 315, 369, 393, 419).
- **NOT NULL:** widespread.
- **Enums** use `table.enu(..., {useNative: true})` (:151-158, 227-230, 331-345, 436-449). **[inference]** Knex emits native enum types on PG and a CHECK constraint on SQLite. Verify in generated DDL.
- **Not DB-enforced:** `group.name` has only a non-unique index (:70).

### 2.7 SQLite FK enforcement: is PRAGMA foreign_keys on?
- **HedgeDoc never sets the pragma.**
  - The SQLite config passes only `filename` and `useNullAsDefault` (H:backend/src/config/database.config.ts:171-176).
  - The test config passes only `:memory:` (H:backend/test/test-setup.ts:211-215).
  - A grep for `pragma`/`foreign_keys` in backend/src finds nothing.
- **Enforcement relies on the library's compile-time default.** The installed better-sqlite3 13.0.3 copy is built with `SQLITE_DEFAULT_FOREIGN_KEYS=1` (H:node_modules/better-sqlite3/deps/defines.gypi:14; also H:node_modules/better-sqlite3/deps/download.sh:35).
- **[inference]** FKs are therefore ON by default on every better-sqlite3 connection. This holds only if the loaded native binary (a prebuild under H:node_modules/better-sqlite3/prebuilds) was built with those defines. Confirm at runtime with `PRAGMA foreign_keys`.
- Knex toggles `foreign_keys` only inside its SQLite ALTER emulation (H:node_modules/knex/lib/dialects/sqlite3/schema/ddl.js).

### 2.8 Soft delete, derived data, async-maintained data
- **No soft delete.** A grep for `deleted_at`, `deletedAt` and `archived` in backend/src and database/src finds nothing. All deletes are hard.
- **Derived/denormalized data:**
  - `revision` stores both the full `content` and a `patch`, plus `title`, `description`, `note_type` and a binary `yjs_state_vector` (:222-230). Title and description are derived from content.
  - `authorship_info` holds per-revision author ranges (:252-274).
- **Async-maintained data:**
  - Realtime note state lives in memory and is flushed to `revision` periodically and on close (H:backend/src/realtime/realtime-note/realtime-note.service.ts:47, 77-110).
  - Cron jobs prune revisions and tokens (§2.5).

### 2.9 Test DB isolation
- **e2e tests** (`jest-e2e.json`, `test/**/*.e2e-spec.ts`; 15 spec files under H:backend/test/{private,public}-api):
  - `HEDGEDOC_TEST_DB_TYPE` defaults to `sqlite`, which uses `better-sqlite3` with filename `:memory:` (H:backend/test/test-setup.ts:182, 208-215). For SQLite, `createTestDatabase` does nothing (:187-189).
  - For postgres or mariadb, it drops and creates a per-test database named `hedgedoc_test_<uuid>` (:181-198, 254) against services from H:backend/docker-compose.database.yml (mariadb:12.3.3, postgres:18.6).
  - Migrations run because the test build calls the real `setupApp` (H:backend/test/test-setup.ts:17, 383), which runs `runMigrations` (H:backend/src/app-init.ts:69).
  - Teardown destroys the Knex instance (H:backend/test/test-setup.ts:153-158).
- **Unit tests** (`*.spec.ts`) use `knex-mock-client` with a mock **pg** dialect and no real DB (H:backend/src/database/mock/provider.ts:16-25). 11 spec files use `mockKnexDb`.

### 2.10 Source alone vs runtime evidence
- **Established from source:**
  - The schema is the Knex DDL.
  - Cascades are declared.
  - The app relies on cascade for note and user deletion.
- **Needs runtime evidence:**
  - The `knex_migrations` table contents on a real database.
  - The actual DDL Knex emits per engine (enum/CHECK, FK clauses on SQLite).
  - That `PRAGMA foreign_keys = 1` on a live better-sqlite3 connection.

---

## 3. Karakeep (TypeScript, tRPC, Drizzle, SQLite)

### 3.1 Databases and storage
- **SQLite only**, via better-sqlite3 + Drizzle (K:packages/db/drizzle.ts:4-6, 33; K:packages/db/drizzle.config.ts:12-13 `dialect: "sqlite"`).
  - The DB file is `${DATA_DIR}/db.db`, or `./db.db` (K:packages/db/drizzle.config.ts:7-9).
  - A `DbDialect = "sqlite" | "pg"` abstraction exists, but `ACTIVE_DIALECT` is hard-coded to `"sqlite"` (K:packages/db/helpers.ts:5-7).
  - Version ranges: better-sqlite3 `^13.0.3`, drizzle-orm `^0.45.4`, drizzle-kit `^0.31.10` (K:packages/db/package.json:22-29). **node_modules is not installed in this checkout.**
- **Second SQLite DB for the queue:** Liteque uses `${dataDir}/queue.db` (K:packages/plugins/queue-liteque/src/index.ts:66).
- **Pluggable providers:** loaded in K:packages/shared-server/src/plugins.ts:27-40. The last registered provider wins (K:packages/shared/plugins.ts:81, 93).
  - Assets: Filesystem (always registered, K:packages/plugins/assetstore-filesystem/index.ts:19-23) or S3 when `assetStore.type === "s3"` (K:packages/plugins/assetstore-s3/index.ts:43-60).
  - Queue: Liteque (always, K:packages/plugins/queue-liteque/index.ts:6-10) or Restate when configured (K:packages/plugins/queue-restate/index.ts:24-28).
  - Search: Meilisearch when configured (K:packages/plugins/search-meilisearch/index.ts:6-12) or Turbopuffer.
  - Vector store: Meilisearch or Turbopuffer.
  - Rate limiting: in-memory or Redis (`REDIS_URL`, K:packages/shared/config.ts:278).

### 3.2 Schema and migrations
- **Source of truth:** Drizzle TS schema, K:packages/db/schema.ts (1419 lines, 34 `sqliteTable` definitions).
- **Migrations are generated SQL:**
  - `drizzle-kit generate` (K:packages/db/package.json:11) writes to K:packages/db/drizzle/.
  - There are **99 SQL migrations**, `0000_…` to `0098_import_staging_session_status_created_at_idx.sql`, with 99 entries in `drizzle/meta/_journal.json` plus snapshots.
- **Current schema = replaying all migrations** with Drizzle's migrator:
  - Production: K:packages/db/migrate.ts:10-14 (skipped in degraded mode). Docker bundles it to `/db_migrations` (K:docker/Dockerfile:108-120), and an s6 init service runs it (K:docker/root/etc/s6-overlay/s6-rc.d/init-db-migration/run:5).
  - Tests: `getInMemoryDB(true)` (K:packages/db/drizzle.ts:36-43).
- **[inference]** Drizzle records applied migrations in a `__drizzle_migrations` table. Not verified from source here.

### 3.3 Data-access layering
- **REST (Hono) → tRPC caller → router → model/service → repo → Drizzle → better-sqlite3:**
  - The REST layer builds a tRPC server caller (K:packages/api/middlewares/auth.ts:4-7, 20).
  - Router: K:packages/trpc/routers/highlights.ts:17, 26 creates `new HighlightsService(ctx.db)`.
  - Service and repo: K:packages/trpc/models/highlights.service.ts:22-26 and K:packages/trpc/models/highlights.repo.ts:31-35, with Drizzle relational queries `db.query.highlights.findFirst`.
- **Older modules skip the repo layer**, for example router → `Bookmark` model → `ctx.db.delete(bookmarks)` (K:packages/trpc/routers/bookmarks.ts:774-781; K:packages/trpc/models/bookmarks.ts:1081-1091). Some routers query `ctx.db` directly (K:packages/trpc/routers/bookmarks.ts:350).
- **Workers access the same `db`** (for example K:apps/workers/workers/webhookWorker.ts:4, 76-77).

### 3.4 Connections and transactions
- **One process-wide better-sqlite3 connection**, cached on `globalThis` so that Next.js does not open two (K:packages/db/drizzle.ts:27-33).
- **Pragmas** (K:packages/db/sqlite.ts):
  - WAL with `synchronous=NORMAL` when `DB_WAL_MODE` is set (default `false`, K:packages/shared/config.ts:355), otherwise `journal_mode=DELETE` (:28-33).
  - `cache_size` (:36).
  - **`foreign_keys = ON` (:37).**
  - `temp_store=MEMORY` (:38).
  - Read-only `query_only` in degraded mode (:40-41).
  - `PRAGMA optimize` at open and every 24 h (:5, 48-56).
- **21 `db.transaction(...)` sites** in non-test trpc code. Drizzle better-sqlite3 transactions are synchronous callbacks. Examples:
  - Bookmark creation: a quota check and inserts in one transaction with `{behavior: "immediate"}` (K:packages/trpc/routers/bookmarks.ts:350-481).
  - User creation, with the comment "reads before writing, so reserve the writer slot" and `behavior: "immediate"` (K:packages/trpc/models/users.ts:88-148).
  - Others: K:packages/trpc/models/lists.ts:316, 639; K:packages/trpc/models/backups.ts:115; K:packages/trpc/routers/subscriptions.ts:179, 262, 698.

### 3.5 Background workers, queues, external services
- **Worker process:** K:apps/workers/index.ts loads plugins and builds the workers (:39-80). Workers include crawler, low-priority crawler, inference (OpenAI/Ollama), embeddings, search indexing, admin maintenance, video, feed, webhook, rule engine, backup, asset preprocessing and import (K:apps/workers/workers/).
- **Queues** are defined in K:packages/shared-server/src/queues.ts:93-387 (link crawler, low-priority crawler, openai, embeddings, search indexing, admin maintenance, video, feed, webhook, rule engine, backup). They are persisted in Liteque's `queue.db` by default, or in Restate.
- **External services:**
  - LLM: `OPENAI_API_KEY`/`OPENAI_BASE_URL`, `OLLAMA_BASE_URL`, embeddings key (K:packages/shared/config.ts:71, 82, 92, 427-481).
  - Headless browser for crawling: `BROWSER_WEB_URL`/`BROWSER_WEBSOCKET_URL` (:121-122, 493-494; K:apps/workers/workers/crawler/).
  - Meilisearch/Turbopuffer, S3, Redis (§3.1).
  - SMTP via nodemailer (K:packages/trpc/email.ts:1, 17; config :223, 411-413).
  - OAuth/OIDC via `OAUTH_WELLKNOWN_URL` (:61, 397) through better-auth's `genericOAuth` with the Drizzle adapter (K:apps/web/server/auth.ts:9-12).
  - Outgoing webhooks (`webhooksTable`, webhook worker) and RSS feeds.

### 3.6 Constraints enforced by the database
- **Foreign keys:** 48 column-level `.references()`, and **every one declares ON DELETE**: 42 `cascade` and 6 `set null` (`set null` at K:packages/db/schema.ts:580, 639, 671, 804, 1024, 1118).
  - There are also 3 composite FKs, `(userId, tagId) → bookmarkTags(userId, id)` with cascade, which enforce ownership (K:packages/db/schema.ts:877-881, 908-917).
  - Example: `bookmarks.userId → user.id cascade` (:259-261). `bookmarkLinks.id` is both PK and FK to `bookmarks.id` with cascade (:312-319).
- **FK enforcement:**
  - Production: on, via the explicit pragma (K:packages/db/sqlite.ts:37).
  - Tests: `getInMemoryDB` opens `new Database(":memory:")` **without** calling `openSqliteDatabase`, so the pragma is not set (K:packages/db/drizzle.ts:36-43). Enforcement in tests then depends on the better-sqlite3 build default.
  - **[inference]** The default is ON per the v13.0.3 build defines seen in the HedgeDoc checkout (H:node_modules/better-sqlite3/deps/defines.gypi:14). Karakeep's own node_modules is absent, so this is unverified for Karakeep.
  - One test comment presumes the cascade fires ("implicitly, the progress cascade deleted") (K:packages/trpc/routers/bookmarks.test.ts:1851).
- **UNIQUE:**
  - `user.email` (:50); `accounts(providerId, accountId)` (:157); `sessions.token` (:172); `apiKeys.keyId` and `(name, userId)` (:223, 233).
  - `bookmarkTags(userId, name)` and `(userId, id)` (:532-533); `bookmarkLists(userId, id)` (:588); `listCollaborators(listId, userId)` (:643).
  - `rssFeedImports(rssFeedId, entryId)` (:810); `importSessionBookmarks(importSessionId, bookmarkId)` (:1076); and others.
- **No CHECK constraints:**
  - There is no `check(` in schema.ts, and the only `CHECK` text in drizzle/*.sql is absent: the grep returned no files.
  - Drizzle `text(..., {enum: [...]})` columns such as `crawlStatus`, `taggingStatus` and `assetType` therefore exist **only in TypeScript**. The migration adds `crawlStatus` as plain `text DEFAULT 'pending'` (K:packages/db/drizzle/0017_slippery_senator_kelly.sql:1).
- **Relationships that exist only in application code:**
  - `bookmarkLinks.contentAssetId` (:332).
  - `bookmarkAssets.assetId` (:503).
  - Nullable `ruleEngineActions.listId` (:901). Its `tagId` is covered only by the composite FK.
- **Migration caveat:** migration 0084 wraps a table rebuild in `PRAGMA foreign_keys=OFF/ON` (K:packages/db/drizzle/0084_rule_engine_multi_list_support.sql:15, 54). **[inference]** If Drizzle's migrator runs the file inside a transaction, SQLite ignores the pragma there. This only matters for migration-time behaviour.

### 3.7 Soft delete, derived data, async-maintained data
- **Archival flag, not deletion:** `bookmarks.archived` (K:packages/db/schema.ts:255). Bookmark deletion is a hard delete (K:packages/trpc/models/bookmarks.ts:1083-1091).
- **Async-maintained status columns:** `bookmarks.taggingStatus`, `summarizationStatus` and `embeddingStatus` (:262-268), and `bookmarkLinks.crawlStatus`, `crawledAt`, `htmlContent` and reader-view fields (:322-345). These are filled by the crawler and inference workers.
- **External derived stores:**
  - The search index is maintained through `SearchIndexingQueue`.
  - Embeddings go through `EmbeddingsQueue`.
  - Both are enqueued on delete (K:packages/trpc/models/bookmarks.ts:1093-1112).
- **Asset files on disk/S3** are removed by `cleanupAssets` after a delete (:1123-1125; defined :1066). Orphans are swept by the admin `tidy_assets` task (K:apps/workers/workers/adminMaintenance/tasks/tidyAssets.ts:30-34). DB rows and blobs are therefore **not transactionally consistent**.

### 3.8 Test DB isolation
- `defaultBeforeEach` → `buildTestContext` → `getTestDB()` gives a fresh **in-memory** SQLite per test with all 99 migrations applied (K:packages/trpc/testUtils.ts:28-30, 125-139, 179; K:packages/db/drizzle.ts:36-43).
- Queues are replaced with `vi.fn` mocks (K:packages/trpc/testUtils.ts:11-22, 142-175), so workers, search and the crawler are not exercised.
- 7 files reference `getInMemoryDB`/`getTestDB`.
- **E2E tests** use docker-compose with Meilisearch, Chrome, Garage (S3) and an LLM mock (K:packages/e2e_tests/docker-compose.yml:94, 102, 124, 143).

### 3.9 Source alone vs runtime evidence
- **Established from source:**
  - Production sets FKs on.
  - The schema and FK set.
  - The migration count.
- **Needs runtime evidence:**
  - `PRAGMA foreign_keys` on the test in-memory connection.
  - The `__drizzle_migrations` contents.
  - That the replayed migrations equal schema.ts (drift check: compare `drizzle-kit` snapshot against a live DB).
  - Behaviour of migration 0084's pragma inside the migrator.

---

## 4. Comparison

| Dimension | Memos | HedgeDoc | Karakeep |
|---|---|---|---|
| Engines | SQLite (default), MySQL, Postgres | SQLite, Postgres, MariaDB (no default; env required) | SQLite only (+ separate queue.db) |
| Schema source of truth | Hand-written `LATEST.sql` per driver + 1 incremental | 1 Knex JS migration (17 tables) | Drizzle TS schema → 99 generated SQL migrations |
| Fresh-DB construction | Run LATEST.sql | Replay Knex migrations at startup | Replay Drizzle migrations |
| Declared FKs | 1 (memo_share → memo CASCADE) | 22 (21 CASCADE, 1 no action) | 51 (45 CASCADE incl. 3 composite, 6 SET NULL) |
| FK enforcement on SQLite | **Explicitly OFF** (`foreign_keys(0)`) | Not set by app; relies on better-sqlite3 default ON [inference] | Explicit ON in prod; tests rely on library default [inference] |
| Cascades performed by | Application code (manual multi-table deletes) | DB (app issues single-row deletes) | DB (+ app for external blobs/index) |
| CHECK constraints | Yes (row_status, visibility, pinned, role) | Enums via Knex `enu` [inference: CHECK on SQLite] | None (enum only in TS) |
| Data access style | Raw SQL per engine, `database/sql` | Knex query builder in services | Drizzle ORM (query builder + relational API) |
| Explicit transactions | Many, with IMMEDIATE / FOR UPDATE / SERIALIZABLE | 23 sites, no locking | 21 sites, some `immediate` |
| Async parts | In-memory webhook/email goroutine queues | Cron jobs, event emitter, realtime flush | Durable queue (Liteque/Restate), many workers, search/vector index, LLM, crawler |
| Test DB | Temp-file SQLite per test; testcontainers MySQL/PG | `:memory:` SQLite; per-test DB on PG/MariaDB via compose | `:memory:` SQLite per test, queues mocked |

### Recommendation: the two strongest candidates for relational-database validation

1. **HedgeDoc. This is the strongest choice.**
   - It has real cascading FKs across a normalized schema of 17 tables and 22 FKs.
   - Its application code **depends** on DB cascades. `deleteNote` and `deleteUser` are single-row deletes (H:backend/src/notes/note.service.ts:227-234; H:backend/src/users/users.service.ts:138-139), so before/after checks on child tables (alias, revision, revision_tag, authorship_info, permissions, sessions) directly test FK behaviour.
   - It has one deliberate non-cascading FK, `media_upload.user_id`, with app-side compensation. This is a good negative/ordering case.
   - It runs on 3 engines with a runnable isolated DB: in-memory SQLite by default, per-test PG/MariaDB databases via compose.
   - **Risks:**
     - FK enforcement on SQLite is implicit (a library compile flag), not configured by the app. Assert `PRAGMA foreign_keys` first.
     - The `:memory:` database is not inspectable from outside the process. Before/after checks must run in-process, or the filename must be swapped for a temp file.
     - There is only one migration, so migration-history testing is thin.

2. **Karakeep.**
   - It has the richest FK graph, with 51 FKs including SET NULL and composite ownership FKs.
   - Production explicitly sets `foreign_keys = ON`.
   - There are 99 real migrations, which suits migration-replay and drift validation.
   - It has a cheap isolated in-memory DB per test.
   - **Risks:**
     - SQLite only, so there is no cross-engine coverage.
     - The test DB path skips the pragma (K:packages/db/drizzle.ts:36-43). Verify enforcement at runtime.
     - There are no CHECK constraints (enums are only in TS).
     - Significant state lives outside the DB (queue.db, search index, asset files), so "DB consistent" does not mean "system consistent".
     - node_modules is not installed in this checkout.

**Memos is weaker for FK/cascade validation.**
- It declares one FK, and on its default engine (SQLite) it disables enforcement explicitly (M:store/db/sqlite/sqlite.go:40-41, 61). All referential integrity is application code.
- It is still valuable for a different purpose: validating application-maintained integrity, and multi-engine parity (the same tests run on SQLite, MySQL and Postgres via testcontainers, with explicit locking).
- It also has real CHECK and UNIQUE constraints.

**Coverage gap:**
- The two recommended apps do enforce FKs, at least on paper. HedgeDoc's SQLite enforcement is implicit, and Karakeep's test path relies on the same library default.
- None of the three exercises Postgres-specific integrity features: deferrable constraints, partial/exclusion constraints, triggers, row-level security, or explicit isolation levels beyond Memos' one `LevelSerializable`.
- None has a schema where Postgres is the primary or required engine.
- If that matters, an additional application would fill the gap. It should:
  - be Postgres-first, with migrations that declare FKs with mixed ON DELETE actions, CHECK constraints and triggers;
  - have a test harness that creates a disposable Postgres database (for example a Rails, Django or Ecto app using a transactional test DB).
