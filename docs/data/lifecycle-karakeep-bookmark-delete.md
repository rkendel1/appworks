# Karakeep: what deleting a bookmark does to related records

Phase 3 experiment 1 of 3. Application: karakeep-app/karakeep at `27bf814dad41e572550b4d0deb9aaaab37f6d0d6`.
Operation: `operation:trpc.bookmarks.deleteBookmark`.

## Evidence

| | |
|---|---|
| Plan | `sha256:33eeadae99a795633b8abc7b8040d56185eb2b7dad76e61d2db3753236dad0f5` (approved by the user for this exact plan; used by observe.5) |
| Graph the plan was made against | `sha256:36fb3ddd88a050bbe8f74fecdf18e8879c26bab381b0f630f6101ac23943980c` |
| Runtime evidence | [`../m2/karakeep/evidence/runtime-evidence-5-cascade-state.json`](../m2/karakeep/evidence/runtime-evidence-5-cascade-state.json) (workspace artifact `sha256:f38edb06…`) |
| Probe | [`../m2/karakeep/probes/appworks-probe.bookmark-delete-cascade.test.ts`](../m2/karakeep/probes/appworks-probe.bookmark-delete-cascade.test.ts) (sha256:fb0e47c9…, embedded in the plan) |
| Prediction source | [`artifacts/karakeep-27bf814.data-model.json`](artifacts/karakeep-27bf814.data-model.json): foreign keys from the applied migrations, `enforced: database` (`packages/db/sqlite.ts:37` sets `foreign_keys = ON`) |
| Database | Karakeep's own test setup: a fresh SQLite database migrated with the repository's migrations. Synthetic rows only. |

The run before this one (observe.4, plan `a199ee76…`) also passed 7 of 7, but it recorded no state, because of a runner defect fixed in
2284dc5. That evidence is kept as `runtime-evidence-4-cascade-no-state.json` and is not used for the comparison below.

## What the probe did

- **Fixture,** created through the real tRPC callers:
  - user A: a target bookmark with 2 tags (`probe-shared`, `probe-only`), 1 highlight, membership in 1 manual list, and 1 reading-progress row;
  - user A: a sibling bookmark tagged `probe-shared`, in the same list;
  - user B: one bookmark of their own.
- **Each table was read in full before and after the call.** The diff counts the rows that left or appeared in each table, compared as whole rows.

## Prediction compared with observation

**Owner (A) deletes the target:**

| Table | Predicted (applied schema) | Observed |
|---|---|---|
| bookmarks | −1 (the deleted row) | −1 |
| bookmarkLinks | −1 cascade | −1 |
| tagsOnBookmarks | −2 cascade | −2 |
| highlights | −1 cascade | −1 |
| bookmarksInLists | −1 cascade (the target's membership only) | −1 |
| userReadingProgress | −1 cascade | −1 |
| bookmarkTags (tags themselves) | unchanged: not referenced by bookmarks | unchanged |
| bookmarkLists (the list) | unchanged | unchanged |
| every other table | unchanged | unchanged |

- **Queues:** the search-indexing and embeddings queues each received a `type: "delete"` job for the target. The test environment mocks them, so only the call was observed, not what a worker does with it.
- **Sibling:** it still has tag `probe-shared` and is still in the list.

**Non-owner (B) deletes A's target:** the call is rejected and no table changes (`{}`).

**Karakeep's own tests in the plan all passed:**
- `delete bookmark`;
- `privacy`;
- `reading progress is deleted when bookmark is deleted`;
- `quota enforcement after deletion`;
- the shared-lists case `should not allow collaborator to delete bookmark they don't own`.

**The prediction held for every table the fixture populated.** No prediction was wrong in this experiment.

## What did the deleting

- **The application deletes one row.** `Bookmark.delete()` (`packages/trpc/models/bookmarks.ts:1081`) issues a single `DELETE FROM bookmarks WHERE userId = ? AND id = ?`. It deletes nothing else, then enqueues the two jobs.
- **The database removed the 5 dependent rows.** This comes from reading the code: no application statement deletes them. Run 3 observed `PRAGMA foreign_keys = 1` on the same test database setup (better-sqlite3 13.0.3 is built with foreign keys on by default).
- **This run did not observe the mechanism directly.** The probe did not try the same delete with foreign keys off. So "database cascade, not application cleanup" is an inference from code plus run 3. It is not an observation of this run.
- **The ownership check happens twice:**
  - `ensureOwnership()` before the delete: this is what refused user B, since no table changed;
  - again in the delete's own `WHERE userId = ?`.
  This is the effect-level fact the graph does not show yet (Phase 4).

## Observed but not predicted as a problem

- **Tag `probe-only` stays after the delete.** The target was its only bookmark, and it remains in `bookmarkTags` with no bookmarks.
  - The schema has no reference from a tag to its bookmarks, so nothing cascades to it.
  - Nothing on the delete path cleans it up.
  - Whether Karakeep considers an unused tag an orphan or a deliberate retention is not established. This is a business question, not something to infer from the schema.

## Not exercised (predictions still unverified)

The fixture populated no rows in these tables, so their predicted behaviour was not tested:
- `assets` (→ cascade, then `backups`), `bookmarkAssets`, `bookmarkTexts`, `importSessionBookmarks`: predicted cascade;
- `importStagingBookmarks.resultBookmarkId` and `rssFeedImports.bookmarkId`: predicted set null.

Covering them needs fixtures for assets, imports and RSS feeds. Each needs a separate plan and approval.

## The graph's answer to the same question

`project graph <id> data bookmarks` (saved output: [`graph-results/karakeep-bookmarks.txt`](graph-results/karakeep-bookmarks.txt)):
- **Cascade prediction:** it lists the same cascade as the prediction above: 9 tables, then `backups` through `assets`, plus 2 set null. Each step is labelled a static prediction, enforced by the database.
- **Against the observation:** for the 5 tables this fixture populated, it agrees with what was observed.
- **Missing deleter (false negative):** it does not list `trpc.bookmarks.deleteBookmark` as a deleter of `bookmarks`. The call goes through `Bookmark.fromId(...)` and then `.delete()` on an untyped local, which the program analysis does not resolve. So the graph can predict what deleting a bookmark does, but cannot yet say that this operation deletes one.

## Status by kind of fact

| Fact | Kind |
|---|---|
| FKs from 5 child tables to `bookmarks` with ON DELETE CASCADE | extracted (applied migrations) |
| Foreign keys enforced in the test database | runtime-observed (run 3 pragma); in production, extracted from `sqlite.ts:37` |
| Owner delete removes exactly those rows | runtime-observed (this run) |
| Non-owner delete changes nothing | runtime-observed (this run) |
| Child rows removed by the database cascade, not by application code | inferred (code reading + run 3) |
| Unused tag retained | runtime-observed; whether that is intended is unknown |
| Set-null and asset cascades | predicted only, not exercised |
