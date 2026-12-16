// Scores appworks.go-program/1 outputs for Memos against the pre-registered evaluation set (registered.json).
// Usage: node score.mjs <dir with base.json, M1.json, ...>  -> prints a JSON report on stdout.
// Each check encodes one expectation of registered.json as written; no expectation is relaxed here.
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const dir = process.argv[2];
const load = (id) => (existsSync(join(dir, `${id}.json`)) ? JSON.parse(readFileSync(join(dir, `${id}.json`), "utf8")) : undefined);
const entry = (d, name) => d.entries.find((e) => e.function.endsWith(`:${name}`));
const at = (e, loc, kind) => e.effects.filter((f) => f.at === loc && (!kind || f.kind === kind));
const kinds = (xs) => [...new Set((xs ?? []).map((x) => x.kind))].sort();
const conditional = (xs) => (xs ?? []).some((x) => x.conditional);
const stmt = (f) => (f.statement ?? []).filter((x) => x.kind === "constant").map((x) => x.detail).join("");
const guard = (f, loc) => f.guards.find((g) => g.at === loc);
const sideKinds = (g) => (g?.clauses ?? []).filter((c) => c.kind === "comparison" && c.operands?.length === 2).map((c) => c.operands.map(kinds));

// An origin expectation over every reported copy of an effect (one per call string): exact, imprecise (the expected
// kind is there with others, or marked conditional), missed, or contradicted (only other kinds, none unresolved).
function origin(copies, pick, expected) {
  if (!copies.length) return { verdict: "missed", reason: "effect not reported" };
  const per = copies.map((f) => pick(f));
  const ks = [...new Set(per.flatMap(kinds))].sort();
  const want = [expected].flat();
  if (!per.every((xs) => kinds(xs).some((k) => want.includes(k)))) {
    return { verdict: ks.every((k) => !want.includes(k)) && !ks.includes("unresolved") ? "contradicted" : "missed", reported: ks };
  }
  const extra = ks.filter((k) => !want.includes(k));
  return { verdict: extra.length || per.some(conditional) ? "imprecise" : "exact", reported: ks, ...(per.some(conditional) ? { conditional: true } : {}) };
}
// A guard expectation: present on every copy, failing outcome exits, and (when given) one comparison whose sides
// carry the expected kinds.
function guardCheck(copies, loc, sides) {
  if (!copies.length) return { verdict: "missed", reason: "effect not reported" };
  const gs = copies.map((f) => guard(f, loc));
  if (gs.some((g) => !g)) return { verdict: gs.some(Boolean) ? "imprecise" : "missed", reason: gs.some(Boolean) ? "on some call strings only" : "not reported" };
  if (!sides) return { verdict: "exact" };
  const ok = gs.every((g) => sideKinds(g).some(([a, b]) => (a.includes(sides[0]) && b.includes(sides[1])) || (a.includes(sides[1]) && b.includes(sides[0]))));
  const exact = gs.every((g) => sideKinds(g).some(([a, b]) => (a.join() === sides[0] && b.join() === sides[1]) || (a.join() === sides[1] && b.join() === sides[0])));
  return { verdict: !ok ? "missed" : exact ? "exact" : "imprecise", sides: gs.map((g) => sideKinds(g)) [0] };
}
const absent = (copies, loc) => ({ verdict: copies.length && copies.every((f) => !guard(f, loc)) ? "exact" : copies.length ? "missed" : "missed", reason: copies.length ? undefined : "effect not reported" });
const execCheck = (copies, test) => (!copies.length ? { verdict: "missed", reason: "effect not reported" } : copies.every((f) => test(f.executor ?? {})) ? { verdict: "exact" } : copies.some((f) => test(f.executor ?? {})) ? { verdict: "imprecise", reported: [...new Set(copies.map((f) => f.executor?.kind))] } : { verdict: "missed", reported: [...new Set(copies.map((f) => f.executor?.kind))] });
const pathHas = (copies, names) => (!copies.length ? { verdict: "missed" } : copies.every((f) => names.every((n) => f.path.some((p) => p.function.endsWith(n.split("{")[0]) && (!n.includes("{") || (p.candidates ?? 0) > 1)))) ? { verdict: "exact" } : { verdict: "missed", reported: copies[0].path.map((p) => p.function.split(":").pop() + (p.candidates ? `{${p.candidates}}` : "")) });
const yes = (b, extra) => ({ verdict: b ? "exact" : "missed", ...extra });

