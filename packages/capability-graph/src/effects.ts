/**
 * Questions about what operations do to data, answered from the graph's record-level effects (`via` entries on `reads`
 * and `writes` edges: filter, sources, sets, transaction) and its data layer (`references`). Every answer separates what
 * the graph establishes from what it does not, and says why; a relationship the graph does not know is never answered as
 * if it did. A filter on the principal is reported as a filter, never as an authorization guarantee.
 */
import type { CapabilityGraph } from "./model.js";

export interface Source {
  kind: string;
  expression: string;
  rule?: string;
  setBy?: string;
  conditional?: boolean;
  through: string[];
}
export interface Condition {
  column: string;
  op: string;
  value?: { expression: string; kind: string; sources?: Source[]; argument?: string };
  when?: string;
}
export type Filter =
  | { status: "none" }
  | { status: "not-read"; reason: string }
  | { status: "read"; all: Condition[]; any?: Condition[][][]; unresolved: string[]; passedIn?: Array<{ part: string; callers: Array<{ function: string; argument: string | null; filter?: Filter }> }> };

export interface Access {
  operation: string;
  table: string;
  relation: "reads" | "writes";
  /** The edge's status (`inferred` for statically read accesses). */
  status: string;
  effect: string;
  function: string;
  depth: number | null;
  path: string;
  line: number;
  filter?: Filter;
  joins?: Array<{ table: string; kind: string; on: Condition[]; unresolved?: string[] }>;
  sets?: { columns: string[]; unresolved?: string };
  transaction?: { kind: string; line?: number; name?: string };
  statement?: string;
  /** What the Go analysis says of this statement on the operation (inferred): see build.ts goAccess. */
  go?: GoAccess;
}

export interface GoAccess {
  /** false: the Go analysis has no call of the statement on the operation's call strings. */
  reached?: false;
  note?: string;
  at?: string;
  callStrings?: number;
  paths?: string[];
  executors?: Array<{ kind: string; begin?: string[]; commit?: string[]; rollback?: string[]; deferredRollback?: boolean; detail?: string }>;
  async?: Array<{ via: string; at: string }>;
  guards?: Array<{ at: string; function: string; text: string; exits: string; reachedWhen: string; onEveryCallString: boolean; comparisons: string[] }>;
  spread?: Source[];
  status: string;
}

const table = (id: string) => id.replace(/^data:table:/, "");

/** Every record-level access the graph holds: one per `via` entry of a `reads`/`writes` edge to a table. */
export function accesses(graph: CapabilityGraph): Access[] {
  const out: Access[] = [];
  for (const e of graph.edges) {
    if ((e.kind !== "reads" && e.kind !== "writes") || !e.to.startsWith("data:table:")) continue;
    for (const v of (e.attributes.via as Array<Record<string, unknown>> | undefined) ?? [])
      out.push({
        operation: e.from,
        table: table(e.to),
        relation: e.kind,
        status: e.status,
        effect: String(v.effect),
        function: String(v.function),
        depth: (v.depth as number | null | undefined) ?? null,
        path: String(v.path),
        line: Number(v.line),
        ...(v.filter ? { filter: v.filter as Filter } : {}),
        ...(v.joins ? { joins: v.joins as Access["joins"] } : {}),
        ...(v.sets ? { sets: v.sets as Access["sets"] } : {}),
        ...(v.transaction ? { transaction: v.transaction as Access["transaction"] } : {}),
        ...(v.statement ? { statement: String(v.statement) } : {}),
        ...(v.go ? { go: v.go as Access["go"] } : {})
      });
  }
  return out.sort((a, b) => (a.operation < b.operation ? -1 : a.operation > b.operation ? 1 : a.table < b.table ? -1 : a.table > b.table ? 1 : a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line));
}

/** The sources a condition's value reduces to: a `derived` value stands for the sources of its arguments. */
function leaves(sources: Source[]): Array<Source & { viaCall?: string }> {
  return sources.flatMap((s) => {
    const from = (s as Source & { from?: Source[] }).from;
    if (s.kind !== "derived") return [s];
    if (!from?.length) return [{ ...s, kind: "unresolved" }];
    return leaves(from).map((l) => ({ ...l, viaCall: s.expression }));
  });
}

/**
 * A condition's relation to the authenticated principal. `full`: every source is the principal, as named (`ctx.user…`,
 * an authenticated-user parameter). `partial`: the principal on some call paths, or only through a call over it (the
 * call may transform it). `none`: every source is established and none is the principal. `unknown`: some source is not
 * established (untraced, a spread, a Go value): the value may or may not be the principal.
 */
