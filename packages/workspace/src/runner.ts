/**
 * Extractions the workspace can plan and execute: the reviewed extraction directories under `extractions/` (one plan,
 * contract, adapter, declaration and behavioral suite each). The workspace generates no code: it validates a plan with
 * the extraction library and, once approved, runs that extraction's own runner.
 *
 * The runner contract: `node <dir>/scripts/extract.mjs --repo <checkout> --output <file>` builds and verifies against
 * the checkout, writes the `appport.capability-extraction` artifact to `<file>` (also when a behavior failed) and never
 * writes to the checkout. It runs as a child process with an allow-listed environment: no repository credential, no
 * workspace variable, and nothing from the project's records.
 */
import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable } from "node:stream";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { delimiter, join, parse, relative, resolve } from "node:path";
import { WorkspaceError } from "./model.js";
import { packageManagerPin } from "./node-tests.js";

export interface ExtractionEntry {
  /** Directory name under the extractions root, e.g. `memos-reactions`. */
  name: string;
  directory: string;
  planPath: string;
  candidate: string;
  identity: { name: string; revision: number; previous?: string };
  /** The committed artifact of the previous revision, when the plan names one. */
  previousPath?: string;
  runner: string;
}

/** Every extraction directory with a plan and a runner. */
export function listExtractions(root: string): ExtractionEntry[] {
  if (!existsSync(root)) return [];
  return readdirSync(root)
    .sort()
    .flatMap((name) => {
      const directory = join(root, name);
      const planPath = join(directory, "extraction-plan.json");
      const runner = join(directory, "scripts", "extract.mjs");
      if (!existsSync(planPath) || !existsSync(runner)) return [];
      let plan: { candidate?: string; identity?: ExtractionEntry["identity"] };
      try {
        plan = JSON.parse(readFileSync(planPath, "utf8"));
      } catch {
        return [];
      }
      if (typeof plan.candidate !== "string" || !plan.identity) return [];
      const previousPath = plan.identity.revision > 1 ? join(directory, "revisions", String(plan.identity.revision - 1), "extraction.json") : undefined;
      return [{ name, directory, planPath, candidate: plan.candidate, identity: plan.identity, ...(previousPath && existsSync(previousPath) ? { previousPath } : {}), runner }];
    });
}

/**
 * A digest over every file of an extraction directory: what an approval of the extraction covers. `node_modules` is
 * excepted, and so is the top-level `promotion/` directory, which the promotion artifact covers itself (its plan and
 * runner digests): changing how an extraction is promoted does not change the extraction.
 */
export function directoryDigest(directory: string): string {
  const hash = createHash("sha256");
  const visit = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      if (name === "node_modules" || name === ".mutations" || (dir === directory && name === "promotion")) continue;
      const path = join(dir, name);
      const stat = lstatSync(path);
      if (stat.isDirectory()) visit(path);
      else if (stat.isFile()) hash.update(`${relative(directory, path)}\0`).update(readFileSync(path)).update("\0");
    }
  };
  visit(directory);
  return `sha256:${hash.digest("hex")}`;
}

const ALLOWED_ENV = /^(PATH|HOME|USER|LOGNAME|SHELL|TMPDIR|TMP|TEMP|LANG|LC_[A-Z]+|TZ|GO[A-Z0-9_]*|CGO_[A-Z_]+|CC|CXX|HTTPS?_PROXY|https?_proxy|NO_PROXY|no_proxy|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|SSL_CERT_DIR|PNPM_HOME)$/;

export interface RunnerResult {
  exitCode: number | null;
  signal: string | null;
  output: string;
  timedOut: boolean;
}

/** Runs an extraction's runner. Resolves when it exits; never throws for a non-zero exit (that is a result). */
export function runExtraction(entry: ExtractionEntry, input: { checkout: string; output: string; timeoutMs?: number; signal?: AbortSignal; onOutput?: (chunk: string) => void }): Promise<RunnerResult> {
  return runScript(entry.directory, entry.runner, ["--repo", resolve(input.checkout), "--output", resolve(input.output)], input);
}

