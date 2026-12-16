/**
 * A small Go + proto application written for the path-validation tests: each function exists to give one citation a
 * known place on (or off) an operation's path. The comments name the case each function serves.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export const FILES: Record<string, string> = {
  "go.mod": "module example.com/notes\n\ngo 1.22\n",
  "proto/api/note_service.proto": `syntax = "proto3";

package notes.api;

service NoteService {
  rpc GetNote(GetNoteRequest) returns (Note);
  rpc DeleteNote(DeleteNoteRequest) returns (Note);
  rpc ListNotes(ListNotesRequest) returns (ListNotesResponse);
}

message GetNoteRequest { string name = 1; }
message DeleteNoteRequest { string name = 1; }
message ListNotesRequest { int32 page_size = 1; }
message ListNotesResponse { repeated Note notes = 1; }
message Note { string name = 1; string body = 2; }
`,
  "server/api/service.go": `package api

import (
	"context"

	apipb "example.com/notes/proto/gen/api"
	"example.com/notes/store"
)

type APIService struct {
	Store *store.Store
}

// GetNote: a direct call, a call inside a branch, an interface call (in Store.GetNote) and a call through a function value.
func (s *APIService) GetNote(ctx context.Context, request *apipb.GetNoteRequest) (*apipb.Note, error) {
	note, err := s.Store.GetNote(ctx, request.Name)
	if err != nil {
		return nil, err
	}
	if request.Name == "audited" {
		s.audit(ctx, note)
	}
	render := pickRenderer(request.Name)
	render(note)
	notifier := s.Store.Notifier()
	notifier.Notify(note)
	return toProto(note), nil
}

// DeleteNote: writes, and reaches the shared converter by a second route.
func (s *APIService) DeleteNote(ctx context.Context, request *apipb.DeleteNoteRequest) (*apipb.Note, error) {
	note, err := s.Store.GetNote(ctx, request.Name)
	if err != nil {
		return nil, err
	}
	if err := s.Store.DeleteNote(ctx, request.Name); err != nil {
		return nil, err
	}
	return toProto(note), nil
}

// ListNotes: reaches the converter by two routes (directly, and through convertAll).
func (s *APIService) ListNotes(ctx context.Context, request *apipb.ListNotesRequest) (*apipb.ListNotesResponse, error) {
	notes, err := s.Store.ListNotes(ctx)
	if err != nil {
		return nil, err
	}
	first := toProto(notes[0])
	return &apipb.ListNotesResponse{Notes: append([]*apipb.Note{first}, convertAll(notes)...)}, nil
}

func (s *APIService) audit(ctx context.Context, note *store.Note) {
	s.Store.RecordAudit(ctx, note.Name)
}

func convertAll(notes []*store.Note) []*apipb.Note {
	list := []*apipb.Note{}
	for _, n := range notes {
		list = append(list, toProto(n))
	}
	return list
}

func toProto(note *store.Note) *apipb.Note {
	return &apipb.Note{Name: note.Name, Body: note.Body}
}

func pickRenderer(name string) func(*store.Note) {
	if name == "" {
		return renderPlain
	}
	return renderRich
}

// renderRich is only ever called through a function value: no resolved path reaches it.
func renderRich(note *store.Note) {
	note.Body = "<p>" + note.Body + "</p>"
}

func renderPlain(note *store.Note) {}

// orphanQuery is reached by no operation.
func orphanQuery(s *store.Store) {
	s.Raw("SELECT body FROM note WHERE secret = 1")
}
`,
  "store/store.go": `package store

import (
	"context"
	"database/sql"
)

type Note struct {
	Name string
	Body string
}

type Cache interface {
	Remember(note *Note)
}

type memoryCache struct{}

func (c *memoryCache) Remember(note *Note) {}

type Store struct {
	db    *sql.DB
	Cache Cache
}

func (s *Store) GetNote(ctx context.Context, name string) (*Note, error) {
	row := s.queryNote(ctx, name)
	note := &Note{}
	s.Cache.Remember(note)
	return note, row.Scan(&note.Name, &note.Body)
}

// queryNote is reached from GetNote through Store.GetNote, and from DeleteNote by two routes of equal length.
func (s *Store) queryNote(ctx context.Context, name string) *sql.Row {
	return s.db.QueryRowContext(ctx, "SELECT name, body FROM note WHERE name = ?", name)
}

func (s *Store) ListNotes(ctx context.Context) ([]*Note, error) {
	rows, err := s.db.QueryContext(ctx, "SELECT name, body FROM note")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	return nil, nil
}

func (s *Store) DeleteNote(ctx context.Context, name string) error {
	s.queryNote(ctx, name)
	_, err := s.db.ExecContext(ctx, "DELETE FROM note WHERE name = ?", name)
	return err
}

func (s *Store) RecordAudit(ctx context.Context, name string) {
	s.db.ExecContext(ctx, "INSERT INTO audit (note) VALUES (?)", name)
}

type Mailer struct{}

// Notify is only called on a value the resolver cannot type: an unresolved call site names it.
func (m *Mailer) Notify(note *Note) {}

func (s *Store) Notifier() *Mailer {
	return &Mailer{}
}

func (s *Store) Raw(query string) {
	s.db.Exec(query)
}
`,
  "server/api/service_test.go": `package api

import (
	"context"
	"testing"

	apipb "example.com/notes/proto/gen/api"
)

func TestGetNote(t *testing.T) {
	s := &APIService{}
	_, _ = s.GetNote(context.Background(), &apipb.GetNoteRequest{Name: "a"})
	seed(t, "SELECT name FROM note LIMIT 1")
}

func seed(t *testing.T, query string) {}
`
};

// Fixed commit dates: the same files give the same revision whenever they are committed. With the clock's, two builds of
// the same fixture on either side of a second boundary got different revisions, and so different graph digests (the
// intermittent data-graph determinism failure).
const DATE = "2026-01-01T00:00:00Z";
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.email=t@example.invalid", "-c", "user.name=test", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_DATE: DATE, GIT_COMMITTER_DATE: DATE } }).trim();

export function notesApp(files: Record<string, string> = FILES): { repo: string; revision: string; commit(changes: Record<string, string>, message: string): string } {
  const repo = mkdtempSync(join(tmpdir(), "graph-notes-"));
  const write = (all: Record<string, string>) => {
    for (const [path, text] of Object.entries(all)) {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), text);
    }
  };
  write(files);
  git(repo, "init", "-q");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "notes");
  return {
    repo,
    revision: git(repo, "rev-parse", "HEAD"),
    commit(changes, message) {
      write(changes);
      git(repo, "add", "-A");
      git(repo, "commit", "-qm", message);
      return git(repo, "rev-parse", "HEAD");
    }
  };
}

/** The 1-based line of the first line containing `text` in a file of the app. */
export function lineOf(path: string, text: string, files: Record<string, string> = FILES): { path: string; line: number; quote: string } {
  const i = files[path]!.split("\n").findIndex((l) => l.includes(text));
  if (i < 0) throw new Error(`${text} not in ${path}`);
  return { path, line: i + 1, quote: text };
}
