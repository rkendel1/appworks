/**
 * The Go behavior analysis (`appworks.go-program/1`) joined to the graph and the data contract, on the notes fixture. The
 * analysis document is written here by hand, as the analyzer would emit it for the fixture, so the join is tested without
 * running Go; the analyzer itself is tested in tools/go-program.
 */
import { createHash } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { assessRepository, GO_PROGRAM_FORMAT, type ApplicationAssessment, type GoOrigin, type GoProgram } from "@appport/assessment";
import { accesses, buildGraph, dataContract, dataContractLines, principalLink, type CapabilityGraph } from "../src/index.js";
import { FILES, lineOf, notesApp } from "./notes-app.js";

const DELETE = "operation:notes.api.NoteService.DeleteNote";
const STORE = "store/store.go";
const API = "server/api/service.go";

let app: ReturnType<typeof notesApp>;
let assessment: ApplicationAssessment;

beforeAll(() => {
  app = notesApp();
  assessment = assessRepository(app.repo);
});

const sha = (text: string) => "sha256:" + createHash("sha256").update(text).digest("hex");
const at = (path: string, text: string) => `${path}:${lineOf(path, text).line}`;

function program(files = FILES, deleteArg: GoOrigin[] = [{ kind: "input", detail: "request.Name", at: at(API, "func (s *APIService) DeleteNote"), through: ["parameter name of store:Store.DeleteNote"] }]): GoProgram {
  const path = [
    { function: "function:server/api:APIService.DeleteNote", at: at(API, "s.Store.DeleteNote(ctx, request.Name)"), dispatch: "static" },
    { function: "function:store:Store.DeleteNote" }
  ];
  return {
    format: GO_PROGRAM_FORMAT,
    analyzer: "appworks-go-program@1",
    module: "example.com/notes",
    sources: Object.fromEntries([STORE, API, "go.mod"].map((p) => [p, sha(files[p]!)])),
    entries: [
      {
        function: "function:server/api:APIService.DeleteNote",
        at: at(API, "func (s *APIService) DeleteNote"),
        effects: [
          {
            kind: "sql",
            at: at(STORE, `s.db.ExecContext(ctx, "DELETE FROM note`),
            function: "function:store:Store.DeleteNote",
            method: "ExecContext",
            path,
            args: [deleteArg],
            statement: [{ kind: "constant", detail: '"DELETE FROM note WHERE name = ?"' }],
            executor: { kind: "database", detail: "the database handle: each statement commits on its own" },
            guards: [{ at: at(API, "if err := s.Store.DeleteNote"), function: "function:server/api:APIService.DeleteNote", text: "if err != nil {", taken: false, other: "returns-error", clauses: [{ at: at(API, "if err := s.Store.DeleteNote"), kind: "error-check" }] }]
          },
          { kind: "goroutine", at: at(API, "func (s *APIService) DeleteNote"), function: "function:server/api:APIService.DeleteNote", method: "go", path, guards: [], description: "starts a goroutine" },
          { kind: "network", at: at(STORE, "func (m *Mailer) Notify"), function: "function:store:Mailer.Notify", method: "Post", path, guards: [], async: { via: "channel example.com/notes/store.queue", at: at(STORE, "func (m *Mailer) Notify") } }
        ],
        calls: [],
        pruned: [{ at: at(API, "if err != nil"), function: "function:server/api:APIService.DeleteNote", condition: "if x != nil {", always: true }]
      }
    ],
    principals: [],
    async: [],
    unresolved: { total: 0, byClass: {}, sites: [] },
    budgetExhausted: 0,
    limits: [],
    digest: "sha256:test-go-program"
  };
}

const writeOf = (g: CapabilityGraph, sql: RegExp) => accesses(g).find((a) => a.operation === DELETE && a.relation === "writes" && sql.test(a.statement ?? ""))!;

