import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { assessRepository, type ApplicationAssessment } from "@appport/assessment";
import type { CapabilityExtraction } from "@appport/extraction";
import { buildGraph, diffGraphs, diffLines, explain, FINDINGS_FORMAT, GraphError, impact, type Finding, type FindingsDocument } from "../src/index.js";

const FIXTURE = fileURLToPath(new URL("../../assessment/test/fixtures/memos", import.meta.url));
const EXTRACTION = fileURLToPath(new URL("../../../extractions/memos-reactions/revisions/2/extraction.json", import.meta.url));
const GET_USER = "operation:memos.api.UserService.GetUser";

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.email=t@example.invalid", "-c", "user.name=test", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" }).trim();

/** The vendored Memos slice, committed in a fresh repository so it has a revision. */
function checkout(): { repo: string; revision: string } {
  const repo = mkdtempSync(join(tmpdir(), "graph-memos-"));
  cpSync(FIXTURE, repo, { recursive: true });
  git(repo, "init", "-q");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "fixture");
  return { repo, revision: git(repo, "rev-parse", "HEAD") };
}

const findings = (revision: string, list: Finding[]): FindingsDocument => ({ format: FINDINGS_FORMAT, revision, producer: { kind: "agent", name: "test" }, findings: list });

const readsUserTable: Finding = {
  id: "get-user-reads-user-table",
  kind: "relationship",
  subject: GET_USER,
  relation: "reads",
  object: { kind: "data", key: "table:user", label: "table user" },
  statement: "GetUser reads the user table.",
  // DB.ListUsers, reached from the GetUser handler through Store.GetUser → Store.ListUsers.
  citations: [{ path: "store/db/sqlite/user.go", line: 223, quote: "FROM user" }]
};

let repo: string;
let revision: string;
let assessment: ApplicationAssessment;

beforeAll(() => {
  ({ repo, revision } = checkout());
  assessment = assessRepository(repo);
});

describe("building", () => {
  it("is deterministic and keeps operations apart from capabilities", () => {
    const a = buildGraph({ assessment, repo, createdAt: "2026-01-01T00:00:00Z" });
    const b = buildGraph({ assessment, repo, createdAt: "2027-01-01T00:00:00Z" });
    expect(a.digest).toBe(b.digest);
    expect(a.nodes.filter((n) => n.kind === "operation")).toHaveLength(assessment.candidates.length);
    // An entry point is not a capability: without an extraction or a finding, the graph asserts none.
    expect(a.nodes.filter((n) => n.kind === "capability")).toHaveLength(0);
    expect(a.scope).toEqual({ grantsAuthority: false, verifiesBehavior: false, modifiesTarget: false });
    // Every node and edge rests on evidence the graph carries, and no assessment record is upgraded.
    const ids = new Set(a.evidence.map((e) => e.id));
    for (const x of [...a.nodes.filter((n) => n.kind !== "application"), ...a.edges]) {
      expect(x.evidence.length, x.id).toBeGreaterThan(0);
      for (const r of x.evidence) expect(ids.has(r), r).toBe(true);
    }
    expect(a.evidence.every((e) => ["observed", "inferred", "unknown"].includes(e.status))).toBe(true);
  });

  it("records a digest for every cited file and refuses a checkout at another revision", () => {
    const g = buildGraph({ assessment, repo });
    expect(g.files["server/api/user_service.go"]).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(() => buildGraph({ assessment: { ...assessment, target: { ...assessment.target, revision: "0".repeat(40) } }, repo })).toThrow(GraphError);
  });

  it("refuses an extraction made from another assessment or revision", () => {
    const extraction = JSON.parse(readFileSync(EXTRACTION, "utf8")) as CapabilityExtraction;
    expect(() => buildGraph({ assessment, repo, extractions: [extraction] })).toThrow(/EXTRACTION|extraction/);
  });
});

