/**
 * Placing evidence on an operation's path. A citation proves that text exists at the pinned revision; this module says
 * where that text sits relative to the operation a finding is about, from the graph's resolved calls only, and whether
 * the cited lines can support the kind of claim made. It never treats a statically reachable function as one that
 * executes for a request: that is runtime evidence's to say.
 */
import { createHash } from "node:crypto";
import { readRepositoryFile } from "@appport/assessment";
import { ON_PATH, type CitationResolution, type Finding, type GraphEdge, type GraphNode, type PathHop, type PathRelation } from "./model.js";

export interface GraphView {
  nodes: GraphNode[];
  edges: GraphEdge[];
  application: { revision?: string };
}

interface Site {
  line: number;
  path: string;
  dispatch: "direct" | "interface";
  nested: boolean;
}

interface Index {
  node: Map<string, GraphNode>;
  calls: Map<string, Array<{ to: string; sites: Site[] }>>;
  handler: Map<string, string>;
  reachedBy: Map<string, string[]>;
  byFile: Map<string, Array<{ id: string; startLine: number; endLine: number }>>;
}

const indexes = new WeakMap<object, Index>();

function indexOf(g: GraphView): Index {
  const cached = indexes.get(g);
  if (cached) return cached;
  const node = new Map(g.nodes.map((n) => [n.id, n]));
  const calls = new Map<string, Array<{ to: string; sites: Site[] }>>();
  const handler = new Map<string, string>();
  const reachedBy = new Map<string, string[]>();
  for (const e of g.edges) {
    if (e.kind === "calls") calls.set(e.from, [...(calls.get(e.from) ?? []), { to: e.to, sites: (e.attributes.sites as Site[] | undefined) ?? [] }]);
    if (e.kind === "reaches") {
      if (e.attributes.role === "handler") handler.set(e.from, e.to);
      reachedBy.set(e.to, [...(reachedBy.get(e.to) ?? []), e.from]);
    }
  }
  const byFile = new Map<string, Array<{ id: string; startLine: number; endLine: number }>>();
  for (const n of g.nodes) {
    const r = n.attributes.range as { startLine: number; endLine: number } | undefined;
    const path = n.attributes.path as string | undefined;
    if (n.kind === "function" && r && path) byFile.set(path, [...(byFile.get(path) ?? []), { id: n.id, ...r }]);
  }
  const index = { node, calls, handler, reachedBy, byFile };
  indexes.set(g, index);
  return index;
}

/** The innermost known function whose declaration contains `line` of `path`. */
export function enclosingFunction(g: GraphView, path: string, line: number): { id: string; startLine: number; endLine: number } | undefined {
  return (indexOf(g).byFile.get(path) ?? []).filter((f) => f.startLine <= line && line <= f.endLine).sort((a, b) => a.endLine - a.startLine - (b.endLine - b.startLine))[0];
}

export const isTestPath = (path: string) => /(_test\.go|\.(spec|test|e2e-spec)\.[cm]?[jt]sx?)$/.test(path) || /(^|\/)(__tests__|test|tests)\//.test(path);

const simpleName = (id: string) => id.split(/[:.]/).pop() ?? id;
const MAX_DEPTH = 16;
const MAX_PATHS = 50;

export interface OperationPath {
  relation: PathRelation;
  hops?: PathHop[][];
  paths?: number;
  note?: string;
}

/**
 * The best resolved path from an operation's handler to a function, over `calls` edges. A hop is unconditional when one
 * of its call sites is not nested, and direct when one of them is a call by name. The relation is the best class any
 * shortest-or-longer path achieves: unconditional and direct beats conditional, which beats interface dispatch.
 */
