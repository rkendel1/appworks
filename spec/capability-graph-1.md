# Capability graph (`appworks.capability-graph/1`)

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
| `dynamic` | seen while the application ran, outside a test assertion. **Reserved: no source produces it yet** |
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
  "format": "appworks.capability-graph/1",
  "graph": { "createdAt" },                                    volatile, excluded from the digest
  "tool": { "name", "version" },
  "application": { "name", "repository"?, "revision"? },
  "sources": [ { "kind": "assessment"|"extraction"|"findings", "format", "digest", "name"?, "producer"? } ],
  "files": { "<path>": "sha256:<hex>" | "missing" },          every file any evidence cites, at the revision
  "nodes": [ { "id", "kind", "label", "status", "evidence": [ref], "attributes" } ],
  "edges": [ { "id", "kind", "layer", "from", "to", "status", "evidence": [ref], "attributes" } ],
  "evidence": [ { "id", "status", "kind", "statement", "location"?, "subject"?, "basis"?, "source" } ],
  "unknowns": [ { "subject": nodeId, "evidence": ref } ],
  "findings": { "accepted": [Finding & { producer }], "rejected": [{id, reasons}], "carried": [id], "stale": [{id, reasons}],
                "contradictory": [id], "reviews": [FindingReview] },
  "previous"?: "sha256:…",                                     the graph this one supersedes
  "scope": { "grantsAuthority": false, "verifiesBehavior": false, "modifiesTarget": false },
  "digest": "sha256:…"                                          digestOf (RFC 8785, sha256) without digest and graph
}
```

Node ids are `<kind>:<key>`; edge ids are `<kind>:<from>-><to>`. All lists are sorted by id. The graph is self-contained:
the evidence it cites is embedded (with inferred evidence's basis, transitively), so it can be explained without its inputs.

**Node kinds:** `application`, `operation` (an assessment candidate: an RPC, HTTP binding or route), `capability`, `function`,
`data-access` (code that issues SQL; tables unknown to static reading), `data` (a named data set, from a finding),
`package`, `authority` (denial site, policy reference, or requirement), `test`, `contract`, `adapter`, `publication`.

**Edge kinds:** `exposes`, `reaches` (static call graph, `depth`), `reads`, `writes`, `accesses`, `depends-on`, `guarded-by`,
`covered-by`, `realized-as` (operation → capability), `conforms-to`, `adapted-by`, `published-as`.

**Two layers, never merged.** Every edge has a `layer`. `reaches` and `depends-on` are `call-graph`: implementation evidence. A
function being reachable from an operation, or a package being imported, does not make it a business capability or even a
direct dependency of one. Every other edge is `capability`: what the operation exposes, reads, writes, is guarded by, is covered
by, and realizes. Queries count call-graph edges separately and show them as evidence, not as relationships. On Memos at
e0ce856 the call-graph layer has 7,767 edges and the capability layer 2,174.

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

## 6. Incremental re-analysis

* **Impact.** `impact(graph, checkout)` re-digests only the files in `files` and reports those changed or missing, the nodes and
  edges whose own evidence (or whose evidence's basis) cites them, `reaches` edges to functions declared in them, the operations
  and capabilities affected through those edges, and the accepted findings that cite them. A shared node (a package many files
  import) does not propagate impact to everything connected to it.
* **Succession.** `build --previous <graph>` records `previous` and re-checks the previous graph's accepted findings against the
  new revision: those whose citations still hold are accepted again and listed in `carried`; the rest are `stale`, with the
  reason, for re-investigation. Nothing is carried on the previous graph's word. A capability is not carried either: its
  verification applied to the revision its extraction names, and a new revision needs a new extraction.
* **Diff.** `diffGraphs(before, after)` (and `appworks-graph diff`) reports the cited files changed, added and removed; nodes and
  edges added, removed and changed in status, per layer; findings new, carried, stale (with reasons), dropped (rejected or
  withdrawn) and contradicted; and unknowns opened and closed. `successor` says whether `after.previous` is `before`.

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

## 7. Limitations (scanner 1 / Go + protobuf as of this draft)

* SQL tables are not identified statically (`data-access` nodes); tables enter through findings.
* `reaches` is operation → function (with depth), not function → function: the assessment records reachability per candidate.
* No event, message-handler, scheduled-job or outbound-integration edges yet: the assessment does not discover them.
* No `dynamic` source exists yet (runtime traces).
* The assessment's digest includes the checkout's `ref`; the same tree checked out on a branch and detached gives two digests,
  so an extraction made on one is refused against the other.
