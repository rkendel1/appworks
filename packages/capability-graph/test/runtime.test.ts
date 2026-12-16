import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { assessRepository, sourceTree, type ApplicationAssessment } from "@appport/assessment";
import { buildGraph, GraphError, runtimeProvenance, goTestFailure, goTestOutput, goTestVerdict, stateChangesOf, jestAssertions, jestSuiteError, jestVerdict, parseIstanbulCoverage, locateCallSites, outcomeOf, parseGoCoverProfile, RUNTIME_EVIDENCE_FORMAT, sealRuntime, traceLines, dataContract, type CallSites, type RuntimeEvidence, type TestRun } from "../src/index.js";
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
    sealRuntime({ format: RUNTIME_EVIDENCE_FORMAT, plan: "sha256:plan", approval: "a", application: { repository: "r", revision: app.revision }, graph: "sha256:g", assessment: assessment.digest, operation: GET, handler: HANDLER, runner: { toolchain: "go", platform: "p" }, tree: sourceTree(app.repo), runs, scope: { provesSemantics: false, provesAuthorization: false, provesProductionBehavior: false }, ...over });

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

  it("records what a test asserts and whether it held, and keeps a probe's run apart from the application's tests", () => {
    const h = handlerLines();
    const ran = { "server/api/service.go": [[h.startLine, h.startLine + 2]] as Array<[number, number]> };
    const expects = [{ line: 12, text: "await agent.delete(url).expect(404);", status: 404 }];
    const held = run({ expects, assertions: [{ name: "TestGetNote", status: "passed" }] }, ran);
    const probe = run({ node: "probe:server/api/probe_test.go#TestProbe", name: "TestProbe", origin: "probe", outcome: "failed", verdict: "fail", exitCode: 1, expects: [{ line: 3, text: "expect(diff).toEqual({})" }], assertions: [{ name: "TestProbe", status: "failed", failure: "Expected: {} Received: {alias: …}" }] }, ran);
    const g = buildGraph({ assessment, repo: app.repo, callSites, runtime: [evidence([held, probe])] });
    const kinds = g.evidence.filter((e) => e.subject === GET).map((e) => e.kind);
    expect(kinds).toContain("runtime.assertions-held");
    expect(kinds).toContain("runtime.assertion-failed");
    expect(g.evidence.find((e) => e.kind === "runtime.assertions-held")!.statement).toMatch(/expect\(404\)/);
    expect(g.evidence.find((e) => e.kind === "runtime.assertion-failed")!.statement).toMatch(/^AppWorks probe TestProbe failed an assertion: Expected: \{\}/);
    // A probe is not one of the application's tests: no node, no covered-by, even when it executed the handler.
    expect(g.nodes.some((n) => n.id.startsWith("probe:"))).toBe(false);
    expect(g.edges.some((e) => e.kind === "covered-by" && e.to.startsWith("probe:"))).toBe(false);
    expect(g.evidence.find((e) => e.subject === probe.node)!.kind).toBe("runtime.probe-run.failed");
    const trace = traceLines(g, GET).join("\n");
    expect(trace).toMatch(/\[AppWorks probe\] TestProbe: failed.*1 assertion\(s\) failed/);
    expect(trace).toMatch(/\[held\] TestGetNote passed: each assertion it reached held/);
    // A passing probe that ran the handler is not application coverage either, and is no unknown.
    const g2 = buildGraph({ assessment, repo: app.repo, callSites, runtime: [evidence([run({ node: "probe:x#P", name: "P", origin: "probe" }, ran)])] });
    expect(g2.edges.some((e) => e.kind === "covered-by" && e.attributes.exercised)).toBe(false);
    expect(g2.unknowns.some((u) => u.subject === GET && /AppWorks probe P/.test(g2.evidence.find((e) => e.id === u.evidence)!.statement))).toBe(false);
  });

  it("carries what a probe recorded into the graph and the data contract as observed, cited to the run", () => {
    const h = handlerLines();
    const ran = { "server/api/service.go": [[h.startLine, h.startLine + 2]] as Array<[number, number]> };
    const recorded = { label: "get note, failure induced", change: { change: {}, error: "rpc error: induced" } };
    const rt = evidence([run({ node: "probe:server/api/probe_test.go#TestProbe", name: "TestProbe", origin: "probe", stateChanges: [recorded] }, ran), run({ stateChanges: [recorded] }, ran)]);
    const g = buildGraph({ assessment, repo: app.repo, callSites, runtime: [rt] });
    const st = g.evidence.filter((e) => e.kind === "runtime.state-recorded");
    // Only the probe's: an application test's output is not read for state.
    expect(st.map((e) => [e.status, e.subject, e.source])).toEqual([["dynamic", GET, `runtime:${rt.digest}`]]);
    expect(st[0]!.statement).toContain('"get note, failure induced"');
    const c = dataContract(g);
    const op = c.operations.find((o) => o.operation === GET)!;
    expect(op.observations).toEqual([{ runtime: rt.digest, plan: "sha256:plan", test: "TestProbe", outcome: "passed", label: recorded.label, change: recorded.change, evidence: st[0]!.id, status: "observed" }]);
    expect(dataContract(buildGraph({ assessment, repo: app.repo, callSites, runtime: [rt] })).digest).toBe(c.digest);
    // Without runtime evidence there is nothing observed.
    expect(dataContract(buildGraph({ assessment, repo: app.repo, callSites })).operations.find((o) => o.operation === GET)!.observations).toBeUndefined();
  });

  it("gives a test's lastRun from its latest run, whatever the order of the evidence's digests", () => {
    const h = handlerLines();
    const earlier = evidence([run({ startedAt: "2026-12-15T00:00:00Z", outcome: "not-run", verdict: "none", exitCode: null, note: "preparation step install failed" }, {})], { approval: "a1" });
    for (let n = 0; n < 8; n++) {
      // Later evidence with a digest both below and above the earlier one's.
      const later = evidence([run({ startedAt: "2026-12-15T01:00:00Z" }, { "server/api/service.go": [[h.startLine, h.startLine]] })], { approval: `a2-${n}` });
      for (const runtime of [[earlier, later], [later, earlier]]) {
        const g = buildGraph({ assessment, repo: app.repo, callSites, runtime });
        expect(g.nodes.find((x) => x.id === TEST)!.attributes.lastRun).toEqual({ outcome: "passed", runtime: later.digest });
      }
    }
  });

  it("refuses runtime evidence that is tampered with, of another revision, or of another assessment", () => {
    const good = evidence([run({}, {})]);
    expect(() => buildGraph({ assessment, repo: app.repo, runtime: [{ ...good, runs: [] }] })).toThrow(/intact/);
    expect(() => buildGraph({ assessment, repo: app.repo, runtime: [evidence([], { application: { repository: "r", revision: "f".repeat(40) } })] })).toThrow(/ran at/);
    expect(() => buildGraph({ assessment, repo: app.repo, runtime: [evidence([], { assessment: "sha256:" + "1".repeat(64) })] })).toThrow(/planned from assessment/);
  });

  describe("binds to the exact source tree its runs executed", () => {
    // Each case leaves the revision and the assessment as they were (the same HEAD): only the tree differs.
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.email=t@example.invalid", "-c", "user.name=test", ...args], { cwd: app.repo, encoding: "utf8" });
    const store = () => join(app.repo, "store/store.go");
    const carried = (rt: RuntimeEvidence) => buildGraph({ assessment, repo: app.repo, callSites, runtime: [rt] }).sources.filter((x) => x.kind === "runtime");
    const refused = (rt: RuntimeEvidence) => {
      try {
        buildGraph({ assessment, repo: app.repo, callSites, runtime: [rt] });
      } catch (e) {
        return e as GraphError;
      }
      throw new Error("the evidence was carried");
    };
    const recorded = () => evidence([run({}, { "server/api/service.go": [[handlerLines().startLine, handlerLines().startLine]] })]);
    const restore = () => {
      git("reset", "-q", "--hard");
      git("clean", "-qfdx");
    };

    it("carries evidence recorded from a clean tree, built from that clean tree", () => {
      const rt = recorded();
      expect(runtimeProvenance(app.repo, rt)).toEqual({ status: "exact" });
      expect(carried(rt)).toHaveLength(1);
    });

    it("refuses an unstaged edit, even to a file no run executed", () => {
      const rt = recorded();
      try {
        writeFileSync(store(), `${readFileSync(store(), "utf8")}\n// unstaged\n`);
        const e = refused(rt);
        expect(e.code).toBe("RUNTIME_SOURCE_CHANGED");
        expect(e.message).toMatch(/changed store\/store.go/);
      } finally {
        restore();
      }
    });

    it("refuses a staged edit, which git's index and HEAD disagree about but the revision does not", () => {
      const rt = recorded();
      try {
        writeFileSync(store(), `${readFileSync(store(), "utf8")}\n// staged\n`);
        git("add", "store/store.go");
        expect(git("status", "--porcelain")).toMatch(/^M  store\/store.go/m);
        expect(refused(rt).message).toMatch(/changed store\/store.go/);
      } finally {
        restore();
      }
    });

    it("refuses an untracked file, and an ignored generated one", () => {
      const rt = recorded();
      try {
        writeFileSync(join(app.repo, "store/extra.go"), "package store\n");
        expect(refused(rt).message).toMatch(/added store\/extra.go/);
        rmSync(join(app.repo, "store/extra.go"));
        // Ignored by the clone's own exclude file, so git reports a clean tree: the generated file is still an input.
        writeFileSync(join(app.repo, ".git/info/exclude"), "gen/\n");
        const ignoring = recorded();
        mkdirSync(join(app.repo, "gen"));
        writeFileSync(join(app.repo, "gen/schema.go"), "package gen\n");
        expect(git("status", "--porcelain")).toBe("");
        expect(refused(ignoring).message).toMatch(/added gen\/schema.go/);
      } finally {
        writeFileSync(join(app.repo, ".git/info/exclude"), "");
        restore();
      }
    });

    it("refuses a deleted file", () => {
      const rt = recorded();
      try {
        rmSync(store());
        expect(refused(rt).message).toMatch(/removed store\/store.go/);
      } finally {
        restore();
      }
    });

    it("refuses a mode change", () => {
      const rt = recorded();
      try {
        chmodSync(store(), 0o755);
        expect(refused(rt).message).toMatch(/changed store\/store.go/);
      } finally {
        chmodSync(store(), 0o644);
      }
    });

    it("refuses evidence recorded without a source tree as insufficient, and one whose tree does not give its digest", () => {
      const { tree, digest: _, ...legacy } = recorded();
      const old = sealRuntime(legacy as Omit<RuntimeEvidence, "digest">);
      expect(refused(old).code).toBe("RUNTIME_PROVENANCE_INSUFFICIENT");
      expect(refused(old).message).toMatch(/observe the operation again/);
      const forged = evidence([], { tree: { digest: tree!.digest, files: { ...tree!.files, "x.go": "100644 sha256:00" } } });
      expect(refused(forged).code).toBe("RUNTIME_PROVENANCE_INSUFFICIENT");
    });

    it("is carried again once the tree is restored", () => {
      expect(carried(recorded())).toHaveLength(1);
      expect(git("status", "--porcelain", "--ignored")).toBe("");
    });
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
    const named = JSON.stringify({ testResults: [{ status: "failed", assertionResults: [{ fullName: "A > b", status: "failed", failureMessages: ["\u001b[31mexpected 404\u001b[39m got 500"] }, { fullName: "A > c", status: "pending" }, { fullName: "A > d", status: "passed" }] }] });
    expect(jestAssertions(named)).toEqual([{ name: "A > b", status: "failed", failure: "expected 404 got 500" }, { name: "A > d", status: "passed" }]);
    expect(jestAssertions("not json")).toEqual([]);
    expect(jestVerdict("not json")).toBe("none");
    expect(outcomeOf(0, false, jestVerdict(result([])))).toBe("not-run");
  });
});