describe("findings", () => {
  it("accepts a cited finding as agent evidence, never as an observation", () => {
    const g = buildGraph({ assessment, repo, findings: [findings(revision, [readsUserTable])] });
    expect(g.findings.accepted.map((f) => f.id)).toEqual(["get-user-reads-user-table"]);
    // The static reading already infers the read (the SELECT on GetUser's path); the finding joins it as agent evidence
    // and neither replaces nor upgrades it.
    const edge = g.edges.find((e) => e.id === `reads:${GET_USER}->data:table:user`)!;
    expect(edge.evidence).toContain("finding:get-user-reads-user-table");
    expect(g.evidence.find((e) => e.id === "finding:get-user-reads-user-table")!.status).toBe("agent");
    expect(edge.status).toBe("inferred");
    expect(edge.evidence.some((r) => g.evidence.find((e) => e.id === r)!.kind === "go.table-access")).toBe(true);
    expect(explain(g, GET_USER).outgoing.some((o) => o.node.id === "data:table:user")).toBe(true);
  });

  it("refuses findings whose citations do not hold, escape the checkout, are missing, or name no node", () => {
    const g = buildGraph({
      assessment,
      repo,
      findings: [
        findings(revision, [
          { ...readsUserTable, id: "wrong-quote", citations: [{ path: "store/db/sqlite/user.go", line: 223, quote: "DELETE FROM user" }] },
          { ...readsUserTable, id: "wrong-line", citations: [{ path: "store/db/sqlite/user.go", line: 9999, quote: "SELECT row_status" }] },
          { ...readsUserTable, id: "escape", citations: [{ path: "../../etc/hosts", line: 1, quote: "localhost" }] },
          { ...readsUserTable, id: "uncited", citations: [] },
          { ...readsUserTable, id: "no-subject", subject: "operation:does.not.Exist" }
        ])
      ]
    });
    expect(g.findings.accepted).toEqual([]);
    expect(g.findings.rejected.map((r) => r.id)).toEqual(["escape", "no-subject", "uncited", "wrong-line", "wrong-quote"]);
    expect(g.evidence.some((e) => e.id.startsWith("finding:"))).toBe(false);
  });

  it("refuses findings cited against another revision", () => {
    const g = buildGraph({ assessment, repo, findings: [findings("f".repeat(40), [readsUserTable])] });
    expect(g.findings.rejected).toEqual([{ id: readsUserTable.id, reasons: [`cited against ${"f".repeat(40)}, not ${revision}`] }]);
  });

  it("does not let a finding upgrade or overwrite a deterministic relationship", () => {
    const base = buildGraph({ assessment, repo });
    const observed = base.edges.find((e) => e.from === GET_USER && e.kind === "reaches" && e.status === "inferred")!;
    const handler = base.nodes.find((n) => n.id === observed.to)!;
    const path = handler.attributes.path as string;
    // Its declaration line: a citation on the path, in the function the relationship names.
    const name = observed.to.split(/[:.]/).at(-1)!;
    const line = readFileSync(join(repo, path), "utf8").split("\n").findIndex((l) => l.startsWith("func ") && l.includes(` ${name}(`)) + 1;
    const quote = readFileSync(join(repo, path), "utf8").split("\n")[line - 1]!.trim();
    const g = buildGraph({ assessment, repo, findings: [findings(revision, [{ id: "repeat", kind: "relationship", subject: GET_USER, relation: "reaches", object: observed.to, statement: "same thing", citations: [{ path, line, quote }] }])] });
    const edge = g.edges.find((e) => e.id === observed.id)!;
    expect(edge.status).toBe("inferred");
    expect(edge.evidence).toContain("finding:repeat");
  });

  it("records a disagreement with a complete call graph as contradictory, keeping both sides", () => {
    const complete = structuredClone(assessment);
    // Forge a complete, observation-only call graph for UpdateUser, then cite the UPDATE on its real path.
    const UPDATE_USER = "operation:memos.api.UserService.UpdateUser";
    const c = complete.candidates.find((x) => x.id === "cand-memos.api.UserService.UpdateUser")!;
    c.dependencies.unresolvedCalls = 0;
    c.exposure.effectBasis.effect = "observation";
    c.readiness.criteria = c.readiness.criteria.map((r) => (r.criterion === "reachability-complete" ? { ...r, satisfied: true } : r));
    const claim: Finding = { ...readsUserTable, id: "claims-write", subject: UPDATE_USER, relation: "writes", statement: "UpdateUser writes the user table.", citations: [{ path: "store/db/sqlite/user.go", line: 68, quote: "UPDATE user" }] };
    const g = buildGraph({ assessment: complete, repo, findings: [findings(revision, [claim])] });
    const edge = g.edges.find((e) => e.id === `writes:${UPDATE_USER}->data:table:user`)!;
    expect(edge.status).toBe("contradictory");
    expect(g.evidence.find((e) => e.id === "finding:claims-write")!.statement).toMatch(/contradicted: .*no write/);
    // The contradicted finding is kept and listed, not hidden.
    expect(g.findings.accepted.map((f) => f.id)).toContain("claims-write");
    expect(g.findings.contradictory).toEqual(["claims-write"]);
  });

  it("keeps the call graph and the capability graph apart", () => {
    const g = buildGraph({ assessment, repo, findings: [findings(revision, [readsUserTable])] });
    for (const e of g.edges) expect(e.layer, e.id).toBe(["reaches", "calls", "depends-on"].includes(e.kind) ? "call-graph" : "capability");
    expect(g.edges.find((e) => e.id === `reads:${GET_USER}->data:table:user`)!.layer).toBe("capability");
  });

  it("records who produced each accepted finding, and keeps a finding a person rejected out of the graph", () => {
    const g = buildGraph({ assessment, repo, findings: [findings(revision, [readsUserTable])] });
    expect(g.findings.accepted[0]!.producer).toEqual({ kind: "agent", name: "test" });
    const review = { finding: readsUserTable.id, verdict: "rejected" as const, by: "ada", at: "2026-12-01T00:00:00Z", note: "reads row_status only" };
    const r = buildGraph({ assessment, repo, findings: [findings(revision, [readsUserTable])], reviews: [review] });
    expect(r.findings.accepted).toEqual([]);
    expect(r.findings.rejected).toEqual([{ id: readsUserTable.id, reasons: ["rejected in review by ada at 2026-12-01T00:00:00Z: reads row_status only"] }]);
    expect(r.edges.find((e) => e.id === `reads:${GET_USER}->data:table:user`)!.evidence).not.toContain(`finding:${readsUserTable.id}`);
    expect(r.evidence.some((e) => e.id === `finding:${readsUserTable.id}`)).toBe(false);
    expect(r.findings.reviews).toEqual([review]);
    // The latest review holds: accepted again later, the finding is applied.
    const again = buildGraph({ assessment, repo, findings: [findings(revision, [readsUserTable])], reviews: [review, { ...review, verdict: "accepted", at: "2026-12-02T00:00:00Z" }] });
    expect(again.findings.accepted.map((f) => f.id)).toEqual([readsUserTable.id]);
  });

  it("records an agent's 'I don't know' as an unknown", () => {
    const g = buildGraph({ assessment, repo, findings: [findings(revision, [{ id: "dont-know", kind: "unknown", subject: GET_USER, question: "Is the e-mail address returned to other users?", statement: "not determinable from this slice", citations: readsUserTable.citations }])] });
    expect(explain(g, GET_USER).unknowns.map((u) => u.statement).join("\n")).toMatch(/e-mail address/);
  });
});

