# Operation-level data effects: which rows, by which filter, owned by whom

What the graph now says about each operation's effect on data, how that was checked on Karakeep, HedgeDoc and Memos, and
what it does not establish. Phase 3 (the Memos cascade experiment) is in `lifecycle-memos-delete.md`; this covers phases 4–7.

Revisions: Karakeep `27bf814dad41`, HedgeDoc `389206fce19a`, Memos `e0ce8569589b` (read-only checkout, never modified).
Graphs: Karakeep `sha256:379505c81a7e…`, HedgeDoc `sha256:a5b43b1970cc…`, Memos `sha256:b7de7e5ec14e…`, each rebuilt
twice from its pinned checkout with identical digests.

## 1. What an effect is now (phase 4)

A `reads`/`writes` edge from an operation to `data:table:<t>` was "operation writes t". Each `via` entry (the function
holding the query, at a line) now also records which rows it touches, as the code writes the query
(`spec/capability-graph-1.md`, "Which rows"):

- **filter**: `none` (every row), `not-read` (with the reason), or `read`. A read filter has its `all` conditions and its OR
  alternatives, the parts not read (`unresolved`: raw `sql`, a WHERE slice handed to another function), and a filter a
  caller passes in. Each condition is a column, an operator and a value, with `when` if it applies only under a runtime
  condition.
- **sources** of each value, followed back through the resolved calls:
  - `principal`: `ctx.user…`, `this.ctx.user…`, or a `@RequestUser()`/`@RequestUserId()`-style parameter;
  - `input` (the request);
  - `context` (a member a middleware set, with the middleware named);
  - `derived`, `literal` or `column`;
  - `unresolved`.

  `DELETE FROM highlights WHERE id = ? AND user_id = ?` is kept as two conditions with their sources. It is never reduced
  to "writes highlights".
- **sets** (insert and update columns), **joins**, and **transaction** (`callback`, `handle`, `opened-here`), as the code
  shows them.
- **Go**: each cited SQL literal is rebuilt (concatenation, `Sprintf`, `strings.Join(where…)` fragments with their
  conditions) and becomes a `go.table-access` edge, `inferred`. Go values are not traced, so their sources are `unresolved`.

**Distinct queries** (one per query site, not per operation that reaches it):

| | Karakeep | HedgeDoc | Memos |
|---|---|---|---|
| operations / with a table access | 149 / 143 | 85 / 76 | 98 / 96 |
| distinct queries | 293 | 83 | 348 |
| filter read / of which fully read | 222 / 192 | 63 / 63 | 294 / 272 |
| filter not read | 6 | 5 | 0 |
| no filter (every row) | 2 | 0 | 3 |
| in a transaction (as the code shows) | 41 | 34 | 218 |
| update/delete queries | 55 | 20 | 114 |
| … principal filter / no principal filter / conditional / unknown | 16 / 22 / 0 / 17 | 5 / 3 / 1 / 11 | 0 / 0 / 0 / 114 |
| unresolved calls (summed over operations) | 635 | 379 | 9448 |

Memos is entirely `unknown` on ownership because Go values are not traced. Not having traced a value is never reported as
"no principal filter".

## 2. Impact queries (phase 5)

All are in `packages/capability-graph/src/effects.ts`, available as `appworks-graph effects <graph> <question>` and as
`project graph <id> effects <question>`. They answer from the graph's records alone. Every answer lists what it does not
establish.

| question | what it answers | what it says it does not know |
|---|---|---|
| `operation <id>` | rows created, changed, deleted and read, with filters, sources and transaction | unresolved calls; SQL files with no table read; filters not fully read |
| `modifiers <t>` | operations with writes to t | operations reaching unresolved calls (they may modify t) |
| `ownership` | per write: `principal-filter` / `conditional-principal-filter` / `no-principal-filter` / `unknown`, plus guard sites | — (each `unknown` names its reason) |
| `user-deletes` | deletes filtered by the principal; on a user-referencing column with another source; of the user table; of user-owned tables | deletes whose binding is unknown; rows removed by a declared cascade |
| `column <t> <c>` | filters, joins and set columns naming it; foreign keys on it | SELECT lists; accesses not fully read ("may use") |
| `cleanup <t>` | other related tables the deleting operation deletes itself (declared reference, or by column name, labelled), the declared cascade, and what a failed cleanup leaves | relation "not established" for the rest; the order of deletes outside a transaction |
| `unverified` | operations whose writes are not all principal-filtered, and why | — |

