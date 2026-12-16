package sqlite

import (
	"context"
	"database/sql"
	"strings"

	"example.com/app/store"
)

type DB struct{ db *sql.DB }

func New(db *sql.DB) *DB { return &DB{db: db} }

func (d *DB) ListUsers(ctx context.Context, find *store.FindUser) ([]*store.User, error) {
	where, args := "1 = 1", []any{}
	if find.ID != nil {
		where, args = where+" AND id = ?", append(args, *find.ID)
	}
	rows, err := d.db.QueryContext(ctx, "SELECT id, name FROM user WHERE "+where, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []*store.User
	for rows.Next() {
		u := &store.User{}
		if err := rows.Scan(&u.ID, &u.Name); err != nil {
			return nil, err
		}
		out = append(out, u)
	}
	return out, nil
}

func (d *DB) DeleteItem(ctx context.Context, del *store.DeleteItem) error {
	tx, err := d.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	var creatorID int32
	if err := tx.QueryRowContext(ctx, "SELECT creator_id FROM item WHERE id = ?", del.ID).Scan(&creatorID); err != nil {
		return err
	}
	if creatorID != del.ActorID {
		return store.ErrDenied
	}
	if _, err := tx.ExecContext(ctx, "DELETE FROM item WHERE id = ?", del.ID); err != nil {
		return err
	}
	return tx.Commit()
}

func (d *DB) CreateItem(ctx context.Context, item *store.Item) error {
	_, err := d.db.ExecContext(ctx, "INSERT INTO item (creator_id, title) VALUES (?, ?)", item.CreatorID, item.Title)
	return err
}

// PurgeOwned deletes the owner's items in batches: the ids are read from the database, split by a generic helper and
// bound through a generic IN-clause builder.
func (d *DB) PurgeOwned(ctx context.Context, ownerID int32) error {
	ids, err := d.ownedIDs(ctx, ownerID)
	if err != nil {
		return err
	}
	for _, batch := range batches(ids, 2) {
		clause, args := inClause(batch)
		if _, err := d.db.ExecContext(ctx, "DELETE FROM item WHERE id IN "+clause, args...); err != nil {
			return err
		}
	}
	return nil
}

func (d *DB) ownedIDs(ctx context.Context, ownerID int32) ([]int32, error) {
	rows, err := d.db.QueryContext(ctx, "SELECT id FROM item WHERE creator_id = ?", ownerID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var ids []int32
	for rows.Next() {
		var id int32
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		ids = append(ids, id)
	}
	return ids, nil
}

func batches[T any](values []T, size int) [][]T {
	var out [][]T
	for start := 0; start < len(values); start += size {
		out = append(out, values[start:min(start+size, len(values))])
	}
	return out
}

func inClause[T any](values []T) (string, []any) {
	marks := make([]string, 0, len(values))
	args := make([]any, 0, len(values))
	for _, v := range values {
		marks = append(marks, "?")
		args = append(args, v)
	}
	return "(" + strings.Join(marks, ", ") + ")", args
}

func (d *DB) RemoveItems(ctx context.Context, r *store.RemoveItems) error {
	if r.Owner != nil {
		_, err := d.db.ExecContext(ctx, "DELETE FROM item WHERE creator_id = ?", *r.Owner)
		return err
	}
	_, err := d.db.ExecContext(ctx, "DELETE FROM item")
	return err
}

// Detach marks a top-level item detached. The item's Parent is set only when the column is not null: a nil check of it
// is not decided by the store the memory model sees.
func (d *DB) Detach(ctx context.Context, id int32) error {
	it, err := d.loadItem(ctx, id)
	if err != nil {
		return err
	}
	if it.Parent != nil {
		return store.ErrDenied
	}
	_, err = d.db.ExecContext(ctx, "UPDATE item SET detached = 1 WHERE id = ?", id)
	if err != nil {
		return err
	}
	return touch(ctx, d.db, id)
}

// execer is implemented only by database/sql's handles: a call through it has no implementation in the module.
type execer interface {
	ExecContext(ctx context.Context, query string, args ...any) (sql.Result, error)
}

func touch(ctx context.Context, e execer, id int32) error {
	_, err := e.ExecContext(ctx, "UPDATE item SET touched = 1 WHERE id = ?", id)
	return err
}

func (d *DB) loadItem(ctx context.Context, id int32) (*store.Item, error) {
	it := &store.Item{}
	var parent sql.NullInt32
	if err := d.db.QueryRowContext(ctx, "SELECT title, parent_id FROM item WHERE id = ?", id).Scan(&it.Title, &parent); err != nil {
		return nil, err
	}
	if parent.Valid {
		p := parent.Int32
		it.Parent = &p
	}
	return it, nil
}
