# AppWorks: application understanding, capability enablement and compilation

Restart architecture, 2026-12-15. Builds on what exists (`recovery-report.md`); nothing here replaces a working component.

## 1. The product

AppWorks takes an existing application and:

1. **understands it**: what it does, as operations with evidence (assessment) and as relationships an agent investigated
   and cited (findings), in one durable graph;
2. **maps its capabilities**: which operations are meaningful, independently usable capabilities, what they depend on,
   what authority they need, what they read and write, and what is unknown;
3. **makes capabilities portable through AppPort** where that is wanted: a contract, an adapter on the application's own
   boundary, a published fulfillment claim, and behaviors verified against the real application (extraction);
4. **compiles the application** into something AppBoundry can verify, admit and run, choosing an execution representation
   from evidence, and saying exactly what could not be carried over.

AppPort is an integration path, not a prerequisite: an application that never exposes a capability can still be understood
and compiled. Legacy modernization is one use of these four steps, not the product's definition.

## 2. Responsibility map

| System | Owns | AppWorks uses it for | AppWorks must not |
|---|---|---|---|
| **AppWorks** | understanding (assessment, findings, capability graph), extraction, compilation planning and backends, the workflow and approvals that carry a project through them | — | run applications, grant authority, register capabilities, deploy around AppBoundry |
| **AppPort** | capability identity, contracts, fulfillment claims, discovery, resolution, authorization binding, invocation | contracts, `claimFor`/`evaluateFulfillment`, client discovery, invocation in verification | create a second registry, protocol or gateway |
| **AppBoundry** | artifact formats and verification, admission, runtime, networking, lifecycle, upgrade, rollback | the target contract (`appboundry.app/1`, `appboundry-guest/1`), `artifact verify`, `run`, managed deploy; `discoverExecutionTopology` as runtime facts | depend on AppWorks or FeltKit; get an AppWorks-only path |
| **FeltKit** | first-party application development; a producer of `appboundry.app/1` | a reference producer and conformance twin | be required by AppWorks output |
| **AuthBoundry** | identity and authority | authority requirements are recorded as graph facts and enforced there | model authority itself |
| **FeltDB** | durable state and evidence records | the workspace's only store; graph references by digest | be duplicated by a graph database |
| **EVE** | durable delegated execution | long-running compilation or investigation jobs, when they exist | — |

Package layout (unchanged except one addition):

```
@appport/assessment        static reading → appport.application-assessment/1         (deterministic)
@appport/extraction        one capability → appport.capability-extraction/2          (deterministic + verification records)
@appport/capability-graph  assessment + extractions + findings → appworks.capability-graph/1   (new; deterministic)
@appport/workspace         FeltDB workflow, approvals, agent runtime, web workspace  (orchestration)
(compiler, planned)        graph + target → appworks.compilation/1 + an AppBoundry artifact      (§5)
```

## 3. The capability graph (`spec/capability-graph-1.md`)

A deterministic, content-addressed artifact per application revision, built from:

* the **assessment** (observed and inferred facts: entry points, handlers, reachable functions, SQL sites, denial codes,
  policy references, tests, packages, unknowns);
* **extractions** (a capability with its contract, adapter, publication and authority requirements, each relationship carrying
  the status of the behaviors verified for it against the real application);
* **findings** (an agent's or a person's relationships, classifications and "I don't know"s, each citation checked against the
  pinned source).

Every node and edge carries a status (`observed`, `inferred`, `dynamic`, `tested`, `agent`, `unknown`, `contradictory`) and its
evidence, embedded, so `explain` can show *why* the graph believes anything. Operations are not capabilities: a capability node
exists only where an extraction or a cited finding establishes it. Incremental re-analysis is by per-file digests: `impact`
lists exactly what a change touches, and a successor graph re-validates earlier findings instead of trusting them.

Durability: the graph is an artifact like an assessment. The workspace will store it content-addressed under its home with an
`Artifact` record (`kind: "capability-graph"`) in FeltDB, and link successive graphs through `previous`. No new database.

**Real result (Memos `e0ce856`).**

