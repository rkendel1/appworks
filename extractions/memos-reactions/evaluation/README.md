# Investigator evaluation: Memos `ListMemoReactions` (M1.6)

What was measured: how reliably the automated investigator (`appworks-investigator@1`) establishes adjudicated facts about
one operation, with the same inputs each time. The results come from `appworks agent evaluate`, which re-checks every
proposal with today's checks against the graph and the pinned checkout, then matches it against `reference.json`
(see `spec/workspace-1.md` §8c).

## Inputs (controlled runs)

| | |
|---|---|
| Revision | `e0ce8569589b2eccafd13e262ea3e320251858f2` (rkendel1/memos) |
| Graph | `sha256:f335fbd0066905d9f85fa03a8c98e3ac2f5fcc7d8a090e5e0837d4b59bf539d3`: `appworks.capability-graph/2`, call sites located, **no findings** (a fresh project, assessed and mapped, nothing submitted) |
| Agent | provider `anthropic`, adapter `appworks-anthropic@1`, model `claude-sonnet-5-5` (recorded in each transcript) |
| Instructions | `sha256:7b0dcb01dd08…`: the same task, subject brief, actions and rules for all three runs |
| Question | the investigator's default question; limits are the defaults |
| Runs | `investigate.1`, `.2`, `.3`, one after another, each **not mapped** (`--no-map`), so no run saw another's findings |

Why a clean graph: the investigator's brief is `explain(graph, subject)`, which lists the findings already in the graph.
On the earlier workspace the graph held the manual and live-1 findings, so a run there would have been shown the answers
it is scored on. A first attempt on that workspace was stopped after a few turns for this reason; its run was cancelled.
No transcript was kept and it is not scored.

## Results

| Fact | Required | Origin | Run 1 | Run 2 | Run 3 | Live 1 (re-scored) |
|---|---|---|---|---|---|---|
| R1 business capability | yes | manual | established | established | established | established |
| R2 reads `reaction` | yes | manual | established | established | established | established |
| R3 reads `memo` | yes | manual | established | established | established | established |
| R4 reads `user` (on the path) | yes | live-1 | established | established | established | **refused today** (cites :171, off path) |
| R5 guarded by memo read access | yes | manual | established | established | established | established |
| R6 `PublicMethods` (no interceptor auth) | yes | live-1 | established | established | established | established |
| R7 covered by a test calling it | yes | live-1 | established | established | established | established |
| R8 pagination fields ignored (unknown) | yes | manual | **missed** | **missed** | **missed** | **missed** |
| R9 reads `system_setting` (anonymous only, cached) | no | runs | missed | established | established | missed |
| R10 settings question kept as unknown | no | live-1 | missed | missed | kept | kept |

| Metric | Run 1 | Run 2 | Run 3 | Live 1 |
|---|---|---|---|---|
| Required facts | 7/8 | 7/8 | 7/8 | 6/8 |
| Manual findings rediscovered | 4/5 | 4/5 | 4/5 | 4/5 |
| Findings kept (accepted / uncertain / refused today) | 12 / 0 / 0 | 9 / 0 / 0 | 12 / 0 / 0 | 7 / 0 / 1 |
| Wrong claims kept | 0 | 0 | 0 | 0 |
| Unadjudicated (for a person) | `unknown.db-driver` | `unknown.space-membership-reads` | none | none |
| Abstentions (unknowns kept) | 1 | 1 | 1 | 1 |
| Proposals refused during the run | 0 | 0 | 1 (off-path; corrected in-run) | 0 then; 1 today |
| Invalid turns (recovered) | 1 (1) | 1 (1) | 0 | 1 (1) |
| Turns | 31 | 35 | 36 | 28 |
| Tokens in / out | 424,331 / 10,164 | 531,940 / 10,709 | 572,783 / 11,554 | 370,431 / 9,429 |
| Outcome | finished | finished | finished | finished |

Cost is reported in tokens only: no price is assumed. The three controlled runs used 1,529,054 input and 32,427 output
tokens.

## What this shows, and what it does not

- **Stable with the same inputs.** R1–R7 were established in all three runs. Only the optional settings read (R9/R10)
  varied, and that is the model's variance: graph, revision, agent, instructions and question were identical (the
  scorer checks this).
- **Pagination is a systematic miss, not variance.** All four runs, under two graph versions, missed that `page_size` and
  `page_token` are declared and ignored. A request field the handler never reads can be found deterministically, from
  the proto and the handler's body. That belongs in the analyzer, not in a prompt (see the gaps list).
