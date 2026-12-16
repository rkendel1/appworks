# Transactions and failure in Memos: observed

Phase 5 of the behavior-completeness work.

**Question.** What do CreateMemo and DeleteMemo leave in the database when they fail, inside their transaction and after
it? The answer must come from induced failures, not from the presence of a transaction wrapper.

**Application.** Memos `e0ce8569589b2eccafd13e262ea3e320251858f2`, SQLite driver.

**Setup.** Each experiment ran in Memos's own integration store: a fresh, migrated SQLite database in the test's
temporary directory, holding synthetic rows. Each ran from a fresh clone of the pinned revision, which was then removed.
Nothing else was touched.

| | CreateMemo | DeleteMemo |
|---|---|---|
| Plan (approved by the user for that exact digest) | `sha256:b40ca9fef4653875f4b30943b7e2c81869c366893021f7b73a87b1078e2bccab` | `sha256:6884c78c470dd9d02d20accd5de10ec1c710d5e6ae225d88c01b75367add79f2` |
| Run | `observe.2` | `observe.3` |
| Runtime evidence (record digest) | `sha256:ba01ed1c…` → [`evidence/memos/runtime-evidence-create-failure.json`](evidence/memos/runtime-evidence-create-failure.json) | `sha256:09ed3c62…` → [`evidence/memos/runtime-evidence-delete-failure.json`](evidence/memos/runtime-evidence-delete-failure.json) |
| Probe | [`probes/memos/appworks_probe_memo_create_failure_test.go`](probes/memos/appworks_probe_memo_create_failure_test.go) | [`probes/memos/appworks_probe_memo_delete_failure_test.go`](probes/memos/appworks_probe_memo_delete_failure_test.go) |
| Memos's own tests in the same run | `TestCreateMemoMentionSendsEmailNotificationWhenEnabled`, `TestCreateMemoWithAttachment_NoDuplicateUpdatedSSEBroadcast`: passed | `TestDeleteMemoCleansAttachmentStorage`: passed |

The committed evidence files have one change from the records: the local workspace directory, which appears in stack
traces in the test output, is replaced by `{workspace}`. [`evidence/memos/REDACTIONS.txt`](evidence/memos/REDACTIONS.txt)
gives the original artifact digests.

## How failures were induced

There were two techniques: a trigger for failures inside a transaction, and Memos's own failure hooks for failures after
the commit.

**Inside a transaction: a SQLite trigger created by the probe.** The trigger aborts one statement of the transaction,
and it fires only if an earlier write of the same transaction is already visible.

- In CreateMemo, it aborts the attachment binding `UPDATE` only when the new memo row exists.
- In DeleteMemo, it aborts the attachment `DELETE` only when the target memo row is gone.

So an abort with the induced message shows two things: the transaction's earlier write had run, and then the transaction
failed. After that, any difference between the before and after snapshots is what the transaction left behind.

**After the commit: Memos's own failure hooks.**

- DeleteMemo: `store.WithDeleteAttachmentStorageFailpoint`.
- CreateMemo: a trigger that aborts every inbox insert. CreateMemo's mention notifications run after its transaction
  has committed.

Email was captured through Memos's own `APIService.NotificationEmailSender` hook, so no message left the process.

The before and after state is a full snapshot of every table, compared row by row. SSE events were counted through
`SSEHub.Subscribe`.

## Results

