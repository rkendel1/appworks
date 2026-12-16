/**
 * Questions the graph answers from its own records, without re-reading the application.
 */
import { createHash } from "node:crypto";
import { readRepositoryFile } from "@appport/assessment";
import { diffEffects, effectsDiffLines, type EffectsDiff } from "./effects.js";
import { EDGE_LAYERS, layerOf, type CapabilityGraph, type EdgeLayer, type Finding, type Producer, type GraphEdge, type GraphEvidence, type GraphNode, type RejectedFinding, type Status } from "./model.js";

export interface Explanation {
  node: GraphNode;
  evidence: GraphEvidence[];
  outgoing: Array<{ edge: GraphEdge; node: GraphNode; evidence: GraphEvidence[] }>;
  incoming: Array<{ edge: GraphEdge; node: GraphNode; evidence: GraphEvidence[] }>;
  unknowns: GraphEvidence[];
  /** Operations that share a function with this one (statically reached by both). */
  sharesImplementationWith: Array<{ operation: string; functions: string[] }>;
}

/** Why the graph believes a node exists, what it is related to, and on what evidence each relationship rests. */
export function explain(graph: CapabilityGraph, id: string): Explanation {
  const nodes = new Map(graph.nodes.map((n) => [n.id, n]));
  const ev = new Map(graph.evidence.map((e) => [e.id, e]));
  const node = nodes.get(id);
  if (!node) throw new Error(`no node ${id}`);
  const resolve = (refs: string[]) => refs.map((r) => ev.get(r)).filter((e): e is GraphEvidence => !!e);
  const outgoing = graph.edges.filter((e) => e.from === id).map((edge) => ({ edge, node: nodes.get(edge.to)!, evidence: resolve(edge.evidence) }));
  const incoming = graph.edges.filter((e) => e.to === id).map((edge) => ({ edge, node: nodes.get(edge.from)!, evidence: resolve(edge.evidence) }));

  const shares: Explanation["sharesImplementationWith"] = [];
  if (node.kind === "operation") {
    const mine = new Set(outgoing.filter((o) => o.edge.kind === "reaches").map((o) => o.node.id));
    const others = new Map<string, string[]>();
    for (const e of graph.edges) if (e.kind === "reaches" && e.from !== id && mine.has(e.to)) others.set(e.from, [...(others.get(e.from) ?? []), e.to]);
    for (const [operation, functions] of [...others].sort(([a], [b]) => (a < b ? -1 : 1))) shares.push({ operation, functions: functions.sort() });
  }
  return { node, evidence: resolve(node.evidence), outgoing, incoming, unknowns: resolve(graph.unknowns.filter((u) => u.subject === id).map((u) => u.evidence)), sharesImplementationWith: shares };
}

export interface Impact {
  changed: string[];
  missing: string[];
  /** Nodes and edges whose own evidence cites a changed or missing file. */
  nodes: string[];
  edges: string[];
  /** Operations and capabilities affected through what they reach, and accepted findings whose citations moved. */
  operations: string[];
  capabilities: string[];
  findings: string[];
  unchangedOperations: number;
}

/**
 * What a change to the source touches. Compares the checkout's files with the digests the graph recorded; anything not
 * cited is irrelevant to the graph, so only cited files are read. Re-analysis can be limited to what is listed here.
 */
export function impact(graph: CapabilityGraph, repo: string): Impact {
  const changed: string[] = [];
  const missing: string[] = [];
  for (const [path, digest] of Object.entries(graph.files)) {
    let now: string;
    try {
      now = `sha256:${createHash("sha256").update(readRepositoryFile(repo, path)).digest("hex")}`;
    } catch {
      now = "missing";
    }
    if (now === "missing" && digest !== "missing") missing.push(path);
    else if (now !== digest) changed.push(path);
  }
  const touched = new Set([...changed, ...missing]);
  const ev = new Map(graph.evidence.map((e) => [e.id, e]));
  const memo = new Map<string, boolean>();
  const hits = (ref: string): boolean => {
    if (memo.has(ref)) return memo.get(ref)!;
    memo.set(ref, false);
    const e = ev.get(ref);
    const result = !!e && ((!!e.location && touched.has(e.location.path)) || (e.basis ?? []).some(hits));
    memo.set(ref, result);
    return result;
  };
  const nodes = graph.nodes.filter((n) => n.evidence.some(hits) || (typeof n.attributes.path === "string" && touched.has(n.attributes.path))).map((n) => n.id);
  // An edge is affected by its own evidence, or when the function it reaches is declared in a changed file. Being
  // connected to a shared node (a package many files import) is not enough: that would mark everything as affected.
  const declaredIn = new Map(graph.nodes.filter((n) => n.kind === "function" && typeof n.attributes.path === "string").map((n) => [n.id, n.attributes.path as string]));
  const edges = graph.edges.filter((e) => e.evidence.some(hits) || (e.kind === "reaches" && touched.has(declaredIn.get(e.to) ?? ""))).map((e) => e.id);
  const edgeSet = new Set(edges);
  const operations = new Set<string>();
  for (const e of graph.edges) if (e.from.startsWith("operation:") && edgeSet.has(e.id)) operations.add(e.from);
  for (const n of nodes) if (n.startsWith("operation:")) operations.add(n);
  const capabilities = new Set<string>();
  for (const e of graph.edges) if (e.kind === "realized-as" && operations.has(e.from)) capabilities.add(e.to);
  const findings = graph.findings.accepted.filter((f) => f.citations.some((c) => touched.has(c.path))).map((f) => f.id);
  const total = graph.nodes.filter((n) => n.kind === "operation").length;
  return { changed: changed.sort(), missing: missing.sort(), nodes, edges, operations: [...operations].sort(), capabilities: [...capabilities].sort(), findings, unchangedOperations: total - operations.size };
}

