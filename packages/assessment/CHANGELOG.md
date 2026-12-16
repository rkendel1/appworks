# Changelog: @appport/assessment

## Unreleased

- `analyzeTypeScript(root)` (`appworks.ts-program/1`): a deterministic, token-based reading of a TypeScript program — functions with ranges, calls resolved by declared types and imports (interface dispatch, nesting), NestJS guards/interceptors and `RouterModule` prefixes, Knex table access over string constants, and the jest tests that call a handler or request its route. Separate from the assessment: scanner 2's output and digests are unchanged.
- `assessRepositoryWithCallSites(path, options)`: the same artifact as `assessRepository` (digest unchanged), plus every call site in functions an operation reaches — resolved (with all targets, direct or interface) and unresolved (the sites behind `unknown.calls`) — and every declared Go function. The artifact records a call link only on an operation's first route to a callee and does not locate unresolved calls; these lists do, without changing scanner 1's output. Used by `@appport/capability-graph` to place citations on an operation's path.

Dependency refresh to the current AppPort stack. No change to behavior.

- `@appport/protocol` 1.3.0 → 1.9.1, `@appport/schema` 1.1.3 → 1.2.4.
- The committed Memos assessment and extraction (revision 2) reproduce byte-for-byte on these versions, so assessment digests are unchanged.

## 0.1.0

First release. Static assessment of an existing repository: evidence-backed capability candidates, readiness and a recommended exposure candidate. It reads; it executes, builds and writes nothing in the target.

- Scanner 1 (the default): Go and Protocol Buffers; writes `appport.application-assessment/1`.
- Scanner 2 (`assessRepository(path, { scanner: 2 })`, `appworks assess --scanner 2`): also reads HTTP routes registered in JavaScript and TypeScript (Express, Fastify, Koa router, Hono, NestJS) and writes `appport.application-assessment/2`. A route is evidence that an entry point exists and nothing more: it is never recommended and is not yet extractable (`spec/assessment-1.md` §11).
- Scanner 1's output does not depend on scanner 2: assessments made with it reproduce.
- Depends only on `@appport/protocol` 1.3.0.
