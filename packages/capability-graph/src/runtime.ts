/**
 * Runtime evidence: what an approved test run executed, as data the graph can join. Everything here is pure: the run
 * itself happens in the workspace's runner, under an approval of an exact observation plan (`appworks.observation-plan/1`).
 *
 * What a run shows, and what it does not: a test passed or failed at a revision, and which statements ran while it ran.
 * It does not show that the code is correct, that authorization is right, or how production behaves; a statement that
 * ran during a test may have run for the test's setup rather than for the operation's request.
 */
import { createHash } from "node:crypto";
import { compareSourceTrees, sourceTree, type SourceTree } from "@appport/assessment";
import { digestOf } from "@appport/protocol";

export const OBSERVATION_PLAN_FORMAT = "appworks.observation-plan/1";
export const RUNTIME_EVIDENCE_FORMAT = "appworks.runtime-evidence/1";

/** One test to run for an operation: a test node of the graph covering it. */
export interface PlannedTest {
  /** The graph's test node, `test:<path>#<Name>`. */
  node: string;
  name: string;
  path: string;
  /** The directory the test runs in, relative to the repository root: the Go package, or the JavaScript package. */
  package: string;
  /**
   * The exact argv, run in a fresh clone at the plan's revision (in `package` for TypeScript). `{coverprofile}`,
   * `{coverdir}` and `{result}` are replaced by paths the runner owns.
   */
  argv: string[];
  /** "probe": the test is in a file AppWorks wrote (`ObservationPlan.probes`), not one of the application's. */
  origin?: "probe";
  /** What the test asserts, read from its source at plan time (the program analysis' `expects`). */
  expects?: Array<{ line: number; text: string; status?: number }>;
}

export interface ObservationPlan {
  format: typeof OBSERVATION_PLAN_FORMAT;
  application: { repository: string; revision: string };
  graph: string;
  assessment: string;
  operation: string;
  /** The handler the operation's tests must execute for coverage to count as exercising it. */
  handler: string;
  language: "go" | "typescript";
  /**
   * Run once, in order, before any test, in the clone (TypeScript: install the locked dependencies offline without
   * their install scripts, then build the workspace packages the tests import). A step that fails leaves every test
   * not run.
   */
  prepare?: Array<{ name: string; argv: string[] }>;
  tests: PlannedTest[];
  /**
   * Test files AppWorks wrote to check behaviour the application's own tests do not assert, such as state left unchanged
   * by a denied request. They are written into the clone, at paths that must not exist there, before anything runs. Their
   * text is part of the plan, so the approval covers exactly this code. They are hypotheses, not the application's tests.
   */
  probes?: Array<{ path: string; text: string; digest: string; author: string }>;
  /**
   * The whole environment the tests see: these variables, nothing inherited but `PATH`'s value. Values are paths and
   * switches, never credentials; the plan is shown verbatim to whoever approves it.
   */
  environment: Record<string, string>;
  isolation: string[];
  limits: { timeoutSeconds: number; outputBytes: number };
  scope: { executesApplicationCode: true; network: string };
  digest: string;
}

export type TestOutcome = "passed" | "failed" | "skipped" | "not-run" | "timed-out" | "incomplete";

/** Coverage of one run, repository-relative: the blocks that executed (count > 0). */
export interface RunCoverage {
  mode: string;
  profileDigest: string;
  blocks: number;
  executedBlocks: number;
  /** path → [startLine, endLine] of each executed block. */
  executed: Record<string, Array<[number, number]>>;
}

export interface TestRun {
  node: string;
  name: string;
  argv: string[];
  startedAt: string;
  durationMs: number;
  exitCode: number | null;
  signal: string | null;
  outcome: TestOutcome;
  /** The verdict the test runner gives this test itself (`go test -json`, jest `--json`), distinct from the process's exit. */
  verdict: "pass" | "fail" | "skip" | "none";
  coverage?: RunCoverage;
  /** The first bytes of a long output (where a runner prints its setup errors) and the last bytes, for a person; the whole output's digest. */
  outputHead?: string;
  outputTail: string;
  outputDigest: string;
  note?: string;
  /**
   * State changes a probe printed as `APPWORKS-STATE {"label", "change"}` lines (per table: rows removed and added), read
   * from the whole output, so they are kept even when an assertion about them failed.
   */
  /** APPWORKS-STATE lines a probe printed: a label and an object as the probe wrote it (row changes per table, errors, counts). */
  stateChanges?: Array<{ label: string; change: Record<string, unknown> }>;
  /** Copied from the plan: a probe's run, and what the test asserts as written. */
  origin?: "probe";
  expects?: Array<{ line: number; text: string; status?: number }>;
  /** Each test the runner reported running in this run (skipped ones left out), with its status and first failure. */
  assertions?: Array<{ name: string; status: string; failure?: string }>;
}