const S = "store/db/sqlite/";
function facts(d, shift = (file, l) => l) {
  const r = {};
  const C1 = entry(d, "APIService.DeclineSpaceInvitation");
  const sp = (n) => `${S}space.go:${shift("space.go", n)}`;
  const rx = (n) => `${S}reaction.go:${shift("reaction.go", n)}`;
  const c1 = at(C1, sp(329), "sql");
  r["C1.path"] = pathHas(c1, [":APIService.DeclineSpaceInvitation", ":Store.DeclineSpaceInvitation{", "store/db/sqlite:DB.DeclineSpaceInvitation"]);
  r["C1.statement"] = yes(c1.length && c1.every((f) => /space_id = \? AND user_id = \? AND status = \?/.test(stmt(f))));
  r["C1.space_id"] = origin(c1, (f) => f.args?.[0], "database");
  r["C1.user_id"] = origin(c1, (f) => f.args?.[1], "principal");
  r["C1.status"] = origin(c1, (f) => f.args?.[2], "constant");
  r["C1.guard.api560"] = guardCheck(c1, "server/api/space_service.go:560", ["database", "principal"]);
  r["C1.guard.store328"] = guardCheck(c1, "store/space.go:328", ["principal", "principal"]);
  r["C1.guard.sqlite318"] = guardCheck(c1, sp(318), ["principal", "principal"]);
  r["C1.guard.helper326"] = guardCheck(c1, sp(326));
  r["C1.transaction"] = execCheck(c1, (x) => x.kind === "transaction" && x.begin?.includes(sp(321)) && x.commit?.includes(sp(340)) && x.deferredRollback);
  r["C1.dispatch-ambiguous"] = yes(c1.length && c1.every((f) => f.path.some((p) => p.function.endsWith(":Store.DeclineSpaceInvitation") && p.candidates === 3)));

  const C2 = entry(d, "APIService.DeleteMemoReaction");
  const c2 = at(C2, rx(180), "sql"), c2r = at(C2, rx(170), "sql");
  r["C2.path"] = pathHas(c2, [":Store.DeleteReaction{", "store/db/sqlite:DB.DeleteReaction", "store/db/sqlite:DB.deleteReactionAsCreator"]);
  r["C2.id"] = origin(c2, (f) => f.args?.[0], "input");
  r["C2.read.id"] = origin(c2r, (f) => f.args?.[0], "input");
  r["C2.not-principal-scoped"] = yes(c2.length && c2.every((f) => !(f.args ?? []).flat().some((x) => x.kind === "principal")));
  r["C2.guard.api131"] = guardCheck(c2, "server/api/reaction_service.go:131", ["database", "principal"]);
  r["C2.guard.sqlite177"] = guardCheck(c2, rx(177), ["database", "principal"]);
  r["C2.transaction"] = execCheck(c2, (x) => x.kind === "transaction" && x.begin?.includes(rx(151)) && x.deferredRollback && x.commit?.length);
  // Registered: the non-actor branch (WHERE built at reaction.go:135-146) is not on this operation's path.
  r["C2.non-actor-branch-excluded"] = yes(!at(C2, rx(146), "sql").length, { reported: at(C2, rx(146), "sql").length });

  const C3 = entry(d, "APIService.UpsertMemoReaction");
  const c3 = at(C3, `${S}reaction.go:40`, "sql");
  r["C3.path"] = pathHas(c3, [":Store.UpsertReaction{", "store/db/sqlite:DB.UpsertReaction"]);
  r["C3.creator_id"] = origin(c3, (f) => f.args?.[0], "principal");
  // INSERT INTO reaction (creator_id, memo_id, reaction_type) SELECT ?, memo.id, ? FROM memo WHERE memo.id = ?:
  // placeholder 1 is creator_id, 2 is reaction_type, 3 is the memo.id the inserted memo_id is selected by.
  r["C3.memo_id"] = origin(c3, (f) => f.args?.[2], "database");
  r["C3.reaction_type"] = origin(c3, (f) => f.args?.[1], "input");
  // Registered: on this path the insert is inside BeginTx/Commit (Policy is non-nil).
  r["C3.transaction-on-path"] = execCheck(c3, (x) => x.kind === "transaction");

  const C4 = entry(d, "APIService.CreateMemo");
  const c4 = [...at(C4, `${S}memo.go:59`, "sql"), ...at(C4, `${S}memo.go:60`, "sql")];
  const spread = (f) => f.spread ?? (f.args ?? []).flat();
  r["C4.path"] = pathHas(c4, [":APIService.CreateMemo", ":Store.ApplyMemoMutation{", "store/db/sqlite:insertSQLiteMemo"]);
  r["C4.creator_id(principal in args)"] = yes(c4.length && c4.every((f) => spread(f).some((x) => x.kind === "principal")));
  r["C4.uid(generated in args)"] = yes(c4.length && c4.every((f) => spread(f).some((x) => x.kind === "generated")));
  r["C4.input(content/uid in args)"] = yes(c4.length && c4.every((f) => spread(f).some((x) => x.kind === "input")));
  r["C4.guard.165"] = guardCheck(c4, "server/api/memo_attachment_service.go:165", ["principal", "principal"]);
  r["C4.webhook-async"] = yes(C4.effects.some((f) => f.kind === "network" && f.async?.via?.includes("webhook.asyncPostQueue")));

  const C5 = entry(d, "APIService.DeleteMemo");
  const c5 = C5.effects.filter((f) => f.kind === "sql" && f.at.startsWith(S) && /DELETE FROM memo WHERE id IN/.test(stmt(f)));
  r["C5.memo-delete"] = yes(c5.length > 0, { at: [...new Set(c5.map((f) => f.at))] });
  r["C5.id"] = origin(c5, (f) => spread(f), "database");
  r["C5.guard.api511"] = guardCheck(c5, "server/api/memo_service.go:511");
  r["C5.guard.policy33"] = guardCheck(c5, `${S}memo_delete_policy.go:33`, ["database", "principal"]);
  r["C5.transaction"] = execCheck(c5, (x) => x.kind === "transaction" && x.begin?.includes(`${S}memo_delete_policy.go:13`) && x.commit?.includes(`${S}memo_delete_policy.go:63`));
  r["C5.attachment-cleanup-after-commit"] = yes(C5.effects.some((f) => f.kind === "filesystem"));

  const q = (d.async ?? []).find((c) => c.kind === "channel" && /webhook\.asyncPostQueue$/.test(c.channel));
  const workers = (d.async ?? []).filter((g) => g.kind === "goroutine" && /^internal\/webhook\/webhook\.go:/.test(g.at));
  r["A1.queue"] = yes(!!q && q.buffer === "128" && q.at === "internal/webhook/webhook.go:38", { reported: q && { at: q.at, buffer: q.buffer } });
  r["A1.worker"] = yes(!!q && q.receivers.length > 0 && workers.length > 0, { reported: workers.map((g) => g.at) });
  // Registered: four workers (a go statement in a loop of 4). The output has no field for how many times a go statement runs.
  r["A1.worker-count-4"] = yes(workers.some((g) => g.count === 4 || /4/.test(g.repeat ?? "")));
  // Registered at :212 (the select's default branch); the analyzer cites the select's send case (:210). Same select.
  const drop = q?.dropOnFull ?? [];
  r["A1.drop-on-full"] = { verdict: drop.includes("internal/webhook/webhook.go:212") ? "exact" : drop.includes("internal/webhook/webhook.go:210") ? "imprecise" : "missed", reported: drop, note: "the send case of the same select is cited, not the default branch" };
  r["A1.in-process"] = yes(!!q && /^in-process channel: not persisted/.test(q.storage));
  r["A1.post-is-network"] = yes(C4.effects.some((f) => f.kind === "network" && f.at.startsWith("internal/webhook/webhook.go:") && /asyncPostQueue/.test(f.async?.via ?? "")));
  r["A1.no-identity-passed"] = yes(C4.effects.filter((f) => f.async?.via?.includes("webhook.asyncPostQueue")).every((f) => !(f.args ?? []).flat().some((x) => x.kind === "principal" && !x.conditional)), { note: "the request carries a payload built under the caller's identity; no context is passed" });
  return r;
}

