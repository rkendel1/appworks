# Karakeep: an incremental change and what AppWorks re-checks

**The change** (`change-cdd0913.diff`, a local commit `cdd0913` on top of `27bf814`; it is not upstream):
`HighlightsRepo.delete(id)` becomes `delete(id, userId)`, filtering `WHERE id = ? AND userId = ?`, and
`HighlightsService.delete` passes `highlight.userId`. The SQL statement now also checks ownership, which is defence in
depth: the middleware still checks first.

**Impact, before mapping** (`impact-27bf814-to-cdd0913.txt`, from `project graph <new> impact` against the latest
graph):
- cited files changed: `highlights.repo.ts`, `highlights.service.ts`;
- 7 operations to look at again (every `highlights.*` procedure that reaches either file), 142 unchanged;
- 3 findings to re-check: ownership, reads `highlights`, writes `highlights`.

**After mapping** (graph `sha256:edecf7a7…`, `previous` = the run-3 graph):
- **8 findings carried, 0 stale, 0 contradicted.** Each citation still quotes the same text and still lies on the
  operation's path at the new revision (`highlights.repo.ts:172` is still `.delete(highlights)` in `HighlightsRepo.delete`,
  reached through the handler; `:35` and `highlights.service.ts:37` did not change). Carrying them is correct: the change
  makes none of them false.
- **Runtime evidence did not carry over.** At the new revision the handler is "not executed in any approved run", and the
  covering test is no longer `dynamic`. A new run would need a new approval.

**What AppWorks missed.** The change adds a second ownership enforcement, in the SQL `WHERE` clause. Nothing in the graph
shows it:
- the `writes data:table:highlights` edge records that a delete happens, not its predicate;
- the ownership finding cites only the middleware.
A person reading the impact report would re-check the three findings and find them still true, but would not be told that
the data layer now also enforces ownership. This is the gap the data and backend milestone takes up (`docs/data/design.md`):
operation-to-data edges with the columns they filter on. Ownership must still be established from a cited check or a run,
never from the column name `userId`.