export interface Summary {
  application: CapabilityGraph["application"];
  digest: string;
  nodes: Record<string, number>;
  edges: Record<string, number>;
  statuses: Record<Status, number>;
  operations: { total: number; byReadiness: Record<string, number>; readOnly: number; writes: number };
  capabilities: Array<{ id: string; status: Status; realizedBy: string[]; relationships: Array<{ kind: string; to: string; status: Status }> }>;
  unknowns: number;
  findings: { accepted: number; rejected: number; uncertain: number; carried: number; stale: number; contradictory: number; reviewed: number };
  layers: Record<EdgeLayer, number>;
}

export function summarize(graph: CapabilityGraph): Summary {
  const count = <T>(items: T[], key: (t: T) => string) => items.reduce<Record<string, number>>((a, t) => ((a[key(t)] = (a[key(t)] ?? 0) + 1), a), {});
  const ops = graph.nodes.filter((n) => n.kind === "operation");
  const writers = new Set(graph.edges.filter((e) => e.kind === "writes").map((e) => e.from));
  const statuses = count([...graph.nodes, ...graph.edges], (x) => x.status) as Record<Status, number>;
  return {
    application: graph.application,
    digest: graph.digest,
    nodes: count(graph.nodes, (n) => n.kind),
    edges: count(graph.edges, (e) => e.kind),
    statuses,
    operations: { total: ops.length, byReadiness: count(ops, (o) => String(o.attributes.readiness)), readOnly: ops.filter((o) => o.attributes.effect === "observation" && !writers.has(o.id)).length, writes: writers.size },
    capabilities: graph.nodes
      .filter((n) => n.kind === "capability")
      .map((c) => ({
        id: c.id,
        status: c.status,
        realizedBy: graph.edges.filter((e) => e.kind === "realized-as" && e.to === c.id).map((e) => `${e.from} (${e.status})`),
        relationships: graph.edges.filter((e) => e.from === c.id).map((e) => ({ kind: e.kind, to: e.to, status: e.status }))
      })),
    unknowns: graph.unknowns.length,
    findings: { accepted: graph.findings.accepted.length, rejected: graph.findings.rejected.length, uncertain: graph.findings.uncertain?.length ?? 0, carried: graph.findings.carried.length, stale: graph.findings.stale.length, contradictory: graph.findings.contradictory?.length ?? 0, reviewed: graph.findings.reviews?.length ?? 0 },
    layers: Object.fromEntries(EDGE_LAYERS.map((l) => [l, graph.edges.filter((e) => (e.layer ?? layerOf(e.kind)) === l).length])) as Record<EdgeLayer, number>
  };
}

/**
 * What changed between two graphs of one application: the cited files, the nodes and edges (by layer), the findings
 * (new, carried, stale, dropped, contradicted) and the unknowns. `before` is normally `after.previous`, but any two graphs
 * of the same application compare.
 */
export interface GraphDiff {
  application: string;
  from: { digest: string; revision?: string };
  to: { digest: string; revision?: string };
  successor: boolean;
  files: { changed: string[]; added: string[]; removed: string[] };
  nodes: { added: string[]; removed: string[]; status: Array<{ id: string; from: Status; to: Status }> };
  edges: Record<EdgeLayer, { added: string[]; removed: string[]; status: Array<{ id: string; from: Status; to: Status }> }>;
  findings: { new: string[]; carried: string[]; stale: RejectedFinding[]; dropped: string[]; contradictory: string[] };
  unknowns: { opened: string[]; closed: string[] };
  /** Record-level effects: filters, value sources, set columns and transactions, compared per operation, table and function. */
  effects: EffectsDiff;
}

export function diffGraphs(before: CapabilityGraph, after: CapabilityGraph): GraphDiff {
  if (before.application.name !== after.application.name) throw new Error(`the graphs are of ${before.application.name} and ${after.application.name}, not one application`);
  const keyed = <T extends { id: string; status: Status }>(a: T[], b: T[]) => {
    const was = new Map(a.map((x) => [x.id, x]));
    const now = new Map(b.map((x) => [x.id, x]));
    return {
      added: [...now.keys()].filter((id) => !was.has(id)).sort(),
      removed: [...was.keys()].filter((id) => !now.has(id)).sort(),
      status: [...now.values()].filter((x) => was.has(x.id) && was.get(x.id)!.status !== x.status).map((x) => ({ id: x.id, from: was.get(x.id)!.status, to: x.status })).sort((x, y) => (x.id < y.id ? -1 : 1))
    };
  };
  const layer = (g: CapabilityGraph, l: EdgeLayer) => g.edges.filter((e) => (e.layer ?? layerOf(e.kind)) === l);
  const paths = new Set([...Object.keys(before.files), ...Object.keys(after.files)]);
  const files = { changed: [] as string[], added: [] as string[], removed: [] as string[] };
  for (const p of [...paths].sort()) {
    const a = before.files[p], b = after.files[p];
    if (a === undefined || (a === "missing" && b !== "missing")) files.added.push(p);
    else if (b === undefined || (b === "missing" && a !== "missing")) files.removed.push(p);
    else if (a !== b) files.changed.push(p);
  }
  const acceptedBefore = new Set(before.findings.accepted.map((f) => f.id));
  const acceptedAfter = new Set(after.findings.accepted.map((f) => f.id));
  const staleIds = new Set(after.findings.stale.map((s) => s.id));
  const unknownKey = (u: CapabilityGraph["unknowns"][number]) => `${u.subject} ${u.evidence}`;
  const ub = new Set(before.unknowns.map(unknownKey)), ua = new Set(after.unknowns.map(unknownKey));
  return {
    application: after.application.name,
    from: { digest: before.digest, ...(before.application.revision ? { revision: before.application.revision } : {}) },
    to: { digest: after.digest, ...(after.application.revision ? { revision: after.application.revision } : {}) },
    successor: after.previous === before.digest,
    files,
    nodes: keyed(before.nodes, after.nodes),
    edges: Object.fromEntries(EDGE_LAYERS.map((l) => [l, keyed(layer(before, l), layer(after, l))])) as GraphDiff["edges"],
    findings: {
      new: [...acceptedAfter].filter((id) => !acceptedBefore.has(id)).sort(),
      carried: [...acceptedAfter].filter((id) => acceptedBefore.has(id)).sort(),
      stale: after.findings.stale.filter((s) => acceptedBefore.has(s.id)),
      dropped: [...acceptedBefore].filter((id) => !acceptedAfter.has(id) && !staleIds.has(id)).sort(),
      contradictory: [...(after.findings.contradictory ?? [])].sort()
    },
    unknowns: { opened: [...ua].filter((k) => !ub.has(k)).sort(), closed: [...ub].filter((k) => !ua.has(k)).sort() },
    effects: diffEffects(before, after)
  };
}

