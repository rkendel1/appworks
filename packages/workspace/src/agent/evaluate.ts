/**
 * Scoring investigations against an adjudicated reference. Deterministic and read-only: it re-checks every proposal a
 * transcript holds with the checks of today (the caller supplies them, bound to a graph and the pinned checkout) and
 * matches what was found against facts a person adjudicated. It does not decide whether an unmatched finding is right:
 * those are listed for a person. It does not reward finding count: a fact found twice counts once, and a wrong claim
 * that was kept counts against the run.
 */
import type { CitationResolution, Finding } from "@appport/capability-graph";
import type { Investigation } from "./investigator.js";

export const REFERENCE_FORMAT = "appworks.investigation-reference/1" as const;
export const EVALUATION_FORMAT = "appworks.investigation-evaluation/1" as const;

/** How a finding is recognised as a statement of a fact. Every given field must hold. Regexes are case-insensitive. */
export interface FactMatch {
  kind?: Finding["kind"];
  relation?: string;
  /** A regex, against the whole classification. */
  classification?: string;
  /** Against the object: its node id, or its kind:key. */
  object?: string;
  /** Against the statement, question, object label and the cited paths and quotes. */
  mentions?: string;
  /** Against the cited paths. */
  cites?: string;
}

export interface ReferenceFact {
  id: string;
  description: string;
  /** A required fact is one a competent investigation of the subject should establish. */
  required: boolean;
  /** Where the fact was first established: "manual", a run, or a person's adjudication. */
  origin: string;
  /** Kept as unknown is the right answer: the source does not settle it. */
  expected: "established" | "unknown";
  match: FactMatch;
}

export interface InvestigationReference {
  format: typeof REFERENCE_FORMAT;
  subject: string;
  /** The revision the facts were adjudicated at. */
  revision: string;
  adjudicatedBy: string;
  adjudicatedAt: string;
  note?: string;
  facts: ReferenceFact[];
  /** Claims that are wrong about the subject. Kept, they count against a run; refused, they show the checks working. */
  wrong: Array<{ id: string; description: string; match: FactMatch }>;
}

/** The checks of today, for one finding: bound by the caller to the graph and the pinned checkout. */
export type Recheck = (f: Finding) => { reasons: string[]; uncertain: string[]; citations: CitationResolution[] };

export type RefusalClass = "off-path" | "citation" | "irrelevant-citation" | "structural";

export interface ProposalVerdict {
  turn: number;
  id: string;
  /** As the transcript recorded it, under the checks the run had. */
  recorded: "accepted" | "uncertain" | "refused";
  /** Under the checks of today. Absent without a recheck. */
  now?: "accepted" | "uncertain" | "refused";
  classes: RefusalClass[];
  reasons: string[];
  relations: string[];
  facts: string[];
  wrong: string[];
}

export interface RunScore {
  format: typeof EVALUATION_FORMAT;
  run: string;
  subject: string;
  graph: string;
  revision: string;
  agent: Investigation["agent"];
  investigator: string;
  instructions: string | null;
  question: string;
  outcome: Investigation["outcome"];
  turns: number;
  usage: Investigation["usage"];
  proposals: ProposalVerdict[];
  /** Per reference fact: established by a finding the run kept, only proposed (uncertain or refused), or missed. */
  facts: Array<{ id: string; required: boolean; expected: ReferenceFact["expected"]; result: "established" | "kept-unknown" | "uncertain" | "refused" | "missed"; by: string[] }>;
  metrics: {
    requiredFound: number;
    required: number;
    manualRediscovered: number;
    manual: number;
    /** Final findings, judged by today's checks when a recheck was given. */
    kept: { accepted: number; uncertain: number; refused: number };
    /** Wrong claims the run kept (bad) and wrong claims its checks refused. */
    wrongKept: string[];
    wrongRefused: string[];
    /** Findings that match no fact and no wrong claim: for a person to adjudicate, not scored. */
    unadjudicated: string[];
    abstentions: number;
    refusalClasses: Record<RefusalClass, number>;
    citationRelations: Record<string, number>;
    invalidTurns: number;
    /** Invalid or failed turns that the next turn recovered from (a valid action). */
    recovered: number;
    /** Proposals whose verdict changed between the run's checks and today's. */
    verdictChanged: string[];
  };
}

/** A finding as read for matching: any kind, any field. */
interface Loose {
  kind: string;
  relation?: string;
  classification?: string;
  object?: string | { kind: string; key: string; label: string };
  statement?: string;
  question?: string;
  citations?: Array<{ path: string; line: number; quote: string }>;
}

function textOf(f: Loose): string {
  const object = typeof f.object === "string" ? f.object : f.object ? `${f.object.kind}:${f.object.key} ${f.object.label}` : "";
  const cites = (f.citations ?? []).map((c) => `${c.path}:${c.line} ${c.quote}`).join("\n");
  return [f.statement ?? "", f.question ?? "", object, cites].join("\n");
}