export interface RuntimeEvidence {
  format: typeof RUNTIME_EVIDENCE_FORMAT;
  plan: string;
  approval: string;
  application: { repository: string; revision: string };
  graph: string;
  assessment: string;
  operation: string;
  handler: string;
  runner: { toolchain: string; platform: string };
  /** The preparation steps the plan listed, and how each ended. */
  prepared?: Array<{ name: string; exitCode: number | null; durationMs: number; outputHead?: string; outputTail: string; outputDigest: string }>;
  runs: TestRun[];
  /**
   * The exact source tree the runs executed: every file of the clone (`.git` aside), as `<mode> sha256:<hex>`, taken after
   * the clone was checked out at the revision and before any probe was written or any preparation step ran, so it holds no
   * probe and nothing a step generated. A graph is built with the evidence only from a checkout whose tree is this tree:
   * a file staged, unstaged, untracked, deleted or generated since is a different tree. Evidence without it (recorded
   * before it existed) is refused as insufficient: observe the operation again.
   */
  tree?: { digest: string; files: Record<string, string> };
  /**
   * What preparation and the runs themselves added, changed or removed in the clone (installed dependencies, under
   * `node_modules`, aside; probes aside): generated inputs a run may have executed that no checkout holds. For review.
   */
  generated?: { added: string[]; changed: string[]; removed: string[] };
  scope: { provesSemantics: false; provesAuthorization: false; provesProductionBehavior: false };
  digest: string;
}

export function sealPlan(plan: Omit<ObservationPlan, "digest">): ObservationPlan {
  return { ...plan, digest: digestOf(plan) } as ObservationPlan;
}

export function sealRuntime(evidence: Omit<RuntimeEvidence, "digest">): RuntimeEvidence {
  return { ...evidence, digest: digestOf(evidence) } as RuntimeEvidence;
}

/** A digest over the artifact without its digest field: true when the artifact is what it says. */
export function intact<T extends { digest: string }>(artifact: T): boolean {
  const { digest, ...rest } = artifact;
  return digestOf(rest) === digest;
}

/**
 * Parses a Go cover profile (`mode: …` then `importpath/file.go:l.c,l.c stmts count` lines) into repository-relative
 * executed blocks. Lines for files outside `module` are ignored.
 */
export function parseGoCoverProfile(text: string, module: string, profileDigest: string): RunCoverage {
  const lines = text.split("\n").filter((l) => l.trim());
  const mode = /^mode: (\S+)/.exec(lines[0] ?? "")?.[1] ?? "unknown";
  const executed: Record<string, Array<[number, number]>> = {};
  let blocks = 0;
  let executedBlocks = 0;
  const seen = new Set<string>();
  for (const line of lines.slice(1)) {
    const m = /^(.+):(\d+)\.\d+,(\d+)\.\d+ \d+ (\d+)$/.exec(line);
    if (!m || !m[1]!.startsWith(module + "/")) continue;
    const path = m[1]!.slice(module.length + 1);
    const key = `${path}:${m[2]}:${m[3]}`;
    // -coverpkg profiles repeat a block once per test binary; a block counts once, executed if any copy ran.
    const ran = Number(m[4]) > 0;
    if (!seen.has(key)) {
      seen.add(key);
      blocks++;
    }
    if (ran && !(executed[path] ?? []).some(([s, e]) => s === Number(m[2]) && e === Number(m[3]))) {
      (executed[path] ??= []).push([Number(m[2]), Number(m[3])]);
      executedBlocks++;
    }
  }
  for (const list of Object.values(executed)) list.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  return { mode, profileDigest, blocks, executedBlocks, executed: Object.fromEntries(Object.entries(executed).sort(([a], [b]) => (a < b ? -1 : 1))) };
}

/**
 * Parses an Istanbul `coverage-final.json` (jest `--coverageReporters=json`) into repository-relative executed blocks:
 * each statement that ran. Files outside `root` (the clone) are ignored.
 */
export function parseIstanbulCoverage(text: string, root: string, profileDigest: string): RunCoverage {
  const data = JSON.parse(text) as Record<string, { path?: string; statementMap: Record<string, { start: { line: number }; end: { line: number } }>; s: Record<string, number> }>;
  const executed: Record<string, Array<[number, number]>> = {};
  let blocks = 0;
  let executedBlocks = 0;
  const prefix = root.endsWith("/") ? root : `${root}/`;
  for (const [key, file] of Object.entries(data)) {
    const abs = file.path ?? key;
    if (!abs.startsWith(prefix)) continue;
    const path = abs.slice(prefix.length);
    for (const [id, range] of Object.entries(file.statementMap)) {
      blocks++;
      if ((file.s[id] ?? 0) > 0) {
        (executed[path] ??= []).push([range.start.line, range.end.line]);
        executedBlocks++;
      }
    }
  }
  for (const list of Object.values(executed)) list.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  return { mode: "istanbul-statements", profileDigest, blocks, executedBlocks, executed: Object.fromEntries(Object.entries(executed).sort(([a], [b]) => (a < b ? -1 : 1))) };
}

