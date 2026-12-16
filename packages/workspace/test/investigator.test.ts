import { describe, expect, it } from "vitest";
import { AgentError, main, scriptedAgent, type AgentRequest } from "../src/index.js";
import { OPERATOR, VIEWER, advanceTo, notesRepository, openWorkspace, step, tempDir } from "./helpers.js";

const GET_NOTE = "operation:notes.v1.NoteService.GetNote";
const reads = { id: "get-note-reads-note", kind: "relationship", subject: GET_NOTE, relation: "reads", object: { kind: "data", key: "table:note", label: "table note" }, statement: "GetNote selects the note body from the note table." };
const act = (action: string, args: Record<string, unknown>, rationale = "look") => ({ kind: "action" as const, action, arguments: args, rationale });
const lastResult = (r: AgentRequest) => r.history.at(-1)!.result;

describe("the investigator", () => {
  it("places a line on the operation's path with its call chain, and lists the declared inputs the path names", async () => {
    const { mirror } = notesRepository();
    const ws = await openWorkspace();
    try {
      const id = await advanceTo(ws, mirror, "assess");
      await step(ws, OPERATOR, id, "map");
      const agent = scriptedAgent([
        act("graph.path@1", { path: "store/store.go", line: 13 }),
        (r: AgentRequest) => {
          const data = lastResult(r).data as { relation: string; function: string; chain: string[] };
          expect(["direct", "transitive"]).toContain(data.relation);
          expect(data.function).toMatch(/GetNote$/);
          expect(data.chain.length).toBeGreaterThan(0);
          expect(data.chain[0]).toMatch(/direct call at server\/service\.go:\d+/);
          return act("graph.inputs@1", {});
        },
        (r: AgentRequest) => {
          expect(lastResult(r).status).toBe("succeeded");
          expect(String(lastResult(r).summary)).toMatch(/declared request field/);
          return { kind: "finish", outcome: "done", rationale: "placed" };
        }
      ]);
      await (await ws.investigate(OPERATOR, id, { subject: GET_NOTE }, { adapter: agent, secrets: [] })).done;
      expect(agent.requests).toHaveLength(3);
    } finally {
      await ws.close();
    }
  });

  it("reads the graph and the source, has every proposal checked at once, and hands back only findings that hold", async () => {
    const { mirror } = notesRepository();
    const ws = await openWorkspace();
    try {
      const id = await advanceTo(ws, mirror, "assess");
      await step(ws, OPERATOR, id, "map");
      const agent = scriptedAgent([
        act("graph.node@1", { id: GET_NOTE }),
        act("source.search@1", { text: "FROM note" }),
        act("source.read@1", { path: "store/store.go", from: 10, to: 15 }),
        // A wrong line: refused, with the reason handed back on the next turn.
        act("finding.propose@1", { finding: { ...reads, citations: [{ path: "store/store.go", line: 12, quote: "SELECT body FROM note" }] } }),
        (r: AgentRequest) => {
          expect(lastResult(r)).toMatchObject({ status: "refused", code: "FINDING_REFUSED" });
          expect(lastResult(r).summary).toMatch(/store\/store\.go:12/);
          return act("finding.propose@1", { finding: { ...reads, citations: [{ path: "store/store.go", line: 13, quote: "SELECT body FROM note WHERE name = ?" }] } });
        },
        act("finding.propose@1", { finding: { id: "who-may-read", kind: "unknown", subject: GET_NOTE, question: "Who may read a note?", statement: "The handler checks nothing visible in this repository.", citations: [{ path: "store/store.go", line: 12, quote: "func (s *Store) GetNote" }] } }),
        // Reads stay inside the checkout; an unknown action is invalid, not executed.
        act("source.read@1", { path: "../../../etc/passwd" }),
        act("shell.run@1", { command: "id" }),
        { kind: "ask", question: "Is auth done by a proxy?", rationale: "unclear" },
        (r: AgentRequest) => {
          expect(lastResult(r).status).toBe("answered");
          expect(r.context.proposals).toEqual([{ id: "get-note-reads-note", kind: "relationship" }, { id: "who-may-read", kind: "unknown" }]);
          return { kind: "finish", outcome: "done", rationale: "answered as far as the source allows" };
        }
      ]);
      await expect(ws.investigate(VIEWER, id, { subject: GET_NOTE }, { adapter: agent, secrets: [] })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
      const p = await (await ws.investigate(OPERATOR, id, { subject: GET_NOTE }, { adapter: agent, secrets: [] })).done;
      expect(p.stage).toBe("assessment-completed");

      // Every request offered read-only actions and the investigator's rules; the subject came as the graph has it.
      expect(agent.requests[0]!.actions.map((a) => a.id)).toEqual(["graph.node@1", "graph.find@1", "graph.path@1", "graph.inputs@1", "source.read@1", "source.search@1", "finding.propose@1"]);
      expect(agent.requests[0]!.actions.filter((a) => a.id !== "finding.propose@1").every((a) => a.sideEffect === "none")).toBe(true);
      expect(String(agent.requests[0]!.context.subjectAsTheGraphHasIt)).toMatch(/why it exists:/);
      expect(agent.requests[2]!.history.at(-1)!.result.data).toEqual(expect.arrayContaining([expect.stringMatching(/^store\/store\.go:13: .*SELECT body FROM note/)]));
      expect(String(agent.requests[3]!.history.at(-1)!.result.data)).toMatch(/\n13: \t+row := s\.db\.QueryRowContext\(ctx, "SELECT body FROM note/);

      const artifacts = await ws.records<{ kind: string; summary: Record<string, unknown>; id: string }>(OPERATOR, "Artifact", id);
      const transcript = artifacts.find((a) => a.kind === "investigation")!;
      expect(transcript.summary).toMatchObject({ subject: GET_NOTE, turns: 10, findings: 2, refused: 1, outcome: { kind: "finished" } });
      const body = (await ws.artifact<{ turns: Array<{ outcome: { status: string; code?: string } }> }>(OPERATOR, transcript.id))!.body;
      expect(body.turns.map((t) => t.outcome.status)).toEqual(["succeeded", "succeeded", "succeeded", "refused", "succeeded", "succeeded", "failed", "invalid", "answered", "succeeded"]);
      expect(body.turns[6]!.outcome.code).toBe("READ_FAILED");

      // The findings enter the graph only by mapping, re-checked, with the investigator and its model as producer.
      await step(ws, OPERATOR, id, "map");
      const g = await ws.graph(OPERATOR, id);
      expect(g.body.findings.accepted.map((f) => [f.id, f.producer])).toEqual([
        ["get-note-reads-note", { kind: "agent", name: "appworks-investigator@1", model: "scripted" }],
        ["who-may-read", { kind: "agent", name: "appworks-investigator@1", model: "scripted" }]
      ]);
      // The static reading infers the same read from the SELECT on GetNote's path; the finding joins it as agent evidence.
      const read = g.body.edges.find((e) => e.id === `reads:${GET_NOTE}->data:table:note`)!;
      expect(read).toMatchObject({ status: "inferred", layer: "capability" });
      expect(read.evidence).toContain("finding:get-note-reads-note");
    } finally {
      await ws.close();
    }
  });

  it("stops within its bounds and records why: turns, invalid decisions, a failing provider", async () => {
    const { mirror } = notesRepository();
    const ws = await openWorkspace();
    try {
      const id = await advanceTo(ws, mirror, "assess");
      await step(ws, OPERATOR, id, "map");
      const summary = async () => (await ws.records<{ kind: string; summary: Record<string, unknown> }>(OPERATOR, "Artifact", id)).filter((a) => a.kind === "investigation").at(-1)!.summary;

      const looping = scriptedAgent(Array.from({ length: 10 }, () => act("graph.find@1", { text: "note" })));
      let p = await (await ws.investigate(OPERATOR, id, { subject: GET_NOTE }, { adapter: looping, secrets: [], limits: { maxTurns: 3 } })).done;
      expect(await summary()).toMatchObject({ turns: 3, outcome: { kind: "exhausted" }, findings: 0 });
      expect(p.condition.reasons.map((r) => r.code)).toContain("INVESTIGATION_EXHAUSTED");

      const invalid = scriptedAgent([act("nope@1", {}), act("nope@1", {}), act("nope@1", {})]);
      await (await ws.investigate(OPERATOR, id, { subject: GET_NOTE }, { adapter: invalid, secrets: [] })).done;
      expect(await summary()).toMatchObject({ turns: 3, outcome: { kind: "failed", reason: "3 invalid decisions" } });

      const secret = "sk-ant-abcdefghijklmnopqrstuvwxyz0123";
      const refusing = scriptedAgent([new AgentError("authentication", `bad key ${secret}`)]);
      p = await (await ws.investigate(OPERATOR, id, { subject: GET_NOTE }, { adapter: refusing, secrets: [secret] })).done;
      const failed = await summary();
      expect(failed).toMatchObject({ turns: 1, outcome: { kind: "failed" } });
      expect(JSON.stringify(failed)).not.toContain(secret);

      await expect(ws.investigate(OPERATOR, id, { subject: "operation:nope" }, { adapter: looping, secrets: [] }).then((s) => s.done)).rejects.toMatchObject({ code: "NOT_FOUND" });
    } finally {
      await ws.close();
    }
  });

  it("runs from the command line and maps what it found", async () => {
    const { mirror } = notesRepository();
    const home = tempDir("ws-investigate-cli-");
    const ws = await openWorkspace({ home });
    const id = await advanceTo(ws, mirror, "assess");
    await step(ws, OPERATOR, id, "map");
    await ws.close();
    const agent = scriptedAgent([act("finding.propose@1", { finding: { ...reads, citations: [{ path: "store/store.go", line: 13, quote: "SELECT body FROM note" }] } }), { kind: "finish", outcome: "done", rationale: "done" }]);
    const out: string[] = [];
    const code = await main(["agent", "investigate", id, "--subject", GET_NOTE], { out: (t) => void out.push(t), err: () => {} }, { home, principal: OPERATOR, env: {}, agent });
    expect(code).toBe(0);
    expect(out.join("\n")).toMatch(/1 finding\(s\) held, 0 proposal\(s\) refused/);
    expect(out.join("\n")).toMatch(/accepted  get-note-reads-note .*\[agent appworks-investigator@1\]/);
  });
});
