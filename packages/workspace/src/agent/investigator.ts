/**
 * The investigator: an agent that takes one subject of the capability graph (an operation, a capability, an open
 * question) and investigates it in the pinned source, from entry point to side effects, through read-only actions.
 * It proposes findings; each proposal is checked at once against the source (every citation must quote the line it
 * names) and the graph (every node it names must exist), and the investigator is told why one does not hold, so it can
 * look again. "I don't know" is a finding too. It never writes, executes or reaches the network: the only effect of an
 * investigation is the findings it hands back, which enter the graph only through `map`, re-checked.
 *
 * It speaks the same `appworks.agent/1` contract as the workflow agent (one stateless decision per turn, the history in
 * the request), so any configured provider can investigate, and none is special.
 */
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readRepositoryFile } from "@appport/assessment";
import { digestOf } from "@appport/protocol";
import { checkFinding, declaredInputs, explain, explainLines, FINDINGS_FORMAT, resolveCitation, type CapabilityGraph, type Finding, type FindingsDocument } from "@appport/capability-graph";
import { AgentError, redact, REQUEST_FORMAT, validateResponse, type ActionOutcome, type ActionSpec, type AgentAdapter, type AgentDecision, type AgentIdentity, type AgentRequest, type AgentResponse, type HistoryEntry } from "./contract.js";

export const INVESTIGATION_FORMAT = "appworks.investigation/1";
export const INVESTIGATOR = "appworks-investigator@1";

export interface InvestigationLimits {
  maxTurns: number;
  decisionTimeoutMs: number;
  maxRetries: number;
  maxInvalid: number;
  /** Characters of one action's result handed back to the agent. */
  maxResultChars: number;
  /** Earlier turns whose full results stay in the request; older ones keep their summary only. */
  keepResults: number;
}
export const INVESTIGATION_LIMITS: InvestigationLimits = { maxTurns: 30, decisionTimeoutMs: 120_000, maxRetries: 2, maxInvalid: 3, maxResultChars: 12_000, keepResults: 6 };

export interface InvestigationTurn {
  turn: number;
  decision: AgentDecision | null;
  outcome: { status: ActionOutcome["status"]; summary: string; code?: string };
  usage?: AgentResponse["usage"];
}

export interface Investigation {
  format: typeof INVESTIGATION_FORMAT;
  application: CapabilityGraph["application"];
  graph: string;
  subject: string;
  question: string;
  agent: AgentIdentity;
  investigator: string;
  /**
   * The digest of what the agent was told that does not change from turn to turn: the task, the subject's brief, the
   * actions and the rules. Two runs with the same instructions, graph and model differ only by the model's variance.
   * Absent in transcripts made before it was recorded.
   */
  instructions?: string;
  limits: InvestigationLimits;
  turns: InvestigationTurn[];
  outcome: { kind: "finished" | "exhausted" | "failed" | "cancelled"; reason: string };
  /** Every proposal, as checked when it was made. Only `accepted` ones are handed to the graph. */
  proposals: Array<{ turn: number; id: string; accepted: boolean; reasons: string[] }>;
  findings: FindingsDocument;
  usage: { inputTokens: number; outputTokens: number };
  /** An investigation reads only. */
  scope: { reads: "pinned-checkout-and-graph"; writes: "none"; executes: "nothing"; network: "the agent's provider only" };
}

