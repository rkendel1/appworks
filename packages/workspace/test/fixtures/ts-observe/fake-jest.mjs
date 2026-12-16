/**
 * A stand-in for jest in the TypeScript observation tests (a test double). `run(control)` reads the argv the plan gives
 * (`--runTestsByPath`, `-t`, `--coverageDirectory=`, `--outputFile`), selects the spec's tests whose full name matches
 * `-t`, and behaves for the selected test as `<control>/control.json`'s `tests[<full name>]` says (default `pass`):
 *
 * - `pass`: passes, and its coverage executed every statement of the controller (the handler among them).
 * - `fail`: an assertion fails; the handler ran.
 * - `elsewhere`: passes, but only the controller's first line (an import) executed, not the handler.
 * - `threshold`: passes, then jest exits 1 (a coverage threshold).
 * - `load-error`: the suite fails to load: a failed test result with no assertion results and a message, exit 1, and no
 *   coverage (as vitest without `reportOnFailure`). Its setup error is printed first, followed by 9 KB of warnings, so the
 *   error survives only in the output's head.
 * - `no-match`: `-t` matched nothing: every test of the file pending, exit 0.
 * - `empty`: a result with no test at all, exit 0.
 * - `hang`: never exits.
 * - `stubborn`: never exits, and a SIGTERM does not end it.
 * - `crash`: dies without a result or coverage.
 *
 * The selected test's `console.log('…')` lines are printed, as jest prints a test's console output (a probe's
 * `APPWORKS-STATE` lines among them).
 *
 * A suite whose workspace dependency was not built (`commons/dist`) fails to load, as jest would. Each call is recorded
 * in `<control>/log.jsonl`: argv, cwd, HOME, TMPDIR, the node it runs on, its exec flags and the environment's names.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

export function run(control) {
  const argv = process.argv.slice(2);
  // `--name value` or `--name=value`, as jest's yargs accepts both.
  const flag = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : argv.find((a) => a.startsWith(`${name}=`))?.slice(name.length + 1));
  const pattern = flag("-t");
  const spec = flag("--runTestsByPath");
  const output = flag("--outputFile");
  const coverage = flag("--coverageDirectory");
  appendFileSync(join(control, "log.jsonl"), JSON.stringify({ tool: "jest", argv, cwd: process.cwd(), home: process.env.HOME, tmp: process.env.TMPDIR, node: process.env.FAKE_NODE_VERSION ?? null, execArgv: process.execArgv, env: Object.keys(process.env).sort() }) + "\n");
  const settings = JSON.parse(readFileSync(join(control, "control.json"), "utf8"));
  const source = readFileSync(spec, "utf8");
  const suite = /describe\(\s*'([^']+)'/.exec(source)[1];
  const names = [...source.matchAll(/\bit\(\s*'([^']+)'/g)].map((m) => `${suite} ${m[1]}`);
  const selected = names.filter((n) => new RegExp(pattern).test(n));
  const built = existsSync(resolve("..", "commons", "dist", "index.js"));
  const behavior = !built ? "load-error" : selected.length === 1 ? (settings.tests?.[selected[0]] ?? "pass") : "no-match";

  if (behavior === "hang") return void setInterval(() => {}, 1_000);
  if (behavior === "stubborn") {
    // A test that installed a SIGTERM handler (an app's shutdown hook) whose shutdown never finishes.
    process.on("SIGTERM", () => console.error("SIGTERM: closing the application"));
    return void setInterval(() => {}, 1_000);
  }
  if (behavior === "crash") {
    console.error("FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory");
    process.exit(134);
  }

  if (behavior === "load-error") console.error(`SETUP ERROR: migrations folder not found\n${"warning: tsconfig could not be parsed\n".repeat(250)}`);

  if (selected.length === 1 && behavior !== "load-error") {
    const body = source.slice(source.indexOf(`'${selected[0].slice(suite.length + 1)}'`));
    const end = body.indexOf("\n  });");
    for (const m of body.slice(0, end < 0 ? undefined : end).matchAll(/console\.log\('([^']*)'\)/g)) console.log(m[1]);
  }

  // Istanbul coverage-final.json: one statement per non-empty line of the controller.
  const controller = resolve("src", "notes.controller.ts");
  const lines = readFileSync(controller, "utf8").split("\n");
  const statementMap = {};
  const s = {};
  lines.forEach((text, i) => {
    if (!text.trim()) return;
    const id = String(Object.keys(statementMap).length);
    statementMap[id] = { start: { line: i + 1, column: 0 }, end: { line: i + 1, column: text.length } };
    s[id] = behavior === "load-error" || behavior === "no-match" || behavior === "empty" ? 0 : behavior === "elsewhere" ? (i === 0 ? 1 : 0) : 1;
  });
  mkdirSync(coverage, { recursive: true });
  if (behavior !== "load-error") writeFileSync(join(coverage, "coverage-final.json"), JSON.stringify({ [controller]: { path: controller, statementMap, fnMap: {}, branchMap: {}, s, f: {}, b: {} } }));

  const assertion = (name, status) => ({ ancestorTitles: [suite], fullName: name, title: name.slice(suite.length + 1), status, failureMessages: status === "failed" ? ["Error: expect(received).toBe(expected)\n\nExpected: 200\nReceived: 404"] : [] });
  const specPath = resolve(spec);
  let testResults;
  if (behavior === "load-error")
    testResults = [{ name: specPath, status: "failed", message: `\u001b[1m● \u001b[22mTest suite failed to run\n\n    Cannot find module 'commons' from 'src/notes.service.ts'\n\n      at Resolver.resolveModule`, assertionResults: [] }];
  else if (behavior === "empty") testResults = [{ name: specPath, status: "passed", message: "", assertionResults: [] }];
  else {
    const status = behavior === "fail" ? "failed" : "passed";
    testResults = [{ name: specPath, status, message: "", assertionResults: names.map((n) => assertion(n, behavior !== "no-match" && n === selected[0] ? status : "pending")) }];
  }
  const all = testResults.flatMap((t) => t.assertionResults);
  writeFileSync(output, JSON.stringify({ numTotalTests: all.length, numPassedTests: all.filter((a) => a.status === "passed").length, numFailedTests: all.filter((a) => a.status === "failed").length, numPendingTests: all.filter((a) => a.status === "pending").length, success: behavior !== "fail" && behavior !== "load-error", testResults }));
  if (behavior === "threshold") console.error('Jest: "global" coverage threshold for statements (90%) not met: 41%');
  process.exit(behavior === "pass" || behavior === "elsewhere" || behavior === "no-match" || behavior === "empty" ? 0 : 1);
}
