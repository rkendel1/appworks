/**
 * Probes for Go operations: AppWorks's own `_test.go` files, written into the observation clone and run by the same
 * `go test` argv as the application's tests. This is deliberately narrow. A probe is a new test file in a package that
 * already exists. It is compiled with that package, so it uses the repository's own helpers and test conventions. It
 * must call the operation's handler. Nothing else about Go testing is added: no other runner, no generated code.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { WorkspaceError } from "./model.js";

export interface GoProbe {
  path: string;
  text: string;
  digest: string;
  author: "appworks";
}

export interface GoProbeTest {
  node: string;
  name: string;
  path: string;
  package: string;
  origin: "probe";
}

const packageClause = (text: string) => /^package\s+([A-Za-z_]\w*)/m.exec(text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, ""))?.[1];

/**
 * Checks each probe and returns it with its digest, and the tests the plan takes from it. A probe must:
 * - be a relative `_test.go` path that does not exist in the repository (a probe adds a file, it never replaces one);
 * - sit in a directory that already holds Go files, with one of their package clauses (`p` or `p_test`), so it compiles
 *   as part of that package;
 * - call the handler's method by name (`.DeleteMemo(` for `function:server/api:APIService.DeleteMemo`);
 * - declare at least one `func TestX(t *testing.T)`: each is one planned test.
 */
export function goProbes(checkout: string, handler: string, probes: Array<{ path: string; text: string }>): { probes: GoProbe[]; tests: GoProbeTest[] } {
  const method = handler.split(/[.:]/).at(-1) ?? "";
  const out: GoProbe[] = [];
  const tests: GoProbeTest[] = [];
  for (const pr of probes) {
    const path = pr.path.replace(/^\.\//, "");
    if (!path || path.startsWith("/") || path.split("/").includes("..") || !path.endsWith("_test.go")) throw new WorkspaceError("UNSUPPORTED", `probe path ${pr.path} must be a relative _test.go path inside the repository`);
    if (existsSync(join(checkout, path))) throw new WorkspaceError("UNSUPPORTED", `probe path ${path} exists in the repository: a probe adds a file, it never replaces one`);
    const dir = dirname(path);
    let goFiles: string[] = [];
    try {
      goFiles = readdirSync(join(checkout, dir)).filter((f) => f.endsWith(".go"));
    } catch {
      goFiles = [];
    }
    if (!goFiles.length) throw new WorkspaceError("UNSUPPORTED", `probe ${path} must be in a directory that already holds Go files; ${dir} holds none`);
    const packages = new Set(goFiles.map((f) => packageClause(readFileSync(join(checkout, dir, f), "utf8"))).filter((x): x is string => !!x));
    // The directory's package, or its external test package (`p_test`), which go compiles alongside it.
    for (const name of [...packages]) if (!name.endsWith("_test")) packages.add(`${name}_test`);
    const own = packageClause(pr.text);
    if (!own || !packages.has(own)) throw new WorkspaceError("UNSUPPORTED", `probe ${path} declares package ${own ?? "(none)"}; ${dir} is package ${[...packages].sort().join(" or ")}`);
    if (!method || !new RegExp(`\\.${method}\\(`).test(pr.text)) throw new WorkspaceError("NOT_FOUND", `probe ${path} does not call ${handler} (.${method}(...))`);
    const names = [...pr.text.matchAll(/^func (Test\w*)\(\s*\w+\s+\*testing\.T\s*\)/gm)].map((m) => m[1]!);
    if (!names.length) throw new WorkspaceError("NOT_FOUND", `probe ${path} declares no func TestX(t *testing.T)`);
    out.push({ path, text: pr.text, digest: `sha256:${createHash("sha256").update(pr.text).digest("hex")}`, author: "appworks" });
    for (const name of [...new Set(names)]) tests.push({ node: `probe:${path}#${name}`, name, path, package: dir, origin: "probe" });
  }
  return { probes: out, tests };
}
