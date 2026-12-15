# AppWorks restart (2026-12-15)

AppWorks is being restarted around its broader purpose: **understand any application, discover its capabilities, make them
portable through AppPort, and make the application runnable on Boundry.** This directory holds the restart's deliverables.

| Deliverable | Where |
|---|---|
| 1. Repository recovery report | [`recovery-report.md`](recovery-report.md) |
| 2. Architecture and responsibility map | [`architecture.md`](architecture.md) §1–2 |
| 3. Capability graph schema, provenance and evidence | [`../../spec/capability-graph-1.md`](../../spec/capability-graph-1.md), [`packages/capability-graph`](../../packages/capability-graph) |
| 4. How agents discover and verify relationships | [`architecture.md`](architecture.md) §4; findings format in the spec §5 |
| 5. AppPort integration path | `extractions/memos-reactions` (existing, re-run here against the real Memos) |
| 6. End-to-end capability extraction example | the same, joined into the graph by `packages/capability-graph/test/memos-graph.test.ts` |
| 7. Compiler architecture grounded in AppBoundry contracts | [`architecture.md`](architecture.md) §5 |
| 8. scriptc feasibility, from experiments | [`scriptc-feasibility.md`](scriptc-feasibility.md) |
| 9. Prioritized implementation plan | below |
| 10. Evidence: what works, what doesn't, what remains | below |

## Evidence

| Claim | Established by | Result |
|---|---|---|
| The prior work builds and its tests pass | `pnpm build`, `pnpm test:fast` | 406 passed, 6 skipped (opt-in) |
| `memos.reactions.list@1` is invocable through AppPort with Memos' behavior preserved | `pnpm extraction:memos --check --mutations` against Memos built from `e0ce856` | 21/21 behaviors passed against the real application, 6/6 mutants caught, artifact reproduced exactly |
| Extraction reproducibility depends on how Memos is checked out | the same run on a branch checkout | **did not reproduce**: the assessment digest includes the git ref |
| The capability graph joins assessment, verified extraction and cited findings | `memos-graph.test.ts` (CI `memos` job) and the CLI on real Memos | 98 operations, 1 capability with 7 `tested` relationships, 5 findings accepted as `agent` |
| Unfounded agent claims are refused | the CLI on real Memos with a probe findings file; `graph.test.ts` | wrong quote, path escape and missing citation refused, with reasons |
| The graph's safety rules are tested | 6 mutants (no quote check, optional citations, no contradiction, agent outranks facts, no revision check, blind carry-forward) | **all 6 caught** |
| Incremental re-analysis is precise | one-line change to `reaction_service.go`, committed | 3 of 98 operations affected; 1 finding carried, 4 stale; capability not carried |
| AppBoundry runs a producer-neutral artifact | AppBoundry `examples/independent-guest` built, `artifact verify`, `run`, HTTP calls | verified; `{count: 2, total: 16.5}`; validation and auth refusals; `ledger.total@1` on `/appport` |
| scriptc output is admissible to AppBoundry | scriptc wasm packed with AppBoundry's packer, `artifact verify` | **refused**: `ARTIFACT_MODULE_IMPORTS` (WASI) |
| scriptc preserves behavior of real AppWorks code | AppWorks' `validateRecipe` compiled native and wasm | **no**: builds (after 2 rewrites) but crashes where Node succeeds |

**Not done:** compiling any application; packaging Memos for AppBoundry (the graph classifies it as a Connection, not a Guest);
an automated investigator agent (the committed findings were produced in this session); `dynamic` evidence; storing graphs
in the workspace.

## Prioritized plan

Ordered by what most directly turns understanding into a runnable, verified result. Each item ends with a test in CI.

**P1 — Understanding (make the graph the center)**

1. **Graph in the workspace:**
   * build the graph after assessment and after each verified extraction;
   * store it as an `Artifact` (`kind: capability-graph`) in FeltDB, with lineage through `previous`;
   * add `appworks project graph explain|impact`.
   * Exit: the Memos e2e test ends with a graph whose capability is `tested`.
2. **Investigator agent:**
   * a read-only role over the pinned checkout that emits `appworks.capability-findings/1` through the existing provider
     adapters;
   * findings enter only through `buildGraph`.
   * Exit: on Memos, an automated run reproduces or improves on the five committed findings, with zero accepted findings
     whose citations fail; the rejection rate is recorded.
3. **One discovery:** route `surface.ts` consumers to assessment scanner output and delete its regex patterns. The install
   proxy keeps working, unverified and labelled so.
4. **Assessment identity:** decide whether `target.ref` belongs in the digest. Recommended: no (it is a property of the checkout,
   not the tree). This is a format change (`/3`) and requires extraction revision 3.
5. **Dynamic evidence:** record what the behavioral suite observed (SQL tables touched, upstream calls) as `dynamic` evidence,
   so findings like "reads table reaction" can be settled by the running application.

**P2 — AppPort integration (generalize the one hand-made extraction)**

6. Generated, reviewable extraction plans and suites from the graph (old roadmap 1.1). Then a second extraction in another
   application.

**P3 — Compiler foundation**

7. Specify `appworks.compilation/1` and implement representation selection (§5.3) as a deterministic function of the graph,
   with mandatory "not carried over" reporting. Exit: Memos is classified Connection, with the evidence for each reason.
8. Consume AppBoundry's `discoverExecutionTopology` for stage 2 rather than re-deriving runtimes and processes.

**P4 — First compilation**

9. **Per-capability guest:**
   * compile one verified, read-only capability into `appboundry-guest/1` (Rust first; scriptc if its ABI gap is closed);
   * `appboundry artifact verify`;
   * run the capability's behavioral suite against the original and the guest.

   The application is not rewritten.
10. **A non-FeltKit application compiled whole:** only after 9. Select one whose graph says Guest.

**P5 — Compiler service:** repeatable ingestion, orchestration on EVE, diagnostics, UI. Only after P4 works.

## Decisions for the owner

1. **Assessment identity (P1.4):** drop `ref` from the digest (format `/3`, new extraction revision)?
2. **Data ownership for per-capability guests (P4.9):** a guest reads through `db.*`, but Memos' reactions live in Memos'
   SQL database. Choose one:
   * the guest calls back to Memos through AppPort (`capability.invoke`);
   * data moves into FeltDB;
   * a read replica.

   This is not a compiler choice.
3. **AppBoundry ABI (scriptc and any WASI producer):** should AppBoundry admit a constrained WASI subset, or should producers
   meet zero-import `appboundry-guest/1`? This is an AppBoundry decision; AppWorks will not bypass it.
4. **Which format is the single artifact contract** (`appboundry.app/1` vs `AppPort/application-bundle/1`)? This is still
   open in AppBoundry. AppWorks targets `appboundry.app/1` because managed deploy accepts it.
5. **Second source application (P2.6, P4.10):** one non-Go application with useful functionality that is not AppPort-enabled.
   Candidates should be picked by their graph (Guest-eligible), not by language.
