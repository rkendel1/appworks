/**
 * How a TypeScript observation runs one test of a package: with jest or with vitest, as the package itself is set up, and
 * with the pnpm the plan names. Reads the checkout; runs nothing.
 */
import { existsSync, readdirSync, readFileSync, type Dirent } from "node:fs";
import { join } from "node:path";
import { WorkspaceError } from "./model.js";

export type TestRunner = "jest" | "vitest";

const VITEST_CONFIGS = ["vitest.config.ts", "vitest.config.mts", "vitest.config.cts", "vitest.config.js", "vitest.config.mjs", "vitest.config.cjs"];

function manifest(dir: string): { dependencies?: Record<string, string>; devDependencies?: Record<string, string>; scripts?: Record<string, string>; packageManager?: unknown; devEngines?: { packageManager?: unknown } } {
  try {
    return JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  } catch {
    return {};
  }
}

/** vitest when the package has a vitest config, or depends on vitest and not on jest; jest otherwise (as before). */
export function testRunnerOf(checkout: string, pkg: string): TestRunner {
  const dir = join(checkout, pkg);
  if (VITEST_CONFIGS.some((f) => existsSync(join(dir, f)))) return "vitest";
  const m = manifest(dir);
  const deps = { ...m.dependencies, ...m.devDependencies };
  if (deps.vitest && !deps.jest) return "vitest";
  return "jest";
}

/** An importer's section of a pnpm-lock.yaml (v9): `  <path>:` under `importers:`, to the next importer. */
function importer(lock: string, path: string): string {
  const start = lock.indexOf(`\n  ${path}:\n`, lock.indexOf("\nimporters:\n"));
  if (start < 0) return "";
  const rest = lock.slice(start + 1);
  const next = rest.slice(1).search(/\n(  \S|\S)/);
  return next < 0 ? rest : rest.slice(0, next + 1);
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function lockedVersion(section: string, name: string): string | undefined {
  return new RegExp(`\\n {6}'?${escape(name)}'?:\\n {8}specifier: [^\\n]*\\n {8}version: ([^\\s(]+)`).exec(section)?.[1];
}

/**
 * The vitest a package's lockfile entry pins, and the coverage provider it can load: one locked for the package or the
 * workspace root (which node resolves from the package's directory), or, with the hoisted linker, any package the
 * lockfile holds (it is installed in the root's node_modules). v8 is preferred: it measures the code as it runs, while
 * istanbul rewrites each module first, and that rewrite breaks `vi.hoisted` in a helper module (Karakeep's testUtils.ts:
 * "Parse failure" in every suite that imports it, reproduced on a minimal project with vitest 4.1.12).
 */
export function lockedVitest(lock: string, pkg: string, hoisted: boolean): { version?: string; provider?: "istanbul" | "v8" } {
  const own = importer(lock, pkg || ".");
  const root = importer(lock, ".");
  const version = lockedVersion(own, "vitest") ?? lockedVersion(root, "vitest");
  const resolvable = (name: string) => lockedVersion(own, name) !== undefined || lockedVersion(root, name) !== undefined || (hoisted && new RegExp(`\\n  '?${escape(name)}@`).test(lock));
  const provider = resolvable("@vitest/coverage-v8") ? "v8" : resolvable("@vitest/coverage-istanbul") ? "istanbul" : undefined;
  return { ...(version ? { version } : {}), ...(provider ? { provider } : {}) };
}

/**
 * The argv that runs one test alone, in the package's directory, with Istanbul-format coverage (`coverage-final.json` in
 * `{coverdir}`) and the runner's JSON result in `{result}`. `pattern` matches the test's full name. jest's argv is the one
 * observation has always used. vitest gets the default reporter too: with only the JSON reporter it prints nothing a test
 * logs, and probes report the state they observe by logging it.
 */
export function testArgv(x: { runner: TestRunner; bin: string; rel: string; pattern: string; e2e?: boolean; provider?: "istanbul" | "v8" }): string[] {
  if (x.runner === "jest")
    return ["node", "--experimental-vm-modules", x.bin, ...(x.e2e ? ["--config", "jest-e2e.json"] : []), "--runTestsByPath", x.rel, "-t", x.pattern, "--ci", "--runInBand", "--coverage", "--coverageReporters=json", "--coverageDirectory={coverdir}", "--json", "--outputFile={result}"];
  return ["node", x.bin, "run", x.rel, "-t", x.pattern, "--coverage.enabled", `--coverage.provider=${x.provider ?? "v8"}`, "--coverage.reporter=json", "--coverage.reportsDirectory={coverdir}", "--coverage.allowExternal", "--coverage.reportOnFailure", "--reporter=json", "--reporter=default", "--outputFile.json={result}"];
}

/** The runner's entry point, relative to the package directory: in the package's node_modules, or the root's (hoisted). */
export function runnerBin(runner: TestRunner, pkg: string, hoisted: boolean): string {
  const rel = runner === "jest" ? "node_modules/jest/bin/jest.js" : "node_modules/vitest/vitest.mjs";
  return hoisted && pkg ? `${pkg.split("/").map(() => "..").join("/")}/${rel}` : rel;
}

/**
 * A test's full name as a pattern. jest joins describe and test names with spaces; vitest with " > " (and some versions
 * with spaces), so for vitest either separator matches, and the name may follow the file's. A template's `${…}` matches
 * anything.
 */
export function namePattern(runner: TestRunner, parts: string[]): string {
  const part = (p: string) => p.split(/\$\{[^}]*\}/).map(escape).join(".*");
  if (runner === "jest") return `^${parts.map(part).join(" ")}$`;
  return `(^|\\s)${parts.map(part).join("( > | )")}$`;
}