/**
 * Runs an extraction's promotion verification runner (the promotion plan's `verification.runner`):
 * `--repo <worktree> --host <promoted host directory> --output <file> [--mutations]`. Same environment rules.
 */
export function runPromotionVerification(entry: ExtractionEntry, runner: string, input: { worktree: string; host: string; output: string; mutations: boolean; timeoutMs?: number; signal?: AbortSignal }): Promise<RunnerResult> {
  return runScript(entry.directory, join(entry.directory, runner), ["--repo", resolve(input.worktree), "--host", resolve(input.host), "--output", resolve(input.output), ...(input.mutations ? ["--mutations"] : [])], input);
}

function runScript(cwd: string, script: string, args: string[], input: { timeoutMs?: number; signal?: AbortSignal; onOutput?: (chunk: string) => void }): Promise<RunnerResult> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => ALLOWED_ENV.test(k)));
  return collect(spawn(process.execPath, [script, ...args], { cwd, env, stdio: ["ignore", "pipe", "pipe"] }), { ...input, timeoutMs: input.timeoutMs ?? 30 * 60_000 }, "the extraction runner");
}

function collect(child: ChildProcessByStdio<null, Readable, Readable>, input: { timeoutMs: number; signal?: AbortSignal; onOutput?: (chunk: string) => void }, what: string): Promise<RunnerResult> {
  return new Promise((done, fail) => {
    const chunks: string[] = [];
    let size = 0;
    const keep = (data: Buffer) => {
      const text = data.toString("utf8");
      input.onOutput?.(text);
      chunks.push(text);
      size += text.length;
      while (size > 512 * 1024 && chunks.length > 1) size -= chunks.shift()!.length;
    };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    let timedOut = false;
    // SIGTERM first; a process that outlives it (a shutdown hook that never finishes) is killed 5s later.
    let escalation: NodeJS.Timeout | undefined;
    const stop = () => {
      child.kill("SIGTERM");
      escalation ??= setTimeout(() => child.kill("SIGKILL"), 5_000);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, input.timeoutMs);
    const abort = () => stop();
    input.signal?.addEventListener("abort", abort, { once: true });
    child.on("error", (error) => {
      clearTimeout(timer);
      clearTimeout(escalation);
      fail(new WorkspaceError("RUNNER_FAILED", `${what} could not start: ${error.message}`));
    });
    child.on("close", (exitCode, signal) => {
      clearTimeout(timer);
      clearTimeout(escalation);
      input.signal?.removeEventListener("abort", abort);
      done({ exitCode, signal, output: chunks.join(""), timedOut });
    });
  });
}

// ---- an installed AppPort integration --------------------------------------------------------------------------

/** npm's own configuration (registry, cache, CA) is passed to the package installer, and to nothing else. */
const INSTALL_ENV = /^(npm_config_[a-z_]+|NPM_CONFIG_[A-Z_]+)$/;

/**
 * Installs an AppPort integration's pinned packages: `npm install` with lifecycle scripts disabled, so no package code
 * runs while installing. Never throws for a failed install (that is a result).
 */
export function installPackages(directory: string, input: { timeoutMs?: number; signal?: AbortSignal; npm?: string } = {}): Promise<RunnerResult> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => ALLOWED_ENV.test(k) || INSTALL_ENV.test(k)));
  return collect(spawn(input.npm ?? "npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", "--no-package-lock", "--omit=dev"], { cwd: directory, env, stdio: ["ignore", "pipe", "pipe"] }), { timeoutMs: input.timeoutMs ?? 10 * 60_000, ...(input.signal ? { signal: input.signal } : {}) }, "the package installer");
}

export interface RunningIntegration {
  origin: string;
  output(): string;
  stop(): Promise<void>;
}

/**
 * Starts an installed AppPort integration (`node server.mjs` in its directory) on a free loopback port, with the
 * allow-listed environment and nothing else, and resolves with its origin once it says where it listens.
 */