const at = (e: GraphEvidence) => (e.location ? ` @ ${e.location.path}:${e.location.startLine}` : "");

/** `explain` as text: capability relationships in full, call-graph evidence counted and sampled. */
export function explainLines(x: Explanation): string[] {
  const lines = [`${x.node.id}  [${x.node.status}]  ${x.node.label}`];
  for (const [k, v] of Object.entries(x.node.attributes))
    lines.push(k === "schemas" && Array.isArray(v) ? `  schemas: ${(v as Array<{ schema: string; dialect: string; fields: unknown[] }>).map((s) => `${s.schema} (${s.dialect}, ${s.fields.length} fields)`).join("; ")}  (graph data ${x.node.id.replace(/^data:table:/, "")} for detail)` : `  ${k}: ${JSON.stringify(v)}`);
  lines.push(`why it exists:`);
  for (const e of x.evidence) lines.push(`  [${e.status}] ${e.statement}${at(e)}`);
  for (const [title, list, arrow] of [["relationships", x.outgoing, "->"], ["referenced by", x.incoming, "<-"]] as const) {
    const capability = list.filter((r) => (r.edge.layer ?? layerOf(r.edge.kind)) !== "call-graph");
    const calls = list.filter((r) => (r.edge.layer ?? layerOf(r.edge.kind)) === "call-graph");
    if (capability.length) lines.push(`${title}:`);
    for (const r of capability) {
      const shown = r.edge.kind === "references" ? compactReference(r.edge) : r.edge.attributes;
      lines.push(`  ${r.edge.kind} ${arrow} ${r.node.id}  [${r.edge.status}]${Object.keys(shown).length ? " " + JSON.stringify(shown) : ""}`);
      for (const e of r.evidence.slice(0, 4)) lines.push(`      [${e.status}] ${e.statement}${at(e)}`);
      if (r.evidence.length > 4) lines.push(`      ... ${r.evidence.length - 4} more`);
    }
    if (calls.length) {
      const kinds = calls.reduce<Record<string, number>>((a, r) => ((a[r.edge.kind] = (a[r.edge.kind] ?? 0) + 1), a), {});
      lines.push(`${title} (call graph: implementation evidence, not capability relationships): ${Object.entries(kinds).map(([k, n]) => `${n} ${k}`).join(", ")}`);
      for (const r of calls.slice(0, 5)) lines.push(`  ${r.edge.kind} ${arrow} ${r.node.id}  [${r.edge.status}]`);
      if (calls.length > 5) lines.push(`  ... ${calls.length - 5} more`);
    }
  }
  if (x.unknowns.length) {
    lines.push(`unknown:`);
    for (const e of x.unknowns) lines.push(`  ${e.statement}`);
  }
  if (x.sharesImplementationWith.length) lines.push(`shares implementation with ${x.sharesImplementationWith.length} other operations (e.g. ${x.sharesImplementationWith.slice(0, 3).map((s) => `${s.operation} via ${s.functions.length} functions`).join("; ")})`);
  return lines;
}

/** A diff as text: what a reader needs to know about what changed and what must be looked at again. */
export function diffLines(d: GraphDiff): string[] {
  const lines = [`${d.application}: ${d.from.revision?.slice(0, 12) ?? "?"} (${d.from.digest.slice(7, 19)}) -> ${d.to.revision?.slice(0, 12) ?? "?"} (${d.to.digest.slice(7, 19)})${d.successor ? "" : "  [not a direct successor]"}`];
  const list = (label: string, items: string[], limit = 20) => {
    if (!items.length) return;
    lines.push(`${label} (${items.length}):`);
    for (const i of items.slice(0, limit)) lines.push(`  ${i}`);
    if (items.length > limit) lines.push(`  ... ${items.length - limit} more`);
  };
  list("cited files changed", d.files.changed);
  list("cited files added", d.files.added);
  list("cited files removed", d.files.removed);
  list("nodes added", d.nodes.added);
  list("nodes removed", d.nodes.removed);
  list("node status changed", d.nodes.status.map((s) => `${s.id}: ${s.from} -> ${s.to}`));
  for (const l of EDGE_LAYERS) {
    list(`${l} edges added`, d.edges[l].added);
    list(`${l} edges removed`, d.edges[l].removed);
    list(`${l} edge status changed`, d.edges[l].status.map((s) => `${s.id}: ${s.from} -> ${s.to}`));
  }
  list("findings new", d.findings.new);
  list("findings carried (citations re-checked and still hold)", d.findings.carried);
  list("findings stale (need investigating again)", d.findings.stale.map((s) => `${s.id}: ${s.reasons.join("; ")}`));
  list("findings dropped (rejected or withdrawn)", d.findings.dropped);
  list("findings contradicted by deterministic evidence", d.findings.contradictory);
  list("unknowns opened", d.unknowns.opened);
  list("unknowns closed", d.unknowns.closed);
  lines.push(...effectsDiffLines(d.effects));
  if (lines.length === 1) lines.push("no change");
  return lines;
}

/**
 * Why the graph says what it says about an operation, traced to evidence: each accepted (or uncertain) finding with its
 * citations placed on the operation's path, the tests covering it and how their approved runs went, and what is unknown.
 * Statuses are kept apart: a citation that is on the path and executed is still a finding an agent made, not a fact.
 */