| # | Operation and failure | Prediction (read from the source) | Observed |
|---|---|---|---|
| T1 | CreateMemo: attachment binding fails after the memo insert, inside the transaction (`ApplyMemoMutation`: `BEGIN IMMEDIATE` on a dedicated connection, deferred `ROLLBACK`) | error; no memo row; attachment still unbound | `Internal: failed to create memo: failed to bind attachment: … appworks induced failure`. **No table changed**; 1 unbound attachment. |
| T2 | CreateMemo with a mention: inbox insert fails after the commit (`dispatchMemoMentionNotificationsBestEffort`) | success; memo kept; no inbox row; no email | **Success**; memo +1; inbox 0; 0 emails. |
| T2c | Control for T2: the same request, no failure | success; memo +1; inbox +1; 1 email | Exactly that: the email is addressed to the mentioned user. |
| T3 | DeleteMemo: attachment `DELETE` fails after the memo and reaction deletes, inside the transaction (`DeleteMemoWithPolicy`: `BeginTx`, deferred `Rollback`) | error; no table changed; no SSE event | `Internal: failed to delete memo: failed to delete memo set: failed to delete memo attachments: … appworks induced failure`. **No table changed**; 0 SSE events. |
| T4 | DeleteMemo: attachment storage cleanup fails after the commit (failpoint) | error; deletion kept; SSE already published | `Internal: memo was deleted but attachment storage cleanup failed: attachment 1: …`. memo −2 (memo and its comment), memo_relation −1, reaction −1, attachment −1, memo_share −1. **The target memo is gone**, and 1 SSE event was published. |

All five predictions held.

## What this establishes, and what it does not

**Established by observation on SQLite at this revision:**

- **Rollback inside the transactions.** A failure inside CreateMemo's or DeleteMemo's transaction leaves no partial
  state: writes made earlier in the transaction are undone. This is observed, not inferred from the transaction code.
- **Work after the commit is not covered.**
  - A failed mention notification is silent to the caller. The memo exists, and the mentioned user gets no inbox entry
    and no email. Only a log line records it.
  - A failed storage cleanup reports an error to the caller, but the deletion is already committed and the SSE event
    already sent. The caller sees a failure for a memo that is gone. The failpoint fires before any storage is touched, so
    an attachment's stored file would remain. The probe did not record the storage type or any file.

**Not established:**

- **MySQL and PostgreSQL.** They have their own store implementations, which were not run.
- **Other failure points.** Only one failure point was tried per transaction. Others are covered only by the same
  structure: for example, a failure while collecting the comment subtree, or a COMMIT that fails.
- **Concurrency.** Two concurrent deletes, or a create racing a delete, were not tried.
- **Process crash between commit and cleanup.** It would presumably leave the same state as T4, minus the error
  response. That was not tried.
- **Queued webhook and email delivery.** The real queues are covered in [async.md](async.md) and were not exercised:
  the email sender was replaced, and no webhooks were configured.

## The analyzer against these observations

For statements inside the transactions, the analyzer reports executor `transaction`, with its begin, commit and deferred
rollback:

- DeleteMemo: `memo_delete_policy.go:13`, `:63`;
- CreateMemo: `memo_attachment.go:22`, `:150`, `:28`.

The statements that run after the commit are reported on the database handle ("each statement commits on its own"):

- the mention inbox insert, `inbox.go:30`;
- the attachment storage cleanup.

Before this phase, one point disagreed with the observation. In `ApplyMemoMutation`, statements run directly on the
dedicated connection were reported as executor `connection`, not `transaction`. That included the attachment binding
`UPDATE` (`memo_attachment.go:111`), which T1 shows is inside the transaction: its failure undid the memo insert.

Statements the same transaction ran through helpers were already right. The cause was an early return for receivers whose
static type is `*sql.Conn`. It is fixed, and the fixture `store/sqlite/conn.go` (`Service.ArchiveItem`) pins it; the test
failed before the fix.

On Memos, the fix changed exactly 8 effects, all on CreateMemo's dedicated connection in `memo_attachment.go`: lines
`:22`, `:28`, `:73`, `:98`, `:111`, `:116`, `:129` and `:150`. They changed from `connection` to `transaction`, and no
other effect changed. The `BEGIN IMMEDIATE`, `COMMIT` and `ROLLBACK` statements themselves are now also labelled
`transaction`. That is imprecise: they open, close and undo the transaction rather than run inside it. The scored
evaluation facts are unchanged.

These executor kinds are **structure**: where BEGIN, COMMIT and ROLLBACK are written. They are not a guarantee. This
document turns two of them into observations, for SQLite and for one failure point each.
