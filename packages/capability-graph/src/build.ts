/**
 * Builds `appworks.capability-graph/1` deterministically from:
 *  - one assessment (static facts and inferences, with their evidence),
 *  - any extractions of that revision (contracts, adapters, publications and behaviors verified against the real application),
 *  - citation-checked findings (an agent's or a person's), which can add relationships, classifications and questions but
 *    never upgrade a deterministic fact and never overwrite one: a disagreement is recorded as `contradictory`.
 *
 * Reads the pinned checkout only to check the revision, check citations and digest cited files. Writes nothing.
 */
import { createHash } from "node:crypto";
import { claimProblems, resolveCitation, type GraphView } from "./paths.js";
import { addDataModel } from "./data.js";
import { traceScope, traceValue, type FilterSource, type TraceScope } from "./filters.js";
import { executedFunctions, intact, runtimeProvenance, runtimeProvenanceProblem, RUNTIME_EVIDENCE_FORMAT, type RuntimeEvidence } from "./runtime.js";
import { digestOf } from "@appport/protocol";
import { assessRepositoryWithCallSites, gitIdentity, sourceTree, type SourceTree, readRepositoryFile, DATA_MODEL_FORMAT, type ApplicationAssessment, type Candidate, type DataModel, type DeclaredFunction, type Evidence, type ResolvedCallSite, type TsProgram, type UnresolvedCallSite, type QueryShape, type FilterCondition, drizzleFilter, tokenize, goSqlStatements, GO_PROGRAM_FORMAT, goProgramSourceChanges, type GoEffect, type GoEntry, type GoOrigin, type GoProgram } from "@appport/assessment";
import type { CapabilityExtraction, VerificationRecord } from "@appport/extraction";
import {
  EDGE_KINDS,
  FINDINGS_FORMAT,
  NODE_KINDS,
  GRAPH_FORMAT,
  TOOL_NAME,
  TOOL_VERSION,
  type CapabilityGraph,
  type Citation,
  type CitationResolution,
  type EdgeKind,
  type Finding,
  type FindingsDocument,
  type FindingReview,
  type Producer,
  layerOf,
  type GraphEdge,
  type GraphEvidence,
  type GraphNode,
  type NodeKind,
  type RejectedFinding,
  type Status
} from "./model.js";

export class GraphError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message);
  }
}

/** Every call site in reached functions, located by re-running the assessment's scanner (`locateCallSites`). */
export interface CallSites {
  /** The digest of the assessment they were located for. */
  assessment: string;
  unresolved: UnresolvedCallSite[];
  resolved: ResolvedCallSite[];
  /** Every declared function, reached or not, so a citation in one no operation reaches is placed in it. */
  functions: DeclaredFunction[];
}

export interface BuildInput {
  assessment: ApplicationAssessment;
  extractions?: CapabilityExtraction[];
  findings?: FindingsDocument[];
  /** The checkout at the assessment's revision. */
  repo: string;
  /** The graph this one supersedes: its accepted findings are re-validated here, never copied blindly. */
  previous?: CapabilityGraph;
  /** People's judgements of findings: a rejected finding stays out of this graph, with the reviewer's reason. */
  reviews?: FindingReview[];
  /**
   * The located unresolved call sites behind the assessment's `unknown.calls` counts (`assessRepositoryWithCallSites`),
   * for the assessment with this digest. Without them a cited function no resolved path reaches is `uncertain`, never
   * `unreached`, for an operation with unresolved calls: the graph cannot tell whether one of them reaches it.
   */
  callSites?: CallSites;
  /** Approved test runs at this revision (`appworks.runtime-evidence/1`): what executed, and whether the tests passed. */
  runtime?: RuntimeEvidence[];
  /**
   * A TypeScript program read at this revision (`analyzeTypeScript`): its functions, calls, tables, NestJS guards and the
   * tests that request a route. Gives the operations of a route assessment (scanner 2) a call graph.
   */
  program?: TsProgram;
  /**
   * The data model read at this revision (`analyzeDataModel`, `appworks.data-model/1`): tables with their declared
   * structure, foreign keys with their enforcement, ORM relations, and the engines the schemas and connections show.
   */
  dataModel?: DataModel;
  /**
   * The Go behavior analysis at this revision (`tools/go-program`, `appworks.go-program/1`), of a module whose root is the
   * checkout's root. Joined to the operations whose handler is one of its entries: the values of a Go statement's
   * placeholders where its arguments are positional, the call paths, executors, guards and asynchronous context of each
   * statement, and the operation's other effects. Every file it read must be unchanged in the checkout.
   */
  goProgram?: GoProgram;
  createdAt?: string;
}

/** Strength used only to summarize several supports of one node or edge; every support stays listed. */
const RANK: Record<Status, number> = { contradictory: 7, tested: 6, dynamic: 5, observed: 4, inferred: 3, agent: 2, unknown: 1 };
const strongest = (statuses: Status[]): Status =>
  statuses.includes("contradictory") ? "contradictory" : statuses.reduce<Status>((a, b) => (RANK[b] > RANK[a] ? b : a), "unknown");

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const byId = <T extends { id: string }>(a: T, b: T) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** Which recorded behaviors support which relationship of an extracted capability. */
const BEHAVIOR_EDGE: Array<{ prefix: string; edge: "realized-as" | "conforms-to" | "published-as" | "guarded-by" }> = [
  { prefix: "integration.real-operation", edge: "realized-as" },
  { prefix: "integration.source-revision", edge: "realized-as" },
  { prefix: "integration.fulfillment-claim", edge: "published-as" },
  { prefix: "integration.discoverable", edge: "published-as" },
  { prefix: "integration.declaration-fails-closed", edge: "published-as" },
  { prefix: "contract.", edge: "conforms-to" },
  { prefix: "errors.", edge: "conforms-to" },
  { prefix: "authorization.", edge: "guarded-by" }
];

const recordStatus = (records: VerificationRecord[]): Status => {
  if (records.length === 0) return "unknown";
  if (records.some((r) => r.status === "failed")) return "contradictory";
  if (records.every((r) => r.status === "passed" && r.against === "real-application")) return "tested";
  return "unknown";
};

class Builder {
  readonly nodes = new Map<string, GraphNode>();
  readonly edges = new Map<string, GraphEdge>();
  readonly evidence = new Map<string, GraphEvidence>();
  readonly unknowns: CapabilityGraph["unknowns"] = [];
  readonly citations = new Map<string, CitationResolution[]>();
  private viewed?: GraphView;
  /** The graph as built so far, for path questions: fixed once findings start being applied. */
  view(): GraphView {
    return (this.viewed ??= { nodes: [...this.nodes.values()], edges: [...this.edges.values()], application: { revision: this.assessment.target.revision } });
  }
  /** Findings the deterministic evidence, or another finding, contradicts. */
  readonly contradicted = new Set<string>();
  private readonly assessmentEvidence: Map<string, Evidence>;

  constructor(readonly assessment: ApplicationAssessment) {
    this.assessmentEvidence = new Map(assessment.evidence.map((e) => [e.id, e]));
  }

  /** Brings an assessment record and everything it was derived from into the graph's evidence table. */
  cite(id: string): string {
    if (this.evidence.has(id)) return id;
    const e = this.assessmentEvidence.get(id);
    if (!e) throw new GraphError("EVIDENCE_MISSING", `assessment evidence ${id} is referenced but not present`);
    this.evidence.set(id, { id, status: e.class, kind: e.kind, statement: e.observation, ...(e.location ? { location: e.location } : {}), ...(e.subject ? { subject: e.subject } : {}), ...(e.basis ? { basis: [...e.basis].sort() } : {}), source: "assessment" });
    for (const b of e.basis ?? []) this.cite(b);
    return id;
  }

  allAssessmentEvidence(): Evidence[] {
    return [...this.assessmentEvidence.values()];
  }

  addEvidence(record: GraphEvidence): string {
    this.evidence.set(record.id, record);
    return record.id;
  }

  statusOf(refs: string[]): Status {
    return strongest(refs.map((r) => this.evidence.get(r)?.status ?? "unknown"));
  }

  node(kind: NodeKind, key: string, label: string, refs: string[], attributes: Record<string, unknown> = {}): GraphNode {
    const id = `${kind}:${key}`;
    const existing = this.nodes.get(id);
    if (existing) {
      existing.evidence = [...new Set([...existing.evidence, ...refs])].sort();
      existing.status = this.statusOf(existing.evidence);
      Object.assign(existing.attributes, attributes);
      return existing;
    }
    const node: GraphNode = { id, kind, label, status: this.statusOf(refs), evidence: [...new Set(refs)].sort(), attributes };
    this.nodes.set(id, node);
    return node;
  }

  edge(kind: EdgeKind, from: string, to: string, refs: string[], attributes: Record<string, unknown> = {}, status?: Status): GraphEdge {
    const id = `${kind}:${from}->${to}`;
    const existing = this.edges.get(id);
    if (existing) {
      existing.evidence = [...new Set([...existing.evidence, ...refs])].sort();
      existing.status = status ? strongest([existing.status, status]) : this.statusOf(existing.evidence);
      Object.assign(existing.attributes, attributes);
      return existing;
    }
    const edge: GraphEdge = { id, kind, layer: layerOf(kind), from, to, status: status ?? this.statusOf(refs), evidence: [...new Set(refs)].sort(), attributes };
    this.edges.set(id, edge);
    return edge;
  }

  /** go.function evidence by `path#name`, to give function nodes their declaration. */
  private declarations?: Map<string, string[]>;
  declarationOf(symbol: string, path: string): string[] {
    if (!this.declarations) {
      this.declarations = new Map();
      for (const e of this.assessment.evidence)
        if (e.kind === "go.function" && e.location && e.subject) {
          const key = `${e.location.path}#${e.subject}`;
          this.declarations.set(key, [...(this.declarations.get(key) ?? []), e.id]);
        }
    }
    const name = symbol.split(/[:.]/).pop() ?? symbol;
    const found = this.declarations.get(`${path}#${name}`) ?? [];
    return found.length === 1 ? found.map((id) => this.cite(id)) : []; // an ambiguous declaration is not evidence of this one
  }
}

