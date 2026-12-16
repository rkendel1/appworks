# AppWorks on AppBoundry: deployment gap assessment (M2)

Date 2026-12-16. Read against AppWorks `d145f4a`, AppBoundry `0e0d3b4` (main, 2026-12-15), and the published
`@feltdb/feltkit@0.6.7` / `create-feltkit@0.6.7` tarballs (`npm pack`, read in a scratch directory). **Nothing was
deployed, committed or approved.** No `project approve`/`observe` was run.

Notation: **[V]** verified in code, docs or command output (cited `file:line`; AppBoundry paths are relative to
`/home/user/appboundry`, FeltKit paths to the unpacked `package/`). **[I]** inferred. Owners: **AW** AppWorks,
**AB** AppBoundry, **FK** FeltKit (upstream candidate only, not an AppWorks requirement).

## Verdict

**No. AppWorks is not ready for its own AppBoundry deployment, and the workspace (workflow, runner, investigator)
should not be made into an AppBoundry artifact.** The reasons are structural, not small gaps:

1. AppBoundry runs one thing, an `appboundry.app/1` artifact: a WebAssembly guest that imports nothing, plus a static
   frontend [V `docs/artifact-runtime.md:34-41,76`]. The guest has no filesystem, process, environment or ambient
   network; `fs.read`, `process.spawn`, `env.get` are refused [V `docs/feltkit-deploy-readiness.md:41-44`,
   `packages/appboundry-host/src/isolation-verify.ts:46`]. FeltKit's build refuses `node:*`/`fs` in backend code
   [V FK `docs/APPBOUNDRY.md:419,559`]. The AppWorks workspace is Node code built on `node:fs`, `node:child_process`
   and provider SDKs [V `packages/workspace/src/store.ts:13-16`, `workflow.ts:15-18`, `runner.ts:11`,
   `agent/providers/anthropic.ts:20`]. Making it a guest is a rewrite.
2. Approved test execution runs untrusted application code through `git`, `pnpm`, `node`, `go`, `jest`
   [V `runner.ts:197-311`], and AppWorks itself says this is "not a sandbox ... AppWorks does not isolate their
   network" [V `workflow.ts:1328`]. Neither the guest nor a companion component can host it (§3).
3. AppBoundry's store contract differs from AppWorks's on the points AppWorks's integrity depends on: generated ids on
   insert, lowercase collection names, one process per state (§1).
4. AppBoundry's own managed hosting is not production-open: untrusted execution is gated off by default and public
   routing is unset by default (§Platform).

What *is* credible now is a **read-only projection**: a small viewer artifact serving published capability graphs
(summary / explain / trace / diff / findings), with the AppWorks workspace staying where it is, outside AppBoundry, as
the only authority. See the plan below.

## Platform state (AppBoundry, independent of AppWorks)

- [V] Deploy contract FeltKit → AppBoundry: "implemented on both sides, tested locally end to end; not deployed"
  (`docs/contracts/feltkit-deploy/CONTRACT.md:3`). Deploy-token artifacts are placed only on hosts whose runtime is
  verified; `APPBOUNDRY_VERIFIED_RUNTIMES` is unset by default, so the answer is `503 untrusted_execution_disabled`
  (`CONTRACT.md:162-165`, `docs/feltkit-deploy-readiness.md:65-67,79`).
- [V] Public routing is off unless configured: "Managed hosting does not route public traffic yet; a Running
  deployment is served on its host's loopback only" (`apps/cloud-portal/src/hosting-api.ts:75,101`).
- [V] End-to-end on a real Docker test host (not production): deliver, place, start, upgrade, failed replacement,
  rollback, managed state on a volume (`docs/architecture/feltkit-application-hosting.md:28-35`).
- [V] Self-hosted path exists: `appboundry run my-app.app --state <dir>` (`docs/artifact-runtime.md:7-22`), no TLS
  (serve behind a proxy), manual token handover (`docs/production-operations.md:238-241`).

