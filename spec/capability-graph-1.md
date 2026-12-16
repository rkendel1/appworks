# Capability graph (`appworks.capability-graph/3`; reads `/1` and `/2`)

**Status:** Draft, owned by AppWorks. Reference implementation: `@appport/capability-graph` (private), `appworks-graph` CLI.
Findings input: `appworks.capability-findings/1` (§5). Neither format is part of the AppPort protocol.

## 1. Purpose

One durable representation of what an application does: its operations, the capabilities that are established among them,
and how they relate to functions, data, packages, authority, tests, contracts, adapters and AppPort publications, with the
evidence for every relationship and an explicit status for how it is known.

It answers, from its own records:

| Question | How |
|---|---|
| What does this application do? | `operation` nodes (every entry point the assessment found), with readiness, effect and classification |
| What are its independently usable capabilities? | `capability` nodes, which exist only where an extraction or a cited finding establishes one |
| Which depend on each other? | shared `reaches` targets (`explain` lists operations that share implementation) |
| What does each read, write, call, require? | `reads`/`writes`/`depends-on`/`guarded-by` edges, each with its evidence and status |
| Why do we believe it? | `explain <node>`: the evidence of the node and of each relationship, with source locations |
| What is still unknown? | `unknowns`: the assessment's, the extraction's open questions, and an agent's "I don't know" |
| What is the data, how is it related, what would a delete cascade to? | `data:table` nodes and `references` edges from a data model (§5d); `data [<table>]` |
| What did a source change affect? | `impact`: cited files whose digest changed → nodes, edges, operations, capabilities, findings |

## 2. What it is not

* **Not a database or registry.** It is an artifact: deterministic, content-addressed, immutable. Durable state (which graph
  is current for a project, its history) belongs in the workspace's FeltDB by reference, as assessments and extractions do.
  It is not a capability registry: AppPort owns capability identity, fulfillment, resolution and invocation.
* **Not verification.** It carries forward what its sources establish and nothing more. `scope` is always
  `{ grantsAuthority: false, verifiesBehavior: false, modifiesTarget: false }`.
* **Not a model's output.** No model is called while building it. Findings are data, checked before they enter.

## 3. Statuses

Every node and edge has one summary `status` and the list of evidence it rests on; the evidence keeps its own status.

