/**
 * The TypeScript observation path end to end: `plan-observation` builds a jest plan for a NestJS route (pnpm install
 * offline, build of the dependency packages, one jest run per literal test name), a `run-tests` approval of exactly that
 * plan, `observe` runs it in a fresh clone, the runtime evidence is stored, and `map` joins it to the graph.
 *
 * Nothing here downloads or runs real tools. pnpm, the node candidates and jest are test doubles
 * (`fixtures/ts-observe/`): fake node executables of chosen versions that report their version and delegate to the node
 * running these tests, a pnpm that refuses what an offline pnpm in a fresh HOME refuses and lays out jest where the
 * linker would, and a jest that writes jest-shaped results and Istanbul coverage, behaving per test name as told. Each
 * records its calls, so the tests can see what the plan made them do.
 *
 * The three failures of the first HedgeDoc runs (docs/restart/evidence/hedgedoc/README.md) are cases here: the pnpm
 * metadata cache missing in the run's fresh HOME (the install requires the listed --cache-dir), jest in the root's
 * node_modules under `nodeLinker: hoisted`, and a node other than the one `.nvmrc` pins.
 */
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { intact, traceLines, type CapabilityGraph, type ObservationPlan, type RuntimeEvidence } from "@appport/capability-graph";
import type { ArtifactRecord, Project, Workspace } from "../src/index.js";
import { OPERATOR, VIEWER, openWorkspace, repositoryOf, step, tempDir } from "./helpers.js";

const GET = "operation:http.get-notes-id";
const HANDLER = "function:backend/src/notes.controller.ts:NotesController.getNote";
const SPEC = "backend/test/notes.e2e-spec.ts";
const FIXTURES = join(import.meta.dirname, "fixtures", "ts-observe");

/** The e2e tests of the backend, each requesting the route, and what the fake jest does when it is selected. */
const BEHAVIORS: Record<string, string> = {
  "reads a note": "pass",
  "rejects a missing note": "fail",
  "reads a cached note": "elsewhere",
  "reads a note under a coverage threshold": "threshold",
  "reads a note before the module loads": "load-error",
  "reads a note jest does not see": "no-match",
  "reads no note": "empty",
  "reads a note slowly": "hang",
  "reads a note and ignores SIGTERM": "stubborn",
  "reads a note and crashes": "crash"
};
const testNode = (name: string) => `test:${SPEC}#Notes > ${name}`;

/** A pnpm workspace: a NestJS-shaped `backend` (one route, its e2e spec) depending on a `commons` package with a build. */
function application(options: { hoisted?: boolean; pin?: string; lockfile?: boolean } = {}): Record<string, string> {
  return {
    "package.json": JSON.stringify({ name: "notes-workspace", private: true }, null, 2) + "\n",
    "pnpm-workspace.yaml": `packages:\n  - backend\n  - commons\n${options.hoisted ? "nodeLinker: hoisted\n" : ""}`,
    ...(options.lockfile === false ? {} : { "pnpm-lock.yaml": "lockfileVersion: '9.0'\n\nimporters:\n  backend:\n    dependencies:\n      commons:\n        specifier: workspace:*\n        version: link:../commons\n  commons: {}\n" }),
    ".nvmrc": `${options.pin ?? "24.20.0"}\n`,
    "commons/package.json": JSON.stringify({ name: "commons", version: "1.0.0", main: "dist/index.js", scripts: { build: "tsc" } }, null, 2) + "\n",
    "commons/src/index.ts": "export const greeting = 'hi';\n",
    "backend/package.json": JSON.stringify({ name: "backend", version: "1.0.0", scripts: { "test:e2e": "jest --config jest-e2e.json" }, dependencies: { "@nestjs/common": "11.0.0", "@nestjs/core": "11.0.0", commons: "workspace:*" }, devDependencies: { jest: "29.7.0" } }, null, 2) + "\n",
    "backend/jest-e2e.json": JSON.stringify({ rootDir: ".", testRegex: ".e2e-spec.ts$", transform: { "^.+\\.ts$": "ts-jest" } }) + "\n",
    "backend/src/app.module.ts": "import { Module } from '@nestjs/common';\nimport { NotesController } from './notes.controller';\n@Module({ controllers: [NotesController] })\nexport class AppModule {}\n",
    "backend/src/notes.controller.ts": `import { Controller, Get, Param } from '@nestjs/common';
import { NotesService } from './notes.service';

@Controller('notes')
export class NotesController {
  constructor(private notesService: NotesService) {}

  @Get(':id')
  async getNote(@Param('id') id: string): Promise<unknown> {
    return this.notesService.getNote(id);
  }
}
`,
    "backend/src/notes.service.ts": "import { greeting } from 'commons';\nexport class NotesService {\n  async getNote(id: string): Promise<unknown> {\n    return { id, greeting };\n  }\n}\n",
    // Every literal test requests the route; the last one's name is a variable, so no runner could select it by name.
    [SPEC]: `describe('Notes', () => {\n${Object.keys(BEHAVIORS)
      .map((t) => `  it('${t}', async () => {\n    await agent.get('/notes/1').expect(200);\n  });\n`)
      .join("")}  it(title, async () => {\n    await agent.get('/notes/2').expect(200);\n  });\n});\n`
  };
}