## Need-by-need

### 1. Persistent workspace and investigation state — BLOCKER for the workspace; not for a read-only projection
- **Exists (AW) [V]:** FeltDB 0.27 local state opened `access: "shared"` so CLI, `serve` and a resumed run share it
  (`store.ts:47-50`); `feltdb.flow` deployed on open, destructive change refused (`store.ts:61-70`); every write
  checked against the flow (`store.ts:87-90,109-113`); multi-record writes are one transaction, creates are
  `requireAbsent`, updates fenced on the read version (`store.ts:115-131`). Ids are deterministic and meaningful, e.g.
  `<project>.approval.<action>.<subject digest>` (`workflow.ts:767`), `<project>.<kind>.<file digest>`
  (`workflow.ts:371`), `<project>.<step>.<attempt>` (`workflow.ts:264`). Collections are PascalCase (`store.ts:21`,
  `feltdb.flow:8`).
- **Exists (AB) [V]:** `collections@1`: buffered per-call transaction, inserts `requireAbsent`, updates version-fenced
  (`docs/artifact-runtime.md:108-120`); state contract + `migrations@1` (`packages/appboundry-host/src/manifest.ts:21-22,
  659-667`); managed state on the runner volume (`feltkit-application-hosting.md:35`).
- **Missing [V]:** (AB) `insert` always generates the id (`packages/appboundry-host/src/collections.ts:463-470`);
  `patch`/`replace` require an existing record (`collections.ts:473-480,495-501`), so there is no create-with-caller-id.
  (AB) Collection names must start lowercase (`manifest.ts:493`). (AB) "One runtime per installation. A local state is
  held by one process" (`docs/production-operations.md:242`). (FK, same three points) generated ids, lowercase names
  (`dist/app.js:593`), exclusive state lock → `STATE_LOCKED` (`dist/runtime/instance.js:13,208`); recorded already in
  `docs/restart/m1-completion.md:67-83`.
- **Blocker?** Yes for running the workspace on AppBoundry: deterministic ids are how approvals, artifacts and runs are
  found and deduplicated (`workflow.ts:375-379,767-771`). Not for a projection that stores the AppWorks id as a field.

### 2. Long-running resumable analysis — BLOCKER
- **Exists (AW) [V]:** claim → lease → renew every third of the lease → apply; an expired lease is marked abandoned by
  the next claim (`workflow.ts:1-14,247-285`); `APPWORKS_LEASE_MS`, default 60 s (`cli.ts:23`, `workflow.ts:128`);
  runner steps up to 30 min (`runner.ts:96`). Agent runs persist in `AgentRun`/`AgentTurn` (`agent/runner.ts:11`).
- **Exists (AB) [V]:** guest step 5 s, call 30 s by default (`docs/production-operations.md:190`); `actions@1` run
  outside a transaction for at most `maxActionMs`, default 15 min, and as jobs renew the job lease
  (`docs/artifact-runtime.md:205-240`); `agents@2` durable obligations resumed on host open (`artifact-runtime.md:369-397`).
- **Missing:** (AB) no guest work longer than 15 min; jobs with action handlers are refused by FeltKit and schedules are
  omitted (`feltkit-application-hosting.md:45`); application agents unsupported (`:46`). (AW) the work itself
  (assessment, graph build, git) needs the filesystem and processes, which no guest has [V §Verdict 1].
- **Blocker?** Yes. [I] AppBoundry's lease/obligation model is close to AppWorks's, but the work it would resume cannot
  run in the guest.

### 3. Approved test execution — BLOCKER; must stay outside AppBoundry
- **Exists (AW) [V]:** `run-tests` approval bound to the observation plan's digest, whose description lists argv and
  the full environment (`workflow.ts:739`); fresh clone, listed environment only, empty HOME/TMPDIR, `GOPROXY=off`
  (`workflow.ts:1270,1327-1328`); spawns in `runner.ts:197-311`; boundary allows processes only in `repository.ts` and
  `runner.ts` (`scripts/check-boundary.mjs:24-26,187`). Not a sandbox, no network isolation (`workflow.ts:1328`).
