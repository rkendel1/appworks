import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { assessRepository } from "@appport/assessment";
import { syntheticApp, tempDir, writeTree } from "../../assessment/test/helpers.js";
import { planDirectory } from "../../extraction/test/fixtures.js";
import { environmentCredentials, gitProvider, localAuthority, Workspace, type Principal, type RepositoryProvider, type WorkspaceOptions } from "../src/index.js";

export { tempDir };
export const CANDIDATE = "cand-notes.v1.NoteService.GetNote";
export const OPERATOR: Principal = { id: "local:operator", kind: "user" };
export const VIEWER: Principal = { id: "local:viewer", kind: "user" };
export const ADVANCER: Principal = { id: "local:advancer", kind: "user" };

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } }).trim();

/** The synthetic notes service as a real git repository on `main`, its bare mirror, and the commit. */
export function notesRepository(extra: Record<string, string> = {}): { work: string; mirror: string; sha: string } {
  const work = writeTree(tempDir("ws-notes-"), { ...syntheticApp(), "bridge/kit.mjs": "export const kit = 1;\n", ...extra });
  git(work, "init", "-q", "-b", "main");
  git(work, "add", "-A");
  git(work, "-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false", "commit", "-qm", "notes");
  const sha = git(work, "rev-parse", "HEAD");
  const mirror = join(tempDir("ws-mirror-"), "notes.git");
  git(work, "clone", "-q", "--bare", "--no-local", work, mirror);
  return { work, mirror, sha };
}

/** A repository of exactly `files` on `main`, one commit, and its bare mirror (what a project fetches from). */
export function repositoryOf(files: Record<string, string>): { work: string; mirror: string; sha: string } {
  const work = writeTree(tempDir("ws-repo-"), files);
  git(work, "init", "-q", "-b", "main");
  git(work, "add", "-A");
  git(work, "-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false", "commit", "-qm", "fixture");
  const sha = git(work, "rev-parse", "HEAD");
  const mirror = join(tempDir("ws-mirror-"), "repo.git");
  git(work, "clone", "-q", "--bare", "--no-local", work, mirror);
  return { work, mirror, sha };
}

/** Adds a commit on a side branch of the mirror (a revision not on main). */
export function sideBranch(work: string, mirror: string, branch: string): string {
  git(work, "checkout", "-q", "-b", branch);
  writeFileSync(join(work, "NOTES.md"), "side\n");
  git(work, "add", "-A");
  git(work, "-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false", "commit", "-qm", "side");
  const sha = git(work, "rev-parse", "HEAD");
  git(work, "push", "-q", mirror, branch);
  git(work, "checkout", "-q", "main");
  return sha;
}

export function advanceMain(work: string, mirror: string): string {
  writeFileSync(join(work, "CHANGELOG.md"), `${Date.now()}\n`);
  git(work, "add", "-A");
  git(work, "-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false", "commit", "-qm", "more");
  git(work, "push", "-q", mirror, "main");
  return git(work, "rev-parse", "HEAD");
}

/**
 * An extractions root holding one reviewed extraction of the notes service's GetNote (the extraction tests' plan),
 * whose runner is the stub (`fixtures/stub-runner.mjs`), set to `mode`.
 */
export function extractionsRoot(sourceRoot: string, options: { mode?: string; marker?: string; declaration?: (contract: unknown) => unknown; promotion?: Record<string, unknown>; promotionMode?: string } = {}): { root: string; dir: string; setMode(mode: string): void; setPromotionMode(mode: string): void } {
  const assessment = assessRepository(sourceRoot);
  const planDir = planDirectory(assessment, () => {}, options.declaration);
  const root = tempDir("ws-extractions-");
  const dir = join(root, "notes-get");
  execFileSync("cp", ["-R", planDir, dir]);
  mkdirSync(join(dir, "scripts"), { recursive: true });
  const runner = pathToFileURL(join(import.meta.dirname, "fixtures", "stub-runner.mjs")).href;
  writeFileSync(join(dir, "scripts", "extract.mjs"), `import(${JSON.stringify(runner)}).then((m) => m.run(import.meta.url));\n`);
  const setMode = (mode: string) => writeFileSync(join(dir, "mode.json"), JSON.stringify({ mode, ...(options.marker ? { marker: options.marker } : {}) }));
  setMode(options.mode ?? "pass");
  // The reviewed promotion: the verified adapter, declaration and contract under bridge/appworks/notes-get, verified by
  // the stub promotion runner (a test double).
  mkdirSync(join(dir, "promotion"), { recursive: true });
  const promotionRunner = pathToFileURL(join(import.meta.dirname, "fixtures", "stub-promotion-runner.mjs")).href;
  writeFileSync(join(dir, "promotion", "verify.mjs"), `import(${JSON.stringify(promotionRunner)}).then((m) => m.run(import.meta.url));\n`);
  writeFileSync(join(dir, "promotion", "README.md"), "# note.get@1\n\nAdded by AppWorks.\n");
  const promotionPlan = {
    format: "appworks.promotion-plan/1",
    extraction: "note.get",
    target: {
      directory: "bridge/appworks/notes-get",
      files: [
        { source: "contract.json", path: "contract.json", role: "contract" },
        { source: "adapter.mjs", path: "adapter.mjs", role: "adapter" },
        { source: "fulfillment.json", path: "fulfillment.json", role: "declaration" },
        { source: "promotion/README.md", path: "README.md", role: "documentation" }
      ],
      excluded: []
    },
    verification: { runner: "promotion/verify.mjs", host: ".", mutations: true },
    run: "node bridge/appworks/notes-get/adapter.mjs",
    adoption: { questions: { "q-x": { impact: "process", disposition: "resolved", reason: "fixture" } } },
    limitations: [{ code: "fixture", description: "synthetic" }],
    ...(options.promotion ?? {})
  };
  writeFileSync(join(dir, "promotion", "promotion-plan.json"), JSON.stringify(promotionPlan, null, 2));
  const setPromotionMode = (mode: string) => writeFileSync(join(dir, "promotion", "mode.json"), JSON.stringify({ mode }));
  setPromotionMode(options.promotionMode ?? "pass");
  return { root, dir, setMode, setPromotionMode };
}

