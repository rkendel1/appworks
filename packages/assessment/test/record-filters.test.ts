/**
 * Which rows a query touches, read from the query as written: the SQL statement reader, the Go statement rebuilder and
 * the Knex/Drizzle chain readers. A filter that is not read is said to be not read; nothing is guessed.
 */
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { analyzeTypeScript, goSqlStatements, HOLE, readSqlStatement } from "../src/index.js";

const conds = (f: { status: string; all?: Array<{ column: string; op: string; value?: { expression: string; argument?: string }; when?: string }> }) =>
  (f.all ?? []).map((c) => `${c.column} ${c.op}${c.value ? ` ${c.value.argument ?? c.value.expression}` : ""}${c.when ? ` [${c.when}]` : ""}`);

describe("SQL statements", () => {
  it("reads a delete's table and every condition, binding placeholders to the listed arguments", () => {
    const st = readSqlStatement("DELETE FROM highlights WHERE id = ? AND user_id = ?", [], ["id", "userID"]);
    expect(st.kind).toBe("delete");
    expect(st.table).toBe("highlights");
    expect(conds(st.filter as never)).toEqual(["id = id", "user_id = userID"]);
  });

  it("keeps an OR as alternatives and a code-built list as the code's expression", () => {
    const st = readSqlStatement(`DELETE FROM memo_relation WHERE memo_id IN ${HOLE(0)} OR related_memo_id IN ${HOLE(1)}`, ["memoClause", "relatedClause"]);
    expect(st.filter).toEqual({
      status: "read",
      all: [],
      any: [[[{ column: "memo_id", op: "in", value: { expression: "memoClause", kind: "expression" } }], [{ column: "related_memo_id", op: "in", value: { expression: "relatedClause", kind: "expression" } }]]],
      unresolved: []
    });
  });

  it("says a statement without WHERE touches every row, and a WHERE built at run time is unresolved", () => {
    expect(readSqlStatement("DELETE FROM user_setting").filter).toEqual({ status: "none" });
    const st = readSqlStatement(`SELECT ${HOLE(0)} FROM memo WHERE ${HOLE(1)}`, ["fields", "clause"]);
    expect(st.filter).toEqual({ status: "read", all: [], unresolved: ["{clause}"] });
  });

  it("reads joins, update columns, subqueries, and does not take a CTE's name for a table", () => {
    const sel = readSqlStatement("SELECT m.id FROM memo m LEFT JOIN memo_relation r ON r.memo_id = m.id AND r.type = 'COMMENT' WHERE m.creator_id = ? AND m.id IN (SELECT memo_id FROM reaction WHERE creator_id = ?)", [], ["actor", "actor"]);
    expect(sel.joins).toEqual([{ table: "memo_relation", kind: "left join", on: [{ column: "r.memo_id", op: "=", value: { expression: "m.id", kind: "column" } }, { column: "r.type", op: "=", value: { expression: "'COMMENT'", kind: "literal" } }] }]);
    expect(sel.tables).toEqual(["memo", "memo_relation", "reaction"]);
    const upd = readSqlStatement("UPDATE memo SET content = ?, updated_ts = ? WHERE id = ? AND creator_id = ?", [], ["c", "t", "id", "actor"]);
    expect(upd.sets).toEqual({ columns: ["content", "updated_ts"] });
    expect(conds(upd.filter as never)).toEqual(["id = id", "creator_id = actor"]);
    const cte = readSqlStatement("WITH RECURSIVE sub(id) AS (SELECT id FROM memo WHERE id = ? UNION ALL SELECT r.memo_id FROM memo_relation r JOIN sub ON r.related_memo_id = sub.id) SELECT id FROM sub");
    expect(cte.table).toBeUndefined();
    expect(cte.tables).toEqual(["memo", "memo_relation"]);
    expect(cte.notes![0]).toMatch(/CTE sub/);
  });
});