- **AB [V]:** the guest refuses `process.spawn` (`isolation-verify.ts:46`). Companion components are Node ESM bundles,
  "Node builtins only", one container each, non-root, read-only root, 128 PIDs, off unless
  `APPBOUNDRY_COMPANION_EXECUTION=1`; egress unfiltered unless the host is dedicated with
  `APPBOUNDRY_COMPANION_ISOLATION=1` (`docs/contracts/feltkit-deploy/COMPONENTS.md:20,74-93,147-148`). The companion image
  is `node:22-bookworm-slim` with only the companion bundle (`packages/appboundry-companion/Dockerfile:8-12`).
- **Missing:** [I] a companion is the wrong place: no git/pnpm/go toolchains, no writable workspace, and running
  untrusted test code next to an application's credentials would weaken the approval's meaning. What is needed is a
  **separate governed runner** outside AppBoundry (AW-owned or a dedicated execution service): its own host/VM per run,
  no credentials, egress denied or allow-listed, accepting only an approved plan digest and returning sealed
  `runtime-evidence`. Neither repository has one today [V: none found; AppBoundry's agent runs artifacts only,
  `docs/feltkit-deploy-readiness.md:14`].
- **Blocker?** Yes for any AppBoundry-hosted path that includes `observe`. Not for the read-only slice.

### 4. Model-provider credentials and governed outbound access — gap, not a blocker for the first slice
- **Exists (AW) [V]:** provider named explicitly, keys from `ANTHROPIC_API_KEY`/`OPENAI_API_KEY`
  (`agent/config.ts:2-15,37,50-63`); SDK adapters isolated per provider (`check-boundary.mjs:28-30`); credentials are
  references `env:NAME`, never values (`authority.ts:38-63`). No egress control: the SDK calls a fixed base URL from the
  process network (`agent/providers/anthropic.ts:20`).
- **Exists (AB) [V]:** `model@1`: the deployment binds provider/model/credential env with a required `allowedHosts`,
  every request re-checked, no redirects, generations recorded without content (`docs/artifact-runtime.md:286-333`);
  `network@1` operator grants per deployment, credential by reference (`feltkit-application-hosting.md:42`); no portal
  UI for secret values (`:51`; `COMPONENTS.md:95-101`).
- **Missing:** (AW) the investigator's loop is Node code driving SDKs; using `model@1` means re-expressing it as a guest
  action (a port) [I]. (AB/FK) companions get `ctx.model() → null` (`COMPONENTS.md:62`).
- **Blocker?** Not for a viewer (no model). For the investigator, yes, together with §2.

### 5. Evidence and artifact storage (immutable, digest-addressed) — gap
- **Exists (AW) [V]:** bodies stored under their SHA-256, write-temp-then-rename, read only through a record whose digest
  must match (`store.ts:150-171`); "assessments run to megabytes" (`store.ts:5`); versioned formats
  (`appworks.runtime-evidence`, `appworks.patch/1`, ... `workflow.ts:546,1376,1606`).
- **Exists (AB) [V]:** `services@1` files with a SHA-256 checksum verified on read
  (`packages/appboundry-host/src/services.ts:480-492`), default 1 MiB per file, raisable by the manifest (`:35,128,287`);
  request bodies capped at 4 MiB (`packages/appboundry-host/src/http.ts:35,93`); files have `remove` (`artifact-runtime.md:124`).
  Deployed artifacts themselves are immutable and content-addressed (`CONTRACT.md:123-126`).
- **Missing:** (AB) no immutable, caller-addressed blob store for application data; files are removable and limited by
  body size. [I] Graph documents may exceed 4 MiB; not measured (no stored workspace was available here).
