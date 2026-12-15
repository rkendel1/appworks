import { describe, expect, it } from "vitest";
import type { Finding } from "@appport/capability-graph";
import { compareRuns, evaluationLines, matches, REFERENCE_FORMAT, refusalClass, scoreInvestigation, type InvestigationReference } from "../src/agent/evaluate.js";
import type { Investigation } from "../src/agent/investigator.js";

const subject = "operation:notes.GetNote";
const cite = (path: string, line = 1, quote = "x x x") => ({ path, line, quote });
const reads = (id: string, table: string, path = "store/note.go"): Finding => ({ id, kind: "relationship", subject, relation: "reads", object: { kind: "data", key: `table:${table}`, label: table }, statement: `reads ${table}`, citations: [cite(path)] }) as Finding;
const unknown = (id: string, question: string): Finding => ({ id, kind: "unknown", subject, statement: question, question, citations: [cite("api/note.go")] }) as Finding;

const reference: InvestigationReference = {
  format: REFERENCE_FORMAT,
  subject,
  revision: "r1",
  adjudicatedBy: "test",
  adjudicatedAt: "2026-12-15",
  facts: [
    { id: "F1.reads-note", description: "", required: true, origin: "manual", expected: "established", match: { relation: "reads", object: "table:note$" } },
    { id: "F2.reads-user", description: "", required: true, origin: "run", expected: "established", match: { relation: "reads", object: "table:user$" } },
    { id: "F3.paging-unknown", description: "", required: true, origin: "manual", expected: "unknown", match: { kind: "unknown", mentions: "page_size|paginat" } },
    { id: "F4.optional", description: "", required: false, origin: "run", expected: "established", match: { relation: "covered-by" } },
  ],
  wrong: [{ id: "W1.writes", description: "", match: { relation: "writes" } }],
};

/** A transcript whose turns propose the given findings, in order, with the verdicts recorded at the time. */
function transcript(steps: Array<{ finding?: Finding; recorded?: string[]; invalid?: boolean }>, extra: Partial<Investigation> = {}): Investigation {
  const turns = steps.map((s, i) =>
    s.invalid
      ? { turn: i + 1, decision: { kind: "action", action: "nope@1", arguments: {} }, outcome: { status: "invalid" as const, summary: "bad", code: "ACTION_UNKNOWN" } }
      : s.finding
        ? { turn: i + 1, decision: { kind: "action", action: "finding.propose@1", arguments: { finding: s.finding } }, outcome: { status: "succeeded" as const, summary: "" } }
        : { turn: i + 1, decision: { kind: "action", action: "source.read@1", arguments: {} }, outcome: { status: "succeeded" as const, summary: "" } },
  );
  const proposals = steps.flatMap((s, i) => (s.finding ? [{ turn: i + 1, id: s.finding.id, accepted: !(s.recorded ?? []).length, reasons: s.recorded ?? [] }] : []));
  return {
    format: "appworks.investigation/1",
    application: { revision: "r1" },
    graph: "sha256:g",
    subject,
    question: "q",
    agent: { provider: "fake", implementation: "fake@1", model: "m" },
    investigator: "appworks-investigator@1",
    instructions: "sha256:i",
    limits: {},
    turns,
    outcome: { kind: "finished", reason: "done" },
    proposals,
    findings: { findings: [] },
    usage: { inputTokens: 100, outputTokens: 10 },
    scope: {},
    ...extra,
  } as unknown as Investigation;
}

