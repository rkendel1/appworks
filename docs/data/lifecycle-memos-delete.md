# Memos: what deleting a memo does to related records

Phase 3 experiment 3 of 3. Application: rkendel1/memos at `e0ce8569589b2eccafd13e262ea3e320251858f2`.
Operation: `operation:memos.api.MemoService.DeleteMemo` (handler `APIService.DeleteMemo`, `server/api/memo_service.go:489`).

## Evidence

| | |
|---|---|
| Plan | `sha256:32aee285c502cf1a2666251d7a3600a9b2b04670bfac17a900a4b804cd2c08b8` (approved by the user for this exact plan; used by observe.1) |
| Graph | `sha256:fe1249aa1f7c36b9e83764a1b8badc99dae56f1273afdfc33c4c5b4351034bc1` (format `/3`, with the data layer) |
| Runtime evidence | [`evidence/memos/runtime-evidence-1-memo-delete.json`](evidence/memos/runtime-evidence-1-memo-delete.json) (digest `sha256:3726c9bd…`) |
| Probe | [`probes/memos/appworks_probe_memo_delete_cascade_test.go`](probes/memos/appworks_probe_memo_delete_cascade_test.go) (package `api`, placed by the plan as a new `_test.go` file; no Memos file modified) |
| Toolchain | go1.27.2 linux/amd64 (from `go.mod`, fetched by `GOTOOLCHAIN=auto` from the local module cache; `GOPROXY=off`, `GOFLAGS=-mod=mod`) |
| Database | Memos's own test store: a fresh SQLite file per test, opened through the production driver (`store/db/sqlite/sqlite.go:61`) and migrated with the repository's migrations. Synthetic rows only. |

## The question

- **The schema declares almost nothing.** Of the tables a memo touches, only `memo_share` declares a foreign key to `memo` (`ON DELETE CASCADE`, sqlite `LATEST.sql:133`).
- **The SQLite connection turns enforcement off.** The DSN sets `_pragma=foreign_keys(0)` (`sqlite.go:61`), so even that cascade cannot fire.
- **So the cleanup, if any, must be application code.**
  - `DeleteMemoWithPolicy` (`store/db/sqlite/memo_delete_policy.go:12`) works in one transaction:
    1. checks the actor;
    2. refuses a non-creator, non-admin with `ErrMemoPermissionDenied` (line 34);
    3. collects the comment subtree (`listSQLiteCommentSubtreeMemoIDs`, line 72);
    4. calls `deleteSQLiteMemoSetTx` (`space_delete.go:94`).
  - `deleteSQLiteMemoSetTx` deletes, for the whole memo set:
    - `memo_share`;
    - `memo`;
    - `reaction`;
    - `attachment`;
    - `memo_relation` (both directions).
  - After the commit, the handler cleans up attachment storage and sends SSE and webhook events.
- **The experiment asks four things:**
  - Does that code remove exactly the dependents it names?
  - Does it leave unrelated records alone?
  - Are any orphans left?
  - Does a non-owner's delete change nothing?

## What the probe did

**Fixture**, through Memos's own store API: two ordinary users, `owner` and `other`. Records:
- a PUBLIC target memo by owner;
- a comment on the target by other, and owner's reply to that comment;
- a referrer memo with a REFERENCE relation to the target;
- reactions: other on the target, owner on the comment;
- an attachment on the target;
- a share of the target.

**Unrelated control:** a separate memo with other's reaction and owner's attachment.

**Recorded**, as an `APPWORKS-STATE` line printed before any assertion:
- the handler's error and gRPC code;
- `PRAGMA foreign_keys`;
- the per-table row change, from a full snapshot of every table before and after;
- rows in `memo_relation`, `reaction`, `attachment` and `memo_share` left pointing at a missing memo;
- the number of `inbox` rows.

## Result

**Owner deletes the target memo:** no error. `PRAGMA foreign_keys` = **0**.

| Table | Predicted (from the code) | Observed |
|---|---|---|
| memo | −3 (target, comment, reply) | −3 |
| memo_relation | −3 (two comment links, one reference) | −3 |
| reaction | −2 (on target, on comment) | −2 |
| attachment | −1 | −1 |
| memo_share | −1 | −1 |
| inbox | unchanged | unchanged (1 row) |
| every other table | unchanged | unchanged |

- **No orphans.**
- **The unrelated memo, its reaction and its attachment are still there.**
- **The referrer memo is still there;** only its relation row went.

**Other user deletes owner's memo:** `PermissionDenied`, and no table changed.

Memos's own 6 tests for this operation passed in the same run:
- attachment storage cleanup;
- webhook read access;
- comment-subtree-only deletion;
- global feed;
- admin superuser;
- notification omission.

**The prediction from the code held exactly.**

## What the graph predicted, and why it was wrong

`project graph prj_20700014487142bc data memo` on the same graph says:

