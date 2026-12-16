# Application behavior completeness: report

**Application.** Memos `e0ce8569589b2eccafd13e262ea3e320251858f2`, the Go application this work advances. Karakeep and
HedgeDoc are kept as unchanged TypeScript regression benchmarks.

**Scope.** This report closes the work order's seven phases. It says:

- what was built;
- how it was measured against an evaluation set registered before the analysis existed;
- what runtime observation confirmed and contradicted;
- what is still not known.

Each statement is marked *observed* (runtime evidence from an approved run), *inferred* (static analysis) or *read*
(checked by hand in the source).

## 1. Deliverables

| # | Deliverable | Where | Commit |
|---|---|---|---|
| 1 | Exact-source evidence provenance | `packages/capability-graph`, `docs/behavior/evidence/provenance-legacy.txt` | 52a8701 |
| 2 | Go dataflow analysis and its evaluation | `tools/go-program` (`appworks.go-program/1`); `evaluation/` | 6ccae9e, f3890a2 |
| 3 | Unresolved-call classification | [unresolved-calls.md](unresolved-calls.md), `calls.mjs`, `evidence/memos-calls.json` | d23bc79 |
| 4 | Asynchronous work | [async.md](async.md) | f5a893f |
| 5 | Transaction and failure observations | [transactions.md](transactions.md), `probes/memos/`, `evidence/memos/` | 860da30, 0c8bb64, dc5986e |
| 6 | Extended data contract (`appworks.data-contract/1`) | `operations[].behavior`, `operations[].observations`, effect `executor` / `guards` / `async` / `reached`; [contracts/memos.txt](contracts/memos.txt) | f3890a2, dafbf2c |
| 7 | Evaluation set (registered first), mutations, scoring | `evaluation/registered.json` (26271ed, before the analyzer), `mutate.py`, `score.mjs`, `result.json` | 26271ed → dc5986e |
| 8 | Classification of what is implemented, tested, observed, inferred, unknown or unsupported | §5 below | — |

No new graph and no new registry were added. Go behavior joins the existing graph as attributes on operations and
accesses, and the contract is still a projection of one graph.

## 2. Evaluation against the pre-registered set

**The set.** `evaluation/registered.json` was written by reading Memos by hand, before the Go analysis existed:

- **Cases.** Five handlers (C1–C5) and one asynchronous path (A1).
- **Facts.** 43 expected facts: path, statement, the origin of each value, guards and their operands, executor, and
  async details.
- **Source mutations.** Eight, each removing, replacing or redirecting a value, a guard or a transaction (M1–M7b).
- **Controls.** Two (K1: a comment line; K2: a local rename) that must change nothing.

The expectations were never edited after the analysis ran.

**Result** (`result.json`, the analyzer at dc5986e; output byte-identical across runs):

| Measure | Result |
|---|---|
| Expected facts found exactly (baseline) | **38 / 43** |
| Imprecise: found, with extra alternatives | 4: C1.space_id and C5.id ("database" plus an unresolved alternative); the C1 guard at api:560 (one side "database or unresolved" against "principal"); A1's drop-on-full (cites the `select`'s send at `webhook.go:210`, not its `default` branch at `:212`) |
| Missed (false negatives) | 1: A1's worker count (4). Loop counts are not reported. |
| Mutations detected | **8 / 8**. Every per-mutation check was exact, except that M1's "space_id still database" kept its baseline imprecision. M2 and M6 each have one informational check. |
| Controls unchanged | K1, K2: 43 / 43 facts unchanged |
| Contradicted facts | 0 |

**False positives, unresolved values and confidence:**

- **False positives on the registered facts:** none remain. Two were found and removed during the work (§3).
- **What was not done.** There was no full false-positive audit of every reported effect on the five entries. CreateMemo
  alone reports 61+ SQL effects per driver. Reported effects were checked only where the evaluation, an audit (§3) or a
  runtime run touched them.
- **Unresolved values are explicit.** Where the analysis cannot follow a value, it says `unresolved` with a reason
  ("no store found .ID", "expression nested too deeply to follow"). It does not drop the value or guess.
- **Imprecision is reported as such.** The four imprecise facts carry their unresolved or conditional alternative. None
  is reported as established while wrong.
- **Incorrect confidence:** two cases were found and fixed (§3: both were unsound branch pruning). One misclassification
  was contradicted by runtime observation and fixed: a transaction reported as a plain connection (§3). No inferred fact
  is labelled observed. The contract keeps `observations` (status `observed`) apart from `behavior` (status `inferred`).

**Disclosure: a scoring bug.** The first scorer mapped C3's `INSERT … SELECT ?, memo.id, ? WHERE memo.id = ?`
placeholders to columns by position. That is wrong for an `INSERT … SELECT`. It was fixed in the scorer: `memo_id` is
the third argument and `reaction_type` the second. This is a scorer bug, not a change to any expectation.