export interface InvestigateOptions {
  adapter: AgentAdapter;
  graph: CapabilityGraph;
  /** The checkout at the graph's revision. */
  checkout: string;
  subject: string;
  question?: string;
  run: string;
  limits?: Partial<InvestigationLimits>;
  signal?: AbortSignal;
  secrets?: string[];
  /** Tests: the clock. */
  sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_QUESTION =
  "Investigate this subject from its entry point to its side effects. Which data does it read and write (name the tables or stores)? What authorization guards it, and where is that decided? Which tests exercise it? Is it a business capability, a transport wrapper, infrastructure or internal? Record every relationship you can cite in the source, and record what you cannot determine as an unknown.";

const RULES = [
  "You investigate a real application's source at one pinned revision. You can only read: the capability graph built from deterministic analysis, and the source files.",
  "The graph has two layers. Call-graph edges (reaches, depends-on) say which functions are reachable; reachable does not mean the subject depends on them or that they are part of a capability. Capability edges (exposes, reads, writes, guarded-by, covered-by, ...) are what you are establishing.",
  "Before proposing a finding, read the lines you will cite. A citation is {path, line, quote}: the quote must appear on that line of the pinned file, exactly. A finding whose citation does not hold is refused, and you are told why.",
  "Propose one finding per action. Relationship findings name the subject node, a relation (an edge kind) and an existing node id or a new node {kind, key, label}: data sets are {kind: 'data', key: 'table:<name>'}, authority rules {kind: 'authority', key: 'resource:<rule>'}.",
  "A line that names a symbol is not evidence that the subject runs it. Before citing code for an operation, ask graph.path@1 where that line sits: on the path (handler, direct, transitive, conditional, dispatch), not reached, or uncertain, and through which calls. Cite code on the path; a declaration (a request field, a schema) shows what may be sent, not what the operation does.",
  "For an operation, graph.inputs@1 lists the declared request fields and whether any function on its path names each one. A declared field no function on the path names is a question to settle (is it ignored? read through an unresolved call?), not a behaviour to claim.",
  "Do not guess. If the source does not settle a question (dynamic dispatch, configuration, code outside the repository), propose an 'unknown' finding with the question and cite where the trail ends.",
  "Finding ids are lower-case tokens (a-z, 0-9, '.', '_', '-'), unique within the investigation. Proposing an id again replaces your earlier proposal.",
  "No person is available during an investigation. Finish with outcome 'done' when the question is answered as far as the source allows, or 'blocked' if you cannot proceed."
];

const SKIP_DIRS = new Set([".git", "node_modules", "vendor", "dist", "build", ".next", "target", "coverage"]);
const MAX_SEARCH_FILE = 512 * 1024;

const truncate = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max)}\n... (${text.length - max} more characters; narrow the request)`);

/** The actions an investigator may take: all read-only, except proposing a finding (which records it in this investigation). */
export function investigatorActions(): ActionSpec[] {
  return [
    { id: "graph.node@1", description: "Explain one node of the capability graph: its evidence with source locations, its capability relationships, and a sample of its call-graph edges.", input: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false }, sideEffect: "none" },
    { id: "graph.find@1", description: "Find graph nodes whose id or label contains the text (case-insensitive). Up to 40.", input: { type: "object", properties: { text: { type: "string", minLength: 2 } }, required: ["text"], additionalProperties: false }, sideEffect: "none" },
    { id: "graph.path@1", description: "Where a source line sits relative to the investigated operation: the enclosing function, its relation to the operation's path (handler, direct, transitive, conditional, dispatch, unreached, uncertain, outside-function, test), the call chain from the handler with call-site lines, and the approved test runs that executed it.", input: { type: "object", properties: { path: { type: "string" }, line: { type: "integer", minimum: 1 } }, required: ["path", "line"], additionalProperties: false }, sideEffect: "none" },
    { id: "graph.inputs@1", description: "The investigated operation's declared request fields (from the request message), and for each the first line of a function on its path that names it, or none. Deterministic; a name is not data flow.", input: { type: "object", properties: {}, additionalProperties: false }, sideEffect: "none" },
    { id: "source.read@1", description: "Read lines of a file of the pinned checkout, numbered. At most 200 lines per read.", input: { type: "object", properties: { path: { type: "string" }, from: { type: "integer", minimum: 1 }, to: { type: "integer", minimum: 1 } }, required: ["path"], additionalProperties: false }, sideEffect: "none" },
    { id: "source.search@1", description: "Search the pinned checkout for a literal text (case-sensitive), optionally under a directory. Returns up to 40 matching lines as path:line: text.", input: { type: "object", properties: { text: { type: "string", minLength: 2 }, under: { type: "string" } }, required: ["text"], additionalProperties: false }, sideEffect: "none" },
    {
      id: "finding.propose@1",
      description: "Propose one finding (appworks.capability-findings/1): {id, kind: 'relationship'|'classification'|'unknown', subject, statement, citations: [{path, line, quote}], relation and object (relationship), classification (classification: business-capability, transport-wrapper, infrastructure or internal), question (unknown)}. It is checked at once against the source and the graph.",
      input: { type: "object", properties: { finding: { type: "object" } }, required: ["finding"], additionalProperties: false },
      sideEffect: "workspace-state"
    }
  ];
}

class Source {
  private files?: string[];
  constructor(private readonly root: string) {}

  read(path: string, from = 1, to?: number): string {
    const lines = readRepositoryFile(this.root, path).split("\n");
    const start = Math.max(1, from);
    const end = Math.min(lines.length, to ?? start + 199, start + 199);
    if (start > lines.length) throw new Error(`${path} has ${lines.length} lines`);
    return [`${path} lines ${start}-${end} of ${lines.length}`, ...lines.slice(start - 1, end).map((l, i) => `${start + i}: ${l}`)].join("\n");
  }

  private list(): string[] {
    if (this.files) return this.files;
    const out: string[] = [];
    const walk = (rel: string) => {
      for (const name of readdirSync(join(this.root, rel)).sort()) {
        const path = rel ? `${rel}/${name}` : name;
        const stat = lstatSync(join(this.root, path));
        if (stat.isSymbolicLink()) continue;
        if (stat.isDirectory()) {
          if (!SKIP_DIRS.has(name)) walk(path);
        } else if (stat.isFile() && stat.size <= MAX_SEARCH_FILE) out.push(path);
      }
    };
    walk("");
    return (this.files = out);
  }

  search(text: string, under = ""): { hits: string[]; files: number } {
    const prefix = under.replace(/^\.?\/+/, "").replace(/\/+$/, "");
    const hits: string[] = [];
    let files = 0;
    for (const path of this.list()) {
      if (prefix && !(path === prefix || path.startsWith(`${prefix}/`))) continue;
      const body = readFileSync(join(this.root, path), "utf8");
      if (body.includes("\u0000") || !body.includes(text)) continue;
      files++;
      body.split("\n").forEach((line, i) => {
        if (hits.length < 40 && line.includes(text)) hits.push(`${path}:${i + 1}: ${line.trim().slice(0, 240)}`);
      });
    }
    return { hits, files };
  }
}

/** Runs one investigation to its end. Never throws for the agent's behavior: that is recorded in the outcome. */
export async function investigate(options: InvestigateOptions): Promise<Investigation> {
  const limits = { ...INVESTIGATION_LIMITS, ...options.limits };
  const { graph, adapter } = options;
  const secrets = options.secrets ?? [];
  const question = options.question?.trim() || DEFAULT_QUESTION;
  const source = new Source(options.checkout);
  const actions = investigatorActions();
  const history: HistoryEntry[] = [];
  const turns: InvestigationTurn[] = [];
  const proposed = new Map<string, Finding>();
  const proposals: Investigation["proposals"] = [];
  const usage = { inputTokens: 0, outputTokens: 0 };
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let invalid = 0;
  let outcome: Investigation["outcome"] | undefined;

  if (!graph.nodes.some((n) => n.id === options.subject)) throw new AgentError("configuration", `${options.subject} is not a node of graph ${graph.digest}`);
  const subjectBrief = truncate(explainLines(explain(graph, options.subject)).join("\n"), 6_000);

  const request = (turn: number): AgentRequest => ({
    format: REQUEST_FORMAT,
    run: options.run,
    turn,
    task: `Investigate ${options.subject} in ${graph.application.name} at ${graph.application.revision ?? "the pinned revision"}. Question: ${question}`,
    context: {
      role: "investigator",
      application: graph.application,
      graph: graph.digest,
      subject: options.subject,
      subjectAsTheGraphHasIt: subjectBrief,
      proposals: [...proposed.values()].map((f) => ({ id: f.id, kind: f.kind })),
      refused: proposals.filter((p) => !p.accepted).slice(-5)
    },
    actions,
    // The request is stateless, so it carries the history; older results are summarized to keep it bounded.
    history: history.map((h, i) => (i < history.length - limits.keepResults ? { ...h, result: { status: h.result.status, summary: h.result.summary, ...(h.result.code ? { code: h.result.code } : {}) } } : h)),
    constraints: { remainingTurns: limits.maxTurns - turn + 1, rules: RULES }
  });

  const perform = (turn: number, d: Extract<AgentDecision, { kind: "action" }>): ActionOutcome => {
    const a = d.arguments;
    try {
      switch (d.action) {
        case "graph.node@1": {
          const id = String(a.id);
          if (!graph.nodes.some((n) => n.id === id)) return { status: "failed", code: "NOT_FOUND", summary: `${id} is not a node of the graph; use graph.find@1`, class: "workspace-read" };
          return { status: "succeeded", summary: `explained ${id}`, class: "workspace-read", data: truncate(explainLines(explain(graph, id)).join("\n"), limits.maxResultChars) };
        }
        case "graph.find@1": {
          const t = String(a.text).toLowerCase();
          const found = graph.nodes.filter((n) => n.id.toLowerCase().includes(t) || n.label.toLowerCase().includes(t));
          return { status: "succeeded", summary: `${found.length} nodes match ${String(a.text)}`, class: "workspace-read", data: found.slice(0, 40).map((n) => `${n.id}  [${n.kind}, ${n.status}]  ${n.label}`) };
        }
        case "graph.path@1": {
          const path = String(a.path);
          const line = Number(a.line);
          const text = source.read(path, line, line);
          const quote = text.split("\n")[1]?.replace(/^\d+: /, "").trim() ?? "";
          const r = resolveCitation(graph, options.checkout, { path, line, quote }, options.subject);
          const chain = (r.hops?.[0] ?? []).map((h) => `${h.from} -> ${h.to} (${h.dispatch}${h.nested ? ", nested" : ""} call at ${h.path}:${h.line})`);
          return { status: "succeeded", summary: `${path}:${line} is ${r.relation}${r.function ? ` in ${r.function}` : ""} for ${options.subject}`, class: "workspace-read", data: { relation: r.relation, function: r.function ?? null, line: quote, chain, paths: r.paths ?? 0, note: r.note ?? null, executedBy: r.executedBy ?? [] } };
        }
        case "graph.inputs@1": {
          const inputs = declaredInputs(graph, options.checkout, options.subject);
          if (!inputs) return { status: "succeeded", summary: `the graph records no declared request for ${options.subject}`, class: "workspace-read", data: [] };
          const unnamed = inputs.filter((i) => !i.namedAt).map((i) => i.name);
          return { status: "succeeded", summary: `${inputs.length} declared request field(s); ${unnamed.length ? `no function on the path names ${unnamed.join(", ")}` : "each is named on the path"}`, class: "workspace-read", data: inputs.map((i) => (i.namedAt ? `${i.name}: named at ${i.namedAt.path}:${i.namedAt.line} in ${i.namedAt.function}: ${i.namedAt.text}` : `${i.name}: declared; no function on this operation's path names it`)) };
        }
        case "source.read@1": {
          const text = source.read(String(a.path), typeof a.from === "number" ? a.from : 1, typeof a.to === "number" ? a.to : undefined);
          return { status: "succeeded", summary: text.split("\n")[0]!, class: "source-observation", data: truncate(text, limits.maxResultChars) };
        }
        case "source.search@1": {
          const r = source.search(String(a.text), typeof a.under === "string" ? a.under : "");
          return { status: "succeeded", summary: `${r.hits.length} lines in ${r.files} files contain the text${r.hits.length >= 40 ? " (first 40 shown; narrow with 'under')" : ""}`, class: "source-observation", data: r.hits };
        }
        case "finding.propose@1": {
          const f = a.finding as Finding;
          const checked = checkFinding(graph, options.checkout, f);
          const reasons = checked.reasons;
          proposals.push({ turn, id: typeof f?.id === "string" ? f.id : "", accepted: reasons.length === 0 && checked.uncertain.length === 0, reasons: [...reasons, ...checked.uncertain.map((u) => `uncertain: ${u}`)] });
          // Why the finding holds (or not): each citation's place, and the first call chain from the handler to it.
          const placed = checked.citations.map((c) => `${c.path}:${c.line} ${c.relation}${c.function ? ` in ${c.function}` : ""}${c.hops?.[0]?.length ? ` via ${c.hops[0].map((h) => `${h.path}:${h.line}`).join(" -> ")}` : ""}`).join("; ");
          if (reasons.length) return { status: "refused", code: "FINDING_REFUSED", summary: `finding ${String(f?.id)} does not hold: ${reasons.join("; ")}`, class: "none", ...(placed ? { data: placed } : {}) };
          proposed.set(f.id, f);
          if (checked.uncertain.length) return { status: "succeeded", code: "FINDING_UNCERTAIN", summary: `finding ${f.id} is recorded as uncertain, not established: ${checked.uncertain.join("; ")}. Cite the code on this operation's path that establishes it, under the same id, to replace it.`, class: "none", data: placed };
          return { status: "succeeded", summary: `finding ${f.id} holds against the source, the graph and this operation's path (${placed}) and is recorded`, class: "none" };
        }
      }
      return { status: "invalid", code: "ACTION_UNKNOWN", summary: `${d.action} is not an investigator action` };
    } catch (error) {
      return { status: "failed", code: "READ_FAILED", summary: redact((error as Error).message, secrets) };
    }
  };

  for (let turn = 1; turn <= limits.maxTurns && !outcome; turn++) {
    if (options.signal?.aborted) {
      outcome = { kind: "cancelled", reason: "the investigation was cancelled" };
      break;
    }
    const req = request(turn);
    let response: AgentResponse | undefined;
    for (let attempt = 0; ; attempt++) {
      try {
        response = await adapter.decide(req, { ...(options.signal ? { signal: options.signal } : {}), timeoutMs: limits.decisionTimeoutMs });
        break;
      } catch (error) {
        const e = error instanceof AgentError ? error : new AgentError("unknown", (error as Error)?.message ?? String(error));
        if (!e.retryable || attempt >= limits.maxRetries || options.signal?.aborted) {
          turns.push({ turn, decision: null, outcome: { status: "failed", summary: redact(e.message, secrets), code: `AGENT_${e.kind.toUpperCase().replace(/-/g, "_")}` } });
          outcome = { kind: "failed", reason: `the agent failed (${e.kind}): ${redact(e.message, secrets)}` };
          break;
        }
        await sleep(e.options.retryAfterMs ?? Math.min(30_000, 1_000 * 2 ** attempt));
      }
    }
    if (!response) break;
    if (response.usage) {
      usage.inputTokens += response.usage.inputTokens ?? 0;
      usage.outputTokens += response.usage.outputTokens ?? 0;
    }
    const problems = validateResponse(response, req);
    const decision = problems.length ? null : response.decision;
    let result: ActionOutcome;
    if (!decision) {
      invalid++;
      result = { status: "invalid", code: problems[0]!.code, summary: problems.map((p) => p.message).join("; ") };
      if (invalid >= limits.maxInvalid) outcome = { kind: "failed", reason: `${invalid} invalid decisions` };
    } else if (decision.kind === "finish") {
      result = { status: "succeeded", summary: `finished: ${decision.outcome}` };
      outcome = { kind: "finished", reason: `${decision.outcome}: ${redact(decision.rationale, secrets)}${decision.blockers?.length ? ` (blockers: ${decision.blockers.join("; ")})` : ""}` };
    } else if (decision.kind === "ask") {
      result = { status: "answered", summary: "No person is available during an investigation. Answer from the source, or record the question as an unknown finding.", class: "human-answer" };
    } else result = perform(turn, decision);
    const recorded = decision ? { ...decision, rationale: redact(decision.rationale, secrets) } : null;
    turns.push({ turn, decision: recorded, outcome: { status: result.status, summary: result.summary, ...(result.code ? { code: result.code } : {}) }, ...(response.usage ? { usage: response.usage } : {}) });
    history.push({ turn, decision: recorded, result });
  }
  outcome ??= { kind: "exhausted", reason: `the investigation used its ${limits.maxTurns} turns` };

  const findings: FindingsDocument = {
    format: FINDINGS_FORMAT,
    revision: graph.application.revision ?? "",
    producer: { kind: "agent", name: INVESTIGATOR, ...(adapter.identity.model ? { model: adapter.identity.model } : {}) },
    findings: [...proposed.values()].sort((x, y) => (x.id < y.id ? -1 : 1))
  };
  return {
    format: INVESTIGATION_FORMAT,
    application: graph.application,
    graph: graph.digest,
    subject: options.subject,
    question,
    agent: adapter.identity,
    investigator: INVESTIGATOR,
    instructions: (() => {
      const first = request(1);
      return digestOf({ task: first.task, subject: first.context.subjectAsTheGraphHasIt, actions: first.actions, rules: first.constraints.rules });
    })(),
    limits,
    turns,
    outcome,
    proposals,
    findings,
    usage,
    scope: { reads: "pinned-checkout-and-graph", writes: "none", executes: "nothing", network: "the agent's provider only" }
  };
}
