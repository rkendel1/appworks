import { beforeAll, describe, expect, it } from "vitest";
import { assessRepository, type ApplicationAssessment } from "@appport/assessment";
import { buildGraph, goTestVerdict, jestSuiteError, jestVerdict, parseIstanbulCoverage, locateCallSites, outcomeOf, parseGoCoverProfile, RUNTIME_EVIDENCE_FORMAT, sealRuntime, traceLines, type CallSites, type RuntimeEvidence, type TestRun } from "../src/index.js";
import { notesApp } from "./notes-app.js";

const GET = "operation:notes.api.NoteService.GetNote";
const HANDLER = "function:server/api:APIService.GetNote";
const TEST = "test:server/api/service_test.go#TestGetNote";

describe("reading a Go test run", () => {
  it("parses a -coverpkg profile into repository-relative executed blocks, counting a repeated block once", () => {
    const profile = ["mode: set", "example.com/notes/store/store.go:28.70,31.2 3 1", "example.com/notes/store/store.go:28.70,31.2 3 0", "example.com/notes/store/store.go:40.2,42.3 1 0", "example.com/other/x.go:1.1,2.2 1 1", ""].join("\n");
    expect(parseGoCoverProfile(profile, "example.com/notes", "sha256:x")).toEqual({ mode: "set", profileDigest: "sha256:x", blocks: 2, executedBlocks: 1, executed: { "store/store.go": [[28, 31]] } });
  });

  it("separates a test's own verdict from the process's exit: exit 0 without a verdict is not a pass", () => {
    const events = ['{"Action":"run","Test":"TestA"}', '{"Action":"pass","Test":"TestA/sub"}', '{"Action":"fail","Test":"TestA"}', "build output", '{"Action":"pass"}'].join("\n");
    expect(goTestVerdict(events, "TestA")).toBe("fail");
    expect(goTestVerdict(events, "TestB")).toBe("none");
    expect(outcomeOf(0, false, "pass")).toBe("passed");
    expect(outcomeOf(0, false, "none")).toBe("not-run");
    expect(outcomeOf(1, false, "fail")).toBe("failed");
    expect(outcomeOf(1, false, "none")).toBe("incomplete");
    expect(outcomeOf(null, true, "pass")).toBe("timed-out");
  });
});

describe("joining runtime evidence to the graph", () => {
  let app: ReturnType<typeof notesApp>;
  let assessment: ApplicationAssessment;
  let callSites: CallSites;
  const handlerLines = () => {
    const g = buildGraph({ assessment, repo: app.repo, callSites });
    return g.nodes.find((n) => n.id === HANDLER)!.attributes.range as { startLine: number; endLine: number };
  };
  const run = (over: Partial<TestRun>, executed: Record<string, Array<[number, number]>>): TestRun => ({
    node: TEST,
    name: "TestGetNote",
    argv: ["go", "test"],
    startedAt: "2026-12-15T00:00:00Z",
    durationMs: 10,
    exitCode: 0,
    signal: null,
    outcome: "passed",
    verdict: "pass",
    coverage: { mode: "set", profileDigest: "sha256:p", blocks: 10, executedBlocks: Object.values(executed).flat().length, executed },
    outputTail: "",
    outputDigest: "sha256:o",
    ...over
  });
  const evidence = (runs: TestRun[], over: Partial<RuntimeEvidence> = {}): RuntimeEvidence =>
    sealRuntime({ format: RUNTIME_EVIDENCE_FORMAT, plan: "sha256:plan", approval: "a", application: { repository: "r", revision: app.revision }, graph: "sha256:g", assessment: assessment.digest, operation: GET, handler: HANDLER, runner: { toolchain: "go", platform: "p" }, runs, scope: { provesSemantics: false, provesAuthorization: false, provesProductionBehavior: false }, ...over });

  beforeAll(() => {
    app = notesApp();
    assessment = assessRepository(app.repo);
    callSites = locateCallSites(assessment, app.repo).callSites!;
  });

  it("makes a passing run that executed the handler support coverage, and marks what ran", () => {
    const h = handlerLines();
    const g = buildGraph({ assessment, repo: app.repo, callSites, runtime: [evidence([run({}, { "server/api/service.go": [[h.startLine, h.startLine + 2]] })])] });
    expect(g.edges.find((e) => e.kind === "covered-by" && e.to === TEST)).toMatchObject({ status: "dynamic", attributes: { exercised: true } });
    expect(g.nodes.find((n) => n.id === HANDLER)).toMatchObject({ status: "dynamic", attributes: { executedBy: ["TestGetNote"] } });
    // The reaches edge records that its target ran during the test, without being upgraded by it.
    const reaches = g.edges.find((e) => e.kind === "reaches" && e.from === GET && e.to === HANDLER)!;
    expect(reaches.attributes.executedDuring).toEqual(["TestGetNote"]);
    expect(reaches.status).not.toBe("dynamic");
    expect(traceLines(g, GET).join("\n")).toMatch(/executed by TestGetNote/);
  });

  it("keeps a failing run, or a passing one that never reached the handler, as an unknown and not as coverage", () => {
    const h = handlerLines();
    for (const r of [run({ outcome: "failed", verdict: "fail", exitCode: 1 }, { "server/api/service.go": [[h.startLine, h.startLine]] }), run({}, { "store/store.go": [[1, 2]] })]) {
      const g = buildGraph({ assessment, repo: app.repo, callSites, runtime: [evidence([r])] });
      expect(g.edges.find((e) => e.kind === "covered-by" && e.to === TEST)?.status).not.toBe("dynamic");
      const unknown = g.unknowns.filter((u) => u.subject === GET).map((u) => g.evidence.find((e) => e.id === u.evidence)!.statement);
      expect(unknown.some((s) => /does not establish that a passing test exercises/.test(s))).toBe(true);
    }
  });

  it("refuses runtime evidence that is tampered with, of another revision, or of another assessment", () => {
    const good = evidence([run({}, {})]);
    expect(() => buildGraph({ assessment, repo: app.repo, runtime: [{ ...good, runs: [] }] })).toThrow(/intact/);
    expect(() => buildGraph({ assessment, repo: app.repo, runtime: [evidence([], { application: { repository: "r", revision: "f".repeat(40) } })] })).toThrow(/ran at/);
    expect(() => buildGraph({ assessment, repo: app.repo, runtime: [evidence([], { assessment: "sha256:" + "1".repeat(64) })] })).toThrow(/planned from assessment/);
  });
});

