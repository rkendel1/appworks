# scriptc as an AppWorks compiler backend: feasibility (2026-12-15)

`scriptc` 0.6.0 (npm `scriptc`, `vercel-labs/scriptc`, Apache-2.0, "experimental") compiles TypeScript/JavaScript to native
executables or `wasm32-wasi` modules. Evaluated by compiling real code and comparing behavior with Node, then presenting its
output to AppBoundry's own verifier. Linux x64, Node 22.23 (scriptc asks for Node ≥ 24 to install and to run WASI modules; the
compiler itself ran), zig 0.17.1 (from PyPI `ziglang`; scriptc's WASM link step requires `zig` on `PATH`).

## Experiments

| # | Input | Result |
|---|---|---|
| 1 | `fib.ts` (pure function) | native: 84 KB, correct. wasm32-wasi: 68 KB, correct under Node's WASI. **10 WASI imports**, exports `memory`, `_start` |
| 2 | `scriptc coverage` on real AppWorks modules | `recipe/src/expression.ts` 264/264 statements static (100%); `recipe/src/validate.ts` 3087/3092 (99%); `assessment/src/analyze.ts` 2429/2431 (99%); `recipe-runtime/src/engine.ts` 3675/3683 (99%). Every one except `expression.ts` reports **"gap" Node islands** in its published npm dependencies (`@appport/protocol`, `@appport/integration`), i.e. code scriptc should compile but cannot yet |
| 3 | Build a driver that runs AppWorks' real `validateRecipe` over `examples/supplier-invoice/recipe.json` and a broken copy | **Build failed** on 2 constructs the coverage report had classified as "unreached" (`SC1090`: spreading `Set<string> \| never[]` into an array literal, `validate.ts:275`, `:466`). Coverage figures overstate buildability for a real entry point |
| 4 | Same, after 2 semantics-preserving rewrites (Node output byte-identical before and after) | **Builds** native (3.9 MB) and wasm32-wasi (2.6 MB, 15 WASI imports incl. `path_open`, `fd_read`). **Both crash** at run time: `TypeError: Cannot read properties of undefined (reading '$ref')`, where Node prints `{"ok":true,…,"brokenFindings":["RECIPE_FORMAT"]}`. JSON import was checked separately and is identical; the divergence is inside untyped npm JavaScript scriptc compiles in its dynamic tier (`$ref` resolution loops in `@appport/protocol/dist/pointer.js:48` or `@appport/schema/dist/from-json-schema.js:22`; not narrowed further) |
| 5 | A plain Express 4 server (11 statements of app code) | Coverage 100% of the app's own statements, but `express` and 8 of its dependencies are Node islands; **build refused** without the libnode pack (an embedded Node.js, Node ≥ 24.13.1) |
| 6 | Experiment 1's module packed into an `appboundry.app/1` directory with AppBoundry's own `pack.mjs` and checked with `appboundry artifact verify` | **Refused:** `ARTIFACT_MODULE_IMPORTS: module.wasm imports wasi_snapshot_preview1.args_get, … ; an artifact module may import nothing.` The Rust guest from the same example, packed the same way, verifies and runs |

## Assessment

1. **Not an AppBoundry backend today.** AppBoundry's guest ABI (`appboundry-guest/1`) admits modules with zero imports that export
   the `abg_*` interface and perform host effects by suspend/resume. scriptc emits WASI command or reactor modules. Bridging the
   two is either an AppBoundry contract decision (admit a constrained WASI subset) or a post-link step that satisfies WASI imports
   inside the module and adds the `abg_*` exports. Both are real engineering; neither may be an AppWorks-side bypass.
2. **A clean build is not equivalence.** Experiment 4 compiled with no errors and produced a program that fails where Node
   succeeds. Any compiler stage AppWorks builds on scriptc must run the application's own behavioral suite against the compiled
   output before it calls anything compiled. This is the extraction's rule ("only recorded behaviors are verified") applied to
   compilation.
3. **Where it is promising:** small, typed, dependency-light business logic (experiment 1; `expression.ts` at 100%). That is
   exactly what a *capability implementation* tends to be after extraction (roadmap 6.3), so scriptc is a candidate backend for
   compiling **individual capabilities**, not whole applications.
4. **Where it is not:** conventional Node servers (Express and its ecosystem need Node islands, i.e. a Node runtime), and code
   whose dependencies are untyped JavaScript.

**Decision:** do not make scriptc a dependency. Keep it as an evaluated, optional backend behind the compiler's backend
contract (`architecture.md` §5), re-evaluated when either AppBoundry's ABI or scriptc's WASM output changes. The first
re-evaluation should be: one extracted capability, written as typed TypeScript, compiled to `wasm32-wasi`, made to satisfy
`appboundry-guest/1`, verified by `appboundry artifact verify`, and run against the capability's behavioral suite.

## Reproduce

```bash
mkdir scriptc && cd scriptc && npm init -y && npm install --ignore-scripts scriptc@0.6.0 @scriptc/runtime-wasm32-wasi@0.6.0
python3 -m venv zig && ./zig/bin/pip install ziglang && export PATH=$(ls -d $PWD/zig/lib/python3*/site-packages/ziglang):$PATH
./node_modules/.bin/scriptc coverage <appworks>/packages/recipe/src/validate.ts
SCRIPTC_TARGET=wasm32-wasi ./node_modules/.bin/scriptc build fib.ts -o fib.wasm
node <appboundry>/examples/independent-guest/pack.mjs fib.wasm out && node <appboundry>/packages/appboundry/dist/bin.js artifact verify out/ledger.app
```

The driver of experiments 3 and 4 and the two rewrites were applied temporarily and reverted; they are not in this repository.
