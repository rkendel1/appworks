package sqlite

import (
	"context"
	"database/sql"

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
