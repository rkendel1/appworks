# AppWorks M2: Generalize, Verify, and Deploy: architecture and evidence report

Branch `claude/trusting-goodall-ywv2pm`, from `d145f4a`. The data and backend milestone is separate and reported in
`docs/data/`; it is not part of this assessment.

## What changed in the architecture

Nothing new was added beside the capability graph. M2 extended what feeds it and what it can say:

- **Behavioural evidence.** Runtime evidence now carries what each test asserts (quoted lines and HTTP statuses) and the
  runner's per-assertion results:
  - `runtime.assertions-held` / `runtime.assertion-failed` on the operation;
  - **AppWorks probes**: test files that AppWorks writes, embedded with their full text and digest in the observation
    plan, so the person approving reads exactly the code that will run. A probe never creates `covered-by`: it is not
    the application's test.
- **Path evidence for the investigator.**
  - `graph.path@1`: how a cited line is reached from the handler.
  - `graph.inputs@1`: declared request fields, and the first on-path line naming each.
  - Two more checks: a `covered-by` claim contradicted by runtime evidence is rejected, and a relationship citing only
    declarations is `uncertain`.
- **A second TypeScript stack.** The program reader (`appworks-ts-program@3`) reads:
  - tRPC procedures as operations, and their middleware chains as ordered `guarded-by`;
  - `ctx` service calls;
  - Drizzle reads and writes;
  - vitest tests and their caller aliases.

  The runner plans vitest with a pinned Node, the pnpm `packageManager` pin and a coverage provider added when the
  lockfile has none.
- **Runner robustness**, each fault found by a test or a real run:
  - SIGKILL after SIGTERM;
  - `lastRun` by time;
  - non-numeric Node pins refused;
  - a run with no coverage reports the runner's own reason;
  - output keeps its head;
  - v8 preferred over istanbul.

Approvals are unchanged: digest-bound, consumed once, never self-approved. Every run in this report was approved by a
person for its exact digest.

## Evidence, by item of the brief

| Item | What exists | Where |
|---|---|---|
| 1 HedgeDoc behaviour | approved probe run, 11 of 11 passed: 5 denials change no table; the owner's delete removes exactly one alias row | `docs/restart/evidence/hedgedoc/` (M2 section) |
| 2 runner end-to-end | fake pnpm/jest e2e test of plan → approve → observe: 9 outcomes, setup vs app failures, durable evidence; mutation table | `packages/workspace/test/observe-typescript.test.ts` |
| 3 investigator paths | `graph.path`, `graph.inputs`, contradiction and declaration rules with adversarial tests; Memos run: pagination found as unknown, 5/8 required (was 7/8) | `packages/capability-graph/test/paths.test.ts`, `extractions/memos-reactions/evaluation/` |
| 4 second app | Karakeep (tRPC, Drizzle/SQLite, vitest): 149 operations; blind investigation 6/7 required; approved run 3, 7/7 passed with state checks; incremental change | `docs/m2/karakeep/` |
| 5 architecture | no FeltKit port, no AppPort dependency added, no second registry; approvals unchanged | this file; `scripts/check-boundary.mjs` passes |
| 6 deployment gap | assessment: not ready | `docs/m2/deployment-gap.md` |

## M2 assessment

**Proven** (runs or tests whose evidence is committed):

- With an approved run, AppWorks can establish what an operation changes in an application's own database, and that
  denied calls change nothing:
  - HedgeDoc `DELETE /alias`: 11 of 11;
  - Karakeep `highlights.delete`: 7 of 7, including the non-owner, unauthenticated, unknown-id and read-only-key
    refusals, none of which ran the handler.
- The program readers produce correct operation, middleware and table structure on two different TypeScript stacks
  (NestJS/Knex/jest and tRPC/Drizzle/vitest). The blind investigator confirmed it on both (Karakeep: 8 accepted
  findings, no wrong claims).
- A code change is handled correctly:
  - `impact` names the changed files, operations and findings;
  - findings whose citations still hold are carried;
  - runtime evidence is not carried to a new revision.
- The runner reports a failed preparation, a suite that fails to load, a hang and a crash as what they are (e2e test).
  On Karakeep it then told the true cause of a real failure.

**Implemented but unproven:**

- That the investigator improves with the M2 actions.
  - One Memos run found the pagination fact for the first time, but its overall recall fell, and the graph and
    instructions changed together.
  - One Karakeep run.
  - No repeated measurement.
- vitest observation on any app other than Karakeep; pnpm `packageManager` handling on any other repository.
- The scorer: its text matchers gave one false credit (Karakeep K5).

**Missing:**

- Deterministic detection of absences:
  - a guard with no denial test (Karakeep K9);
  - declared fields nothing reads, as a graph-level gap rather than an investigator action (Memos R8).
- Operation-to-data edges with predicates: the SQL-level ownership filter added in the Karakeep change is invisible. This
  is in scope for the data milestone.
- A denial probe is still reported as "passed without executing the handler", an unknown, when that is its expected
  result.
- Events, jobs and outbound integrations in the graph.

**Ready for AppBoundry deployment? No.** See `deployment-gap.md`:

- AppBoundry guests have no filesystem, process, environment or network, so the runner, git and pnpm cannot run there;
- there is no governed runner;
- the store's id and name rules and its single-process design do not fit AppWorks' records;
- there is no multi-user identity.

The smallest useful slice is a read-only graph viewer, not the workspace.

## Reproduce

```bash
pnpm install && pnpm -s typecheck && pnpm -s boundary:check && pnpm -s test:fast && pnpm -s test:processes
```

Each evidence directory lists its own commands. Runs need the application's mirror, a pnpm store holding its
dependencies, the pinned Node (`APPWORKS_NODE`), `APPWORKS_PNPM`, and a person's approval of the plan's digest.