export function operationPath(g: GraphView, operation: string, fn: string, repo?: string): OperationPath {
  const ix = indexOf(g);
  const start = ix.handler.get(operation);
  if (start && fn === start) return { relation: "handler", paths: 1 };
  // A call graph exists for the operation's language: Go (the assessment), or TypeScript read by the program analysis.
  const handlerPath = start ? (ix.node.get(start)?.attributes.path as string | undefined) : undefined;
  const analyzed = /\.go$/.test(handlerPath ?? "") || ix.node.get(operation)?.attributes.route !== undefined || ix.node.get(operation)?.attributes.procedure !== undefined;
  if (!start || !ix.calls.size || !analyzed) return { relation: "no-call-graph", note: `the graph has no resolved call graph for ${operation}${handlerPath && !analyzed ? ` (its handler, in ${handlerPath}, is in a language this graph has no call analysis for)` : ""}` };
  // Breadth-first over calls, keeping every parent at the shortest depth: the shortest paths, all of them (capped).
  const depth = new Map<string, number>([[start, 0]]);
  const parents = new Map<string, Array<{ from: string; sites: Site[] }>>();
  let frontier = [start];
  for (let d = 1; d <= MAX_DEPTH && frontier.length && !depth.has(fn); d++) {
    const next: string[] = [];
    for (const from of frontier)
      for (const c of ix.calls.get(from) ?? []) {
        if (!depth.has(c.to)) {
          depth.set(c.to, d);
          next.push(c.to);
        }
        if (depth.get(c.to) === d) parents.set(c.to, [...(parents.get(c.to) ?? []), { from, sites: c.sites }]);
      }
    frontier = next;
  }
  if (!depth.has(fn)) return unreachedOrUncertain(g, operation, fn, [...depth.keys()], repo);
  const paths: PathHop[][] = [];
  const walk = (at: string, tail: PathHop[]) => {
    if (paths.length >= MAX_PATHS) return;
    if (at === start) return void paths.push(tail);
    for (const p of parents.get(at) ?? []) {
      const best = p.sites.find((s) => s.dispatch === "direct" && !s.nested) ?? p.sites.find((s) => !s.nested) ?? p.sites.find((s) => s.dispatch === "direct") ?? p.sites[0]!;
      walk(p.from, [{ from: p.from, to: at, line: best.line, path: best.path, dispatch: best.dispatch, nested: best.nested }, ...tail]);
    }
  };
  walk(fn, []);
  const quality = (path: PathHop[]) => (path.some((h) => h.dispatch === "interface") ? 2 : path.some((h) => h.nested) ? 1 : 0);
  paths.sort((a, b) => quality(a) - quality(b));
  const best = paths[0]!;
  const q = quality(best);
  const relation: PathRelation = q === 2 ? "dispatch" : q === 1 ? "conditional" : best.length === 1 ? "direct" : "transitive";
  return { relation, hops: paths.slice(0, 3), paths: paths.length, ...(paths.length >= MAX_PATHS ? { note: `at least ${MAX_PATHS} shortest paths` } : {}) };
}