| Measure | Value |
|---|---|
| Nodes | 98 operations, 1088 functions, 155 + 1 authority, 65 data-access, 2 data, 62 packages, 233 tests |
| Edges | 6446 `reaches`, 1003 `reads`, 198 `writes`, 275 `guarded-by` |
| Capabilities | **exactly one**, `memos.reactions.list@1` |

The capability's `realized-as`, `conforms-to`, `adapted-by`, `published-as` and `guarded-by` relationships are all `tested`, from
21 behaviors verified against real Memos.

The five cited findings add the following, at status `agent`:

* `reaction` and `memo` are the tables the operation reads;
* authorization is per resource, while the method is in the transport's `PublicMethods`;
* the operation is classified as a business capability;
* an unknown: pagination is declared but ignored.

A hallucinated write, a path escape and an uncited claim were refused.

After a one-line change to `server/api/reaction_service.go`, `impact` named exactly 3 operations out of 98, plus the capability
and its findings. The successor graph carried 1 finding and marked 4 stale. It did not carry the capability, because its
verification named the old revision.

## 4. Agents: understanding, not inventing

| Deterministic tooling (no model) | Agents |
|---|---|
| parsing, symbol indexing, route/RPC discovery, call graph, SQL sites, denial codes (assessment) | is this operation a business capability or a transport wrapper? |
| per-file digests, impact, citation checking (graph) | which tables, services and records does it actually touch? |
| behavioral verification, mutation checks (extraction) | which authorization decides it, and where? |
| contract validation, artifact verification, builds | what is unknown, and what would settle it? |
| | extraction planning, adapter drafting, compilation remediation (later) |

**The contract between them is `appworks.capability-findings/1`.** An agent investigates with read-only tools over the pinned
checkout. It emits findings only: relationships, classifications, unknowns. Each finding cites `path:line` and the quoted text.
Nothing an agent says becomes a fact:

1. every citation must hold against the pinned tree, or the finding is rejected with the reason;
2. an accepted finding is `agent` evidence, never `observed`; it can add relationships but cannot change a deterministic one;
3. a finding that conflicts with a complete static reading is recorded as `contradictory`, both sides kept;
4. an agent can, and should, say "I don't know" (`kind: "unknown"`);
5. a finding about revision N is re-validated at revision N+1, not carried;
6. a relationship becomes `tested` only through a recorded behavior against the running application (an extraction, later
   dynamic traces). Agent findings are hypotheses that such a test can settle.

The existing agent runtime (`@appport/workspace/src/agent`) is a *workflow driver*: it proposes the next action, and AppWorks
validates and executes it. The investigator is a second, separate role that produces findings documents. It should reuse the
provider adapters (Anthropic, OpenAI) and the deterministic fallback, and it must not call actions. The findings committed for
Memos were produced by this session acting as that investigator. They show the format and the acceptance rules. They do not yet
show an automated investigator, which is plan item P1.2.

## 5. Compiler architecture

### 5.1 The target is AppBoundry's contract, unchanged

An AppWorks-produced application must be an artifact AppBoundry verifies and runs like any other: `appboundry.app/1`
(`manifest.json`, `module.wasm` with the `appboundry.program` section, `assets/`, optional `components/`), whose module meets
`appboundry-guest/1`:

* zero imports;
* the `abg_*` exports;
* JSON over linear memory;
* host effects (`db.*`, `capability.invoke`, `model.generate`) through suspend and resume.

It goes through `appboundry artifact verify`, `appboundry run` or managed deploy, with no special path. This was exercised
here with AppBoundry's own non-FeltKit producer (`examples/independent-guest`, Rust):

* the artifact verified, and it ran;
* writes and reads worked;
* invalid input and anonymous calls were refused;
* its AppPort capability was published.

A scriptc-produced module, packed the same way, was refused (`ARTIFACT_MODULE_IMPORTS`).

### 5.2 Stages