/** What a SQL statement keyword or a query chain does to rows: `delete`, `insert`, `update`, `read`, or `unknown`. */
export function effectOfStatement(statement: string): string {
  const s = statement.toLowerCase();
  return /^(delete|del|truncate)$/.test(s) ? "delete" : /^(insert|upsert|replace)$/.test(s) ? "insert" : /^(update|merge|increment|decrement)$/.test(s) ? "update" : /^(select|with|first|pluck)$/.test(s) ? "read" : "unknown";
}
const effectOfChain = (operation: string, methods: string[]): string => {
  for (const kind of ["delete", "insert", "update"]) if (methods.some((m) => effectOfStatement(m) === kind)) return kind;
  return operation === "read" ? "read" : "unknown";
};

function addOperation(b: Builder, app: string, c: Candidate): void {
  const entryRefs = c.entryPoints.flatMap((e) => e.evidence).map((id) => b.cite(id));
  const reach = c.readiness.criteria.find((r) => r.criterion === "reachability-complete");
  const op = b.node("operation", c.id.replace(/^cand-/, ""), c.name, entryRefs, {
    description: c.description,
    entryPoints: c.entryPoints.map((e) => ({ kind: e.kind, subject: e.subject })),
    readiness: c.readiness.class,
    linkConfidence: c.confidence,
    effect: c.exposure.effectBasis.effect,
    reachabilityComplete: reach?.satisfied ?? false,
    unresolvedCalls: c.dependencies.unresolvedCalls,
    truncated: c.dependencies.truncated,
    proposedCapability: c.exposure.capability?.name ?? null,
    // The request as declared (a proto message's fields): what a caller may send, not what the operation reads.
    ...(c.inputs?.resolved && c.inputs.fields.length ? { inputs: { message: c.inputs.message, fields: c.inputs.fields.map((f) => ({ name: f.name, ...(f.jsonName && f.jsonName !== f.name ? { jsonName: f.jsonName } : {}), type: f.type, ...(f.behaviors?.length ? { behaviors: f.behaviors } : {}) })) } } : {})
  });
  b.edge("exposes", app, op.id, entryRefs);

  if (c.implementation) {
    const fn = b.node("function", c.implementation.symbol, c.implementation.symbol, [...c.implementation.evidence.map((id) => b.cite(id))], { path: c.implementation.location.path, location: c.implementation.location });
    b.edge("reaches", op.id, fn.id, c.implementation.evidence.map((id) => b.cite(id)), { depth: 0, role: "handler", link: c.implementation.link });
  }
  for (const f of c.dependencies.reachableFunctions) {
    const declared = b.declarationOf(f.symbol, f.path);
    // Without a unique declaration, the node rests on the link that resolved the call to it.
    const fn = b.node("function", f.symbol, f.symbol, declared.length ? declared : f.evidence.map((id) => b.cite(id)), { path: f.path });
    b.edge("reaches", op.id, fn.id, f.evidence.map((id) => b.cite(id)), { depth: f.depth });
  }
  for (const p of c.dependencies.externalPackages) {
    const pkg = b.node("package", p.importPath, p.importPath, p.evidence.map((id) => b.cite(id)), {});
    b.edge("depends-on", op.id, pkg.id, p.evidence.map((id) => b.cite(id)));
  }
  for (const p of c.sideEffects.persistence) {
    for (const id of p.evidence) {
      const e = b.evidence.get(b.cite(id))!;
      const path = e.location?.path ?? "unknown";
      const access = b.node("data-access", path, `SQL in ${path}`, [id], { tablesKnown: false });
      const edge = b.edge(p.operation === "write" ? "writes" : p.operation === "read" ? "reads" : "reads", op.id, access.id, [id], { statement: p.statement, ...(p.operation === "unknown" ? { operationKnown: false } : {}) });
      // Every statement kind the edge rests on (`statement` keeps the last one, as before): DELETE, INSERT, SELECT, …
      edge.attributes.effects = [...new Set([...((edge.attributes.effects as string[] | undefined) ?? []), effectOfStatement(p.statement)])].sort();
    }
  }
  for (const id of [...c.authorization.denials, ...c.authorization.policyReferences]) {
    const e = b.evidence.get(b.cite(id))!;
    const where = e.location ? `${e.location.path}:${e.location.startLine}` : id;
    const policy = c.authorization.policyReferences.includes(id);
    const auth = b.node("authority", `${policy ? "policy" : "denial"}:${where}`, policy ? `policy reference at ${where}` : `${e.subject ?? "denial"} at ${where}`, [id], { form: policy ? "policy-reference" : "denial-site", code: e.subject });
    b.edge("guarded-by", op.id, auth.id, [id]);
  }
  for (const t of c.tests) {
    const test = b.node("test", `${t.path}#${t.symbol}`, t.symbol, t.evidence.map((id) => b.cite(id)), { path: t.path });
    b.edge("covered-by", op.id, test.id, t.evidence.map((id) => b.cite(id)));
  }
  for (const u of c.unknowns) b.unknowns.push({ subject: op.id, evidence: b.cite(u) });
}

/**
 * Block nesting of a Go call site inside its function: whether the call sits inside a branch, loop, switch or closure
 * (it may not run on every call of the function). Counts block braces only: a composite literal's braces, strings,
 * raw strings and comments are skipped.
 */
export function goNested(lines: string[], declLine: number, callLine: number): boolean {
  const stack: Array<"block" | "literal" | "body"> = [];
  let raw = false;
  for (let n = declLine; n <= callLine && n <= lines.length; n++) {
    let line = lines[n - 1]!;
    if (n === callLine) return stack.filter((t) => t === "block").length > 0 || (stack.length > 0 && stack[0] !== "body");
    let out = "";
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]!;
      if (raw) {
        if (ch === "`") raw = false;
        continue;
      }
      if (ch === "`") raw = true;
      else if (ch === '"' || ch === "'") {
        for (i++; i < line.length && line[i] !== ch; i++) if (line[i] === "\\") i++;
      } else if (ch === "/" && line[i + 1] === "/") break;
      else out += ch;
    }
    line = out;
    for (let i = 0; i < line.length; i++) {
      if (line[i] === "{") {
        const before = line.slice(0, i).trim();
        const kind = stack.length === 0 ? "body" : /^(}\s*)?(if|for|switch|select|else|go|defer)\b/.test(before) || /^}\s*else\b/.test(before) || /\bfunc\b[^{]*$/.test(before) ? "block" : "literal";
        stack.push(kind);
      } else if (line[i] === "}") stack.pop();
    }
  }
  return false;
}

/**
 * The resolved call graph, function to function, from the assessment's call links: one `calls` edge per caller and
 * callee, with every call site (direct or interface dispatch, nested or not). Each function node gets its declared
 * range and its unresolved call sites. Nothing here says a call executes for a request.
 */
function addCallGraph(b: Builder, repo: string, callSites?: CallSites): void {
  const files = new Map<string, string[]>();
  const source = (path: string) => {
    if (!files.has(path)) {
      try {
        files.set(path, readRepositoryFile(repo, path).split("\n"));
      } catch {
        files.set(path, []);
      }
    }
    return files.get(path)!;
  };
  // Functions no operation reaches: declared, observed, and on no operation's path.
  for (const f of callSites?.functions ?? []) {
    if (b.nodes.has(`function:${f.symbol}`)) continue;
    const ref = b.addEvidence({
      id: `declaration:${createHash("sha256").update(`${f.path}\0${f.startLine}\0${f.symbol}`).digest("hex").slice(0, 16)}`,
      status: "observed",
      kind: "go.function",
      statement: `${f.symbol} is declared`,
      location: { path: f.path, startLine: f.startLine, endLine: f.endLine },
      subject: f.symbol,
      source: "assessment-call-sites"
    });
    b.node("function", f.symbol, f.symbol, [ref], { path: f.path, location: { path: f.path, startLine: f.startLine, endLine: f.endLine }, reachedByAnOperation: false });
  }
  const byFile = new Map<string, Array<{ id: string; startLine: number; endLine: number }>>();
  for (const n of b.nodes.values()) {
    if (n.kind !== "function") continue;
    const decl = n.evidence.map((r) => b.evidence.get(r)).find((e) => e?.kind === "go.function" && e.location);
    const loc = (n.attributes.location as { path: string; startLine: number; endLine: number } | undefined) ?? (decl?.location ? { path: decl.location.path, startLine: decl.location.startLine, endLine: decl.location.endLine } : undefined);
    if (!loc) continue;
    n.attributes.range = { startLine: loc.startLine, endLine: loc.endLine };
    byFile.set(loc.path, [...(byFile.get(loc.path) ?? []), { id: n.id, startLine: loc.startLine, endLine: loc.endLine }]);
  }
  const enclosing = (path: string, line: number) => (byFile.get(path) ?? []).filter((f) => f.startLine <= line && line <= f.endLine).sort((x, y) => x.endLine - x.startLine - (y.endLine - y.startLine))[0];
  const all = b.allAssessmentEvidence();
  const byId = new Map(all.map((e) => [e.id, e]));
  const sites = new Map<string, { from: string; to: string; refs: string[]; sites: Array<{ line: number; path: string; dispatch: "direct" | "interface"; nested: boolean }> }>();
  for (const e of all) {
    if ((e.kind !== "link.call" && e.kind !== "link.interface-call") || !e.subject || !e.basis?.length) continue;
    const call = byId.get(e.basis[0]!);
    if (!call?.location) continue;
    const to = `function:${e.subject}`;
    const caller = enclosing(call.location.path, call.location.startLine);
    if (!caller || !b.nodes.has(to)) continue;
    const key = `${caller.id}->${to}`;
    const entry = sites.get(key) ?? { from: caller.id, to, refs: [], sites: [] };
    entry.refs.push(e.id);
    const dispatch = e.kind === "link.interface-call" ? "interface" : "direct";
    if (!entry.sites.some((s) => s.line === call.location!.startLine && s.path === call.location!.path && s.dispatch === dispatch))
      entry.sites.push({ line: call.location.startLine, path: call.location.path, dispatch, nested: goNested(source(call.location.path), caller.startLine, call.location.startLine) });
    sites.set(key, entry);
  }
  // Every resolved site, when located: the artifact's links hold only the first route to each callee per operation.
  for (const site of callSites?.resolved ?? []) {
    const from = `function:${site.caller}`;
    if (!b.nodes.has(from)) continue;
    const caller = enclosing(site.path, site.line);
    const nested = caller ? goNested(source(site.path), caller.startLine, site.line) : false;
    for (const target of site.targets) {
      const to = `function:${target}`;
      if (!b.nodes.has(to)) continue;
      const key = `${from}->${to}`;
      const entry = sites.get(key) ?? { from, to, refs: [], sites: [] };
      if (entry.sites.some((s) => s.line === site.line && s.path === site.path && s.dispatch === site.via)) continue;
      entry.refs.push(
        b.addEvidence({
          id: `callsite:${createHash("sha256").update(`${site.path}\0${site.line}\0${site.callee}\0${target}`).digest("hex").slice(0, 16)}`,
          status: "inferred",
          kind: site.via === "interface" ? "call-site.interface" : "call-site",
          statement: site.via === "interface" ? `${site.caller} calls ${site.callee}, an interface call that may dispatch to ${target}` : `${site.caller} calls ${site.callee}, which resolves to ${target}`,
          location: { path: site.path, startLine: site.line, endLine: site.line },
          subject: target,
          source: "assessment-call-sites"
        })
      );
      entry.sites.push({ line: site.line, path: site.path, dispatch: site.via, nested });
      sites.set(key, entry);
    }
  }
  for (const s of [...sites.values()].sort((x, y) => (x.from + x.to < y.from + y.to ? -1 : 1)))
    b.edge("calls", s.from, s.to, s.refs.map((id) => (id.startsWith("callsite:") ? id : b.cite(id))), { sites: s.sites.sort((x, y) => x.line - y.line || (x.dispatch < y.dispatch ? -1 : 1)) });
  // Call sites the resolver could not resolve: where the static call graph stops knowing. Only located sites for this
  // very assessment are used; an operation's count without them leaves every unreached citation uncertain.
  if (!callSites) return;
  const unresolved = new Map<string, Array<{ line: number; callee: string }>>();
  for (const site of callSites.unresolved) {
    const id = `function:${site.caller}`;
    if (!b.nodes.has(id)) continue;
    unresolved.set(id, [...(unresolved.get(id) ?? []), { line: site.line, callee: site.callee }]);
  }
  for (const [id, list] of unresolved) b.nodes.get(id)!.attributes.unresolvedCallSites = list.sort((x, y) => x.line - y.line || (x.callee < y.callee ? -1 : 1));
  for (const n of b.nodes.values()) if (n.kind === "operation") n.attributes.unresolvedCallSitesLocated = true;
}

