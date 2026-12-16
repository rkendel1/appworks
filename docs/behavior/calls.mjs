// The unresolved and external calls of a go-program document, classified, with the ones on each entry's paths first.
// Usage: node calls.mjs <go-program.json> [<module root to strip from locations>]  -> JSON on stdout. Deterministic: sorted keys and lists.
import { readFileSync } from "node:fs";
const root = process.argv[3] ? process.argv[3].replace(/\/?$/, "/") : undefined;
const d = JSON.parse(root ? readFileSync(process.argv[2], "utf8").split(JSON.stringify(root).slice(1, -1)).join("") : readFileSync(process.argv[2], "utf8"));
const pkgOf = (callee) => {
  const n = callee.replace(/^\(\*?/, "");
  const p = n.includes(")") ? n.slice(0, n.indexOf(")")) : n;
  const i = p.lastIndexOf(".");
  return i > p.lastIndexOf("/") ? p.slice(0, i) : p;
};
const count = (xs, key) => Object.fromEntries(Object.entries(xs.reduce((m, x) => ((m[key(x)] = (m[key(x)] ?? 0) + 1), m), {})).sort(([a], [b]) => (a < b ? -1 : 1)));
const matters = (c) => c.dispatch === "unresolved" || !["none-known", "logging"].includes(c.class);
const module = d.unresolved.sites;
const out = {
  program: d.digest,
  module: { sites: module.length, byDispatchAndClass: count(module, (c) => `${c.dispatch}/${c.class}`), noTarget: module.filter((c) => c.dispatch === "unresolved").map((c) => ({ at: c.at, callee: c.callee, class: c.class })).sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0)), unknownExternalByPackage: count(module.filter((c) => c.dispatch === "external" && c.class === "unknown"), (c) => pkgOf(c.callee)) },
  entries: d.entries.map((e) => {
    const calls = (e.calls ?? []).filter((c) => c.dispatch === "external" || c.dispatch === "unresolved");
    const effectFns = new Set((e.effects ?? []).flatMap((f) => (f.path ?? []).map((p) => p.function)));
    const onEffectPath = calls.filter((c) => effectFns.has(c.from));
    return {
      entry: e.function.replace(/^function:/, ""),
      calls: (e.calls ?? []).length,
      externalOrUnresolved: calls.length,
      byDispatchAndClass: count(calls, (c) => `${c.dispatch}/${c.class}`),
      onEffectPaths: { total: onEffectPath.length, mayMatter: count(onEffectPath.filter(matters), (c) => `${c.dispatch}/${c.class}`) },
      noTargetOnEffectPaths: onEffectPath.filter((c) => c.dispatch === "unresolved").map((c) => `${c.at} ${c.callee} [${c.class}]`).sort(),
      dynamicDispatch: (e.calls ?? []).filter((c) => (c.candidates ?? []).length > 1).length
    };
  })
};
console.log(JSON.stringify(out, null, 1));
