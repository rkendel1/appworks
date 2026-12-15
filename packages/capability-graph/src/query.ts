/**
 * Questions the graph answers from its own records, without re-reading the application.
 */
import { createHash } from "node:crypto";
import { readRepositoryFile } from "@appport/assessment";
import type { CapabilityGraph, GraphEdge, GraphEvidence, GraphNode, Status } from "./model.js";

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
  findings: { accepted: number; rejected: number; carried: number; stale: number };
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
    findings: { accepted: graph.findings.accepted.length, rejected: graph.findings.rejected.length, carried: graph.findings.carried.length, stale: graph.findings.stale.length }
  };
}