export function traceLines(graph: CapabilityGraph, operation: string): string[] {
  const op = graph.nodes.find((n) => n.id === operation);
  if (!op) return [`${operation} is not a node of this graph`];
  const lines = [`${op.id}  [${op.status}]  at ${graph.application.revision ?? "?"}  (graph ${graph.digest})`];
  const handler = graph.edges.find((e) => e.kind === "reaches" && e.from === op.id && e.attributes.role === "handler");
  if (handler) {
    const fn = graph.nodes.find((n) => n.id === handler.to);
    const loc = fn?.attributes.location as { path: string; startLine: number; endLine: number } | undefined;
    lines.push(`handler: ${handler.to}${loc ? ` (${loc.path}:${loc.startLine}-${loc.endLine})` : ""}${(fn?.attributes.executedBy as string[] | undefined)?.length ? `  executed by ${(fn!.attributes.executedBy as string[]).join(", ")}` : "  not executed in any approved run"}`);
  }
  // A test-file line: the test function it is in, and how that test's last approved run went.
  const testRun = (path: string, line: number) => {
    const decl = graph.evidence.find((e) => e.kind === "go.test-function" && e.location?.path === path && e.location.startLine <= line && line <= e.location.endLine);
    const t = decl ? graph.nodes.find((n) => n.id === `test:${path}#${decl.subject}`) : undefined;
    const last = t?.attributes.lastRun as { outcome: string } | undefined;
    return decl ? `; in ${decl.subject}, ${last ? `which ${last.outcome} in an approved run` : "not run"}` : "";
  };
  const describe = (f: Finding & { producer?: Producer }, state: string, reasons?: string[]) => {
    lines.push(`  ${f.id}  [${state}${f.producer ? `, by ${f.producer.kind} ${f.producer.name}` : ""}]  ${f.statement}`);
    for (const c of graph.findings.citations?.[f.id] ?? [])
      lines.push(`      ${c.path}:${c.line}  ${c.relation}${c.function ? ` in ${c.function}` : ""}${c.hops?.[0] ? ` via ${c.hops[0].map((h) => `${h.path}:${h.line}${h.dispatch === "interface" ? " (interface)" : ""}${h.nested ? " (nested)" : ""}`).join(" → ")}` : ""}${c.relation === "test" ? testRun(c.path, c.line) : c.relation === "outside-function" ? "" : c.executedBy?.length ? `; executed by ${c.executedBy.join(", ")}` : "; not executed in any approved run"}`);
    for (const r of reasons ?? []) lines.push(`      ${r}`);
  };
  const accepted = graph.findings.accepted.filter((f) => f.subject === op.id);
  const uncertain = (graph.findings.uncertain ?? []).filter((u) => graph.findings.citations?.[u.id]?.length && graph.evidence.some((e) => e.id === `finding:${u.id}` && e.subject === op.id));
  lines.push(`findings (${accepted.length} accepted${uncertain.length ? `, ${uncertain.length} uncertain` : ""}):`);
  for (const f of accepted) describe(f, graph.findings.contradictory.includes(f.id) ? "contradictory" : "agent");
  for (const u of uncertain) lines.push(`  ${u.id}  [uncertain]  ${u.reasons.join("; ")}`);
  const tests = graph.edges.filter((e) => e.kind === "covered-by" && e.from === op.id);
  lines.push(`tests (${tests.length}):`);
  for (const t of tests) {
    const node = graph.nodes.find((n) => n.id === t.to);
    const last = node?.attributes.lastRun as { outcome: string } | undefined;
    lines.push(`  ${t.to}  [${t.status}]${t.attributes.exercised ? "  passed and executed the handler in an approved run" : last ? `  ran: ${last.outcome}` : "  not run"}`);
    for (const a of (node?.attributes.assertions as Array<{ line: number; text: string; status?: number }> | undefined) ?? []) lines.push(`      asserts (line ${a.line})${a.status !== undefined ? ` HTTP ${a.status}` : ""}: ${a.text}`);
  }
  for (const r of (op.attributes.runtime as Array<{ runtime: string; runs: Array<Record<string, unknown>> }> | undefined) ?? []) {
    lines.push(`runtime ${r.runtime}:`);
    for (const run of r.runs) lines.push(`  ${run.origin === "probe" ? "[AppWorks probe] " : ""}${String(run.test)}: ${String(run.outcome)}; handler ${run.handlerExecuted ? "executed" : "not executed"}; ${String(run.executedOnPath)} reached functions executed, ${String(run.reachedNotExecuted)} not${run.failedAssertions ? `; ${String(run.failedAssertions)} assertion(s) failed` : ""}`);
  }
  const behaviour = graph.evidence.filter((e) => e.subject === op.id && (e.kind === "runtime.assertions-held" || e.kind === "runtime.assertion-failed"));
  if (behaviour.length) {
    lines.push(`behaviour asserted at run time (${behaviour.length}; what a test asserts and the runner saw hold or fail, nothing more):`);
    for (const e of behaviour) lines.push(`  [${e.kind === "runtime.assertions-held" ? "held" : "FAILED"}] ${e.statement}`);
  }
  const unknowns = graph.unknowns.filter((u) => u.subject === op.id).map((u) => graph.evidence.find((e) => e.id === u.evidence)?.statement ?? u.evidence);
  if (unknowns.length) {
    lines.push(`unknown (${unknowns.length}):`);
    for (const u of unknowns.slice(0, 12)) lines.push(`  ${u}`);
    if (unknowns.length > 12) lines.push(`  ... ${unknowns.length - 12} more`);
  }
  lines.push("nothing here proves semantics, authorization correctness or production behavior: coverage shows what ran during tests");
  return lines;
}

// ---- data: the data model in the graph (format /3) -------------------------------------------------------------------

