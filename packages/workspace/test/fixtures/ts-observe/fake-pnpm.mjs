/**
 * A stand-in for pnpm in the TypeScript observation tests (a test double; never the network). `run(control)` serves the
 * commands the observation plan and `pnpmTool` use, records each call in `<control>/log.jsonl`, and refuses an install
 * that a real offline pnpm would refuse in the run's fresh HOME:
 *
 * - `--version`, `store path`, `config get cache-dir`: the store and metadata cache are `<control>/store` and `<control>/cache`.
 * - `install`: requires --offline, --frozen-lockfile, --ignore-scripts, the store, `--filter backend...`, and registry metadata
 *   in the cache it is told (`--cache-dir`), else in `$HOME/.cache/pnpm`, which in the run's fresh HOME is empty. It lays
 *   out jest where pnpm's linker would: the workspace root's node_modules under `nodeLinker: hoisted`, else the package's.
 * - `--filter backend^... run --if-present build`: builds `commons`.
 *
 * `<control>/control.json` can make the install or the build fail (`{ "install": "fail" }`, `{ "build": "fail" }`).
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export function run(control) {
  const argv = process.argv.slice(2);
  const settings = JSON.parse(readFileSync(join(control, "control.json"), "utf8"));
  const log = (entry) => appendFileSync(join(control, "log.jsonl"), JSON.stringify({ tool: "pnpm", argv, cwd: process.cwd(), home: process.env.HOME, node: process.env.FAKE_NODE_VERSION ?? null, ...entry }) + "\n");
  const flag = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
  const said = argv.join(" ");
  if (said === "--version") return void console.log("9.15.4");
  if (said === "store path") return void console.log(join(control, "store"));
  if (said === "config get cache-dir") return void console.log(join(control, "cache"));
  if (argv[0] === "install") {
    log({ step: "install" });
    const problems = [];
    for (const f of ["--offline", "--frozen-lockfile", "--ignore-scripts"]) if (!argv.includes(f)) problems.push(`not ${f}`);
    if (flag("--store-dir") !== join(control, "store")) problems.push(`store ${flag("--store-dir")} is not the listed store`);
    if (flag("--filter") !== "backend...") problems.push(`filter ${flag("--filter")}`);
    if (!existsSync("pnpm-lock.yaml")) problems.push("ERR_PNPM_NO_LOCKFILE");
    const cache = flag("--cache-dir") ?? join(process.env.XDG_CACHE_HOME || join(process.env.HOME ?? "/nonexistent", ".cache"), "pnpm");
    if (!existsSync(join(cache, "metadata", "registry.npmjs.org", "jest.json"))) problems.push(`ERR_PNPM_NO_OFFLINE_META  Failed to resolve jest@29.7.0 in package mirror ${cache}: no metadata in the offline cache`);
    if (settings.install === "fail") problems.push("ERR_PNPM_TARBALL_INTEGRITY  the store holds a corrupted tarball");
    if (problems.length) {
      console.error(problems.join("\n"));
      process.exit(1);
    }
    const hoisted = /^\s*nodeLinker\s*:\s*hoisted\b/m.test(existsSync("pnpm-workspace.yaml") ? readFileSync("pnpm-workspace.yaml", "utf8") : "");
    const bin = join(hoisted ? "node_modules" : join("backend", "node_modules"), "jest", "bin");
    mkdirSync(bin, { recursive: true });
    const jest = pathToFileURL(join(import.meta.dirname, "fake-jest.mjs")).href;
    writeFileSync(join(bin, "jest.js"), `import(${JSON.stringify(jest)}).then((m) => m.run(${JSON.stringify(control)}));\n`);
    console.log(`Packages: +412 (offline, ${hoisted ? "hoisted" : "isolated"})`);
    return;
  }
  if (argv[0] === "--filter" && argv.slice(2).join(" ") === "run --if-present build") {
    log({ step: "build", filter: argv[1] });
    if (argv[1] !== "backend^...") {
      console.error(`unexpected filter ${argv[1]}`);
      process.exit(1);
    }
    if (settings.build === "fail") {
      console.error("commons build$ tsc\nsrc/index.ts(1,14): error TS2304: Cannot find name 'missing'.");
      process.exit(2);
    }
    mkdirSync(join("commons", "dist"), { recursive: true });
    writeFileSync(join("commons", "dist", "index.js"), "exports.greeting = 'hi';\n");
    console.log("commons build$ tsc\nDone");
    return;
  }
  log({ step: "unexpected" });
  console.error(`fake pnpm: unexpected command: ${said}`);
  process.exit(2);
}