describe("state changes a probe prints", () => {
  it("reads APPWORKS-STATE lines anywhere in the output and skips malformed ones", async () => {
    const { stateChangesOf } = await import("../src/runtime.js");
    const out = 'stdout | probe.test.ts > x\nAPPWORKS-STATE {"label":"a","change":{"t":{"removed":1,"added":0}}}\nnoise APPWORKS-STATE {bad\nAPPWORKS-STATE {"label":2,"change":{}}\nAPPWORKS-STATE {"label":"b","change":{}}\n';
    expect(stateChangesOf(out)).toEqual([{ label: "a", change: { t: { removed: 1, added: 0 } } }, { label: "b", change: {} }]);
  });
});

describe("go test -json output", () => {
  // Captured from go 1.27.2 (the toolchain Memos pins) with GOPROXY=off: a passing test that prints a state line, a test
  // file that does not compile, and an import no module provides.
  const OK = "{\"Time\":\"2026-12-16T02:44:28.276143093Z\",\"Action\":\"run\",\"Package\":\"example.com/p/ok\",\"Test\":\"TestState\"}\n{\"Time\":\"2026-12-16T02:44:28.276200332Z\",\"Action\":\"output\",\"Package\":\"example.com/p/ok\",\"Test\":\"TestState\",\"Output\":\"=== RUN   TestState\\n\",\"OutputType\":\"frame\"}\n{\"Time\":\"2026-12-16T02:44:28.27622953Z\",\"Action\":\"output\",\"Package\":\"example.com/p/ok\",\"Test\":\"TestState\",\"Output\":\"APPWORKS-STATE {\\\"label\\\":\\\"x\\\",\\\"change\\\":{\\\"memo\\\":{\\\"removed\\\":1,\\\"added\\\":0}}}\\n\"}\n{\"Time\":\"2026-12-16T02:44:28.276241778Z\",\"Action\":\"output\",\"Package\":\"example.com/p/ok\",\"Test\":\"TestState\",\"Output\":\"--- PASS: TestState (0.00s)\\n\",\"OutputType\":\"frame\"}\n{\"Time\":\"2026-12-16T02:44:28.276244514Z\",\"Action\":\"pass\",\"Package\":\"example.com/p/ok\",\"Test\":\"TestState\",\"Elapsed\":0}";
  const BUILD = "{\"ImportPath\":\"example.com/p/build [example.com/p/build.test]\",\"Action\":\"build-output\",\"Output\":\"# example.com/p/build [example.com/p/build.test]\\n\"}\n{\"ImportPath\":\"example.com/p/build [example.com/p/build.test]\",\"Action\":\"build-output\",\"Output\":\"build/b_test.go:5:33: undefined: undefinedThing\\n\"}\n{\"ImportPath\":\"example.com/p/build [example.com/p/build.test]\",\"Action\":\"build-fail\"}\n{\"Time\":\"2026-12-16T02:44:28.353129234Z\",\"Action\":\"start\",\"Package\":\"example.com/p/build\"}\n{\"Time\":\"2026-12-16T02:44:28.353177941Z\",\"Action\":\"output\",\"Package\":\"example.com/p/build\",\"Output\":\"FAIL\\texample.com/p/build [build failed]\\n\",\"OutputType\":\"frame\"}\n{\"Time\":\"2026-12-16T02:44:28.353194895Z\",\"Action\":\"fail\",\"Package\":\"example.com/p/build\",\"Elapsed\":0,\"FailedBuild\":\"example.com/p/build [example.com/p/build.test]\"}";
  const SETUP = "go: finding module for package example.org/not/available\n{\"ImportPath\":\"example.org/not/available\",\"Action\":\"build-output\",\"Output\":\"# example.com/p/setup\\n\"}\n{\"ImportPath\":\"example.org/not/available\",\"Action\":\"build-output\",\"Output\":\"setup/s_test.go:6:2: cannot find module providing package example.org/not/available: module lookup disabled by GOPROXY=off\\n\"}\n{\"ImportPath\":\"example.org/not/available\",\"Action\":\"build-fail\"}\n{\"Time\":\"2026-12-16T02:44:28.384145319Z\",\"Action\":\"start\",\"Package\":\"example.com/p/setup\"}\n{\"Time\":\"2026-12-16T02:44:28.38419573Z\",\"Action\":\"output\",\"Package\":\"example.com/p/setup\",\"Output\":\"FAIL\\texample.com/p/setup [setup failed]\\n\",\"OutputType\":\"frame\"}\n{\"Time\":\"2026-12-16T02:44:28.384204294Z\",\"Action\":\"fail\",\"Package\":\"example.com/p/setup\",\"Elapsed\":0,\"FailedBuild\":\"example.org/not/available\"}";

  it("decodes what the test printed, so a probe's state lines are read from go's events", () => {
    expect(goTestOutput(OK)).toContain('APPWORKS-STATE {"label":"x"');
    expect(stateChangesOf(goTestOutput(OK))).toEqual([{ label: "x", change: { memo: { removed: 1, added: 0 } } }]);
    // Read raw, the line is JSON-escaped inside an event and is not a state line.
    expect(stateChangesOf(OK)).toEqual([]);
  });

  it("tells a package that did not compile from one whose modules did not resolve, and from a test that ran", () => {
    expect(goTestFailure(BUILD)).toBe("build");
    expect(goTestFailure(SETUP)).toBe("setup");
    expect(goTestFailure(OK)).toBeUndefined();
    expect(goTestVerdict(BUILD, "TestBroken")).toBe("none");
    expect(outcomeOf(1, false, goTestVerdict(BUILD, "TestBroken"))).toBe("incomplete");
  });
});