describe("the Go behavior analysis in the graph and the contract", () => {
  it("traces a placeholder to the value the analysis found, and keeps how the statement is reached", () => {
    const g = buildGraph({ assessment, repo: app.repo, goProgram: program() });
    expect(g.sources).toContainEqual({ kind: "program", format: GO_PROGRAM_FORMAT, digest: "sha256:test-go-program", name: "appworks-go-program@1" });
    const del = writeOf(g, /DELETE FROM note/);
    const cond = del.filter!.status === "read" ? del.filter!.all[0]! : undefined;
    expect(cond?.value?.sources).toEqual([{ kind: "input", expression: "request.Name", rule: "a field of the entry's request parameter (go-program)", through: ["parameter name of store:Store.DeleteNote"], at: at(API, "func (s *APIService) DeleteNote") }]);
    expect(del.go).toMatchObject({ callStrings: 1, executors: [{ kind: "database" }], paths: ["server/api:APIService.DeleteNote > store:Store.DeleteNote"], status: "inferred" });
    expect(del.go!.guards![0]).toMatchObject({ exits: "returns-error", reachedWhen: "the condition does not hold", onEveryCallString: true });

    const b = g.nodes.find((n) => n.id === DELETE)!.attributes.behavior as { effects: Array<{ kind: string; async?: string[] }>; decided: unknown[] };
    expect(b.effects.map((e) => e.kind).sort()).toEqual(["goroutine", "network", "sql"]);
    expect(b.effects.find((e) => e.kind === "network")!.async).toEqual([`channel example.com/notes/store.queue at ${at(STORE, "func (m *Mailer) Notify")}`]);
    expect(b.decided).toHaveLength(1);
  });

  it("says when the analysis does not reach a statement the assessment places on the operation", () => {
    const g = buildGraph({ assessment, repo: app.repo, goProgram: program() });
    const read = accesses(g).find((a) => a.operation === DELETE && a.relation === "reads" && /SELECT name, body FROM note WHERE name/.test(a.statement ?? ""));
    expect(read?.go).toMatchObject({ reached: false, status: "inferred" });
    const cond = read!.filter!.status === "read" ? read!.filter!.all[0]! : undefined;
    expect(cond?.value?.sources?.[0]).toMatchObject({ kind: "unresolved" });
    expect(cond?.value?.sources?.[0]!.through.join(" ")).toMatch(/no call for this statement/);
  });

  it("projects executor, guards, external and asynchronous work into the contract, all inferred", () => {
    const g = buildGraph({ assessment, repo: app.repo, goProgram: program() });
    const c = dataContract(g);
    const op = c.operations.find((o) => o.operation === DELETE)!;
    expect(op.deletes[0]).toMatchObject({ table: "note", executor: "database" });
    expect(op.behavior).toMatchObject({ effects: { sql: 1, goroutine: 1, network: 1 }, decidedBranches: 1, status: "inferred" });
    expect(op.behavior!.external).toEqual([{ kind: "network", at: at(STORE, "func (m *Mailer) Notify"), async: [`channel example.com/notes/store.queue at ${at(STORE, "func (m *Mailer) Notify")}`] }]);
    expect(op.notEstablished.join("; ")).toMatch(/statement\(s\) the Go analysis does not reach/);
    expect(dataContractLines(c).join("\n")).toMatch(/behavior \(Go analysis, inferred\): .*1 network/);
    // The same inputs give the same contract.
    expect(dataContract(buildGraph({ assessment, repo: app.repo, goProgram: program() })).digest).toBe(c.digest);
    // Without the analysis, the contract has no behavior and the values stay unresolved, as before.
    const plain = dataContract(buildGraph({ assessment, repo: app.repo }));
    expect(plain.operations.find((o) => o.operation === DELETE)!.behavior).toBeUndefined();
  });

  it("refuses an analysis of other sources than the checkout", () => {
    const changed = { ...FILES, [STORE]: FILES[STORE]! + "\n// changed\n" };
    expect(() => buildGraph({ assessment, repo: app.repo, goProgram: program(changed) })).toThrow(/GO_PROGRAM_SOURCE_CHANGED|other sources than the checkout: store\/store\.go/);
    expect(() => buildGraph({ assessment, repo: app.repo, goProgram: { ...program(), format: "other" as typeof GO_PROGRAM_FORMAT } })).toThrow(/must be appworks\.go-program\/1/);
  });

  it("never reads a principal link into a database or generated value, and calls a conditional principal partial", () => {
    const g = buildGraph({ assessment, repo: app.repo, goProgram: program(FILES, [{ kind: "database", detail: "read from the database", key: [{ kind: "principal", detail: "ctx user" }] }]) });
    const cond = (writeOf(g, /DELETE FROM note/).filter as { all: Parameters<typeof principalLink>[0][] }).all[0]!;
    expect(cond.value!.sources![0]).toMatchObject({ kind: "database", from: [{ kind: "principal" }] });
    expect(principalLink(cond)).toBe("none");
    const p = (conditional: boolean) => principalLink({ column: "user_id", op: "=", value: { kind: "placeholder", expression: "?", sources: [{ kind: "principal", expression: "ctx user", through: [], ...(conditional ? { conditional } : {}) }] } } as Parameters<typeof principalLink>[0]);
    expect([p(false), p(true)]).toEqual(["full", "partial"]);
    const gen = principalLink({ column: "uid", op: "=", value: { kind: "placeholder", expression: "?", sources: [{ kind: "generated", expression: "shortuuid.New", through: [] }] } } as Parameters<typeof principalLink>[0]);
    expect(gen).toBe("none");
  });
});
