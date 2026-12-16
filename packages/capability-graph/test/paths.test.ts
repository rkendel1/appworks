/**
 * Operation-path-aware citation checks, adversarially: a citation must not only quote the source, it must sit where the
 * claim needs it — on a path the operation's handler can take to it — or the finding is refused, or kept as uncertain
 * when the static call graph cannot tell.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { assessRepository, sourceTree, type ApplicationAssessment } from "@appport/assessment";
import { buildGraph, declaredInputs, FINDINGS_FORMAT, locateCallSites, RUNTIME_EVIDENCE_FORMAT, sealRuntime, type CallSites, type CapabilityGraph, type Finding, type FindingsDocument } from "../src/index.js";
import { FILES, lineOf, notesApp } from "./notes-app.js";

const GET = "operation:notes.api.NoteService.GetNote";
const DELETE = "operation:notes.api.NoteService.DeleteNote";
const LIST = "operation:notes.api.NoteService.ListNotes";
const STORE = "store/store.go";
const API = "server/api/service.go";

let app: ReturnType<typeof notesApp>;
let assessment: ApplicationAssessment;
let callSites: CallSites;

beforeAll(() => {
  app = notesApp();
  assessment = assessRepository(app.repo);
  callSites = locateCallSites(assessment, app.repo).callSites!;
});

const doc = (revision: string, findings: Finding[]): FindingsDocument => ({ format: FINDINGS_FORMAT, revision, producer: { kind: "agent" as const, name: "test" }, findings });
const build = (findings: Finding[], options: { located?: boolean } = {}) =>
  buildGraph({ assessment, repo: app.repo, findings: [doc(app.revision, findings)], ...(options.located === false ? {} : { callSites }) });
const reads = (id: string, subject: string, table: string, citations: Finding["citations"], relation: "reads" | "writes" = "reads"): Finding => ({
  id,
  kind: "relationship",
  subject,
  relation,
  object: { kind: "data", key: `table:${table}`, label: `table ${table}` },
  statement: `${subject} ${relation} the ${table} table.`,
  citations
});
const reaches = (id: string, subject: string, fn: string, citations: Finding["citations"]): Finding => ({ id, kind: "relationship", subject, relation: "reaches", object: `function:${fn}`, statement: `${subject} reaches ${fn}.`, citations });
const verdict = (g: CapabilityGraph, id: string) =>
  g.findings.accepted.some((f) => f.id === id) ? "accepted" : g.findings.uncertain.some((f) => f.id === id) ? "uncertain" : g.findings.rejected.some((f) => f.id === id) ? "rejected" : "absent";
const reasons = (g: CapabilityGraph, id: string) => [...g.findings.rejected, ...g.findings.uncertain].find((f) => f.id === id)?.reasons.join("\n") ?? "";

describe("the call graph the checks walk", () => {
  it("keeps every resolved call site, nested or dispatched, and every unresolved one, as located by the assessment's own scanner", () => {
    const g = build([]);
    const calls = (from: string, to: string) => g.edges.find((e) => e.kind === "calls" && e.from === `function:${from}` && e.to === `function:${to}`);
    const audit = lineOf(API, "s.audit(ctx, note)");
    expect(calls("server/api:APIService.GetNote", "server/api:APIService.audit")!.attributes.sites).toEqual([{ line: audit.line, path: API, dispatch: "direct", nested: true }]);
    expect((calls("store:Store.GetNote", "store:memoryCache.Remember")!.attributes.sites as Array<{ dispatch: string }>)[0]!.dispatch).toBe("interface");
    // The second route to toProto, which the assessment's per-operation links leave out.
    expect(calls("server/api:convertAll", "server/api:toProto")).toBeDefined();
    expect(g.edges.filter((e) => e.kind === "calls").every((e) => e.layer === "call-graph")).toBe(true);
    const sites = g.nodes.find((n) => n.id === "function:server/api:APIService.GetNote")!.attributes.unresolvedCallSites as Array<{ callee: string }>;
    expect(sites.map((s) => s.callee)).toEqual(["render", "notifier.Notify"]);
  });

  it("refuses call sites located for another assessment", () => {
    expect(() => buildGraph({ assessment, repo: app.repo, callSites: { ...callSites, assessment: "sha256:" + "0".repeat(64) } })).toThrow(/CALL_SITES|call sites/);
  });
});

describe("citations that quote the source correctly but do not support the claim", () => {
  it("refuses an unrelated line: a query in a function no operation reaches", () => {
    const g = build([reads("orphan", GET, "note", [lineOf(API, 'SELECT body FROM note WHERE secret = 1')])]);
    expect(verdict(g, "orphan")).toBe("rejected");
    expect(reasons(g, "orphan")).toMatch(/orphanQuery, which this operation does not reach/);
  });

  it("refuses the right function cited for the wrong claim", () => {
    const g = build([
      reads("select-as-write", GET, "note", [lineOf(STORE, "SELECT name, body FROM note WHERE name = ?")], "writes"),
      reads("insert-as-read", GET, "audit", [lineOf(STORE, "INSERT INTO audit (note) VALUES (?)")])
    ]);
    expect(verdict(g, "select-as-write")).toBe("rejected");
    expect(reasons(g, "select-as-write")).toMatch(/shows no write/);
    expect(verdict(g, "insert-as-read")).toBe("rejected");
    expect(reasons(g, "insert-as-read")).toMatch(/shows no read/);
  });

  it("refuses a true claim cited from another operation's path", () => {
    // queryNote does read the note table, and GetNote and DeleteNote reach it; ListNotes does not.
    const g = build([reads("borrowed", LIST, "note", [lineOf(STORE, "SELECT name, body FROM note WHERE name = ?")])]);
    expect(verdict(g, "borrowed")).toBe("rejected");
    expect(reasons(g, "borrowed")).toMatch(/does not reach.*reached by 2 other operation\(s\)/s);
  });

  it("refuses an off-path citation even beside a valid one: the claim said that line supports it", () => {
    const g = build([reads("mixed", GET, "note", [lineOf(STORE, "SELECT name, body FROM note WHERE name = ?"), lineOf(API, "SELECT body FROM note WHERE secret = 1")])]);
    expect(verdict(g, "mixed")).toBe("rejected");
  });

  it("refuses a read shown only by a test's query: a test is not the operation's path", () => {
    const g = build([reads("from-test", GET, "note", [lineOf("server/api/service_test.go", "SELECT name FROM note LIMIT 1")])]);
    expect(verdict(g, "from-test")).toBe("rejected");
    expect(g.findings.citations["from-test"] ?? []).toEqual([]);
    // A test's lines never count toward a read or a write: only the operation's own code does.
    expect(reasons(g, "from-test")).toBe("no cited line names the table note");
  });

  it("refuses a classification that cites anything but the operation's handler or declaration", () => {
    const base = { kind: "classification" as const, subject: GET, classification: "business-capability" as const, statement: "GetNote reads a note." };
    const g = build([
      { ...base, id: "class-handler", citations: [lineOf(API, "func (s *APIService) GetNote(")] },
      { ...base, id: "class-store", citations: [lineOf(STORE, "func (s *Store) GetNote(")] }
    ]);
    expect(verdict(g, "class-handler")).toBe("accepted");
    expect(verdict(g, "class-store")).toBe("rejected");
  });
});

describe("citations on the operation's path, however indirect", () => {
  it("accepts a citation reached directly, and one reached transitively, naming each path", () => {
    const g = build([
      reads("direct", GET, "note", [lineOf(STORE, "row := s.queryNote(ctx, name)"), lineOf(STORE, "SELECT name, body FROM note WHERE name = ?")]),
      reaches("reaches-store", GET, "store:Store.GetNote", [lineOf(STORE, "func (s *Store) GetNote(")])
    ]);
    expect(verdict(g, "direct")).toBe("accepted");
    const [store, query] = g.findings.citations["direct"]!;
    expect(store).toMatchObject({ relation: "direct", function: "function:store:Store.GetNote", revision: app.revision });
    expect(store!.fileDigest).toMatch(/^sha256:/);
    expect(query).toMatchObject({ relation: "transitive", function: "function:store:Store.queryNote" });
    expect(query!.hops![0]!.map((h) => h.to)).toEqual(["function:store:Store.GetNote", "function:store:Store.queryNote"]);
    expect(verdict(g, "reaches-store")).toBe("accepted");
  });

  it("accepts a write reached only inside a branch, and marks it conditional", () => {
    const g = build([reads("audit", GET, "audit", [lineOf(STORE, "INSERT INTO audit (note) VALUES (?)")], "writes")]);
    expect(verdict(g, "audit")).toBe("accepted");
    expect(g.findings.citations["audit"]![0]!.relation).toBe("conditional");
    expect(g.edges.find((e) => e.id === `writes:${GET}->data:table:audit`)!.attributes.path).toEqual(["conditional"]);
  });

  it("accepts an implementation reached through an interface call, and marks it as dispatch", () => {
    const g = build([reaches("cache", GET, "store:memoryCache.Remember", [lineOf(STORE, "func (c *memoryCache) Remember(")])]);
    expect(verdict(g, "cache")).toBe("accepted");
    expect(g.findings.citations["cache"]![0]!.relation).toBe("dispatch");
  });

  it("prefers the unconditional route when several reach the cited function, and counts equal routes", () => {
    const g = build([
      reaches("to-proto", LIST, "server/api:toProto", [lineOf(API, "return &apipb.Note{Name: note.Name, Body: note.Body}")]),
      reads("two-routes", DELETE, "note", [lineOf(STORE, "SELECT name, body FROM note WHERE name = ?")])
    ]);
    // ListNotes calls toProto directly and inside convertAll's loop: the direct call is the path shown.
    expect(g.findings.citations["to-proto"]![0]).toMatchObject({ relation: "direct", paths: 1 });
    // DeleteNote reaches queryNote through Store.GetNote and through Store.DeleteNote.
    expect(g.findings.citations["two-routes"]![0]).toMatchObject({ relation: "transitive", paths: 2 });
    expect(g.findings.citations["two-routes"]![0]!.hops).toHaveLength(2);
  });
});

describe("where the static call graph cannot tell", () => {
  it("keeps a finding uncertain when an unresolved call on the path names the cited function", () => {
    const g = build([reaches("notify", GET, "store:Mailer.Notify", [lineOf(STORE, "func (m *Mailer) Notify(")])]);
    expect(verdict(g, "notify")).toBe("uncertain");
    expect(reasons(g, "notify")).toMatch(/unresolved call\(s\) on the path name Notify: notifier\.Notify/);
    // Uncertain is not accepted: it is listed as an unknown, never as an edge.
    expect(g.edges.some((e) => e.kind === "reaches" && e.to === "function:store:Mailer.Notify")).toBe(false);
    expect(g.evidence.find((e) => e.id === "finding:notify")).toMatchObject({ status: "unknown" });
  });

  it("keeps a finding uncertain when the cited function is named as a value on the path (a call through a function value)", () => {
    const g = build([reaches("render", GET, "server/api:renderRich", [lineOf(API, 'note.Body = "<p>" + note.Body + "</p>"')])]);
    expect(verdict(g, "render")).toBe("uncertain");
    expect(reasons(g, "render")).toMatch(/pickRenderer on this operation's path names renderRich as a value/);
  });

  it("never calls a citation unreached when the graph was built without the located unresolved call sites", () => {
    // Without the declarations the line is in no function the graph knows; without the unresolved sites, a function
    // no resolved path reaches may still be reached through one of them.
    const g = build(
      [
        reads("orphan", GET, "note", [lineOf(API, "SELECT body FROM note WHERE secret = 1")]),
        reaches("notify", GET, "store:Mailer.Notify", [lineOf(STORE, "func (m *Mailer) Notify(")]),
        reads("audit", GET, "audit", [lineOf(STORE, "INSERT INTO audit (note) VALUES (?)")], "writes")
      ],
      { located: false }
    );
    expect(verdict(g, "orphan")).toBe("uncertain");
    expect(reasons(g, "orphan")).toMatch(/built without the located declarations/);
    // A function no operation reaches is not even a node without the declarations: the claim cannot be placed at all.
    expect([verdict(g, "notify"), reasons(g, "notify")]).toEqual(["rejected", "object function:store:Mailer.Notify is not a node of this graph"]);
    // What the resolved call graph does establish is still accepted.
    expect(verdict(g, "audit")).toBe("accepted");
  });
});

describe("after the source changes", () => {
  it("makes a finding stale when its line still quotes correctly but the operation no longer reaches it", () => {
    const next = notesApp();
    const a1 = assessRepository(next.repo);
    const before = buildGraph({ assessment: a1, repo: next.repo, callSites: locateCallSites(a1, next.repo).callSites!, findings: [doc(next.revision, [reads("audit", GET, "audit", [lineOf(STORE, "INSERT INTO audit (note) VALUES (?)")], "writes")])] });
    expect(before.findings.accepted.map((f) => f.id)).toEqual(["audit"]);
    // GetNote stops auditing; store.go, and the cited line in it, do not change.
    next.commit({ [API]: FILES[API]!.replace('\tif request.Name == "audited" {\n\t\ts.audit(ctx, note)\n\t}\n', "") }, "stop auditing reads");
    const a2 = assessRepository(next.repo);
    const after = buildGraph({ assessment: a2, repo: next.repo, callSites: locateCallSites(a2, next.repo).callSites!, previous: before });
    expect(after.findings.carried).toEqual([]);
    expect(after.findings.stale.map((s) => s.id)).toEqual(["audit"]);
    expect(after.findings.stale[0]!.reasons.join("\n")).toMatch(/RecordAudit, which this operation does not reach/);
    expect(after.edges.some((e) => e.id === `writes:${GET}->data:table:audit`)).toBe(false);
  });
});

describe("adversarial claims: declared inputs, declarations and runtime contradictions", () => {
  it("lists declared request fields and which ones the operation's path names: ListNotes never names page_size", () => {
    const g = build([]);
    expect(declaredInputs(g, app.repo, LIST)).toEqual([{ name: "page_size" }]);
    const get = declaredInputs(g, app.repo, GET)!;
    expect(get).toHaveLength(1);
    expect(get[0]).toMatchObject({ name: "name", namedAt: { path: "server/api/service.go", function: expect.stringMatching(/APIService\.GetNote$/) } });
    expect(get[0]!.namedAt!.text).toMatch(/request\.Name/);
  });

  it("keeps a claim resting only on the request declaration uncertain: a declared field is not behaviour", () => {
    const paginates: Finding = { id: "paginates", kind: "relationship", subject: LIST, relation: "reads", object: { kind: "data", key: "input:page_size", label: "page size" }, statement: "ListNotes pages its results by page_size.", citations: [lineOf("proto/api/note_service.proto", "int32 page_size = 1;")] };
    const g = build([paginates]);
    expect(verdict(g, "paginates")).toBe("uncertain");
    expect(reasons(g, "paginates")).toMatch(/every cited line is a declaration outside any function/);
  });

  it("rejects a covered-by claim that an approved run contradicts, and accepts it once a run passes through the handler", () => {
    const TEST = "test:server/api/service_test.go#TestGetNote";
    const covered: Finding = { id: "covered", kind: "relationship", subject: GET, relation: "covered-by", object: TEST, statement: "TestGetNote exercises GetNote.", citations: [lineOf("server/api/service_test.go", "s.GetNote(context.Background()")] };
    const g0 = build([]);
    const handler = g0.nodes.find((n) => n.id.endsWith("APIService.GetNote") && n.kind === "function")!;
    const range = handler.attributes.range as { startLine: number; endLine: number };
    const runtime = (outcome: "passed" | "failed", executed: Record<string, Array<[number, number]>>) =>
      sealRuntime({ format: RUNTIME_EVIDENCE_FORMAT, plan: "sha256:plan", approval: "a", application: { repository: "r", revision: app.revision }, graph: g0.digest, assessment: assessment.digest, operation: GET, handler: handler.id, runner: { toolchain: "go", platform: "p" }, tree: sourceTree(app.repo), runs: [{ node: TEST, name: "TestGetNote", argv: ["go"], startedAt: "t", durationMs: 1, exitCode: outcome === "passed" ? 0 : 1, signal: null, outcome, verdict: outcome === "passed" ? "pass" : "fail", coverage: { mode: "set", profileDigest: "sha256:p", blocks: 4, executedBlocks: 1, executed }, outputTail: "", outputDigest: "sha256:o" }], scope: { provesSemantics: false, provesAuthorization: false, provesProductionBehavior: false } });
    const withRun = (rt: ReturnType<typeof runtime>) => buildGraph({ assessment, repo: app.repo, callSites, runtime: [rt], findings: [doc(app.revision, [covered])] });
    const failed = withRun(runtime("failed", { "server/api/service.go": [[range.startLine, range.startLine]] }));
    expect(verdict(failed, "covered")).toBe("rejected");
    expect(reasons(failed, "covered")).toMatch(/contradicted by runtime evidence: .* failed/);
    const missedHandler = withRun(runtime("passed", { "store/store.go": [[1, 2]] }));
    expect(reasons(missedHandler, "covered")).toMatch(/passed without executing this operation's handler/);
    expect(verdict(withRun(runtime("passed", { "server/api/service.go": [[range.startLine, range.startLine]] })), "covered")).toBe("accepted");
    // Without any run, the static claim stands on its citation.
    expect(verdict(build([covered]), "covered")).toBe("accepted");
  });
});