type Fk = { columns: string[]; refColumns: string[]; onDelete: string; onUpdate: string; declaredBy: string[]; enforced: string; declarations: Array<{ schema: string; dialect: string; declaredBy: string; onDelete: string; enforced: string; enforcementBasis: string; enforcementSites: Array<{ path: string; line: number }>; applied: string; declaredAt: { path: string; line: number } }> };
type Orm = { schema: string; name: string; fields: string[]; references: string[]; declaredAt: { path: string; line: number } };
const fksOf = (e: GraphEdge) => (e.attributes.foreignKeys as Fk[] | undefined) ?? [];
const ormOf = (e: GraphEdge) => (e.attributes.ormRelations as Orm[] | undefined) ?? [];
const tableName = (id: string) => id.replace(/^data:table:/, "");

/** A `references` edge's attributes without the per-schema detail, for one-line display. */
export function compactReference(e: GraphEdge): Record<string, unknown> {
  const { foreignKeys: _f, ormRelations: _o, ...rest } = e.attributes;
  const fks = fksOf(e);
  return { ...rest, ...(fks.length > 1 ? { foreignKeys: fks.map((f) => `(${f.columns.join(",")}) ON DELETE ${f.onDelete} [${f.enforced}]`) } : {}), ...(ormOf(e).length ? { ormRelations: ormOf(e).length } : {}) };
}

/** What an enforcement value means for a declared action. */
export function enforcementLabel(fk: Pick<Fk, "enforced" | "declarations">): string {
  if (fk.enforced === "database") return "database: enforced by the database";
  if (fk.enforced === "not-enforced") return "not-enforced: only if the application does it";
  if (fk.enforced === "unknown") return `unknown: ${[...new Set(fk.declarations.map((d) => d.enforcementBasis))].join("; ")}`;
  return `differs by schema: ${fk.declarations.map((d) => `${d.dialect} ${d.schema}: ${d.enforced}`).join("; ")}`;
}

export interface DataTableSummary {
  table: string;
  /** Declared in a schema of the data model; `false` when only code (or a finding) names it. */
  declared: boolean;
  names: string[];
  engines: string[];
  schemas: number;
  fields: number;
  references: Array<{ to: string; columns: string[]; onDelete: string; enforced: string; declaredBy: string[] }>;
  ormOnly: Array<{ to: string; fields: string[] }>;
  referencedBy: number;
  applied: string;
  drift: string[];
  reads: number;
  writes: number;
}

export interface DataOverview {
  graph: string;
  revision?: string;
  dataModel?: string;
  systems: Array<{ id: string; engine: string; schemas: string[]; connections: Array<{ path: string; line: number; role: string; foreignKeys: string }>; tables: number }>;
  tables: DataTableSummary[];
  totals: { tables: number; declared: number; foreignKeys: number; ormOnlyReferences: number; byEnforcement: Record<string, number>; byOnDelete: Record<string, number>; drift: number; undeclaredButAccessed: string[] };
}

/** The data model as the graph holds it: tables with their fields, foreign keys, enforcement and drift. */
export function dataOverview(graph: CapabilityGraph): DataOverview {
  const refs = graph.edges.filter((e) => e.kind === "references");
  const evidence = new Map(graph.evidence.map((e) => [e.id, e]));
  const tables = graph.nodes.filter((n) => n.kind === "data" && n.id.startsWith("data:table:"));
  const access = (id: string, kind: string) => new Set(graph.edges.filter((e) => e.kind === kind && e.to === id).map((e) => e.from)).size;
  const byEnforcement: Record<string, number> = {};
  const byOnDelete: Record<string, number> = {};
  let foreignKeys = 0;
  let ormOnly = 0;
  for (const e of refs) {
    for (const f of fksOf(e)) {
      foreignKeys++;
      byEnforcement[f.enforced] = (byEnforcement[f.enforced] ?? 0) + 1;
      byOnDelete[f.onDelete] = (byOnDelete[f.onDelete] ?? 0) + 1;
    }
    if (!fksOf(e).length && ormOf(e).length) ormOnly++;
  }
  const summaries: DataTableSummary[] = tables.map((n) => {
    const a = n.attributes;
    const schemas = (a.schemas as unknown[] | undefined) ?? [];
    const out = refs.filter((e) => e.from === n.id);
    return {
      table: tableName(n.id),
      declared: schemas.length > 0,
      names: (a.names as string[] | undefined) ?? [],
      engines: (a.engines as string[] | undefined) ?? [],
      schemas: schemas.length,
      fields: ((a.fieldNames as string[] | undefined) ?? []).length,
      references: out.flatMap((e) => fksOf(e).map((f) => ({ to: tableName(e.to), columns: f.columns, onDelete: f.onDelete, enforced: f.enforced, declaredBy: f.declaredBy }))),
      ormOnly: out.filter((e) => !fksOf(e).length).flatMap((e) => ormOf(e).map((o) => ({ to: tableName(e.to), fields: o.fields }))),
      referencedBy: refs.filter((e) => e.to === n.id && fksOf(e).length).length,
      applied: (a.appliedSchema as string | undefined) ?? "not in the data model",
      drift: n.evidence.map((r) => evidence.get(r)).filter((e): e is GraphEvidence => e?.kind === "data.applied-differs").map((e) => e.statement),
      reads: access(n.id, "reads"),
      writes: access(n.id, "writes")
    };
  });
  const systems = graph.nodes
    .filter((n) => n.id.startsWith("data:system:"))
    .map((n) => ({ id: n.id, engine: String(n.attributes.engine), schemas: (n.attributes.schemas as string[]) ?? [], connections: (n.attributes.connections as DataOverview["systems"][number]["connections"]) ?? [], tables: graph.edges.filter((e) => e.kind === "stored-in" && e.to === n.id).length }));
  const source = graph.sources.find((s) => s.kind === "data-model");
  return {
    graph: graph.digest,
    ...(graph.application.revision ? { revision: graph.application.revision } : {}),
    ...(source ? { dataModel: source.digest } : {}),
    systems,
    tables: summaries,
    totals: { tables: summaries.length, declared: summaries.filter((t) => t.declared).length, foreignKeys, ormOnlyReferences: ormOnly, byEnforcement, byOnDelete, drift: summaries.reduce((n, t) => n + t.drift.length, 0), undeclaredButAccessed: summaries.filter((t) => !t.declared && t.reads + t.writes > 0).map((t) => t.table) }
  };
}