A principal filter is reported as a filter, never as an authorization guarantee. Its absence is not reported as a
vulnerability: Karakeep loads a record in an ownership middleware (`ensureHighlightOwnership`) and then filters by its id.
That is shown as `highlights.id = id ← context ctx.highlight.id (set by ensureHighlightOwnership)`.

**Validation on the three applications.** The outputs are in `evidence/effects/`.

- **Memos `cleanup memo`, checked against the runtime experiment.** The query reports that `DeleteMemo` itself deletes:
  - memo_relation and reaction (related by column name only);
  - memo_share (declared reference; its cascade is declared but not enforced on SQLite);
  - attachment (relation not established).

  All of these run in one transaction. That is the set of tables the runtime experiment saw change (−3, −3, −2, −1, −1),
  with inbox unchanged in both.
- **Validation found three false negatives. Each is fixed, and each fix has a test that fails without it.**
  1. **Karakeep `bookmarks.deleteBookmark`** calls `bookmark.delete()` on `const bookmark = await Bookmark.fromId(…)`, a
     local with no type, so the delete was unseen.
     - Fix: a local assigned `new C(…)`, or a static `C.m(…)` whose every `return` constructs one class, is now typed
       (analyzer `appworks-ts-program@5`).
     - Effect: Karakeep gained 9 writes and lost none; HedgeDoc is unchanged.
     - The 2 new writes I checked against the source are real.
  2. **HedgeDoc `transaction(\n TableNote,\n).insert(…)`**: the trailing comma made the table unread, so note creation and
     guest-user creation were missing. Both are now found; no other access changed.
  3. **HedgeDoc `@RequestUserId()`** was not read as a principal-injecting decorator. Its source (`request-user-id.decorator.ts`)
     returns the session's user id, or `null` for an allowed anonymous request. `api_token`, `user_pinned_note` and
     `visited_notes` deletes are now principal-filtered.

## 3. The data dependency contract (phase 6)

`dataContract(graph)` (`appworks-graph contract`, `project graph <id> contract`) projects one graph. It has no state of its
own and no registry. Per application it lists:

- resources, with schemas and drift;
- relationships, with ON DELETE, declared versus enforced;
- per operation: reads, creates, changes and deletes, each with filter, principal relation and transaction; plus its
  verdict, guard count, whether runtime evidence covers it, and what is not established;
- lifecycle per table: deleters, the declared ON DELETE chain with its enforcement, application cleanup, and what a failed
  cleanup leaves;
- what is unverified.

| | contract digest | resources | relationships | operations | lifecycle entries |
|---|---|---|---|---|---|
| Karakeep | `sha256:fd0fd0e87b73…` | 34 | 51 | 149 | 32 |
| HedgeDoc | `sha256:db8a2799150c…` | 17 | 22 | 85 | 17 |
| Memos | `sha256:d87814e86ccf…` | 13 | 1 | 98 | 12 |

The contracts are in `contracts/<app>.json` (with a readable `.txt` alongside).

- **Reproducibility (directly observed):** rebuilding each graph from its pinned checkout gave the same graph digest and
  the same contract digest.
- **Sensitivity:** the mutated trees of §4 give different contract digests on all three applications.

## 4. Evaluation by deliberate mutation (phase 7)