export function matches(finding: Finding, m: FactMatch): boolean {
  const f = finding as Loose;
  if (m.kind && f.kind !== m.kind) return false;
  if (m.relation && f.relation !== m.relation) return false;
  if (m.classification && !new RegExp(`^(?:${m.classification})$`, "i").test(f.classification ?? "")) return false;
  if (m.object) {
    const o = typeof f.object === "string" ? f.object : f.object ? `${f.object.kind}:${f.object.key}` : "";
    if (!new RegExp(m.object, "i").test(o)) return false;
  }
  if (m.mentions && !new RegExp(m.mentions, "i").test(textOf(f))) return false;
  if (m.cites && !(f.citations ?? []).some((c) => new RegExp(m.cites!, "i").test(c.path))) return false;
  return true;
}

export function refusalClass(reason: string): RefusalClass {
  if (/does not reach|not on this operation's path|is in a function on this operation's path that/.test(reason)) return "off-path";
  if (/the line does not contain|quote is too short|no such file|past the end|is not a file|outside the checkout/.test(reason)) return "citation";
  if (/no cited line (names|of|naming)|a classification cites|none of its citations/.test(reason)) return "irrelevant-citation";
  return "structural";
}

const verdictOf = (reasons: string[], uncertain: string[]): ProposalVerdict["recorded"] => (reasons.length ? "refused" : uncertain.length ? "uncertain" : "accepted");

/** The finding a proposal turn carried. */
function proposed(t: Investigation, turn: number): Finding | undefined {
  const d = t.turns.find((x) => x.turn === turn)?.decision as { arguments?: { finding?: Finding } } | null | undefined;
  return d?.arguments?.finding;
}

export function scoreInvestigation(t: Investigation, ref: InvestigationReference, options: { run: string; recheck?: Recheck }): RunScore {
  if (ref.format !== REFERENCE_FORMAT) throw new Error(`reference format ${String(ref.format)} is not ${REFERENCE_FORMAT}`);
  if (t.subject !== ref.subject) throw new Error(`the investigation is of ${t.subject}, the reference of ${ref.subject}`);
  const proposals: ProposalVerdict[] = t.proposals.map((p) => {
    const f = proposed(t, p.turn);
    const recordedUncertain = p.reasons.filter((r) => r.startsWith("uncertain: "));
    const recorded = verdictOf(p.reasons.filter((r) => !r.startsWith("uncertain: ")), recordedUncertain);
    const checked = f && options.recheck ? options.recheck(f) : undefined;
    const reasons = checked ? checked.reasons : p.reasons.filter((r) => !r.startsWith("uncertain: "));
    return {
      turn: p.turn,
      id: p.id,
      recorded,
      ...(checked ? { now: verdictOf(checked.reasons, checked.uncertain) } : {}),
      classes: [...new Set(reasons.map(refusalClass))],
      reasons: checked ? [...checked.reasons, ...checked.uncertain.map((u) => `uncertain: ${u}`)] : p.reasons,
      relations: (checked?.citations ?? []).map((c) => c.relation),
      facts: f ? ref.facts.filter((x) => matches(f, x.match)).map((x) => x.id) : [],
      wrong: f ? ref.wrong.filter((x) => matches(f, x.match)).map((x) => x.id) : [],
    };
  });
  // A finding's last proposal decides it: a later proposal under the same id replaces an earlier one.
  const last = new Map<string, ProposalVerdict>();
  for (const p of proposals) last.set(p.id, p);
  const final = [...last.values()];
  const verdict = (p: ProposalVerdict) => p.now ?? p.recorded;
  const facts = ref.facts.map((x) => {
    const by = final.filter((p) => p.facts.includes(x.id));
    const kept = by.filter((p) => verdict(p) === "accepted");
    const findingKind = (p: ProposalVerdict) => proposed(t, p.turn)?.kind;
    const result: RunScore["facts"][number]["result"] = kept.some((p) => findingKind(p) !== "unknown")
      ? "established"
      : kept.length
        ? "kept-unknown"
        : by.some((p) => verdict(p) === "uncertain")
          ? "uncertain"
          : by.length
            ? "refused"
            : "missed";
    return { id: x.id, required: x.required, expected: x.expected, result, by: by.map((p) => p.id) };
  });
  const found = (f: (typeof facts)[number]) => (f.expected === "unknown" ? f.result === "kept-unknown" || f.result === "established" : f.result === "established");
  const classes: Record<RefusalClass, number> = { "off-path": 0, citation: 0, "irrelevant-citation": 0, structural: 0 };
  for (const p of proposals) if (verdict(p) === "refused") for (const c of p.classes) classes[c]++;
  const relations: Record<string, number> = {};
  for (const p of final) if (verdict(p) !== "refused") for (const r of p.relations) relations[r] = (relations[r] ?? 0) + 1;
  let invalid = 0;
  let recovered = 0;
  t.turns.forEach((turn, i) => {
    if (turn.outcome.status !== "invalid" && !(turn.outcome.status === "failed" && turn.decision)) return;
    invalid++;
    const next = t.turns[i + 1];
    if (next && next.outcome.status !== "invalid" && next.decision) recovered++;
  });
  const manual = ref.facts.filter((x) => x.origin === "manual");
  return {
    format: EVALUATION_FORMAT,
    run: options.run,
    subject: t.subject,
    graph: t.graph,
    revision: t.application.revision ?? "",
    agent: t.agent,
    investigator: t.investigator,
    instructions: t.instructions ?? null,
    question: t.question,
    outcome: t.outcome,
    turns: t.turns.length,
    usage: t.usage,
    proposals,
    facts,
    metrics: {
      requiredFound: facts.filter((f) => f.required && found(f)).length,
      required: facts.filter((f) => f.required).length,
      manualRediscovered: facts.filter((f) => manual.some((m) => m.id === f.id) && found(f)).length,
      manual: manual.length,
      kept: { accepted: final.filter((p) => verdict(p) === "accepted").length, uncertain: final.filter((p) => verdict(p) === "uncertain").length, refused: final.filter((p) => verdict(p) === "refused").length },
      wrongKept: final.filter((p) => verdict(p) !== "refused" && p.wrong.length).map((p) => p.id),
      wrongRefused: proposals.filter((p) => verdict(p) === "refused" && p.wrong.length).map((p) => p.id),
      unadjudicated: final.filter((p) => verdict(p) !== "refused" && !p.facts.length && !p.wrong.length).map((p) => p.id),
      abstentions: final.filter((p) => verdict(p) !== "refused" && proposed(t, p.turn)?.kind === "unknown").length,
      refusalClasses: classes,
      citationRelations: relations,
      invalidTurns: invalid,
      recovered,
      verdictChanged: proposals.filter((p) => p.now && p.now !== p.recorded).map((p) => `${p.id}@${p.turn}: ${p.recorded} -> ${p.now}`),
    },
  };
}