interface LogEntry {
  tool: "pnpm" | "jest";
  step?: string;
  argv: string[];
  cwd: string;
  home: string;
  tmp?: string;
  node: string | null;
  execArgv?: string[];
  env?: string[];
}

/**
 * The fake toolchain: node candidates 22.9.0, 24.10.0 and 24.22.3 (each `node` in its own directory, as the plan's PATH
 * names the selected one's directory), pnpm as an executable or as a `pnpm.cjs` run by the selected node, a store and a
 * metadata cache, and a control directory whose `control.json` steers pnpm and jest and whose `log.jsonl` they append to.
 */
function toolchain(pnpmForm: "cjs" | "executable" = "cjs") {
  const root = tempDir("ws-tsobs-tools-");
  const control = join(root, "control");
  mkdirSync(join(control, "store"), { recursive: true });
  mkdirSync(join(control, "cache", "metadata", "registry.npmjs.org"), { recursive: true });
  writeFileSync(join(control, "cache", "metadata", "registry.npmjs.org", "jest.json"), "{}");
  const node = (version: string) => {
    const dir = join(root, `node-${version}`);
    mkdirSync(dir);
    const path = join(dir, "node");
    writeFileSync(path, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo v${version}; exit 0; fi\nFAKE_NODE_VERSION=${version}\nexport FAKE_NODE_VERSION\nexec ${JSON.stringify(process.execPath)} "$@"\n`);
    chmodSync(path, 0o755);
    return path;
  };
  const nodes = { "22.9.0": node("22.9.0"), "24.10.0": node("24.10.0"), "24.22.3": node("24.22.3") };
  const start = `import(${JSON.stringify(pathToFileURL(join(FIXTURES, "fake-pnpm.mjs")).href)}).then((m) => m.run(${JSON.stringify(control)}));\n`;
  const pnpm = pnpmForm === "cjs" ? join(root, "pnpm.cjs") : join(root, "pnpm");
  writeFileSync(pnpm, pnpmForm === "cjs" ? start : `#!${process.execPath}\n${start}`);
  chmodSync(pnpm, 0o755);
  const set = (settings: { install?: string; build?: string; tests?: Record<string, string> }) => writeFileSync(join(control, "control.json"), JSON.stringify(settings));
  set({});
  return {
    control,
    nodes,
    pnpm,
    cache: join(control, "cache"),
    store: join(control, "store"),
    set,
    log: (): LogEntry[] => (existsSync(join(control, "log.jsonl")) ? readFileSync(join(control, "log.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as LogEntry) : []),
    env: { APPWORKS_PNPM: pnpm, APPWORKS_NODE: Object.values(nodes).join(delimiter) }
  };
}

const saved = { APPWORKS_PNPM: process.env.APPWORKS_PNPM, APPWORKS_NODE: process.env.APPWORKS_NODE, APPWORKS_OBSERVE_SECRET: process.env.APPWORKS_OBSERVE_SECRET };
beforeEach(() => {
  process.env.APPWORKS_OBSERVE_SECRET = "ts-s3cr3t-value";
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

/** A workspace with a project of `files` assessed with scanner 2 and mapped, its tools named in the environment. */
async function mapped(files: Record<string, string>, tools: ReturnType<typeof toolchain>) {
  Object.assign(process.env, tools.env);
  const { mirror, sha } = repositoryOf(files);
  const home = tempDir("ws-tsobs-home-");
  const ws = await openWorkspace({ home });
  const p = await ws.createProject(OPERATOR, { provider: "git", owner: "example", name: "notes", url: "https://github.com/example/notes", fetchFrom: mirror, ref: "main" });
  for (const name of ["acquire", "pin", "inspect", "discover"]) await step(ws, OPERATOR, p.id, name);
  await step(ws, OPERATOR, p.id, "assess", { scanner: "2" });
  await step(ws, OPERATOR, p.id, "map");
  return { ws, home, id: p.id, sha };
}

const artifacts = async (ws: Workspace, id: string, kind: string) => (await ws.records<ArtifactRecord>(OPERATOR, "Artifact", id)).filter((a) => a.kind === kind).sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
const readStored = <T>(home: string, record: ArtifactRecord) => JSON.parse(readFileSync(join(home, record.path), "utf8")) as T;

async function plan(ws: Workspace, home: string, id: string, input: Record<string, string>): Promise<ObservationPlan> {
  const p = (await step(ws, OPERATOR, id, "plan-observation", { operation: GET, ...input })) as Project;
  const record = (await artifacts(ws, id, "observation-plan")).find((a) => a.id === p.current.observationPlan)!;
  const body = readStored<ObservationPlan>(home, record);
  expect(body.digest).toBe(record.digest);
  return body;
}

/** Approves run-tests of exactly `planned`, observes, and returns the project and the evidence that run stored. */
async function observeApproved(ws: Workspace, home: string, id: string, planned: ObservationPlan) {
  const { subject } = await ws.approvalSubject(OPERATOR, id, "run-tests");
  expect(subject).toBe(planned.digest);
  await ws.approve(OPERATOR, id, { action: "run-tests", subject });
  const before = new Set((await artifacts(ws, id, "runtime-evidence")).map((a) => a.id));
  const project = (await step(ws, OPERATOR, id, "observe")) as Project;
  const record = (await artifacts(ws, id, "runtime-evidence")).find((a) => !before.has(a.id))!;
  const evidence = readStored<RuntimeEvidence>(home, record);
  return { project, record, evidence };
}

const run = (evidence: RuntimeEvidence, name: string) => evidence.runs.find((r) => r.node === testNode(name))!;
const coveredBy = (g: CapabilityGraph, name: string) => g.edges.find((e) => e.kind === "covered-by" && e.from === GET && e.to === testNode(name))!;

describe("observing a TypeScript route's jest tests under approval", () => {
  it("plans for the pinned node and the isolated linker, runs only the approved plan once, keeps every run, and joins what passed and ran the handler", async () => {
    const tools = toolchain("cjs");
    const { ws, home, id, sha } = await mapped(application(), tools);
    try {
      // A first plan, whose dependency build fails.
      tools.set({ build: "fail" });
      const first = await plan(ws, home, id, { timeout: "5" });
      expect(first).toMatchObject({ language: "typescript", operation: GET, handler: HANDLER, application: { revision: sha }, limits: { timeoutSeconds: 5 } });
      const node24 = tools.nodes["24.22.3"];
      expect(first.prepare).toEqual([
        { name: "install", argv: [node24, tools.pnpm, "install", "--offline", "--frozen-lockfile", "--ignore-scripts", "--store-dir", tools.store, "--cache-dir", tools.cache, "--filter", "backend..."] },
        { name: "build-dependencies", argv: [node24, tools.pnpm, "--filter", "backend^...", "run", "--if-present", "build"] }
      ]);
      // Every literal test, each alone by its own anchored name; the test named by a variable is left out.
      expect(first.tests.map((t) => t.node)).toEqual(Object.keys(BEHAVIORS).map(testNode).sort());
      for (const t of first.tests) {
        expect(t.package).toBe("backend");
        expect(t.argv).toEqual(["node", "--experimental-vm-modules", "node_modules/jest/bin/jest.js", "--config", "jest-e2e.json", "--runTestsByPath", "test/notes.e2e-spec.ts", "-t", `^Notes ${t.node.split(" > ")[1]}$`, "--ci", "--runInBand", "--coverage", "--coverageReporters=json", "--coverageDirectory={coverdir}", "--json", "--outputFile={result}"]);
      }
      // The selected node is the first candidate of the pinned major at or above the pin: not 22.9.0, not 24.10.0.
      expect(first.environment).toEqual({ PATH: `${join(node24, "..")}${delimiter}${process.env.PATH}`, HOME: "{home}", TMPDIR: "{home}", CI: "true", NODE_ENV: "test" });
      expect(first.isolation.join("\n")).toMatch(/node 24\.22\.3, as \.nvmrc pins 24\.20\.0/);

      // Nothing runs without an approval of exactly this plan, and a viewer cannot grant one.
      await expect(step(ws, OPERATOR, id, "observe")).rejects.toMatchObject({ code: "APPROVAL_REQUIRED" });
      expect(tools.log()).toEqual([]);
      const subject = await ws.approvalSubject(OPERATOR, id, "run-tests");
      expect(subject.subject).toBe(first.digest);
      expect(subject.description).toContain(`--cache-dir ${tools.cache}`);
      expect(subject.description).toContain(`(in backend) node --experimental-vm-modules node_modules/jest/bin/jest.js`);
      expect(subject.description).not.toMatch(/s3cr3t/);
      await expect(ws.approve(VIEWER, id, { action: "run-tests", subject: subject.subject })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
      await expect(ws.approve(OPERATOR, id, { action: "run-tests", subject: "sha256:" + "0".repeat(64) })).rejects.toMatchObject({ code: "APPROVAL_SUBJECT_MISMATCH" });

      // Setup failure: the build fails, so no test runs, and each says why.
      const failed = await observeApproved(ws, home, id, first);
      expect(failed.project.condition.reasons.map((r) => r.code)).toContain("RUNTIME_TESTS_NOT_PASSED");
      expect(failed.evidence.prepared!.map((x) => [x.name, x.exitCode])).toEqual([["install", 0], ["build-dependencies", 2]]);
      expect(failed.evidence.prepared![1]!.outputTail).toMatch(/error TS2304/);
      for (const r of failed.evidence.runs) expect(r).toMatchObject({ outcome: "not-run", verdict: "none", exitCode: null, note: "preparation step build-dependencies failed" });
      expect(failed.record.summary).toMatchObject({ outcomes: { "not-run": 10 } });
      expect(tools.log().map((e) => e.step ?? e.tool)).toEqual(["install", "build"]);
      // One approval, one run; planning the same inputs again gives the same plan, whose approval is spent.
      await expect(step(ws, OPERATOR, id, "observe")).rejects.toMatchObject({ code: "APPROVAL_CONSUMED" });
      expect((await plan(ws, home, id, { timeout: "5" })).digest).toBe(first.digest);
      await expect(ws.approve(OPERATOR, id, { action: "run-tests", subject: first.digest })).rejects.toMatchObject({ code: "APPROVAL_CONSUMED" });

      // A failed setup establishes nothing.
      await step(ws, OPERATOR, id, "map");
      const g1 = (await ws.graph(OPERATOR, id)).body;
      expect(g1.edges.filter((e) => e.kind === "covered-by" && e.status === "dynamic")).toEqual([]);

      // A second plan (another timeout, so another digest) once the build works: every test runs, each alone.
      tools.set({ tests: Object.fromEntries(Object.entries(BEHAVIORS).map(([k, v]) => [`Notes ${k}`, v])) });
      const second = await plan(ws, home, id, { timeout: "2" });
      expect(second.digest).not.toBe(first.digest);
      await expect(step(ws, OPERATOR, id, "observe")).rejects.toMatchObject({ code: "APPROVAL_REQUIRED" });
      const ran = await observeApproved(ws, home, id, second);
      const evidence = ran.evidence;
      expect(ran.record.digest).toBe(evidence.digest);
      expect(intact(evidence)).toBe(true);
      expect(evidence).toMatchObject({ plan: second.digest, operation: GET, handler: HANDLER, application: { revision: sha }, runner: { toolchain: "node v24.22.3" } });
      expect(evidence.approval).not.toBe(failed.evidence.approval);
      expect(evidence.prepared!.map((x) => [x.name, x.exitCode])).toEqual([["install", 0], ["build-dependencies", 0]]);

      // Exit status and jest's own verdict, per test.
      const outcome = (name: string) => {
        const r = run(evidence, name);
        return { outcome: r.outcome, verdict: r.verdict, exitCode: r.exitCode, ...(r.note ? { note: r.note } : {}) };
      };
      expect(outcome("reads a note")).toEqual({ outcome: "passed", verdict: "pass", exitCode: 0 });
      expect(outcome("rejects a missing note")).toEqual({ outcome: "failed", verdict: "fail", exitCode: 1 });
      expect(outcome("reads a cached note")).toEqual({ outcome: "passed", verdict: "pass", exitCode: 0 });
      expect(outcome("reads a note under a coverage threshold")).toEqual({ outcome: "incomplete", verdict: "pass", exitCode: 1 });
      expect(outcome("reads a note before the module loads")).toMatchObject({ outcome: "incomplete", verdict: "none", exitCode: 1 });
      // The runner's own reason comes before the missing coverage it explains, and a long output keeps its head.
      expect(run(evidence, "reads a note before the module loads").note).toMatch(/^the test suite failed to load, so no test ran: ● Test suite failed to run Cannot find module 'commons'.*; no coverage was written$/);
      expect(run(evidence, "reads a note before the module loads").outputHead).toMatch(/^SETUP ERROR: migrations folder not found/);
      expect(run(evidence, "reads a note before the module loads").outputTail).not.toMatch(/SETUP ERROR/);
      expect(outcome("reads a note jest does not see")).toEqual({ outcome: "skipped", verdict: "skip", exitCode: 0 });
      expect(outcome("reads no note")).toEqual({ outcome: "not-run", verdict: "none", exitCode: 0, note: "jest ran no test by this name" });
      expect(outcome("reads a note slowly")).toMatchObject({ outcome: "timed-out", note: "timed out after 2s" });
      expect(run(evidence, "reads a note slowly").signal).toBe("SIGTERM");
      // A test that outlives SIGTERM does not hold the run: it is killed, and the remaining tests still run.
      expect(outcome("reads a note and ignores SIGTERM")).toMatchObject({ outcome: "timed-out", note: "timed out after 2s" });
      expect(run(evidence, "reads a note and ignores SIGTERM")).toMatchObject({ signal: "SIGKILL" });
      expect(run(evidence, "reads a note and ignores SIGTERM").outputTail).toMatch(/SIGTERM: closing the application/);
      expect(outcome("reads a note and crashes")).toEqual({ outcome: "incomplete", verdict: "none", exitCode: 134, note: "jest wrote no result file; no coverage was written" });
      expect(run(evidence, "reads a note and crashes").outputTail).toMatch(/heap out of memory/);
      expect(ran.record.summary).toMatchObject({ outcomes: { passed: 2, failed: 1, incomplete: 3, skipped: 1, "not-run": 1, "timed-out": 2 } });
      expect(ran.project.condition.reasons.find((r) => r.code === "RUNTIME_TESTS_NOT_PASSED")!.message).toMatch(/Notes > rejects a missing note failed/);
      // Istanbul coverage, repository-relative: the passing test ran the handler's lines; the cached read only the import.
      expect(run(evidence, "reads a note").coverage!.executed["backend/src/notes.controller.ts"]).toContainEqual([10, 10]);
      expect(run(evidence, "reads a cached note").coverage!.executed["backend/src/notes.controller.ts"]).toEqual([[1, 1]]);
      expect(JSON.stringify(evidence)).not.toMatch(/s3cr3t/);

      // What the tools were made to do: install from the listed store and metadata cache in the run's own empty HOME,
      // under the pinned node; then the build; then one jest per test, each given only its own -t.
      const log = tools.log().slice(2);
      const install = log[0]!;
      expect(install).toMatchObject({ tool: "pnpm", step: "install", node: "24.22.3" });
      expect(install.home).toMatch(/\/observe-[^/]+\/scratch\/home$/);
      expect(install.cwd).toBe(join(install.home, "..", "..", "clone"));
      expect(install.argv[install.argv.indexOf("--cache-dir") + 1]).toBe(tools.cache);
      expect(log[1]).toMatchObject({ tool: "pnpm", step: "build", filter: "backend^...", node: "24.22.3", home: install.home });
      const jest = log.slice(2);
      expect(jest.map((e) => e.tool)).toEqual(Array(10).fill("jest"));
      expect(jest.map((e) => e.argv[e.argv.indexOf("-t") + 1])).toEqual(second.tests.map((t) => `^Notes ${t.node.split(" > ")[1]}$`));
      for (const e of jest) {
        expect(e.argv.filter((a) => a === "-t")).toHaveLength(1);
        expect(e).toMatchObject({ node: "24.22.3", cwd: join(install.cwd, "backend"), home: install.home, tmp: install.home });
        expect(e.execArgv).toContain("--experimental-vm-modules");
        expect(e.env).not.toContain("APPWORKS_OBSERVE_SECRET");
        expect(e.env!.filter((k) => !["PWD", "SHLVL", "_", "OLDPWD"].includes(k))).toEqual(["CI", "FAKE_NODE_VERSION", "HOME", "NODE_ENV", "PATH", "TMPDIR"]);
      }
      // The clone the tests ran in is gone.
      expect(existsSync(install.cwd)).toBe(false);

      // Both runs are kept, each re-readable and identified by its digest: the failed setup is not replaced by the later run.
      const stored = await artifacts(ws, id, "runtime-evidence");
      expect(stored.map((a) => a.digest)).toEqual([failed.evidence.digest, evidence.digest]);
      for (const a of stored) {
        const again = readStored<RuntimeEvidence>(home, a);
        expect(again.digest).toBe(a.digest);
        expect(intact(again)).toBe(true);
      }
      expect(readStored<RuntimeEvidence>(home, stored[0]!)).toEqual(failed.evidence);

      // Mapping joins both. Only a test that passed and executed the handler makes the coverage dynamic.
      await step(ws, OPERATOR, id, "map");
      const g = (await ws.graph(OPERATOR, id)).body;
      expect(g.sources.filter((s) => s.kind === "runtime").map((s) => s.digest).sort()).toEqual([failed.evidence.digest, evidence.digest].sort());
      expect(coveredBy(g, "reads a note")).toMatchObject({ status: "dynamic", attributes: { exercised: true } });
      for (const name of Object.keys(BEHAVIORS).filter((n) => n !== "reads a note")) expect(coveredBy(g, name).status).toBe("inferred");
      expect(g.nodes.find((n) => n.id === HANDLER)).toMatchObject({ status: "dynamic", attributes: { executedBy: ["Notes > reads a note", "Notes > reads a note under a coverage threshold", "Notes > rejects a missing note"] } });
      expect(g.nodes.find((n) => n.id === testNode("reads a note"))!.attributes.lastRun).toEqual({ outcome: "passed", runtime: evidence.digest });
      const trace = traceLines(g, GET).join("\n");
      expect(trace).toMatch(/Notes > reads a note  \[dynamic\]  passed and executed the handler/);
      expect(trace).toMatch(/does not establish that a passing test exercises/);
    } finally {
      await ws.close();
    }
  }, 30_000);

  it("runs jest from the workspace root under the hoisted linker, on the node the pin asks for", async () => {
    const tools = toolchain("executable");
    const { ws, home, id } = await mapped(application({ hoisted: true, pin: "22.5" }), tools);
    try {
      const planned = await plan(ws, home, id, { tests: "Notes > reads a note" });
      expect(planned.prepare![0]!.argv.slice(0, 2)).toEqual([tools.pnpm, "install"]);
      expect(planned.tests.map((t) => t.argv[2])).toEqual(["../node_modules/jest/bin/jest.js"]);
      expect(planned.environment.PATH.split(delimiter)[0]).toBe(join(tools.nodes["22.9.0"], ".."));
      const { evidence } = await observeApproved(ws, home, id, planned);
      expect(evidence.runner.toolchain).toBe("node v22.9.0");
      expect(evidence.runs.map((r) => [r.name, r.outcome])).toEqual([["Notes > reads a note", "passed"]]);
      const jest = tools.log().filter((e) => e.tool === "jest");
      expect(jest).toHaveLength(1);
      expect(jest[0]).toMatchObject({ node: "22.9.0" });
      expect(jest[0]!.argv[jest[0]!.argv.indexOf("-t") + 1]).toBe("^Notes reads a note$");
      await step(ws, OPERATOR, id, "map");
      expect(coveredBy((await ws.graph(OPERATOR, id)).body, "reads a note").status).toBe("dynamic");
    } finally {
      await ws.close();
    }
  }, 30_000);

  it("keeps a failed install as a setup failure: no test runs, and none is counted as the application's failure", async () => {
    const tools = toolchain("cjs");
    const { ws, home, id } = await mapped(application(), tools);
    try {
      tools.set({ install: "fail" });
      const planned = await plan(ws, home, id, { tests: "Notes > reads a note,Notes > rejects a missing note" });
      const { project, evidence } = await observeApproved(ws, home, id, planned);
      expect(evidence.prepared!.map((x) => [x.name, x.exitCode])).toEqual([["install", 1]]);
      expect(evidence.prepared![0]!.outputTail).toMatch(/ERR_PNPM_TARBALL_INTEGRITY/);
      expect(evidence.runs.map((r) => [r.name, r.outcome, r.verdict, r.note])).toEqual([
        ["Notes > reads a note", "not-run", "none", "preparation step install failed"],
        ["Notes > rejects a missing note", "not-run", "none", "preparation step install failed"]
      ]);
      expect(evidence.runs.some((r) => r.outcome === "failed")).toBe(false);
      expect(project.condition.reasons.find((r) => r.code === "RUNTIME_TESTS_NOT_PASSED")!.message).toMatch(/not-run \(preparation step install failed\)/);
      expect(tools.log().map((e) => e.step ?? e.tool)).toEqual(["install"]);
      await step(ws, OPERATOR, id, "map");
      const g = (await ws.graph(OPERATOR, id)).body;
      expect(coveredBy(g, "reads a note").status).toBe("inferred");
      expect(g.sources.some((s) => s.kind === "runtime" && s.digest === evidence.digest)).toBe(true);
    } finally {
      await ws.close();
    }
  }, 30_000);

  it("writes an approved probe into the clone, runs it as AppWorks' own, and keeps the state changes it prints", async () => {
    const tools = toolchain("cjs");
    const { ws, home, id } = await mapped(application(), tools);
    try {
      const path = "backend/test/appworks-probe.notes.e2e-spec.ts";
      const text = `describe('Notes', () => {\n  it('probe reads a note and changes nothing', async () => {\n    await agent.get('/notes/1').expect(200);\n    console.log('APPWORKS-STATE {"label":"read","change":{}}');\n    console.log('APPWORKS-STATE {"label":"after","change":{"notes":{"removed":1,"added":0}}}');\n    console.log('APPWORKS-STATE not json');\n  });\n});\n`;
      const planned = await plan(ws, home, id, { tests: "Notes > reads a note", probes: JSON.stringify([{ path, text }]) });
      expect(planned.probes).toEqual([expect.objectContaining({ path, text, digest: `sha256:${createHash("sha256").update(text).digest("hex")}` })]);
      const probeRun = planned.tests.find((t) => t.origin === "probe")!;
      expect(probeRun.node).toBe(`probe:${path}#Notes > probe reads a note and changes nothing`);
      const { evidence } = await observeApproved(ws, home, id, planned);
      const r = evidence.runs.find((x) => x.origin === "probe")!;
      expect(r).toMatchObject({ outcome: "passed", verdict: "pass" });
      expect(r.stateChanges).toEqual([{ label: "read", change: {} }, { label: "after", change: { notes: { removed: 1, added: 0 } } }]);
      // The application's own test prints nothing of the kind and carries no state changes.
      expect(evidence.runs.find((x) => x.origin !== "probe")!.stateChanges).toBeUndefined();
      // The probe ran from the clone at exactly the approved text.
      expect(tools.log().some((e) => e.tool === "jest" && e.argv.includes("test/appworks-probe.notes.e2e-spec.ts"))).toBe(true);
    } finally {
      await ws.close();
    }
  }, 30_000);

  it("refuses to plan when no node satisfies the pin, or when there is no pnpm lockfile", async () => {
    const tools = toolchain("cjs");
    const pinned = await mapped(application({ pin: "26" }), tools);
    try {
      await expect(step(pinned.ws, OPERATOR, pinned.id, "plan-observation", { operation: GET })).rejects.toMatchObject({ code: "UNSUPPORTED", message: expect.stringMatching(/\.nvmrc pins node 26; no available node satisfies it .*24\.22\.3.*Name one in APPWORKS_NODE/) });
      expect(await artifacts(pinned.ws, pinned.id, "observation-plan")).toEqual([]);
    } finally {
      await pinned.ws.close();
    }
    const unlocked = await mapped(application({ lockfile: false }), tools);
    try {
      await expect(step(unlocked.ws, OPERATOR, unlocked.id, "plan-observation", { operation: GET })).rejects.toMatchObject({ code: "UNSUPPORTED", message: expect.stringMatching(/pnpm-lock\.yaml/) });
    } finally {
      await unlocked.ws.close();
    }
    expect(tools.log()).toEqual([]);
  }, 30_000);
});
