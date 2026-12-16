import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { jestAssertions, jestSuiteError, jestVerdict } from "@appport/capability-graph";
import { dependsOnTrpc, lockedVitest, namePattern, packageManagerPin, runnerBin, testArgv, testRunnerOf } from "../src/node-tests.js";

const dir = mkdtempSync(join(tmpdir(), "node-tests-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const repo = (files: Record<string, string>) => {
  const root = mkdtempSync(join(dir, "repo-"));
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(join(root, f, ".."), { recursive: true });
    writeFileSync(join(root, f), text);
  }
  return root;
};

/** A pnpm-lock.yaml (v9) excerpt in Karakeep's shape: the root, the tRPC package with vitest, a hoisted package list. */
const lock = (extra = "") => `lockfileVersion: '9.0'

importers:

  .:
    devDependencies:
      turbo:
        specifier: ^2.0.0
        version: 2.5.0

  packages/trpc:
    dependencies:
      '@trpc/server':
        specifier: ^11.9.0
        version: 11.9.0(typescript@5.9.3)
    devDependencies:
${extra}      vitest:
        specifier: ^4.1.11
        version: 4.1.12(@types/node@26.6.1)(vite@8.3.8)

  packages/web:
    devDependencies:
      '@vitest/coverage-v8':
        specifier: ^4.1.11
        version: 4.1.12(vitest@4.1.12)

packages:

  '@trpc/server@11.9.0':
    resolution: {integrity: sha512-x}

  '@vitest/coverage-v8@4.1.12':
    resolution: {integrity: sha512-y}
`;

