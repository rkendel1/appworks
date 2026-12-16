# M1 completion: evidence-grounded investigation, runtime proof, a second application

Milestone M1, "an application that can explain itself", is complete on Memos (Go) and HedgeDoc (TypeScript), including
approved runtime evidence on both. On HedgeDoc it took four approved runs: the first three failed for reasons in the
runner, fixed in turn and kept as evidence (§4). Each claim below is marked **implemented** (code exists), **tested** (an automated test fails if it breaks; mutants
listed) or **demonstrated** (run on a real application, with the artifact committed).

## 1. What was delivered

| Part | Implemented | Tested | Demonstrated |
|---|---|---|---|
| **A. Path-aware citations** (spec §5a): file, revision, line, enclosing function, relation (handler, direct, transitive, conditional, dispatch, uncertain, unreached, test, outside-function, no-call-graph); off-path refused, uncertain kept as uncertain | yes | 17 adversarial tests (`paths.test.ts`) + TS fixture (`ts-program.test.ts`); mutants caught (unreached-reject, nesting, value-naming, table constants, route literal, per-operation call graph, reach depth) | Memos: `reaction_service.go:171` refused (off-path), `memo_service_converter.go:186` + dispatch accepted; HedgeDoc: on-path accepted, `addAlias` refused |
| **B. Approved runtime evidence** (spec §5b): plan → `run-tests` approval of its digest → fresh clone, listed environment only → immutable digest-identified artifact; failures kept; "tests passed" separate from "code exercised"; `dynamic` status | yes, Go and jest | `observe.test.ts` (approval required, subject mismatch, consumed, no env inheritance, clone removed, failing run kept, covered-by only when passed and handler ran); `runtime.test.ts` (profiles, Istanbul, verdicts) | Memos: 5 approved tests passed and executed the handler (`extractions/memos-reactions/observations/`); HedgeDoc: 5 approved tests passed on Node 24.22.3 and executed the handler; per test, 13–19 of the 19 reached functions executed (`docs/restart/evidence/hedgedoc/runtime-evidence-4-passed.json`, `trace-delete-alias.txt`) |
| **C. Investigator evaluation** (workspace spec §8c) | yes | `evaluate.test.ts` (6 tests, 4 mutants caught) | 3 controlled runs + live 1 re-scored (`extractions/memos-reactions/evaluation/`) |
| **D. Second application** (spec §5c) | TS program analyzer, graph join, TS runtime plan | `ts-program.test.ts` (NestJS fixture: routes and prefixes, DI calls, interface dispatch, nesting, tables, guards, tests, path checks) | HedgeDoc: map, graph, live investigation, incremental re-analysis (`docs/restart/evidence/hedgedoc/`) |
| Provenance semantics | statuses (observed, inferred, dynamic, tested, agent, unknown, contradictory) per evidence record; the graph keeps static, test, runtime, agent and human-reviewed evidence apart | `graph.test.ts`, `runtime.test.ts` | both apps |

## 2. Investigator reliability (Memos, `ListMemoReactions`)

Three runs with identical inputs (graph, revision, model, instructions digest, question): the 7 required established facts
held 3 of 3 times. Pagination (declared and ignored) was missed **every** time, live run 1 included: a systematic miss, not
variance. The draft reference was wrong about the settings table; the runs were right and the evaluation surfaced it. The
adjudication is drafted by the implementing agent, not yet confirmed by a person. Full results:
`extractions/memos-reactions/evaluation/README.md`. One HedgeDoc run: 9 findings, all accepted, including the in-code
owner check the analyzer does not see.

## 3. What generalizes, what is language-specific, what needed a new analyzer

| | Generalizes unchanged | Language- or framework-specific | Needed new |
|---|---|---|---|
| Graph model, statuses, findings, review, carry-forward and staleness | yes | | |
| Path engine (§5a): relations, off-path, uncertain, value-reference check | yes: needs function ranges, `calls` with sites, the handler, unresolved counts | | |
| Claim rules | read/write signs already covered Knex; guarded-by and classification unchanged | table **constants** (`TableAlias`) as table names; HTTP covered-by (handler name or route request) | two rule extensions |
| Static facts (functions, calls, tables, guards, tests) | | Go: scanner 1 | **a TypeScript program analyzer** (`analyzeTypeScript`): declared types, imports, NestJS DI, decorators, Knex chains, RouterModule prefixes, jest/supertest tests |
| Runtime evidence | plan/approval/artifact/join, outcomes, `dynamic` | `go test` + cover profile vs jest + Istanbul; Go module cache vs pnpm store | jest plan, Istanbul parser, jest verdict, preparation steps |
| Investigator, evaluator, incremental impact | yes | | |
| Discovery | AppPort optional: an app without an integration is recorded as such and continues | | |

## 4. Not done, and why