The mutations and their expected outcomes were committed (`6d45f3d`, `evidence/mutations/mutations.json`) before any
mutated tree was analyzed. They were applied to copies; the originals are untouched (Memos `git status` is clean). The
source diffs are in `evidence/mutations/source-*.diff` and the graph diffs in `diff-*.txt`. A separate checker
(`results.json`) evaluates the expectations from the raw graph JSON, without the effects module.

| mutation | what changed in the source | graph before → after | expected | result |
|---|---|---|---|---|
| K1 | `apiKeys.revoke`: dropped `eq(apiKeys.userId, ctx.user.id)` | principal-filter → no-principal-filter; diff: principal lost | same | pass |
| K2 | `Bookmark.delete`: dropped the userId condition | principal-filter → **unknown** (the remaining id is untraced) | unknown, not "no filter" | pass |
| K3 | `prompts.delete`: `userId = input.promptId` | principal-filter → no-principal-filter, column kept, source `input` | same | pass |
| K4 | `tags.deleteUnused`: owner condition behind `role === "admin" ? undefined :` | principal-filter → conditional-principal-filter | same | pass |
| K7 | `prompts.update`: owner condition as raw `sql\`…\`` | principal-filter → **unknown** (raw SQL not read) | unknown, not "no filter" | pass |
| H1 | HedgeDoc `removeToken`: dropped `.andWhere(userId)` | principal-filter → no-principal-filter | same | pass |
| G1 | Memos `DeclineSpaceInvitation`: dropped `AND user_id = ?` | condition gone; ownership unknown → unknown; diff: changed | same | pass |
| G2 | Memos `deleteReactionsByMemoIDsTx`: dropped the WHERE | `memo_id in clause` → **NO FILTER: every row**; diff: now every row | same | pass |
| K5 (control) | conditions of `regenerateApiKey` reordered | no effect change | none | pass |
| K6 (control) | comment above `Bookmark.delete` (lines move) | no effect change beyond K2 | none | pass |

- **Effects diff:**
  - Karakeep: 5 entries, exactly K1–K4 and K7, all under "lost a principal filter".
  - HedgeDoc: 1 entry (H1).
  - Memos: 4 entries. Two are expected propagation, not false positives: `deleteReactionsByMemoIDsTx` is also reached by
    `DeleteSpace` and `DeleteUser`, and the pre-registered target named only `DeleteMemo`.
- **Independent behaviour check (directly observed, no analyzer):** the original and mutated statements, read from the Go
  files, were run against seeded in-memory SQLite tables (`results.json` → `sqlite`):
  - G1 original deletes user 10's invitation; mutated also deletes user 11's.
  - G2 original deletes memo 100's two reactions; mutated deletes all four.
- **Stale runtime evidence: a gap was found and fixed.**
  - The Karakeep and HedgeDoc mutated trees have the same HEAD and the same assessment digest as the clean ones. The
    assessment does not cite the Drizzle and Knex code that changed. So the builder's checks (revision, assessment) would
    have joined runtime evidence recorded on the clean tree.
  - Now the files a run executed, plus the handler's, must be unchanged: by the `sources` digests the runner records, or
    by git's index, read as a file, for older evidence (`RUNTIME_SOURCE_CHANGED`).
  - *Superseded (Application Behavior Completeness, Phase 1):* both of those were weaker than the executed tree (an
    untracked or staged file, or an edit to a file no run executed, passed them). Evidence now binds to the exact source
    tree (spec, "Runtime evidence binds to the exact source tree it executed"), and evidence without it, including the
    Karakeep and Memos evidence below, is refused as `RUNTIME_PROVENANCE_INSUFFICIENT` until observed again.
  - Directly observed, Karakeep `deleteBookmark` evidence: attached to the clean tree; refused on the mutated one, naming
    `auth.ts`, `bookmarks.ts`, `apiKeys.ts` and `prompts.ts`. `tags.ts` also changed but was not executed by those runs, so
    it is not named.
  - Directly observed, Memos `DeleteMemo` evidence: attached clean; refused mutated (`RUNTIME_ASSESSMENT`, as the SQL edit
    is cited) and its changed executed files are also reported.
  - In the workspace this was already prevented: the pinned checkout's tree digest refuses any edit. A first version of
    this fix ran `git status`, which refreshed `.git/index` and so tripped exactly that guard in two tests. It was replaced
    by reading the index (`evidence/mutations/runtime-guard.txt`).
