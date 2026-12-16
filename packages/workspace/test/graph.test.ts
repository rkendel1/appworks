import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FINDINGS_FORMAT, type FindingsDocument } from "@appport/capability-graph";
import { main, perform, type Project, type StageEvent } from "../src/index.js";
import { OPERATOR, VIEWER, advanceTo, notesRepository, openWorkspace, step, tempDir } from "./helpers.js";

const GET_NOTE = "operation:notes.v1.NoteService.GetNote";
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } }).trim();

const document = (revision: string, producer = { kind: "agent" as const, name: "investigator", model: "test-model" }): FindingsDocument => ({
  format: FINDINGS_FORMAT,
  revision,
  producer,
  findings: [
    { id: "get-note-reads-note", kind: "relationship", subject: GET_NOTE, relation: "reads", object: { kind: "data", key: "table:note", label: "table note" }, statement: "GetNote reads the note table.", citations: [{ path: "store/store.go", line: 13, quote: "SELECT body FROM note WHERE name = ?" }] },
    { id: "made-up", kind: "relationship", subject: GET_NOTE, relation: "writes", object: { kind: "data", key: "table:audit", label: "table audit" }, statement: "GetNote writes an audit row.", citations: [{ path: "store/store.go", line: 13, quote: "INSERT INTO audit" }] }
  ]
});

/** Commits a change to the cited file on main and pushes it to the mirror: a new revision of the same application. */
function changeCitedFile(work: string, mirror: string): string {
  const path = join(work, "store/store.go");
  writeFileSync(path, "// moved down a line\n" + readFileSync(path, "utf8"));
  git(work, "add", "-A");
  git(work, "-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false", "commit", "-qm", "change the store");
  git(work, "push", "-q", mirror, "main");
  return git(work, "rev-parse", "HEAD");
}