const short = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);

/**
 * The rows each Go SQL statement an operation reaches touches. Each statement literal the assessment cites as
 * persistence evidence is rebuilt around its literal (concatenations, `fmt.Sprintf`, a WHERE slice's fragments; see
 * go-sql) and read for its table, filter, joins and set columns. A statement whose table is named gets a `reads` or
 * `writes` edge from the operation to that table, with a `via` entry per statement: the function, its depth from the
 * handler, the effect, the filter as written. Values are not followed across Go calls: a placeholder's source is its
 * argument expression, kept as unresolved. Statements whose table is a hole stay only on the per-file data-access edge.
 */
function addGoStatements(b: Builder, repo: string, assessment: ApplicationAssessment, program?: GoProgram): void {
  const read = new Map<string, ReturnType<typeof goSqlStatements>>();
  const accessOf = new Map<string, Array<Record<string, unknown>>>();
  const entries = new Map((program?.entries ?? []).map((e) => [e.function, e]));
  for (const c of assessment.candidates) {
    const op = `operation:${c.id.replace(/^cand-/, "")}`;
    if (!b.nodes.has(op)) continue;
    const entry = c.implementation ? entries.get(`function:${c.implementation.symbol}`) : undefined;
    if (entry && program) addGoBehavior(b, op, entry, program);
    const depthOf = new Map<string, number>(c.dependencies.reachableFunctions.map((f) => [f.symbol, f.depth]));
    if (c.implementation) depthOf.set(c.implementation.symbol, 0);
    for (const p of c.sideEffects.persistence) {
      for (const id of p.evidence) {
        const e = b.evidence.get(b.cite(id));
        const path = e?.location?.path;
        if (!path || !path.endsWith(".go")) continue;
        if (!read.has(path)) {
          let text = "";
          try {
            text = readRepositoryFile(repo, path);
          } catch {
            /* unreadable: no statements */
          }
          read.set(path, text ? goSqlStatements(text) : []);
        }
        const found = read.get(path)!.find((x) => x.line === e!.location!.startLine);
        if (!found?.statement.table) continue;
        const st = found.statement;
        const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : ".";
        const symbol = `${dir}:${found.function}`;
        const effect = st.kind === "select" ? "read" : st.kind;
        const table = st.table;
        if (!table) continue;
        // That the operation touches the table is inferred: the literal is observed, the reach to it and the reading are not.
        const ref = b.addEvidence({ id: `table:${short(`${path}\0${found.line}\0${table}`)}`, status: "inferred", kind: "go.table-access", statement: `${found.function} ${st.kind === "select" ? "reads" : st.kind === "insert" ? "inserts into" : st.kind === "update" ? "updates" : "deletes from"} ${table}: ${st.text.replace(/\s+/g, " ").slice(0, 300)}`, location: { path, startLine: found.line, endLine: found.endLine }, subject: table, source: "go-sql", basis: [b.cite(id)] });
        b.node("data", `table:${table}`, table, [ref], {});
        const edge = b.edge(st.kind === "select" ? "reads" : "writes", op, `data:table:${table}`, [ref], {});
        const calls = entry ? goCallsOf(entry, path, `function:${symbol}`, found.line, found.endLine) : [];
        // Positional only when every call string's statement is this one literal: then placeholder i is argument i.
        const positional = calls.length > 0 && calls.every((f) => f.args?.length && f.statement?.length === 1 && f.statement[0]!.kind === "constant");
        const untraced = (cnd: FilterCondition) => [{ kind: "unresolved" as const, expression: cnd.value!.argument ?? cnd.value!.expression, through: [`${found.function}: ${cnd.value!.argument ?? cnd.value!.expression}`, entry ? (calls.length ? "the statement's arguments are a set built at run time (a spread): which one binds this placeholder is not established" : "the Go analysis has no call for this statement on the operation's paths") : cnd.value!.kind === "placeholder" && !cnd.value!.argument ? "the call passes its arguments as a spread" : "Go values are not traced across calls"] }];
        const traced = (cnd: FilterCondition): FilterSource[] => {
          const i = cnd.value?.kind === "placeholder" ? cnd.value.index : undefined;
          if (!positional || !i) return untraced(cnd);
          const out = goSources(calls.flatMap((f) => f.args?.[i - 1] ?? []));
          return out.length ? out : untraced(cnd);
        };
        const goCond = (cnd: FilterCondition) => ({ ...cnd, ...(cnd.value ? { value: { ...cnd.value, ...(cnd.value.kind === "placeholder" || cnd.value.kind === "expression" ? { sources: cnd.value.kind === "placeholder" ? traced(cnd) : untraced(cnd) } : {}) } } : {}) });
        const f = st.filter;
        const filter = st.kind === "insert" ? undefined : f.status === "read" ? { status: "read", all: f.all.map(goCond), ...(f.any ? { any: f.any.map((or) => or.map((alt) => alt.map(goCond))) } : {}), unresolved: f.unresolved } : f;
        const list = accessOf.get(edge.id) ?? [];
        if (!list.some((x) => x.path === path && x.line === found.line)) list.push({ function: symbol, depth: depthOf.get(symbol) ?? null, effect, path, line: found.line, statement: st.text, ...(st.method ? { method: st.method } : {}), ...(filter ? { filter } : {}), ...(st.joins ? { joins: st.joins } : {}), ...(st.sets ? { sets: st.sets } : {}), ...(st.notes ? { notes: st.notes } : {}), ...(st.transaction ? { transaction: st.transaction } : {}), ...(calls.length ? { go: goAccess(calls, positional) } : entry ? { go: { reached: false, note: "the Go analysis has no call of this statement on the operation's call strings: a branch decided on the way (behavior.decided), a limit (behavior.notFollowed), or an unresolved call may account for it", status: "inferred" } } : {}) });
        accessOf.set(edge.id, list);
      }
    }
  }
  for (const [id, list] of accessOf) {
    const edge = b.edges.get(id)!;
    const via = list.sort((x, y) => ((x.depth as number | null) ?? 99) - ((y.depth as number | null) ?? 99) || (String(x.path) < String(y.path) ? -1 : String(x.path) > String(y.path) ? 1 : 0) || (x.line as number) - (y.line as number));
    edge.attributes.effects = [...new Set(via.map((v) => v.effect as string))].sort();
    edge.attributes.via = via;
  }
}

/** The analyzer's calls of a statement: in its file and function, the first call at or after the literal's line. */
function goCallsOf(entry: GoEntry, path: string, fn: string, line: number, endLine: number): GoEffect[] {
  const lineOf = (at: string) => Number(at.slice(at.lastIndexOf(":") + 1));
  const here = (entry.effects ?? []).filter((f) => f.kind === "sql" && f.function === fn && f.at.startsWith(`${path}:`) && lineOf(f.at) >= line && lineOf(f.at) <= endLine + 20);
  if (!here.length) return [];
  const first = Math.min(...here.map((f) => lineOf(f.at)));
  return here.filter((f) => lineOf(f.at) === first);
}

/** A Go origin as a filter source: principal, input, literal, generated, database (with the key it was read by), or unresolved. */
function goSources(origins: GoOrigin[]): FilterSource[] {
  const one = (o: GoOrigin): FilterSource => {
    const base = { expression: o.detail, through: o.through ?? [], ...(o.conditional ? { conditional: true } : {}), ...(o.at ? { at: o.at } : {}) };
    switch (o.kind) {
      case "principal":
        return { ...base, kind: "principal", rule: "a context key read with ctx.Value and set with context.WithValue in the module, named for a user (go-program)" };
      case "input":
        return { ...base, kind: "input", rule: "a field of the entry's request parameter (go-program)" };
      case "constant":
        return { ...base, kind: "literal" };
      case "generated":
        return { ...base, kind: "generated" };
      case "database":
        return { ...base, kind: "database", ...(o.key?.length ? { from: goSources(o.key) } : {}) };
      default:
        return { ...base, kind: "unresolved", expression: `${o.kind}: ${o.detail}` };
    }
  };
  const seen = new Set<string>();
  return origins.map(one).filter((x) => {
    const k = JSON.stringify([x.kind, x.expression, x.conditional ?? false]);
    return seen.has(k) ? false : (seen.add(k), true);
  });
}