| # | Stage | Component | Exists? |
|---|---|---|---|
| 1 | Source acquisition, pinned revision | workspace (`@appport/github`, isolated checkout) | yes |
| 2 | Repository and build-system inspection | assessment (manifests); **AppBoundry `discoverExecutionTopology`** for runtimes, processes, containers, env | partly; reuse AppBoundry's, do not re-derive |
| 3 | Application structure analysis | assessment | Go/proto yes; JS/TS routes partial; Python no |
| 4 | Capability discovery | assessment candidates + agent findings | yes / format only |
| 5 | Capability graph construction | `@appport/capability-graph` | **yes (this pass)** |
| 6 | Runtime and dependency analysis | graph (packages, async, outbound HTTP, data access) + topology | partly |
| 7 | AppPort integration, where wanted | extraction | yes, read-only, hand-authored |
| 8 | Execution representation selection | compiler, deterministic rules over the graph (§5.3) | **no** |
| 9 | Compilation or packaging | backends (§5.4) | **no** |
| 10 | Manifest generation | backend, to `appboundry.app/1` | **no** (template: `pack.mjs`) |
| 11 | Artifact verification | `appboundry artifact verify` (AppBoundry's, invoked, not reimplemented) | AppBoundry yes |
| 12 | Behavioral conformance | the extraction's behavior suites, run against original and compiled | pattern yes, for one capability |
| 13 | AppBoundry deployment | AppBoundry managed deploy (`POST …/artifacts`, `…/deployments`) under an approval | AppBoundry yes; AppWorks approval no |

Each stage writes a digest-bound record, as assessments and extractions do. The compilation record, `appworks.compilation/1`
(to be specified), names:

* the graph digest and the target profile;
* the representation chosen per component, with the graph evidence for the choice;
* **every operation that is not carried over, and why** (nothing is silently dropped);
* the artifact identity (`sha256(manifest.json)`, module sha256);
* AppBoundry's verification output;
* the conformance results, per behavior, against both original and compiled.

### 5.3 Representation selection (deterministic, from the graph)

| Representation | When the graph shows | AppBoundry contract | Status |
|---|---|---|---|
| **Guest** (`appboundry-guest/1`) | handlers whose effects map to host interfaces (collections, capability calls, model); no threads, sockets, filesystem, outbound HTTP outside declared network; a source language with a zero-import WASM path | `appboundry.app/1` | proven for Rust written against the ABI and for FeltKit; **no automatic path from arbitrary source** |
| **Guest + companions** | the above, plus pieces that need Node | components@1 (operator-enabled) | AppBoundry yes |
| **Connection** | the application must keep running as it is (native binary, its own database, goroutines) | `appboundry connect` / `ProviderRuntime{kind:"connection"}`; capabilities through AppPort | AppBoundry yes; **not an artifact** |
| **Per-capability guest** | one capability, extracted and verified, re-implemented or compiled as a guest while the original remains the provider until cutover | `appboundry.app/1` + AppPort resolution | design (old roadmap 6.3–6.6) |
| **Not representable** | anything else | — | reported with the graph evidence; a container artifact type would be an AppBoundry decision, not an AppWorks workaround |

**Memos under these rules:**

* Go, goroutines (`async` evidence), its own SQL drivers, file attachments and an HTTP server → **Connection** today. Its
  capabilities are already portable through AppPort, and `memos.reactions.list@1` is verified.
* It is **not runnable *on* Boundry as an artifact without a rewrite.** This restart does not change that, and does not claim
  otherwise.
* The realistic next step for Memos is **per-capability**: `memos.reactions.list@1` as a guest. That has an unknown the graph
  already names: the guest would need the `reaction` and `memo` data through `db.*`, which is a data-ownership decision, not a
  compilation step.

### 5.4 Backends (behind one contract: graph + target → module, or a refusal with reasons)

| Backend | Status | Evidence |
|---|---|---|
| Rust against `appboundry-guest/1` | proven producer (AppBoundry example) | built, verified, run here |
| FeltKit JS-in-WASM engine | proven producer for FeltKit apps | AppBoundry fixtures |
| scriptc (TS/JS) | **not admissible today** (WASI imports); builds can diverge from Node | `scriptc-feasibility.md` |
| Go `wasip1`, Python, JVM | not evaluated; WASI and runtime assumptions make them unlikely guests | — |

## 6. What this does not claim

* No application has been compiled by AppWorks. The compiler is designed here, not built.
* The vertical slice reached AppPort invocation and verification against the real Memos, plus the graph. It did **not** package
  Memos for AppBoundry: the evidence says Memos is a Connection, not a Guest.
* Agent findings in this pass were produced in-session, not by an automated investigator.
* `dynamic` evidence is defined and not yet produced.
