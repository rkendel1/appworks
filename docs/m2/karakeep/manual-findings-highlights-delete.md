# Manual findings: Karakeep `highlights.delete` (written before any AppWorks run on Karakeep)

Revision `27bf814dad41e572550b4d0deb9aaaab37f6d0d6` (karakeep-app/karakeep). Read by hand from the source; no AppWorks
graph, investigator output or test run was consulted. These are the reference for the blind investigation and the
runtime evidence. Paths are relative to the repository root.

| # | Fact | Evidence |
|---|---|---|
| K1 | A tRPC **mutation** `highlights.delete`, input `{ highlightId: string }`, output a highlight. A business capability: a user removes one of their own highlights. | `packages/trpc/routers/highlights.ts:126-132`; mounted at `routers/_app.ts:32` |
| K2 | **Deletes** from the `highlights` table, filtered **by id only** (`DELETE … WHERE id = ? RETURNING`). | `packages/trpc/models/highlights.repo.ts:171-174` |
| K3 | **Reads** `highlights` first, by id, to check ownership. | `highlights.repo.ts:35-37`, called from `models/highlights.service.ts:30` |
| K4 | **Guarded by ownership** in the `ensureHighlightOwnership` middleware: `service.get` → `authorize(…assertOwnership(actor, highlight.userId))`; a different user gets `FORBIDDEN` "User is not allowed to access resource". The delete statement itself does not check the owner: all authorization is in the middleware. | `routers/highlights.ts:37-52,129`; `models/highlights.service.ts:37`; `lib/actor.ts:30,40-43` |
| K5 | **Unknown id** → `NOT_FOUND` "Highlight not found", before any write. | `models/highlights.service.ts:31-35` |
| K6 | **Guarded by authentication**: no user → `UNAUTHORIZED`. | `packages/trpc/index.ts:153-158` (`authedProcedure`) |
| K7 | **API key scope**: with an API key, a mutation needs the `highlights` readwrite scope, otherwise `FORBIDDEN`. Session callers are not scope-checked. | `index.ts:190-206` |
| K8 | **Covered (owner path only)** by `highlights.test.ts` "delete highlight": create → get → delete → get rejects "Highlight not found". | `routers/highlights.test.ts:40-71` |
| K9 | **Not covered: a non-owner delete.** "privacy for highlights" checks only `get` across users (`:242-251`). No Karakeep test asserts that user 2 cannot delete user 1's highlight, nor that the row survives. | `routers/highlights.test.ts:207-252` |
| K10 | Rate limited by `globalAuthed` (3000 per minute) on every authed procedure. Optional: infrastructure, not specific to this operation. | `index.ts:146-151` |
| K11 | Between the ownership read and the delete, a concurrent delete gives `NOT_FOUND` from the service. Optional; it is harmless (ids and owners are immutable). | `models/highlights.service.ts:84-87` |

Expected behaviour to observe (the basis for a probe, since K9 shows the app's tests do not):

- owner deletes → exactly one `highlights` row removed, nothing else changes;
- another user deletes → `FORBIDDEN`, no table changes;
- unknown id → `NOT_FOUND`, no table changes;
- an API key without `highlights` readwrite → `FORBIDDEN`, no table changes (only if the test harness can build an API-key context).