describe("Go statements", () => {
  const GO = `package store

import (
	"context"
	"fmt"
	"strings"
)

func (d *DB) DeleteNote(ctx context.Context, id int32, owner int32) error {
	_, err := d.db.ExecContext(ctx, "DELETE FROM note WHERE id = ? AND owner_id = ?", id, owner)
	return err
}

func deleteNotesTx(ctx context.Context, tx dbExecutor, ids []int32) error {
	clause, args := inClause(ids)
	query := "DELETE FROM note WHERE id IN " + clause
	if _, err := tx.ExecContext(ctx, query, args...); err != nil {
		return err
	}
	return nil
}

func (d *DB) ListNotes(ctx context.Context, find *FindNote) ([]*Note, error) {
	where, args := []string{"1 = 1"}, []any{}
	if err := filter.AppendConditions(ctx, find.Filters, &where, &args); err != nil {
		return nil, err
	}
	if v := find.CreatorID; v != nil {
		where, args = append(where, "note.creator_id = ?"), append(args, *v)
	}
	where = append(where, fmt.Sprintf("note.visibility IN (%s)", strings.Join(find.Visibilities, ",")))
	rows, err := d.db.QueryContext(ctx, "SELECT id FROM note WHERE "+strings.Join(where, " AND ")+" ORDER BY id", args...)
	return scan(rows, err)
}
`;

  it("binds listed arguments, keeps a concatenated list as a hole, and notes a spread", () => {
    const all = goSqlStatements(GO);
    const del = all.find((s) => s.function === "DB.DeleteNote")!.statement;
    expect(del.method).toBe("ExecContext");
    expect(conds(del.filter as never)).toEqual(["id = id", "owner_id = owner"]);
    const tx = all.find((s) => s.function === "deleteNotesTx")!.statement;
    expect(tx.text).toBe("DELETE FROM note WHERE id IN {clause}");
    expect(tx.spread).toBe("args");
    expect(conds(tx.filter as never)).toEqual(["id in clause"]);
  });

  it("says when a statement runs in a transaction: one the function opens, or a handle named tx", () => {
    const src = `package store

func (d *DB) Delete(ctx context.Context, id int32) error {
	tx, err := d.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, "DELETE FROM note WHERE id = ?", id); err != nil {
		return err
	}
	return tx.Commit()
}

func deleteTags(ctx context.Context, tx dbExecutor, id int32) error {
	_, err := tx.ExecContext(ctx, "DELETE FROM tag WHERE note_id = ?", id)
	return err
}

func (d *DB) Plain(ctx context.Context, id int32) error {
	_, err := d.db.ExecContext(ctx, "DELETE FROM pin WHERE id = ?", id)
	return err
}
`;
    const all = goSqlStatements(src);
    expect(all.map((s) => [s.function, s.statement.receiver, s.statement.transaction])).toEqual([
      ["DB.Delete", "tx", { kind: "opened-here", line: 4 }],
      ["deleteTags", "tx", { kind: "handle", name: "tx" }],
      ["DB.Plain", "d", undefined]
    ]);
  });

  it("reads a WHERE slice's fragments, each appended one conditional, and flags the slice passed elsewhere", () => {
    const list = goSqlStatements(GO).find((s) => s.function === "DB.ListNotes")!.statement;
    expect(conds(list.filter as never)).toEqual(["note.creator_id = *v [appended to where at line 29]", 'note.visibility in strings.Join(find.Visibilities, ",") [appended to where at line 31]']);
    expect((list.filter as { unresolved: string[] }).unresolved).toEqual(["&where is passed to filter.AppendConditions, which may add conditions (line 25)"]);
  });
});