export function startIntegration(directory: string, input: { timeoutMs?: number } = {}): Promise<RunningIntegration> {
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => ALLOWED_ENV.test(k))), APPPORT_PORT: "0" };
  const child = spawn(process.execPath, ["server.mjs"], { cwd: directory, env, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  const exited = new Promise<void>((done) => child.once("close", () => done()));
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), 5_000);
    await exited;
    clearTimeout(timer);
  };
  return new Promise((done, fail) => {
    const timer = setTimeout(() => {
      void stop();
      fail(new WorkspaceError("INTEGRATION_NOT_STARTED", `the installed integration did not report where it listens within ${input.timeoutMs ?? 30_000}ms: ${output.slice(-2_000)}`));
    }, input.timeoutMs ?? 30_000);
    const read = (data: Buffer) => {
      output = (output + data.toString("utf8")).slice(-64 * 1024);
      const m = /\bon (http:\/\/127\.0\.0\.1:\d+)/.exec(output);
      if (m) {
        clearTimeout(timer);
        done({ origin: m[1]!, output: () => output, stop });
      }
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    child.once("error", (error) => {
      clearTimeout(timer);
      fail(new WorkspaceError("INTEGRATION_NOT_STARTED", `the installed integration could not start: ${error.message}`));
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      fail(new WorkspaceError("INTEGRATION_NOT_STARTED", `the installed integration exited (${code}) before listening: ${output.slice(-2_000)}`));
    });
  });
}

// ---- approved test runs (runtime evidence) ---------------------------------------------------------------------

/** Where the host's Go keeps modules and builds: shared read-mostly caches, named in the plan so the approver sees them. */
export async function goCaches(cwd: string): Promise<{ GOMODCACHE: string; GOCACHE: string }> {
  const env = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? cwd, GOTOOLCHAIN: "local", GOTELEMETRY: "off" };
  const r = await collect(spawn("go", ["env", "GOMODCACHE", "GOCACHE"], { cwd, env, stdio: ["ignore", "pipe", "pipe"] }), { timeoutMs: 30_000 }, "go env");
  const [GOMODCACHE, GOCACHE] = r.output.trim().split("\n");
  if (r.exitCode !== 0 || !GOMODCACHE || !GOCACHE) throw new WorkspaceError("RUNNER_FAILED", `go env failed: ${r.output.slice(-500)}`);
  return { GOMODCACHE, GOCACHE };
}

/**
 * The pnpm a TypeScript observation runs (`APPWORKS_PNPM`: a pnpm executable or its `pnpm.cjs`; else `pnpm` on PATH),
 * as an argv prefix, its package store and its registry-metadata cache: the plan names all three, so the install reads only
 * that store, and `--offline` can resolve from that cache although the run's HOME is a fresh, empty directory.
 */
export async function pnpmTool(cwd: string, configured = process.env.APPWORKS_PNPM): Promise<{ argv: string[]; store: string; cache: string; version: string; pin?: string; pinNote?: string }> {
  const tool = configured ? (/\.c?js$/.test(configured) ? [process.execPath, configured] : [configured]) : ["pnpm"];
  const env = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? cwd };
  // The pnpm's own version: asked outside the repository, where a `packageManager` pin would make pnpm switch versions.
  const version = await collect(spawn(tool[0]!, [...tool.slice(1), "--version"], { cwd: parse(cwd).root, env, stdio: ["ignore", "pipe", "pipe"] }), { timeoutMs: 60_000 }, "pnpm --version");
  if (version.exitCode !== 0) throw new WorkspaceError("RUNNER_FAILED", `pnpm is not usable: ${version.output.slice(-500)}`);
  const pin = packageManagerPin(cwd, version.output.trim());
  const argv = [...tool, ...pin.flags];
  const store = await collect(spawn(argv[0]!, [...argv.slice(1), "store", "path"], { cwd, env, stdio: ["ignore", "pipe", "pipe"] }), { timeoutMs: 60_000 }, "pnpm store path");
  const cacheDir = await collect(spawn(argv[0]!, [...argv.slice(1), "config", "get", "cache-dir"], { cwd, env, stdio: ["ignore", "pipe", "pipe"] }), { timeoutMs: 60_000 }, "pnpm config get cache-dir");
  if (version.exitCode !== 0 || store.exitCode !== 0) throw new WorkspaceError("RUNNER_FAILED", `pnpm is not usable: ${(version.output + store.output).slice(-500)}`);
  // pnpm's default when unset: $XDG_CACHE_HOME/pnpm, else ~/.cache/pnpm.
  const configuredCache = cacheDir.exitCode === 0 ? cacheDir.output.trim().split("\n").pop()! : "";
  const cache = configuredCache && configuredCache !== "undefined" ? configuredCache : join(process.env.XDG_CACHE_HOME || join(env.HOME, ".cache"), "pnpm");
  return { argv, store: store.output.trim().split("\n").pop()!, cache, version: version.output.trim(), ...(pin.pin ? { pin: pin.pin } : {}), ...(pin.note ? { pinNote: pin.note } : {}) };
}

