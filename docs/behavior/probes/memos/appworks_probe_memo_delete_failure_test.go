// AppWorks probe (not part of Memos). What APIService.DeleteMemo leaves behind when it fails, induced in Memos's own
// integration store (newIntegrationService: a migrated SQLite database in the test's temporary directory).
//
// Read from the source, not yet observed:
//   - store/db/sqlite/memo_delete_policy.go:13 opens a database/sql transaction, defers Rollback and commits at :63.
//     Inside it, deleteSQLiteMemoSetTx (space_delete.go:94) deletes memo_share, memo, reaction, attachment and
//     memo_relation, in that order.
//   - After the commit, the handler publishes an SSE event, may queue a webhook, and then deletes attachment storage
//     (memo_service.go:555). A storage failure there returns Internal, "memo was deleted but attachment storage cleanup
//     failed".
//
// Failure 1 (in the transaction): a SQLite trigger the probe creates aborts the attachment DELETE, but only when the
// memo row is already gone in the same transaction. So the abort itself shows that the earlier deletes had run when it
// fired.
// Failure 2 (after the commit): Memos's own failpoint, store.WithDeleteAttachmentStorageFailpoint.
//
// Every result is printed as an APPWORKS-STATE line before any assertion, so it is recorded even when the prediction is
// wrong.
package api

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
	"google.golang.org/grpc/status"

	apipb "github.com/usememos/memos/proto/gen/api"
	"github.com/usememos/memos/store"
)

type awDelChange map[string]map[string]int

func awDelSnapshot(t *testing.T, db *sql.DB) map[string][]string {
	t.Helper()
	rows, err := db.Query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
	require.NoError(t, err)
	var tables []string
	for rows.Next() {
		var name string
		require.NoError(t, rows.Scan(&name))
		tables = append(tables, name)
	}
	require.NoError(t, rows.Close())
	out := map[string][]string{}
	for _, table := range tables {
		r, err := db.Query(fmt.Sprintf("SELECT * FROM %q", table))
		require.NoError(t, err)
		columns, err := r.Columns()
		require.NoError(t, err)
		for r.Next() {
			values := make([]any, len(columns))
			pointers := make([]any, len(columns))
			for i := range values {
				pointers[i] = &values[i]
			}
			require.NoError(t, r.Scan(pointers...))
			for i, v := range values {
				if b, ok := v.([]byte); ok {
					values[i] = string(b)
				}
			}
			out[table] = append(out[table], fmt.Sprint(values...))
		}
		require.NoError(t, r.Close())
		sort.Strings(out[table])
	}
	return out
}

func awDelDiff(before, after map[string][]string) awDelChange {
	out := awDelChange{}
	tables := map[string]bool{}
	for k := range before {
		tables[k] = true
	}
	for k := range after {
		tables[k] = true
	}
	count := func(rows []string) map[string]int {
		m := map[string]int{}
		for _, r := range rows {
			m[r]++
		}
		return m
	}
	for table := range tables {
		b, a := count(before[table]), count(after[table])
		removed, added := 0, 0
		for row, n := range b {
			if n > a[row] {
				removed += n - a[row]
			}
		}
		for row, n := range a {
			if n > b[row] {
				added += n - b[row]
			}
		}
		if removed > 0 || added > 0 {
			out[table] = map[string]int{"removed": removed, "added": added}
		}
	}
	return out
}

func awDelRecord(t *testing.T, label string, change any) {
	t.Helper()
	data, err := json.Marshal(map[string]any{"label": label, "change": change})
	require.NoError(t, err)
	fmt.Println("APPWORKS-STATE " + string(data))
}

type awDelFixture struct {
	svc      *APIService
	db       *sql.DB
	target   *apipb.Memo
	targetID int32
	ownerCtx context.Context
}

