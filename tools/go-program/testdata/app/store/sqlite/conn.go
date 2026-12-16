package sqlite

import "context"

// Archive is a transaction written in SQL on a dedicated connection: BEGIN IMMEDIATE, statements on the connection
// itself and through a helper, then COMMIT; a deferred ROLLBACK unless it committed.
func (d *DB) Archive(ctx context.Context, id int32) error {
	conn, err := d.db.Conn(ctx)
	if err != nil {
		return err
	}
	defer conn.Close()
	if _, err := conn.ExecContext(ctx, "BEGIN IMMEDIATE"); err != nil {
		return err
	}
	committed := false
	defer func() {
		if !committed {
			_, _ = conn.ExecContext(context.WithoutCancel(ctx), "ROLLBACK")
		}
	}()
	if _, err := conn.ExecContext(ctx, "UPDATE item SET archived = 1 WHERE id = ?", id); err != nil {
		return err
	}
	if err := touch(ctx, conn, id); err != nil {
		return err
	}
	if _, err := conn.ExecContext(ctx, "COMMIT"); err != nil {
		return err
	}
	committed = true
	return nil
}
