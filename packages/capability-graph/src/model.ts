/**
 * `appworks.capability-graph/1`: one durable, evidence-backed representation of what an application does.
 *
 * The graph is an artifact, like an assessment or an extraction: deterministic, content-addressed (`digest`), and linked
 * to the graph it supersedes (`previous`). It is not a second database: the workspace's FeltDB holds references to graphs
 * by digest, exactly as it holds assessments and extractions. It grants nothing, verifies nothing by itself, and only
 * carries forward what its sources establish.
 */

export const GRAPH_FORMAT = "appworks.capability-graph/3";
/**
 * Graphs a successor may name as `previous`, and the workspace still reads: their findings are re-validated under the
 * current rules, never copied. `/3` adds the `data` layer (`references`, `stored-in`), data-model sources and structured
 * `data:table` / `data:system` nodes; a `/1` or `/2` graph simply has none of them.
 */
export const READABLE_GRAPH_FORMATS: readonly string[] = ["appworks.capability-graph/1", "appworks.capability-graph/2", GRAPH_FORMAT];
export const FINDINGS_FORMAT = "appworks.capability-findings/1";
export const TOOL_NAME = "@appport/capability-graph";
export const TOOL_VERSION = "0.1.0";

/**
 * How a node or an edge is known. Kept apart, never merged into a score:
 * - `observed`: the source declares it (assessment observed evidence);
 * - `inferred`: derived statically from observed evidence (assessment inferred evidence);
 * - `dynamic`: seen while the application ran: a statement executed during an approved test run (runtime evidence), or a
 *   test that ran and passed while executing the operation's handler. Never proof of correctness or production behavior;
 * - `tested`: a recorded behavior passed against the real application;
 * - `agent`: asserted by an agent with citations that were checked against the pinned source; never upgraded by repetition;
 * - `unknown`: a question the sources leave open;
 * - `contradictory`: sources disagree; every side is kept.
 */
export const STATUSES = ["observed", "inferred", "dynamic", "tested", "agent", "unknown", "contradictory"] as const;
export type Status = (typeof STATUSES)[number];

export const NODE_KINDS = [
  "application",
  "operation", // an entry point the assessment found: an RPC, an HTTP binding or route. Not a capability by itself.
  "capability", // a meaningful operation with a contract, asserted by an extraction or a cited finding
  "function",
  "data-access", // code that issues SQL; the tables it touches are a separate question
  "data", // a named data set: `data:table:<name>` (from a data model, a program's queries or a finding), or a backend system `data:system:<engine>`
  "package", // an external library an operation calls into
  "authority", // a denial site, a policy reference, or an authority requirement
  "test",
  "contract",
  "adapter",
  "publication" // an AppPort fulfillment claim, as published
] as const;
export type NodeKind = (typeof NODE_KINDS)[number];

export const EDGE_KINDS = [
  "exposes", // application -> operation
  "reaches", // operation -> function (static call graph, with depth)
  "calls", // function -> function (one resolved call, with its sites: direct or interface dispatch, nested or not)
  "reads",
  "writes",
  "accesses", // data-access -> data
  "depends-on", // operation -> package
  "guarded-by", // operation|capability -> authority
  "covered-by", // operation -> test
  "realized-as", // operation -> capability
  "conforms-to", // capability -> contract
  "adapted-by", // capability -> adapter
  "published-as", // capability -> publication
  "references", // data -> data: a declared foreign key or ORM relation (structural; never ownership)
  "stored-in" // data table -> data system: the engine a schema that declares the table is written for
] as const;
export type EdgeKind = (typeof EDGE_KINDS)[number];

/** A reference into the evidence table: an assessment evidence id, a verification record, or a finding. */
export type EvidenceRef = string;

export interface Location {
  path: string;
  startLine: number;
  endLine: number;
}

export interface GraphEvidence {
  id: EvidenceRef;
  status: Status;
  /** What kind of fact (`go.function`, `link.call`, `verification:contract.output-shape`, `finding:relationship`...). */
  kind: string;
  statement: string;
  location?: Location;
  /** The symbol, route, code or literal the record is about, when the source names one. */
  subject?: string;
  /** Inferred evidence: what it was derived from. */
  basis?: EvidenceRef[];
  /** Which source contributed it: `assessment`, `extraction:<name>@<revision>`, `finding:<id>`. */
  source: string;
}

export interface GraphNode {
  id: string;
  kind: NodeKind;
  label: string;
  status: Status;
  evidence: EvidenceRef[];
  attributes: Record<string, unknown>;
}

/**
 * Which graph an edge belongs to. `call-graph` edges (reaches, depends-on) are implementation evidence: a function being
 * reachable from an operation, or a package being imported, says nothing about what the operation means. `data` edges
 * (references, stored-in) are the structure of the data, read from its schema: a foreign key says nothing about who owns
 * a row. Every other edge is a capability relationship (exposes, reads, writes, guarded-by, covered-by, ...). The three
 * are never merged.
 */
export type EdgeLayer = "call-graph" | "capability" | "data";
export const EDGE_LAYERS: readonly EdgeLayer[] = ["capability", "call-graph", "data"];
export const CALL_GRAPH_EDGES: readonly EdgeKind[] = ["reaches", "calls", "depends-on"];
/** The data layer: how data relates to data and to the systems holding it, from a data model. Not what operations do. */
export const DATA_EDGES: readonly EdgeKind[] = ["references", "stored-in"];
export const layerOf = (kind: EdgeKind): EdgeLayer => (CALL_GRAPH_EDGES.includes(kind) ? "call-graph" : DATA_EDGES.includes(kind) ? "data" : "capability");