const goPath = (f: GoEffect) => (f.path ?? []).map((p) => `${p.function.replace(/^function:/, "")}${p.candidates ? ` (one of ${p.candidates}, ${p.dispatch})` : ""}${p.async ? " [async]" : ""}`).join(" > ");
const goExecutor = (f: GoEffect) => (f.executor ? { kind: f.executor.kind, ...(f.executor.begin ? { begin: f.executor.begin } : {}), ...(f.executor.commit ? { commit: f.executor.commit } : {}), ...(f.executor.rollback ? { rollback: f.executor.rollback } : {}), ...(f.executor.deferredRollback ? { deferredRollback: true } : {}), ...(f.executor.detail ? { detail: f.executor.detail } : {}) } : { kind: "unknown" });

/**
 * What the Go analysis says about one statement on this operation: each call string's path, executor and asynchronous
 * context, the guards on every call string (an if whose other outcome returns before the statement), and the arguments'
 * sources when they are a set rather than positional. Inferred: read from the source, not run.
 */
function goAccess(calls: GoEffect[], positional: boolean): Record<string, unknown> {
  const uniq = <T>(xs: T[]) => [...new Map(xs.map((x) => [JSON.stringify(x), x])).values()];
  const guardKeys = calls.map((f) => new Set((f.guards ?? []).map((g) => g.at)));
  const guards = uniq(calls.flatMap((f) => f.guards ?? [])).filter((g, i, all) => all.findIndex((x) => x.at === g.at) === i).map((g) => ({
    at: g.at,
    function: g.function.replace(/^function:/, ""),
    text: g.text,
    exits: g.other ?? "returns",
    reachedWhen: g.taken ? "the condition holds" : "the condition does not hold",
    onEveryCallString: guardKeys.every((k) => k.has(g.at)),
    comparisons: (g.clauses ?? []).filter((c) => c.kind === "comparison" && c.operands?.length === 2).map((c) => c.operands!.map((o) => [...new Set((o ?? []).map((x) => x.kind))].sort().join("|")).join(" vs "))
  })).sort((x, y) => (x.at < y.at ? -1 : x.at > y.at ? 1 : 0));
  return {
    at: calls[0]!.at,
    callStrings: calls.length,
    paths: uniq(calls.map(goPath)).sort(),
    executors: uniq(calls.map(goExecutor)),
    ...(calls.some((f) => f.async) ? { async: uniq(calls.filter((f) => f.async).map((f) => f.async!)) } : {}),
    guards,
    ...(!positional && calls.some((f) => f.spread?.length) ? { spread: goSources(calls.flatMap((f) => f.spread ?? [])) } : {}),
    status: "inferred"
  };
}

/**
 * The operation's behavior from the Go analysis of its handler: every effect it can reach (statements, network,
 * filesystem, goroutines, channel sends) with how it is reached, the branches decided on the way, and what the analysis
 * did not follow. One evidence record cites the analysis; every item is inferred from the source, none observed.
 */
function addGoBehavior(b: Builder, op: string, entry: GoEntry, program: GoProgram): void {
  const ref = b.addEvidence({ id: `go-behavior:${short(`${program.digest}\0${entry.function}`)}`, status: "inferred", kind: "go.behavior", statement: `${entry.function.replace(/^function:/, "")}: ${(entry.effects ?? []).length} effect site(s) on its call strings, read by ${program.analyzer}`, location: { path: entry.at.slice(0, entry.at.lastIndexOf(":")), startLine: Number(entry.at.slice(entry.at.lastIndexOf(":") + 1)), endLine: Number(entry.at.slice(entry.at.lastIndexOf(":") + 1)) }, subject: entry.function, source: "go-program" });
  const byAt = new Map<string, GoEffect[]>();
  for (const f of entry.effects ?? []) byAt.set(`${f.kind}|${f.at}`, [...(byAt.get(`${f.kind}|${f.at}`) ?? []), f]);
  const effects = [...byAt.values()].map((fs) => {
    const f = fs[0]!;
    const text = (f.statement ?? []).filter((x) => x.kind === "constant").map((x) => x.detail).join(" … ").replace(/\s+/g, " ").trim();
    return {
      kind: f.kind,
      at: f.at,
      function: f.function.replace(/^function:/, ""),
      method: f.method,
      ...(text ? { statement: text.slice(0, 200) } : {}),
      ...(f.target ? { target: f.target } : {}),
      callStrings: fs.length,
      ambiguousDispatch: fs.some((x) => (x.path ?? []).some((p) => (p.candidates ?? 0) > 1)),
      ...(fs.some((x) => x.async) ? { async: [...new Set(fs.filter((x) => x.async).map((x) => `${x.async!.via} at ${x.async!.at}`))].sort() } : {}),
      ...(f.kind === "sql" ? { executors: [...new Set(fs.map((x) => x.executor?.kind ?? "unknown"))].sort() } : {}),
      ...(f.description ? { description: f.description } : {})
    };
  });
  const unresolved: Record<string, number> = {};
  for (const c of entry.calls ?? []) if (c.dispatch === "unresolved" || (c.dispatch === "external" && c.class && c.class !== "none-known" && c.class !== "logging")) unresolved[c.class ?? "unknown"] = (unresolved[c.class ?? "unknown"] ?? 0) + 1;
  b.nodes.get(op)!.attributes.behavior = {
    entry: entry.function.replace(/^function:/, ""),
    program: program.digest,
    status: "inferred",
    effects,
    decided: (entry.pruned ?? []).map((p) => ({ at: p.at, function: p.function.replace(/^function:/, ""), condition: p.condition.trim(), always: p.always })),
    notFollowed: entry.truncated ?? [],
    externalCallsWithEffectClass: unresolved,
    evidence: ref
  };
}

/**
 * A filter a caller builds and passes in (`findPage(and(eq(highlights.userId, userId), …))`), read as a Drizzle filter
 * expression with the program's table names, its values traced from the caller. Not read: anything but such an expression.
 */
function passedFilter(argument: string, caller: string, scope: TraceScope, tables: Record<string, string>): { filter?: unknown } {
  let tokens;
  try {
    tokens = tokenize(argument);
  } catch {
    return {};
  }
  const read = drizzleFilter(tokens, [0, tokens.length], { table: (n) => tables[n] });
  if (!read.all.length && !read.any.length) return {};
  const cond = (c: FilterCondition) => ({ ...c, ...(c.value ? { value: { ...c.value, ...(c.value.kind === "expression" ? { sources: traceValue(c.value.expression, caller, scope) } : {}) } } : {}) });
  return { filter: { status: "read", all: read.all.map(cond), ...(read.any.length ? { any: read.any.map((or) => or.map((alt) => alt.map(cond))) } : {}), unresolved: read.unresolved } };
}

/**
 * A query's shape for one operation: its filter with each value's sources traced through the operation's calls. An
 * insert has no filter. A part of the filter the reader did not read that is a parameter (a filter built by a caller and
 * passed in) keeps what the callers pass, as written.
 */
function shapeFor(shape: QueryShape, effect: string, fn: string, scope: TraceScope, tables: Record<string, string>): { filter?: unknown; joins?: unknown; sets?: unknown } {
  const cond = (c: FilterCondition) => ({ ...c, ...(c.value ? { value: { ...c.value, ...(c.value.kind === "expression" || c.value.kind === "placeholder" ? { sources: traceValue(c.value.argument ?? c.value.expression, fn, scope) } : {}) } } : {}) });
  let filter: unknown;
  if (effect !== "insert") {
    const f = shape.filter;
    if (f.status === "read") {
      const params = scope.params.get(fn) ?? [];
      const passedIn = f.unresolved.flatMap((u) => {
        const i = params.findIndex((p) => p.name === u.trim());
        if (i < 0) return [];
        return [{ part: u, callers: (scope.callers.get(fn) ?? []).map((c) => ({ function: c.caller.slice("function:".length), argument: c.args[i] ?? null, ...(c.args[i] ? passedFilter(c.args[i]!, c.caller, scope, tables) : {}) })) }];
      });
      filter = { status: "read", all: f.all.map(cond), ...(f.any ? { any: f.any.map((or) => or.map((alt) => alt.map(cond))) } : {}), unresolved: f.unresolved, ...(passedIn.length ? { passedIn } : {}) };
    } else filter = f;
  }
  return { ...(filter ? { filter } : {}), ...(shape.joins ? { joins: shape.joins } : {}), ...(shape.sets ? { sets: shape.sets } : {}), ...(shape.transaction ? { transaction: shape.transaction } : {}) };
}

/**
 * A TypeScript program's facts, for the operations whose handler it declares. Functions are declared (`observed`); calls,
 * reachability, the tables a reached function queries, and the tests that request a route are `inferred`: read from the
 * source by name and declared type, not run. A guard is `observed` as declared on the handler; that it decides correctly
 * is not established. An operation's reachability is a search over the resolved calls from its handler; its unresolved
 * calls are the located sites in the functions it reaches.
 */
