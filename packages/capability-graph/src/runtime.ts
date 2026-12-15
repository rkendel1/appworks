/**
 * Runtime evidence: what an approved test run executed, as data the graph can join. Everything here is pure: the run
 * itself happens in the workspace's runner, under an approval of an exact observation plan (`appworks.observation-plan/1`).
 *
 * What a run shows, and what it does not: a test passed or failed at a revision, and which statements ran while it ran.
 * It does not show that the code is correct, that authorization is right, or how production behaves; a statement that
 * ran during a test may have run for the test's setup rather than for the operation's request.
 */
import { digestOf } from "@appport/protocol";

export const OBSERVATION_PLAN_FORMAT = "appworks.observation-plan/1";
export const RUNTIME_EVIDENCE_FORMAT = "appworks.runtime-evidence/1";

/** One test to run for an operation: a test node of the graph covering it. */
export interface PlannedTest {
  /** The graph's test node, `test:<path>#<Name>`. */
  node: string;
  name: string;
  path: string;
  /** The Go package directory the test is in, relative to the repository root. */
  package: string;
  /** The exact argv, run in a fresh clone at the plan's revision. `{coverprofile}` is replaced by a path the runner owns. */
  argv: string[];
}

export interface ObservationPlan {
  format: typeof OBSERVATION_PLAN_FORMAT;
  application: { repository: string; revision: string };
  graph: string;
  assessment: string;
  operation: string;
  /** The handler the operation's tests must execute for coverage to count as exercising it. */
  handler: string;
  language: "go";
  tests: PlannedTest[];
  /**
   * The whole environment the tests see: these variables, nothing inherited but `PATH`'s value. Values are paths and
   * switches, never credentials; the plan is shown verbatim to whoever approves it.
   */
  environment: Record<string, string>;
  isolation: string[];
  limits: { timeoutSeconds: number; outputBytes: number };
  scope: { executesApplicationCode: true; network: "not isolated by AppWorks; GOPROXY=off" };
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
  /** The `go test -json` verdict of this test itself, distinct from the process's exit. */
  verdict: "pass" | "fail" | "skip" | "none";
  coverage?: RunCoverage;
  /** The last bytes of the output, for a person; the whole output's digest. */
  outputTail: string;
  outputDigest: string;
  note?: string;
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
  runs: TestRun[];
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