export function principalLink(c: Condition): "full" | "partial" | "none" | "unknown" {
  const v = c.value;
  if (!v) return "none";
  if (v.kind === "literal" || v.kind === "column" || v.kind === "subquery") return "none";
  const ls = leaves(v.sources ?? []);
  if (!ls.length) return "unknown";
  const p = ls.filter((s) => s.kind === "principal");
  if (p.length === ls.length && !p.some((s) => s.viaCall || s.conditional)) return "full";
  if (p.length) return "partial";
  return ls.some((s) => s.kind === "unresolved") ? "unknown" : "none";
}

/** How an access's filter relates to the principal. */
export type Ownership =
  | { kind: "principal-filter"; conditions: Condition[] }
  | { kind: "conditional-principal-filter"; conditions: Condition[]; why: string }
  | { kind: "no-principal-filter"; filter: "none" | "read"; conditions: Condition[] }
  | { kind: "unknown"; why: string };

export function ownershipOf(a: Access): Ownership {
  const f = a.filter;
  if (!f) return { kind: "unknown", why: a.effect === "insert" ? "an insert has no filter" : "no filter recorded for this access" };
  if (f.status === "not-read") return { kind: "unknown", why: `filter not read: ${f.reason}` };
  if (f.status === "none") return { kind: "no-principal-filter", filter: "none", conditions: [] };
  const anyConds = (f.any ?? []).flat(2);
  const full = f.all.filter((c) => !c.when && principalLink(c) === "full");
  if (full.length) return { kind: "principal-filter", conditions: full };
  const linked = (c: Condition) => ["full", "partial"].includes(principalLink(c));
  const weak = [...f.all.filter(linked), ...anyConds.filter(linked)];
  if (weak.length) {
    const why = weak.some((c) => c.when)
      ? "applies only under a runtime condition"
      : weak.some((c) => f.all.includes(c) && principalLink(c) === "partial")
        ? "the value is the principal only on some call paths, or only through a call over it"
        : "inside an OR";
    return { kind: "conditional-principal-filter", conditions: weak, why };
  }
  const passed = (f.passedIn ?? []).flatMap((p) => p.callers.flatMap((c) => (c.filter && c.filter.status === "read" ? c.filter.all.filter((x) => !x.when && principalLink(x) === "full") : [])));
  if (passed.length) return { kind: "conditional-principal-filter", conditions: passed, why: "in a filter a caller passes in (holds for that caller)" };
  const unknown = [...f.all, ...anyConds].filter((c) => principalLink(c) === "unknown");
  if (unknown.length) return { kind: "unknown", why: `value source not established for ${unknown.map((c) => c.column).slice(0, 3).join(", ")}${unknown[0]?.value?.sources?.[0]?.through.slice(-1)[0] ? ` (${unknown[0]!.value!.sources![0]!.through.slice(-1)[0]})` : ""}` };
  if (f.unresolved.length) return { kind: "unknown", why: `filter partly unread: ${f.unresolved.slice(0, 2).join("; ")}` };
  if (f.passedIn?.length) return { kind: "unknown", why: "part of the filter is passed in by callers whose filters do not name the principal" };
  return { kind: "no-principal-filter", filter: "read", conditions: [...f.all, ...anyConds] };
}

// ---- 1. What an operation can do to records ----

export interface OperationEffects {
  graph: string;
  operation: string;
  creates: Access[];
  changes: Access[];
  deletes: Access[];
  reads: Access[];
  /** Writes whose effect is not recorded (`unknown`). */
  other: Access[];
  /** What limits the answer. */
  notEstablished: string[];
}

export function operationEffects(graph: CapabilityGraph, operation: string): OperationEffects {
  const op = graph.nodes.find((n) => n.id === operation && n.kind === "operation");
  if (!op) throw new Error(`no operation ${operation} in graph ${graph.digest}`);
  const mine = accesses(graph).filter((a) => a.operation === operation);
  const notEstablished: string[] = [];
  const unresolved = Number(op.attributes.unresolvedCalls ?? 0);
  if (unresolved > 0) notEstablished.push(`${unresolved} call(s) reached by this operation are unresolved: what they do to data is not seen`);
  if (op.attributes.truncated) notEstablished.push("reachability was truncated");
  const holes = graph.edges.filter((e) => e.from === operation && (e.kind === "reads" || e.kind === "writes") && e.to.startsWith("data-access:"));
  const named = new Set(mine.map((a) => a.path));
  const unnamed = holes.filter((e) => !named.has(e.to.slice("data-access:".length)));
  if (unnamed.length) notEstablished.push(`SQL in ${unnamed.length} file(s) is reached but no table was read from it: ${unnamed.map((e) => e.to.slice("data-access:".length)).slice(0, 5).join(", ")}`);
  const unread = mine.filter((a) => a.relation === "writes" && a.filter && a.filter.status !== "none" && (a.filter.status === "not-read" || a.filter.unresolved.length));
  if (unread.length) notEstablished.push(`${unread.length} write(s) have a filter not fully read: which rows they touch is not established`);
  return {
    graph: graph.digest,
    operation,
    creates: mine.filter((a) => a.relation === "writes" && a.effect === "insert"),
    changes: mine.filter((a) => a.relation === "writes" && a.effect === "update"),
    deletes: mine.filter((a) => a.relation === "writes" && a.effect === "delete"),
    reads: mine.filter((a) => a.relation === "reads"),
    other: mine.filter((a) => a.relation === "writes" && !["insert", "update", "delete"].includes(a.effect)),
    notEstablished
  };
}