export const POLICY = {
  [OPERATOR.id]: ["*"],
  [VIEWER.id]: ["project.read"],
  [ADVANCER.id]: ["project.read", "project.create", "project.advance", "action:*", "github:*"]
};

export async function openWorkspace(options: Partial<WorkspaceOptions> & { home?: string } = {}): Promise<Workspace> {
  return Workspace.open({
    home: options.home ?? tempDir("ws-home-"),
    authority: options.authority ?? localAuthority(POLICY),
    credentials: options.credentials ?? environmentCredentials({}),
    providers: options.providers ?? { git: gitProvider() },
    leaseMs: options.leaseMs ?? 2_000,
    ...(options.extractionsRoot ? { extractionsRoot: options.extractionsRoot } : {}),
    ...(options.worker ? { worker: options.worker } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.runnerTimeoutMs ? { runnerTimeoutMs: options.runnerTimeoutMs } : {}),
    ...(options.faultPoint ? { faultPoint: options.faultPoint } : {}),
    installPackages: options.installPackages ?? linkPackages
  });
}

/**
 * Tests install an AppPort integration's packages offline: its node_modules is this package's own (which holds the
 * pinned @appport/sdk), linked, never fetched.
 */
export async function linkPackages(directory: string) {
  const manifest = JSON.parse(readFileSync(join(directory, "package.json"), "utf8")) as { dependencies: Record<string, string> };
  const own = JSON.parse(readFileSync(join(import.meta.dirname, "..", "package.json"), "utf8")) as { devDependencies: Record<string, string> };
  for (const [name, version] of Object.entries(manifest.dependencies)) if (own.devDependencies[name] !== version) return { exitCode: 1, signal: null, timedOut: false, output: `${name}@${version} is not available offline` };
  if (!existsSync(join(directory, "node_modules"))) symlinkSync(join(import.meta.dirname, "..", "node_modules"), join(directory, "node_modules"), "dir");
  return { exitCode: 0, signal: null, timedOut: false, output: "linked" };
}

/** Runs one step to completion and returns the project. */
export async function step(ws: Workspace, principal: Principal, id: string, name: string, input: Record<string, unknown> = {}) {
  const started = await ws.dispatch(principal, id, name, input);
  return started.done;
}

/** Creates a project for the mirror and runs it to `until` (inclusive), returning its id. */
export async function advanceTo(ws: Workspace, mirror: string, until: string, input: { ref?: string; endpoint?: string; candidate?: string } = {}): Promise<string> {
  const p = await ws.createProject(OPERATOR, { provider: "git", owner: "example", name: "notes", url: "https://github.com/example/notes", fetchFrom: mirror, ref: input.ref ?? "main" });
  const order = ["acquire", "pin", "inspect", "discover", "assess", "reconcile", "select", "plan", "request-approval", "approve", "execute", "verify", "ready", "propose-contract", "approve-adoption", "adopt-contract", "propose-promotion", "approve-promotion", "apply-promotion", "verify-promotion", "prepare-review"];
  const approvals: Record<string, string> = { approve: "generate-files", "approve-adoption": "adopt-contract", "approve-promotion": "modify-integration" };
  for (const name of order) {
    if (approvals[name]) {
      const { subject } = await ws.approvalSubject(OPERATOR, p.id, approvals[name]!);
      await ws.approve(OPERATOR, p.id, { action: approvals[name]!, subject });
    } else await step(ws, OPERATOR, p.id, name, name === "discover" && input.endpoint ? { endpoint: input.endpoint } : name === "select" ? { candidate: input.candidate ?? CANDIDATE } : {});
    if (name === until) break;
  }
  return p.id;
}

/** A provider that records every call, for the write-boundary tests. */
export function recordingProvider(base: RepositoryProvider, calls: string[], options: { failAfterCreate?: { once: boolean } } = {}): RepositoryProvider {
  let opened = 0;
  return {
    kind: base.kind,
    resolve: base.resolve.bind(base),
    async createPullRequest(_repository, input) {
      calls.push(`create ${input.head}->${input.base}`);
      opened++;
      if (options.failAfterCreate?.once) {
        options.failAfterCreate.once = false;
        throw new Error("connection lost after the pull request was created");
      }
      return { number: 7, url: "https://example.test/pr/7", existing: opened > 1 };
    }
  };
}