function addProgram(b: Builder, program: TsProgram): void {
  const src = "ts-program";
  for (const f of program.functions) {
    const ref = b.addEvidence({ id: `declaration:${short(`${f.path}\0${f.startLine}\0${f.symbol}`)}`, status: "observed", kind: "ts.function", statement: `${f.symbol} is declared`, location: { path: f.path, startLine: f.startLine, endLine: f.endLine }, subject: f.symbol, source: src });
    const known = b.nodes.has(`function:${f.symbol}`);
    b.node("function", f.symbol, f.symbol, [ref], { path: f.path, location: { path: f.path, startLine: f.startLine, endLine: f.endLine }, range: { startLine: f.startLine, endLine: f.endLine }, ...(known ? {} : { reachedByAnOperation: false }) });
  }
  const out = new Map<string, Array<{ to: string; ref: string }>>();
  const edges = new Map<string, { from: string; to: string; refs: string[]; sites: Array<{ line: number; path: string; dispatch: "direct" | "interface"; nested: boolean }> }>();
  for (const site of program.resolved) {
    const from = `function:${site.caller}`;
    if (!b.nodes.has(from)) continue;
    for (const target of site.targets) {
      const to = `function:${target}`;
      if (!b.nodes.has(to)) continue;
      const ref = b.addEvidence({ id: `callsite:${short(`${site.path}\0${site.line}\0${site.callee}\0${target}`)}`, status: "inferred", kind: site.via === "interface" ? "call-site.interface" : "call-site", statement: site.via === "interface" ? `${site.caller} calls ${site.callee}, which may dispatch to ${target}` : `${site.caller} calls ${site.callee}, which resolves to ${target}`, location: { path: site.path, startLine: site.line, endLine: site.line }, subject: target, source: src });
      const key = `${from}->${to}`;
      const e = edges.get(key) ?? { from, to, refs: [], sites: [] };
      e.refs.push(ref);
      if (!e.sites.some((x) => x.line === site.line && x.path === site.path && x.dispatch === site.via)) e.sites.push({ line: site.line, path: site.path, dispatch: site.via, nested: site.nested });
      edges.set(key, e);
      out.set(from, [...(out.get(from) ?? []), { to, ref }]);
    }
  }
  for (const e of [...edges.values()].sort((x, y) => (x.from + x.to < y.from + y.to ? -1 : 1))) b.edge("calls", e.from, e.to, e.refs, { sites: e.sites.sort((x, y) => x.line - y.line || (x.dispatch < y.dispatch ? -1 : 1)) });
  const unresolvedBy = new Map<string, Array<{ line: number; callee: string }>>();
  for (const u of program.unresolved) {
    const id = `function:${u.caller}`;
    if (b.nodes.has(id)) unresolvedBy.set(id, [...(unresolvedBy.get(id) ?? []), { line: u.line, callee: u.callee }]);
  }
  for (const [id, list] of unresolvedBy) b.nodes.get(id)!.attributes.unresolvedCallSites = list.sort((x, y) => x.line - y.line || (x.callee < y.callee ? -1 : 1));
  const tablesBy = new Map<string, TsProgram["tables"]>();
  for (const t of program.tables) tablesBy.set(`function:${t.symbol}`, [...(tablesBy.get(`function:${t.symbol}`) ?? []), t]);
  const routeOf = new Map(program.routes.map((r) => [`function:${r.symbol}`, r]));
  // tRPC procedures are operations the assessment does not read: the program adds them (`origin: "program"`), unless an
  // operation of the assessment already has the same id or the same handler, which then gets the procedure's facts.
  const procedureOf = new Map<string, NonNullable<TsProgram["procedures"]>[number]>();
  const app = `application:${b.assessment.target.name}`;
  for (const p of [...(program.procedures ?? [])].sort((x, y) => (x.id < y.id ? -1 : 1))) {
    if (!p.handler || !b.nodes.has(`function:${p.handler}`)) continue;
    const handler = `function:${p.handler}`;
    procedureOf.set(handler, p);
    const id = `operation:trpc.${p.id}`;
    const existing = b.nodes.get(id) ?? [...b.edges.values()].find((e) => e.kind === "reaches" && e.attributes.role === "handler" && e.to === handler && b.nodes.get(e.from)?.kind === "operation");
    if (existing) continue;
    const ref = b.addEvidence({ id: `procedure:${short(`${p.path}\0${p.line}\0${p.id}`)}`, status: "observed", kind: "ts.trpc-procedure", statement: `${p.id} is a tRPC ${p.type} procedure, declared in ${p.router.split(":").pop()} and mounted at ${p.id}; its handler is ${p.handler}`, location: { path: p.path, startLine: p.line, endLine: p.line }, subject: `trpc.${p.id}`, source: src });
    const op = b.node("operation", `trpc.${p.id}`, `trpc.${p.id}`, [ref], {
      description: `tRPC ${p.type} ${p.id}`,
      entryPoints: [{ kind: "trpc", subject: p.id }],
      origin: "program",
      readiness: "not-assessed",
      effect: "unknown",
      proposedCapability: null
    });
    b.edge("exposes", app, op.id, [ref]);
    b.edge("reaches", op.id, handler, [ref], { depth: 0, role: "handler", link: "trpc-procedure" });
    delete b.nodes.get(handler)!.attributes.reachedByAnOperation;
  }
  const handlers = [...b.edges.values()].filter((e) => e.kind === "reaches" && e.attributes.role === "handler" && (routeOf.has(e.to) || procedureOf.has(e.to)));
  const namesOf = new Map<string, Set<string>>();
  // Per reads/writes edge: what each access does (`effect`) and where (`via`: the function, its depth from the handler).
  const accessOf = new Map<string, Array<{ function: string; depth: number; effect: string; path: string; line: number; filter?: unknown; joins?: unknown; sets?: unknown }>>();
  for (const h of handlers) {
    const op = b.nodes.get(h.from)!;
    const route = routeOf.get(h.to);
    const procedure = procedureOf.get(h.to);
    // Breadth first from the handler: each function's depth and the call site that first reached it.
    const depth = new Map<string, { depth: number; ref?: string }>([[h.to, { depth: 0 }]]);
    const queue = [h.to];
    while (queue.length) {
      const at = queue.shift()!;
      for (const next of out.get(at) ?? []) {
        if (depth.has(next.to)) continue;
        depth.set(next.to, { depth: depth.get(at)!.depth + 1, ref: next.ref });
        queue.push(next.to);
      }
    }
    let unresolved = 0;
    const scope = traceScope(program, new Set(depth.keys()), h.to, procedure?.ctx);
    for (const [fn, d] of depth) {
      unresolved += unresolvedBy.get(fn)?.length ?? 0;
      if (fn !== h.to) {
        b.edge("reaches", op.id, fn, [d.ref!], { depth: d.depth });
        delete b.nodes.get(fn)!.attributes.reachedByAnOperation;
      }
      for (const t of tablesBy.get(fn) ?? []) {
        const ref = b.addEvidence({ id: `table:${short(`${t.path}\0${t.line}\0${t.table}`)}`, status: "inferred", kind: "ts.table-access", statement: `${t.symbol} queries ${t.table} (${t.name}) with ${t.methods.join(".")}: ${t.operation}`, location: { path: t.path, startLine: t.line, endLine: t.line }, subject: t.table, source: src });
        const names = namesOf.get(t.table) ?? new Set<string>();
        names.add(t.name);
        namesOf.set(t.table, names);
        b.node("data", `table:${t.table}`, t.table, [ref], {});
        const edge = b.edge(t.operation === "write" ? "writes" : "reads", op.id, `data:table:${t.table}`, [ref], t.operation === "unknown" ? { operationKnown: false } : {});
        const list = accessOf.get(edge.id) ?? [];
        const access = { function: fn.slice("function:".length), depth: d.depth, effect: effectOfChain(t.operation, t.methods), path: t.path, line: t.line, ...(t.shape ? shapeFor(t.shape, effectOfChain(t.operation, t.methods), fn, scope, program.tableNames) : {}) };
        if (!list.some((x) => x.function === access.function && x.line === access.line && x.effect === access.effect)) list.push(access);
        accessOf.set(edge.id, list);
      }
    }
    op.attributes.unresolvedCalls = unresolved;
    op.attributes.unresolvedCallSitesLocated = true;
    op.attributes.reachabilityComplete = unresolved === 0;
    if (route) op.attributes.route = { method: route.method, path: route.path };
    if (procedure) op.attributes.procedure = { id: procedure.id, type: procedure.type, router: procedure.router, base: procedure.base, input: procedure.input, inputReads: procedure.inputReads, ctx: procedure.ctx };
    let order = 0;
    for (const g of program.guards.filter((x) => `function:${x.symbol}` === h.to)) {
      if (g.decorator === "trpc.use" || g.decorator === "trpc.procedure") {
        // tRPC: the procedure a chain starts from (`createScopedAuthedProcedure("highlights")`), and each middleware in
        // the order tRPC runs it. What a middleware decides (authentication, a scope, a rate limit) is not judged here.
        const use = g.decorator === "trpc.use";
        const ref = b.addEvidence({ id: `guard:${short(`${g.path}\0${g.line}\0${g.decorator}\0${g.argument}\0${g.symbol}`)}`, status: "observed", kind: use ? "trpc.middleware" : "trpc.procedure-base", statement: use ? `the middleware ${g.argument} runs before ${g.symbol}` : `${g.symbol}'s procedure is built by ${g.argument}`, location: { path: g.path, startLine: g.line, endLine: g.line }, subject: g.argument, source: src });
        const key = use ? `middleware:${g.target ?? `${g.path}:${g.line}:${g.argument}`}` : `requirement:${g.argument}`;
        b.node("authority", key, g.argument, [ref], { form: use ? "middleware" : "requirement", scope: g.scope, ...(g.target ? { decides: `function:${g.target}` } : {}) });
        b.edge("guarded-by", op.id, `authority:${key}`, [ref], { scope: g.scope, ...(use ? { order: ++order } : {}) });
        continue;
      }
      const requirement = !/^(UseGuards|UseInterceptors|APP_GUARD)$/.test(g.decorator);
      const ref = b.addEvidence({ id: `guard:${short(`${g.path}\0${g.line}\0${g.decorator}\0${g.argument}\0${g.symbol}`)}`, status: "observed", kind: "nest.guard", statement: `${g.decorator}(${g.argument}) applies to ${g.symbol} (${g.scope})`, location: { path: g.path, startLine: g.line, endLine: g.line }, subject: g.argument, source: src });
      const key = requirement ? `requirement:${g.decorator}(${g.argument})` : `${g.decorator === "UseInterceptors" ? "interceptor" : "guard"}:${g.argument}`;
      b.node("authority", key, requirement ? `${g.decorator}(${g.argument})` : g.argument, [ref], { form: requirement ? "requirement" : g.decorator === "UseInterceptors" ? "interceptor" : "guard", scope: g.scope, ...(g.target ? { decides: `function:${g.target}` } : {}) });
      b.edge("guarded-by", op.id, `authority:${key}`, [ref], { scope: g.scope });
    }
    for (const t of program.tests) {
      const hits = [...t.calls.filter((c) => `function:${c.symbol}` === h.to).map((c) => ({ line: c.line, how: procedure ? `calls the tRPC procedure ${procedure.id}` : "calls the handler" })), ...t.requests.filter((r) => r.symbols.some((x) => `function:${x}` === h.to)).map((r) => ({ line: r.line, how: `requests ${r.method} ${r.url}` }))];
      if (!hits.length) continue;
      const refs = hits.map((x) => b.addEvidence({ id: `test-call:${short(`${t.path}\0${x.line}\0${h.to}`)}`, status: "inferred", kind: "ts.test-request", statement: `${t.name} ${x.how}`, location: { path: t.path, startLine: x.line, endLine: x.line }, subject: h.to.slice("function:".length), source: src }));
      const test = b.node("test", `${t.path}#${t.name}`, t.name, refs, { path: t.path, location: { path: t.path, startLine: t.line, endLine: t.endLine }, parts: t.name.split(" > "), literalName: t.literal, ...(t.expects?.length ? { assertions: t.expects } : {}) });
      b.edge("covered-by", op.id, test.id, refs);
    }
  }
  for (const [table, names] of namesOf) b.nodes.get(`data:table:${table}`)!.attributes.names = [...names].sort();
  for (const [id, list] of accessOf) {
    const edge = b.edges.get(id)!;
    const via = list.sort((x, y) => x.depth - y.depth || (x.function < y.function ? -1 : x.function > y.function ? 1 : 0) || x.line - y.line);
    edge.attributes.effects = [...new Set(via.map((v) => v.effect))].sort();
    edge.attributes.via = via;
  }
}