// ---- 2. Which operations can modify a table ----

export interface TableModifiers {
  graph: string;
  table: string;
  operations: Array<{ operation: string; effects: string[]; accesses: Access[] }>;
  notEstablished: string[];
}

export function tableModifiers(graph: CapabilityGraph, name: string): TableModifiers {
  const writes = accesses(graph).filter((a) => a.relation === "writes" && a.table === name);
  const by = new Map<string, Access[]>();
  for (const a of writes) by.set(a.operation, [...(by.get(a.operation) ?? []), a]);
  const notEstablished: string[] = [];
  const blind = graph.nodes.filter((n) => n.kind === "operation" && Number(n.attributes.unresolvedCalls ?? 0) > 0 && !by.has(n.id));
  if (blind.length) notEstablished.push(`${blind.length} other operation(s) reach unresolved calls; they may modify ${name} through them`);
  const hint = graph.edges.filter((e) => e.kind === "writes" && e.to.startsWith("data-access:") && !by.has(e.from) && e.to.includes(name));
  if (hint.length) notEstablished.push(`${new Set(hint.map((e) => e.from)).size} operation(s) write SQL in files named like ${name} whose table was not read`);
  return { graph: graph.digest, table: name, operations: [...by].map(([operation, list]) => ({ operation, effects: [...new Set(list.map((a) => a.effect))].sort(), accesses: list })), notEstablished };
}

// ---- 3 & 4. Ownership predicates, and deletions of a user's records ----

export interface OwnershipReport {
  graph: string;
  /** Per operation with writes: each write's relation to the principal, and the operation's guards. */
  operations: Array<{
    operation: string;
    writes: Array<{ access: Access; ownership: Ownership }>;
    guards: string[];
    verdict: "every write filtered by the principal" | "some writes filtered by the principal, the others not" | "some writes filtered by the principal, the others not established" | "no write filtered by the principal" | "not established";
  }>;
}

export function ownershipReport(graph: CapabilityGraph): OwnershipReport {
  const all = accesses(graph).filter((a) => a.relation === "writes" && a.effect !== "insert");
  const ops = [...new Set(all.map((a) => a.operation))].sort();
  return {
    graph: graph.digest,
    operations: ops.map((operation) => {
      const writes = all.filter((a) => a.operation === operation).map((access) => ({ access, ownership: ownershipOf(access) }));
      const guards = graph.edges.filter((e) => e.kind === "guarded-by" && e.from === operation).map((e) => e.to).sort();
      const kinds = writes.map((w) => w.ownership.kind);
      const open = kinds.some((k) => k === "unknown" || k === "conditional-principal-filter");
      const verdict: OwnershipReport["operations"][number]["verdict"] = kinds.every((k) => k === "principal-filter")
        ? "every write filtered by the principal"
        : kinds.some((k) => k === "principal-filter")
          ? open
            ? "some writes filtered by the principal, the others not established"
            : "some writes filtered by the principal, the others not"
          : open
            ? "not established"
            : "no write filtered by the principal";
      return { operation, writes, guards, verdict };
    })
  };
}

export interface UserDeletions {
  graph: string;
  /** Deletes whose filter holds the principal: they delete the requesting user's rows (as filtered). */
  principalFiltered: Array<{ access: Access; conditions: Condition[] }>;
  /** Deletes filtered on a column that references the user table, by a value not traced to the principal. */
  userLinkedNotPrincipal: Array<{ access: Access; columns: string[] }>;
  /** Deletes of the user table itself. */
  userTable: Access[];
  /** Other deletes of tables that reference the user table, whose filter does not say whose rows they are. */
  userOwnedTables: Array<{ access: Access; ownership: Ownership["kind"] }>;
  notEstablished: string[];
}