- **HedgeDoc runtime took four approved runs.** The first three failed for reasons in AppWorks's TypeScript runner, not in
  HedgeDoc. Each failure is kept as runtime evidence in `docs/restart/evidence/hedgedoc/`:
  1. Plan `sha256:d07c520d…`: the install failed (`ERR_PNPM_NO_OFFLINE_META`). The run's fresh HOME had no pnpm metadata
     cache (`runtime-evidence-1-install-failed.json`). Fix: the plan names the cache (`--cache-dir`).
  2. Plan `sha256:053bafdd…`: install and dependency builds passed. Each test then failed in 26 ms because jest was not in
     `backend/node_modules`: HedgeDoc uses `nodeLinker: hoisted` (`runtime-evidence-2-jest-path.json`). Fix: under a
     hoisted linker, the plan runs jest from the workspace root's `node_modules`.

  3. Plan `sha256:84d8aff0…`: all 5 runs started, and each suite failed to load (`Must use import to load ES Module:
     base32-encode`). The plan ran Node 22, while HedgeDoc's `.nvmrc` pins 24.20.0 (`runtime-evidence-3-node-version.json`).
     That run recorded the tests as `failed`, which was wrong: no test ran. Two fixes. A suite that fails to load is now
     `incomplete`, with jest's reason in the note (`jestSuiteError`); only a failed assertion is `failed`. And the plan
     now runs the node the repository pins (`nodeTool`: same major, at or above the pin, from `APPWORKS_NODE` or the node
     running AppWorks). With no such node, the plan is refused rather than run on another version.

  4. Plan `sha256:8e8262aa…` (Node 24.22.3): install 5 s, dependency builds 9 s. All 5 tests passed, each selecting
     exactly its one test (the other 26 in the file are skipped), with Istanbul coverage (`runtime-evidence-4-passed.json`,
     runtime `sha256:2cb4b684…`). Per test, the trace names the reached functions that executed. Only "if it's primary"
     gets past the ownership check and executes all 19, including `AliasService.removeAlias`'s body. "Not logged in"
     executes 13 and never reaches `getNoteIdAndCheckIfUserCanEditAliases`. As everywhere, coverage proves code ran,
     not that the authorization is correct.

  These defects were found by real runs. Node selection and the suite-load verdict now have unit tests; the TypeScript
  plan builder as a whole still has none.
- The evaluation reference is not confirmed by a person.
- One investigation run on HedgeDoc; reliability there is not measured.
- **The FeltKit port was attempted and not made.** FeltKit 0.6.7 is an app framework that owns one FeltDB instance. It
  does not fit what AppWorks keeps on `@feltdb/core` without changing behavior that must be kept. Observed in a probe:
  - a running FeltKit holds the state directory exclusively, so a second process opening it `shared` (as the CLI next to
    `serve`, and the recipe workers, do) gets `STATE_LOCKED`;
  - FeltKit rejects the existing collection names (`Project`: "must start with a lowercase letter").

  Read in its code:
  - `insert` always generates the id, while AppWorks's ids are deterministic and carry meaning (an approval id from its
    subject digest; a create-once run id per attempt; numbered stage events);
  - FeltKit's approvals are an agent-proposal review with a 24-hour expiry, not an approval bound to one exact digest;
  - it brings `@appport/core`, `@appport/services` and a second HTTP server, which the boundary rule for
    `@appport/workspace` forbids (`boundary:check` fails);
  - it declares `engines.node >=26`, while this repository runs Node 22.

  `@feltdb/core` is already 0.27.0, the latest, and inside FeltKit's range, so nothing was changed. A port would need
  upstream FeltKit changes first: a shared multi-process access mode, a create-only insert with a caller's id, and the
  existing collection names or an explicit migration. It would also need a deliberate change to the boundary rule.

## 5. Prioritized gaps

1. **Declared-but-unused inputs** (the pagination miss): a deterministic check from the proto/DTO against the handler's
   reads. It belongs in the analyzer, not in a prompt.
2. **Re-anchoring moved citations**: propose the new line when the same quote appears in the same function, and re-check
   it; today a line shift makes a finding stale.
3. **Event and async edges** (`EventEmitter2`, Go channels, jobs): both investigations stopped there.
4. **TypeScript resolution depth**: locals without annotations, call results, generics, DI tokens, `createZodDto`
   subclasses, global interceptors, middleware and pipes. Count and report them per operation, as Go does.
5. **Reconcile scanner 2's unknowns with the program's facts** ("no middleware" is listed beside the guards found).
6. **Human adjudication workflow for references** (reuse `review-finding`; no second store).
7. **Runtime for npm/yarn repositories and variable-named tests**; per-test setup attribution (coverage includes setup on
   both apps).
8. The assessment digest still includes the git ref (decided: versioned format, explicit migration). Not yet done.
9. Observation plans record the host `PATH` verbatim, a host path but not a secret; narrowing it to the needed tool
   directories would make plans more portable.

## 6. Checks run for this milestone

Listed with results in the final commit message and the session report: typecheck, build, dependency boundary, the fast
suite, the process suite, the opt-in Memos graph tests and the Memos e2e.
