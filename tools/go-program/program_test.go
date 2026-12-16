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
	del := effect("Service.DeleteItem", "store/sqlite/sqlite.go:48")
	if del.Kind != "sql" || kinds(del.Args[0]) != "input" || del.Args[0][0].Detail != "req.ID" {
		t.Errorf("delete predicate: %+v", del.Args)
	}
	if del.Executor == nil || del.Executor.Kind != "transaction" || !del.Executor.Deferred || len(del.Executor.Commit) != 1 {
		t.Errorf("delete executor: %+v", del.Executor)
	}
	var owner *Guard
	for i, g := range del.Guards {
		if g.At == "store/sqlite/sqlite.go:45" {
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
	ins := effect("Service.CreateItem", "store/sqlite/sqlite.go:55")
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
	if g := effect("Service.CreateItem", "api/api.go:54"); g.Kind != "goroutine" {
		t.Errorf("goroutine: %+v", g)
	}
}
