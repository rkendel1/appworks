# HedgeDoc: what deleting a note does to related records

Phase 3 experiment 2 of 3. Application: hedgedoc/hedgedoc at `389206fce19abb92c8a2490e0ae95c66f1ea0903`.
Operation: `operation:http.delete-notes-notealias` (`DELETE /api/private/notes/:noteAlias`, `NotesController.deleteNote`).

## Evidence

| | |
|---|---|
| Plan | `sha256:0c45b21acd6bd9ef7e77748927367d5d0b23f78b97d080daea56d2fa7db92ad4` (approved by the user for this exact plan; used by observe.7) |
| Graph | `sha256:d8e25f1e5b1a8e4dcc48996848820e3c2285535c153df04ddae8b7cb7f4ea316` (format `/3`, with the data layer) |
| Runtime evidence | [`evidence/hedgedoc/runtime-evidence-7-cascade-state.json`](evidence/hedgedoc/runtime-evidence-7-cascade-state.json) |
| Probe | [`probes/hedgedoc/appworks-probe.note-delete-cascade.e2e-spec.ts`](probes/hedgedoc/appworks-probe.note-delete-cascade.e2e-spec.ts) |
| Toolchain | node 24.22.3 (`.nvmrc` 24.20.0), pnpm 11.24.0 (`devEngines.packageManager`) |
| Database | HedgeDoc's own test setup: SQLite through `better-sqlite3` 13.0.3, migrated with the repository's Knex migrations. Synthetic rows only. |

**Previous run that failed:** an earlier approved run (plan `de012f93…`, observe.6) ran no test. Its install used pnpm 10, because the planner did not read HedgeDoc's pnpm pin in `devEngines.packageManager`. That is fixed in 9cb67ca, and the failed run is kept as `runtime-evidence-6-install-failed-pnpm10.json`.

## The question

- **The code deletes one row.** `NoteService.deleteNote` (`backend/src/notes/note.service.ts:227`) deletes the `note` row and nothing else.
- **The schema declares cascades.** The migrations declare ON DELETE CASCADE to `note` from 7 tables, and to `revision` from 2 more.
- **Nothing in HedgeDoc says whether SQLite enforces them.** Nothing in the code sets `foreign_keys`, so the data model recorded the enforcement as **unknown**. If it is not enforced, deleting a note leaves orphaned aliases, revisions, permissions, pins and visits.

## What the probe did

**Fixture**, built with HedgeDoc's test builder (users and notes) and then its own services. User 1's note `testAlias1` was given:
- a second alias;
- a read permission for user 2;
- a visit by user 2;
- a pin by user 1.

**Prediction** (computed in the fixture's own state before the delete): the rows each declared cascade reaches.

**Recorded**, as an `APPWORKS-STATE` line printed before any assertion:
- the response status;
- `PRAGMA foreign_keys`;
- the predicted and observed change per table;
- any rows left pointing at a missing note or revision.

## Result

**Owner deletes the note:** HTTP 204. `PRAGMA foreign_keys` = **1**.

| Table | Predicted | Observed |
|---|---|---|
| note | −1 | −1 |
| alias | −2 | −2 |
| revision | −1 | −1 |
| note_user_permission | −1 | −1 |
| note_group_permission | −2 | −2 |
| user_pinned_note | −1 | −1 |
| visited_notes | −1 | −1 |
| every other table | unchanged | unchanged |

No orphans in any of the 9 referencing tables.

**User 2 (read permission) deletes user 1's note:** HTTP 403, and no table changed.

HedgeDoc's own 5 tests for this endpoint passed in the same run.

**The prediction held exactly.**

## What this resolves, and what it does not

- **Enforcement on SQLite: resolved for this setup.** The database enforces the foreign keys in HedgeDoc's SQLite test configuration, and the cascades did the cleanup. No application code deletes these rows.
- **Where the enforcement comes from:**
  - It is not HedgeDoc's code or configuration. It is the driver's build: `better-sqlite3` 13.0.3 compiles SQLite with `SQLITE_DEFAULT_FOREIGN_KEYS=1` (its `deps/defines.gypi`; checked during the Karakeep runs, which pin the same version).
  - The production SQLite connection (`database.config.ts:172`) uses the same driver and version, so it is **inferred** to enforce them too.
  - Two things could break that inference: a different `better-sqlite3` version, or someone setting the pragma off.
- **Graph status:** the static extractor is right to say `unknown` from the code alone. A rule that knows which driver versions default foreign keys on would turn this into a cited static fact. It would also apply to Karakeep, which sets the pragma explicitly anyway. That rule is not written yet.
- **Postgres and MariaDB are not observed.** Both enforce declared foreign keys (MariaDB with InnoDB), but this run used SQLite only.
- **Not exercised:** `authorship_info`, `revision_tag` (through `revision`) and `media_upload_note` had no rows for this note, so their cascades were predicted (0 rows) but not exercised. The media-handling branch of `deleteNote` (`keepMedia`) is covered only by HedgeDoc's own tests, which check the upload count and do not record table state.
- **Ownership is enforced twice:**
  - `@RequirePermission(FULL)` refuses a user holding only read permission, with a 403 before the handler;
  - `isOwner` inside the handler is the second check.
  The probe exercised only the first. That is consistent with the 403 and no change, but it does not tell the two apart.

## Status by kind of fact

| Fact | Kind |
|---|---|
| 9 cascading foreign keys to `note` and `revision` | extracted (Knex migrations) |
| Foreign keys enforced in HedgeDoc's SQLite test database | runtime-observed (this run, pragma = 1) |
| Owner delete removes exactly the cascaded rows, with no orphans | runtime-observed |
| Read-only user's delete refused, nothing changes | runtime-observed |
| Cleanup done by the database cascade, not the application | observed: the application issues a single-row delete (code) and every dependent row went (run) |
| Production SQLite enforces them too | inferred (same driver and version) |
| Postgres and MariaDB behaviour | not observed |
| authorship_info, revision_tag, media_upload_note cascades | predicted, not exercised |