## 3. Analyzer faults found, and how they were found

Each fault below has a fixture test in `tools/go-program/program_test.go` that failed before its fix.

| Fault | Found by | Effect before the fix |
|---|---|---|
| A function value called with every closure passed anywhere, not the one bound on the call string | evaluation (C1) | false positive: an inbox UPDATE reported for DeclineSpaceInvitation |
| Re-slices and append loops expanded without bound | evaluation (budget) | 1.1M budget exhaustions, values lost; now about 32K |
| `conditional` flag set on single-origin values | evaluation | false uncertainty |
| A package global set in a `sync.Once` closure treated as never nil | pruning audit | **unsound**: a live error branch was pruned |
| A struct field set only for non-NULL columns treated as always set | pruning audit | **unsound**: a live branch was pruned (`attachment.MemoID`) |
| An unresolved interface call implemented only by `database/sql` was classed unknown | Phase 3 | the store drivers' own interfaces looked like unknown effects |
| `crypto/tls` dials not counted as network | Phase 4 | the SMTP-over-SSL connection was missing from the effects |
| Statements run directly on a `*sql.Conn` inside a SQL-written transaction reported as `connection` | **runtime observation T1** | the attachment binding in CreateMemo was reported outside the transaction whose rollback undid it |

**The pruning audit.** The analyzer decides nil branches: it prunes a branch only when every definition of the value is
non-nil, or every one is nil. Every effect that pruning removes was listed by comparing a run with `-decide-nil=false`
against the default. Each was then checked by reading the source. After the two fixes above, 13 effect sites are
removed, and all 13 are correct:

- the non-actor reaction delete, in each of three drivers;
- CreateMemo's comment-context branches, whose `commentContextMemoID` is the nil literal.

## 4. What runtime observation added

Two approved plans ran: CreateMemo (`sha256:b40ca9fe…`) and DeleteMemo (`sha256:6884c78c…`). Failures were induced
inside and after each transaction; [transactions.md](transactions.md) has the details.

- **All five predictions read from the source held.** Rollback inside both transactions is now observed, not inferred
  from transaction code.
- **Two failures after the commit are observed:**
  - CreateMemo's failed mention notification is silent: memo kept, no inbox entry, no email, success returned.
  - DeleteMemo's failed storage cleanup returns an error for a deletion that is already committed and announced.
- **One static classification was contradicted and fixed** (the connection-executor fault in §3).

Before this work, the contract could only say that runtime evidence "covers" an operation. It now carries what each
probe recorded, under `observations`. The earlier DeleteMemo run (observe.1, from before the exact-source fix) is
refused when building the graph, as Phase 1 requires.

## 5. Classification

| Capability | Status |
|---|---|
| Go call paths from a handler: VTA plus CHA, context-sensitive call strings, closures and callbacks bound per call string, generics, interface fallback | **implemented, tested** (fixture), **evaluated** (registered set) |
| Value origins: principal (`ctx.Value` key), caller input, constant, generated, database, global, unresolved; through arguments, returns, struct fields, pointers, slices, channels, closures | **implemented, tested, evaluated** (38 / 43 exact) |
| Guards with the origins of their operands; whether a guard is on every call string | **implemented, tested, evaluated** |
| Executors (database handle, transaction, connection, SQL-written transaction) | **implemented, tested**; **observed** for two SQLite transactions at one failure point each |
| Nil-branch decisions | **implemented, tested, audited** (13 / 13 correct) |
| Effects: SQL, network, filesystem, goroutine, channel send; async hand-offs with buffer, senders, receivers, drop-on-full | **implemented, tested**; worker counts, retries and error handling **not implemented** (read by hand in [async.md](async.md)) |
| Unresolved-call classification (data, network, filesystem, logging, none-known, unknown) | **implemented, tested**; "none-known" is a fixed per-package list, **inferred** |
| Join to the graph and data contract | **implemented, tested**; Karakeep and HedgeDoc contracts byte-identical |
| Probe-recorded state in the graph and the contract | **implemented, tested**; **observed** for Memos (5 states) |
| Rollback on failure inside CreateMemo's and DeleteMemo's transactions (SQLite) | **observed** |
| The same on MySQL and PostgreSQL; other failure points; concurrency; a crash between commit and cleanup | **unknown** (not run) |
| Queued webhook and email delivery at runtime (drop on full, loss on stop) | **read** (async.md), **not observed** |
| Authorization correctness | **unsupported by design.** The contract states `provesAuthorization: false`; a principal filter is reported as a filter. |
| Calls through stored function values (struct fields of function type) | **unsupported** (5 such calls in Memos; read by hand in unresolved-calls.md) |
| Values built by string concatenation (`… IN ` + clause) in the **contract**: Go origins are not joined positionally | **gap.** The Go document carries them (C5: memo ids "read from the database"), but the contract prints "unresolved clause". |
| Middleware before the handler (e.g. `recordPATUsage`) | **not analyzed**: entries start at the API method |
| Go applications other than Memos | **not evaluated** |

