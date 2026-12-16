// AppWorks probe (not part of Memos). What APIService.CreateMemo leaves behind when it fails, induced in Memos's own
// integration store (newIntegrationService: a migrated SQLite database in the test's temporary directory).
//
// Read from the source, not yet observed:
//   - store/db/sqlite/memo_attachment.go:15 ApplyMemoMutation runs on one connection with BEGIN IMMEDIATE, and a
//     deferred ROLLBACK unless it committed. It inserts the memo first, then binds the request's attachments
//     (UPDATE attachment SET memo_id = ...).
//   - After that, the handler dispatches webhooks, publishes an SSE event, and creates one inbox row per newly mentioned
//     user (memo_mention_helpers.go), queueing an email after each. These steps are "best effort": a failure is logged
//     and CreateMemo still succeeds.
//
// Failure 1 (in the transaction): a SQLite trigger the probe creates aborts the attachment binding, but only when the
// new memo row is already visible in the same transaction.
// Failure 2 (after the commit): a trigger aborts every inbox insert. With email notification enabled, the probe captures
// the email sender through Memos's own hook, APIService.NotificationEmailSender, so nothing leaves the process. A control
// run without the trigger shows that the inbox row and the email happen.
//
// Every result is printed as an APPWORKS-STATE line before any assertion.
package api

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
	"google.golang.org/grpc/status"

	"github.com/usememos/memos/internal/email"
	apipb "github.com/usememos/memos/proto/gen/api"
	storepb "github.com/usememos/memos/proto/gen/store"
	"github.com/usememos/memos/store"
)

type awCreChange map[string]map[string]int

func awCreSnapshot(t *testing.T, db *sql.DB) map[string][]string {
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

func awCreDiff(before, after map[string][]string) awCreChange {
	out := awCreChange{}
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

func awCreRecord(t *testing.T, label string, change any) {
	t.Helper()
	data, err := json.Marshal(map[string]any{"label": label, "change": change})
	require.NoError(t, err)
	fmt.Println("APPWORKS-STATE " + string(data))
}

func TestAppWorksProbeCreateMemoFailureInsideTransactionRollsBack(t *testing.T) {
	ctx := context.Background()
	svc := newIntegrationService(t)
	db := svc.Store.GetDriver().GetDB()
	owner, err := svc.Store.CreateUser(ctx, &store.User{Username: "appworks-owner", Role: store.RoleUser, Email: "appworks-owner@example.com"})
	require.NoError(t, err)
	ownerCtx := userCtx(ctx, owner.ID)
	attachment, err := svc.CreateAttachment(ownerCtx, &apipb.CreateAttachmentRequest{Attachment: &apipb.Attachment{Filename: "appworks-unbound.txt", Type: "text/plain", Content: []byte("unbound")}})
	require.NoError(t, err)
	// Fires only when the new memo row is visible in the transaction that binds the attachment.
	_, err = db.Exec(`CREATE TRIGGER appworks_fail_attachment_bind BEFORE UPDATE OF memo_id ON attachment
		WHEN (SELECT COUNT(*) FROM memo WHERE content = 'appworks create failure') = 1
		BEGIN SELECT RAISE(ABORT, 'appworks induced failure'); END`)
	require.NoError(t, err)
	before := awCreSnapshot(t, db)

	_, cerr := svc.CreateMemo(ownerCtx, &apipb.CreateMemoRequest{Memo: &apipb.Memo{Content: "appworks create failure", Visibility: apipb.Visibility_PUBLIC, Attachments: []*apipb.Attachment{{Name: attachment.Name}}}})
	change := awCreDiff(before, awCreSnapshot(t, db))
	var unbound int
	require.NoError(t, db.QueryRow("SELECT COUNT(*) FROM attachment WHERE memo_id IS NULL").Scan(&unbound))
	awCreRecord(t, "create memo, failure inside the transaction", map[string]any{"error": fmt.Sprint(cerr), "code": status.Code(cerr).String(), "induced": strings.Contains(fmt.Sprint(cerr), "appworks induced failure"), "change": change, "unbound_attachments_after": unbound})

	require.Error(t, cerr)
	require.Contains(t, cerr.Error(), "appworks induced failure", "the failure is the induced one, raised after the memo row was inserted in the transaction")
	require.Equal(t, awCreChange{}, change, "the transaction rolled back: no memo row, the attachment still unbound")
	require.Equal(t, 1, unbound)
}

func awCreMentionSetup(t *testing.T) (*APIService, *sql.DB, context.Context, *store.User, *[]*email.Message) {
	t.Helper()
	ctx := context.Background()
	svc := newIntegrationService(t)
	svc.Profile.InstanceURL = "http://localhost:8080"
	sent := &[]*email.Message{}
	svc.NotificationEmailSender = func(_ *email.Config, message *email.Message) { *sent = append(*sent, message) }
	_, err := svc.Store.UpsertInstanceSetting(ctx, &storepb.InstanceSetting{
		Key: storepb.InstanceSettingKey_NOTIFICATION,
		Value: &storepb.InstanceSetting_NotificationSetting{NotificationSetting: &storepb.InstanceNotificationSetting{
			Email: &storepb.InstanceNotificationSetting_EmailSetting{Enabled: true, SmtpHost: "smtp.example.invalid", SmtpPort: 587, FromEmail: "bot@example.invalid"},
		}},
	})
	require.NoError(t, err)
	author, err := svc.Store.CreateUser(ctx, &store.User{Username: "appworks-author", Role: store.RoleUser, Email: "appworks-author@example.invalid"})
	require.NoError(t, err)
	target, err := svc.Store.CreateUser(ctx, &store.User{Username: "appworks-target", Role: store.RoleUser, Email: "appworks-target@example.invalid"})
	require.NoError(t, err)
	return svc, svc.Store.GetDriver().GetDB(), userCtx(ctx, author.ID), target, sent
}

func TestAppWorksProbeCreateMemoMentionInboxFailureAfterCommitIsSwallowed(t *testing.T) {
	for _, induced := range []bool{false, true} {
		svc, db, authorCtx, target, sent := awCreMentionSetup(t)
		if induced {
			_, err := db.Exec(`CREATE TRIGGER appworks_fail_inbox_insert BEFORE INSERT ON inbox
				BEGIN SELECT RAISE(ABORT, 'appworks induced failure'); END`)
			require.NoError(t, err)
		}
		before := awCreSnapshot(t, db)
		memo, cerr := svc.CreateMemo(authorCtx, &apipb.CreateMemoRequest{Memo: &apipb.Memo{Content: fmt.Sprintf("Hello @%s", target.Username), Visibility: apipb.Visibility_PUBLIC}})
		change := awCreDiff(before, awCreSnapshot(t, db))
		label := "create memo with a mention, control (no failure)"
		if induced {
			label = "create memo with a mention, inbox insert fails after the commit"
		}
		awCreRecord(t, label, map[string]any{"error": fmt.Sprint(cerr), "change": change, "emails_queued": len(*sent), "memo_returned": memo != nil})

		require.NoError(t, cerr, "CreateMemo succeeds either way")
		require.NotNil(t, memo)
		require.Equal(t, map[string]int{"removed": 0, "added": 1}, change["memo"])
		if induced {
			require.NotContains(t, change, "inbox", "no inbox row")
			require.Empty(t, *sent, "no email: it is queued only after the inbox row is created")
		} else {
			require.Equal(t, map[string]int{"removed": 0, "added": 1}, change["inbox"])
			require.Len(t, *sent, 1)
			require.Equal(t, []string{target.Email}, (*sent)[0].To)
		}
	}
}