/**
 * One approved observation: each test run becomes `dynamic` evidence on its test node; each function it executed gets
 * that evidence and `executedBy`; the operation's `covered-by` edge to the test rests on it only if the test passed and
 * executed the handler. A failed, skipped, timed-out or incomplete run, or one that never reached the handler, is kept and
 * opens an unknown on the operation instead. `reaches` edges get `executedDuring` as an attribute, not as support: a
 * function that ran during a test may have run for the test's setup, not for the operation's request.
 */
function addRuntime(b: Builder, rt: RuntimeEvidence, latest: Map<string, { startedAt: string; runtime: string }>): void {
  const op = b.nodes.get(rt.operation);
  if (op?.kind !== "operation") throw new GraphError("RUNTIME_OPERATION", `runtime evidence ${rt.digest} observes ${rt.operation}, which is not an operation of this graph`);
  const functions = [...b.nodes.values()].flatMap((n) => {
    const r = n.attributes.range as { startLine: number; endLine: number } | undefined;
    const path = n.attributes.path as string | undefined;
    return n.kind === "function" && r && path ? [{ id: n.id, path, startLine: r.startLine, endLine: r.endLine }] : [];
  });
  const reaches = [...b.edges.values()].filter((e) => e.kind === "reaches" && e.from === op.id);
  const reached = new Set(reaches.map((e) => e.to));
  const summary: Array<Record<string, unknown>> = [];
  for (const run of [...rt.runs].sort((x, y) => (x.name < y.name ? -1 : 1))) {
    const probe = run.origin === "probe";
    const who = probe ? `AppWorks probe ${run.name}` : run.name;
    const executed = run.coverage ? executedFunctions(run.coverage, functions) : [];
    const handlerRan = executed.includes(rt.handler);
    const covered = run.coverage ? `${run.coverage.executedBlocks} of ${run.coverage.blocks} blocks and ${executed.length} functions executed, ${handlerRan ? "including" : "not including"} the handler` : "no coverage was recorded";
    const ref = b.addEvidence({
      id: `runtime:${rt.digest.slice(7, 23)}:${run.name}`,
      status: "dynamic",
      kind: probe ? `runtime.probe-run.${run.outcome}` : `runtime.test-run.${run.outcome}`,
      statement: `${who} ${run.outcome} at ${rt.application.revision} (exit ${run.exitCode ?? run.signal ?? "none"}, ${run.durationMs} ms); ${covered}. It shows what ran during the test, not that it is correct.`,
      subject: run.node,
      source: `runtime:${rt.digest}`
    });
    if (!probe && b.nodes.has(run.node)) b.node("test", run.node.slice("test:".length), b.nodes.get(run.node)!.label, [ref], latest.get(run.node)?.runtime === rt.digest ? { lastRun: { outcome: run.outcome, runtime: rt.digest } } : {});
    for (const id of executed) {
      const n = b.nodes.get(id)!;
      const by = [...new Set([...((n.attributes.executedBy as string[] | undefined) ?? []), run.name])].sort();
      b.node("function", id.slice("function:".length), n.label, [ref], { executedBy: by });
    }
    for (const e of reaches) if (executed.includes(e.to)) e.attributes.executedDuring = [...new Set([...((e.attributes.executedDuring as string[] | undefined) ?? []), run.name])].sort();
    // Behaviour: what the test asserts, as written, and whether the runner saw it hold. A passing test held every
    // assertion it reached; a failing one names the assertion that did not hold. Only what is asserted is evidence.
    const failed = (run.assertions ?? []).filter((a) => a.status === "failed");
    if (run.expects?.length && (run.outcome === "passed" || failed.length)) {
      const quoted = run.expects.map((x) => `"${x.text}" (line ${x.line})`).join("; ");
      b.addEvidence({
        id: `${ref}:assertions`,
        status: "dynamic",
        kind: run.outcome === "passed" ? "runtime.assertions-held" : "runtime.assertion-failed",
        statement: run.outcome === "passed" ? `${who} passed: each assertion it reached held: ${quoted}` : `${who} failed an assertion: ${failed.map((a) => a.failure ?? a.name).join(" | ").slice(0, 600)}. It asserts: ${quoted}`,
        subject: op.id,
        basis: [ref],
        source: `runtime:${rt.digest}`
      });
    }
    const establishes = run.outcome === "passed" && handlerRan;
    if (establishes && !probe && b.nodes.has(run.node)) b.edge("covered-by", op.id, run.node, [ref], { exercised: true });
    else if (!establishes)
      b.unknowns.push({
        subject: op.id,
        evidence: b.addEvidence({ id: `${ref}:not-established`, status: "unknown", kind: "runtime.coverage-not-established", statement: `${who} does not establish that a passing test exercises ${op.id}: it ${run.outcome}${run.outcome === "passed" ? " without executing the handler" : ""}${run.note ? ` (${run.note})` : ""}`, subject: op.id, basis: [ref], source: `runtime:${rt.digest}` })
      });
    // State a probe recorded (APPWORKS-STATE lines: before/after per table, errors), as printed, before it asserted:
    // observed at this run, whatever the run's outcome.
    const states = run.origin === "probe" ? (run.stateChanges ?? []) : [];
    states.forEach((st, i) =>
      b.addEvidence({
        id: `${ref}:state:${i}`,
        status: "dynamic",
        kind: "runtime.state-recorded",
        statement: `${who} recorded "${st.label}" (run ${run.outcome}): ${JSON.stringify(st.change)}`,
        subject: op.id,
        basis: [ref],
        source: `runtime:${rt.digest}`
      })
    );
    summary.push({ evidence: ref, test: run.name, ...(probe ? { origin: "probe" } : {}), outcome: run.outcome, handlerExecuted: handlerRan, executedOnPath: executed.filter((f) => reached.has(f)).length, reachedNotExecuted: [...reached].filter((f) => !executed.includes(f)).length, ...(run.expects?.length ? { asserts: run.expects.map((x) => x.status ?? x.text) } : {}), ...(failed.length ? { failedAssertions: failed.length } : {}), ...(states.length ? { states: states.map((st, i) => ({ evidence: `${ref}:state:${i}`, label: st.label, change: st.change })) } : {}) });
  }
  op.attributes.runtime = [...((op.attributes.runtime as unknown[] | undefined) ?? []), { runtime: rt.digest, plan: rt.plan, runs: summary }];
}

function addExtraction(b: Builder, x: CapabilityExtraction): void {
  const source = `extraction:${x.identity.name}@${x.identity.revision}`;
  const opId = `operation:${x.assessment.candidate.id.replace(/^cand-/, "")}`;
  if (!b.nodes.has(opId)) throw new GraphError("EXTRACTION_OPERATION_MISSING", `${source} names ${x.assessment.candidate.id}, which this assessment does not have`);

  const refsFor = (prefix: string) =>
    x.verification.records
      .filter((r) => r.behavior.startsWith(prefix))
      .map((r) =>
        b.addEvidence({
          id: `verification:${x.identity.name}@${x.identity.revision}:${r.behavior}`,
          status: r.status === "passed" && r.against === "real-application" ? "tested" : r.status === "failed" ? "contradictory" : "unknown",
          kind: `verification:${r.behavior}`,
          statement: `${r.description} [${r.status}${r.against ? `, against ${r.against}` : ""}]${r.procedure ? ` (${r.procedure.reference})` : ""}`,
          source
        })
      );
  const recordsFor = (edge: string) => x.verification.records.filter((r) => BEHAVIOR_EDGE.some((m) => m.edge === edge && r.behavior.startsWith(m.prefix)));
  const refsForEdge = (edge: string) => BEHAVIOR_EDGE.filter((m) => m.edge === edge).flatMap((m) => refsFor(m.prefix));

  const cap = x.contract.capability;
  const identity = b.addEvidence({ id: `extraction:${x.identity.name}@${x.identity.revision}`, status: "observed", kind: "extraction.artifact", statement: `extraction ${x.identity.name} revision ${x.identity.revision} (${x.digest}) at source ${x.source.revision}`, source });
  const capability = b.node("capability", `${cap.contract}/${cap.name}@${cap.version}`, `${cap.name}@${cap.version}`, [identity], {
    contract: cap.contract,
    name: cap.name,
    version: cap.version,
    effect: x.sideEffects.effect,
    stage: x.stage,
    extraction: { name: x.identity.name, revision: x.identity.revision, digest: x.digest, previous: x.identity.previous ?? null }
  });
  const realizedRefs = refsForEdge("realized-as");
  b.edge("realized-as", opId, capability.id, [identity, ...realizedRefs], {}, recordStatus(recordsFor("realized-as")));

  const contract = b.node("contract", `${cap.contract}#${x.contract.capabilityDigest}`, `${cap.contract} ${cap.name}@${cap.version}`, [identity], { contractDigest: x.contract.contractDigest, capabilityDigest: x.contract.capabilityDigest, adopted: false });
  b.edge("conforms-to", capability.id, contract.id, refsForEdge("conforms-to"), {}, recordStatus(recordsFor("conforms-to")));

  if (x.adapter) {
    const adapter = b.node("adapter", `${x.adapter.name}@${x.adapter.version}`, `${x.adapter.name} ${x.adapter.version}`, [identity], { files: x.adapter.files });
    // Every verification record names the adapter digest in its subject: the adapter is what was exercised.
    b.edge("adapted-by", capability.id, adapter.id, [identity], {}, recordStatus(x.verification.records));
  }
  if (x.fulfillment) {
    const pub = b.node("publication", x.fulfillment.digest, `fulfillment claim ${x.fulfillment.provider.application} ${x.fulfillment.provider.capability}@${x.fulfillment.provider.version}`, [identity], { provider: x.fulfillment.provider, extensions: x.fulfillment.extensions });
    b.edge("published-as", capability.id, pub.id, refsForEdge("published-as"), {}, recordStatus(recordsFor("published-as")));
  }
  x.authorization.requirements.forEach((requirement, i) => {
    const auth = b.node("authority", `requirement:${cap.name}@${cap.version}#${i + 1}`, requirement, [identity], { form: "requirement" });
    b.edge("guarded-by", capability.id, auth.id, refsForEdge("guarded-by"), {}, recordStatus(recordsFor("guarded-by")));
  });
  for (const q of x.questions) {
    const ref = b.addEvidence({ id: `question:${x.identity.name}@${x.identity.revision}:${q.id}`, status: "unknown", kind: "extraction.question", statement: q.question, source });
    b.unknowns.push({ subject: capability.id, evidence: ref });
  }
}