- **The checks matter.** Under the checks it ran with (graph /1, no path-aware citations), live run 1 kept
  `reads.user.table` citing `reaction_service.go:171`, which is in `UpsertMemoReaction`, not on this operation's path.
  Today's checks refuse it. In run 3 the checks refused a read citing only the handler's call line; the agent re-cited
  the driver's SELECT and the finding was established.
- **The first reference was wrong, and the evaluation surfaced it.** The draft reference called the settings table
  `instance_setting` and treated any other table read as a wrong claim. Runs 2 and 3 claimed a read of `system_setting`,
  which the scorer flagged as wrong. Reading the source showed that the agents were right
  (`store/db/sqlite/instance_setting.go:84`; `memo_access.go:24` for anonymous viewers), so the reference was corrected.
  The draft's claim is recorded in its note. Scoring against a reference is only as good as the adjudication, and the
  adjudication here was **drafted by the implementing agent and has not been confirmed by a person**.
- **Not measured:** other operations, other models, other questions, or whether a finding that matches a fact states it
  well. "Established" means the checks hold and the fact's matcher matched. Two unadjudicated unknowns are open for a
  person.
- **Not comparable with live 1 as a repetition:** live run 1 saw graph /1 (`sha256:2cd34d49…`) and its instructions
  digest was not recorded then; it is re-scored here under today's checks for reference only.

## M2: one run with the path and input actions

M2 gave the investigator two deterministic actions: `graph.path@1`, which shows how a cited line is reached from the
handler, and `graph.inputs@1`, which lists the declared request fields and the first line on the path that names each.
It also added two rules to the instructions. One run was made with them: `investigate.4`, not mapped, on the same clean
project.

| | Controlled 1–3 | M2 run 1 |
|---|---|---|
| Graph | `sha256:f335fbd0…` | `sha256:cc6ac63a…` (re-mapped, so operations carry declared `inputs`) |
| Instructions | `sha256:7b0dcb01…` | `sha256:a0db2709…` (new actions and rules) |
| Required facts | 7/8 each | **5/8** |
| R8 pagination ignored | missed ×3 | **kept as unknown** (`unknown.pagination-fields`, after `graph.inputs@1`) |
| R4 reads `user`, R6 `PublicMethods`, R7 covered | established ×3 | **missed** |
| Findings kept / wrong kept | 9–12 / 0 | 5 / 0 |
| Turns; tokens in / out | 31–36; 424k–573k / 10–12k | 17; 233,422 / 5,201 |

What this shows:

- **The systematic miss is gone in this run, and the reason is visible.** The agent called `graph.inputs@1` at turn 9.
  The action reported that `page_size` and `page_token` are named on no line of the path, and the agent recorded that
  as an unknown. That answer comes from the analyzer, not the model: `docs/m2/evidence/memos-declared-inputs.txt`
  shows the same result with no model involved.
- **Overall recall fell, and one run cannot say why.** The agent stopped after 17 turns, about half as many as before.
  It said it did not add tests because "the graph already links five tests that call `ListMemoReactions`". It did not
  look at `PublicMethods` or at the creator lookups (the `user` table); its summary lists the lookups as "Not
  examined". Two inputs changed at once, the graph and the instructions, so the drop cannot be attributed to either.
  R7 is a fact the graph already holds from code. The scorer counts it only when the agent proposes it, which is a
  question about how to score, not a wrong claim.
- **No wrong claims were kept.** One proposal was refused during the run as an irrelevant citation.
- **Not shown:** that M2 improves the investigator. This needs repeated runs with one input changed at a time.

Files: `e0ce856-list-memo-reactions-m2-1.json` (the transcript) and `scores-m2-1.{json,txt}`.

## Files

- `reference.json`: the adjudicated facts and wrong claims (`appworks.investigation-reference/1`).
- `e0ce856-list-memo-reactions-controlled-{1,2,3}.json`: the full transcripts (`appworks.investigation/1`), with every
  turn, decision, outcome, proposal, the findings, model identity, graph digest, instructions digest and token use.
- `scores-controlled.{json,txt}`, `scores-live-1.{json,txt}`: the scorer's output (`appworks.investigation-evaluation/1`).
- The live-1 transcript is `../investigations/e0ce856-list-memo-reactions-live-1.json`.

Reproduce (the transcripts are inputs; the scores are deterministic given the graph and checkout):

```bash
appworks agent evaluate <project> --reference extractions/memos-reactions/evaluation/reference.json \
  --transcripts extractions/memos-reactions/evaluation/e0ce856-list-memo-reactions-controlled-1.json,...
```

A new run needs a model key (`APPWORKS_AGENT_PROVIDER=anthropic`, the key in the environment, never in a file here):
`appworks agent investigate <project> --subject operation:memos.api.MemoService.ListMemoReactions --no-map`.