## 6. The exit criteria, for one operation: DeleteMemo

Sources:

- [contracts/memos.txt](contracts/memos.txt) (contract `sha256:271a1c24…`, graph `sha256:30ee5ce0…`);
- [transactions.md](transactions.md) and [async.md](async.md);
- the go-program output.

**Where it starts.** `APIService.DeleteMemo`, `server/api/memo_service.go:489` (registered C5). *Inferred, evaluated.*

**How values and identity flow:**

- **The memo.** It is loaded by its UID from the request. *Inferred*: the input origin.
- **The actor.** `fetchCurrentUser` reads `ctx.Value(auth.UserIDContextKey)`. *Inferred*: principal at
  `server/auth/context.go:33`.
- **In the store.** `DeleteMemoWithPolicy` receives `MemoID` (loaded) and `ActorUserID` (the principal). Inside a
  `database/sql` transaction (`memo_delete_policy.go:13`), it re-reads the memo row and compares
  `creator_id = actor` or admin (guard `:33`, "database vs principal").
- **The ids to delete.** The memo and its comment subtree (`:81`). The Go analysis reports these ids as "read from the
  database". The extra alternatives, including other drivers' reads and one unresolved value, are scored *imprecise*
  (C5.id).
- **What this does not prove.** It does not prove the authorization is correct. It shows which values the decision
  compares.

**Which functions it invokes.** The path is in the go-program output, which lists each effect's call string. 82
functions were not followed, because of the analysis limits; the contract reports this.

**What it reads and changes:**

- Reads: memo, reaction, attachment, memo_relation, space and space_member, user and settings.
- Deletes, in one transaction: memo_share, memo, reaction, attachment, memo_relation. *Inferred*, and *observed*:
  - T4: memo −2, memo_relation −1, reaction −1, attachment −1, memo_share −1 for a memo with one comment, a
    reaction, an attachment and a share;
  - the earlier lifecycle run also shows no orphans and an unrelated memo untouched.
- **Which records:** the memo and every memo in its comment subtree, and every row referring to them by `memo_id` or
  `related_memo_id`. The contract's filter text shows the IN-clause as unresolved: the gap in §5.

**What external or async work it starts:**

- an SSE event (`sse_hub.go:96`; no subject data, *read*);
- a webhook per creator webhook, queued in process only if the actor could read the memo (`webhook.go:210` → `:173`;
  4 workers, 128 slots, dropped when full, no retry, lost on a stop: *read*);
- attachment storage removal (`os.Remove`, `store/attachment.go:280`, `:396`), synchronous, after the commit.

These are *inferred*; the SSE event is also *observed* in T4.

**What happens on failure:**

- A failure inside the transaction rolls everything back, and no event is sent. *Observed*: T3.
- A storage failure after the commit returns Internal while the deletion stands and the event has been sent. *Observed*:
  T4.
- A failed webhook is logged only. *Read.*
- A crash between commit and cleanup is *unknown*.

**What is known, inferred and unknown.** As marked above. The contract's `notEstablished` for this operation lists:

- 273 unresolved calls, from the older tree-sitter count, kept for comparison;
- 15 filters not fully read;
- 82 functions not followed;
- 8 statements the Go analysis does not reach on this operation.

**Surviving mutation.** The explanation survives mutation where it was tested:

- **C1 (DeclineSpaceInvitation):**
  - M1 (dropping the user filter): detected;
  - M2 (swapping the actor id for the reaction id): detected;
  - M3 (redirecting to another store call): detected;
  - M4 (adding an UPDATE in a helper): detected;
  - M5 (moving the notification cleanup into a goroutine): detected;
  - M6 (moving a statement off the transaction): detected;
  - M7b (ignoring a helper's error): detected.
- **C2 (DeleteMemoReaction), M7 (removing the ownership branch):** detected.
- **K1 and K2:** changed nothing.

DeleteMemo itself was not mutated. Its observed behavior comes from the two runtime runs.

## 7. Assessment

The consequential paths of the five evaluated operations are explained with evidence a reviewer can check:

- entries, value origins, guards, transactions, effects and asynchronous hand-offs;
- failure behavior at the points tested.

This was done without resolving the remaining unresolved calls. On every path to an effect, they are database calls
already reported as effects, or the inside of network effects already reported.

**What I would do next, in order of value:**

1. Join Go value origins for statements built by concatenation into the contract. The data exists; the contract hides
   it.
2. Report worker counts and retry or error handling for async consumers, which are now read by hand.
3. Run the transaction experiments on PostgreSQL. Its store code is separate.
4. Extend the registered set to a second Go application before claiming Go support in general.