/**
 * The node a TypeScript observation runs, chosen by the repository's own pin (`.nvmrc` or `.node-version`, in the package
 * directory or the root): the first candidate of the same major version, at or above the pin. Candidates: the node
 * executables in `APPWORKS_NODE` (separated like PATH), then the node running AppWorks. Without a pin, the latter.
 * Undefined `node` means no candidate satisfies the pin; the plan must not run on a node the repository does not ask for.
 * A pin that is not a version number (`lts/jod`, `>=24`, `node`) is not interpreted: `node` is undefined and
 * `uninterpreted` is set, so the plan refuses rather than guess which node the repository meant.
 */
export async function nodeTool(root: string, pkg: string, configured = process.env.APPWORKS_NODE): Promise<{ pin?: string; pinFile?: string; uninterpreted?: true; node?: { path: string; version: string }; candidates: Array<{ path: string; version: string }> }> {
  let pin: string | undefined;
  let pinFile: string | undefined;
  for (const dir of pkg ? [pkg, ""] : [""]) {
    for (const f of [".nvmrc", ".node-version"]) {
      const file = join(root, dir, f);
      if (!pin && existsSync(file)) {
        pin = readFileSync(file, "utf8").trim().replace(/^v/, "") || undefined;
        if (pin) pinFile = dir ? `${dir}/${f}` : f;
      }
    }
  }
  const paths = [...(configured ? configured.split(delimiter).filter(Boolean) : []), process.execPath];
  const candidates: Array<{ path: string; version: string }> = [];
  for (const path of [...new Set(paths)]) {
    const r = await collect(spawn(path, ["--version"], { cwd: root, env: { PATH: process.env.PATH ?? "" }, stdio: ["ignore", "pipe", "pipe"] }), { timeoutMs: 60_000 }, "node --version").catch(() => undefined);
    if (r?.exitCode === 0) candidates.push({ path, version: r.output.trim().replace(/^v/, "") });
  }
  const parts = (v: string) => v.split(".").map((x) => Number.parseInt(x, 10) || 0);
  const satisfies = (v: string, want: string) => {
    const [a, b] = [parts(v), parts(want)];
    if (a[0] !== b[0]) return false;
    for (let i = 1; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
    return true;
  };
  const numeric = pin !== undefined && /^\d+(\.\d+){0,2}$/.test(pin);
  const node = pin === undefined ? candidates.find((c) => c.path === process.execPath) : numeric ? candidates.find((c) => satisfies(c.version, pin!)) : undefined;
  return { ...(pin !== undefined ? { pin } : {}), ...(pinFile ? { pinFile } : {}), ...(pin !== undefined && !numeric ? { uninterpreted: true as const } : {}), ...(node ? { node } : {}), candidates };
}

export interface ObservedRun {
  name: string;
  argv: string[];
  startedAt: string;
  durationMs: number;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  output: string;
  /** The coverage the run wrote: a Go cover profile, or Istanbul's coverage-final.json. */
  profile?: string;
  /** The test runner's own result file (jest `--json`). */
  result?: string;
}

export interface PreparedStep {
  name: string;
  exitCode: number | null;
  durationMs: number;
  output: string;
}

/**
 * Runs an approved observation plan's commands in `clone` (a fresh clone at the plan's revision the caller owns): its
 * preparation steps in order, then each test in its package directory. The environment is exactly the plan's, with
 * `{home}` a fresh directory under `scratch`; nothing else of the host's environment reaches the commands. A preparation
 * step that fails stops the run: no test runs. Every test runs to its own end or timeout; a failure does not stop the
 * others.
 */
export async function runObservation(
  plan: { language?: "go" | "typescript"; prepare?: Array<{ name: string; argv: string[] }>; tests: Array<{ name: string; argv: string[]; package?: string }>; environment: Record<string, string>; limits: { timeoutSeconds: number; outputBytes: number } },
  input: { clone: string; scratch: string; signal?: AbortSignal; now: () => string }
): Promise<{ toolchain: string; prepared: PreparedStep[]; runs: ObservedRun[] }> {
  const home = join(input.scratch, "home");
  mkdirSync(home, { recursive: true });
  const env = Object.fromEntries(Object.entries(plan.environment).map(([k, v]) => [k, v.replaceAll("{home}", home)]));
  const typescript = plan.language === "typescript";
  const version = await collect(spawn(typescript ? "node" : "go", [typescript ? "--version" : "version"], { cwd: input.clone, env, stdio: ["ignore", "pipe", "pipe"] }), { timeoutMs: 120_000, ...(input.signal ? { signal: input.signal } : {}) }, "toolchain version");
  const toolchain = typescript ? `node ${version.output.trim()}` : version.output.trim();
  const prepared: PreparedStep[] = [];
  for (const step of plan.prepare ?? []) {
    const t0 = Date.now();
    const r = await collect(spawn(step.argv[0]!, step.argv.slice(1), { cwd: input.clone, env, stdio: ["ignore", "pipe", "pipe"] }), { timeoutMs: plan.limits.timeoutSeconds * 1000, ...(input.signal ? { signal: input.signal } : {}) }, `prepare ${step.name}`);
    prepared.push({ name: step.name, exitCode: r.exitCode, durationMs: Date.now() - t0, output: r.output.slice(-plan.limits.outputBytes) });
    if (r.exitCode !== 0 || input.signal?.aborted) return { toolchain, prepared, runs: [] };
  }
  const runs: ObservedRun[] = [];
  for (const [n, test] of plan.tests.entries()) {
    const profilePath = join(input.scratch, `${n}.cover`);
    const coverDir = join(input.scratch, `${n}.coverage`);
    const resultPath = join(input.scratch, `${n}.result.json`);
    const argv = test.argv.map((a) => a.replaceAll("{coverprofile}", profilePath).replaceAll("{coverdir}", coverDir).replaceAll("{result}", resultPath));
    const cwd = typescript && test.package ? join(input.clone, test.package) : input.clone;
    const startedAt = input.now();
    const t0 = Date.now();
    const r = await collect(spawn(argv[0]!, argv.slice(1), { cwd, env, stdio: ["ignore", "pipe", "pipe"] }), { timeoutMs: plan.limits.timeoutSeconds * 1000, ...(input.signal ? { signal: input.signal } : {}) }, `test ${test.name}`);
    const coverage = typescript ? join(coverDir, "coverage-final.json") : profilePath;
    runs.push({ name: test.name, argv: test.argv, startedAt, durationMs: Date.now() - t0, exitCode: r.exitCode, signal: r.signal, timedOut: r.timedOut, output: r.output.slice(-plan.limits.outputBytes), ...(existsSync(coverage) ? { profile: readFileSync(coverage, "utf8") } : {}), ...(existsSync(resultPath) ? { result: readFileSync(resultPath, "utf8") } : {}) });
    if (input.signal?.aborted) break;
  }
  return { toolchain, prepared, runs };
}