function unreachedOrUncertain(g: GraphView, operation: string, fn: string, reached: string[], repo?: string): OperationPath {
  const ix = indexOf(g);
  const name = simpleName(fn);
  const unresolved = reached.flatMap((id) => ((ix.node.get(id)?.attributes.unresolvedCallSites as Array<{ line: number; callee: string }> | undefined) ?? []).map((u) => ({ ...u, in: id })));
  const naming = unresolved.filter((u) => simpleName(u.callee.replace(/\(.*$/, "")) === name);
  const elsewhere = (ix.reachedBy.get(fn) ?? []).filter((op) => op !== operation);
  const reachedElsewhere = elsewhere.length ? `; it is reached by ${elsewhere.length} other operation(s), e.g. ${elsewhere.slice(0, 3).join(", ")}` : "";
  const op = ix.node.get(operation);
  const truncated = Boolean(op?.attributes.truncated);
  const count = Number(op?.attributes.unresolvedCalls ?? 0);
  if (count > 0 && !op?.attributes.unresolvedCallSitesLocated)
    return { relation: "uncertain", note: `no resolved call path from the handler of ${operation} reaches ${fn}, but ${count} call site(s) on its path are unresolved and this graph was built without their locations, so none can be ruled out${reachedElsewhere}` };
  // A function named as a value (not called) in a reached function may run through an unresolved call of a function
  // value (`render := pick(); render(x)`). Without the source, nothing is ruled out this way.
  if (unresolved.length && !naming.length && !truncated) {
    if (!repo) return { relation: "uncertain", note: `no resolved call path reaches ${fn}; the source was not read to rule out a call through a function value${reachedElsewhere}` };
    const value = new RegExp(`(^|[^A-Za-z0-9_])${name.replace(/[$]/g, "\\$")}\\b(?!\\s*\\()`);
    const holder = reached.find((id) => {
      const n = ix.node.get(id);
      const r = n?.attributes.range as { startLine: number; endLine: number } | undefined;
      const path = n?.attributes.path as string | undefined;
      if (!r || !path) return false;
      try {
        return value.test(linesOf(repo, path, r.startLine + 1, r.endLine));
      } catch {
        return false;
      }
    });
    if (holder) return { relation: "uncertain", note: `no resolved call path reaches ${fn}, but ${holder} on this operation's path names ${name} as a value, and ${unresolved.length} call site(s) on the path are unresolved: it may run through a function value${reachedElsewhere}` };
  }
  if (naming.length || truncated)
    return { relation: "uncertain", note: truncated ? `the call graph of ${operation} was truncated` : `no resolved call path; unresolved call(s) on the path name ${name}: ${naming.slice(0, 3).map((u) => `${u.callee} in ${u.in} at line ${u.line}`).join("; ")}` };
  return { relation: "unreached", note: `no resolved call path from the handler of ${operation} reaches ${fn}, and none of the ${unresolved.length} unresolved call sites on its path names ${name}${reachedElsewhere}` };
}

export interface DeclaredInput {
  name: string;
  /** Where a function on the operation's path names the field (first such line), or nothing: declared, never named. */
  namedAt?: { path: string; line: number; function: string; text: string };
}

/**
 * The operation's declared request fields, and for each the first line of a function on its path (the handler and every
 * function it reaches) that names it: `page_size`, `pageSize`, `PageSize`, `GetPageSize()`. A name is not data flow: a
 * named field may still be ignored, but a field no function on the path names is not read by this operation's code as
 * the call graph has it (unresolved calls may still read it). Undefined when the graph records no declared request.
 */
export function declaredInputs(g: GraphView, repo: string, operation: string): DeclaredInput[] | undefined {
  const ix = indexOf(g);
  const inputs = ix.node.get(operation)?.attributes.inputs as { fields: Array<{ name: string; jsonName?: string }> } | undefined;
  if (!inputs?.fields.length) return undefined;
  const handler = ix.handler.get(operation);
  const reached = [...new Set([...(handler ? [handler] : []), ...g.edges.filter((e) => e.kind === "reaches" && e.from === operation).map((e) => e.to)])];
  const bodies = reached.flatMap((id) => {
    const n = ix.node.get(id);
    const r = n?.attributes.range as { startLine: number; endLine: number } | undefined;
    const path = n?.attributes.path as string | undefined;
    if (!r || !path) return [];
    try {
      return [{ id, path, start: r.startLine, lines: readRepositoryFile(repo, path).split("\n").slice(r.startLine - 1, r.endLine) }];
    } catch {
      return [];
    }
  });
  const pascal = (x: string) => x.split(/[_-]/).map((w) => (w ? w[0]!.toUpperCase() + w.slice(1) : w)).join("");
  return inputs.fields.map((f) => {
    const camel = f.jsonName ?? pascal(f.name).replace(/^./, (c) => c.toLowerCase());
    const forms = [...new Set([f.name, camel, pascal(f.name)])].map((x) => x.replace(/[$]/g, "\\$"));
    const re = new RegExp(`(^|[^A-Za-z0-9_])(Get)?(${forms.join("|")})([^A-Za-z0-9_]|$)`);
    for (const b of bodies)
      for (let i = 0; i < b.lines.length; i++)
        if (re.test(b.lines[i]!) && !/^\s*(\/\/|\*|\/\*)/.test(b.lines[i]!)) return { name: f.name, namedAt: { path: b.path, line: b.start + i, function: b.id, text: b.lines[i]!.trim().slice(0, 200) } };
    return { name: f.name };
  });
}

const sha = (text: string) => `sha256:${createHash("sha256").update(text).digest("hex")}`;

/** Resolves a citation that already holds textually: its file, revision, enclosing function and place on the subject's path. */
export function resolveCitation(g: GraphView, repo: string, c: { path: string; line: number; quote: string }, subject: string): CitationResolution {
  const text = readRepositoryFile(repo, c.path);
  const base = { path: c.path, line: c.line, quote: c.quote, revision: g.application.revision ?? "", fileDigest: sha(text) };
  const fn = enclosingFunction(g, c.path, c.line);
  const where = fn ? { function: fn.id, range: { startLine: fn.startLine, endLine: fn.endLine } } : {};
  if (isTestPath(c.path)) return { ...base, ...where, relation: "test" };
  if (!fn) {
    // Without the located declarations the graph knows only reached functions: the line may be in one nobody reaches.
    const declarationsKnown = [...indexOf(g).node.values()].some((n) => n.kind === "operation" && n.attributes.unresolvedCallSitesLocated);
    if (!declarationsKnown && /\.go$/.test(c.path)) return { ...base, relation: "uncertain", note: "the line is in no function this graph knows; built without the located declarations, it lists only functions an operation reaches" };
    return { ...base, relation: "outside-function" };
  }
  const subjectNode = indexOf(g).node.get(subject);
  if (subjectNode?.kind !== "operation") return { ...base, ...where, relation: "not-applicable" };
  const p = operationPath(g, subject, fn.id, repo);
  const executedBy = indexOf(g).node.get(fn.id)?.attributes.executedBy as string[] | undefined;
  return { ...base, ...where, relation: p.relation, ...(p.hops ? { hops: p.hops } : {}), ...(p.paths ? { paths: p.paths } : {}), ...(p.note ? { note: p.note } : {}), ...(executedBy?.length ? { executedBy } : {}) };
}

const READ_SIGNS = /\b(SELECT|FROM|JOIN)\b|\.(select|first|where|findOne|findMany|findUnique|findFirst|find|get|count|pluck)\s*\(/i;
const WRITE_SIGNS = /\b(INSERT|UPDATE|DELETE|UPSERT|REPLACE)\b|\.(insert|update|delete|del|upsert|save|create|createMany|updateMany|deleteMany|increment|decrement|truncate)\s*\(/i;
const AUTH_SIGNS = /(auth|access|permission|permit|acl|role|admin|owner|guard|polic|public|forbidden|unauthori[sz]ed|unauthenticated|denied|login|session|token|private|visibility)/i;

const lineOf = (repo: string, path: string, line: number) => readRepositoryFile(repo, path).split("\n")[line - 1] ?? "";
const linesOf = (repo: string, path: string, from: number, to: number) => readRepositoryFile(repo, path).split("\n").slice(from - 1, to).join("\n");

export interface ClaimCheck {
  reject: string[];
  uncertain: string[];
}

/**
 * Whether a finding's resolved citations can carry its claim. Reject: a cited function the subject does not reach, or no
 * cited line that shows what the claim needs. Uncertain: the claim rests on code whose path cannot be established.
 */
/**
 * Whether a test line calls the operation: it names the operation, or (an HTTP route) names its handler, or requests the
 * route: `.delete(` with the route's last literal segment (`/alias/`).
 */
function callsOperation(g: GraphView, operation: string, opName: string, line: string): boolean {
  if (line.includes(opName)) return true;
  const ix = indexOf(g);
  const handler = ix.handler.get(operation);
  if (handler && new RegExp(`\\b${simpleName(handler)}\\s*\\(`).test(line)) return true;
  // A tRPC procedure: the call of its last key on a caller (`api.delete(`, `caller.highlights.delete(`).
  const procedure = ix.node.get(operation)?.attributes.procedure as { id: string } | undefined;
  if (procedure) return new RegExp(`\\.${procedure.id.split(".").pop()!.replace(/[$]/g, "\\$")}\\s*\\(`).test(line);
  const route = ix.node.get(operation)?.attributes.route as { method: string; path: string } | undefined;
  if (!route) return false;
  const literal = route.path.split("/").filter((x) => x && !x.startsWith(":")).pop();
  return new RegExp(`\\.${route.method.toLowerCase()}\\s*\\(`).test(line) && (!literal || line.includes(`/${literal}`));
}

export function claimProblems(g: GraphView, repo: string, f: Finding, rs: CitationResolution[]): ClaimCheck {
  const reject: string[] = [];
  const uncertain: string[] = [];
  const subject = indexOf(g).node.get(f.subject);
  if (subject?.kind !== "operation") return { reject, uncertain };
  const at = (r: CitationResolution) => `${r.path}:${r.line}`;
  // An "I don't know" asserts nothing that depends on the path: its citations are context and need only hold.
  if (f.kind === "unknown") return { reject, uncertain };
  for (const r of rs) {
    if (r.relation === "unreached") reject.push(`${at(r)} is in ${r.function}, which this operation does not reach: ${r.note}`);
    if (r.relation === "uncertain") uncertain.push(`${at(r)}${r.function ? ` is in ${r.function}, whose place on this operation's path` : "'s place on this operation's path"} is not established: ${r.note}`);
  }
  const onPath = rs.filter((r) => ON_PATH.includes(r.relation));
  const code = rs.filter((r) => r.relation !== "test");
  if (rs.some((r) => r.relation === "no-call-graph") && !onPath.length)
    uncertain.push("the graph has no call graph for this operation's language, so no cited line can be placed on its path");
  const opName = simpleName(f.subject.replace(/^operation:/, ""));

  if (f.kind === "classification") {
    if (!rs.some((r) => r.relation === "handler" || (r.relation === "outside-function" && lineOf(repo, r.path, r.line).includes(opName))))
      reject.push(`a classification cites the operation's handler or its declaration (a line naming ${opName}); none of its citations does`);
  }
  if (f.kind !== "relationship") return { reject, uncertain };

  const object = typeof f.object === "string" ? f.object : `${f.object.kind}:${f.object.key}`;
  if ((f.relation === "reads" || f.relation === "writes") && /^data:table:/.test(object)) {
    const table = object.replace(/^data:table:/, "");
    // The table, or a name the code uses for it (a constant the program analysis found, kept on the data node).
    const aliases = (indexOf(g).node.get(`data:table:${table}`)?.attributes.names as string[] | undefined) ?? [];
    const escape = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const word = new RegExp(`(^|[^A-Za-z0-9_])(${[table, ...aliases].map(escape).join("|")})([^A-Za-z0-9_]|$)`);
    const signs = f.relation === "reads" ? READ_SIGNS : WRITE_SIGNS;
    const naming = code.filter((r) => word.test(lineOf(repo, r.path, r.line)));
    if (!naming.length) reject.push(`no cited line names the table ${table}`);
    else {
      const supporting = naming.filter((r) => ON_PATH.includes(r.relation) && r.range && signs.test(linesOf(repo, r.path, r.range.startLine, r.range.endLine)));
      if (!supporting.length) {
        const why = naming.map((r) => `${at(r)} (${r.relation}${r.range && !signs.test(linesOf(repo, r.path, r.range.startLine, r.range.endLine)) ? `, ${r.function} shows no ${f.relation === "reads" ? "read" : "write"}` : ""})`).join(", ");
        if (naming.some((r) => r.relation === "uncertain" || r.relation === "no-call-graph")) uncertain.push(`the lines naming ${table} are not established on this operation's path: ${why}`);
        else reject.push(`no cited line naming ${table} is in a function on this operation's path that ${f.relation === "reads" ? "reads" : "writes"} data: ${why}`);
      }
    }
  }
  if (f.relation === "guarded-by") {
    const shows = rs.filter((r) => (ON_PATH.includes(r.relation) || r.relation === "outside-function") && (AUTH_SIGNS.test(lineOf(repo, r.path, r.line)) || lineOf(repo, r.path, r.line).includes(opName)));
    if (!shows.length) reject.push("no cited line on this operation's path (or in a policy declaration) shows an authorization decision");
  }
  if (f.relation === "covered-by") {
    const testNode = typeof f.object === "string" ? indexOf(g).node.get(f.object) : undefined;
    const testPath = testNode?.attributes.path as string | undefined;
    const exercises = rs.filter((r) => r.relation === "test" && (!testPath || r.path === testPath) && callsOperation(g, f.subject, opName, lineOf(repo, r.path, r.line)));
    if (!exercises.length) reject.push(`no cited line of ${testPath ?? "the test"} calls ${opName} (or its handler, or requests its route)`);
    // Contradicted by runtime evidence: the test ran in an approved run and no run of it passed while executing the handler.
    const lastRun = testNode?.attributes.lastRun as { outcome: string; runtime: string } | undefined;
    const exercised = g.edges.some((e) => e.kind === "covered-by" && e.from === f.subject && e.to === testNode?.id && e.attributes.exercised);
    if (testNode && lastRun && !exercised) reject.push(`contradicted by runtime evidence: ${testNode.id} ran in an approved run (${lastRun.runtime}) and ${lastRun.outcome === "passed" ? "passed without executing this operation's handler" : lastRun.outcome}`);
  }
  if (f.relation === "reaches" || f.relation === "calls") {
    const target = typeof f.object === "string" ? f.object : undefined;
    if (target && indexOf(g).node.get(target)?.kind === "function") {
      const p = operationPath(g, f.subject, target);
      if (p.relation === "unreached") reject.push(`${target} is not on this operation's path: ${p.note}`);
      if (p.relation === "uncertain") uncertain.push(`${target}: ${p.note}`);
    }
  }
  // A declaration (a request field, a schema, a constant) shows what a caller may send or what exists, not what this
  // operation does: a relationship resting on declarations alone is not established.
  if (!onPath.length && f.relation !== "guarded-by" && f.relation !== "covered-by" && rs.some((r) => r.relation === "outside-function") && !reject.length)
    uncertain.push("every cited line is a declaration outside any function (a request field, a schema, a constant): it shows what exists, not that this operation uses it; cite the code on this operation's path that does");
  if (!onPath.length && !rs.some((r) => r.relation === "outside-function" || r.relation === "test") && !uncertain.length && !reject.length) reject.push("no citation is on this operation's path");
  return { reject, uncertain };
}