/**
 * The verdict jest's `--json` result gives the tests a run selected: fail if any failed, pass if some passed and none
 * failed, skip if all were skipped, none if no test ran (a name that matched nothing, or a suite that did not load).
 */
export function jestVerdict(resultJson: string): "pass" | "fail" | "skip" | "none" {
  let r: { testResults?: Array<{ status?: string; assertionResults?: Array<{ status: string }> }> };
  try {
    r = JSON.parse(resultJson);
  } catch {
    return "none";
  }
  // Only a failed assertion is a failed test. A suite that failed to load ran no test: "none", and jestSuiteError says why.
  const all = (r.testResults ?? []).flatMap((t) => t.assertionResults ?? []);
  if (all.some((a) => a.status === "failed")) return "fail";
  if (all.some((a) => a.status === "passed")) return "pass";
  if (all.length) return "skip";
  return "none";
}

/** The tests jest reports running (not skipped or pending), from its `--json` result: name, status and first failure. */
export function jestAssertions(resultJson: string): Array<{ name: string; status: string; failure?: string }> {
  let r: { testResults?: Array<{ assertionResults?: Array<{ fullName?: string; title?: string; status: string; failureMessages?: string[] }> }> };
  try {
    r = JSON.parse(resultJson);
  } catch {
    return [];
  }
  return (r.testResults ?? [])
    .flatMap((t) => t.assertionResults ?? [])
    .filter((a) => a.status !== "pending" && a.status !== "skipped" && a.status !== "todo" && a.status !== "disabled")
    .map((a) => {
      // eslint-disable-next-line no-control-regex
      const failure = (a.failureMessages ?? [])[0]?.replace(/\u001b\[[0-9;]*m/g, "").trim().slice(0, 800);
      return { name: a.fullName ?? a.title ?? "?", status: a.status, ...(failure ? { failure } : {}) };
    });
}

/** Why jest could not run a suite (it failed to load, so no test ran), from its `--json` result; undefined otherwise. */
export function jestSuiteError(resultJson: string): string | undefined {
  let r: { testResults?: Array<{ status?: string; message?: string; assertionResults?: unknown[] }> };
  try {
    r = JSON.parse(resultJson);
  } catch {
    return undefined;
  }
  const failed = (r.testResults ?? []).find((t) => t.status === "failed" && !(t.assertionResults ?? []).length);
  if (!failed) return undefined;
  // eslint-disable-next-line no-control-regex
  const message = (failed.message ?? "").replace(/\u001b\[[0-9;]*m/g, "").split("\n").map((l) => l.trim()).filter(Boolean).slice(0, 3).join(" ");
  return `the test suite failed to load, so no test ran${message ? `: ${message.slice(0, 400)}` : ""}`;
}

/** The verdict `go test -json` gives one top-level test (subtests do not decide it). */
export function goTestVerdict(jsonLines: string, test: string): "pass" | "fail" | "skip" | "none" {
  let verdict: "pass" | "fail" | "skip" | "none" = "none";
  for (const line of jsonLines.split("\n")) {
    if (!line.startsWith("{")) continue;
    try {
      const e = JSON.parse(line) as { Action?: string; Test?: string };
      if (e.Test === test && (e.Action === "pass" || e.Action === "fail" || e.Action === "skip")) verdict = e.Action;
    } catch {
      // a line of build output: not an event
    }
  }
  return verdict;
}

/** The text a `go test -json` run printed, decoded from its events' `Output` fields (plain lines are kept as they are). */
export function goTestOutput(jsonLines: string): string {
  let out = "";
  for (const line of jsonLines.split("\n")) {
    if (!line.startsWith("{")) {
      if (line) out += `${line}\n`;
      continue;
    }
    try {
      const e = JSON.parse(line) as { Output?: unknown };
      if (typeof e.Output === "string") out += e.Output;
    } catch {
      out += `${line}\n`;
    }
  }
  return out;
}

/**
 * Why a `go test -json` run ran no test, when go says so: `setup` (the package's modules or imports could not be resolved,
 * `[setup failed]`), `build` (it did not compile: a `build-fail` event, `FailedBuild`, or `[build failed]`). Undefined when
 * go reports neither: a test that failed, timed out, or was not found is told by the verdict.
 */
export function goTestFailure(jsonLines: string): "setup" | "build" | undefined {
  let failure: "setup" | "build" | undefined;
  for (const line of jsonLines.split("\n")) {
    let e: { Action?: unknown; Output?: unknown; FailedBuild?: unknown } | undefined;
    if (line.startsWith("{")) {
      try {
        e = JSON.parse(line) as typeof e;
      } catch {
        e = undefined;
      }
    }
    const text = typeof e?.Output === "string" ? e.Output : e ? "" : line;
    if (/\[setup failed\]/.test(text)) return "setup";
    if (e?.Action === "build-fail" || (typeof e?.FailedBuild === "string" && e.FailedBuild) || /\[build failed\]/.test(text)) failure = "build";
  }
  return failure;
}

/** The outcome of one run from the process's end and the test's own verdict. Exit 0 with no verdict is not a pass. */
export function outcomeOf(exitCode: number | null, timedOut: boolean, verdict: "pass" | "fail" | "skip" | "none"): TestOutcome {
  if (timedOut) return "timed-out";
  if (verdict === "pass" && exitCode === 0) return "passed";
  if (verdict === "fail") return "failed";
  if (verdict === "skip") return "skipped";
  if (verdict === "none" && exitCode === 0) return "not-run";
  return "incomplete";
}

/** Function ids (of the given ranges) that contain an executed block's first line. */
export function executedFunctions(coverage: RunCoverage, functions: Iterable<{ id: string; path: string; startLine: number; endLine: number }>): string[] {
  const out: string[] = [];
  for (const f of functions) {
    const blocks = coverage.executed[f.path];
    if (blocks?.some(([s]) => f.startLine <= s && s <= f.endLine)) out.push(f.id);
  }
  return out.sort();
}

/** The `APPWORKS-STATE` lines a probe printed, in order; a malformed line is skipped. */
export function stateChangesOf(output: string): Array<{ label: string; change: Record<string, unknown> }> {
  const out: Array<{ label: string; change: Record<string, unknown> }> = [];
  for (const m of output.matchAll(/APPWORKS-STATE (\{.*\})\s*$/gm)) {
    try {
      const v = JSON.parse(m[1]!) as { label?: unknown; change?: unknown };
      if (typeof v.label === "string" && v.change && typeof v.change === "object") out.push({ label: v.label, change: v.change as Record<string, unknown> });
    } catch {
      // not a state line
    }
  }
  return out;
}

/** Whether a checkout is the exact source tree runtime evidence executed. */
export type RuntimeProvenance =
  | { status: "exact" }
  | { status: "insufficient"; reason: string }
  | { status: "changed"; added: string[]; removed: string[]; changed: string[] };

/** The digest of a recorded tree's entries, recomputed: the same as `sourceTree` gives for the same files. */
function treeDigest(files: Record<string, string>): string {
  const hash = createHash("sha256");
  for (const path of Object.keys(files).sort((x, y) => (x < y ? -1 : x > y ? 1 : 0))) hash.update(`${path}\0${files[path]}\n`);
  return `sha256:${hash.digest("hex")}`;
}

/**
 * Compares the checkout at `repo` (or its tree, already taken) with the tree runtime evidence executed. Exact only when
 * every file is the same, with the same mode, and no file is added or removed: no weaker check (a commit, an assessment
 * digest, git's index) stands in. Evidence with no recorded tree, or a tree whose entries do not give its digest, is
 * insufficient. Reads only.
 */
export function runtimeProvenance(repo: string | SourceTree, rt: Pick<RuntimeEvidence, "tree">): RuntimeProvenance {
  if (!rt.tree) return { status: "insufficient", reason: "it was recorded without the exact source tree its runs executed; observe the operation again" };
  if (treeDigest(rt.tree.files) !== rt.tree.digest) return { status: "insufficient", reason: "its recorded source tree does not give its own digest" };
  const now = typeof repo === "string" ? sourceTree(repo) : repo;
  if (now.digest === rt.tree.digest) return { status: "exact" };
  return { status: "changed", ...compareSourceTrees(rt.tree.files, now.files) };
}

/** One line for a provenance that is not exact: what is missing, or which files differ and how. */
export function runtimeProvenanceProblem(p: RuntimeProvenance): string | undefined {
  if (p.status === "exact") return undefined;
  if (p.status === "insufficient") return p.reason;
  const part = (label: string, paths: string[]) => (paths.length ? [`${label} ${paths.slice(0, 5).join(", ")}${paths.length > 5 ? ` and ${paths.length - 5} more` : ""}`] : []);
  return `the checkout is not the source tree its runs executed: ${[...part("changed", p.changed), ...part("added", p.added), ...part("removed", p.removed)].join("; ")}`;
}
