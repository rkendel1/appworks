# HedgeDoc 2 backend: the second application (M1.4)

A real TypeScript application that is not an AppPort app: [HedgeDoc](https://github.com/hedgedoc/hedgedoc) at
`389206fce19abb92c8a2490e0ae95c66f1ea0903`. It is a NestJS app on Fastify with Knex, a permissions module, 919 TypeScript
files in the repository, and jest unit and e2e tests. Nothing here changed HedgeDoc; the incremental check used a commit
made in a scratch clone.

## What was done, and with what evidence

| Step | How | Result | Status |
|---|---|---|---|
| Discovery | `discover` with no endpoint and no AppPort integration | recorded as absent; the flow continues (AppPort is the first path, not a requirement) | demonstrated |
| Mapping | `assess --scanner 2`: 85 NestJS routes, each with its handler | 85 operations | demonstrated |
| Call and capability graph | `map`: `analyzeTypeScript` plus the graph builder (spec §5c) | 1,216 functions, 3,650 call-graph edges (calls and reaches), 15 tables, 12 authorities, 364 tests linked; `graph-summary.txt` | demonstrated |
| Data access | Knex chains over table constants (`TableAlias`) | `DELETE /api/private/alias/:alias` reads `alias` and `note` and writes `alias`, each at its line | demonstrated, inferred |
| Authn/authz | `@UseGuards` on the controller, `APP_GUARD` | `SessionGuard` (class), `CsrfGuard` (global); the in-code owner check was found by the investigator, not the analyzer | demonstrated |
| Semantic capability | live investigation on the clean graph | 9 findings, all accepted by the path-aware checks, 0 refused, 0 invalid turns; 20 turns; 246,340 input / 6,972 output tokens (`389206f-delete-alias-live-1.json`) | demonstrated, one run |
| Evidence validation | the §5a checks, unchanged, on TypeScript | test `ts-program.test.ts`: an on-path write is accepted; the same claim citing `AliasService.addAlias` is refused as off-path; a table constant names the table; a request line covers only its route | tested; demonstrated on HedgeDoc (graph build) |
| Approved tests and coverage | `plan-observation` gives a jest plan: offline pnpm install without scripts, builds of the dependency packages, then 5 single-test jest runs with Istanbul coverage (`observation-plan.json`) | **demonstrated on the fourth approved run.** Runs 1–3 failed for reasons in the runner: no pnpm metadata cache, the hoisted linker, then Node 22 instead of the pinned 24. Each is fixed, and each failure is kept (`runtime-evidence-{1,2,3}-*.json`). Run 4 (plan `sha256:8e8262aa…`, Node 24.22.3): all 5 tests passed, each executed the handler, and per test 13–19 of the 19 reached functions executed (`runtime-evidence-4-passed.json`; `trace-delete-alias.txt`). Coverage shows code ran; it does not prove the authorization is correct | implemented; coverage parser, jest verdict and node selection unit-tested, the plan builder is not; **demonstrated** |
| Incremental re-analysis | a second project at `068a1e9` (two comment lines above `removeAlias`; one line added to `groups.service.ts`) | `impact` names both changed files and the nodes in them; `map` carries 5 findings and marks 4 stale, each with the exact line that no longer holds (`incremental-068a1e9.log`) | demonstrated |

`trace-delete-alias.txt` answers "why" for the operation: each finding, where each citation sits on the path, and the tests.

## Honest observations

- The 4 stale findings are stale because their lines **moved**, not because behaviour changed. Citations are line-exact. A
  deterministic re-anchoring step could propose the new line when the same quote appears in the same function; it would
  still need the checks to accept it. Today a person or the investigator re-cites.
- The analyzer found no in-code authorization (`if (!isOwner) throw`); the investigator did (`guarded-by.note-owner`).
  That division is intended: deterministic for what is declared, agent for what is decided in code, checks for both.
- Scanner 2's unknown "no middleware is registered on this route" is still listed even though the program found guards. The
  two facts come from different sources, and the unknown is scanner 2's statement about middleware. They are not reconciled.
- The investigator asked who handles the `ALIAS_UPDATE` event. Event edges are not in the graph (a known gap), and this is
  the kind of unknown it should raise.
- An exploratory `pnpm install` in a scratch clone (before any of this, to read the code and install tooling) ran
  dependencies' lifecycle scripts. That clone is not used for observation; the plan's install runs with `--ignore-scripts`.

## Reproduce

```bash
appworks project create --git <mirror of hedgedoc> --owner hedgedoc --name hedgedoc --ref 389206fce19abb92c8a2490e0ae95c66f1ea0903
appworks project acquire <id>; appworks project pin <id>; appworks project inspect <id>; appworks project discover <id>
appworks project assess <id> --scanner 2; appworks project map <id>
appworks project graph <id> trace operation:http.delete-alias-alias
APPWORKS_PNPM=<pnpm.cjs> appworks project plan-observation <id> --operation operation:http.delete-alias-alias
appworks project approval-subject <id> --action run-tests      # a person reads it, then:
appworks project approve <id> --action run-tests --subject <digest>; appworks project observe <id>; appworks project map <id>
```

## M2: behavioural evidence for DELETE alias (`runtime-evidence-5-behaviour.json`)

Coverage shows that code ran. It does not show what the operation did. HedgeDoc's own five "does not delete" tests assert
only an HTTP status. Its two "correctly deletes" tests check that the alias is gone, but not that nothing else changed,
and their names are built by `describe.each`, so no runner can select them one at a time. AppWorks therefore added a
**probe** (`probes/appworks-probe.alias-delete.e2e-spec.ts`): a test file that AppWorks wrote, not HedgeDoc. It
snapshots every table of the application's own database before and after each request: HedgeDoc's test setup, in-memory
SQLite, the app's connection taken from the Nest module.

- **The plan** (`observation-plan-behaviour.json`, `sha256:c82feaa4…`) holds the probe's full text (`sha256:1d5007f1…`).
  The person who approved it approved exactly that code.
- **The run** (runtime `sha256:143b5d8d…`, Node 24.22.3): all 11 test runs passed, the 5 HedgeDoc tests and the 6 probe
  tests.

| Case | Who | Expected response (asserted) | State after (asserted by the probe) | Result |
|---|---|---|---|---|
| unknown alias | owner | 404 | every table unchanged | held |
| forbidden alias (`forbidden`, from the mock note config) | owner | 403 | every table unchanged | held |
| alias of a note the user does not own | user 2 | 401 | every table unchanged | held |
| primary alias | owner | 400 | every table unchanged | held |
| not logged in | anonymous | 401 | every table unchanged | held |
| non-primary alias | owner | 204 | exactly one `alias` row removed (the one found before); no other table changed; the note still resolves by its primary alias | held |

**Why "unchanged" is not trivial.** The success case first asserts that the snapshot contains exactly one row for the
alias. It then sees exactly that row disappear. So the snapshots read the database the requests changed: an unchanged
diff in the denial cases is not two reads of an empty database.

**What this proves, and what it does not:**
- These six requests, under HedgeDoc's test configuration (in-memory SQLite, mock configs, fixture users and notes), gave
  these responses and these state changes at 389206f.
- It is not proof of authorization correctness in general. It does not cover other users, roles, groups or permissions;
  PostgreSQL or MariaDB; concurrency; or production configuration.
- One observation, not a judgement: an authenticated non-owner gets **401**, where 403 is more usual. HedgeDoc's own test
  asserts 401, so the behaviour is intended.
- The probe is an AppWorks hypothesis. The graph records it as `runtime.probe-run.*` and `runtime.assertions-held` on the
  operation. It never records a probe as HedgeDoc's test coverage (no `covered-by`).

Earlier runs, including the three failed ones, stay as they were.