- **Blocker?** For the workspace, yes. For the viewer, only if published graphs exceed the limits (measure first).

### 6. Multi-user authorization — gap
- **Exists (AW) [V]:** principal is the OS user `local:<user>` (`cli.ts:130`); `<home>/policy.json` principal → actions
  (`cli.ts:131-132`, `authority.ts:22-31`); an `Authority` port meant for an AuthBoundry deployment (`authority.ts:1-20`);
  approvals record `requestedBy`/`grantedBy` (`workflow.ts:771`). The web server refuses non-loopback hosts because it
  "has no network authentication boundary" (`server.ts:5-7,75-76`).
- **Exists (AB) [V]:** manifest roles, operator-issued sessions, browser cookie exchange, revocation on next request
  (`docs/production-operations.md:60-88`, `artifact-runtime.md:132-147,611-629`). Accounts/SSO refused
  (`feltkit-application-hosting.md:37`).
- **Missing:** (AW) no network-facing authentication at all. (AB) no accounts or SSO (`docs/identity-host-interface.md`).
- **Blocker?** Not for a small, operator-provisioned viewer (operator sessions suffice). Yes for approvals over the
  network: `grantedBy` must be an authenticated person, which AppWorks cannot yet establish off loopback.

### 7. Upgrade and rollback without losing history — partial on both sides
- **Exists (AW) [V]:** `flow_version 1` (`feltdb.flow:1`), destructive flow changes refused (`store.ts:61-70`);
  readers accept older graph formats (`packages/capability-graph/src/model.ts:10-12`). Planned but not done: versioned
  assessment digest with explicit migration (`docs/restart/m1-completion.md:98`). No backup/export command [V: none in `cli.ts`].
- **Exists (AB) [V]:** new artifact needs a greater version; rollback is redeploying an older artifact
  (`apps/cloud-portal/src/hosting-store.ts:2021`, `COMPONENTS.md:135-141`), tested on real Docker
  (`feltkit-application-hosting.md:29`); state contract refuses incompatible versions, migrations run in order
  (FK `docs/APPBOUNDRY.md:313-340`); `admin export`/`restore` with a whole-file SHA-256 (`production-operations.md:140-181`).
- **Missing:** (AW) a migration mechanism beyond "refuse destructive", and a workspace backup. (AB) rollback after a
  data migration restores code, not data; backups are full, unencrypted, unscheduled (`production-operations.md:243-245`).
- **Blocker?** No for the viewer (its data is a re-publishable copy). Yes before hosting authoritative history anywhere.

## Gaps by owner

**AppWorks (requirements for the plan below):**
- AW-1 Split the pure graph queries (`explain`, `summarize`, `diffGraphs`, `traceLines`) from `impact`, which reads the
  checkout: today `packages/capability-graph/src/query.ts:4-5` imports `node:crypto` and `readRepositoryFile` at module
  level, so a guest bundle would refuse it [V import; I bundling consequence].
- AW-2 A read-only publication format `appworks.graph-publication/1` (project, revision, graph artifact id, its digest,
  findings with review state). Source already exists: `project graph ... --json` (`cli.ts:61`) and
  `GET /api/projects/<id>/artifacts/<artifact>` (`server.ts:114-118`).
- AW-3 Measure graph body sizes against 4 MiB / per-file limits; define chunking only if needed.
- AW-4 (later, not slice 1) network authentication for approvals; workspace backup; the versioned-digest migration.

**AppBoundry gaps (block anything beyond a projection):** create-with-caller-id; uppercase/legacy collection names or a
mapping; multi-process access to one state; immutable application blob storage above 4 MiB; work longer than 15 min;
accounts/SSO; companion egress control on shared hosts; production gate and routing (operator decisions).

