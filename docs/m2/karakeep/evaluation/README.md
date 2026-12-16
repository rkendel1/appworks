# Investigator benchmark: Karakeep `highlights.delete` (M2.4)

The second application for the investigator benchmark. It is separate from the data and backend milestone. Karakeep is
TypeScript with tRPC procedures, Drizzle on SQLite, and vitest. It differs from Memos (Go, gRPC, hand-written SQL) and
HedgeDoc (NestJS, Knex, jest). Its operations come from AppWorks' TypeScript program reader (`appworks-ts-program@3`),
because the route scanner finds 0 candidates in a tRPC app.

## Order of work (blindness)

1. `docs/m2/karakeep/manual-findings-highlights-delete.md`: written from the source by hand, before any AppWorks run
   (commit `b3f9e1f`).
2. `reference.json`: the facts drawn from those findings, committed (`b4d96a8`) before the investigation's output was
   read.
3. `investigate.1`: one run, not mapped, on a fresh project with no findings in its graph.

## Inputs

| | |
|---|---|
| Revision | `27bf814dad41e572550b4d0deb9aaaab37f6d0d6` (karakeep-app/karakeep) |
| Graph | `sha256:325cb55ab330…`: 149 tRPC operations, 1,816 functions, 412 tests, 29 data nodes, no findings |
| Agent | provider `anthropic`, adapter `appworks-anthropic@1`, model `claude-sonnet-5-5` |
| Instructions | `sha256:f2b9084f8db5…` |

## Result: 6 of 7 required facts, no wrong claims kept

| Fact | Required | Blind run 1 |
|---|---|---|
| K1 business capability | yes | established |
| K2 writes `highlights` (`HighlightsRepo.delete`) | yes | established |
| K3 reads `highlights` (`HighlightsRepo.get`, in the ownership middleware) | yes | established |
| K4 guarded by ownership (`ensureHighlightOwnership` → `assertOwnership`) | yes | established |
| K6 guarded by authentication (`isAuthed`) | yes | established |
| K8 covered by "delete highlight" | yes | established |
| K9 **no test checks a non-owner delete** | yes | **missed** |
| K7 API-key scope | no | established |
| K5 unknown id → NOT_FOUND | no | "established", **a false credit**: the matcher matched "Highlight not found" in the covered-by finding's statement, which describes the *test's* follow-up `get`, not the delete's own not-found path |

- All 8 findings were accepted by the citation checks, and none was refused during the run.
- The one unknown it raised, which plugin implements rate limiting, is real and was not in the reference. It is listed
  as unadjudicated, for a person.
- **Turns and tokens:** 22 turns; 332,463 tokens in, 6,693 out.

What this shows, and what it does not:

- **The structural layer carried most of the work.** The program reader put the full middleware chain (8 middlewares and
  the scope requirement, in order), the read and write of `highlights`, the input fields and the covering test into the
  graph before any model ran. The agent confirmed these against the source and classified them.
- **The miss is the same kind as Memos R8, and it can be found deterministically.** On Memos the miss was declared fields
  that nothing reads. Here it is a guard with no denial test. In both cases the answer is about absence. The graph can
  already state K9 without a model: `ensureHighlightOwnership` guards the operation; the only covering test calls the
  operation as the owner; no test calls it as a different user. A "guard without a denial test" query is a candidate for
  the analyzer, not for a prompt.
- **The scorer's text matching gives false credit** (K5). Matchers on `mentions` should be scoped to a relation or a
  cited path. This is recorded, not fixed here.
- **One run.** No variance is measured, and no comparison with Memos is meaningful beyond the kinds of misses.

## Runtime evidence

**Run 1: approved, executed, and incomplete** (`../evidence/runtime-evidence-1-incomplete.json`; plan `sha256:31c9cc94…`,
approval consumed).
- Every step of the preparation succeeded: the offline install, adding the coverage provider, and building the
  dependencies.
- vitest started for each of the 7 tests, wrote its JSON report and exited 1. No coverage was written, and no verdict was
  read.
- **AppWorks could not say why.** Two faults in AppWorks itself, not in Karakeep:
  - vitest writes no coverage when a test fails unless `coverage.reportOnFailure` is set, and AppWorks reported the
    missing coverage instead of the runner's own reason;
  - the evidence kept only the last 4 KB of output, which held tsconfig-parsing warnings, so the error printed before
    them was lost.
- The same vitest 4.1.12 and coverage provider, run with the same arguments on a small project of my own, exit 0 and write
  coverage. So the harness works, and the Karakeep tests failed or errored for a reason this run did not record.
- **Nothing is claimed from run 1.**