/** Checks one citation against the pinned checkout. Returns a reason when it does not hold. */
export function checkCitation(repo: string, c: Citation): string | undefined {
  if (typeof c.quote !== "string" || c.quote.trim().length < 3) return `${c.path}:${c.line}: the quote is too short to identify anything`;
  let text: string;
  try {
    text = readRepositoryFile(repo, c.path);
  } catch (error) {
    return `${c.path}: ${(error as Error).message}`;
  }
  const lines = text.split("\n");
  if (!Number.isInteger(c.line) || c.line < 1 || c.line > lines.length) return `${c.path}:${c.line}: no such line`;
  if (!lines[c.line - 1]!.includes(c.quote.trim())) return `${c.path}:${c.line}: the line does not contain ${JSON.stringify(c.quote.trim())}`;
  return undefined;
}

const CLASSIFICATIONS = ["business-capability", "transport-wrapper", "infrastructure", "internal"];

/** Every reason a finding cannot be accepted, before it touches a graph: its shape, its citations, the nodes it names. */
function findingProblems(hasNode: (id: string) => boolean, repo: string, f: Finding): string[] {
  const reasons: string[] = [];
  if (!f || typeof f !== "object") return ["a finding is an object"];
  if (typeof f.id !== "string" || !/^[a-z0-9][a-z0-9._-]*$/.test(f.id)) reasons.push("the finding id is not a lower-case token");
  if (!["relationship", "classification", "unknown"].includes(f.kind)) reasons.push("a finding's kind is relationship, classification or unknown");
  if (typeof f.statement !== "string" || !f.statement.trim()) reasons.push("a finding states what it found");
  if (!Array.isArray(f.citations) || f.citations.length === 0) reasons.push("a finding cites at least one line of the pinned source");
  for (const c of Array.isArray(f.citations) ? f.citations : []) {
    const problem = c && typeof c.path === "string" && Number.isInteger(c.line) ? checkCitation(repo, c) : "a citation is { path, line, quote }";
    if (problem) reasons.push(problem);
  }
  if (typeof f.subject !== "string" || !hasNode(f.subject)) reasons.push(`subject ${String(f.subject)} is not a node of this graph`);
  if (f.kind === "relationship") {
    if (!(EDGE_KINDS as readonly string[]).includes(f.relation)) reasons.push(`${String(f.relation)} is not an edge kind (${EDGE_KINDS.join(", ")})`);
    if (typeof f.object === "string") {
      if (!hasNode(f.object)) reasons.push(`object ${f.object} is not a node of this graph`);
    } else if (!f.object || !(NODE_KINDS as readonly string[]).includes(f.object.kind) || typeof f.object.key !== "string" || !f.object.key || typeof f.object.label !== "string") reasons.push("a new object is { kind, key, label } with a node kind");
  }
  if (f.kind === "classification" && !CLASSIFICATIONS.includes(f.classification)) reasons.push(`a classification is one of ${CLASSIFICATIONS.join(", ")}`);
  if (f.kind === "unknown" && (typeof f.question !== "string" || !f.question.trim())) reasons.push("an unknown states the question that could not be answered");
  return reasons;
}

/**
 * Checks a finding against a built graph and its checkout, as the build will: for an investigator to learn at once
 * whether what it proposes holds. Contradiction with deterministic evidence is decided by the build, not here.
 */
export function checkFinding(graph: CapabilityGraph, repo: string, f: Finding): { reasons: string[]; uncertain: string[]; citations: CitationResolution[] } {
  const ids = new Set(graph.nodes.map((n) => n.id));
  return assessFindingAgainst(graph, (id) => ids.has(id), repo, f);
}

/** The textual checks, then where each citation sits and whether the citations can carry the claim. */
export function assessFindingAgainst(view: GraphView, hasNode: (id: string) => boolean, repo: string, f: Finding): { reasons: string[]; uncertain: string[]; citations: CitationResolution[] } {
  const reasons = findingProblems(hasNode, repo, f);
  if (reasons.length) return { reasons, uncertain: [], citations: [] };
  const citations = f.citations.map((c) => resolveCitation(view, repo, c, f.subject));
  const claim = claimProblems(view, repo, f, citations);
  return { reasons: claim.reject, uncertain: claim.uncertain, citations };
}

function applyFinding(b: Builder, repo: string, f: Finding, producer: FindingsDocument["producer"]): { reasons: string[]; uncertain: string[] } {
  const checked = assessFindingAgainst(b.view(), (id) => b.nodes.has(id), repo, f);
  if (checked.reasons.length) return { reasons: checked.reasons, uncertain: [] };
  b.citations.set(f.id, checked.citations);
  if (checked.uncertain.length) {
    // Kept, visibly, as something not established about the subject; nothing is applied on its word.
    const ref = b.addEvidence({ id: `finding:${f.id}`, status: "unknown", kind: `finding:${f.kind}:uncertain`, statement: `not established: ${f.statement} [${producer.kind} ${producer.name}${producer.model ? `, ${producer.model}` : ""}; ${checked.uncertain.join("; ")}]`, location: { path: f.citations[0]!.path, startLine: f.citations[0]!.line, endLine: f.citations[0]!.line }, source: `finding:${f.id}` });
    b.unknowns.push({ subject: f.subject, evidence: ref });
    return { reasons: [], uncertain: checked.uncertain };
  }

  const ref = b.addEvidence({
    id: `finding:${f.id}`,
    status: "agent",
    kind: `finding:${f.kind}`,
    statement: `${f.statement} [${producer.kind} ${producer.name}${producer.model ? `, ${producer.model}` : ""}; citations ${f.citations.map((c) => `${c.path}:${c.line}`).join(", ")}]`,
    location: { path: f.citations[0]!.path, startLine: f.citations[0]!.line, endLine: f.citations[0]!.line },
    source: `finding:${f.id}`
  });
  const subject = b.nodes.get(f.subject)!;

  if (f.kind === "unknown") {
    b.unknowns.push({ subject: subject.id, evidence: b.addEvidence({ ...b.evidence.get(ref)!, status: "unknown", statement: `${f.question} — ${b.evidence.get(ref)!.statement}` }) });
    return { reasons: [], uncertain: [] };
  }
  if (f.kind === "classification") {
    const prior = subject.attributes.classification as { value: string; evidence: string[] } | undefined;
    if (prior && prior.value !== f.classification) for (const id of [f.id, ...prior.evidence.filter((e) => e.startsWith("finding:")).map((e) => e.slice(8))]) b.contradicted.add(id);
    subject.attributes.classification = prior && prior.value !== f.classification ? { value: "contradictory", candidates: [prior.value, f.classification], status: "contradictory", evidence: [...prior.evidence, ref] } : { value: f.classification, status: "agent", evidence: [...(prior?.evidence ?? []), ref] };
    return { reasons: [], uncertain: [] };
  }

  const object = typeof f.object === "string" ? b.nodes.get(f.object)! : b.node(f.object.kind, f.object.key, f.object.label, [ref], { introducedBy: f.id });
  let status: Status = "agent";
  const contradictions: string[] = [];
  if (subject.kind === "operation" && subject.attributes.reachabilityComplete && subject.attributes.unresolvedCalls === 0) {
    if (f.relation === "writes" && subject.attributes.effect === "observation")
      contradictions.push("the assessment's complete call graph found no write for this operation");
    if (f.relation === "reaches" && !b.edges.has(`reaches:${subject.id}->${object.id}`)) contradictions.push("the assessment's complete call graph does not reach this function");
  }
  if (contradictions.length) {
    status = "contradictory";
    b.contradicted.add(f.id);
    b.addEvidence({ ...b.evidence.get(ref)!, statement: `${b.evidence.get(ref)!.statement}; contradicted: ${contradictions.join("; ")}` });
  }
  const qualifiers = [...new Set(checked.citations.filter((c) => c.relation === "conditional" || c.relation === "dispatch").map((c) => c.relation))].sort();
  b.edge(f.relation, subject.id, object.id, [ref], qualifiers.length ? { path: qualifiers } : {}, status);
  return { reasons: [], uncertain: [] };
}

/**
 * Re-runs the assessment's own scanner, with its recorded configuration, on the checkout to locate the unresolved call
 * sites it counted. They are returned only when the re-run reproduces the assessment's digest: otherwise they would
 * describe some other reading of the code.
 */
export function locateCallSites(assessment: ApplicationAssessment, repo: string): { callSites?: BuildInput["callSites"]; reason?: string } {
  const c = assessment.configuration;
  const scanner = c.scanner.endsWith("/2") ? 2 : 1;
  const { assessment: again, unresolvedCalls, resolvedCalls, functions } = assessRepositoryWithCallSites(repo, { scanner, maxFileBytes: c.maxFileBytes, excludedDirectories: c.excludedDirectories, maxCallDepth: c.maxCallDepth, maxReachableFunctions: c.maxReachableFunctions, smallSurface: c.smallSurface });
  if (again.digest !== assessment.digest) return { reason: `re-assessing the checkout gave ${again.digest}, not ${assessment.digest}; call sites not located` };
  return { callSites: { assessment: assessment.digest, unresolved: unresolvedCalls, resolved: resolvedCalls, functions } };
}

