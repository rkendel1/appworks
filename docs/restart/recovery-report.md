# AppWorks restart: recovery report (Phase 0)

Audited 2026-12-15 against `main` at `4cc8ea3` (2026-11-03), in a fresh container. Every status below was checked by running
code, not taken from documentation; where this report relies on a document, it says so.

## 1. Repository state

| Item | Finding |
|---|---|
| HEAD | `4cc8ea3` (merge of #19). The historically reported `9737baa` ("Publish capabilities at install: route scan plus agent-proposed, cited capabilities") is an ancestor of it, 22 commits back. Nothing was lost; work continued on recipe runtime, distribution, Studio and assessment scanner 2 |
| Branches | 19 remote branches; **every one is merged into `main`** (no commits outside it). There is no stranded unfinished work |
| Build | `pnpm install --frozen-lockfile && pnpm build`: passes |
| Tests | `pnpm test:fast`: **406 passed, 6 skipped** (the skips are the opt-in Memos, live-model and Aider tests) |
| Boundary | `pnpm boundary:check`: passes (dependency rules in `scripts/check-boundary.mjs`) |
| Real Memos extraction | `MEMOS_REPO=<rkendel1/memos @ e0ce856, detached> pnpm extraction:memos --check --mutations`: Memos built from source, **21 of 21 behaviors passed against the real application, all 6 adapter mutants caught, the committed `revisions/2/extraction.json` reproduced byte for byte** (`sha256:20b09127…`), checkout unchanged |
| Reproducibility defect found | The first run, on a *branch* checkout of the same commit, did **not** reproduce: the assessment digest includes `target.ref`, so the same tree gives `sha256:3e579109…` on a branch and `sha256:903ff71d…` detached, and the extraction (bound to the latter) differs. The README and CI do check out detached, so CI is right; the identity rule is fragile. Recorded as a finding (plan item P1.4) |

## 2. Inventory

Legend: **implemented** (code and tests, exercised against real components), **incomplete**, **disconnected** (works, but
nothing uses it in the main path), **duplicated**, **missing**.

| Area | Where | State | Evidence |
|---|---|---|---|
| Static assessment, Go + protobuf (scanner 1) | `@appport/assessment` | **implemented** | real Memos: 98 candidates, 8505 evidence records (observed / inferred / unknown, with basis chains), 42 exposure candidates; `memos-full.test.ts` in CI |
| Assessment of JS/TS HTTP routes (scanner 2) | `@appport/assessment` `js.ts` | **incomplete**: routes stop at `investigate`, cannot be extracted; verified by hand on one app (roadmap) | unit tests |
| Python (Flask/FastAPI), events, jobs, message handlers, outbound integrations | — | **missing** in the assessment | `LANGUAGE_UNSUPPORTED` |
| Regex route scan (`surface.ts`: Go, Express, Flask, FastAPI) | `@appport/workspace` | **duplicated** with scanner 2 and with AppBoundry's `discoverCapabilityCandidates`; feeds only the install proxy | roadmap 1.3a |
| Agent-cited capability proposals (install path) | `@appport/workspace` `surface.ts`, `install.ts` | **implemented but disconnected from the evidence model**: citations are checked, but the result is an AppPort *proxy* application with no contract mapping, adapter verification or claim (roadmap C3) | `9737baa` |
| Capability extraction, read-only | `@appport/extraction`, `extractions/memos-reactions` | **implemented, one hand-authored instance** | reproduced above |
| AppPort integration path (contract → adapter → fulfillment claim → discovery → invocation with caller's credential) | `extractions/memos-reactions/runtime` through the Memos bridge | **implemented, real invocation** | `integration.real-operation`, `integration.fulfillment-claim` passed against real Memos |
| Generated extractions (plan, contract, adapter, suite) | — | **missing**: the workflow executes only reviewed, hand-written extraction directories (roadmap C2, `PLAN_MISSING`) | `workflow.ts` |
| Write-capability extraction | — | **missing** | |
| Project workspace (FeltDB-backed workflow, approvals, resumable runs) | `@appport/workspace`, `feltdb.flow` | **implemented** | `workflow.test.ts`, `memos-e2e.test.ts` (CI) |
| Contract adoption, promotion into an isolated worktree, local commit | `@appport/workspace` | **implemented** | `promotion.test.ts`; Memos e2e |
| Push, PR on a real remote, deployment | `@appport/workspace` | push/deploy **missing** (refused by design); PR **fake provider only** | roadmap C1 |
| Agent runtime (Anthropic, OpenAI, deterministic) | `@appport/workspace/src/agent` | **implemented** as a *workflow driver* (proposes the next workflow action, validated and executed by AppWorks). It does **not** investigate code semantics; only the install path asks a model for cited capabilities | `agent*.test.ts`; live tests opt-in |
| Recipes: model, validation, locks, packages, runtime, distribution, Studio | `@appport/recipe*` | **implemented** (Outcome A of the previous charter) | CI; out of scope for this restart except as a capability consumer |
| Capability graph | — | **missing** before this restart; the assessment's candidate list is the closest structure, per-revision and static only | — |
| Compilation to an AppBoundry artifact | — | **missing** in AppWorks; no foreign-application compiler exists anywhere (AppBoundry `docs/proofs/language-blind-artifact-execution.md`) | — |

## 3. AppBoundry contracts that bound the compiler (from code, `rkendel1/appboundry` at `0e0d3b4`)

* **Two artifact formats share the `.app` suffix.** `appboundry.app/1` (FeltKit's, the only one managed deploy accepts):
  `manifest.json` + `module.wasm` + `assets/` + optional Node `components/`, verified by `loadArtifact`
  (`packages/appboundry-host/src/artifact.ts`). `AppPort/application-bundle/1` (`appport app package`) is refused by managed
  deploy. Which becomes the single contract is an open AppBoundry decision (`docs/artifact-formats.md`).
* **Guest ABI `appboundry-guest/1`:** the module must have **zero imports**, export `abg_*` (alloc, init, invoke, resume, …),
  exchange JSON over linear memory, and perform host effects (`db.*`, `capability.invoke`, `model.generate`) by suspend/resume.
  **No WASI anywhere.**
* **Producer neutrality is proven:** `examples/independent-guest` (Rust, no FeltKit) goes through the same verifier, runtime,
  deploy and AppPort paths. Reproduced here: built, packed, `appboundry artifact verify` → ok; `appboundry run` → `entries:add`,
  `entries:total` = `{count: 2, total: 16.5}`, invalid input refused, unauthenticated refused, `ledger.total@1` on `/appport`.
* **Other execution forms AppBoundry has:** Node companion components (components@1, operator-enabled); a static frontend;
  `appboundry connect` / `ProviderRuntime{kind:"connection"}` (a running application reached through an edge). **No container
  artifact type.**
* **AppBoundry already discovers repositories:** `appport app` runs `discoverCapabilityCandidates` (regex over many languages) and
  `discoverExecutionTopology` (projects, runtimes, processes, containers, env, startup graph) → `createApplicationOnboardingPlan`.
  This is a third discovery implementation next to AppWorks' assessment and `surface.ts`.

## 4. Architectural duplication and decisions

| Duplication | Decision |
|---|---|
| Three route/capability discoveries: assessment scanner 2 (parser), `surface.ts` (regex), AppBoundry `discoverCapabilityCandidates` (regex) | The **assessment** is the evidence-bearing one (observed/inferred/unknown, digests, verifier). `surface.ts` should be replaced by scanner output (P1.3). AppBoundry's discovery serves onboarding a *running* app; AppWorks should consume `discoverExecutionTopology` for runtime/dependency analysis rather than re-derive it (P3.2), and AppBoundry should not grow semantic capability analysis |
| Install-path "cited capabilities" vs extraction | Keep the install proxy as an explicitly unverified convenience, or retire it; it must not be presented as an extracted capability. Its citations now have a proper home: `appworks.capability-findings/1` |
| Agent as workflow driver vs agent as investigator | Both are valid and distinct. The new investigator role produces only findings (data), never actions |

**Still valid and kept unchanged:** the evidence discipline (no "verified" from static reading; names are links, not semantics),
the extraction's per-behavior verification tied to digests, approvals at action boundaries, FeltDB as the only durable
authority, content-addressed artifacts, AppPort as the only capability protocol, mutation-checking of safety rules.

**Should be removed or narrowed:** nothing was removed in this pass. Candidates for removal after P1.3: `surface.ts` route
patterns; the "proposed capabilities" path's claim to be capabilities.

## 5. What this pass added

* `@appport/capability-graph` and `spec/capability-graph-1.md`: the evidence-backed capability graph (see `architecture.md` §3).
* `extractions/memos-reactions/findings/e0ce856.json`: five cited findings about `ListMemoReactions` from an agent
  investigation of the real source (tables `reaction` and `memo`, per-resource authorization vs the transport's
  `PublicMethods`, classification, and the unknown that pagination is declared but ignored).
* CI: the `memos` job now builds the real Memos graph (`packages/capability-graph/test/memos-graph.test.ts`).
* `docs/restart/scriptc-feasibility.md`: compilation experiments, and the AppBoundry admission result.