Fixed (with an end-to-end test of a suite that fails to load, writes no coverage, and prints its error before 9 KB of
warnings):
- the vitest plan sets `--coverage.reportOnFailure`;
- a run's note gives the runner's reason before the missing coverage;
- long output keeps its first 4 KB (`outputHead`) as well as its last.

**Run 2: approved, executed, incomplete, and this time it says why** (`../evidence/runtime-evidence-2-parse-failure.json`;
plan `sha256:38d46ca1…`).
- All 7 runs: "the test suite failed to load, so no test ran: Parse failure … Expected a semicolon … 14: videoWorkerEnqueue:
  vi.fn()". That is Karakeep's `packages/trpc/testUtils.ts`, inside its top-level `vi.hoisted(() => ({…}))`.
- **Cause, reproduced without Karakeep's code** (`../repro/`: a helper module with a top-level `vi.hoisted` and a `vi.mock`
  inside a function, vitest 4.1.12):
  - with the **istanbul** coverage provider: exit 1, "Parse failure", the same failure;
  - with **v8**: exit 0, both tests pass, coverage written;
  - with no coverage: exit 0.
- Istanbul rewrites each module before vitest's mock hoisting reads it, so the hoisted block no longer looks top-level
  (the run also printed vitest's warning that `vi.hoisted` "is not at the top level", although in the source it is).
- AppWorks had chosen istanbul for a lockfile that holds no provider. It now prefers v8 and adds
  `@vitest/coverage-v8` at vitest's version when the lockfile has none.
- **Nothing is claimed from run 2** beyond the cause of the failure.

**Run 3: approved, all 7 passed** (`../evidence/runtime-evidence-3-passed.json`, `sha256:2a70fdea…`; plan
`sha256:6dfd0ba9…`; trace `../trace-highlights-delete-after-run3.txt`).

| Case | Outcome | Handler ran | Reached functions run | State change asserted (all tables, before vs after) |
|---|---|---|---|---|
| owner deletes | passed | yes | 18 of 27 | exactly `highlights: 1 removed, 0 added`; nothing else |
| another user deletes | passed | no | 15 | FORBIDDEN "User is not allowed to access resource"; **no table changed** |
| unknown id | passed | no | 13 | NOT_FOUND "Highlight not found"; no table changed |
| unauthenticated | passed | no | 10 | UNAUTHORIZED; no table changed |
| API key with only `highlights:read` | passed | no | 14 | FORBIDDEN "missing required scope: highlights:readwrite"; no table changed |
| foreign keys on the test connection | passed | yes | 18 | `PRAGMA foreign_keys` = 1 after the delete |
| Karakeep's "delete highlight" | passed | yes | 18 | (Karakeep's assertion: a later `get` is not found) |

What this establishes, and what it does not:

- **K9 is now observed, not just untested.** With Karakeep's real router, middleware and in-memory SQLite (the app's
  99 migrations), a non-owner's delete is refused and leaves every table unchanged. The owner's delete removes one row
  and touches nothing else, so no cascade or side table is involved at this revision.
- **The refusals happen before the handler.** Coverage shows the handler did not run in any of the four refusals,
  which matches the middleware order the program reader put in the graph (ownership middleware at position 8, before
  the handler).
- **Settles a question from the inventory:** Karakeep's test database enforces foreign keys although
  `getInMemoryDB` never sets the pragma. better-sqlite3 13.0.3's compile-time default applies.
- **Graph noise:** for each refusal the graph adds an unknown, "passed without executing the handler". For a denial
  probe that is the expected result, not a gap. A denial probe should be judged by its asserted state, not by whether
  the handler ran. Recorded here, not fixed.
- **Not shown:**
  - production behaviour: these are tests, with Karakeep's queue mocks, on an in-memory database;
  - authorization correctness beyond these five cases;
  - concurrency (K11).
- **History is kept.** The graph lists the two incomplete runs next to run 3, with their reasons.

## Cost of getting here

Three approvals, and two runs that recorded no behaviour. Each failed run exposed a fault in AppWorks' runner, not in
Karakeep:

1. the missing coverage hid the runner's own reason, and the output kept only its tail;
2. the istanbul provider breaks `vi.hoisted`.

Both are fixed, with tests.

The probe (`../probes/appworks-probe.highlights-delete.test.ts`) snapshots every table of the app's own in-memory
database before and after each call, for these cases:

- the owner deletes;
- another user deletes;
- an unknown id;
- an unauthenticated caller;
- an API key with only `highlights:read`;
- whether the test database enforces foreign keys (expected on: better-sqlite3 is built with `SQLITE_DEFAULT_FOREIGN_KEYS=1`).

## Files

- `reference.json`: the facts drawn from the manual findings.
- `27bf814-highlights-delete-blind-1.json`: the full transcript.
- `scores-blind-1.{json,txt}`: the scores.
