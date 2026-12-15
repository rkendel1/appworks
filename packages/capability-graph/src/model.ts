/**
 * `appworks.capability-graph/1`: one durable, evidence-backed representation of what an application does.
 *
 * The graph is an artifact, like an assessment or an extraction: deterministic, content-addressed (`digest`), and linked
 * to the graph it supersedes (`previous`). It is not a second database: the workspace's FeltDB holds references to graphs
 * by digest, exactly as it holds assessments and extractions. It grants nothing, verifies nothing by itself, and only
 * carries forward what its sources establish.
 */

export const GRAPH_FORMAT = "appworks.capability-graph/1";
export const FINDINGS_FORMAT = "appworks.capability-findings/1";
export const TOOL_NAME = "@appport/capability-graph";
export const TOOL_VERSION = "0.1.0";

/**
 * How a node or an edge is known. Kept apart, never merged into a score:
 * - `observed`: the source declares it (assessment observed evidence);
 * - `inferred`: derived statically from observed evidence (assessment inferred evidence);
 * - `dynamic`: seen while the application ran (a verification run against the real application, not a test assertion);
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
  "data", // a named data set (a table), asserted by a finding or a verification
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
  "reads",
  "writes",
  "accesses", // data-access -> data
  "depends-on", // operation -> package
  "guarded-by", // operation|capability -> authority
  "covered-by", // operation -> test
  "realized-as", // operation -> capability
  "conforms-to", // capability -> contract
  "adapted-by", // capability -> adapter
  "published-as" // capability -> publication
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
 * reachable from an operation, or a package being imported, says nothing about what the operation means. Every other
 * edge is a capability relationship (exposes, reads, writes, guarded-by, covered-by, ...). The two are never merged.
 */
export type EdgeLayer = "call-graph" | "capability";
export const CALL_GRAPH_EDGES: readonly EdgeKind[] = ["reaches", "depends-on"];
export const layerOf = (kind: EdgeKind): EdgeLayer => (CALL_GRAPH_EDGES.includes(kind) ? "call-graph" : "capability");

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
  sources: Array<{ kind: "assessment" | "extraction" | "findings"; format: string; digest: string; name?: string; producer?: FindingsDocument["producer"] }>;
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
  findings: { accepted: Array<Finding & { producer: Producer }>; rejected: RejectedFinding[]; carried: string[]; stale: RejectedFinding[]; contradictory: string[]; reviews: FindingReview[] };
  previous?: string;
  scope: { grantsAuthority: false; verifiesBehavior: false; modifiesTarget: false };
  digest: string;
}