```
referenced by (1):
  <- memo_share(memo_id) ON DELETE cascade; differs by schema: mysql: unknown; postgres: unknown; sqlite: not-enforced
deleting one row of this table: STATIC PREDICTION from declared foreign keys ...
  memo_share rows whose (memo_id) reference it would be deleted (ON DELETE CASCADE)  [... sqlite: not-enforced]
operations that can delete rows of this table:
  none found by static reading
```

- **What it got right:**
  - the one declared foreign key;
  - enforcement **not-enforced** on SQLite, read from the DSN;
  - no structure-derived ownership claim.
- **What it missed:**
  - The cleanup is in application code, not in the schema.
  - The graph cannot see that cleanup. It reads deletions only from foreign keys, and it found no operation that deletes `memo`. In fact `DeleteMemo` deletes from five tables through `tx.ExecContext` strings built in helpers.
  - It also cannot tell that `memo_share` went because of the application's `DELETE`. The declared cascade did not do it.

**This gap is Phase 4's input.** Phase 4 needs operation-level effects read from the code that issues the SQL, including:
- the `memo_id IN (…)` predicates;
- the subtree query;
- the `creator_id != actor && !admin` refusal.

## What this resolves, and what it does not

- **Application-managed cleanup on SQLite: resolved for this setup.**
  - Foreign keys were off (pragma 0, set by Memos's own DSN).
  - The sqlite migrations contain no `CREATE TRIGGER`; checked by grep, and not observed at runtime.
  - Every dependent row still went.
  - So the deletions were done by the statements in `deleteSQLiteMemoSetTx`. This is **inferred from the code plus the observation**; the run did not trace the individual statements.
- **Notifications are kept and hidden.**
  - The `inbox` row about the comment survives the delete. `inbox` has no memo column; the memo id is inside a JSON message.
  - Memos's own test `TestListUserNotificationsOmitsNotificationWhenMemoDeleted` (passed in this run) asserts that such notifications are omitted when read.
  - So the lifecycle here is "retain, filter on read", not "delete".
- **Two refusal checks:**
  - The refusal came from the handler's `access.CanManageMemo` (`memo_service.go:511`).
  - The store's own check (`memo_delete_policy.go:34`) is behind it and was **not exercised separately**. The probe cannot tell the two apart.
- **Not exercised:**
  - the Postgres and MySQL drivers. Each has its own `DeleteMemoWithPolicy`, and their schemas declare the same single foreign key. Whether those databases enforce it is unknown in the graph and was not observed.
  - space-audience memos and the space-membership branch;
  - deletion by an admin;
  - attachment-storage cleanup failure after the commit;
  - a mid-transaction failure and rollback;
  - webhook and SSE effects. Memos's own tests cover these, but the probe did not record them.

## Three applications compared

| | Karakeep (bookmark) | HedgeDoc (note) | Memos (memo) |
|---|---|---|---|
| Who removes dependents | database cascade | database cascade | application code, in one transaction |
| Foreign keys declared to the parent | 9 cascading tables (+ 2 set null) | 9 cascading (to note and revision) | 1 (memo_share) |
| Enforcement observed | pragma 1, set explicitly by Karakeep | pragma 1, from the driver build default | pragma 0, set explicitly by Memos |
| Where the delete statement is | one row (`Bookmark.delete()`); the cascade is inferred, not isolated | one row (`NoteService.deleteNote`) | five tables (`deleteSQLiteMemoSetTx`) plus comment subtree |
| Rows removed in the run (parent included) | 7 over 6 tables | 9 over 7 tables | 10 over 5 tables |
| Orphans | none | none | none |
| Records kept on purpose | unused tag | none seen | inbox notification (hidden on read) |
| Non-owner delete | refused, no change | 403, no change | PermissionDenied, no change |
| Graph's static prediction | matched; operation not listed as deleter | matched; enforcement unknown statically | only memo_share via FK (not enforced); real cleanup invisible |
| Kind of fact | runtime-observed (SQLite) | runtime-observed (SQLite test DB) | runtime-observed (SQLite) |

**What the comparison shows:**
- A foreign-key-only reading predicts the lifecycle well only when the database does the cleanup, as in Karakeep and HedgeDoc.
- When the application does the cleanup, as in Memos, that reading says almost nothing true.
- **Missing in all three:** the operation itself is not linked to its record-level effects. In Karakeep the deleter was not even identified.

## Status by kind of fact

| Fact | Kind |
|---|---|
| Only `memo_share` declares a foreign key to `memo` | extracted (migrations) |
| SQLite connection disables foreign keys | extracted (DSN) and runtime-observed (pragma = 0) |
| Owner delete removes memo + comment subtree, their reactions, attachment, share and incident relations; nothing else | runtime-observed |
| No orphans; unrelated records kept | runtime-observed |
| Cleanup done by application statements, not by the database | inferred from code and observation (FKs off, no triggers found) |
| Inbox notification kept and hidden on read | kept: runtime-observed; hidden: Memos's own test passed, not recorded by the probe |
| Non-owner delete refused with nothing changed | runtime-observed (handler check) |
| Store-level permission check | code read, not exercised |
| Postgres and MySQL behaviour | not observed |
| Production SQLite behaves the same | inferred (same driver and DSN code path) |