const norm = (c: string) => c.split(".").pop()!.replace(/[`"_]/g, "").toLowerCase();

export function userDeletions(graph: CapabilityGraph, userTable?: string): UserDeletions {
  const users = userTable ?? (graph.nodes.find((n) => n.id === "data:table:user") ? "user" : graph.nodes.find((n) => n.id === "data:table:users") ? "users" : undefined);
  const deletes = accesses(graph).filter((a) => a.relation === "writes" && a.effect === "delete");
  const userCols = new Map<string, string[]>();
  if (users)
    for (const e of graph.edges.filter((x) => x.kind === "references" && x.to === `data:table:${users}`))
      for (const f of (e.attributes.foreignKeys as Array<{ columns: string[] }> | undefined) ?? []) userCols.set(table(e.from), [...(userCols.get(table(e.from)) ?? []), ...f.columns]);
  const out: UserDeletions = { graph: graph.digest, principalFiltered: [], userLinkedNotPrincipal: [], userTable: [], userOwnedTables: [], notEstablished: [] };
  if (!users) out.notEstablished.push("no user table in the graph (looked for `user` and `users`); name one");
  for (const a of deletes) {
    if (users && a.table === users) out.userTable.push(a);
    const o = ownershipOf(a);
    if (o.kind === "principal-filter") {
      out.principalFiltered.push({ access: a, conditions: o.conditions });
      continue;
    }
    const cols = (userCols.get(a.table) ?? []).map(norm);
    const hits = a.filter?.status === "read" ? a.filter.all.filter((c) => cols.includes(norm(c.column))).map((c) => c.column) : [];
    if (hits.length) out.userLinkedNotPrincipal.push({ access: a, columns: hits });
    else if (userCols.has(a.table)) out.userOwnedTables.push({ access: a, ownership: o.kind });
  }
  const unknown = deletes.filter((a) => ownershipOf(a).kind === "unknown").length;
  if (unknown) out.notEstablished.push(`${unknown} delete(s) have a filter not fully read or a value not traced: whether they are bound to the principal is not established`);
  out.notEstablished.push("a delete that cascades by foreign key removes more than its own table: see `data <table>`'s cascade prediction");
  return out;
}

// ---- 5. Dependencies on a column ----

export interface ColumnDependents {
  graph: string;
  table: string;
  column: string;
  /** Accesses whose filter, join or set columns name the column (by name: `owner_id` matches `ownerId`). */
  uses: Array<{ access: Access; in: string[] }>;
  /** Foreign keys with the column on either side. */
  references: Array<{ from: string; to: string; columns: string[]; refColumns: string[] }>;
  /** Accesses of the table whose filter or sets are not fully read: they may depend on it. */
  mayUse: Access[];
  notEstablished: string[];
}

export function columnDependents(graph: CapabilityGraph, name: string, column: string): ColumnDependents {
  const target = norm(column);
  // A qualified column (`t.col`) names its table or an alias of it; aliases are not resolved, so the name alone decides.
  const named = (c: string) => norm(c) === target;
  const out: ColumnDependents = { graph: graph.digest, table: name, column, uses: [], references: [], mayUse: [], notEstablished: [] };
  for (const a of accesses(graph)) {
    const where: string[] = [];
    const onTable = a.table === name;
    if (a.filter?.status === "read") {
      for (const c of a.filter.all) if (onTable && named(c.column)) where.push(`filter ${c.column} ${c.op}`);
      for (const c of (a.filter.any ?? []).flat(2)) if (onTable && named(c.column)) where.push(`filter (or) ${c.column} ${c.op}`);
    }
    for (const j of a.joins ?? []) for (const c of j.on) if ((j.table === name && named(c.column)) || (c.value?.kind === "column" && c.value.expression.includes(name) && norm(c.value.expression) === target)) where.push(`join ${j.table} on ${c.column}`);
    if (onTable && a.sets?.columns.some((c) => norm(c) === target)) where.push("sets");
    if (where.length) out.uses.push({ access: a, in: where });
    else if (onTable && ((a.filter?.status === "read" && a.filter.unresolved.length) || a.filter?.status === "not-read" || a.sets?.unresolved)) out.mayUse.push(a);
  }
  for (const e of graph.edges.filter((x) => x.kind === "references"))
    for (const f of (e.attributes.foreignKeys as Array<{ columns: string[]; refColumns: string[] }> | undefined) ?? [])
      if ((table(e.from) === name && f.columns.some((c) => norm(c) === target)) || (table(e.to) === name && f.refColumns.some((c) => norm(c) === target))) out.references.push({ from: table(e.from), to: table(e.to), columns: f.columns, refColumns: f.refColumns });
  out.notEstablished.push("columns a query only selects or returns are not read (SELECT lists, Drizzle result fields)");
  if (out.mayUse.length) out.notEstablished.push(`${out.mayUse.length} access(es) of ${name} have parts not read; they may use ${column}`);
  return out;
}

// ---- 6. Deletions that rely on application cleanup, and what survives a failed cleanup ----

export interface CleanupReport {
  graph: string;
  table: string;
  operations: Array<{
    operation: string;
    deletes: Access[];
    /**
     * Other tables the same operation deletes from that relate to this one: by a declared reference to it, or (`by-name`)
     * only by a filter column named after it (`memo_id`, `memoId`). Whether a declared cascade would remove them anyway.
     */
    cleanup: Array<{ table: string; relation: "declared" | "by-name"; accesses: Access[]; declaredCascade: "enforced" | "declared, not enforced" | "declared, enforcement unknown" | "none declared" }>;
    /** Other tables the operation deletes from whose relation to this one is not established. */
    alsoDeletes: string[];
    /** If a cleanup statement fails: as the code reads, not observed. */
    ifCleanupFails: string;
  }>;
}

export function cleanupReport(graph: CapabilityGraph, name: string): CleanupReport {
  const deletes = accesses(graph).filter((a) => a.relation === "writes" && a.effect === "delete");
  const ops = [...new Set(deletes.filter((a) => a.table === name).map((a) => a.operation))].sort();
  const refs = graph.edges.filter((e) => e.kind === "references");
  const cascadeFrom = (child: string): CleanupReport["operations"][number]["cleanup"][number]["declaredCascade"] => {
    const fks = refs.filter((e) => e.from === `data:table:${child}` && e.to === `data:table:${name}`).flatMap((e) => (e.attributes.foreignKeys as Array<{ onDelete: string; enforced: string }> | undefined) ?? []).filter((f) => f.onDelete.toLowerCase() === "cascade");
    if (!fks.length) return "none declared";
    if (fks.every((f) => f.enforced === "database")) return "enforced";
    if (fks.every((f) => f.enforced === "not-enforced")) return "declared, not enforced";
    return "declared, enforcement unknown";
  };
  return {
    graph: graph.digest,
    table: name,
    operations: ops.map((operation) => {
      const mine = deletes.filter((a) => a.operation === operation);
      const others = [...new Set(mine.filter((a) => a.table !== name).map((a) => a.table))].sort();
      const declared = (t: string) => refs.some((e) => e.from === `data:table:${t}` && e.to === `data:table:${name}`);
      const stem = norm(name).replace(/s$/, "");
      const byName = (t: string) =>
        mine.some((a) => a.table === t && a.filter?.status === "read" && [...a.filter.all, ...(a.filter.any ?? []).flat(2)].some((c) => [`${stem}id`, `${stem}sid`].includes(norm(c.column)) || norm(c.column).endsWith(`${stem}id`)));
      const related = others.filter((t) => declared(t) || byName(t));
      const inTx = mine.every((a) => a.transaction);
      const outside = mine.filter((a) => !a.transaction);
      const ifCleanupFails = !others.length
        ? "no other table is deleted by this operation"
        : inTx
          ? "every delete runs in a transaction as the code reads (a handle or a callback): a failing statement should roll the others back with it; not observed"
          : `${outside.length} delete(s) run outside any transaction the code shows (${[...new Set(outside.map((a) => a.table))].join(", ")}): a failure part-way leaves the earlier deletes done and the later rows in place; the order is not established`;
      return {
        operation,
        deletes: mine.filter((a) => a.table === name),
        cleanup: related.map((t) => ({ table: t, relation: declared(t) ? ("declared" as const) : ("by-name" as const), accesses: mine.filter((a) => a.table === t), declaredCascade: cascadeFrom(t) })),
        alsoDeletes: others.filter((t) => !related.includes(t)),
        ifCleanupFails
      };
    })
  };
}

// ---- 7. Operations whose access constraints are not verified ----

export interface UnverifiedAccess {
  graph: string;
  operations: Array<{ operation: string; writes: number; principalFiltered: number; guards: string[]; tests: { passing: number; total: number }; why: string[] }>;
}

export function unverifiedAccess(graph: CapabilityGraph): UnverifiedAccess {
  const report = ownershipReport(graph);
  const tests = (op: string) => {
    const edges = graph.edges.filter((e) => e.kind === "covered-by" && e.from === op);
    return { passing: edges.filter((e) => e.attributes.exercised === true).length, total: edges.length };
  };
  return {
    graph: graph.digest,
    operations: report.operations
      .filter((o) => o.verdict !== "every write filtered by the principal")
      .map((o) => {
        const why: string[] = [];
        const notFiltered = o.writes.filter((w) => w.ownership.kind !== "principal-filter");
        why.push(`${notFiltered.length} of ${o.writes.length} write(s) carry no filter on the principal`);
        if (o.guards.length) why.push(`access is decided elsewhere (${o.guards.length} guard/denial site(s)); what they decide is not verified statically`);
        else why.push("no guard or denial site is recorded for this operation");
        const t = tests(o.operation);
        if (t.passing) why.push(`${t.passing} passing test run(s) cover it: behaviour observed in tests, which does not prove the constraint holds`);
        return { operation: o.operation, writes: o.writes.length, principalFiltered: o.writes.length - notFiltered.length, guards: o.guards, tests: t, why };
      })
  };
}

// ---- lines ----

export function conditionText(c: Condition): string {
  const sources = (c.value?.sources ?? []).map((s) => `${s.kind}${s.kind === "unresolved" || s.kind === "derived" ? ` ${s.expression}` : ` ${s.expression}`}${s.setBy ? ` (set by ${s.setBy.split(":").pop()})` : ""}`);
  return `${c.column} ${c.op}${c.value ? ` ${c.value.argument ?? c.value.expression}` : ""}${sources.length ? ` ← ${[...new Set(sources)].join(" | ")}` : ""}${c.when ? ` [only when ${c.when}]` : ""}`;
}

export function filterText(f: Filter | undefined, effect: string): string {
  if (!f) return effect === "insert" ? "(insert: no filter)" : "(filter not recorded)";
  if (f.status === "none") return "NO FILTER: every row";
  if (f.status === "not-read") return `filter not read: ${f.reason}`;
  const parts = [...f.all.map(conditionText), ...(f.any ?? []).map((or) => `(${or.map((alt) => alt.map(conditionText).join(" AND ")).join(" OR ")})`)];
  return `${parts.join(" AND ") || "(no condition read)"}${f.unresolved.length ? `  + UNREAD: ${f.unresolved.join("; ")}` : ""}`;
}

const accessLine = (a: Access) => `${a.table} ${a.effect} via ${a.function.split(":").pop()} (${a.path}:${a.line}${a.depth !== null ? `, depth ${a.depth}` : ""})${a.transaction ? ` [tx ${a.transaction.kind}]` : ""}: ${filterText(a.filter, a.effect)}${a.sets?.columns.length ? `; sets ${a.sets.columns.join(", ")}` : ""}`;

export function operationEffectsLines(r: OperationEffects): string[] {
  const block = (title: string, list: Access[]) => (list.length ? [`${title} (${list.length}):`, ...list.map((a) => `  ${accessLine(a)}`)] : []);
  return [`${r.operation}  (graph ${r.graph})`, ...block("creates", r.creates), ...block("changes", r.changes), ...block("deletes", r.deletes), ...block("other writes", r.other), ...block("reads", r.reads), ...(r.notEstablished.length ? ["not established:", ...r.notEstablished.map((x) => `  ${x}`)] : [])];
}

export function tableModifiersLines(r: TableModifiers): string[] {
  return [`operations that can modify ${r.table} (${r.operations.length}):`, ...r.operations.flatMap((o) => [`  ${o.operation}  [${o.effects.join(", ")}]`, ...o.accesses.map((a) => `    ${accessLine(a)}`)]), ...(r.notEstablished.length ? ["not established:", ...r.notEstablished.map((x) => `  ${x}`)] : [])];
}

export function ownershipLines(r: OwnershipReport): string[] {
  return [
    "Filters on the principal, per operation with writes. A filter is not an authorization guarantee.",
    ...r.operations.flatMap((o) => [
      `${o.operation}: ${o.verdict}${o.guards.length ? `; ${o.guards.length} guard/denial site(s)` : ""}`,
      ...o.writes.map((w) => `  ${w.access.table} ${w.access.effect}: ${w.ownership.kind}${w.ownership.kind === "unknown" || w.ownership.kind === "conditional-principal-filter" ? ` (${w.ownership.why})` : ""}${w.ownership.kind !== "unknown" ? ` — ${w.ownership.conditions.length ? w.ownership.conditions.map(conditionText).join("; ") : "no filter: every row"}` : ""}`)
    ])
  ];
}

export function userDeletionsLines(r: UserDeletions): string[] {
  return [
    `deletes filtered by the principal (${r.principalFiltered.length}):`,
    ...r.principalFiltered.map((x) => `  ${x.access.operation}: ${accessLine(x.access)}`),
    `deletes on a column referencing the user table, value not traced to the principal (${r.userLinkedNotPrincipal.length}):`,
    ...r.userLinkedNotPrincipal.map((x) => `  ${x.access.operation}: ${accessLine(x.access)}`),
    `deletes of the user table itself (${r.userTable.length}):`,
    ...r.userTable.map((a) => `  ${a.operation}: ${accessLine(a)}`),
    `other deletes of tables that reference the user table; the filter does not say whose rows (${r.userOwnedTables.length}):`,
    ...r.userOwnedTables.map((x) => `  ${x.access.operation}: [${x.ownership}] ${accessLine(x.access)}`),
    "not established:",
    ...r.notEstablished.map((x) => `  ${x}`)
  ];
}

export function columnDependentsLines(r: ColumnDependents): string[] {
  return [
    `${r.table}.${r.column}: used by ${r.uses.length} access(es), ${r.references.length} foreign key(s)`,
    ...r.uses.map((u) => `  ${u.access.operation}: ${u.in.join(", ")} — ${accessLine(u.access)}`),
    ...r.references.map((f) => `  foreign key ${f.from}(${f.columns.join(",")}) -> ${f.to}(${f.refColumns.join(",")})`),
    ...(r.mayUse.length ? [`may use (not fully read) (${r.mayUse.length}):`, ...r.mayUse.map((a) => `  ${a.operation}: ${accessLine(a)}`)] : []),
    "not established:",
    ...r.notEstablished.map((x) => `  ${x}`)
  ];
}

export function cleanupLines(r: CleanupReport): string[] {
  return r.operations.length
    ? r.operations.flatMap((o) => [
        `${o.operation} deletes ${r.table}:`,
        ...o.deletes.map((a) => `  ${accessLine(a)}`),
        ...(o.cleanup.length
          ? [
              "  and, in the same operation, related rows (cleanup):",
              ...o.cleanup.flatMap((c) => [
                `    ${c.table} (${c.relation === "declared" ? `declares a reference to ${r.table}` : `relation to ${r.table} by column name only, not declared`}); cascade from ${r.table}: ${c.declaredCascade}${c.declaredCascade === "enforced" ? " (the database would remove them too)" : " → removed by the application"}`,
                ...c.accesses.map((a) => `      ${accessLine(a)}`)
              ])
            ]
          : []),
        ...(o.alsoDeletes.length ? [`  also deletes, relation to ${r.table} not established: ${o.alsoDeletes.join(", ")}`] : []),
        `  if a cleanup statement fails: ${o.ifCleanupFails}`
      ])
    : [`no operation is seen deleting ${r.table}`];
}

export function unverifiedLines(r: UnverifiedAccess): string[] {
  return [`operations with writes not all filtered by the principal (${r.operations.length}):`, ...r.operations.flatMap((o) => [`  ${o.operation}: ${o.principalFiltered}/${o.writes} write(s) principal-filtered`, ...o.why.map((w) => `    ${w}`)])];
}

export const EFFECTS_USAGE = `effects questions:
  operation <operation-id>   records the operation can create, change, delete or read, with filters and value sources
  modifiers <table>          operations that can modify the table
  ownership                  per operation with writes: which writes are filtered by the principal (not an authorization guarantee)
  user-deletes [<user-table>]  deletes of a user's records
  column <table> <column>    filters, joins, sets and foreign keys that depend on the column
  cleanup <table>            deletes of the table that rely on application cleanup, and what survives a failed cleanup
  unverified                 operations with writes whose access constraint the graph does not establish`;

/** One dispatcher for both command lines: the question's value and its text lines. */
export function effectsQuery(graph: CapabilityGraph, args: string[]): { value: unknown; lines: string[] } {
  const [question, a, b] = args;
  const need = (x: string | undefined): string => {
    if (!x) throw new Error(EFFECTS_USAGE);
    return x;
  };
  switch (question) {
    case "operation": {
      const v = operationEffects(graph, need(a));
      return { value: v, lines: operationEffectsLines(v) };
    }
    case "modifiers": {
      const v = tableModifiers(graph, need(a));
      return { value: v, lines: tableModifiersLines(v) };
    }
    case "ownership": {
      const v = ownershipReport(graph);
      return { value: v, lines: ownershipLines(v) };
    }
    case "user-deletes": {
      const v = userDeletions(graph, a);
      return { value: v, lines: userDeletionsLines(v) };
    }
    case "column": {
      const v = columnDependents(graph, need(a), need(b));
      return { value: v, lines: columnDependentsLines(v) };
    }
    case "cleanup": {
      const v = cleanupReport(graph, need(a));
      return { value: v, lines: cleanupLines(v) };
    }
    case "unverified": {
      const v = unverifiedAccess(graph);
      return { value: v, lines: unverifiedLines(v) };
    }
    default:
      throw new Error(EFFECTS_USAGE);
  }
}

// ---- What changed in record-level effects between two graphs ----

export interface EffectChange {
  operation: string;
  table: string;
  effect: string;
  /** The function holding the query (`path:symbol`); lines are left out, as any edit above a query moves them. */
  function: string;
  /** The access's filter, sets and transaction as text, before and after; for several accesses in one function, each. */
  from: string[];
  to: string[];
  ownership: { from: string[]; to: string[] };
}

export interface EffectsDiff {
  added: EffectChange[];
  removed: EffectChange[];
  /** Same operation, table, effect and function, different filter, value sources, set columns or transaction. */
  changed: EffectChange[];
  /** Changes in which a write lost (or gained) an unconditional principal filter. */
  principalLost: EffectChange[];
  principalGained: EffectChange[];
  /** Updates and deletes that had a filter (read or not) and now have none: they touch every row. */
  nowEveryRow: EffectChange[];
}

/** A filter as text with its conditions (and OR alternatives) in sorted order: `and(a, b)` and `and(b, a)` are one filter. */
function sortedFilterText(f: Filter | undefined, effect: string): string {
  if (!f || f.status !== "read") return filterText(f, effect);
  const parts = [...f.all.map(conditionText).sort(), ...(f.any ?? []).map((or) => `(${or.map((alt) => alt.map(conditionText).sort().join(" AND ")).sort().join(" OR ")})`).sort()];
  return `${parts.join(" AND ") || "(no condition read)"}${f.unresolved.length ? `  + UNREAD: ${[...f.unresolved].sort().join("; ")}` : ""}`;
}

const canonical = (a: Access) => `${sortedFilterText(a.filter, a.effect)}${a.sets?.columns.length ? ` ; sets ${[...a.sets.columns].sort().join(",")}` : ""}${a.joins?.length ? ` ; joins ${a.joins.map((j) => `${j.kind} ${j.table} on ${j.on.map(conditionText).join(" AND ")}`).join(" | ")}` : ""}${a.transaction ? ` ; tx ${a.transaction.kind}` : ""}`;

export function diffEffects(before: CapabilityGraph, after: CapabilityGraph): EffectsDiff {
  const group = (g: CapabilityGraph) => {
    const m = new Map<string, Access[]>();
    for (const a of accesses(g)) {
      const k = `${a.operation}\0${a.table}\0${a.effect}\0${a.function}`;
      m.set(k, [...(m.get(k) ?? []), a]);
    }
    return m;
  };
  const b = group(before);
  const a = group(after);
  const change = (k: string, was: Access[], now: Access[]): EffectChange => {
    const [operation, table, effect, fn] = k.split("\0") as [string, string, string, string];
    return { operation, table, effect, function: fn, from: was.map(canonical).sort(), to: now.map(canonical).sort(), ownership: { from: was.map((x) => ownershipOf(x).kind).sort(), to: now.map((x) => ownershipOf(x).kind).sort() } };
  };
  const out: EffectsDiff = { added: [], removed: [], changed: [], principalLost: [], principalGained: [], nowEveryRow: [] };
  for (const k of [...new Set([...b.keys(), ...a.keys()])].sort()) {
    const was = b.get(k) ?? [];
    const now = a.get(k) ?? [];
    const c = change(k, was, now);
    if (!was.length) out.added.push(c);
    else if (!now.length) out.removed.push(c);
    else if (c.from.join("\n") !== c.to.join("\n")) out.changed.push(c);
    else continue;
    if (c.effect === "select" || c.effect === "insert") continue;
    const p = (list: string[]) => list.filter((x) => x === "principal-filter").length;
    if (p(c.ownership.to) < p(c.ownership.from)) out.principalLost.push(c);
    if (p(c.ownership.to) > p(c.ownership.from)) out.principalGained.push(c);
    const every = (list: Access[]) => list.filter((x) => x.filter?.status === "none").length;
    if (was.length && every(now) > every(was)) out.nowEveryRow.push(c);
  }
  return out;
}

export function effectsDiffLines(d: EffectsDiff): string[] {
  const one = (c: EffectChange) => [`  ${c.operation}: ${c.table} ${c.effect} in ${c.function.split(":").pop()}`, ...c.from.map((x) => `    - ${x}`), ...c.to.map((x) => `    + ${x}`), ...(c.ownership.from.join() !== c.ownership.to.join() ? [`    principal: ${c.ownership.from.join(", ") || "-"} -> ${c.ownership.to.join(", ") || "-"}`] : [])];
  const block = (label: string, list: EffectChange[], limit = 30) => (list.length ? [`${label} (${list.length}):`, ...list.slice(0, limit).flatMap(one), ...(list.length > limit ? [`  ... ${list.length - limit} more`] : [])] : []);
  const shown = new Set([...d.principalLost, ...d.principalGained, ...d.nowEveryRow]);
  return [
    ...block("WRITES THAT NOW TOUCH EVERY ROW (filter removed)", d.nowEveryRow),
    ...block("WRITES THAT LOST A PRINCIPAL FILTER", d.principalLost.filter((c) => !d.nowEveryRow.includes(c))),
    ...block("writes that gained a principal filter", d.principalGained),
    ...block("record-level effects changed (other)", d.changed.filter((c) => !shown.has(c))),
    ...block("record-level effects added", d.added.filter((c) => !shown.has(c))),
    ...block("record-level effects removed", d.removed)
  ];
}