**FeltKit upstream candidates (not AppWorks requirements):** shared multi-process access mode; create-only insert with
a caller id; existing collection names or explicit rename migration; digest-bound approvals (FeltKit's are 24 h
agent-proposal reviews, FK `dist/runtime/approval-rules.js:38`, `docs/GENERATION.md:122`); `engines.node >=26` vs AppWorks Node 22 [V FK `package.json:12-13`,
`node -v` = v22.23.5]; dependency on `@appport/core`, `@appport/services`, `@appport/server` [V `npm view`], which the
workspace boundary forbids (`check-boundary.mjs:20-23,173`).

## Smallest credible vertical plan

**Slice 1: "AppWorks Graphs", a read-only viewer artifact.** Everything else stays where it is.

Stays outside AppBoundry, unchanged: the workspace (`@feltdb/core` state, `feltdb.flow`, workflow, leases, approvals,
CLI, loopback `serve`), artifact bodies, the investigator and its provider keys, and all process execution (git,
assessment, extraction runner, `observe`). The workspace remains the only authority; the viewer holds a published copy
that names the AppWorks artifact id and digest of everything it shows, so any copy can be checked against its source.

1. **Owner decision** on the producer. Options: (a) FeltKit as the viewer's build tool only, in its own directory or
   repository outside `packages/` with its own Node 26 toolchain, so `@appport/workspace` and `boundary:check` are
   untouched; (b) an independent `appboundry-guest/1` producer (AppBoundry shows one in Rust,
   `examples/independent-guest/README.md:1-20`). (a) is smaller [I]. This adds no dependency to the workspace and does
   not port it.
2. **AW-1, AW-3** (pure graph-query module; size measurement). No behavior change; existing suites must stay green.
3. **AW-2** publication format, produced read-only from the existing CLI/API. Nothing in the workspace writes to AppBoundry.
4. **Viewer artifact:** lowercase collections `graphs`, `findings`; the AppWorks id and digest as fields with a unique
   constraint (explicit design, not a replacement of AppWorks ids); one `publish` mutation (role `publisher`) that
   recomputes the digest in the guest and refuses a mismatch [I: needs a pure-JS SHA-256]; queries `summary`,
   `explain`, `trace`, `diff`, `findings` (role `viewer`). No actions, model, network, components or jobs.
5. **Run self-hosted first:** `appboundry run graphs.app --state <dir> --environment production` behind a TLS proxy;
   operator-issued sessions for viewers and one publisher (`docs/production-operations.md:43-88`). A publisher script on
   the AppWorks host posts to `/api/mutation/publish` with the session given by reference (`env:NAME`).
6. **Acceptance:** for one stored project (e.g. HedgeDoc or Memos), every viewer answer equals `appworks project graph
   <id> summary|explain|trace|diff --json`; a tampered publication is refused; restart, `admin export`/`restore`,
   upgrade to a higher artifact version and rollback keep or re-publish the data.
7. **Managed hosting only after** the AppBoundry operator pins a verified runtime and configures routing
   (`CONTRACT.md:162-165`, `hosting-api.ts:75`), via `feltkit deploy --target appboundry`.

**Not in slice 1, and the condition for each:** mutation of projects, approvals over the network (AW-4 plus AB
accounts/SSO); investigator on AppBoundry (§2, §4: action duration and a port to `model@1`); `observe` (§3: a separate
governed runner, never AppBoundry); hosting authoritative state (§1, §5, §7 AppBoundry store gaps).

## Not proposed (owner constraints)

No move of the workspace to FeltKit 0.6.7, no AppPort runtime dependency in the workspace, no change to approval
semantics, no generated ids in place of AppWorks ids, no second runtime or capability registry inside AppWorks, no rewrite.

## Commands run (read-only)

`npm view @feltdb/feltkit@0.6.7 version engines dependencies --json`; `npm pack @feltdb/feltkit@0.6.7 create-feltkit@0.6.7`
into a scratch directory; `node -v` (v22.23.5); `grep`/`sed` over both repositories. No build, test, deploy or
workspace command was run.