/**
 * What the plan's pnpm does about the repository's `packageManager` pin. pnpm switches itself to the pinned version
 * (downloading it) when the two differ; the plan runs the pnpm it names, offline, so a pin of another version of the same
 * major is run by the named pnpm with the switch turned off (pnpm 11: `--pm-on-fail=warn`, which also prints the
 * mismatch; earlier: `--config.manage-package-manager-versions=false`), and said so in the plan. A pin of another package
 * manager, or of another pnpm major, is refused: its lockfile and settings may not be this pnpm's.
 */
export function packageManagerPin(checkout: string, toolVersion: string): { flags: string[]; pin?: string; note?: string } {
  const m0 = manifest(checkout);
  // Corepack's `packageManager` string (`pnpm@11.24.0+sha512.…`), or `devEngines.packageManager` (an object, or a list of
  // them, `{ "name": "pnpm", "version": "11.24.0", "onFail": "error" }`), which pnpm 11 enforces. HedgeDoc uses the latter.
  const engines = m0.devEngines?.packageManager;
  const entry = Array.isArray(engines) ? (engines.find((e) => (e as { name?: unknown })?.name === "pnpm") ?? engines[0]) : engines;
  const named = entry && typeof entry === "object" ? (entry as { name?: unknown; version?: unknown }) : undefined;
  const declared = m0.packageManager ?? (named ? (typeof named.name === "string" && typeof named.version === "string" ? `${named.name}@${named.version}` : JSON.stringify(entry)) : entry);
  if (declared === undefined || declared === null || declared === "") return { flags: [] };
  const pin = typeof declared === "string" ? declared : JSON.stringify(declared);
  const m = /^(pnpm|npm|yarn|bun)@(\d+)\.(\d+)\.(\d+)/.exec(pin);
  // A pin that is not read is not ignored: installing past it could run a package manager the repository refuses.
  if (!m) throw new WorkspaceError("UNSUPPORTED", `package.json pins its package manager as ${pin}, which is not interpreted; name a pnpm that satisfies it in APPWORKS_PNPM once it is`);
  if (m[1] !== "pnpm") throw new WorkspaceError("UNSUPPORTED", `package.json pins ${pin}; runtime observation of TypeScript installs with pnpm`);
  const version = `${m[2]}.${m[3]}.${m[4]}`;
  if (version === toolVersion) return { flags: [], pin };
  const major = Number(toolVersion.split(".")[0]);
  if (Number(m[2]) !== major) throw new WorkspaceError("UNSUPPORTED", `package.json pins ${pin}; the available pnpm is ${toolVersion}, another major. Name a pnpm ${m[2]} in APPWORKS_PNPM`);
  const flags = major >= 11 ? ["--pm-on-fail=warn"] : ["--config.manage-package-manager-versions=false"];
  return { flags, pin, note: `package.json pins ${pin}; the plan runs pnpm ${toolVersion} (same major) without switching to the pinned version (${flags[0]}), so nothing is downloaded` };
}

/** Whether a package.json of the repository (to a depth of 4, outside node_modules) depends on `@trpc/server`. */
export function dependsOnTrpc(checkout: string): boolean {
  const walk = (dir: string, depth: number): boolean => {
    let entries: Dirent[];
    try {
      entries = readdirSync(join(checkout, dir), { withFileTypes: true });
    } catch {
      return false;
    }
    for (const e of entries) {
      if (e.isFile() && e.name === "package.json") {
        const m = manifest(join(checkout, dir));
        if ({ ...m.dependencies, ...m.devDependencies }["@trpc/server"]) return true;
      }
    }
    if (depth >= 4) return false;
    return entries.some((e) => e.isDirectory() && !e.name.startsWith(".") && e.name !== "node_modules" && walk(dir ? `${dir}/${e.name}` : e.name, depth + 1));
  };
  return walk("", 0);
}