export function dataOverviewLines(o: DataOverview): string[] {
  const lines = [`data model of graph ${o.graph}${o.revision ? ` at ${o.revision.slice(0, 12)}` : ""}${o.dataModel ? ` (data model ${o.dataModel})` : "  (no data model in this graph: map it again)"}`];
  for (const s of o.systems) lines.push(`system ${s.id}: ${s.tables} table(s) stored in it by schema; schemas ${s.schemas.join(", ") || "none"}; connections ${s.connections.map((c) => `${c.path}:${c.line} (${c.role}, foreign_keys ${c.foreignKeys})`).join(", ") || "none"}`);
  const t = o.totals;
  lines.push(`${t.tables} tables (${t.declared} declared), ${t.foreignKeys} foreign keys (ON DELETE ${JSON.stringify(t.byOnDelete)}; enforcement ${JSON.stringify(t.byEnforcement)}), ${t.ormOnlyReferences} ORM-only reference(s), ${t.drift} declared-vs-applied difference(s)`);
  if (t.undeclaredButAccessed.length) lines.push(`queried by code but declared in no schema: ${t.undeclaredButAccessed.join(", ")}`);
  lines.push("table  fields  references (ON DELETE, enforcement)  referenced-by  applied  operations reading/writing");
  for (const x of o.tables) {
    const r = x.references.map((f) => `${f.to}(${f.columns.join(",")}) ${f.onDelete} [${f.enforced}]`);
    const orm = x.ormOnly.map((f) => `${f.to}(${f.fields.join(",")}) [orm-relation only]`);
    lines.push(`  ${x.table}${x.names.length ? ` (code: ${x.names.join(", ")})` : ""}${x.declared ? "" : " [not declared in any schema]"}  ${x.fields}  ${[...r, ...orm].join("; ") || "-"}  ${x.referencedBy}  ${x.applied}  ${x.reads}/${x.writes}`);
    for (const d of x.drift) lines.push(`      CONTRADICTORY ${d}`);
  }
  lines.push("foreign keys are structure: no ownership is derived from them or from column names");
  return lines;
}

export interface CascadeStep {
  table: string;
  columns: string[];
  refColumns: string[];
  action: string;
  enforced: string;
  enforcement: string;
  declaredBy: string[];
  declaredAt: Array<{ path: string; line: number }>;
  then?: CascadeStep[];
  cycle?: true;
}

export interface OperationAccess {
  operation: string;
  status: Status;
  effects: string[];
  via: Array<{ function: string; depth: number; effect: string; path: string; line: number }>;
}

export interface DataTableReport {
  graph: string;
  table: string;
  node: GraphNode;
  names: string[];
  schemas: Array<{ schema: string; dialect: string; declaredBy: string[]; declaredAt: Array<{ path: string; line: number }>; fields: Array<{ name: string; type: string; nullable: boolean; primaryKey?: boolean }>; primaryKey: string[]; uniques: string[][]; indexes: number; checks: string[]; applied: string; differences: string[] }>;
  references: Array<{ to: string } & Omit<Fk, "declarations"> & { enforcement: string; declaredAt: Array<{ path: string; line: number }> }>;
  /** ORM relations; `withForeignKey` when a declared foreign key makes the same link: the relation adds no constraint. */
  ormReferences: Array<{ to: string; name: string; fields: string[]; references: string[]; declaredAt: { path: string; line: number }; withForeignKey: boolean }>;
  referencedBy: Array<{ from: string } & Omit<Fk, "declarations"> & { enforcement: string; declaredAt: Array<{ path: string; line: number }> }>;
  ormReferencedBy: Array<{ from: string; name: string; fields: string[]; withForeignKey: boolean }>;
  storedIn: Array<{ system: string; schemas: string[] }>;
  reads: OperationAccess[];
  writes: OperationAccess[];
  /** A static prediction from declared foreign keys: what deleting one row here would do. Not observed behaviour. */
  cascade: CascadeStep[];
  deleters: {
    direct: OperationAccess[];
    effectNotRecorded: OperationAccess[];
    byCascade: Array<{ operation: string; deletes: string; path: string[]; enforcement: string[] }>;
    dataAccess: Array<{ node: string; operations: string[]; note: string }>;
  };
  unknowns: string[];
}

/** Finds a table by name, by the name code uses for it (a Drizzle const, a Knex constant), or case-insensitively. */
export function findTable(graph: CapabilityGraph, name: string): GraphNode | undefined {
  const tables = graph.nodes.filter((n) => n.id.startsWith("data:table:"));
  return tables.find((n) => n.id === name || n.id === `data:table:${name}`) ?? tables.find((n) => ((n.attributes.names as string[] | undefined) ?? []).includes(name)) ?? tables.find((n) => tableName(n.id).toLowerCase() === name.toLowerCase());
}