- **Sampled audit of unmutated claims:** 16 update/delete queries, drawn from Karakeep and HedgeDoc with a seeded random
  choice, were compared by hand with the cited code (conditions, value sources, verdict). All 16 matched. This checks the
  reading of what is there; it cannot find what is missing.

## 5. Known false negatives and positives, and what is not done

- **False negatives (known).**
  - Effects behind unresolved calls are not seen: Karakeep has 635 unresolved calls, HedgeDoc 379, Memos 9448. Answers
    list them rather than hiding them.
  - Go values are untraced, so Memos ownership is all `unknown`.
  - SELECT lists are not read (`column` says so).
  - An `IN` list built in a helper is a hole (`id in clause`).
  - Calls through other untyped locals are not resolved.
  - Joined tables' own entries carry no filter.
- **False positives (known).**
  - The Knex reader takes any `x("name").where…/first()` chain for a query (cheerio's `$el.children("h3").first()` in
    Karakeep).
  - `cleanup`'s by-name relation (`memo_id` → `memo`) is a reading of a column name. It is labelled `by-name`, never
    presented as a declared reference.
- **Async effects:** work queued from an operation (Karakeep `SearchIndexingQueue.enqueue`, Go goroutines) is not linked to
  the operation's effects. **Unknown**, not "none".
- **Rollback:** "rolled back together" is read from the code (all deletes on one transaction). It is not observed, except
  for Memos `DeleteMemo`, whose run removed the related rows together; a failure was not induced.

## 6. Status by phase

| phase | Implemented | Tested | Directly observed | Inferred | Unknown | Blocked |
|---|---|---|---|---|---|---|
| 3 Memos cascade | bounded Go probe; plan `32aee285` run 8/8 | probe tests | rows removed per table; non-owner denied; no orphans | — | behaviour on MySQL/Postgres | — |
| 4 Operation effects | filters, sources, sets, joins, transactions; Go statements | `record-filters.test.ts`, `trpc-program.test.ts`; each fix fails without it | the filters as read (16/16 sample); Go SQL run on SQLite | Go table access (`inferred`); transaction scope from code | values behind unresolved calls; Go value sources; async effects | — |
| 5 Impact queries | 7 questions in both CLIs | `trpc-program.test.ts` (incl. never-"not principal" for untraced) | Memos cleanup = runtime tables | by-name relations | effects through unresolved calls | — |
| 6 Contract | `appworks.data-contract/1` projection | reproducible and moves with a predicate (test) | same digests on rebuild; differ on mutation | — | what the graph does not know (listed in the contract) | — |
| 7 Evaluation | pre-registered mutations, checker, SQLite runs, runtime source binding | 8/8 targeted + 2 controls; `runtime.test.ts` | SQLite row outcomes; runtime refused on edited trees | — | recall beyond the mutated sites | — |

**Reliability.** The intermittent fast-suite failure (fix `431e073`, likely but not proven to be the same issue) stays open as
a reliability issue. In this work the fast suite ran five times. Four runs passed (550 passed, 8 skipped, at the end). One failed in two
workspace tests, deterministically, because of my own `git status` change (§4); that was fixed. The intermittent failure was
not seen, which is not proof it is gone.

## 7. Reproduce

```bash
node packages/capability-graph/dist/cli.js effects <graph.json> ownership
node packages/capability-graph/dist/cli.js contract <graph.json> --json
node packages/capability-graph/dist/cli.js diff <before.json> <after.json>
```

A graph is built from the pinned checkout by assessment (TypeScript: scanner 2), `locateCallSites`, `analyzeTypeScript` (TS),
`analyzeDataModel` and `buildGraph`, or in the workspace with `project map` and `project graph <id> contract`.
