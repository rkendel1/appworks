package main

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// Runs the analyzer over testdata/app (a small module with the patterns it must read) and checks the facts a reviewer
// would check by hand.
func TestFixture(t *testing.T) {
	bin := filepath.Join(t.TempDir(), "go-program")
	if out, err := exec.Command("go", "build", "-o", bin, ".").CombinedOutput(); err != nil {
		t.Fatalf("build: %v\n%s", err, out)
	}
	out := filepath.Join(t.TempDir(), "out.json")
	cmd := exec.Command(bin, "-dir", ".", "-entries", "entries.txt", "-out", out)
	cmd.Dir = "testdata/app"
	if b, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("run: %v\n%s", err, b)
	}
	b, err := os.ReadFile(out)
	if err != nil {
		t.Fatal(err)
	}
	var doc Document
	if err := json.Unmarshal(b, &doc); err != nil {
		t.Fatal(err)
	}
	effect := func(entry, at string) *Effect {
		for _, e := range doc.Entries {
			if strings.HasSuffix(e.Function, entry) {
				for _, f := range e.Effects {
					if f.At == at {
						return f
					}
				}
			}
		}
		t.Fatalf("no effect %s in %s", at, entry)
		return nil
	}
	kinds := func(os []Origin) string {
		var k []string
		for _, o := range os {
			k = append(k, o.Kind)
		}
		return strings.Join(k, ",")
	}

	if len(doc.Principals) != 1 || doc.Principals[0].Key != "example.com/app/auth.UserIDContextKey" {
		t.Errorf("principal key: %+v", doc.Principals)
	}

	// The delete's predicate is the caller's input; the ownership check is a Go branch comparing a database value with
	// the principal, and it guards the delete.
	del := effect("Service.DeleteItem", "store/sqlite/sqlite.go:49")
	if del.Kind != "sql" || kinds(del.Args[0]) != "input" || del.Args[0][0].Detail != "req.ID" {
		t.Errorf("delete predicate: %+v", del.Args)
	}
	if del.Executor == nil || del.Executor.Kind != "transaction" || !del.Executor.Deferred || len(del.Executor.Commit) != 1 {
		t.Errorf("delete executor: %+v", del.Executor)
	}
	var owner *Guard
	for i, g := range del.Guards {
		if g.At == "store/sqlite/sqlite.go:46" {
			owner = &del.Guards[i]
		}
	}
	if owner == nil || owner.Taken || owner.Other != "returns-error" || len(owner.Clauses) != 1 || kinds(owner.Clauses[0].Operands[0]) != "database" || kinds(owner.Clauses[0].Operands[1]) != "principal" {
		t.Errorf("ownership guard: %+v", owner)
	}
	// The path goes through the driver interface, resolved to the one implementation wired in cmd/main.go.
	if p := del.Path; len(p) != 3 || p[1].Function != "function:store:Store.DeleteItem" || p[1].Dispatch != "interface" {
		t.Errorf("delete path: %+v", del.Path)
	}

	// The insert's owner is the principal, through a struct built in a helper and a lookup by the principal's id; the
	// constant 0 GetUserID returns when unauthenticated is excluded by `if id == 0 { return }` before the lookup.
	ins := effect("Service.CreateItem", "store/sqlite/sqlite.go:56")
	if kinds(ins.Args[0]) != "principal" || kinds(ins.Args[1]) != "input" {
		t.Errorf("insert values: %s / %s", kinds(ins.Args[0]), kinds(ins.Args[1]))
	}
	if ins.Executor.Kind != "database" {
		t.Errorf("insert executor: %+v", ins.Executor)
	}

	// The webhook: sent on a package channel through a non-blocking select (dropped when full), posted by a goroutine
	// started in init; the request's body is the request's input, traced through the channel.
	post := effect("Service.CreateItem", "hook/hook.go:16")
	if post.Kind != "network" || post.Async == nil || !strings.HasPrefix(post.Async.Via, "channel") || kinds(post.Args[2]) != "input" {
		t.Errorf("webhook post: %+v", post)
	}
	send := effect("Service.CreateItem", "hook/hook.go:24")
	if !strings.Contains(send.Description, "dropped when the channel is full") {
		t.Errorf("send: %s", send.Description)
	}
	var queue *AsyncSite
	for i, s := range doc.Async {
		if s.Kind == "channel" {
			queue = &doc.Async[i]
		}
	}
	if queue == nil || queue.Buffer != "8" || len(queue.Drop) != 1 || !strings.HasPrefix(queue.Storage, "in-process channel") {
		t.Errorf("queue: %+v", queue)
	}
	if g := effect("Service.CreateItem", "api/api.go:57"); g.Kind != "goroutine" {
		t.Errorf("goroutine: %+v", g)
	}

	// A callback parameter runs the closure its caller passed on this call string, not every closure passed to it
	// anywhere: PurgeFiles removes files and does not reach AnnounceFiles' HTTP request.
	for _, e := range doc.Entries {
		if !strings.HasSuffix(e.Function, "Service.PurgeFiles") {
			continue
		}
		var fs, net int
		for _, f := range e.Effects {
			switch f.Kind {
			case "filesystem":
				fs++
			case "network":
				net++
			}
		}
		if fs != 1 || net != 0 {
			t.Errorf("PurgeFiles effects: filesystem %d, network %d", fs, net)
		}
	}

	// A transaction written in SQL on a dedicated connection: a statement on the connection in the function that began
	// it is in the transaction, as is one a helper runs through an interface.
	for _, at := range []string{"store/sqlite/conn.go:22", "store/sqlite/sqlite.go:143"} {
		if e := effect("Service.ArchiveItem", at); e.Executor == nil || e.Executor.Kind != "transaction" || len(e.Executor.Begin) == 0 {
			t.Errorf("archive %s executor: %+v", at, e.Executor)
		}
	}

	// A TLS dial is a network effect, like a net or net/http call.
	if p := effect("Service.Probe", "api/probe.go:10"); p.Kind != "network" {
		t.Errorf("tls dial: %+v", p)
	}

	// Ids read from the database, split into batches by a generic helper and bound through a generic IN-clause builder:
	// the delete's values are the rows read, followed through re-slicing and append loops.
	if purge := effect("Service.PurgeMine", "store/sqlite/sqlite.go:69"); kinds(purge.Spread) != "database" {
		t.Errorf("purge values: %s", kinds(purge.Spread))
	}

	// A nil comparison decided on the call string: RemoveMine always sets Owner, so the unscoped delete is not followed,
	// and the decision is recorded. RemoveAll leaves Owner unset; that is not decided, and both deletes are reported.
	sqlAt := func(entry string) (map[string]bool, []Pruned) {
		for _, e := range doc.Entries {
			if strings.HasSuffix(e.Function, entry) {
				at := map[string]bool{}
				for _, f := range e.Effects {
					if f.Kind == "sql" && strings.HasPrefix(f.At, "store/sqlite/sqlite.go:11") {
						at[f.At] = true
					}
				}
				return at, e.Pruned
			}
		}
		t.Fatalf("no entry %s", entry)
		return nil, nil
	}
	mine, pruned := sqlAt("Service.RemoveMine")
	if !mine["store/sqlite/sqlite.go:113"] || mine["store/sqlite/sqlite.go:116"] {
		t.Errorf("RemoveMine deletes: %v", mine)
	}
	found := false
	for _, p := range pruned {
		found = found || (p.At == "store/sqlite/sqlite.go:112" && p.Always)
	}
	if !found {
		t.Errorf("RemoveMine pruned: %+v", pruned)
	}
	if all, _ := sqlAt("Service.RemoveAll"); !all["store/sqlite/sqlite.go:113"] || !all["store/sqlite/sqlite.go:116"] {
		t.Errorf("RemoveAll deletes: %v", all)
	}

	// A field set only under a condition (a nullable column) keeps its nil alternative: the check of it decides nothing
	// and the update after it is reported.
	detached := false
	for _, e := range doc.Entries {
		if strings.HasSuffix(e.Function, "Service.DetachItem") {
			for _, f := range e.Effects {
				detached = detached || (f.Kind == "sql" && f.Method == "ExecContext" && strings.HasPrefix(f.Function, "function:store/sqlite:DB.Detach"))
			}
		}
	}
	if !detached {
		t.Errorf("DetachItem: the update after a conditional field's nil check is missing")
	}

	// An interface only database/sql's handles implement: no implementation in the module, classed as data.
	classed := ""
	for _, u := range doc.Unresolved.Sites {
		if strings.HasSuffix(u.Callee, "execer.ExecContext") {
			classed = u.Dispatch + "/" + u.Class
		}
	}
	if classed != "unresolved/data" {
		t.Errorf("execer.ExecContext: %q", classed)
	}
}