export interface GraphEdge {
  id: string;
  kind: EdgeKind;
  layer: EdgeLayer;
  from: string;
  to: string;
  status: Status;
  evidence: EvidenceRef[];
  attributes: Record<string, unknown>;
}

export interface Citation {
  path: string;
  line: number;
  /** Text that must appear on that line of the pinned file. */
  quote: string;
}

/** What an agent (or a person) may contribute. Nothing else enters the graph from a model. */
export type Finding =
  | {
      id: string;
      kind: "relationship";
      subject: string;
      relation: EdgeKind;
      /** An existing node id, or a new node this finding introduces. */
      object: string | { kind: NodeKind; key: string; label: string };
      statement: string;
      citations: Citation[];
    }
  | { id: string; kind: "classification"; subject: string; classification: "business-capability" | "transport-wrapper" | "infrastructure" | "internal"; statement: string; citations: Citation[] }
  | { id: string; kind: "unknown"; subject: string; question: string; statement: string; citations: Citation[] };

export type Producer = { kind: "agent" | "person"; name: string; model?: string };

/** A person's judgement of one finding, recorded by whoever stores the graph (the workspace keeps it as a decision). */
export interface FindingReview {
  finding: string;
  verdict: "accepted" | "rejected";
  by: string;
  at: string;
  note?: string;
}

export interface FindingsDocument {
  format: typeof FINDINGS_FORMAT;
  /** The source revision the citations were made against. */
  revision: string;
  /** Who produced them: a model and provider, a person, a session. Recorded, never trusted. */
  producer: Producer;
  findings: Finding[];
}

/**
 * Where a cited line sits relative to the operation a finding is about, from the graph's resolved calls only.
 * `handler`: in the operation's handler. `direct`: a function the handler calls unconditionally, by name.
 * `transitive`: reached through unconditional calls by name. `conditional`: every path passes a call inside a nested
 * block (a branch, loop or closure): it may not run for a given request. `dispatch`: every path passes an interface call
 * that may dispatch to this implementation among others. `uncertain`: no resolved path, and an unresolved call on the
 * operation's path names it, or the graph was built without the located unresolved sites (`BuildInput.callSites`), or
 * the operation's call graph was truncated. `unreached`: no resolved path, and none of the operation's located
 * unresolved call sites names it (a call through a function value that names it differently would still be missed).
 * `test`: a test file. `outside-function`: not inside a known function (a declaration, a schema, configuration).
 * `no-call-graph`: the graph has no call graph for the subject (another language's analyzer is missing).
 * Static: none of these says the code executes for a request; runtime evidence says what ran.
 */
export type PathRelation = "handler" | "direct" | "transitive" | "conditional" | "dispatch" | "uncertain" | "unreached" | "test" | "outside-function" | "no-call-graph" | "not-applicable";
export const ON_PATH: readonly PathRelation[] = ["handler", "direct", "transitive", "conditional", "dispatch"];

export interface PathHop {
  from: string;
  to: string;
  line: number;
  path: string;
  dispatch: "direct" | "interface";
  nested: boolean;
}

export interface CitationResolution {
  path: string;
  line: number;
  quote: string;
  /** The revision and file content the citation was checked against. */
  revision: string;
  fileDigest: string;
  /** The innermost known function whose declaration contains the line. */
  function?: string;
  range?: { startLine: number; endLine: number };
  relation: PathRelation;
  /** Shortest resolved path(s) from the handler, at most three; `paths` counts all shortest ones found (capped). */
  hops?: PathHop[][];
  paths?: number;
  note?: string;
  /** Tests whose approved run executed the enclosing function (runtime evidence): it ran, not that it is right. */
  executedBy?: string[];
}

export interface RejectedFinding {
  id: string;
  reasons: string[];
}

export interface CapabilityGraph {
  format: typeof GRAPH_FORMAT;
  /** Volatile: excluded from the digest. */
  graph: { createdAt: string };
  tool: { name: string; version: string };
  application: { name: string; repository?: string; revision?: string };
  sources: Array<{ kind: "assessment" | "extraction" | "findings" | "runtime" | "program" | "data-model"; format: string; digest: string; name?: string; producer?: FindingsDocument["producer"] }>;
  /** sha256 of every file any evidence cites, at `application.revision`: the basis of incremental re-analysis. */
  files: Record<string, string>;
  nodes: GraphNode[];
  edges: GraphEdge[];
  evidence: GraphEvidence[];
  unknowns: Array<{ subject: string; evidence: EvidenceRef }>;
  /**
   * Accepted findings are kept whole, with who produced them, so a later graph can re-validate them against its own
   * revision. `contradictory` lists accepted findings whose relationship the deterministic evidence contradicts: kept, not
   * hidden. `reviews` are the people's judgements this graph applied (a rejected review keeps a finding out).
   */
  findings: {
    accepted: Array<Finding & { producer: Producer }>;
    rejected: RejectedFinding[];
    /** Findings whose cited code could not be placed on the subject's path: kept as unknowns of the subject, not applied. */
    uncertain: RejectedFinding[];
    carried: string[];
    stale: RejectedFinding[];
    contradictory: string[];
    reviews: FindingReview[];
    /** How each accepted or uncertain finding's citations resolved: file, revision, enclosing function, path. */
    citations: Record<string, CitationResolution[]>;
  };
  previous?: string;
  scope: { grantsAuthority: false; verifiesBehavior: false; modifiesTarget: false };
  digest: string;
}