// awDelSeed creates, through the API, a memo with a comment, a reaction, an attachment and a share link, plus an
// unrelated memo with its own attachment.
func awDelSeed(t *testing.T) awDelFixture {
	t.Helper()
	ctx := context.Background()
	svc := newIntegrationService(t)
	owner, err := svc.Store.CreateUser(ctx, &store.User{Username: "appworks-owner", Role: store.RoleUser, Email: "appworks-owner@example.com"})
	require.NoError(t, err)
	other, err := svc.Store.CreateUser(ctx, &store.User{Username: "appworks-other", Role: store.RoleUser, Email: "appworks-other@example.com"})
	require.NoError(t, err)
	ownerCtx, otherCtx := userCtx(ctx, owner.ID), userCtx(ctx, other.ID)

	target, err := svc.CreateMemo(ownerCtx, &apipb.CreateMemoRequest{Memo: &apipb.Memo{Content: "appworks target", Visibility: apipb.Visibility_PUBLIC}})
	require.NoError(t, err)
	_, err = svc.CreateMemoComment(otherCtx, &apipb.CreateMemoCommentRequest{Parent: target.Name, Comment: &apipb.Memo{Content: "appworks comment", Visibility: apipb.Visibility_PUBLIC}})
	require.NoError(t, err)
	_, err = svc.UpsertMemoReaction(otherCtx, &apipb.UpsertMemoReactionRequest{Parent: target.Name, Reaction: &apipb.Reaction{ReactionType: "👍"}})
	require.NoError(t, err)
	_, err = svc.CreateAttachment(ownerCtx, &apipb.CreateAttachmentRequest{Attachment: &apipb.Attachment{Filename: "appworks-target.txt", Type: "text/plain", Content: []byte("target"), Memo: &target.Name}})
	require.NoError(t, err)
	_, err = svc.CreateMemoShare(ownerCtx, &apipb.CreateMemoShareRequest{Parent: target.Name, MemoShare: &apipb.MemoShare{}})
	require.NoError(t, err)
	unrelated, err := svc.CreateMemo(ownerCtx, &apipb.CreateMemoRequest{Memo: &apipb.Memo{Content: "appworks unrelated", Visibility: apipb.Visibility_PUBLIC}})
	require.NoError(t, err)
	_, err = svc.CreateAttachment(ownerCtx, &apipb.CreateAttachmentRequest{Attachment: &apipb.Attachment{Filename: "appworks-unrelated.txt", Type: "text/plain", Content: []byte("unrelated"), Memo: &unrelated.Name}})
	require.NoError(t, err)

	db := svc.Store.GetDriver().GetDB()
	var id int32
	require.NoError(t, db.QueryRow("SELECT id FROM memo WHERE uid = ?", strings.TrimPrefix(target.Name, "memos/")).Scan(&id))
	return awDelFixture{svc: svc, db: db, target: target, targetID: id, ownerCtx: ownerCtx}
}

func TestAppWorksProbeDeleteMemoFailureInsideTransactionRollsBack(t *testing.T) {
	f := awDelSeed(t)
	// Fires only when the target memo row is already gone in the deleting transaction.
	_, err := f.db.Exec(fmt.Sprintf(`CREATE TRIGGER appworks_fail_attachment_delete BEFORE DELETE ON attachment
		WHEN (SELECT COUNT(*) FROM memo WHERE id = %d) = 0
		BEGIN SELECT RAISE(ABORT, 'appworks induced failure'); END`, f.targetID))
	require.NoError(t, err)
	before := awDelSnapshot(t, f.db)
	events := f.svc.SSEHub.Subscribe()
	defer f.svc.SSEHub.Unsubscribe(events)

	_, derr := f.svc.DeleteMemo(f.ownerCtx, &apipb.DeleteMemoRequest{Name: f.target.Name})
	change := awDelDiff(before, awDelSnapshot(t, f.db))
	sse := collectEventsFor(events.events, 200*time.Millisecond)
	awDelRecord(t, "delete memo, failure inside the transaction", map[string]any{"error": fmt.Sprint(derr), "code": status.Code(derr).String(), "induced": strings.Contains(fmt.Sprint(derr), "appworks induced failure"), "change": change, "sse_events": len(sse)})

	require.Error(t, derr)
	require.Contains(t, derr.Error(), "appworks induced failure", "the failure is the induced one, raised after the memo row was deleted in the transaction")
	require.Equal(t, awDelChange{}, change, "the transaction rolled back: no table changed")
	require.Empty(t, sse, "no SSE event: the handler returned before publishing")
}

func TestAppWorksProbeDeleteMemoStorageFailureAfterCommitKeepsDeletion(t *testing.T) {
	f := awDelSeed(t)
	before := awDelSnapshot(t, f.db)
	events := f.svc.SSEHub.Subscribe()
	defer f.svc.SSEHub.Unsubscribe(events)

	_, derr := f.svc.DeleteMemo(store.WithDeleteAttachmentStorageFailpoint(f.ownerCtx), &apipb.DeleteMemoRequest{Name: f.target.Name})
	change := awDelDiff(before, awDelSnapshot(t, f.db))
	sse := collectEventsFor(events.events, 200*time.Millisecond)
	var memoLeft int
	require.NoError(t, f.db.QueryRow("SELECT COUNT(*) FROM memo WHERE id = ?", f.targetID).Scan(&memoLeft))
	awDelRecord(t, "delete memo, storage failure after the commit", map[string]any{"error": fmt.Sprint(derr), "code": status.Code(derr).String(), "change": change, "target_rows_left": memoLeft, "sse_events": len(sse)})

	require.Error(t, derr)
	require.Equal(t, "Internal", status.Code(derr).String())
	require.Contains(t, derr.Error(), "memo was deleted but attachment storage cleanup failed")
	require.Equal(t, 0, memoLeft, "the deletion was committed before storage cleanup failed")
	require.Equal(t, awDelChange{
		"memo":          {"removed": 2, "added": 0},
		"memo_relation": {"removed": 1, "added": 0},
		"reaction":      {"removed": 1, "added": 0},
		"attachment":    {"removed": 1, "added": 0},
		"memo_share":    {"removed": 1, "added": 0},
	}, change, "the memo and its comment, the comment link, the reaction, the attachment row and the share are gone")
	require.Len(t, sse, 1, "the SSE event was published although the request failed")
}