/** Across runs: what held every time, what varied, and whether the runs saw the same inputs. */
export function compareRuns(scores: RunScore[]) {
  const same = (pick: (s: RunScore) => unknown) => new Set(scores.map((s) => JSON.stringify(pick(s)))).size <= 1;
  const ids = scores[0]?.facts.map((f) => f.id) ?? [];
  return {
    runs: scores.length,
    controlled: { graph: same((s) => s.graph), revision: same((s) => s.revision), agent: same((s) => s.agent), instructions: same((s) => s.instructions), question: same((s) => s.question) },
    facts: ids.map((id) => {
      const results = scores.map((s) => s.facts.find((f) => f.id === id)!.result);
      return { id, results, stable: new Set(results).size === 1 };
    }),
    tokens: scores.map((s) => s.usage.inputTokens + s.usage.outputTokens),
    turns: scores.map((s) => s.turns),
  };
}

export function evaluationLines(scores: RunScore[]): string[] {
  const lines: string[] = [];
  for (const s of scores) {
    const m = s.metrics;
    lines.push(`run ${s.run}: ${s.outcome.kind} in ${s.turns} turns; tokens in ${s.usage.inputTokens} out ${s.usage.outputTokens}`);
    lines.push(`  graph ${s.graph.slice(0, 19)}… revision ${s.revision.slice(0, 12)} agent ${s.agent.provider}/${s.agent.model} instructions ${s.instructions ? `${s.instructions.slice(0, 19)}…` : "(not recorded)"}`);
    lines.push(`  required facts ${m.requiredFound}/${m.required}; manual rediscovered ${m.manualRediscovered}/${m.manual}; abstentions ${m.abstentions}`);
    lines.push(`  findings kept: ${m.kept.accepted} accepted, ${m.kept.uncertain} uncertain, ${m.kept.refused} refused by today's checks`);
    lines.push(`  wrong kept ${JSON.stringify(m.wrongKept)}; wrong refused ${JSON.stringify(m.wrongRefused)}; unadjudicated ${JSON.stringify(m.unadjudicated)}`);
    lines.push(`  refusals ${JSON.stringify(m.refusalClasses)}; citation relations ${JSON.stringify(m.citationRelations)}; invalid turns ${m.invalidTurns} (recovered ${m.recovered})`);
    if (m.verdictChanged.length) lines.push(`  verdicts changed since the run: ${m.verdictChanged.join("; ")}`);
    for (const f of s.facts) lines.push(`  ${f.required ? "required" : "optional"} ${f.id}: ${f.result}${f.by.length ? ` (${f.by.join(", ")})` : ""}`);
  }
  if (scores.length > 1) {
    const c = compareRuns(scores);
    lines.push(`across ${c.runs} runs: inputs ${Object.entries(c.controlled).map(([k, v]) => `${k} ${v ? "same" : "DIFFERENT"}`).join(", ")}`);
    for (const f of c.facts) lines.push(`  ${f.id}: ${f.results.join(" / ")}${f.stable ? "" : "  (varies)"}`);
  }
  return lines;
}
