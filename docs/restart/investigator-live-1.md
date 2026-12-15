# The investigator's first live run (Memos e0ce856, ListMemoReactions)

The question M1 asks of the investigator is whether the next agent finds what the last one recorded, unaided. This is
the first live answer. One run, one operation: evidence, not a benchmark.

## Setup

* A fresh workspace project for rkendel1/memos at `e0ce856`: acquire, pin, inspect, discover (the unmodified bridge,
  running), assess, `map`. **No findings were submitted**: the investigator saw only the deterministic graph
  (`sha256:2cd34d49…`, 2,164 capability and 7,767 call-graph edges) and the source.
* `appworks agent investigate <project> --subject operation:memos.api.MemoService.ListMemoReactions --max-turns 30`,
  provider `anthropic`, model `claude-sonnet-5-5`, the default question (entry point to side effects).
* Transcript: [`extractions/memos-reactions/investigations/e0ce856-list-memo-reactions-live-1.json`](../../extractions/memos-reactions/investigations/e0ce856-list-memo-reactions-live-1.json)
  (`appworks.investigation/1`: every decision and outcome, every proposal, usage).

## Result

Finished by itself (`done`) in 28 of 30 turns: 9 searches, 11 reads, 8 proposals, 1 invalid decision (malformed
arguments, recovered on the next turn). 370,431 input and 9,429 output tokens. All 8 proposals held against the source
and the graph, and all 8 were accepted again by `map`.

| Recorded by hand earlier (`findings/e0ce856.json`) | Found by the investigator |
| --- | --- |
| reads `table:reaction` | yes, same citations (reaction_service.go:36, sqlite/reaction.go:87) |
| reads `table:memo` | yes, same citations (reaction_service.go:24, sqlite/memo.go:222) |
| guarded-by `authority:resource:memo-read-access` | yes, the same node key, cited at reaction_service.go:32 and memo_access.go:48 |
| classification `business-capability` | yes |
| unknown: `page_size`/`page_token` are ignored (proto:622) | **no**. It did not read the request message |
| | **new:** reads `table:user` (the reaction creators). True, but see below |
| | **new:** guarded-by the PublicMethods policy (acl_config.go:36), with the comment that filtering is in the service layer |
| | **new:** covered-by TestAssignedMemoReactionsFollowMemoReadAccess (cited calls as member and outsider) |
| | **new, unknown:** the graph's static reach includes an `instance_setting` SELECT the investigator could not place on the handler's path |

So 4 of 5 earlier findings were rediscovered independently, the fifth (an API-contract question rather than a code-path
one) was missed, and four relationships were added, three of which a person had not recorded.

## What the citation check does not catch

`reads.user.table` is true: the handler calls `convertReactionsFromStoreWithCreators`, which calls
`listUsersByIDWithExisting` (memo_service_converter.go:186). But the investigator cited `reaction_service.go:171`, a
call to the same function inside `convertReactionFromStore`, which the handler does not use. The quote is on that
line, so the citation holds. **A citation proves that the quoted text exists at the pinned revision, not that it is on
the subject's path.** A deterministic check is available: every function node carries its declaration range, so a
citation can be placed in a function and tested against the subject's static reach. That is the next refinement of
`checkFinding`, and it would also have something to say about the `instance_setting` unknown (statically reachable,
not found by reading).

## What this does not show

One operation, one model, one run. It does not measure recall over the application, cost per operation (about 380k
tokens here, most of it the stateless request carrying history), or run-to-run variance. Runtime evidence (which of
these functions actually execute under the covering tests) is not in this graph yet.