describe("the capability graph as a workspace asset", () => {
  it("is built, stored, queried, reviewed and carried across revisions, preserving what was found before", async () => {
    const { work, mirror, sha } = notesRepository();
    const home = tempDir("ws-graph-home-");
    let ws = await openWorkspace({ home });
    let first = "";
    try {
      first = await advanceTo(ws, mirror, "assess");
      // Nothing to read before mapping.
      await expect(ws.graph(OPERATOR, first)).rejects.toMatchObject({ code: "EVIDENCE_MISSING" });

      // Findings are stored as submitted, for the pinned revision only.
      await expect(ws.submitFindings(OPERATOR, first, document("0".repeat(40)))).rejects.toMatchObject({ code: "REVISION_MISMATCH" });
      await expect(ws.submitFindings(OPERATOR, first, { format: "something-else" })).rejects.toMatchObject({ code: "INVALID_INPUT" });
      await expect(ws.submitFindings(VIEWER, first, document(sha))).rejects.toMatchObject({ code: "UNAUTHORIZED" });
      const submitted = await ws.submitFindings(OPERATOR, first, document(sha));
      expect(submitted.kind).toBe("findings");

      // Mapping reads the checkout, writes one artifact and does not move the project through the workflow.
      const mapped = (await step(ws, OPERATOR, first, "map")) as Project;
      expect(mapped.stage).toBe("assessment-completed");
      const events = await ws.records<StageEvent>(OPERATOR, "StageEvent", first);
      expect(events.at(-1)).toMatchObject({ step: "action", from: "assessment-completed", to: "assessment-completed" });

      const g = await ws.graph(OPERATOR, first);
      expect(g.record.kind).toBe("capability-graph");
      expect(g.record.digest).toBe(g.body.digest);
      expect(g.body.application.revision).toBe(sha);
      expect(g.body.findings.accepted.map((f) => [f.id, f.producer.name])).toEqual([["get-note-reads-note", "investigator"]]);
      expect(g.body.findings.rejected.map((f) => f.id)).toEqual(["made-up"]);
      expect(g.body.edges.every((e) => e.layer === (["reaches", "calls", "depends-on"].includes(e.kind) ? "call-graph" : "capability"))).toBe(true);
      expect(g.record.summary).toMatchObject({ findings: { accepted: 1, rejected: 1 } });
    } finally {
      await ws.close();
    }

    // The graph is durable: a reopened workspace (another process) reads the same graph.
    ws = await openWorkspace({ home });
    try {
      const reread = await ws.graph(OPERATOR, first);
      expect(reread.body.findings.accepted.map((f) => f.id)).toEqual(["get-note-reads-note"]);

      // The source changes: a new project at the new revision of the same repository.
      const next = changeCitedFile(work, mirror);
      const second = await advanceTo(ws, mirror, "assess");
      expect((await ws.project(OPERATOR, second)).revision!.sha).toBe(next);

      // Before re-mapping: exactly what the change means for what was understood.
      const affected = await ws.graphImpact(OPERATOR, second);
      expect(affected.graph).toBe(reread.record.id);
      expect(affected.changed).toEqual(["store/store.go"]);
      expect(affected.findings).toEqual(["get-note-reads-note"]);
      expect(affected.operations.length).toBeGreaterThan(0);

      // Re-mapping re-checks the earlier finding rather than carrying it: its citation moved, so it is stale and visible.
      const remapped = (await step(ws, OPERATOR, second, "map")) as Project;
      expect(remapped.condition.reasons.map((r) => r.code)).toContain("FINDINGS_STALE");
      const after = await ws.graph(OPERATOR, second);
      expect(after.body.previous).toBe(reread.body.digest);
      expect(after.body.findings.stale.map((f) => f.id)).toEqual(["get-note-reads-note"]);

      // The previous understanding is preserved, and the difference explained.
      const history = await ws.graphHistory(OPERATOR, second);
      expect(history.map((h) => h.sha)).toEqual([reread.body.application.revision, next]);
      const diff = await ws.graphDiff(OPERATOR, second);
      expect(diff.successor).toBe(true);
      expect(diff.files.changed).toEqual(["store/store.go"]);
      expect(diff.findings.stale.map((f) => f.id)).toEqual(["get-note-reads-note"]);
      // The read is read again from the source; the stale finding's evidence does not come with it.
      expect((await ws.graph(OPERATOR, second)).body.edges.find((e) => e.id === `reads:${GET_NOTE}->data:table:note`)!.evidence).not.toContain("finding:get-note-reads-note");
      // The first project's graph is untouched.
      expect((await ws.graph(OPERATOR, first)).body.digest).toBe(reread.body.digest);

      // A person reviews a finding of the first revision: authority, a reason, and a known finding are required.
      await expect(perform(ws, VIEWER, first, "review-finding", { finding: "get-note-reads-note", verdict: "rejected", note: "x" })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
      await expect(ws.reviewFinding(OPERATOR, first, { finding: "get-note-reads-note", verdict: "rejected" })).rejects.toMatchObject({ code: "INVALID_INPUT" });
      await expect(ws.reviewFinding(OPERATOR, first, { finding: "no-such", verdict: "accepted" })).rejects.toMatchObject({ code: "NOT_FOUND" });
      const review = await ws.reviewFinding(OPERATOR, first, { finding: "get-note-reads-note", verdict: "rejected", note: "selects body only; the table is right but the claim was not checked" });
      expect(review).toMatchObject({ kind: "finding-review", status: "rejected", graph: reread.body.digest, by: OPERATOR.id });
      // The review is a decision until the graph is rebuilt; the rebuilt graph applies it and records it.
      await step(ws, OPERATOR, first, "map");
      const reviewed = await ws.graph(OPERATOR, first);
      expect(reviewed.body.findings.accepted).toEqual([]);
      expect(reviewed.body.findings.rejected.find((r) => r.id === "get-note-reads-note")!.reasons[0]).toMatch(/^rejected in review by local:operator/);
      expect(reviewed.body.findings.reviews).toHaveLength(1);
      // Both graphs of the first revision stay in the history.
      expect((await ws.graphHistory(OPERATOR, first)).filter((h) => h.project === first)).toHaveLength(2);
    } finally {
      await ws.close();
    }
  });

  it("is refused before an assessment exists", async () => {
    const { mirror } = notesRepository();
    const ws = await openWorkspace();
    try {
      const id = await advanceTo(ws, mirror, "discover");
      await expect(step(ws, OPERATOR, id, "map")).rejects.toMatchObject({ code: "INVALID_TRANSITION" });
    } finally {
      await ws.close();
    }
  });
});

describe("the graph from the command line", () => {
  it("submits findings, maps, explains, lists findings, reviews one and shows the history", async () => {
    const { mirror, sha } = notesRepository();
    const home = tempDir("ws-graph-cli-");
    const cli = async (...argv: string[]) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await main(argv, { out: (t: string) => void out.push(t), err: (t: string) => void err.push(t) }, { home, principal: OPERATOR, env: {} });
      return { code, out: out.join("\n"), err: err.join("\n") };
    };
    const id = JSON.parse((await cli("project", "create", "--git", mirror, "--owner", "example", "--name", "notes", "--ref", "main", "--json")).out).id as string;
    for (const s of ["acquire", "pin", "inspect", "discover", "assess"]) expect((await cli("project", s, id)).code).toBe(0);
    expect((await cli("project", "graph", id)).code).not.toBe(0); // nothing mapped yet
    expect((await cli("project", "show", id)).out).toMatch(/appworks project map /);

    const file = join(tempDir("ws-graph-findings-"), "findings.json");
    writeFileSync(file, JSON.stringify(document(sha)));
    expect((await cli("project", "submit-findings", id, "--file", file)).code).toBe(0);
    expect((await cli("project", "map", id)).code).toBe(0);

    const summary = await cli("project", "graph", id);
    expect(summary.out).toMatch(/capability relationships, \d+ call-graph \(implementation evidence\)/);
    expect(summary.out).toMatch(/findings: 1 accepted .* 1 rejected/);
    const explained = await cli("project", "graph", id, "explain", GET_NOTE);
    expect(explained.code).toBe(0);
    expect(explained.out).toMatch(/why it exists:/);
    expect(explained.out).toMatch(/reads -> data:table:note/);
    const findings = await cli("project", "graph", id, "findings");
    expect(findings.out).toMatch(/accepted  get-note-reads-note .*\[agent investigator\]/);
    expect(findings.out).toMatch(/rejected  made-up .*INSERT INTO audit/);
    expect((await cli("project", "review-finding", id, "--finding", "get-note-reads-note", "--verdict", "accepted", "--note", "checked")).code).toBe(0);
    expect((await cli("project", "map", id)).code).toBe(0);
    expect((await cli("project", "graph", id, "findings")).out).toMatch(/review    get-note-reads-note  accepted by local:operator/);
    const history = await cli("project", "graph", id, "history", "--json");
    expect(JSON.parse(history.out)).toHaveLength(2);
    expect((await cli("project", "graph", id, "diff")).out).toMatch(/no change|findings/);
    expect((await cli("project", "graph", id, "nonsense")).code).toBe(2);
  });
});