| Status | Established by |
|---|---|
| `observed` | the source declares it (assessment `observed` evidence; an extraction artifact's own identity) |
| `inferred` | derived statically from observed evidence (assessment `inferred`, with its `basis`) |
| `dynamic` | seen while the application ran: executed during an approved test run (§5b); a `covered-by` edge whose test passed while executing the handler |
| `tested` | a recorded behavior **passed against the real application** (extraction verification records) |
| `agent` | a finding whose citations were checked against the pinned source (§5) |
| `unknown` | a question the sources leave open; a verification not run, inconclusive, or run against a stub |
| `contradictory` | sources disagree (a failed behavior; a finding that conflicts with a complete static reading); all sides kept |

The summary takes the strongest support (`tested` > `dynamic` > `observed` > `inferred` > `agent` > `unknown`), except that
any contradiction makes it `contradictory`. An `agent` finding therefore never upgrades or downgrades a deterministic fact: it
is added to its evidence. Repetition by more agents is not corroboration.

## 4. The artifact

```
{
  "format": "appworks.capability-graph/3",
  "graph": { "createdAt" },                                    volatile, excluded from the digest
  "tool": { "name", "version" },
  "application": { "name", "repository"?, "revision"? },
  "sources": [ { "kind": "assessment"|"extraction"|"findings"|"runtime"|"program"|"data-model", "format", "digest", "name"?, "producer"? } ],
  "files": { "<path>": "sha256:<hex>" | "missing" },          every file any evidence cites, at the revision
  "nodes": [ { "id", "kind", "label", "status", "evidence": [ref], "attributes" } ],
  "edges": [ { "id", "kind", "layer", "from", "to", "status", "evidence": [ref], "attributes" } ],
  "evidence": [ { "id", "status", "kind", "statement", "location"?, "subject"?, "basis"?, "source" } ],
  "unknowns": [ { "subject": nodeId, "evidence": ref } ],
  "findings": { "accepted": [Finding & { producer }], "rejected": [{id, reasons}], "uncertain": [{id, reasons}],
                "carried": [id], "stale": [{id, reasons}], "contradictory": [id], "reviews": [FindingReview],
                "citations": { "<finding id>": [CitationResolution] } },
  "previous"?: "sha256:…",                                     the graph this one supersedes
  "scope": { "grantsAuthority": false, "verifiesBehavior": false, "modifiesTarget": false },
  "digest": "sha256:…"                                          digestOf (RFC 8785, sha256) without digest and graph
}
```

Node ids are `<kind>:<key>`; edge ids are `<kind>:<from>-><to>`. All lists are sorted by id. The graph is self-contained:
the evidence it cites is embedded (with inferred evidence's basis, transitively), so it can be explained without its inputs.

**Node kinds:** `application`, `operation` (an assessment candidate: an RPC, HTTP binding or route), `capability`, `function`,
`data-access` (code that issues SQL; tables unknown to static reading), `data` (`data:table:<name>`: a table, from a data
model, a program's queries or a finding; `data:system:<engine>`: a database engine a data model shows),
`package`, `authority` (denial site, policy reference, or requirement), `test`, `contract`, `adapter`, `publication`.

**Edge kinds:** `exposes`, `reaches` (static call graph, operation → function, `depth`), `calls` (function → function, with
every call `site`: line, path, `dispatch` direct|interface, `nested` in a branch/loop/closure), `reads`, `writes`, `accesses`, `depends-on`, `guarded-by`,
`covered-by`, `realized-as` (operation → capability), `conforms-to`, `adapted-by`, `published-as`, `references` (data → data: a
declared foreign key or ORM relation), `stored-in` (table → system).

**Three layers, never merged.** Every edge has a `layer`. `reaches`, `calls` and `depends-on` are `call-graph`: implementation evidence. A
function being reachable from an operation, or a package being imported, does not make it a business capability or even a
direct dependency of one. Every other edge is `capability`: what the operation exposes, reads, writes, is guarded by, is covered
by, and realizes, except `references` and `stored-in`, which are `data`: the structure of the data as its schema declares it
(§5d), which says nothing about who may read, change or own a row. Queries count call-graph edges separately and show them as
evidence, not as relationships. On Memos at e0ce856 the call-graph layer has 7,767 edges and the capability layer 2,174.

**Format versions.** `/2` added path-aware citations (§5a). `/3` adds the data layer (§5d): the `data-model` source,
structured `data:table` and `data:system` nodes, `references` and `stored-in` edges, and `effects`/`via` on program
`reads`/`writes` edges. A `/1` or `/2` graph is still read (as `previous`, by queries and by the workspace); it simply has no
data layer, and its findings are re-validated under the current rules, never copied.

**An operation is not a capability.** Built from an assessment alone, a graph has operations and no capabilities. An extraction
adds one `capability` with `realized-as`, `conforms-to`, `adapted-by`, `published-as` and `guarded-by` edges whose status comes
from the extraction's verification records for that relationship (`integration.real-operation` → `realized-as`; `contract.*`,
`errors.*` → `conforms-to`; `integration.fulfillment-claim|discoverable|declaration-fails-closed` → `published-as`;
`authorization.*` → `guarded-by`). An extraction must be of the same revision and made from the same assessment digest, or
the build is refused.

## 5. Findings (`appworks.capability-findings/1`)

The only way an agent's (or a person's) understanding enters the graph.

```
{ "format": "appworks.capability-findings/1", "revision": "<sha>", "producer": { "kind": "agent"|"person", "name", "model"? },
  "findings": [
    { "id", "kind": "relationship", "subject": nodeId, "relation": EdgeKind, "object": nodeId | { "kind", "key", "label" }, "statement", "citations": [Citation] },
    { "id", "kind": "classification", "subject": nodeId, "classification": "business-capability"|"transport-wrapper"|"infrastructure"|"internal", "statement", "citations" },
    { "id", "kind": "unknown", "subject": nodeId, "question", "statement", "citations" } ] }
Citation = { "path", "line", "quote" }
```

A finding is **accepted** only if every rule holds; otherwise it is listed in `findings.rejected` with every reason:

1. `revision` equals the graph's revision;
2. at least one citation, and for each: the path resolves inside the checkout without following a link, the line exists, and
   the line contains the quote (at least 3 characters);
3. the subject (and a string object) is an existing node;
4. the id is unique.

An accepted relationship has status `agent`. It becomes `contradictory` when it conflicts with a **complete** static reading
(the operation's call graph is within limits and has no unresolved calls): a `writes` on an operation whose effect is
`observation`, or a `reaches` to a function the complete call graph does not reach. With unresolved calls, the static reading
cannot rule the finding out and it stays `agent`. A classification that disagrees with an earlier one is `contradictory`. An
`unknown` finding is recorded as an unknown: "I don't know" is a first-class answer.

Accepted findings keep their `producer`. Contradicted findings stay accepted (both sides are kept) and are listed in
`findings.contradictory`, so a contradiction is never hidden by summarizing.

**Reviews.** A person's judgement of a finding is a `FindingReview` `{ finding, verdict: "accepted"|"rejected", by, at, note? }`,
passed to the build (the workspace keeps reviews as `finding-review` decisions). The latest review of a finding holds. A finding
whose latest review is `rejected` is not applied; it is listed in `rejected` with "rejected in review by <who> at <when>: <note>".
An accepted review does not raise a finding's status: a person's agreement is recorded, not promoted to an observation. The
reviews the build applied are kept in `findings.reviews`.

## 5a. Path-aware citations (format `/2`)

A citation that quotes the source correctly is not yet evidence for a claim about an operation: it must sit where the claim
needs it. Every citation of an accepted or uncertain finding is resolved and kept in `findings.citations`:

```
CitationResolution = { path, line, quote, revision, fileDigest, function?, range?, relation, hops?, paths?, note? }
```

`function` is the innermost declared function containing the line. `relation` places it relative to the subject operation:

| relation | meaning |
|---|---|
| `handler` | in the operation's handler |
| `direct` / `transitive` | reached from the handler through unconditional calls by name (1 hop / more) |
| `conditional` | every shortest path passes a call inside a branch, loop or closure: it may not run for a given request |
| `dispatch` | every shortest path passes an interface call that may dispatch to this implementation among others |
| `uncertain` | no resolved path, but the static call graph cannot rule one out (below) |
| `unreached` | no resolved path, and nothing unresolved on the operation's path could reach it |
| `test` | a test file: evidence of coverage, never of the operation's own reads, writes or guards |
| `outside-function` | in no declared function (a declaration, a policy table, configuration) |
| `no-call-graph` / `not-applicable` | no call graph for the language / the subject is not an operation |

`hops` shows up to three of the shortest paths (each hop with its call line, dispatch and nesting); `paths` counts them (up to
50). Paths are shortest paths: a longer unconditional route behind a shorter conditional one is reported as `conditional`, which
errs towards "may not run". None of these says code executes for a request; runtime evidence (§5b) says what ran.

**The call graph the check walks.** `calls` edges come from every resolved call site in every function an operation reaches. The
assessment artifact records a call link only the first time an operation's walk meets a callee, so `locateCallSites(assessment,
checkout)` re-runs the assessment's own scanner with its recorded configuration (`assessRepositoryWithCallSites`) and uses what
it returns — every resolved site, every unresolved site, every declared function — **only if the re-run reproduces the
assessment's digest**. Scanner 1's artifact is unchanged byte for byte. The build input `callSites` names the assessment digest
it was located for and is refused for another. `project map` and `appworks-graph build` locate them unless told not to
(`--no-call-sites`; the workspace reports `CALL_SITES_NOT_LOCATED` if the re-run disagrees). Functions no operation reaches
become `function` nodes (`reachedByAnOperation: false`, an observed declaration), so a citation in one is placed, not lost.

**`uncertain` versus `unreached`.** A function no resolved path reaches is `uncertain` when (a) an unresolved call site on the
path names it (`notifier.Notify` → `Mailer.Notify`), (b) a reached function names it as a value and the path has unresolved
calls (a call through a function value), (c) the operation's call graph was truncated, or (d) the graph was built without the
located sites (or, for a line in no known function, without the declarations). Otherwise it is `unreached`. A function reached
only through a function value that is never named on the path, or through reflection, would still be called unreached: the
known residual risk of a static reading.

**Rules, per claim** (in addition to §5's):

* an `unreached` citation refuses the finding — the claim said that line supports it; an `uncertain` one makes it uncertain;
* `reads`/`writes` `data:table:T`: some cited line names `T` and lies in an on-path function (`handler`, `direct`, `transitive`,
  `conditional`, `dispatch`) whose body shows a read (SELECT/FROM/JOIN or a query-builder read) or a write (INSERT/UPDATE/
  DELETE/… or a builder write) respectively; test lines do not count;
* `guarded-by`: a cited line on the path, or in a policy declaration outside functions, shows an authorization decision or
  names the operation;
* `covered-by`: a test-file line naming the operation;
* `classification`: a line in the handler, or a declaration line naming the operation;
* `reaches`/`calls`: the object function is on the path;
* `unknown` findings assert nothing that depends on the path: their citations need only hold.

An **uncertain** finding is not applied. It is recorded as unknown evidence (`finding:<id>`, kind `finding:<kind>:uncertain`) on
its subject and listed in `findings.uncertain` with its reasons: the question is kept, the claim is not. An accepted
relationship whose best citation is `conditional` or `dispatch` gets edge attribute `path: ["conditional"|"dispatch"]`.

On Memos at e0ce856 the live investigator's `reads.user.table` cites `reaction_service.go:171`, in `convertReactionFromStore`,
which only UpsertMemoReaction reaches; none of the 81 unresolved call sites on ListMemoReactions' path names it, so the finding
is refused. The corrected citation `memo_service_converter.go:186` (`convertReactionsFromStoreWithCreators`, `direct`) with
`store/db/sqlite/user.go:223` (`DB.ListUsers`, `dispatch`) is accepted. All five manually adjudicated findings pass.


### 5a.1 Declared inputs, declarations and runtime contradictions (M2)

- **Declared inputs.** An operation built from an assessment candidate whose request message was resolved carries
  `inputs: {message, fields: [{name, jsonName?, type, behaviors?}]}`. `declaredInputs(graph, repo, op)` gives each field
  the first line of a function on the operation's path (the handler and every reached function) that names it:
  `page_size`, `pageSize`, `PageSize`, `GetPageSize`. A name is not data flow. But a field that no function on the path
  names is not read by the operation's code as the call graph has it; unresolved calls may still read it. On Memos
  e0ce856, `ListMemoReactions` names neither `page_size` nor `page_token`, and `ListMemos` does not name `show_deleted`.
  Both proto comments say "currently ignored".
- **Declarations alone.** A relationship (other than `guarded-by` and `covered-by`) whose citations are only
  declarations outside any function (a request field, a schema, a constant), with none on the path, is **uncertain**. A
  declaration shows what exists, not what the operation does.
- **Runtime contradiction.** A `covered-by` claim is **rejected** when its test ran in an approved run (`lastRun`) and
  no run of it passed while executing the operation's handler.
- **Behaviour.** Runtime evidence may carry each test's quoted assertions (`expects`) and the runner's per-test results
  (`assertions`). A passing test's quoted assertions become `runtime.assertions-held`; a failed assertion becomes
  `runtime.assertion-failed`. Only what a test asserts is evidence of behaviour; coverage is not. Runs of AppWorks probes
  (`origin: "probe"`, test files AppWorks wrote and the approval covered) are recorded as `runtime.probe-run.*`. They
  never become `covered-by` or test nodes.
- **Probes and state.** A probe is a new test file, its full text and digest in the plan, written into the observation
  clone only. TypeScript probes are jest or vitest files whose literal tests request or call the handler. Go probes
  (`go-probes.ts`) are new `_test.go` files in a directory that already holds Go files. Each takes that package's clause
  (or `p_test`), calls the handler's method by name, and runs each `func TestX(t *testing.T)` with the same `go test`
  argv as the application's tests. Nothing else about Go testing is added. A probe prints what it observes as
  `APPWORKS-STATE {"label", "change"}` lines, which become the run's `stateChanges`. For Go they are read from the
  `Output` of `go test -json` events. A Go run that ran no test carries go's reason as its note: modules or imports did
  not resolve (`[setup failed]`), or the package did not compile (`[build failed]`). Neither counts as a test failure.

## 5b. Runtime evidence (`appworks.runtime-evidence/1`)

What an approved test run executed, joined to the graph as `dynamic` evidence. Running application code is never implicit:

1. **Plan** (`appworks.observation-plan/1`, digest-identified): the operation, its handler, the graph's tests linked to it, and
   for each the exact argv (`go test ./<pkg> -run ^Name$ -count=1 -json -covermode=set -coverpkg=./... -coverprofile=…`); the
   whole environment (`PATH` and Go switches; `HOME`/`TMPDIR` an empty directory of the run; `GOPROXY=off`; the host's module and
   build caches named by path); the isolation statement; per-test timeout and output limit; the graph and assessment digests.
2. **Approval**: `run-tests` of exactly the plan's digest. The approval description shows every command and variable.
3. **Run**: a fresh clone of the pinned revision (removed afterwards; the pinned checkout's tree hash is re-checked by the next
   step), one process per test, no inherited variable. Not a sandbox: AppWorks does not isolate the tests' network or user.
4. **Record**: per test, start time, duration, exit code or signal, the test's own `go test -json` verdict, the outcome
   (`passed` only for verdict pass and exit 0; `failed`, `skipped`, `not-run` — exit 0 with no verdict —, `timed-out`,
   `incomplete`), the executed blocks of its cover profile (repository-relative, the profile's digest), the output's digest
   and tail. Failed and incomplete runs are kept. The artifact names its plan, approval, revision, graph and assessment, and
   `scope` says it proves neither semantics, authorization correctness nor production behavior.

**In the graph** (`BuildInput.runtime`; refused if not intact, of another revision, or planned from another assessment):

* each run is `dynamic` evidence on its `test` node (`lastRun`);
* each function containing an executed block gets that evidence and `executedBy` (its status becomes `dynamic`: it ran);
* the operation's `covered-by` edge to the test rests on it (`dynamic`, `exercised: true`) **only if the test passed and executed
  the handler**; otherwise the run opens an unknown on the operation ("does not establish that a passing test exercises …");
* `reaches` edges get `executedDuring` as an attribute, **not** as support: a reached function that ran during a test may have
  run for setup, not for the request, and one that did not run is not thereby unreachable;
* citation resolutions carry `executedBy`, so `trace` shows, per claim: the cited line, its place on the path, and whether
  that code ran in an approved run.

`traceLines(graph, operation)` (`project graph <id> trace <operation>`) answers "why": findings with their producer, citations
placed on the path and their execution, the tests and how their approved runs went, per-run counts of reached functions
executed and not, and the open unknowns.

On Memos at e0ce856 (`extractions/memos-reactions/observations/`), the five tests linked to ListMemoReactions passed and executed
the handler. 45 of 56 statically reached functions ran in at least one; the 11 that never ran include the mysql and postgres
implementations reached by interface dispatch (the tests use sqlite): the static call graph's over-approximation, made visible.

## 5c. TypeScript programs (`appworks.ts-program/1`, `analyzeTypeScript`)

Scanner 2 reads HTTP routes in JavaScript and TypeScript, with nothing behind the handler. When an assessment's handlers are
TypeScript, `map` also reads the checkout's TypeScript program (`@appport/assessment` `analyzeTypeScript`, deterministic and
token-based: no type checker, no build, nothing executed) and the graph records its digest as a `program` source. The program
gives:

| Fact | How it is read | In the graph |
|---|---|---|
| functions | classes' methods (from their first decorator to the closing brace), functions, `const f = () => {}` | `function` nodes with ranges (`ts.function`, observed) |
| calls | `this.m()`; `this.f.m()` by `f`'s declared type (field or constructor parameter); `X.m()` by class; `f()` by file or import (re-exports followed); an interface or abstract method dispatches to every implementing or extending class; a call inside an arrow function or function expression is nested | `calls` edges with sites (`direct`/`interface`, `nested`), inferred |
| framework calls | `@UseGuards(G)` and `@UseInterceptors(I)` on the controller or the method, and `APP_GUARD` providers, as calls from the handler to `G.canActivate` / `I.intercept` at the decorator line | `calls` with `interface` dispatch |
| reachability | breadth-first search over the resolved calls from the handler | `reaches` with depth; `unresolvedCalls`, `unresolvedCallSitesLocated`, `reachabilityComplete` on the operation |
| unresolved calls | a call it cannot resolve **whose name is the name of a program function**: any other name cannot run program code except through a function passed to it, which §5a's function-value check covers | `unresolvedCallSites` on functions |
| tables | a module-level string constant (or a string) passed to a call whose result is queried with a Knex-style chain; read or write from the chain's methods | `reads`/`writes` to `data:table:<name>`, inferred; the data node's `names` lists the constants (`TableAlias`) |
| routes | `RouterModule.register` prefixes for modules declaring the controller, `@Controller` and the method decorator | `route` on the operation |
| guards and requirements | the decorators above, and method decorators whose names speak of permissions, roles or scopes (`@RequirePermission(...)`) | `guarded-by` to `authority:guard:<G>` / `authority:requirement:<D>(<arg>)`, observed as declared |
| tests | `it`/`test` blocks under `describe`: a test that calls the handler through a variable typed as the controller, or requests the route's path (string or template whose expressions are module constants) with the route's method | `test` nodes and `covered-by`, inferred |

§5a applies unchanged: the path engine needs function ranges, `calls` with sites, the handler, and the unresolved counts.
Two rules take TypeScript into account: a line names a table if it names the table **or one of its constants**, and a test
line exercises an HTTP operation if it names the operation or its handler, or requests the route (its method and last
literal segment). An operation has a call graph only if its handler is Go or the program read its route; any other
operation's citations are `no-call-graph`, never `unreached`.

Runtime evidence (§5b) for TypeScript: the plan installs the locked dependencies offline from a named pnpm store without
install scripts, builds the workspace packages the tests' package depends on (the repository's own build scripts, listed in
the plan), then runs each test alone with jest (`-t` its full name; only literally named tests can be selected), with
Istanbul statement coverage and jest's `--json` result as the verdict.

On HedgeDoc 2 at 389206f (`docs/restart/evidence/hedgedoc/`): 919 files, 1,216 functions, 85 routes, 15 tables, 364 tests linked to
operations.

### tRPC, Drizzle and vitest (`appworks-ts-program@3`)

A tRPC application's procedures are not HTTP routes the assessment reads: scanner 2 finds no candidate for them. The program
analysis finds them, and the graph adds each as an operation of its own, `operation:trpc.<key path>` (`origin: "program"`,
`readiness: "not-assessed"`, `effect: "unknown"`, an `exposes` edge from the application and `ts.trpc-procedure` evidence,
observed, at the procedure's key). It is not added when the assessment already has an operation with that id or with the same
handler (that operation gets the procedure's facts instead), so nothing is counted twice. `map` reads the program when an
assessment's handler is TypeScript or when a package.json of the repository depends on `@trpc/server`.

| Fact | How it is read | In the graph |
|---|---|---|
| procedures | `key: <chain>.query|mutation|subscription(handler)` entries of `router({…})` consts (`t.router`, `createTRPCRouter`); a key whose value is another router const mounts it; the key path from the root routers (those no router mounts) is the procedure's id | an operation with `procedure: { id, type, router, base, input, inputReads, ctx }`; the handler `reaches` edge (`link: "trpc-procedure"`) |
| inline functions | the handler (named `<router>.<key>`, e.g. `highlightsAppRouter.delete`), and middlewares written inline (`<owner>.<name>` for a named function expression, `<owner>.use#n`, `<factory>.returned`, or the const holding it) are functions of their own; their calls are not the enclosing function's | `function` nodes with ranges |
| middleware chain | from the base (`t.procedure`), through consts and program functions that build procedures (their `return`), each `.use(m)` in the order tRPC runs it. `m` is an inline function, a program function, a const holding `….create(fn)` / `t.middleware(fn)`, or a factory call whose `return` is one | each middleware is a `calls` edge from the handler (`interface` dispatch: tRPC makes the call, so its body is on the path) and `guarded-by` to `authority:middleware:<function>` (`form: "middleware"`, `order`, `decides`); a program function the chain was built through, with its arguments, is `authority:requirement:createScopedAuthedProcedure("highlights")` |
| input | `.input(schema)`: the schema as written, and its field names when it is a `z.object({…})` literal of the program (directly or through a const); `input.x` reads in the handler | `procedure.input`, `procedure.inputReads` (for a later check of declared inputs against what the handler reads) |
| context | `opts.next({ ctx: { member: new Class(…), record } })` in a middleware: a service, or a value (a loaded record) | `procedure.ctx`; `ctx.member.m()` / `opts.ctx.member.m()` in a later middleware or the handler resolves to `Class.m` |
| Drizzle tables | `const t = sqliteTable("name", …)` (`pgTable`, `mysqlTable`); `.insert(t)`, `.update(t)`, `.delete(t)` write; `.from(t)`, a join on `t`, `.query.t.findFirst|findMany()` read; on any receiver (`db`, `ctx.db`, `tx` in a transaction callback, `this.db`) | `reads`/`writes` to `data:table:<name>`; the data node's `names` lists the const |
| vitest tests | `test<Context>("name", …)` / `it<…>` (the type argument skipped); a call `caller.router.procedure(…)` on a root named like a caller or api, directly (`apiCallers[0].highlights.delete(…)`) or through `const` aliases (`const api = apiCallers[0].highlights; api.delete(…)`), matched by the longest key path it ends with | `covered-by` with `ts.test-request` evidence; `expects` kept |

Two framework calls are not unresolved: `opts.next()` in a middleware (tRPC's continuation), and a Drizzle query method
called with a table const (`db.delete(highlights)`). A keyword used as a member name (`this.service.delete(…)`) is now a call
(`appworks-ts-program@2` skipped it); on a call's result (`knex(T).where(…).delete()`) it is still a query builder's.

Limitations: what a middleware decides (authentication, an API-key scope, a rate limit, tracing) is not judged — every
middleware is a `guarded-by` relationship, and which of them is an authorization decision is a finding's to say; `mergeRouters`,
routers built inside functions, procedures held in other consts, and callers named otherwise are not read; a context member
set from anything but `new Class(…)` (a factory's result) does not resolve calls; Drizzle `sql` templates, `db.run`, aliased
tables and tables passed through variables are not read; a table whose relational-query key no import names is matched by the
const's name across the program only when that name is unique.

Runtime evidence for a vitest package (§5b): the plan runs `node <vitest.mjs> run <file> -t <pattern> --coverage.enabled
--coverage.provider=v8|istanbul --coverage.reporter=json --coverage.reportsDirectory={coverdir} --coverage.allowExternal
--coverage.reportOnFailure --reporter=json --reporter=default --outputFile.json={result}` in the package's directory (the default reporter is there because with the
JSON reporter alone vitest prints nothing a test logs, and a probe's `APPWORKS-STATE` lines are logged: Karakeep's first cascade
run passed with no state recorded for that reason) (vitest from the package's node_modules, or the root's with
the hoisted linker). The pattern accepts vitest's ` > ` and older space-joined full names. The coverage provider is the one the
lockfile lets the package resolve, v8 preferred (istanbul rewrites each module before it runs, and that rewrite breaks
`vi.hoisted` in a helper module: every Karakeep suite failed to parse under it); when it holds none (Karakeep at 27bf814 holds neither), the plan adds a
step, `add-coverage-provider`, that adds `@vitest/coverage-v8` at the locked vitest's version to the package in the clone
only, offline from the same store (the store must hold it), and says so in its isolation. vitest's JSON reporter writes jest's
result shape, so the verdict, the per-test assertions and a suite that failed to load are read as for jest, and its
`coverage-final.json` with the Istanbul reader. A `packageManager` pin of another version of the plan's pnpm major is run by
the plan's pnpm without switching versions (pnpm 11: `--pm-on-fail=warn`; earlier: `--config.manage-package-manager-versions=false`),
which the plan's isolation states; a pin of another major or another package manager is refused. The pin is read from
`packageManager` or, failing that, `devEngines.packageManager` (an object or a list; pnpm 11 enforces it, and HedgeDoc pins
there); a pin that cannot be read is refused rather than ignored. The pnpm's own version is
asked outside the repository, where the pin does not make it switch.

On Karakeep at 27bf814 (analysis only, nothing run): 653 files, 1,816 functions, 149 procedures (94 mutations, 55 queries), all
with handlers, 1,167 middleware guards (every `.use` resolved to a function), 33 tables (3 of them Knex-style false positives in
cheerio code no procedure reaches), 414 tests calling procedures, 118 procedures covered. No procedure has complete
reachability: the rate-limit middleware every authed procedure runs calls `client.checkRateLimit` on a value the analysis does
not type.

## 5d. Data model (`appworks.data-model/1`, format `/3`)

`map` reads the pinned checkout's data model (`@appport/assessment` `analyzeDataModel(checkout, { apply: true })`, spec
`data-model-1.md`): DDL, Drizzle schema code and Knex migration code, and the schema the repository's own SQLite SQL
migrations produce when applied to an empty in-memory database (only SQL text is executed, in `:memory:`; no application code
runs). The graph records it as a `data-model` source with its digest, and digests every one of its source files into `files`.

| Fact | In the graph |
|---|---|
| a table, in each schema that declares it | **one** `data:table:<name>` node per table name. Each schema's declaration is kept whole in `attributes.schemas[]` (`schema`, `kind`, `dialect`, `declaredBy`, `declaredAt`, `fields`, `primaryKey`, `uniques`, `indexes`, `checks`, `applied`); the node also has `declaredBy`, `declaredAt`, `engines`, `fieldNames`, `appliedSchema` (`differs` if any schema differs, else `matches` if any matches, else `unknown`). Evidence: `data.table-declared` (observed, at the declaration) per schema, and `data.table-changed` for each other file the declaration cites (an ALTER, a rebuilt table, an index) |
| declared vs applied | agreement is `data.applied-matches` (observed); each difference is `data.applied-differs`, **contradictory**, citing the declared line and the migration line that produced the applied column, so the node is `contradictory` with both declarations kept; an applied schema that is unknown for every schema of the table is an unknown of the node |
| a foreign key | a `references` edge (layer `data`) per pair of tables, status observed (`contradictory` if a declared key is absent from the applied schema). `attributes.foreignKeys[]`: one per column list, `{id, columns, refColumns, onDelete, onUpdate, declaredBy, enforced, declarations[]}`, each declaration with its schema, dialect, written actions, `enforced`, `enforcementBasis`, `enforcementSites`, `applied`, `declaredAt`. An omitted action is `no action`. When the pair has one key, `columns`, `refColumns`, `onDelete`, `onUpdate` are also on the edge; `declaredBy` lists every source, `enforced` is the keys' common value or `mixed` |
| enforcement | `enforced` is `database`, `not-enforced` or `unknown` per declaration, from the data model's connection sites; its basis is `data.fk-enforcement` evidence at the connection line that decides it (`unknown` status when unknown, and an unknown of the referencing table). A key declared for several engines can differ by engine (Memos: SQLite `not-enforced`, Postgres and MySQL `unknown`, since only SQLite enforcement is read): `mixed` |
| an ORM relation | `one(T, { fields, references })` becomes a `references` entry in `ormRelations[]` with `declaredBy: "orm-relation"`, `enforced: "application-or-orm"`; never a foreign key. An edge with only ORM relations has `foreignKeys: []`. A relation written on the referenced side of a one-to-one (`one(T, { fields: [this.id], references: [T.id] })` where T's key references this table) is listed, `inverse: true`, on that key's edge rather than creating a reverse reference. `many` and a `one` without fields name no columns and are not read |
| a system | `data:system:<engine>` for each dialect a schema is written for (`sqlite`, `postgres`, `mysql`) and each engine a connection site opens, with `schemas` and `connections`. `stored-in` (table → system, layer `data`) only from a schema of that dialect that declares the table, citing the declaration; when the schemas declare it for several engines, `alternatives` says which is configuration. A Knex schema's engine is chosen at run time: no `stored-in`. Queues, object stores and search indexes are not in the data model, so not here |

**Identities.** A table is `data:table:<name>`; a field is that node and the field's name; a foreign key is
`fk:<table>(<columns>)-><table>(<columns>)`. The evidence for a table, foreign key or ORM relation is keyed by what is declared
(schema, tables, columns or relation name), never by file line, so a declaration that only moves keeps its identity and a
successor graph shows only its location changed. A second declaration of the same thing in one schema gets its location in
its identity rather than replacing the first.

**Operations meet the same nodes.** Program `reads`/`writes` edges (§5c) point at the SQL table name (a Drizzle const's
table, a Knex constant's value); the node's `names` lists the code's names (`users` for `user`). Each such edge now has
`effects` (`read`, `insert`, `update`, `delete`, `unknown`, from the query chain's methods) and `via`: every access, with the
function, its depth from the handler (0 = in the handler), the effect and the line. Go `data-access` edges get `effects` from
their statement keywords.

**Which rows: record-level effects.** A `via` entry also says which rows its query touches, as written (never reduced to
"writes → table"):

- `filter`: `{ status: "none" }`: no filter, every row of the table (an insert has no `filter`); `{ status: "not-read",
  reason }`: the query continues where the reader did not follow it (a builder kept in a variable, passed on), so whether it
  is filtered is unknown; `{ status: "read", all, any?, unresolved, passedIn? }`: `all` conditions hold for every touched
  row, each `any` entry is one OR (alternatives, each a list of conditions), `unresolved` the parts not read (raw `sql`, a
  hole, a slice passed to a function that may add conditions). With anything unresolved, the touched rows may be more or
  fewer than the conditions say. A condition is `{ column, op, value?, when? }`: the column as the code names it (constants
  and enums resolved), the operator, the value's expression, and `when` for a condition that applies only under a runtime
  condition (`color ? eq(…) : undefined`, a fragment appended to a Go WHERE slice).
- `joins` (table, kind, `on` conditions), `sets` (the columns an insert or update sets), and `transaction` when the code
  says the query runs in one: `callback` (inside a `.transaction(…)` callback, its line), `handle` (on a handle passed in,
  by its name: `tx`, `trx`), `opened-here` (Go: the function calls `BeginTx`). By name and shape, not by the driver: a
  `transaction` is what the code says, and its absence is not proof of none.
- Each value of kind `expression` or `placeholder` has `sources`: where it comes from, followed back through the
  operation's resolved calls (argument by position, a field path kept: `highlight.id` ← `ctx.highlight` + `.id`):
  `principal` (rooted at `ctx.user`, `this.ctx.user`, or a parameter a user-injecting decorator fills; `rule` says which,
  `setBy` the middleware that put `user` on the context), `input` (a tRPC handler's or middleware's `input`, a
  `@Param`/`@Body`/`@Query` parameter), `context` (a context member a middleware set, `setBy`; a parameter another
  decorator fills), `derived` (a call's result over traced arguments, `from`), `literal`, or `unresolved`. Every source has
  `through`, the steps from the query outwards. **A source is a reading of names, not a check**: `principal` means the value
  is the context's user as the code names it, not that authentication put the right user there, and a condition on a
  `userId` column with a principal source is a filter, not an authorization guarantee. A filter a caller builds and passes
  in (`findPage(and(…))`) is read from each caller's argument (`passedIn`).
- **Go**: each SQL literal the assessment cites is rebuilt (`go-sql`): concatenated literals, code between them as holes
  (`"… WHERE id IN " + clause` → `id in clause`), `fmt.Sprintf` verbs as holes, a WHERE built from a slice
  (`strings.Join(where, " AND ")`) read from the slice's literal fragments in the same function (each appended one with
  `when`; the slice passed to another function is unresolved), the arguments bound to placeholders when the call lists
  them. A statement whose table is named gets a `reads`/`writes` edge to `data:table:<name>`, resting on `go.table-access`
  evidence (`inferred`, its basis the observed literal), with `statement` and `method` on the `via` entry. Go values are not
  traced across calls: a placeholder's source is its argument expression, `unresolved`. The per-file `data-access` edges
  stay.

**Never ownership.** No edge, node or attribute is derived from a column or table name (`userId`, `owner_id`), and a foreign
key to `user` is a reference, nothing more (design principle 4).

**Queries.** `dataOverview` / `project graph <id> data`: tables with field counts, their foreign keys (ON DELETE,
enforcement), drift, and how many operations read and write each. `dataTable` / `project graph <id> data <table>` (the
table's name, or a code name in `names`): each schema's declaration; what it references and what references it (with ON
DELETE and enforcement); which operations read and write it, directly in the handler or via which function; a **static
cascade prediction**, labelled as one: for each key that references the table, recursively, CASCADE deletes (and continues),
SET NULL / SET DEFAULT update, RESTRICT / NO ACTION refuse, each step with its enforcement (`database`, `not-enforced` → only
if the application does it, `unknown` with its basis), cycles stopped; and which operations can delete its rows: `writes`
edges whose effects include `delete`, those whose effect is not recorded, operations that delete a table whose deletion
cascades here by declaration (a prediction), and, for Go, `data-access` files named like the table whose DELETE statements
an operation reaches (a hint, kept beside the `writes` edges the Go statements now give).

**Effects queries** (`effects.ts`; `appworks-graph effects <graph> <question>`, `project graph <id> effects <question>`),
answered from the `via` entries and `references` edges, nothing re-read. Every answer lists what it does not establish.
- `operation <id>`: what the operation creates, changes, deletes and reads, each with its filter, value sources, set columns
  and transaction; not established: unresolved calls (their effects are not seen), SQL files reached with no table read,
  writes whose filter is not fully read.
- `modifiers <table>`: operations with `writes` to the table and their effects; not established: operations reaching
  unresolved calls (they may modify it), and Go operations writing SQL in a file named like the table whose table was not read.
- `ownership`: per operation with update/delete writes, each write's relation to the principal: `principal-filter` (a
  condition, unconditional, whose every source is the principal as named), `conditional-principal-filter` (under a runtime
  `when`, inside an OR, the principal on some call paths only or through a call over it, or in a filter a caller passes in),
  `no-principal-filter` (every value's source is established and none is the principal: an id the middleware loaded, the
  request input), `unknown` (a value not traced, a filter not fully read). **An untraced value is never read as "not the
  principal"**: Go values are untraced, so every Memos write is `unknown`. The guard/denial sites are listed beside it. A
  principal filter is a filter, not an authorization guarantee; its absence is not a vulnerability (Karakeep loads the
  record in an ownership middleware and filters by its id).
- `user-deletes [<user-table>]`: deletes filtered by the principal; deletes on a column referencing the user table whose
  value is not traced to the principal; deletes of the user table; other deletes of tables referencing it, with their
  `ownership` kind; not established: deletes whose binding is unknown, and rows a declared cascade removes (see `data`).
- `column <table> <column>`: accesses whose filter, join or set columns name it (by name, `owner_id` = `ownerId`; aliases are
  not resolved), and foreign keys on either side; accesses of the table not fully read "may use" it; SELECT lists are not read.
- `cleanup <table>`: per operation deleting the table, the other tables it deletes from, related by a declared reference or
  only by a filter column named after the table (`memo_id`, labelled `by-name`), each with the declared cascade from the
  table (`enforced` → the database would remove them too; otherwise removed by the application), the rest as "relation not
  established"; and what a failed cleanup leaves, as the code reads: all deletes in a transaction → rolled back together
  (not observed), otherwise the earlier deletes stay done (order not established).
- `unverified`: operations with writes not all principal-filtered, with why (writes without one, guard sites whose decision
  is not verified statically, passing test runs that cover it, which observe behaviour and do not prove the constraint).

Validated on the three applications (`docs/data/operation-effects.md`): Memos `cleanup memo` for `DeleteMemo` names
memo_relation, memo_share, reaction (+ attachment, relation not established) in one transaction, the set of tables the
runtime experiment saw change (inbox unchanged in both).

Limitations: the prediction is from declarations only (a run confirms it, step 3 of `docs/data/design.md`); triggers and
application-side cascades (Memos's `space_delete.go`) are not read; a migration file added after a graph was built is not
in its `files`, so `impact` cannot report it (the next `map` reads it); an operation's delete is found only where the
program resolves the call to the query (a local assigned `new C(…)` or a static factory `C.m(…)` whose every return
constructs one class is typed; Karakeep `bookmarks.deleteBookmark`'s `bookmark.delete()` is now found that way; other
untyped locals are not). Record-level effects: application-side cascades are now visible as the operation's own `writes` with their
filters (Memos `DeleteMemo` → five tables by `IN` lists), but the cascade prediction still reads declarations only; Go values
are not traced across calls; a value through a local variable, a call's result or a destructured parameter is `unresolved`
or `derived`, never named; the Knex reader takes any `x("name").where…/first()` chain for a query, so a non-database chain
of that shape (cheerio's `$el.children("h3").first()`) is read as one; a whole-chain `Promise.all([...])` element is
`not-read`.

## 6. Incremental re-analysis

* **Impact.** `impact(graph, checkout)` re-digests only the files in `files` and reports those changed or missing, the nodes and
  edges whose own evidence (or whose evidence's basis) cites them (a changed migration reaches the tables it declares or
  alters, and the references they declare), `reaches` edges to functions declared in them, the operations
  and capabilities affected through those edges, and the accepted findings that cite them. A shared node (a package many files
  import) does not propagate impact to everything connected to it.
* **Succession.** `build --previous <graph>` records `previous` and re-checks the previous graph's accepted findings against the
  new revision: those whose citations still hold — textually *and* on the operation's path at the new revision — are accepted
  again and listed in `carried`; the rest (rejected or uncertain) are `stale`, with the reason, for re-investigation. A cited
  line that did not change can still go stale when the code calling it did. Nothing is carried on the previous graph's word. A capability is not carried either: its
  verification applied to the revision its extraction names, and a new revision needs a new extraction.
* **Diff.** `diffGraphs(before, after)` (and `appworks-graph diff`) reports the cited files changed, added and removed; nodes and
  edges added, removed and changed in status, per layer; findings new, carried, stale (with reasons), dropped (rejected or
  withdrawn) and contradicted; and unknowns opened and closed. `successor` says whether `after.previous` is `before`.
  It also compares **record-level effects** (`effects`), which an edge diff cannot see (removing `AND user_id = ?` leaves the
  `writes` edge as it was): per operation, table, effect and function (lines left out, so a line move is no change), the
  filter with its conditions in sorted order (`and(a, b)` = `and(b, a)`), value sources, set columns, joins and transaction.
  `changed`, `added`, `removed`, and, called out, `principalLost` / `principalGained` (an update or delete losing or
  gaining an unconditional principal filter) and `nowEveryRow` (an update or delete whose filter became none).
* **Go behavior analysis (`appworks.go-program/1`, `tools/go-program`) is joined, inferred, to the operations whose
  handler is one of its entries.** It lists every file it read (`sources`: path → sha256 from the module root, which
  must be the checkout's root); any difference from the checkout is refused with `GO_PROGRAM_SOURCE_CHANGED`. For each
  Go statement the assessment places on an operation, the analysis' calls of it (same file and function, the first
  call at or after the literal) give: the values of its placeholders when every call string passes the one literal with
  positional arguments (new source kinds `generated`, and `database` with `from`: the values the row was read by; a
  source found among several is `conditional`, and a conditional principal is a `partial` link); otherwise the spread's
  sources beside the conditions, never assigned to a column. The `via` entry's `go` keeps the call paths (interface
  dispatch with its candidate count), executors (transaction with begin/commit/rollback, database handle, connection),
  asynchronous context and guards (an if whose other outcome returns before the statement, with its comparisons' operand
  kinds; a comparison is not authorization). A statement the analysis has no call for on the operation is
  `go.reached: false`, not removed. The operation node's `behavior` lists every effect site the analysis found
  (statements, network, filesystem, goroutines, channel sends), the nil comparisons it decided on the way and what it did
  not follow. `dataContract` projects these as optional fields (`executor`, `guards`, `async`, `reached`, `behavior`);
  without a Go analysis the contract is unchanged. Everything from the analysis is inferred from the source, never
  observed.
* **Runtime evidence binds to the exact source tree it executed.** Evidence is joined only at its revision, from the
  assessment its plan was made from (`RUNTIME_REVISION`, `RUNTIME_ASSESSMENT`), and only to a checkout whose source tree is
  the tree its runs executed. The runner records `tree`: every file of the clone (`.git` aside; ignored, generated and
  untracked files included; nothing size-capped) as `<mode> sha256:<hex>` (a symbolic link by its target), with a digest
  over the sorted entries, taken after the clone is checked out and before any probe is written or preparation step runs.
  The builder takes the checkout's tree the same way (`sourceTree`, read-only) and refuses any difference with
  `RUNTIME_SOURCE_CHANGED`, naming the files changed (content or mode), added and removed: a staged, unstaged, untracked,
  ignored-but-present or deleted file is a different tree, whatever the runs executed. Evidence without `tree` (recorded
  before it existed), or whose entries do not give its digest, is refused with `RUNTIME_PROVENANCE_INSUFFICIENT`: observe
  again. No weaker check (revision, assessment digest, git's index) stands in for it. The runner also records `generated`:
  the files preparation and the runs added, changed or removed in the clone (`node_modules` and probes aside), for review;
  they are execution inputs no checkout holds, and the evidence says so rather than binding to them. Needed because a
  working-tree edit keeps the revision and, when the assessment does not cite the edited code, the assessment digest too
  (seen with Karakeep and HedgeDoc; §4 of `docs/data/operation-effects.md`). In the workspace the pinned checkout's tree
  digest also refuses any edit; mapping reports refused evidence as `RUNTIME_NOT_MAPPED`.
* **Data contract.** `dataContract(graph)` (`appworks-graph contract`, `project graph <id> contract`,
  `appworks.data-contract/1`): a projection of one graph with its own digest, no state of its own: resources (schemas,
  drift), relationships (ON DELETE, declared and enforced), per operation what it reads, creates, changes and deletes with
  filter, principal relation and transaction, its principal verdict, guard count, whether runtime evidence covers it and
  what is not established; lifecycle per table (deleters, declared ON DELETE steps with enforcement, application cleanup
  and what a failed cleanup leaves); and what is unverified. Same graph, same contract: reproducible from the pinned revision.
  An operation's `observations` are the states its approved AppWorks probe runs recorded (`APPWORKS-STATE`: per-table
  rows removed and added, errors, as the probe printed them before asserting), each with the runtime evidence, plan,
  test and outcome, and evidence `runtime.state-recorded` (`dynamic`); status `observed`, never promoted to or from an
  inference. An application test's output is not read for state. `appworks-graph build --runtime <file>...` joins
  runtime evidence outside the workspace, with the same digest and source-tree checks.

## 6a. In the workspace

A graph is a `capability-graph` artifact of a project (one application at one pinned revision); findings are `findings`
artifacts of the project; reviews are `finding-review` decisions (`project review-finding`, permission `finding.review`; a
rejection needs a note). `project map` builds the graph from the project's current assessment, its extraction when it was made
from that assessment at that revision, every findings artifact of the revision, its reviews, and the latest earlier graph of
the same repository (any project) as `previous`. It reads the pinned checkout, executes nothing and does not change the stage;
stale and contradicted findings are visible gaps of the project (`FINDINGS_STALE`, `FINDINGS_CONTRADICTED`). Graphs are
never replaced: every build is kept, so the history of a repository's understanding is `project graph <id> history`.
`project graph <id> impact`, run on a new revision's project before mapping, compares the repository's latest graph with that
checkout and says what must be investigated again.

## 7. Limitations (Go + protobuf; TypeScript per §5c)

* SQL tables are not identified statically (`data-access` nodes); tables enter through findings.
* `calls` covers Go (scanner 1) and TypeScript (§5c). JavaScript routes, and TypeScript resolved without a type checker
  (locals without annotations, call results, generics, DI tokens), are where the call graph stops: §5c lists what is read.
* TypeScript tables come only from Knex-style chains over string constants and Drizzle table consts (§5c); raw SQL, other ORMs and query builders assembled
  across statements are not read. NestJS global interceptors, middleware, pipes and param decorators are not traced.
* Four-segment interface calls (`s.Store.Cache.Remember`), calls on local values and function values are unresolved by the
  scanner; §5a says how that bounds `unreached`.
* Table naming and read/write signs are textual: a table named in a comment inside an on-path function that reads elsewhere
  would pass. The human review (§5) remains authoritative.
* No event, message-handler, scheduled-job or outbound-integration edges yet: the assessment does not discover them.
* Runtime evidence covers `go test` and jest (pnpm repositories). Tests named by a variable cannot be selected. Coverage is per test process, so a function that ran during a test may have
  run for the test's setup rather than the request (on Memos, sqlite `DB.ListInstanceSettings` runs in every reaction test,
  most likely while the test store is initialized).
* The assessment's digest includes the checkout's `ref`; the same tree checked out on a branch and detached gives two digests,
  so an extraction made on one is refused against the other.
