// AppWorks probe (not part of Memos). What deleting a memo does to the rows that refer to it, through
// APIService.DeleteMemo and Memos's own integration harness (newIntegrationService: a migrated SQLite database in the
// test's temporary directory).
//
// Memos opens SQLite with foreign_keys(0) (store/db/sqlite/sqlite.go). Only memo_share declares a foreign key to memo
// (ON DELETE CASCADE), and with enforcement off it would not fire. The prediction comes from reading the deletion code,
// store/db/sqlite/memo_delete_policy.go and space_delete.go:deleteSQLiteMemoSetTx. In one transaction, the application
// itself deletes:
//   - the memo and its comment subtree (COMMENT relations, followed down);
//   - their memo_share, reaction and attachment rows;
//   - every memo_relation row with any of them as either endpoint.
//
// The probe prints the observed change per table, PRAGMA foreign_keys and any rows left pointing at a missing memo as
// APPWORKS-STATE lines before asserting, so the evidence is recorded even when the prediction is wrong.
package api

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"sort"
	"testing"

	"github.com/stretchr/testify/require"
	"google.golang.org/grpc/status"

	apipb "github.com/usememos/memos/proto/gen/api"
	"github.com/usememos/memos/store"
)

type appworksChange map[string]map[string]int

func appworksSnapshot(t *testing.T, db *sql.DB) map[string][]string {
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

func appworksDiff(before, after map[string][]string) appworksChange {
	out := appworksChange{}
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

// appworksOrphans counts rows that point at a memo that no longer exists.
func appworksOrphans(t *testing.T, db *sql.DB) map[string]int {
	t.Helper()
	out := map[string]int{}
	for table, query := range map[string]string{
		"memo_relation": "SELECT COUNT(*) FROM memo_relation WHERE memo_id NOT IN (SELECT id FROM memo) OR related_memo_id NOT IN (SELECT id FROM memo)",
		"reaction":      "SELECT COUNT(*) FROM reaction WHERE memo_id NOT IN (SELECT id FROM memo)",
		"attachment":    "SELECT COUNT(*) FROM attachment WHERE memo_id IS NOT NULL AND memo_id NOT IN (SELECT id FROM memo)",
		"memo_share":    "SELECT COUNT(*) FROM memo_share WHERE memo_id NOT IN (SELECT id FROM memo)",
	} {
		var n int
		require.NoError(t, db.QueryRow(query).Scan(&n))
		if n > 0 {
			out[table] = n
		}
	}
	return out
}

func appworksRecord(t *testing.T, label string, change any) {
	t.Helper()
	data, err := json.Marshal(map[string]any{"label": label, "change": change})
	require.NoError(t, err)
	fmt.Println("APPWORKS-STATE " + string(data))
}

type appworksFixture struct {
	svc            *APIService
	db             *sql.DB
	owner, other   *store.User
	target         *apipb.Memo
	ownerCtx, oCtx context.Context
}

// appworksSeed builds, through the API, a memo with a comment subtree, a reference from another memo, reactions, an
// attachment and a share link, and an unrelated memo of the same owner with its own reaction and attachment.
func appworksSeed(t *testing.T) appworksFixture {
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
	comment, err := svc.CreateMemoComment(otherCtx, &apipb.CreateMemoCommentRequest{Parent: target.Name, Comment: &apipb.Memo{Content: "appworks comment", Visibility: apipb.Visibility_PUBLIC}})
	require.NoError(t, err)
	_, err = svc.CreateMemoComment(ownerCtx, &apipb.CreateMemoCommentRequest{Parent: comment.Name, Comment: &apipb.Memo{Content: "appworks reply"}})
	require.NoError(t, err)
	referrer, err := svc.CreateMemo(ownerCtx, &apipb.CreateMemoRequest{Memo: &apipb.Memo{Content: "appworks referrer", Visibility: apipb.Visibility_PUBLIC}})
	require.NoError(t, err)
	_, err = svc.SetMemoRelations(ownerCtx, &apipb.SetMemoRelationsRequest{Name: referrer.Name, Relations: []*apipb.MemoRelation{{RelatedMemo: &apipb.MemoRelation_MemoRef{Name: target.Name}, Type: apipb.MemoRelation_REFERENCE}}})
	require.NoError(t, err)
	_, err = svc.UpsertMemoReaction(otherCtx, &apipb.UpsertMemoReactionRequest{Parent: target.Name, Reaction: &apipb.Reaction{ReactionType: "👍"}})
	require.NoError(t, err)
	_, err = svc.UpsertMemoReaction(ownerCtx, &apipb.UpsertMemoReactionRequest{Parent: comment.Name, Reaction: &apipb.Reaction{ReactionType: "👍"}})
	require.NoError(t, err)
	_, err = svc.CreateAttachment(ownerCtx, &apipb.CreateAttachmentRequest{Attachment: &apipb.Attachment{Filename: "appworks-target.txt", Type: "text/plain", Content: []byte("target"), Memo: &target.Name}})
	require.NoError(t, err)
	_, err = svc.CreateMemoShare(ownerCtx, &apipb.CreateMemoShareRequest{Parent: target.Name, MemoShare: &apipb.MemoShare{}})
	require.NoError(t, err)

	unrelated, err := svc.CreateMemo(ownerCtx, &apipb.CreateMemoRequest{Memo: &apipb.Memo{Content: "appworks unrelated", Visibility: apipb.Visibility_PUBLIC}})
	require.NoError(t, err)
	_, err = svc.UpsertMemoReaction(otherCtx, &apipb.UpsertMemoReactionRequest{Parent: unrelated.Name, Reaction: &apipb.Reaction{ReactionType: "🎉"}})
	require.NoError(t, err)
	_, err = svc.CreateAttachment(ownerCtx, &apipb.CreateAttachmentRequest{Attachment: &apipb.Attachment{Filename: "appworks-unrelated.txt", Type: "text/plain", Content: []byte("unrelated"), Memo: &unrelated.Name}})
	require.NoError(t, err)

	return appworksFixture{svc: svc, db: svc.Store.GetDriver().GetDB(), owner: owner, other: other, target: target, ownerCtx: ownerCtx, oCtx: otherCtx}
}

func TestAppWorksProbeOwnerDeleteMemoCleansUpInApplicationCode(t *testing.T) {
	f := appworksSeed(t)
	var foreignKeys int
	require.NoError(t, f.db.QueryRow("PRAGMA foreign_keys").Scan(&foreignKeys))
	before := appworksSnapshot(t, f.db)
	_, err := f.svc.DeleteMemo(f.ownerCtx, &apipb.DeleteMemoRequest{Name: f.target.Name})
	change := appworksDiff(before, appworksSnapshot(t, f.db))
	orphans := appworksOrphans(t, f.db)
	// Notifications name memos inside their JSON message, not in a column: no key or cleanup reaches them. Recorded, not
	// asserted beyond "unchanged", which the change above already covers.
	var inbox int
	require.NoError(t, f.db.QueryRow("SELECT COUNT(*) FROM inbox").Scan(&inbox))
	appworksRecord(t, "owner deletes memo", map[string]any{"error": fmt.Sprint(err), "foreign_keys": foreignKeys, "change": change, "orphans": orphans, "inbox_rows_after": inbox})

	require.NoError(t, err)
	require.Equal(t, 0, foreignKeys, "Memos opens SQLite with foreign_keys(0)")
	// The memo, its comment and the reply; their relations (comment, reply, the reference to the memo); the two
	// reactions on the memo and the comment; the memo's attachment and share link. Nothing else.
	require.Equal(t, appworksChange{
		"memo":          {"removed": 3, "added": 0},
		"memo_relation": {"removed": 3, "added": 0},
		"reaction":      {"removed": 2, "added": 0},
		"attachment":    {"removed": 1, "added": 0},
		"memo_share":    {"removed": 1, "added": 0},
	}, change)
	require.Empty(t, orphans)
}

func TestAppWorksProbeOtherUserDeleteMemoIsRefusedAndChangesNothing(t *testing.T) {
	f := appworksSeed(t)
	before := appworksSnapshot(t, f.db)
	_, err := f.svc.DeleteMemo(f.oCtx, &apipb.DeleteMemoRequest{Name: f.target.Name})
	change := appworksDiff(before, appworksSnapshot(t, f.db))
	appworksRecord(t, "other user deletes memo", map[string]any{"code": status.Code(err).String(), "change": change})

	require.Error(t, err)
	require.Empty(t, change)
}