describe("incremental re-analysis", () => {
  it("limits impact to what cites a changed file, and re-validates previous findings rather than carrying them", () => {
    const { repo: next } = checkout();
    const before = buildGraph({ assessment: assessRepository(next), repo: next, findings: [findings(git(next, "rev-parse", "HEAD"), [readsUserTable])] });
    const path = join(next, "store/db/sqlite/user.go");
    writeFileSync(path, "// a new first line\n" + readFileSync(path, "utf8"));
    git(next, "commit", "-qam", "change");

    const affected = impact(before, next);
    expect(affected.changed).toEqual(["store/db/sqlite/user.go"]);
    expect(affected.findings).toEqual(["get-user-reads-user-table"]);
    expect(affected.unchangedOperations).toBeGreaterThan(0);
    expect(affected.operations.length).toBeLessThan(before.nodes.filter((n) => n.kind === "operation").length);

    const after = buildGraph({ assessment: assessRepository(next), repo: next, previous: before });
    expect(after.previous).toBe(before.digest);
    expect(after.findings.carried).toEqual([]);
    expect(after.findings.stale.map((s) => s.id)).toEqual(["get-user-reads-user-table"]);
    expect(impact(after, next).changed).toEqual([]);

    // The diff explains what changed and what must be looked at again.
    const d = diffGraphs(before, after);
    expect(d.successor).toBe(true);
    expect(d.files.changed).toEqual(["store/db/sqlite/user.go"]);
    expect(d.findings.stale.map((s) => s.id)).toEqual(["get-user-reads-user-table"]);
    // The read is read again from the source; the stale finding's evidence is not carried onto it.
    expect(after.edges.find((e) => e.id === `reads:${GET_USER}->data:table:user`)!.evidence).not.toContain(`finding:${readsUserTable.id}`);
    expect(diffLines(d).join("\n")).toMatch(/findings stale \(need investigating again\) \(1\)/);
  });

  it("carries a finding, with its producer, when its citations still hold at the new revision", () => {
    const { repo: next } = checkout();
    const producer = { kind: "agent" as const, name: "investigator", model: "m" };
    const before = buildGraph({ assessment: assessRepository(next), repo: next, findings: [{ ...findings(git(next, "rev-parse", "HEAD"), [readsUserTable]), producer }] });
    writeFileSync(join(next, "README.extra"), "unrelated\n");
    git(next, "add", "-A");
    git(next, "commit", "-qm", "unrelated change");
    const after = buildGraph({ assessment: assessRepository(next), repo: next, previous: before });
    expect(after.findings.carried).toEqual([readsUserTable.id]);
    expect(after.findings.accepted[0]!.producer).toEqual(producer);
    const d = diffGraphs(before, after);
    expect(d.findings.carried).toEqual([readsUserTable.id]);
    expect(d.files.changed).toEqual([]);
  });
});
