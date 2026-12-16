/**
 * Runtime evidence end to end: an observation plan, the `run-tests` approval of exactly that plan, the approved run in a
 * fresh clone with a listed environment, the runtime-evidence artifact, and the graph that joins it. Needs a Go
 * toolchain; the notes service below compiles with the standard library alone, so nothing is downloaded.
 */
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { traceLines, type ObservationPlan, type RuntimeEvidence } from "@appport/capability-graph";
import type { ArtifactRecord, Project } from "../src/index.js";
import { OPERATOR, VIEWER, advanceTo, notesRepository, openWorkspace, step, tempDir } from "./helpers.js";

const GET_NOTE = "operation:notes.v1.NoteService.GetNote";
const hasGo = (() => {
  try {
    execFileSync("go", ["version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

/** The notes service, compilable with the standard library: one passing test, one failing, one that looks for a secret. */
const COMPILABLE: Record<string, string> = {
  "go.mod": "module example.com/notes\n\ngo 1.22\n",
  "gen/notes/notes.go": `package notes

type Note struct {
	Name string
	Body string
}

type GetNoteRequest struct {
	Name string
}

type DeleteNoteRequest struct {
	Name string
}
`,
  "server/service.go": `package server

import (
	"context"
	"errors"

	pb "example.com/notes/gen/notes"
	"example.com/notes/store"
)

type Service struct {
	Store *store.Store
}

func (s *Service) GetNote(ctx context.Context, request *pb.GetNoteRequest) (*pb.Note, error) {
	if request.Name == "" {
		return nil, errors.New("name is required")
	}
	if !s.allowed(ctx) {
		return nil, errors.New("permission denied")
	}
	return s.Store.GetNote(ctx, request.Name)
}

func (s *Service) DeleteNote(ctx context.Context, request *pb.DeleteNoteRequest) (*pb.Note, error) {
	if !s.allowed(ctx) {
		return nil, errors.New("sign in")
	}
	return s.Store.DeleteNote(ctx, request.Name)
}

func (s *Service) allowed(ctx context.Context) bool {
	return ctx != nil
}
`,
  "store/store.go": `package store

import (
	"context"
	"errors"

	pb "example.com/notes/gen/notes"
)

type Store struct {
	notes map[string]*pb.Note
}

const getNote = "SELECT body FROM note WHERE name = ?"

func New() *Store {
	return &Store{notes: map[string]*pb.Note{"notes/a": {Name: "notes/a", Body: "hello"}}}
}

func (s *Store) GetNote(ctx context.Context, name string) (*pb.Note, error) {
	_ = getNote
	note, ok := s.notes[name]
	if !ok {
		return nil, errors.New("not found")
	}
	return note, nil
}

func (s *Store) DeleteNote(ctx context.Context, name string) (*pb.Note, error) {
	note, ok := s.notes[name]
	if !ok {
		return nil, errors.New("not found")
	}
	delete(s.notes, name)
	return note, nil
}
`,
  "server/service_test.go": `package server

import (
	"context"
	"os"
	"testing"

	pb "example.com/notes/gen/notes"
	"example.com/notes/store"
)

func TestGetNote(t *testing.T) {
	t.Logf("secret=[%s] home=[%s]", os.Getenv("APPWORKS_OBSERVE_SECRET"), os.Getenv("HOME"))
	s := &Service{Store: store.New()}
	note, err := s.GetNote(context.Background(), &pb.GetNoteRequest{Name: "notes/a"})
	if err != nil || note.Body != "hello" {
		t.Fatalf("got %v, %v", note, err)
	}
}

func TestGetNoteMissing(t *testing.T) {
	s := &Service{Store: store.New()}
	_, err := s.GetNote(context.Background(), &pb.GetNoteRequest{Name: "notes/none"})
	t.Fatalf("a failing run is kept as evidence too (err=%v)", err)
}
`
};

describe.skipIf(!hasGo)("observing an operation's tests under approval", () => {
  it("plans, refuses without approval, runs exactly the approved plan once, and joins what ran to the graph", async () => {
    const { mirror } = notesRepository(COMPILABLE);
    const home = tempDir("ws-observe-home-");
    const ws = await openWorkspace({ home });
    process.env.APPWORKS_OBSERVE_SECRET = "s3cr3t-value";
    try {
      const id = await advanceTo(ws, mirror, "assess");
      await step(ws, OPERATOR, id, "map");
      await step(ws, OPERATOR, id, "plan-observation", { operation: GET_NOTE });
      const planRecord = (await ws.records<ArtifactRecord>(OPERATOR, "Artifact", id)).find((a) => a.kind === "observation-plan")!;
      const plan = JSON.parse(JSON.stringify(planRecord.summary)) as { tests: string[] };
      expect(plan.tests).toEqual(["TestGetNote", "TestGetNoteMissing"]);

      // Nothing runs without an approval of exactly this plan, and a viewer cannot grant one.
      await expect(step(ws, OPERATOR, id, "observe")).rejects.toMatchObject({ code: "APPROVAL_REQUIRED" });
      const subject = await ws.approvalSubject(OPERATOR, id, "run-tests");
      expect(subject.subject).toBe(planRecord.digest);
      expect(subject.description).toMatch(/go test \.\/server -run \^TestGetNote\$ .*-coverpkg=\.\/\.\.\./);
      expect(subject.description).toMatch(/GOPROXY=off/);
      expect(subject.description).not.toMatch(/s3cr3t/);
      await expect(ws.approve(VIEWER, id, { action: "run-tests", subject: subject.subject })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
      await expect(ws.approve(OPERATOR, id, { action: "run-tests", subject: "sha256:" + "0".repeat(64) })).rejects.toMatchObject({ code: "APPROVAL_SUBJECT_MISMATCH" });
      await ws.approve(OPERATOR, id, { action: "run-tests", subject: subject.subject });

      const after = (await step(ws, OPERATOR, id, "observe")) as Project;
      expect(after.condition.reasons.map((r) => r.code)).toContain("RUNTIME_TESTS_NOT_PASSED");
      // One approval, one run.
      await expect(step(ws, OPERATOR, id, "observe")).rejects.toMatchObject({ code: "APPROVAL_CONSUMED" });

      const record = (await ws.records<ArtifactRecord>(OPERATOR, "Artifact", id)).find((a) => a.kind === "runtime-evidence")!;
      expect(record.summary).toMatchObject({ operation: GET_NOTE, outcomes: { passed: 1, failed: 1 } });
      const evidence = JSON.parse(execFileSync("cat", [`${home}/${record.path}`], { encoding: "utf8" })) as RuntimeEvidence;
      expect(evidence.digest).toBe(record.digest);
      expect(evidence.application.revision).toBe(after.revision!.sha);
      const passed = evidence.runs.find((r) => r.name === "TestGetNote")!;
      expect(passed).toMatchObject({ outcome: "passed", verdict: "pass", exitCode: 0 });
      // No inherited variable reached the test: not the secret, and HOME is the run's own empty directory.
      expect(passed.outputTail).toMatch(/secret=\[\] home=\[[^\]]*observe-[^\]]*\/scratch\/home\]/);
      expect(JSON.stringify(evidence)).not.toMatch(/s3cr3t/);
      expect(passed.coverage!.executed["store/store.go"]!.length).toBeGreaterThan(0);
      // The exact source tree the runs executed: every file of the clone before a probe or a step, by mode and content.
      // (Mapping below joins this evidence to a graph of the pinned checkout only because its tree is this tree.)
      expect(evidence.tree!.files["store/store.go"]).toMatch(/^100644 sha256:[0-9a-f]{64}$/);
      expect(evidence.tree!.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(Object.keys(evidence.tree!.files).every((p) => !p.includes("_probe_") && !p.startsWith(".git/") && p !== ".git")).toBe(true);
      expect((evidence as unknown as Record<string, unknown>).sources).toBeUndefined();
      expect(evidence.runs.find((r) => r.name === "TestGetNoteMissing")).toMatchObject({ outcome: "failed", verdict: "fail" });
      // The clone the tests ran in is gone. The pinned checkout was not touched: the next map re-checks its tree hash
      // (content, modes and mtimes, .git included) and would refuse it.
      expect(execFileSync("find", [`${home}/workspaces`, "-maxdepth", "3", "-name", "observe-*"], { encoding: "utf8" }).trim()).toBe("");

      // Mapping joins it: the passing run that executed the handler establishes coverage; the failing one does not.
      await step(ws, OPERATOR, id, "map");
      const g = (await ws.graph(OPERATOR, id)).body;
      const covered = (test: string) => g.edges.find((e) => e.kind === "covered-by" && e.from === GET_NOTE && e.to.endsWith(`#${test}`))!;
      expect(covered("TestGetNote")).toMatchObject({ status: "dynamic", attributes: { exercised: true } });
      expect(covered("TestGetNoteMissing").status).toBe("inferred");
      expect(g.nodes.find((n) => n.id === "function:store:Store.GetNote")).toMatchObject({ status: "dynamic", attributes: { executedBy: ["TestGetNote", "TestGetNoteMissing"] } });
      expect(g.nodes.find((n) => n.id === "function:store:Store.DeleteNote")!.attributes.executedBy).toBeUndefined();
      expect(g.sources.some((s) => s.kind === "runtime" && s.digest === evidence.digest)).toBe(true);
      const trace = traceLines(g, GET_NOTE).join("\n");
      expect(trace).toMatch(/TestGetNote  \[dynamic\]  passed and executed the handler/);
      expect(trace).toMatch(/TestGetNoteMissing: failed; handler executed/);
      expect(trace).toMatch(/does not establish that a passing test exercises/);
      expect(trace).toMatch(/nothing here proves semantics/);
    } finally {
      delete process.env.APPWORKS_OBSERVE_SECRET;
      await ws.close();
    }
  }, 300_000);

  it("writes an approved Go probe into the clone, keeps the state it prints, and records a probe that does not compile as such", async () => {
    const { mirror } = notesRepository(COMPILABLE);
    const home = tempDir("ws-observe-probe-home-");
    const ws = await openWorkspace({ home });
    try {
      const id = await advanceTo(ws, mirror, "assess");
      await step(ws, OPERATOR, id, "map");
      const path = "server/appworks_probe_test.go";
      const text = `package server

import (
	"context"
	"fmt"
	"testing"

	pb "example.com/notes/gen/notes"
	"example.com/notes/store"
)

func TestAppWorksProbeReadsNote(t *testing.T) {
	s := &Service{Store: store.New()}
	if _, err := s.GetNote(context.Background(), &pb.GetNoteRequest{Name: "notes/a"}); err != nil {
		t.Fatal(err)
	}
	fmt.Println(\`APPWORKS-STATE {"label":"read","change":{}}\`)
	fmt.Println("APPWORKS-STATE not json")
}
`;
      // Refused at plan time: not a _test.go file, another package, a probe that does not call the handler.
      await expect(step(ws, OPERATOR, id, "plan-observation", { operation: GET_NOTE, probes: JSON.stringify([{ path: "server/appworks_probe.go", text }]) })).rejects.toMatchObject({ code: "UNSUPPORTED" });
      await expect(step(ws, OPERATOR, id, "plan-observation", { operation: GET_NOTE, probes: JSON.stringify([{ path, text: text.replace("package server", "package store") }]) })).rejects.toMatchObject({ code: "UNSUPPORTED" });
      await expect(step(ws, OPERATOR, id, "plan-observation", { operation: GET_NOTE, probes: JSON.stringify([{ path, text: text.replace("s.GetNote(", "s.DeleteNote(") }]) })).rejects.toMatchObject({ code: "NOT_FOUND" });

      const run = async (probe: string) => {
        await step(ws, OPERATOR, id, "plan-observation", { operation: GET_NOTE, tests: "TestGetNote", probes: JSON.stringify([{ path, text: probe }]) });
        const planRecord = (await ws.records<ArtifactRecord>(OPERATOR, "Artifact", id)).filter((a) => a.kind === "observation-plan").at(-1)!;
        const plan = JSON.parse(execFileSync("cat", [`${home}/${planRecord.path}`], { encoding: "utf8" })) as ObservationPlan;
        const subject = await ws.approvalSubject(OPERATOR, id, "run-tests");
        expect(subject.subject).toBe(plan.digest);
        await ws.approve(OPERATOR, id, { action: "run-tests", subject: subject.subject });
        await step(ws, OPERATOR, id, "observe").catch(() => undefined);
        const record = (await ws.records<ArtifactRecord>(OPERATOR, "Artifact", id)).filter((a) => a.kind === "runtime-evidence").at(-1)!;
        return { plan, evidence: JSON.parse(execFileSync("cat", [`${home}/${record.path}`], { encoding: "utf8" })) as RuntimeEvidence };
      };

      const first = await run(text);
      // The plan carries the probe's full text and digest, and runs it with the same go test argv as the application's tests.
      expect(first.plan.probes).toEqual([expect.objectContaining({ path, text })]);
      const probeTest = first.plan.tests.find((t) => t.origin === "probe")!;
      expect(probeTest).toMatchObject({ node: `probe:${path}#TestAppWorksProbeReadsNote`, argv: ["go", "test", "./server", "-run", "^TestAppWorksProbeReadsNote$", "-count=1", "-json", "-covermode=set", "-coverpkg=./...", "-coverprofile={coverprofile}"] });
      const probeRun = first.evidence.runs.find((r) => r.origin === "probe")!;
      expect(probeRun).toMatchObject({ outcome: "passed", verdict: "pass" });
      // The probe ran, but it is not a file of the checkout: it is not in the source tree the evidence binds to, nor
      // among the files the run generated.
      expect(Object.keys(first.evidence.tree!.files)).not.toContain(path);
      expect(first.evidence.generated?.added ?? []).not.toContain(path);
      // The state line is read from go's JSON events; the malformed one is skipped.
      expect(probeRun.stateChanges).toEqual([{ label: "read", change: {} }]);
      expect(first.evidence.runs.find((r) => r.name === "TestGetNote")).toMatchObject({ outcome: "passed" });
      expect(first.evidence.runs.find((r) => r.name === "TestGetNote")!.stateChanges).toBeUndefined();
      // A probe is never coverage of the operation: mapping keeps it out of covered-by.
      await step(ws, OPERATOR, id, "map");
      const g = (await ws.graph(OPERATOR, id)).body;
      expect(g.edges.some((e) => e.kind === "covered-by" && e.to.startsWith("probe:"))).toBe(false);

      // A probe that does not compile breaks its whole package: every run of it says so, and none is a test failure.
      const second = await run(text.replace("t.Fatal(err)", "t.Fatal(undefinedThing)"));
      expect(second.plan.digest).not.toBe(first.plan.digest);
      for (const r of second.evidence.runs) {
        expect(r).toMatchObject({ outcome: "incomplete", verdict: "none" });
        expect(r.note).toMatch(/did not compile \(\[build failed\]\)/);
      }
    } finally {
      await ws.close();
    }
  }, 300_000);
});