export function buildGraph(input: BuildInput): CapabilityGraph {
  const { assessment, repo } = input;
  const at = gitIdentity(repo);
  if (assessment.target.revision && at.revision !== assessment.target.revision)
    throw new GraphError("REVISION_MISMATCH", `the checkout is at ${at.revision ?? "an unknown revision"}, the assessment at ${assessment.target.revision}`);

  const b = new Builder(assessment);
  const app = b.node("application", assessment.target.name, assessment.target.name, [], { repository: assessment.target.repository ?? null, revision: assessment.target.revision ?? null }).id;
  for (const c of [...assessment.candidates].sort((x, y) => (x.id < y.id ? -1 : 1))) addOperation(b, app, c);
  if (input.callSites && input.callSites.assessment !== assessment.digest)
    throw new GraphError("CALL_SITES_MISMATCH", `the call sites were located for assessment ${input.callSites.assessment}, not ${assessment.digest}`);
  addCallGraph(b, repo, input.callSites);
  if (input.goProgram) {
    if (input.goProgram.format !== GO_PROGRAM_FORMAT) throw new GraphError("GO_PROGRAM_FORMAT", `a Go program must be ${GO_PROGRAM_FORMAT}`);
    const changed = goProgramSourceChanges(input.goProgram, repo);
    if (changed.length) throw new GraphError("GO_PROGRAM_SOURCE_CHANGED", `the Go program was read from other sources than the checkout: ${changed.slice(0, 5).join(", ")}${changed.length > 5 ? ` and ${changed.length - 5} more` : ""}`);
  }
  addGoStatements(b, repo, assessment, input.goProgram);
  if (input.program) addProgram(b, input.program);
  if (input.dataModel) {
    if (input.dataModel.format !== DATA_MODEL_FORMAT) throw new GraphError("DATA_MODEL_FORMAT", `a data model must be ${DATA_MODEL_FORMAT}`);
    addDataModel(b, input.dataModel);
  }

  const sources: CapabilityGraph["sources"] = [{ kind: "assessment", format: assessment.format, digest: assessment.digest }];
  if (input.program) sources.push({ kind: "program", format: input.program.format, digest: input.program.digest, name: input.program.analyzer });
  if (input.goProgram) sources.push({ kind: "program", format: input.goProgram.format, digest: input.goProgram.digest, name: input.goProgram.analyzer });
  if (input.dataModel) sources.push({ kind: "data-model", format: input.dataModel.format, digest: input.dataModel.digest, name: input.dataModel.analyzer });
  for (const x of [...(input.extractions ?? [])].sort((p, q) => (p.identity.name < q.identity.name ? -1 : 1))) {
    if (x.source.revision !== assessment.target.revision) throw new GraphError("EXTRACTION_REVISION", `extraction ${x.identity.name} is of ${x.source.revision}, the assessment of ${assessment.target.revision}`);
    if (x.assessment.digest !== assessment.digest) throw new GraphError("EXTRACTION_ASSESSMENT", `extraction ${x.identity.name} was made from assessment ${x.assessment.digest}, not ${assessment.digest}`);
    addExtraction(b, x);
    sources.push({ kind: "extraction", format: x.format, digest: x.digest, name: `${x.identity.name}@${x.identity.revision}` });
  }

  // A test's lastRun is its latest run by start time; the evidence itself is joined in digest order, for a stable graph.
  const latest = new Map<string, { startedAt: string; runtime: string }>();
  for (const rt of input.runtime ?? [])
    for (const run of rt.runs) {
      const seen = latest.get(run.node);
      if (!seen || run.startedAt > seen.startedAt || (run.startedAt === seen.startedAt && rt.digest > seen.runtime)) latest.set(run.node, { startedAt: run.startedAt, runtime: rt.digest });
    }
  let checkoutTree: SourceTree | undefined;
  for (const rt of [...(input.runtime ?? [])].sort((x, y) => (x.digest < y.digest ? -1 : 1))) {
    if (rt.format !== RUNTIME_EVIDENCE_FORMAT || !intact(rt)) throw new GraphError("RUNTIME_INVALID", `runtime evidence ${rt.digest} is not an intact ${RUNTIME_EVIDENCE_FORMAT}`);
    if (rt.application.revision !== assessment.target.revision) throw new GraphError("RUNTIME_REVISION", `runtime evidence ${rt.digest} ran at ${rt.application.revision}, the assessment is of ${assessment.target.revision}`);
    if (rt.assessment !== assessment.digest) throw new GraphError("RUNTIME_ASSESSMENT", `runtime evidence ${rt.digest} was planned from assessment ${rt.assessment}, not ${assessment.digest}`);
    const provenance = runtimeProvenance((checkoutTree ??= sourceTree(input.repo)), rt);
    if (provenance.status === "insufficient") throw new GraphError("RUNTIME_PROVENANCE_INSUFFICIENT", `runtime evidence ${rt.digest}: ${provenance.reason}`);
    if (provenance.status === "changed") throw new GraphError("RUNTIME_SOURCE_CHANGED", `runtime evidence ${rt.digest} ran ${rt.application.revision}; ${runtimeProvenanceProblem(provenance)}`);
    addRuntime(b, rt, latest);
    sources.push({ kind: "runtime", format: rt.format, digest: rt.digest, name: `${rt.operation} (${rt.runs.length} test run(s))` });
  }

  const accepted: Array<Finding & { producer: Producer }> = [];
  const uncertain: RejectedFinding[] = [];
  const contradicted = b.contradicted;
  const reviews = [...(input.reviews ?? [])].sort((x, y) => (x.finding + x.at < y.finding + y.at ? -1 : 1));
  // The latest review of a finding is the one that holds.
  const verdict = new Map(reviews.map((r) => [r.finding, r]));
  const refusedInReview = (id: string) => {
    const r = verdict.get(id);
    return r?.verdict === "rejected" ? [`rejected in review by ${r.by} at ${r.at}${r.note ? `: ${r.note}` : ""}`] : undefined;
  };
  const rejected: RejectedFinding[] = [];
  const carried: string[] = [];
  const stale: RejectedFinding[] = [];
  const seen = new Set<string>();
  for (const doc of input.findings ?? []) {
    if (doc.format !== FINDINGS_FORMAT) throw new GraphError("FINDINGS_FORMAT", `findings must be ${FINDINGS_FORMAT}`);
    if (doc.revision !== assessment.target.revision) {
      for (const f of doc.findings) rejected.push({ id: f.id, reasons: [`cited against ${doc.revision}, not ${assessment.target.revision}`] });
      continue;
    }
    sources.push({ kind: "findings", format: doc.format, digest: digestOf(doc), producer: doc.producer });
    for (const f of doc.findings) {
      if (seen.has(f.id)) {
        rejected.push({ id: f.id, reasons: ["duplicate finding id"] });
        continue;
      }
      seen.add(f.id);
      const refused = refusedInReview(f.id);
      const result = refused ? { reasons: refused, uncertain: [] } : applyFinding(b, repo, f, doc.producer);
      if (result.reasons.length) rejected.push({ id: f.id, reasons: result.reasons });
      else if (result.uncertain.length) uncertain.push({ id: f.id, reasons: result.uncertain });
      else accepted.push({ ...f, producer: doc.producer });
    }
  }
  // A previous graph's findings are re-checked against this revision: those whose citations still hold are carried,
  // the rest are stale and need investigating again. Nothing is carried on the previous graph's word.
  if (input.previous) {
    for (const prior of input.previous.findings.accepted) {
      if (seen.has(prior.id)) continue;
      seen.add(prior.id);
      // Graphs made before findings recorded their producer name the previous graph instead.
      const { producer = { kind: "agent" as const, name: `graph ${input.previous.digest}` }, ...f } = prior as Finding & { producer?: Producer };
      const refused = refusedInReview(f.id);
      if (refused) {
        rejected.push({ id: f.id, reasons: refused });
        continue;
      }
      const result = applyFinding(b, repo, f as Finding, producer);
      if (result.reasons.length || result.uncertain.length) stale.push({ id: f.id, reasons: [...result.reasons, ...result.uncertain.map((u) => `not established at this revision: ${u}`)] });
      else {
        accepted.push({ ...(f as Finding), producer });
        carried.push(f.id);
      }
    }
  }

  // Every file any evidence cites, by content digest: the basis of `impact`.
  // The data model's own sources (every migration of a set, every schema file) are digested too: the applied schema of a
  // table depends on all of its set's files, not only those that name it.
  const files: Record<string, string> = {};
  const cited = [...[...b.evidence.values()].flatMap((e) => (e.location ? [e.location.path] : [])), ...(input.dataModel?.sources.map((s) => s.path) ?? [])];
  for (const path of cited)
    if (!(path in files)) {
      try {
        files[path] = `sha256:${sha256(readRepositoryFile(repo, path))}`;
      } catch {
        files[path] = "missing";
      }
    }

  const body: Omit<CapabilityGraph, "digest"> = {
    format: GRAPH_FORMAT,
    graph: { createdAt: input.createdAt ?? new Date().toISOString() },
    tool: { name: TOOL_NAME, version: TOOL_VERSION },
    application: { name: assessment.target.name, ...(assessment.target.repository ? { repository: assessment.target.repository } : {}), ...(assessment.target.revision ? { revision: assessment.target.revision } : {}) },
    sources,
    files: Object.fromEntries(Object.entries(files).sort(([a], [c]) => (a < c ? -1 : 1))),
    nodes: [...b.nodes.values()].sort(byId),
    edges: [...b.edges.values()].sort(byId),
    evidence: [...b.evidence.values()].sort(byId),
    unknowns: b.unknowns.sort((x, y) => (x.subject + x.evidence < y.subject + y.evidence ? -1 : 1)),
    findings: { accepted: accepted.sort(byId), rejected: rejected.sort(byId), carried: carried.sort(), uncertain: uncertain.sort(byId), stale: stale.sort(byId), contradictory: [...contradicted].filter((id) => accepted.some((f) => f.id === id)).sort(), reviews, citations: Object.fromEntries([...b.citations].filter(([id]) => accepted.some((f) => f.id === id) || uncertain.some((f) => f.id === id)).sort(([x], [y]) => (x < y ? -1 : 1))) },
    ...(input.previous ? { previous: input.previous.digest } : {}),
    scope: { grantsAuthority: false, verifiesBehavior: false, modifiesTarget: false }
  };
  return { ...body, digest: graphDigest(body) };
}

/** RFC 8785 canonical JSON, sha256, over the graph without `digest` and the volatile `graph`. */
export function graphDigest(graph: Omit<CapabilityGraph, "digest"> | CapabilityGraph): string {
  const { digest: _d, graph: _g, ...content } = graph as CapabilityGraph;
  return digestOf(content);
}
