/**
 * Questions the graph answers from its own records, without re-reading the application.
 */
import { createHash } from "node:crypto";
import { readRepositoryFile } from "@appport/assessment";
import { layerOf, type CapabilityGraph, type EdgeLayer, type Finding, type Producer, type GraphEdge, type GraphEvidence, type GraphNode, type RejectedFinding, type Status } from "./model.js";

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
    layers: { capability: graph.edges.filter((e) => (e.layer ?? layerOf(e.kind)) === "capability").length, "call-graph": graph.edges.filter((e) => (e.layer ?? layerOf(e.kind)) === "call-graph").length }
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
    edges: { capability: keyed(layer(before, "capability"), layer(after, "capability")), "call-graph": keyed(layer(before, "call-graph"), layer(after, "call-graph")) },
    findings: {
      new: [...acceptedAfter].filter((id) => !acceptedBefore.has(id)).sort(),
      carried: [...acceptedAfter].filter((id) => acceptedBefore.has(id)).sort(),
      stale: after.findings.stale.filter((s) => acceptedBefore.has(s.id)),
      dropped: [...acceptedBefore].filter((id) => !acceptedAfter.has(id) && !staleIds.has(id)).sort(),
      contradictory: [...(after.findings.contradictory ?? [])].sort()
    },
    unknowns: { opened: [...ua].filter((k) => !ub.has(k)).sort(), closed: [...ub].filter((k) => !ua.has(k)).sort() }
  };
}

const at = (e: GraphEvidence) => (e.location ? ` @ ${e.location.path}:${e.location.startLine}` : "");

/** `explain` as text: capability relationships in full, call-graph evidence counted and sampled. */
export function explainLines(x: Explanation): string[] {
  const lines = [`${x.node.id}  [${x.node.status}]  ${x.node.label}`];
  for (const [k, v] of Object.entries(x.node.attributes)) lines.push(`  ${k}: ${JSON.stringify(v)}`);
  lines.push(`why it exists:`);
  for (const e of x.evidence) lines.push(`  [${e.status}] ${e.statement}${at(e)}`);
  for (const [title, list, arrow] of [["relationships", x.outgoing, "->"], ["referenced by", x.incoming, "<-"]] as const) {
    const capability = list.filter((r) => (r.edge.layer ?? layerOf(r.edge.kind)) === "capability");
    const calls = list.filter((r) => (r.edge.layer ?? layerOf(r.edge.kind)) === "call-graph");
    if (capability.length) lines.push(`${title}:`);
    for (const r of capability) {
      lines.push(`  ${r.edge.kind} ${arrow} ${r.node.id}  [${r.edge.status}]${Object.keys(r.edge.attributes).length ? " " + JSON.stringify(r.edge.attributes) : ""}`);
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
  for (const l of ["capability", "call-graph"] as const) {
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