describe("how a TypeScript observation runs a package's tests", () => {
  it("chooses vitest by the package's config or dependencies, jest otherwise", () => {
    const root = repo({
      "packages/trpc/package.json": `{ "name": "@kk/trpc", "devDependencies": { "vitest": "^4.1.11" } }`,
      "packages/cfg/package.json": `{ "name": "cfg" }`,
      "packages/cfg/vitest.config.ts": "export default {};\n",
      "backend/package.json": `{ "name": "backend", "devDependencies": { "jest": "29", "vitest": "1" } }`,
      "plain/package.json": `{ "name": "plain" }`
    });
    expect(testRunnerOf(root, "packages/trpc")).toBe("vitest");
    expect(testRunnerOf(root, "packages/cfg")).toBe("vitest");
    expect(testRunnerOf(root, "backend")).toBe("jest");
    expect(testRunnerOf(root, "plain")).toBe("jest");
  });

  it("reads the locked vitest and a coverage provider the package can resolve", () => {
    // Isolated linker: the v8 provider is another importer's, so not resolvable from packages/trpc.
    expect(lockedVitest(lock(), "packages/trpc", false)).toEqual({ version: "4.1.12" });
    // Hoisted: every locked package is in the root's node_modules.
    expect(lockedVitest(lock(), "packages/trpc", true)).toEqual({ version: "4.1.12", provider: "v8" });
    // The package's own istanbul provider is used when it is the only one it can resolve; v8 is preferred over it.
    const both = "      '@vitest/coverage-istanbul':\n        specifier: ^4.1.11\n        version: 4.1.12(vitest@4.1.12)\n      '@vitest/coverage-v8':\n        specifier: ^4.1.11\n        version: 4.1.12(vitest@4.1.12)\n";
    expect(lockedVitest(lock(both), "packages/trpc", true)).toEqual({ version: "4.1.12", provider: "v8" });
    const own = "      '@vitest/coverage-istanbul':\n        specifier: ^4.1.11\n        version: 4.1.12(vitest@4.1.12)\n";
    expect(lockedVitest(lock(own), "packages/trpc", false)).toEqual({ version: "4.1.12", provider: "istanbul" });
    expect(lockedVitest(lock(), "packages/none", false)).toEqual({});
  });

  it("builds vitest's argv, and leaves jest's as it was", () => {
    const pattern = namePattern("vitest", ["Highlight Routes", "delete highlight"]);
    expect(pattern).toBe("(^|\\s)Highlight Routes( > | )delete highlight$");
    for (const name of ["Highlight Routes > delete highlight", "Highlight Routes delete highlight", "routers/highlights.test.ts Highlight Routes > delete highlight"]) expect(new RegExp(pattern).test(name)).toBe(true);
    expect(new RegExp(pattern).test("Highlight Routes > delete highlights")).toBe(false);
    expect(namePattern("vitest", ["x ${id}"])).toBe("(^|\\s)x .*$");
    expect(runnerBin("vitest", "packages/trpc", true)).toBe("../../node_modules/vitest/vitest.mjs");
    expect(runnerBin("vitest", "packages/trpc", false)).toBe("node_modules/vitest/vitest.mjs");
    expect(testArgv({ runner: "vitest", bin: runnerBin("vitest", "packages/trpc", true), rel: "routers/highlights.test.ts", pattern, provider: "v8" })).toEqual([
      "node", "../../node_modules/vitest/vitest.mjs", "run", "routers/highlights.test.ts", "-t", pattern,
      "--coverage.enabled", "--coverage.provider=v8", "--coverage.reporter=json", "--coverage.reportsDirectory={coverdir}", "--coverage.allowExternal", "--coverage.reportOnFailure",
      "--reporter=json", "--reporter=default", "--outputFile.json={result}"
    ]);
    expect(testArgv({ runner: "vitest", bin: "b", rel: "r", pattern: "p" })).toContain("--coverage.provider=v8");
    // jest: exactly the argv observation used before vitest existed here (HedgeDoc's approved plans).
    expect(namePattern("jest", ["AppWorks probe DELETE alias state", "a denied anonymous request leaves every table unchanged"])).toBe("^AppWorks probe DELETE alias state a denied anonymous request leaves every table unchanged$");
    expect(testArgv({ runner: "jest", bin: runnerBin("jest", "backend", true), rel: "test/a.e2e-spec.ts", pattern: "^x$", e2e: true })).toEqual(["node", "--experimental-vm-modules", "../node_modules/jest/bin/jest.js", "--config", "jest-e2e.json", "--runTestsByPath", "test/a.e2e-spec.ts", "-t", "^x$", "--ci", "--runInBand", "--coverage", "--coverageReporters=json", "--coverageDirectory={coverdir}", "--json", "--outputFile={result}"]);
  });

  it("runs the named pnpm against another pinned version of the same major without switching, and refuses others", () => {
    const pinned = (pin?: string) => repo({ "package.json": JSON.stringify({ name: "x", ...(pin ? { packageManager: pin } : {}) }) });
    expect(packageManagerPin(pinned(), "11.24.0")).toEqual({ flags: [] });
    expect(packageManagerPin(pinned("pnpm@11.24.0"), "11.24.0")).toEqual({ flags: [], pin: "pnpm@11.24.0" });
    const karakeep = packageManagerPin(pinned("pnpm@11.28.9+sha512.abc"), "11.24.0");
    expect(karakeep.flags).toEqual(["--pm-on-fail=warn"]);
    expect(karakeep.note).toMatch(/pins pnpm@11\.28\.9.*runs pnpm 11\.24\.0/);
    expect(packageManagerPin(pinned("pnpm@10.30.0"), "10.33.0").flags).toEqual(["--config.manage-package-manager-versions=false"]);
    expect(() => packageManagerPin(pinned("pnpm@10.30.0"), "11.24.0")).toThrow(/another major/);
    expect(() => packageManagerPin(pinned("yarn@4.1.0"), "11.24.0")).toThrow(/installs with pnpm/);
    expect(() => packageManagerPin(pinned("pnpm@latest"), "11.24.0")).toThrow(/not interpreted/);
  });

  it("reads devEngines.packageManager, where HedgeDoc pins pnpm, and refuses another major", () => {
    const engines = (packageManager: unknown) => repo({ "package.json": JSON.stringify({ name: "x", devEngines: { packageManager } }) });
    const hedgedoc = engines({ name: "pnpm", version: "11.24.0", onFail: "error" });
    expect(packageManagerPin(hedgedoc, "11.24.0")).toEqual({ flags: [], pin: "pnpm@11.24.0" });
    // HedgeDoc's observe.6 ran pnpm 10.33.0 past this pin, and its install failed on the pnpm 11 lockfile.
    expect(() => packageManagerPin(hedgedoc, "10.33.0")).toThrow(/pins pnpm@11\.24\.0; the available pnpm is 10\.33\.0, another major/);
    expect(packageManagerPin(engines([{ name: "npm", version: "10.0.0" }, { name: "pnpm", version: "11.24.0" }]), "11.24.0").pin).toBe("pnpm@11.24.0");
    expect(() => packageManagerPin(engines({ version: "11.24.0" }), "11.24.0")).toThrow(/not interpreted/);
  });

  it("knows a tRPC repository by a package's dependency on @trpc/server", () => {
    expect(dependsOnTrpc(repo({ "package.json": "{}", "packages/trpc/package.json": `{ "dependencies": { "@trpc/server": "^11" } }` }))).toBe(true);
    expect(dependsOnTrpc(repo({ "package.json": "{}", "node_modules/x/package.json": `{ "dependencies": { "@trpc/server": "^11" } }` }))).toBe(false);
  });

  it("reads vitest's JSON reporter with jest's readers", () => {
    // The shape vitest's JSON reporter writes (vitest 4/5): jest's, with skipped tests for names -t did not select.
    const result = JSON.stringify({
      numTotalTests: 3,
      success: true,
      testResults: [
        {
          name: "/clone/packages/trpc/routers/highlights.test.ts",
          status: "passed",
          message: "",
          assertionResults: [
            { ancestorTitles: ["Highlight Routes"], fullName: "Highlight Routes delete highlight", status: "passed", title: "delete highlight", failureMessages: [] },
            { ancestorTitles: ["Highlight Routes"], fullName: "Highlight Routes update highlight", status: "skipped", title: "update highlight", failureMessages: [] }
          ]
        }
      ]
    });
    expect(jestVerdict(result)).toBe("pass");
    expect(jestAssertions(result)).toEqual([{ name: "Highlight Routes delete highlight", status: "passed" }]);
    const failed = JSON.stringify({ testResults: [{ status: "failed", message: "", assertionResults: [{ fullName: "H d", status: "failed", failureMessages: ["AssertionError: expected 1 to be 2"] }] }] });
    expect(jestVerdict(failed)).toBe("fail");
    expect(jestAssertions(failed)[0]!.failure).toBe("AssertionError: expected 1 to be 2");
    // A file that failed to load (an import error): no tests, the file failed, with the message.
    const broken = JSON.stringify({ testResults: [{ status: "failed", message: "Failed to load url @karakeep/db", assertionResults: [] }] });
    expect(jestVerdict(broken)).toBe("none");
    expect(jestSuiteError(broken)).toMatch(/failed to load.*Failed to load url @karakeep\/db/);
  });
});