describe("investigation evaluation", () => {
  it("matches findings by meaning and classifies refusals", () => {
    expect(matches(reads("a", "note"), reference.facts[0]!.match)).toBe(true);
    expect(matches(reads("a", "notebook"), reference.facts[0]!.match)).toBe(false);
    expect(matches(unknown("u", "page_size is ignored"), reference.facts[2]!.match)).toBe(true);
    expect(matches(unknown("u", "who reads settings"), reference.facts[2]!.match)).toBe(false);
    expect(matches({ ...reads("a", "note"), kind: "classification", classification: "internal" } as unknown as Finding, { classification: "business-capability" })).toBe(false);
    expect(refusalClass("store/user.go:9 is in Store.Upsert, which this operation does not reach: reached by 1 other operation(s)")).toBe("off-path");
    expect(refusalClass("api/x.go:3: the line does not contain \"foo\"")).toBe("citation");
    expect(refusalClass("no cited line names the table user")).toBe("irrelevant-citation");
    expect(refusalClass("subject x is not a node of this graph")).toBe("structural");
  });

  it("scores against today's checks, keeps the run's own verdict, and does not reward repetition", () => {
    const t = transcript([
      { finding: reads("reads.note", "note") },
      { invalid: true },
      { finding: reads("reads.user", "user", "store/upsert.go") },
      { finding: reads("reads.note.again", "note") },
      { finding: { ...reads("writes.note", "note"), relation: "writes" } as Finding, recorded: ["no cited line naming note is in a function on this operation's path that writes data: none"] },
      { finding: unknown("paging", "page_size is declared but ignored") },
    ]);
    // Today the user citation is off the path; everything else holds.
    const recheck = (f: Finding) =>
      f.id === "reads.user"
        ? { reasons: ["store/upsert.go:1 is in Store.Upsert, which this operation does not reach: x"], uncertain: [], citations: [{ relation: "unreached" }] as never }
        : (f as { relation?: string }).relation === "writes"
          ? { reasons: ["no cited line naming note is in a function on this operation's path that writes data: none"], uncertain: [], citations: [] }
          : { reasons: [], uncertain: [], citations: [{ relation: "direct" }] as never };
    const s = scoreInvestigation(t, reference, { run: "r", recheck });
    const fact = (id: string) => s.facts.find((f) => f.id === id)!;
    expect(fact("F1.reads-note").result).toBe("established");
    expect(fact("F1.reads-note").by).toEqual(["reads.note", "reads.note.again"]);
    expect(fact("F2.reads-user").result).toBe("refused");
    expect(fact("F3.paging-unknown").result).toBe("kept-unknown");
    expect(fact("F4.optional").result).toBe("missed");
    expect(s.metrics.requiredFound).toBe(2);
    expect(s.metrics.required).toBe(3);
    expect(s.metrics.manualRediscovered).toBe(2);
    expect(s.metrics.wrongKept).toEqual([]);
    expect(s.metrics.wrongRefused).toEqual(["writes.note"]);
    expect(s.metrics.refusalClasses["off-path"]).toBe(2);
    expect(s.metrics.verdictChanged).toEqual(["reads.user@3: accepted -> refused"]);
    expect(s.metrics.unadjudicated).toEqual([]);
    expect(s.metrics.abstentions).toBe(1);
    expect(s.metrics.invalidTurns).toBe(1);
    expect(s.metrics.recovered).toBe(1);
    expect(s.metrics.citationRelations).toEqual({ direct: 3 });
    expect(s.instructions).toBe("sha256:i");
  });

  it("counts a wrong claim that was kept, and lists findings no fact covers for a person", () => {
    const t = transcript([{ finding: { ...reads("w", "note"), relation: "writes" } as Finding }, { finding: reads("reads.audit", "audit") }]);
    const s = scoreInvestigation(t, reference, { run: "r", recheck: () => ({ reasons: [], uncertain: [], citations: [] }) });
    expect(s.metrics.wrongKept).toEqual(["w"]);
    expect(s.metrics.unadjudicated).toEqual(["reads.audit"]);
  });

  it("an uncertain finding is not established, and a later proposal under the same id decides", () => {
    const t = transcript([{ finding: reads("reads.note", "note") }, { finding: reads("reads.note", "note") }]);
    let n = 0;
    const s = scoreInvestigation(t, reference, { run: "r", recheck: () => (n++ === 0 ? { reasons: [], uncertain: [], citations: [] } : { reasons: [], uncertain: ["not established"], citations: [] }) });
    expect(s.facts[0]!.result).toBe("uncertain");
    expect(s.metrics.kept).toEqual({ accepted: 0, uncertain: 1, refused: 0 });
  });

  it("without a recheck it scores the verdicts the run recorded", () => {
    const t = transcript([{ finding: reads("reads.note", "note"), recorded: ["uncertain: the lines naming note are not established"] }]);
    const s = scoreInvestigation(t, reference, { run: "r" });
    expect(s.proposals[0]!.now).toBeUndefined();
    expect(s.facts[0]!.result).toBe("uncertain");
  });

  it("refuses a reference of another subject and tells varied inputs from variance", () => {
    expect(() => scoreInvestigation(transcript([]), { ...reference, subject: "operation:other" }, { run: "r" })).toThrow(/reference of operation:other/);
    const a = scoreInvestigation(transcript([{ finding: reads("reads.note", "note") }]), reference, { run: "a" });
    const b = scoreInvestigation(transcript([], { graph: "sha256:other" }), reference, { run: "b" });
    const c = compareRuns([a, b]);
    expect(c.controlled.graph).toBe(false);
    expect(c.controlled.instructions).toBe(true);
    expect(c.facts[0]).toEqual({ id: "F1.reads-note", results: ["established", "missed"], stable: false });
    expect(evaluationLines([a, b]).join("\n")).toMatch(/graph DIFFERENT/);
  });
});