describe("jest runtime evidence", () => {
  it("reads Istanbul statement coverage inside the clone, repository-relative", () => {
    const text = JSON.stringify({
      "/clone/backend/src/a.ts": { path: "/clone/backend/src/a.ts", statementMap: { "0": { start: { line: 3 }, end: { line: 3 } }, "1": { start: { line: 7 }, end: { line: 9 } } }, s: { "0": 2, "1": 0 } },
      "/elsewhere/lib.ts": { path: "/elsewhere/lib.ts", statementMap: { "0": { start: { line: 1 }, end: { line: 1 } } }, s: { "0": 1 } }
    });
    const c = parseIstanbulCoverage(text, "/clone", "sha256:x");
    expect(c).toEqual({ mode: "istanbul-statements", profileDigest: "sha256:x", blocks: 2, executedBlocks: 1, executed: { "backend/src/a.ts": [[3, 3]] } });
  });

  it("takes the verdict from jest's own result, not the exit code", () => {
    const result = (statuses: string[], status = "passed") => JSON.stringify({ testResults: [{ status, assertionResults: statuses.map((s) => ({ status: s })) }] });
    expect(jestVerdict(result(["passed", "pending"]))).toBe("pass");
    expect(jestVerdict(result(["passed", "failed"]))).toBe("fail");
    expect(jestVerdict(result(["pending", "pending"]))).toBe("skip");
    // -t matched nothing: no test ran.
    expect(jestVerdict(result([]))).toBe("none");
    // The suite failed to load: no test ran, so no test failed. The run is incomplete, and jestSuiteError says why.
    expect(jestVerdict(result([], "failed"))).toBe("none");
    expect(outcomeOf(1, false, jestVerdict(result([], "failed")))).toBe("incomplete");
    const loadFailure = JSON.stringify({ testResults: [{ status: "failed", message: "  \u001b[1m● Test suite failed to run\u001b[22m\n\n    Must use import to load ES Module: x.js\n", assertionResults: [] }] });
    expect(jestSuiteError(loadFailure)).toBe("the test suite failed to load, so no test ran: ● Test suite failed to run Must use import to load ES Module: x.js");
    expect(jestSuiteError(result(["passed", "failed"]))).toBeUndefined();
    expect(jestVerdict("not json")).toBe("none");
    expect(outcomeOf(0, false, jestVerdict(result([])))).toBe("not-run");
  });
});