/** One table: its declarations, what it references and what references it, who reads and writes it, and what a delete would cascade to. */
export function dataTable(graph: CapabilityGraph, name: string): DataTableReport {
  const node = findTable(graph, name);
  if (!node) throw new Error(`no table ${name} in graph ${graph.digest}`);
  const refs = graph.edges.filter((e) => e.kind === "references");
  const ev = new Map(graph.evidence.map((e) => [e.id, e]));
  const strip = (f: Fk) => {
    const { declarations, ...rest } = f;
    return { ...rest, enforcement: enforcementLabel(f), declaredAt: declarations.map((d) => d.declaredAt) };
  };
  const accessOf = (kind: string) =>
    graph.edges
      .filter((e) => e.kind === kind && e.to === node.id)
      .map((e) => ({ operation: e.from, status: e.status, effects: (e.attributes.effects as string[] | undefined) ?? [], via: (e.attributes.via as OperationAccess["via"] | undefined) ?? [] }))
      .sort((x, y) => (x.operation < y.operation ? -1 : 1));
  const writes = accessOf("writes");
  const directDeleters = (table: string) => graph.edges.filter((e) => e.kind === "writes" && e.to === table && ((e.attributes.effects as string[] | undefined) ?? []).includes("delete")).map((e) => e.from);

  const cascade = (table: string, seen: string[]): CascadeStep[] =>
    refs
      .filter((e) => e.to === table)
      .sort((x, y) => (x.from < y.from ? -1 : 1))
      .flatMap((e) =>
        fksOf(e).map((f) => {
          const step: CascadeStep = { table: tableName(e.from), columns: f.columns, refColumns: f.refColumns, action: f.onDelete, enforced: f.enforced, enforcement: enforcementLabel(f), declaredBy: f.declaredBy, declaredAt: f.declarations.map((d) => d.declaredAt) };
          if (f.onDelete === "cascade") {
            if (seen.includes(e.from)) step.cycle = true;
            else step.then = cascade(e.from, [...seen, e.from]);
          }
          return step;
        })
      );
  // Upwards: tables whose deletion cascades (by declared foreign keys, through any chain) to this one, and who deletes them.
  const byCascade: DataTableReport["deleters"]["byCascade"] = [];
  const up = (table: string, path: string[], enforcement: string[]) => {
    for (const e of refs.filter((x) => x.from === table))
      for (const f of fksOf(e).filter((x) => x.onDelete === "cascade")) {
        if (path.includes(e.to) || e.to === node.id) continue;
        const chain = [...path, e.to];
        const enf = [...enforcement, f.enforced];
        for (const op of directDeleters(e.to)) byCascade.push({ operation: op, deletes: tableName(e.to), path: chain.map(tableName), enforcement: enf });
        up(e.to, chain, enf);
      }
  };
  up(node.id, [node.id], []);
  // Go SQL is read per file (`data-access`), with no table: the files named like this table are a hint, not evidence.
  const base = tableName(node.id).toLowerCase();
  const dataAccess = graph.nodes
    .filter((n) => n.kind === "data-access" && (n.id.split("/").pop() ?? "").replace(/\.\w+$/, "").toLowerCase() === base)
    .map((n) => ({ node: n.id, operations: graph.edges.filter((e) => e.kind === "writes" && e.to === n.id && ((e.attributes.effects as string[] | undefined) ?? [e.attributes.statement as string]).some((x) => /^delete$/i.test(String(x)))).map((e) => e.from).sort(), note: "Go SQL is read per file as a data-access node; its tables are not identified. This file is named like the table: a hint, not evidence that its DELETE statements delete from it" }))
    .filter((d) => d.operations.length);

  const schemas = ((node.attributes.schemas as Array<Record<string, unknown>> | undefined) ?? []).map((s) => ({
    schema: String(s.schema),
    dialect: String(s.dialect),
    declaredBy: s.declaredBy as string[],
    declaredAt: s.declaredAt as Array<{ path: string; line: number }>,
    fields: (s.fields as Array<{ name: string; type: string; nullable: boolean; primaryKey?: boolean }>).map((f) => ({ name: f.name, type: f.type, nullable: f.nullable, ...(f.primaryKey ? { primaryKey: true } : {}) })),
    primaryKey: ((s.primaryKey as { columns: string[] } | null)?.columns ?? []),
    uniques: (s.uniques as Array<{ columns: string[] }>).map((u) => u.columns),
    indexes: (s.indexes as unknown[]).length,
    checks: (s.checks as Array<{ text: string }>).map((c) => c.text),
    applied: String((s.applied as { status: string }).status),
    differences: ((s.applied as { differences?: string[] }).differences ?? [])
  }));
  return {
    graph: graph.digest,
    table: tableName(node.id),
    node,
    names: (node.attributes.names as string[] | undefined) ?? [],
    schemas,
    references: refs.filter((e) => e.from === node.id).flatMap((e) => fksOf(e).map((f) => ({ to: tableName(e.to), ...strip(f) }))),
    ormReferences: refs.filter((e) => e.from === node.id).flatMap((e) => ormOf(e).map((o) => ({ to: tableName(e.to), name: o.name, fields: o.fields, references: o.references, declaredAt: o.declaredAt, withForeignKey: fksOf(e).length > 0 }))),
    referencedBy: refs.filter((e) => e.to === node.id).flatMap((e) => fksOf(e).map((f) => ({ from: tableName(e.from), ...strip(f) }))),
    ormReferencedBy: refs.filter((e) => e.to === node.id).flatMap((e) => ormOf(e).map((o) => ({ from: tableName(e.from), name: o.name, fields: o.fields, withForeignKey: fksOf(e).length > 0 }))),
    storedIn: graph.edges.filter((e) => e.kind === "stored-in" && e.from === node.id).map((e) => ({ system: e.to, schemas: (e.attributes.schemas as string[]) ?? [] })),
    reads: accessOf("reads"),
    writes,
    cascade: cascade(node.id, [node.id]),
    deleters: { direct: writes.filter((w) => w.effects.includes("delete")), effectNotRecorded: writes.filter((w) => !w.effects.length), byCascade: byCascade.sort((x, y) => (x.operation + x.deletes < y.operation + y.deletes ? -1 : 1)), dataAccess },
    unknowns: graph.unknowns.filter((u) => u.subject === node.id).map((u) => ev.get(u.evidence)?.statement ?? u.evidence)
  };
}

const ACTION: Record<string, string> = {
  cascade: "would be deleted (ON DELETE CASCADE)",
  "set null": "would have the referencing column(s) set to NULL (ON DELETE SET NULL)",
  "set default": "would have the referencing column(s) set to their default (ON DELETE SET DEFAULT)",
  restrict: "would make the delete fail (ON DELETE RESTRICT)",
  "no action": "would make the delete fail at the end of the statement (ON DELETE NO ACTION, the default)"
};