describe("Knex and Drizzle chains", () => {
  function program(files: Record<string, string>) {
    const repo = mkdtempSync(join(tmpdir(), "filters-"));
    for (const [p, text] of Object.entries(files)) {
      mkdirSync(dirname(join(repo, p)), { recursive: true });
      writeFileSync(join(repo, p), text);
    }
    return analyzeTypeScript(repo);
  }

  it("resolves Knex columns through enums and template strings, reads where/whereIn/orWhere, and does not claim 'no filter' for a builder kept in a variable", () => {
    const p = program({
      "src/types.ts": `export enum FieldNameNote { id = 'id', ownerId = 'owner_id' }\nexport const TableNote = 'note';\n`,
      "src/notes.ts": `import { FieldNameNote, TableNote } from './types';
export class Notes {
  constructor(private knex: any) {}
  async remove(noteId: number, userId: number) {
    await this.knex(TableNote).where(FieldNameNote.id, noteId).andWhere(\`\${TableNote}.\${FieldNameNote.ownerId}\`, userId).delete();
  }
  async either(a: number, b: number) {
    return await this.knex(TableNote).whereIn(FieldNameNote.id, [a, b]).orWhere(FieldNameNote.ownerId, b).select();
  }
  async all() {
    return await this.knex(TableNote).select();
  }
  async create(ownerId: number) {
    return await this.knex.transaction(async (trx: any) => {
      return await trx(
        TableNote,
      ).insert({ [FieldNameNote.ownerId]: ownerId }, [FieldNameNote.id]);
    });
  }
  async later(id: number) {
    const q = this.knex(TableNote).select();
    if (id) q.where(FieldNameNote.id, id);
    return await q;
  }
}
`
    });
    const shape = (symbol: string) => p.tables.find((t) => t.symbol.endsWith(symbol))!.shape!;
    expect(conds(shape("Notes.remove").filter as never)).toEqual(["id = noteId", "note.owner_id = userId"]);
    const either = shape("Notes.either").filter as { any?: unknown[][][] };
    expect(either.any).toHaveLength(1);
    expect(either.any![0]).toHaveLength(2);
    expect(shape("Notes.all").filter).toEqual({ status: "none" });
    expect(shape("Notes.later").filter.status).toBe("not-read");
    // A table argument with a trailing comma, as formatters write it, is still the table.
    const create = p.tables.find((t) => t.symbol.endsWith("Notes.create"))!;
    expect([create.table, create.operation, create.methods.join("."), create.shape!.transaction?.kind, create.shape!.sets?.columns]).toEqual(["note", "write", "insert", "callback", ["owner_id"]]);
  });

  it("says when a query runs inside a transaction callback or on a handle passed in", () => {
    const p = program({
      "src/schema.ts": `import { sqliteTable, text } from "drizzle-orm/sqlite-core";\nexport const notes = sqliteTable("notes", { id: text("id") });\n`,
      "src/repo.ts": `import { eq } from "drizzle-orm";
import { notes } from "./schema";
export class Repo {
  constructor(private db: any) {}
  async inside(id: string) {
    await this.db.transaction(async (tx) => {
      await tx.delete(notes).where(eq(notes.id, id));
    });
  }
  async given(tx: any, id: string) {
    await tx.delete(notes).where(eq(notes.id, id));
  }
  async outside(id: string) {
    await this.db.delete(notes).where(eq(notes.id, id));
  }
}
`
    });
    const tx = (s: string) => p.tables.find((t) => t.symbol.endsWith(s))!.shape!.transaction;
    expect(tx("Repo.inside")).toEqual({ kind: "callback", line: 6 });
    expect(tx("Repo.given")).toEqual({ kind: "handle", name: "tx" });
    expect(tx("Repo.outside")).toBeUndefined();
  });

  it("reads Drizzle conditions, a conditional one as conditional, and a raw sql fragment as unresolved", () => {
    const p = program({
      "src/schema.ts": `import { sqliteTable, text } from "drizzle-orm/sqlite-core";\nexport const highlights = sqliteTable("highlights", { id: text("id"), userId: text("userId"), color: text("color") });\n`,
      "src/repo.ts": `import { and, eq, sql } from "drizzle-orm";
import { highlights } from "./schema";
export class Repo {
  constructor(private db: any) {}
  async list(userId: string, color?: string) {
    return await this.db.select().from(highlights).where(and(eq(highlights.userId, userId), color ? eq(highlights.color, color) : undefined, sql\`1 = 1\`));
  }
}
`
    });
    const f = p.tables.find((t) => t.symbol.endsWith("Repo.list"))!.shape!.filter as { all: unknown[]; unresolved: string[] };
    expect(conds(f as never)).toEqual(["highlights.userId = userId", "highlights.color = color [color]"]);
    expect(f.unresolved).toEqual(["sql `1 = 1`"]);
  });

  it("resolves a call through a local made by a static factory, and only when every return constructs the same class", () => {
    const model = (extra: string) => `import { eq } from "drizzle-orm";
import { bookmarks } from "./schema";
export class Bookmark {
  constructor(private ctx: any, private data: { id: string }) {}
  static fromData(ctx: any, data: { id: string }) {
    return new Bookmark(ctx, data);
  }
  static async fromId(ctx: any, id: string) {
    const row = await ctx.db.query.bookmarks.findFirst({ where: eq(bookmarks.id, id) });
    if (!row) return null;
    return Bookmark.fromData(ctx, row);
  }
  static async maybe(ctx: any, id: string) {
    ${extra}
    return Bookmark.fromData(ctx, { id });
  }
  async delete() {
    await this.ctx.db.delete(bookmarks).where(eq(bookmarks.id, this.data.id));
  }
}
`;
    const p = program({
      "src/schema.ts": `import { sqliteTable, text } from "drizzle-orm/sqlite-core";\nexport const bookmarks = sqliteTable("bookmarks", { id: text("id") });\n`,
      "src/model.ts": model("if (id === '') return somethingElse(id);"),
      "src/router.ts": `import { Bookmark } from "./model";
export async function remove(ctx: any, id: string) {
  const bookmark = await Bookmark.fromId(ctx, id);
  await bookmark.delete();
}
export async function removeMaybe(ctx: any, id: string) {
  const b = await Bookmark.maybe(ctx, id);
  await b.delete();
}
export async function removeNew(ctx: any, id: string) {
  const b = new Bookmark(ctx, { id });
  await b.delete();
}
`
    });
    const callsOf = (fn: string) => p.resolved.filter((r) => r.caller === `src/router.ts:${fn}`).flatMap((r) => r.targets);
    expect(callsOf("remove")).toEqual(["src/model.ts:Bookmark.fromId", "src/model.ts:Bookmark.delete"]);
    expect(callsOf("removeNew")).toEqual(["src/model.ts:Bookmark.delete"]);
    // maybe() can return something that is not a Bookmark: the call through its result stays unresolved.
    expect(callsOf("removeMaybe")).toEqual(["src/model.ts:Bookmark.maybe"]);
    expect(p.unresolved.some((u) => u.caller === "src/router.ts:removeMaybe" && u.callee === "b.delete")).toBe(true);
  });
});