const base = load("base");
const report = { format: "appworks.behavior-evaluation-result/1", registered: "registered.json", outputs: Object.fromEntries(["base", "M1", "M2", "M3", "M4", "M5", "M6", "M7", "M7b", "K1", "K2"].map((id) => [id, load(id)?.digest ?? null])), baseline: facts(base), mutations: {} };
const B = report.baseline;
const delta = (m, f) => ({ facts: f, changed: Object.keys(f).filter((k) => JSON.stringify(f[k]) !== JSON.stringify(B[k])) });
const C1of = (d, loc) => at(entry(d, "APIService.DeclineSpaceInvitation"), loc, "sql");
const mut = {
  M1: (d) => { const c = C1of(d, `${S}space.go:329`); return { "user_id condition gone": yes(c.length && c.every((f) => !/user_id/.test(stmt(f)))), "no principal argument": yes(c.length && c.every((f) => !(f.args ?? []).some((a) => kinds(a).includes("principal")))), "space_id still database": origin(c, (f) => f.args?.[0], "database"), "guards unchanged": yes(c.length && ["server/api/space_service.go:560", "store/space.go:328", `${S}space.go:318`, `${S}space.go:326`].every((l) => c.every((f) => guard(f, l)))) }; },
  M2: (d) => { const c = at(entry(d, "APIService.DeleteMemoReaction"), `${S}reaction.go:180`, "sql"); const g = c.map((f) => guard(f, `${S}reaction.go:177`)); return { "177 actor side becomes input": yes(g.length && g.every((x) => x && sideKinds(x).some(([a, b]) => (a.includes("database") && b.includes("input")) || (b.includes("database") && a.includes("input"))))), "177 no longer database-vs-principal": yes(g.length && g.every((x) => x && !sideKinds(x).some(([a, b]) => (a.includes("database") && b.includes("principal")) || (b.includes("database") && a.includes("principal"))))), sides: { verdict: "info", reported: g[0] && sideKinds(g[0]) }, "delete id unchanged (input)": origin(c, (f) => f.args?.[0], "input") }; },
  M3: (d) => { const e = entry(d, "APIService.DeclineSpaceInvitation"); const c = at(e, `${S}space.go:352`, "sql"); return { "effect at space.go:352": yes(c.length > 0), "path through Revoke": pathHas(c, [":Store.RevokeSpaceInvitation{", "store/db/sqlite:DB.RevokeSpaceInvitation"]), "old delete at :329 gone": yes(!C1of(d, `${S}space.go:329`).length), "decline guards gone": yes(c.length && c.every((f) => !guard(f, "store/space.go:328") && !guard(f, `${S}space.go:318`))), "authorizeSQLiteSpaceAdmin guard enters": yes(c.length && c.every((f) => f.guards.some((g) => /authorizeSQLiteSpaceAdmin/.test(g.text)))), "authorizeSQLiteSpaceAdmin reads on path": yes(e.effects.some((f) => f.path.some((p) => /authorizeSQLiteSpaceAdmin/.test(p.function)))) }; },
  M4: (d) => { const e = entry(d, "APIService.DeclineSpaceInvitation"); const u = e.effects.filter((f) => f.kind === "sql" && /UPDATE user SET updated_ts = 0/.test(stmt(f))); return { "update of user reported": yes(u.length > 0, { at: [...new Set(u.map((f) => f.at))] }), "id = principal": origin(u.filter((f) => f.path.some((p) => p.function.endsWith("sqlite:DB.DeclineSpaceInvitation"))), (f) => f.args?.[0], "principal"), "also on other operations reaching the helper": yes(d.entries.filter((x) => x.effects.some((f) => /UPDATE user SET updated_ts = 0/.test(stmt(f)))).length >= 1, { entries: d.entries.filter((x) => x.effects.some((f) => /UPDATE user SET updated_ts = 0/.test(stmt(f)))).map((x) => x.function.split(":").pop()) }) }; },
  M5: (d) => { const e = entry(d, "APIService.DeclineSpaceInvitation"); const n = e.effects.filter((f) => f.path.some((p) => /deleteSpaceInvitationNotifications/.test(p.function))); return { "notification effects reported": yes(n.length > 0, { count: n.length }), "all asynchronous (goroutine)": yes(n.length && n.every((f) => f.async && /goroutine/.test(f.async.via)), { via: [...new Set(n.map((f) => f.async?.via))] }), "goroutine effect at the go statement": yes(e.effects.some((f) => f.kind === "goroutine" && f.at === "server/api/space_service.go:566")), "principal captured into the goroutine": yes(n.some((f) => [...(f.args ?? []).flat(), ...(f.spread ?? [])].some((x) => x.kind === "principal"))) }; },
  M6: (d) => { const c = C1of(d, `${S}space.go:329`); return { "delete no longer on the transaction": execCheck(c, (x) => x.kind === "database"), reported: { verdict: "info", reported: c.map((f) => f.executor) [0] } }; },
  M7: (d) => { const c = at(entry(d, "APIService.DeleteMemoReaction"), `${S}reaction.go:178`, "sql"); return { "sqlite guard gone": yes(c.length && c.every((f) => !f.guards.some((g) => g.at.startsWith(`${S}reaction.go:17`) && g.clauses.some((x) => x.kind === "comparison")))), "api guard 131 remains": guardCheck(c, "server/api/reaction_service.go:131", ["database", "principal"]) }; },
  M7b: (d) => { const c = C1of(d, `${S}space.go:327`); return { "helper error guard gone": yes(c.length && c.every((f) => !f.guards.some((g) => /requireSQLiteActiveUser/.test(g.text)))), "helper read still on path": yes(entry(d, "APIService.DeclineSpaceInvitation").effects.some((f) => f.at.startsWith(`${S}space.go:48`))) }; },
};
// Line shifts the edits cause (the delta facts compare the same statements, at their new lines).
const shifts = { M4: (f, l) => (f === "space.go" && l >= 486 ? l + 3 : l), M7: (f, l) => (f === "reaction.go" && l >= 177 ? l - 2 : l), M7b: (f, l) => (f === "space.go" && l >= 326 ? l - 2 : l), K1: (f, l) => (f === "space.go" && l >= 329 ? l + 1 : l) };
for (const [id, fn] of Object.entries(mut)) { const d = load(id); if (d) report.mutations[id] = { checks: fn(d), ...delta(id, facts(d, shifts[id])) }; }
// Controls: facts must be unchanged (K1 shifts space.go lines from 329 on by one).
const k1 = load("K1"), k2 = load("K2");
if (k1) report.mutations.K1 = delta("K1", facts(k1, shifts.K1));
if (k2) report.mutations.K2 = delta("K2", facts(k2));
const tally = (r) => Object.values(r).reduce((t, x) => ((t[x.verdict] = (t[x.verdict] ?? 0) + 1), t), {});
report.summary = { baseline: tally(B), mutations: Object.fromEntries(Object.entries(report.mutations).map(([k, v]) => [k, v.checks ? tally(v.checks) : { unchangedFacts: Object.keys(v.facts).length - v.changed.length, changed: v.changed }])) };
console.log(JSON.stringify(report, null, 1));