const via = (a: OperationAccess) => (a.via.length ? a.via.map((v) => `${v.depth === 0 ? "directly in the handler" : `via ${v.function} (depth ${v.depth})`} ${v.effect} at ${v.path}:${v.line}`).join("; ") : "(no access detail recorded)");

export function dataTableLines(r: DataTableReport): string[] {
  const lines = [`data:table:${r.table}  [${r.node.status}]${r.names.length ? `  code names: ${r.names.join(", ")}` : ""}  (graph ${r.graph})`];
  if (!r.schemas.length) lines.push("  declared in no schema of the data model: only code or a finding names it");
  for (const s of r.schemas) {
    lines.push(`schema ${s.schema} (${s.dialect}, ${s.declaredBy.join("+")}) at ${s.declaredAt.map((c) => `${c.path}:${c.line}`).join(", ")}; applied: ${s.applied}`);
    lines.push(`  fields: ${s.fields.map((f) => `${f.name} ${f.type}${f.nullable ? "" : " not null"}${f.primaryKey ? " pk" : ""}`).join(", ")}`);
    lines.push(`  primary key (${s.primaryKey.join(", ")}); unique ${s.uniques.map((u) => `(${u.join(", ")})`).join(" ") || "-"}; ${s.indexes} other index(es)${s.checks.length ? `; checks ${s.checks.join(" | ")}` : ""}`);
    for (const d of s.differences) lines.push(`  CONTRADICTORY declared vs applied: ${d}`);
  }
  for (const s of r.storedIn) lines.push(`stored in ${s.system} (${s.schemas.join(", ")})`);
  lines.push(`references (${r.references.length + r.ormReferences.length}):`);
  for (const f of r.references) lines.push(`  -> ${f.to}(${f.refColumns.join(", ")}) by (${f.columns.join(", ")}) ON DELETE ${f.onDelete} ON UPDATE ${f.onUpdate}; declared by ${f.declaredBy.join(", ")} at ${f.declaredAt.map((c) => `${c.path}:${c.line}`).join(", ")}; ${f.enforcement}`);
  for (const o of r.ormReferences) lines.push(`  -> ${o.to}(${o.references.join(", ")}) by (${o.fields.join(", ")}): ORM relation "${o.name}" at ${o.declaredAt.path}:${o.declaredAt.line}; ${o.withForeignKey ? "the ORM's view of the foreign key above" : "ORM relation only: application-or-orm, no database constraint"}`);
  lines.push(`referenced by (${r.referencedBy.length + r.ormReferencedBy.filter((o) => !o.withForeignKey).length}):`);
  for (const f of r.referencedBy) lines.push(`  <- ${f.from}(${f.columns.join(", ")}) ON DELETE ${f.onDelete}; ${f.enforcement}`);
  for (const o of r.ormReferencedBy.filter((x) => !x.withForeignKey)) lines.push(`  <- ${o.from}(${o.fields.join(", ")}): ORM relation "${o.name}" only, no database constraint`);
  lines.push(`operations reading (${r.reads.length}):`);
  for (const a of r.reads) lines.push(`  ${a.operation} [${a.status}] ${via(a)}`);
  lines.push(`operations writing (${r.writes.length}):`);
  for (const a of r.writes) lines.push(`  ${a.operation} [${a.status}] ${a.effects.join(",") || "effect not recorded"}: ${via(a)}`);
  lines.push("deleting one row of this table: STATIC PREDICTION from declared foreign keys, not observed behaviour (a run confirms or contradicts it):");
  if (!r.cascade.length) lines.push("  no declared foreign key references this table: by declaration, the delete affects no other table");
  const walk = (steps: CascadeStep[], depth: number) => {
    const indent = `  ${"  ".repeat(depth)}${depth ? "then " : ""}`;
    for (const s of steps) {
      lines.push(`${indent}${s.table} rows whose (${s.columns.join(", ")}) reference it ${ACTION[s.action] ?? `(ON DELETE ${s.action})`}  [${s.enforcement}]${s.cycle ? "  (cycle: already on this path)" : ""}`);
      if (s.enforced === "not-enforced" && /restrict|no action/.test(s.action)) lines.push(`  ${"  ".repeat(depth + 1)}the database does not enforce this key: it would not refuse the delete; those rows would be left referencing a missing row unless the application handles them`);
      if (s.then?.length) walk(s.then, depth + 1);
    }
  };
  walk(r.cascade, 0);
  const ormOnly = r.ormReferencedBy.filter((o) => !o.withForeignKey);
  if (ormOnly.length) lines.push(`  ORM relations (${ormOnly.map((o) => o.from).join(", ")}) with no foreign key declare no database action; anything they do is the application's or the ORM's`);
  lines.push("operations that can delete rows of this table:");
  for (const a of r.deleters.direct) lines.push(`  ${a.operation} [${a.status}] deletes directly: ${via({ ...a, via: a.via.filter((v) => v.effect === "delete") })}`);
  for (const a of r.deleters.effectNotRecorded) lines.push(`  ${a.operation} [${a.status}] writes it; whether it deletes is not recorded`);
  for (const c of r.deleters.byCascade) lines.push(`  ${c.operation} deletes ${c.deletes}, which by declared cascade (${c.path.join(" -> ")}) deletes rows here [${c.enforcement.join(", ")}] (prediction)`);
  for (const d of r.deleters.dataAccess) lines.push(`  ${d.node}: ${d.operations.length} operation(s) reach DELETE statements in it (${d.operations.slice(0, 8).join(", ")}${d.operations.length > 8 ? ", …" : ""}). ${d.note}`);
  if (!r.deleters.direct.length && !r.deleters.effectNotRecorded.length && !r.deleters.byCascade.length && !r.deleters.dataAccess.length) lines.push("  none found by static reading");
  if (r.unknowns.length) {
    lines.push("unknown:");
    for (const u of r.unknowns) lines.push(`  ${u}`);
  }
  lines.push("structure only: no ownership is derived from foreign keys or column names");
  return lines;
}
