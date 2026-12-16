/**
 * SQL DDL, read statically, and the SQLite schema a set of SQL migrations produces when applied to an empty in-memory
 * database. Used by the data-model extractor (`data-model.ts`); see spec/data-model-1.md.
 *
 * The reader covers the DDL subset that SQLite, Postgres and MySQL migrations share: CREATE TABLE (columns, types, NOT
 * NULL, DEFAULT, PRIMARY KEY, UNIQUE, CHECK, REFERENCES and table-level FOREIGN KEY with ON DELETE/ON UPDATE), CREATE
 * [UNIQUE] INDEX, ALTER TABLE (ADD COLUMN/CONSTRAINT, RENAME TO, RENAME COLUMN, DROP COLUMN/CONSTRAINT, ALTER COLUMN
 * nullability/default/type, MySQL MODIFY/CHANGE), RENAME TABLE, DROP TABLE and DROP INDEX. Anything else that changes a
 * schema (views, triggers, types) is reported, not modelled. Nothing here evaluates application code.
 *
 * Applying: only SQL text from the repository is executed, one statement at a time, in a `:memory:` database opened with
 * extensions disabled. ATTACH, DETACH, VACUUM INTO, `load_extension`, recursive queries and PRAGMAs other than
 * `foreign_keys` / `defer_foreign_keys` are refused (not executed) and recorded. Data statements (INSERT, UPDATE, DELETE,
 * SELECT, WITH) are not executed either: on an empty database they cannot change the schema.
 */
import type * as NodeSqlite from "node:sqlite";

export interface Cite {
  path: string;
  line: number;
}

export type DefaultKind = "literal" | "expression" | "sql" | "raw" | "now";

export interface MField {
  name: string;
  type: string;
  notNull: boolean;
  default?: { kind: DefaultKind; text: string };
  /** A default set by application code (Drizzle `$defaultFn`), never by the database. */
  applicationDefault?: boolean;
  /** A value set by application code on update (Drizzle `$onUpdate`), never by the database. */
  applicationOnUpdate?: boolean;
  generated?: "virtual" | "stored";
  autoIncrement?: boolean;
  /** Values an ORM or a schema builder declares for the column (Drizzle `enum`, Knex `enu`); not a database constraint by itself. */
  enum?: string[];
  declaredAt: Cite;
}
export interface MKey {
  name?: string;
  columns: string[];
  declaredAt: Cite;
}
export interface MIndex {
  name: string;
  columns: string[];
  unique: boolean;
  where?: string;
  declaredAt: Cite;
}
export interface MCheck {
  name?: string;
  text: string;
  column?: string;
  declaredAt: Cite;
}
export interface MFk {
  name?: string;
  columns: string[];
  table: string;
  /** Empty: the parent's primary key. */
  refColumns: string[];
  onDelete?: string;
  onUpdate?: string;
  declaredAt: Cite;
}
export interface MEntity {
  name: string;
  declaredAt: Cite[];
  fields: MField[];
  pk?: MKey;
  uniques: MKey[];
  indexes: MIndex[];
  checks: MCheck[];
  fks: MFk[];
}
/** Entities by lower-cased name (SQL names are case-insensitive). */
export type Model = Map<string, MEntity>;

export interface ModelNote {
  path: string;
  line: number;
  text: string;
  reason: string;
}

export class SqlSyntaxError extends Error {
  constructor(message: string, readonly line: number) {
    super(message);
    this.name = "SqlSyntaxError";
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Lexer and statements

export interface SqlToken {
  k: "id" | "qid" | "str" | "num" | "p" | "param";
  v: string;
  line: number;
  start: number;
  end: number;
}

export interface SqlStatement {
  /** 0-based position in the file. */
  index: number;
  line: number;
  tokens: SqlToken[];
  text: string;
}

const countLines = (s: string) => {
  let n = 0;
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) === 10) n++;
  return n;
};

/** @throws SqlSyntaxError for an unterminated string, quoted name or comment. */
export function lexSql(text: string): SqlToken[] {
  const out: SqlToken[] = [];
  const n = text.length;
  let i = 0;
  let line = 1;
  while (i < n) {
    const c = text[i]!;
    if (c === "\n") {
      line++;
      i++;
      continue;
    }
    if (c === " " || c === "\t" || c === "\r" || c === "\f" || c === "\v") {
      i++;
      continue;
    }
    if (c === "-" && text[i + 1] === "-") {
      while (i < n && text[i] !== "\n") i++;
      continue;
    }
    if (c === "#" && /^#\s/.test(text.slice(i, i + 2)) && (out.length === 0 || out[out.length - 1]!.line < line)) {
      // MySQL line comment at the start of a line.
      while (i < n && text[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      const e = text.indexOf("*/", i + 2);
      if (e < 0) throw new SqlSyntaxError("unterminated comment", line);
      line += countLines(text.slice(i, e + 2));
      i = e + 2;
      continue;
    }
    const start = i;
    const startLine = line;
    if (c === "'" || c === '"' || c === "`") {
      let j = i + 1;
      let v = "";
      for (;;) {
        if (j >= n) throw new SqlSyntaxError(c === "'" ? "unterminated string" : "unterminated quoted name", startLine);
        const d = text[j]!;
        if (d === c) {
          if (text[j + 1] === c) {
            v += c;
            j += 2;
            continue;
          }
          break;
        }
        if (d === "\n") line++;
        v += d;
        j++;
      }
      out.push({ k: c === "'" ? "str" : "qid", v, line: startLine, start, end: j + 1 });
      i = j + 1;
      continue;
    }
    if (c === "[") {
      const e = text.indexOf("]", i);
      const inner = e > 0 ? text.slice(i + 1, e) : "";
      if (e > 0 && /^[A-Za-z_][\w $-]*$/.test(inner)) {
        out.push({ k: "qid", v: inner, line, start, end: e + 1 });
        i = e + 1;
        continue;
      }
    }
    if (c === "$") {
      const tag = /^\$([A-Za-z_]\w*)?\$/.exec(text.slice(i, i + 64));
      if (tag) {
        const e = text.indexOf(tag[0], i + tag[0].length);
        if (e < 0) throw new SqlSyntaxError("unterminated dollar-quoted string", line);
        const v = text.slice(i + tag[0].length, e);
        line += countLines(v);
        out.push({ k: "str", v, line: startLine, start, end: e + tag[0].length });
        i = e + tag[0].length;
        continue;
      }
      const p = /^\$\d+/.exec(text.slice(i, i + 12));
      if (p) {
        out.push({ k: "param", v: p[0], line, start, end: i + p[0].length });
        i += p[0].length;
        continue;
      }
    }
    if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(text[i + 1] ?? ""))) {
      const m = /^(0x[0-9a-fA-F]+|(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?)/.exec(text.slice(i, i + 64))!;
      out.push({ k: "num", v: m[0], line, start, end: i + m[0].length });
      i += m[0].length;
      continue;
    }
    if (/[A-Za-z_\u0080-￿]/.test(c)) {
      let j = i + 1;
      while (j < n && /[\w$\u0080-￿]/.test(text[j]!)) j++;
      out.push({ k: "id", v: text.slice(i, j), line, start, end: j });
      i = j;
      continue;
    }
    const two = text.slice(i, i + 2);
    if (["::", "<=", ">=", "<>", "!=", "||", "==", "->"].includes(two)) {
      out.push({ k: "p", v: two, line, start, end: i + 2 });
      i += 2;
      continue;
    }
    out.push({ k: "p", v: c, line, start, end: i + 1 });
    i++;
  }
  return out;
}

const isKw = (t: SqlToken | undefined, w: string) => t?.k === "id" && t.v.toUpperCase() === w;
const isPu = (t: SqlToken | undefined, v: string) => t?.k === "p" && t.v === v;

/** Splits on `;` outside strings and comments; a CREATE TRIGGER statement runs to its END. Drizzle's `--> statement-breakpoint` is a comment. */
export function splitStatements(text: string, tokens: SqlToken[]): SqlStatement[] {
  const out: SqlStatement[] = [];
  let cur: SqlToken[] = [];
  let depth = 0;
  const flush = () => {
    if (!cur.length) return;
    const first = cur[0]!;
    const last = cur[cur.length - 1]!;
    out.push({ index: out.length, line: first.line, tokens: cur, text: text.slice(first.start, last.end) });
    cur = [];
    depth = 0;
  };
  for (const t of tokens) {
    if (isPu(t, ";") && depth <= 0) {
      flush();
      continue;
    }
    cur.push(t);
    const trigger = isKw(cur[0], "CREATE") && cur.slice(1, 4).some((x) => isKw(x, "TRIGGER"));
    if (trigger) {
      if (isKw(t, "BEGIN") || isKw(t, "CASE")) depth++;
      else if (isKw(t, "END")) depth--;
    }
  }
  flush();
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// Parser

const OPEN_P: Record<string, string> = { "(": ")", "[": "]", "{": "}" };

function closeAt(t: SqlToken[], open: number): number {
  const stack: string[] = [];
  for (let i = open; i < t.length; i++) {
    const x = t[i]!;
    if (x.k !== "p") continue;
    if (OPEN_P[x.v]) stack.push(OPEN_P[x.v]!);
    else if (x.v === ")" || x.v === "]" || x.v === "}") {
      if (stack.pop() !== x.v) return -1;
      if (!stack.length) return i;
    }
  }
  return -1;
}

/** Top-level comma-separated ranges of [a, b). */
function commas(t: SqlToken[], a: number, b: number): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  let s = a;
  for (let i = a; i < b; i++) {
    const x = t[i]!;
    if (x.k === "p" && OPEN_P[x.v]) {
      const c = closeAt(t, i);
      if (c < 0 || c >= b) break;
      i = c;
      continue;
    }
    if (isPu(x, ",")) {
      if (i > s) out.push([s, i]);
      s = i + 1;
    }
  }
  if (b > s) out.push([s, b]);
  return out;
}

const ACTIONS = ["CASCADE", "RESTRICT"];
const TYPE_WORD = /^(VARCHAR|CHAR|CHARACTER|INT|INTEGER|TEXT|BIGINT|DECIMAL|NUMERIC|BINARY|VARBINARY|TINYINT|SMALLINT|MEDIUMINT|FLOAT|DOUBLE|REAL|BIT|ENUM|SET|BOOLEAN|BOOL|DATE|DATETIME|TIMESTAMP|TIME|BLOB|JSON|JSONB|UUID|LONGTEXT|MEDIUMTEXT|TINYTEXT)$/i;
const COLUMN_STOP = new Set(["CONSTRAINT", "PRIMARY", "NOT", "NULL", "UNIQUE", "CHECK", "DEFAULT", "COLLATE", "REFERENCES", "GENERATED", "AS", "AUTO_INCREMENT", "AUTOINCREMENT", "COMMENT", "ON", "CHARACTER", "CHARSET", "IDENTITY"]);

const joinType = (toks: SqlToken[]) => {
  let s = "";
  let prev: SqlToken | undefined;
  for (const x of toks) {
    const v = x.k === "str" ? `'${x.v}'` : x.v;
    const tight = x.k === "p" || (prev && prev.k === "p" && (prev.v === "(" || prev.v === "," || prev.v === "["));
    s += !s || tight ? v : ` ${v}`;
    prev = x;
  }
  return s;
};

export interface ParseContext {
  path: string;
  /** Notes for statements the reader does not model. */
  notes: ModelNote[];
}

interface ColumnParse {
  field: MField;
  pk?: { autoIncrement: boolean; name?: string };
  unique?: { name?: string };
  checks: MCheck[];
  fk?: MFk;
}

class Parser {
  i = 0;
  constructor(readonly t: SqlToken[], readonly src: string, readonly ctx: ParseContext) {}
  peek(o = 0) {
    return this.t[this.i + o];
  }
  kw(...ws: string[]): boolean {
    for (let k = 0; k < ws.length; k++) if (!isKw(this.t[this.i + k], ws[k]!)) return false;
    this.i += ws.length;
    return true;
  }
  is(w: string, o = 0) {
    return isKw(this.t[this.i + o], w);
  }
  p(v: string): boolean {
    if (isPu(this.t[this.i], v)) {
      this.i++;
      return true;
    }
    return false;
  }
  /** A (possibly qualified) name; returns its last part. */
  name(): string | undefined {
    const x = this.t[this.i];
    if (!x || (x.k !== "id" && x.k !== "qid" && x.k !== "str")) return undefined;
    let v = x.v;
    this.i++;
    while (isPu(this.t[this.i], ".") && (this.t[this.i + 1]?.k === "id" || this.t[this.i + 1]?.k === "qid")) {
      v = this.t[this.i + 1]!.v;
      this.i += 2;
    }
    return v;
  }
  text(a: number, b: number): string {
    if (b <= a) return "";
    return this.src.slice(this.t[a]!.start, this.t[b - 1]!.end);
  }
  line() {
    return this.t[Math.min(this.i, this.t.length - 1)]?.line ?? 0;
  }
  cite(line = this.line()): Cite {
    return { path: this.ctx.path, line };
  }
  /** At `(`: returns the inner range and moves past `)`. */
  parens(): [number, number] | undefined {
    if (!isPu(this.t[this.i], "(")) return undefined;
    const c = closeAt(this.t, this.i);
    if (c < 0) return undefined;
    const r: [number, number] = [this.i + 1, c];
    this.i = c + 1;
    return r;
  }
  /** A parenthesized column list: names, or an expression's text for an expression element. */
  columnList(): string[] {
    const r = this.parens();
    if (!r) return [];
    return commas(this.t, r[0], r[1]).map(([a, b]) => {
      const x = this.t[a]!;
      const next = this.t[a + 1];
      const prefixLength = isPu(next, "(") && this.t[a + 2]?.k === "num" && isPu(this.t[a + 3], ")");
      const simple = (x.k === "id" || x.k === "qid") && (b - a === 1 || isKw(next, "ASC") || isKw(next, "DESC") || isKw(next, "COLLATE") || prefixLength);
      return simple ? x.v : this.text(a, b);
    });
  }
  action(): string | undefined {
    if (this.kw("SET", "NULL")) return "set null";
    if (this.kw("SET", "DEFAULT")) return "set default";
    if (this.kw("NO", "ACTION")) return "no action";
    for (const a of ACTIONS) if (this.kw(a)) return a.toLowerCase();
    return undefined;
  }
  /** After REFERENCES: `table [(cols)] [ON DELETE x] [ON UPDATE y] [MATCH m] [[NOT] DEFERRABLE ...]`. */
  references(columns: string[], name: string | undefined, line: number): MFk {
    const table = this.name() ?? "?";
    const refColumns = isPu(this.peek(), "(") ? this.columnList() : [];
    const fk: MFk = { columns, table, refColumns, declaredAt: this.cite(line) };
    if (name) fk.name = name;
    for (;;) {
      if (this.is("ON") && (this.is("DELETE", 1) || this.is("UPDATE", 1))) {
        const which = this.t[this.i + 1]!.v.toUpperCase();
        this.i += 2;
        const a = this.action();
        if (which === "DELETE") fk.onDelete = a;
        else fk.onUpdate = a;
        continue;
      }
      if (this.kw("MATCH")) {
        this.name();
        continue;
      }
      if (this.kw("NOT", "DEFERRABLE") || this.kw("DEFERRABLE")) {
        if (this.kw("INITIALLY")) this.i++;
        continue;
      }
      break;
    }
    return fk;
  }
  /** DEFAULT's value. */
  defaultValue(): { kind: DefaultKind; text: string } {
    const a = this.i;
    const x = this.peek();
    let kind: DefaultKind = "expression";
    if (isPu(x, "(")) this.parens();
    else if ((isPu(x, "-") || isPu(x, "+")) && this.peek(1)?.k === "num") {
      this.i += 2;
      kind = "literal";
    } else if (x && (x.k === "str" || x.k === "num")) {
      this.i++;
      kind = "literal";
    } else if (x && x.k === "id") {
      this.i++;
      if (/^(NULL|TRUE|FALSE)$/i.test(x.v)) kind = "literal";
      if (isPu(this.peek(), "(")) this.parens();
    } else this.i++;
    while (isPu(this.peek(), "::")) {
      this.i++;
      this.name();
      if (isPu(this.peek(), "(")) this.parens();
      while (isPu(this.peek(), "[") && isPu(this.peek(1), "]")) this.i += 2;
    }
    return { kind, text: this.text(a, this.i) };
  }

  /** A column definition from the current position to `end`. */
  column(end: number): ColumnParse | undefined {
    const line = this.line();
    const name = this.name();
    if (name === undefined) return undefined;
    const typeStart = this.i;
    while (this.i < end) {
      const x = this.t[this.i]!;
      if (x.k === "id" && COLUMN_STOP.has(x.v.toUpperCase())) break;
      if (isPu(x, "(")) {
        const c = closeAt(this.t, this.i);
        if (c < 0 || c >= end) break;
        this.i = c + 1;
        continue;
      }
      this.i++;
    }
    const field: MField = { name, type: joinType(this.t.slice(typeStart, this.i)), notNull: false, declaredAt: this.cite(line) };
    const out: ColumnParse = { field, checks: [] };
    let cname: string | undefined;
    while (this.i < end) {
      const at = this.line();
      if (this.kw("CONSTRAINT")) {
        cname = this.name();
        continue;
      }
      if (this.kw("PRIMARY", "KEY")) {
        if (this.is("ASC") || this.is("DESC")) this.i++;
        if (this.kw("ON", "CONFLICT")) this.i++;
        const autoIncrement = this.kw("AUTOINCREMENT");
        out.pk = { autoIncrement, ...(cname ? { name: cname } : {}) };
        if (autoIncrement) field.autoIncrement = true;
        cname = undefined;
        continue;
      }
      if (this.kw("NOT", "NULL")) {
        field.notNull = true;
        if (this.kw("ON", "CONFLICT")) this.i++;
        cname = undefined;
        continue;
      }
      if (this.kw("NULL")) continue;
      if (this.kw("UNIQUE")) {
        this.kw("KEY");
        if (this.kw("ON", "CONFLICT")) this.i++;
        out.unique = cname ? { name: cname } : {};
        cname = undefined;
        continue;
      }
      if (this.kw("CHECK")) {
        const r = this.parens();
        if (r) out.checks.push({ ...(cname ? { name: cname } : {}), text: this.text(r[0], r[1]), column: name, declaredAt: this.cite(at) });
        cname = undefined;
        continue;
      }
      if (this.kw("DEFAULT")) {
        field.default = this.defaultValue();
        cname = undefined;
        continue;
      }
      if (this.kw("COLLATE")) {
        this.name();
        continue;
      }
      if (this.kw("REFERENCES")) {
        out.fk = this.references([name], cname, at);
        cname = undefined;
        continue;
      }
      if (this.kw("GENERATED", "ALWAYS", "AS") || this.kw("AS")) {
        this.parens();
        field.generated = this.kw("STORED") ? "stored" : (this.kw("VIRTUAL"), "virtual");
        continue;
      }
      if (this.kw("GENERATED", "BY", "DEFAULT", "AS", "IDENTITY") || this.kw("GENERATED", "ALWAYS", "AS", "IDENTITY")) {
        if (isPu(this.peek(), "(")) this.parens();
        field.autoIncrement = true;
        continue;
      }
      if (this.kw("AUTO_INCREMENT") || this.kw("AUTOINCREMENT")) {
        field.autoIncrement = true;
        continue;
      }
      if (this.kw("COMMENT")) {
        this.i++;
        continue;
      }
      if (this.kw("ON", "UPDATE")) {
        // MySQL `ON UPDATE CURRENT_TIMESTAMP`: a database-maintained value; recorded in the default's text only.
        this.defaultValue();
        continue;
      }
      if (this.kw("CHARACTER", "SET") || this.kw("CHARSET")) {
        this.name();
        continue;
      }
      this.i++;
    }
    return out;
  }

  /** A table constraint element, if the range is one. */
  tableConstraint(a: number, b: number, entity: MEntity): boolean {
    this.i = a;
    const first = this.peek();
    if (!first || first.k !== "id") return false;
    const u = first.v.toUpperCase();
    const keyLike = (u === "KEY" || u === "INDEX" || u === "FULLTEXT" || u === "SPATIAL") && (isPu(this.peek(1), "(") || (isPu(this.peek(2), "(") && !TYPE_WORD.test(this.peek(1)?.v ?? "")) || isKw(this.peek(1), "KEY") || isKw(this.peek(1), "INDEX"));
    if (!["CONSTRAINT", "PRIMARY", "UNIQUE", "CHECK", "FOREIGN", "EXCLUDE"].includes(u) && !keyLike) return false;
    if (u === "UNIQUE" && !(isPu(this.peek(1), "(") || isKw(this.peek(1), "KEY") || isKw(this.peek(1), "INDEX") || isPu(this.peek(2), "("))) return false;
    this.constraint(entity, b);
    // SQLite accepts table constraints separated by white space alone (`FOREIGN KEY (...) REFERENCES ... FOREIGN KEY ...`).
    while (this.i < b && ["CONSTRAINT", "PRIMARY", "UNIQUE", "CHECK", "FOREIGN"].some((w) => this.is(w))) {
      this.ctx.notes.push({ path: this.ctx.path, line: this.line(), text: this.text(this.i, b).replace(/\s+/g, " ").slice(0, 200), reason: "table constraint not separated from the previous one by a comma (SQLite accepts this); read as a constraint of its own" });
      this.constraint(entity, b);
    }
    this.i = b;
    return true;
  }

  /** `[CONSTRAINT name] PRIMARY KEY (...) | UNIQUE [KEY|INDEX] [name] (...) | CHECK (...) | FOREIGN KEY (...) REFERENCES ... | KEY|INDEX name (...)`. */
  constraint(entity: MEntity, end: number): void {
    const line = this.line();
    let cname: string | undefined;
    if (this.kw("CONSTRAINT")) cname = this.name();
    if (this.kw("PRIMARY", "KEY")) {
      if (!isPu(this.peek(), "(")) this.name();
      entity.pk = { ...(cname ? { name: cname } : {}), columns: this.columnList(), declaredAt: this.cite(line) };
    } else if (this.kw("UNIQUE")) {
      if (!this.kw("KEY")) this.kw("INDEX");
      if (!isPu(this.peek(), "(")) cname = this.name() ?? cname;
      entity.uniques.push({ ...(cname ? { name: cname } : {}), columns: this.columnList(), declaredAt: this.cite(line) });
    } else if (this.kw("CHECK")) {
      const r = this.parens();
      if (r) entity.checks.push({ ...(cname ? { name: cname } : {}), text: this.text(r[0], r[1]), declaredAt: this.cite(line) });
    } else if (this.kw("FOREIGN", "KEY")) {
      if (!isPu(this.peek(), "(")) this.name();
      const columns = this.columnList();
      if (this.kw("REFERENCES")) entity.fks.push(this.references(columns, cname, line));
    } else if (this.kw("KEY") || this.kw("INDEX") || this.kw("FULLTEXT") || this.kw("SPATIAL")) {
      this.kw("KEY") || this.kw("INDEX");
      const name = isPu(this.peek(), "(") ? undefined : this.name();
      const columns = this.columnList();
      entity.indexes.push({ name: name ?? `${entity.name}_${columns.join("_")}`, columns, unique: false, declaredAt: this.cite(line) });
    } else {
      this.ctx.notes.push({ path: this.ctx.path, line, text: this.text(this.i, end).slice(0, 200), reason: "table constraint not modelled" });
      this.i = end;
      return;
    }
    // Conflict clauses and other trailing words of this constraint, up to the next constraint (if any) or the end.
    while (this.i < end && !["CONSTRAINT", "PRIMARY", "UNIQUE", "CHECK", "FOREIGN"].some((w) => this.is(w))) this.i++;
  }
}

export function fieldOf(e: MEntity, name: string): MField | undefined {
  const l = name.toLowerCase();
  return e.fields.find((f) => f.name.toLowerCase() === l);
}

export const newEntity = (name: string, at: Cite): MEntity => ({ name, declaredAt: [at], fields: [], uniques: [], indexes: [], checks: [], fks: [] });

function addColumn(p: Parser, e: MEntity, c: ColumnParse): void {
  const existing = e.fields.findIndex((f) => f.name.toLowerCase() === c.field.name.toLowerCase());
  if (existing >= 0) e.fields.splice(existing, 1, c.field);
  else e.fields.push(c.field);
  if (c.pk) e.pk = { ...(c.pk.name ? { name: c.pk.name } : {}), columns: [c.field.name], declaredAt: c.field.declaredAt };
  if (c.unique) e.uniques.push({ ...c.unique, columns: [c.field.name], declaredAt: c.field.declaredAt });
  e.checks.push(...c.checks);
  if (c.fk) e.fks.push(c.fk);
  void p;
}

const renameIn = (cols: string[], from: string, to: string) => cols.map((c) => (c.toLowerCase() === from.toLowerCase() ? to : c));

export function renameColumn(model: Model, e: MEntity, from: string, to: string): void {
  const f = fieldOf(e, from);
  if (f) f.name = to;
  if (e.pk) e.pk.columns = renameIn(e.pk.columns, from, to);
  for (const u of e.uniques) u.columns = renameIn(u.columns, from, to);
  for (const x of e.indexes) x.columns = renameIn(x.columns, from, to);
  for (const fk of e.fks) fk.columns = renameIn(fk.columns, from, to);
  for (const other of model.values()) for (const fk of other.fks) if (fk.table.toLowerCase() === e.name.toLowerCase()) fk.refColumns = renameIn(fk.refColumns, from, to);
}

export function renameTable(model: Model, from: string, to: string): boolean {
  const e = model.get(from.toLowerCase());
  if (!e) return false;
  model.delete(from.toLowerCase());
  e.name = to;
  model.set(to.toLowerCase(), e);
  // SQLite (3.26+), Postgres and MySQL rewrite references to a renamed table.
  for (const other of model.values()) for (const fk of other.fks) if (fk.table.toLowerCase() === from.toLowerCase()) fk.table = to;
  return true;
}

export interface StatementCounts {
  schema: number;
  data: number;
  other: number;
  notModelled: number;
}

const DATA = /^(INSERT|UPDATE|DELETE|SELECT|WITH|REPLACE|MERGE|COPY|VALUES)$/i;
const CONTROL = /^(BEGIN|COMMIT|ROLLBACK|END|SAVEPOINT|RELEASE|SET|PRAGMA|USE|START|ANALYZE|VACUUM|REINDEX|LOCK|UNLOCK|DO|GRANT|REVOKE|COMMENT)$/i;

export function statementKind(s: SqlStatement): "schema" | "data" | "control" | "other" {
  const w = s.tokens[0]?.k === "id" ? s.tokens[0].v.toUpperCase() : "";
  if (DATA.test(w)) return "data";
  if (CONTROL.test(w)) return "control";
  if (w === "CREATE" || w === "ALTER" || w === "DROP" || w === "RENAME") return "schema";
  return "other";
}

/**
 * Applies one SQL file's statements to a declared model. `temp` holds temporary tables (not part of the schema).
 */
export function applyDeclared(model: Model, text: string, statements: SqlStatement[], ctx: ParseContext, counts: StatementCounts, temp: Set<string> = new Set()): void {
  for (const s of statements) {
    const kind = statementKind(s);
    if (kind === "data") counts.data++;
    else if (kind === "schema") counts.schema++;
    else counts.other++;
    if (kind !== "schema") continue;
    const p = new Parser(s.tokens, text, ctx);
    const note = (reason: string) => {
      counts.notModelled++;
      ctx.notes.push({ path: ctx.path, line: s.line, text: s.text.replace(/\s+/g, " ").slice(0, 200), reason });
    };
    try {
      if (p.kw("CREATE")) {
        let temporary = false;
        for (;;) {
          if (p.kw("TEMP") || p.kw("TEMPORARY")) temporary = true;
          else if (!(p.kw("UNLOGGED") || p.kw("GLOBAL") || p.kw("LOCAL") || p.kw("OR", "REPLACE"))) break;
        }
        if (p.kw("TABLE")) {
          const ifNot = p.kw("IF", "NOT", "EXISTS");
          const name = p.name();
          if (!name) {
            note("CREATE TABLE without a name the reader understands");
            continue;
          }
          if (temporary) {
            temp.add(name.toLowerCase());
            continue;
          }
          if (model.has(name.toLowerCase())) {
            if (ifNot) continue;
            note("CREATE TABLE of a table that already exists in the declared schema; replaced");
          }
          const r = isPu(p.peek(), "(") ? (() => {
            const c = closeAt(p.t, p.i);
            return c < 0 ? undefined : ([p.i + 1, c] as [number, number]);
          })() : undefined;
          if (!r) {
            note("CREATE TABLE without a column list (AS SELECT, LIKE or PARTITION OF) is not modelled");
            continue;
          }
          const e = newEntity(name, { path: ctx.path, line: s.line });
          for (const [a, b] of commas(p.t, r[0], r[1])) {
            if (p.tableConstraint(a, b, e)) continue;
            p.i = a;
            const c = p.column(b);
            if (c) addColumn(p, e, c);
          }
          model.set(name.toLowerCase(), e);
          continue;
        }
        const unique = p.kw("UNIQUE");
        if (p.kw("INDEX")) {
          p.kw("CONCURRENTLY");
          const ifNotExists = p.kw("IF", "NOT", "EXISTS");
          const iname = p.is("ON") ? undefined : p.name();
          if (!p.kw("ON")) {
            note("CREATE INDEX without ON");
            continue;
          }
          p.kw("ONLY");
          const table = p.name() ?? "?";
          if (p.kw("USING")) p.name();
          const columns = p.columnList();
          const where = p.kw("WHERE") ? p.text(p.i, p.t.length) : undefined;
          const e = model.get(table.toLowerCase());
          if (!e) {
            if (!temp.has(table.toLowerCase())) note(`index on a table not in the declared schema (${table})`);
            continue;
          }
          const name = iname ?? `${table}_${columns.join("_")}_idx`;
          if ([...model.values()].some((x) => x.indexes.some((y) => y.name.toLowerCase() === name.toLowerCase()))) {
            if (!ifNotExists) note(`index ${name} already exists in the declared schema; without IF NOT EXISTS the database refuses this statement`);
            continue;
          }
          e.indexes.push({ name, columns, unique, ...(where ? { where } : {}), declaredAt: { path: ctx.path, line: s.line } });
          continue;
        }
        note(`CREATE ${p.peek()?.v ?? ""} is not modelled`);
        continue;
      }
      if (p.kw("ALTER", "TABLE")) {
        p.kw("IF", "EXISTS");
        p.kw("ONLY");
        const name = p.name() ?? "?";
        const e = model.get(name.toLowerCase());
        if (!e) {
          if (!temp.has(name.toLowerCase())) note(`ALTER TABLE of a table not in the declared schema (${name})`);
          continue;
        }
        for (const [a, b] of commas(p.t, p.i, p.t.length)) {
          p.i = a;
          const line = p.line();
          if (p.kw("ADD")) {
            if (p.is("CONSTRAINT") || p.is("PRIMARY") || p.is("FOREIGN") || p.is("CHECK") || (p.is("UNIQUE") && !isPu(p.peek(1), ",")) || p.is("INDEX") || p.is("KEY")) {
              p.constraint(e, b);
              continue;
            }
            p.kw("COLUMN");
            p.kw("IF", "NOT", "EXISTS");
            const c = p.column(b);
            if (c) addColumn(p, e, c);
            continue;
          }
          if (p.kw("RENAME", "TO") || p.kw("RENAME", "AS")) {
            const to = p.name();
            if (to) renameTable(model, e.name, to);
            continue;
          }
          if (p.kw("RENAME")) {
            p.kw("COLUMN");
            const from = p.name();
            p.kw("TO");
            const to = p.name();
            if (from && to) renameColumn(model, e, from, to);
            continue;
          }
          if (p.kw("DROP")) {
            if (p.kw("CONSTRAINT") || p.kw("FOREIGN", "KEY") || p.kw("INDEX") || p.kw("KEY")) {
              p.kw("IF", "EXISTS");
              const cn = p.name()?.toLowerCase();
              const before = e.fks.length + e.uniques.length + e.checks.length + e.indexes.length + (e.pk ? 1 : 0);
              e.fks = e.fks.filter((x) => x.name?.toLowerCase() !== cn);
              e.uniques = e.uniques.filter((x) => x.name?.toLowerCase() !== cn);
              e.checks = e.checks.filter((x) => x.name?.toLowerCase() !== cn);
              e.indexes = e.indexes.filter((x) => x.name.toLowerCase() !== cn);
              if (e.pk?.name?.toLowerCase() === cn) delete e.pk;
              if (before === e.fks.length + e.uniques.length + e.checks.length + e.indexes.length + (e.pk ? 1 : 0)) note(`DROP CONSTRAINT of a constraint without a known name (${cn})`);
              continue;
            }
            if (p.kw("PRIMARY", "KEY")) {
              delete e.pk;
              continue;
            }
            p.kw("COLUMN");
            p.kw("IF", "EXISTS");
            const col = p.name();
            if (col) {
              e.fields = e.fields.filter((f) => f.name.toLowerCase() !== col.toLowerCase());
              const has = (cols: string[]) => cols.some((c) => c.toLowerCase() === col.toLowerCase());
              e.uniques = e.uniques.filter((u) => !has(u.columns));
              e.indexes = e.indexes.filter((x) => !has(x.columns));
              e.fks = e.fks.filter((x) => !has(x.columns));
              e.checks = e.checks.filter((x) => x.column?.toLowerCase() !== col.toLowerCase());
            }
            continue;
          }
          if (p.kw("ALTER")) {
            p.kw("COLUMN");
            const col = p.name();
            const f = col ? fieldOf(e, col) : undefined;
            if (!f) {
              note(`ALTER COLUMN of a column not in the declared schema (${col})`);
              continue;
            }
            if (p.kw("SET", "NOT", "NULL")) f.notNull = true;
            else if (p.kw("DROP", "NOT", "NULL")) f.notNull = false;
            else if (p.kw("SET", "DEFAULT")) f.default = p.defaultValue();
            else if (p.kw("DROP", "DEFAULT")) delete f.default;
            else if (p.kw("SET", "DATA", "TYPE") || p.kw("TYPE")) {
              const ts = p.i;
              while (p.i < b && !p.is("USING") && !p.is("COLLATE")) p.i++;
              f.type = joinType(p.t.slice(ts, p.i));
            } else note("ALTER COLUMN action not modelled");
            continue;
          }
          if (p.kw("MODIFY")) {
            p.kw("COLUMN");
            const c = p.column(b);
            if (c) addColumn(p, e, c);
            continue;
          }
          if (p.kw("CHANGE")) {
            p.kw("COLUMN");
            const from = p.name();
            const c = p.column(b);
            if (from && c) {
              renameColumn(model, e, from, c.field.name);
              addColumn(p, e, c);
            }
            continue;
          }
          void line;
          note("ALTER TABLE action not modelled");
        }
        continue;
      }
      if (p.kw("RENAME", "TABLE")) {
        for (const [a, b] of commas(p.t, p.i, p.t.length)) {
          p.i = a;
          const from = p.name();
          p.kw("TO");
          const to = p.name();
          if (from && to && !renameTable(model, from, to)) note(`RENAME TABLE of a table not in the declared schema (${from})`);
          void b;
        }
        continue;
      }
      if (p.kw("DROP", "TABLE")) {
        p.kw("IF", "EXISTS");
        for (const [a] of commas(p.t, p.i, p.t.length)) {
          p.i = a;
          const name = p.name();
          if (!name) continue;
          if (temp.delete(name.toLowerCase())) continue;
          model.delete(name.toLowerCase());
        }
        continue;
      }
      if (p.kw("DROP", "INDEX")) {
        p.kw("CONCURRENTLY");
        p.kw("IF", "EXISTS");
        const name = p.name()?.toLowerCase();
        for (const e of model.values()) e.indexes = e.indexes.filter((x) => x.name.toLowerCase() !== name);
        continue;
      }
      note(`${s.tokens.slice(0, 2).map((x) => x.v.toUpperCase()).join(" ")} is not modelled`);
    } catch (error) {
      note(`not read: ${(error as Error).message}`);
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Applying to an in-memory SQLite

export interface Refusal {
  path: string;
  line: number;
  statement: number;
  text: string;
  reason: string;
}
export interface Failure {
  path: string;
  line: number;
  statement: number;
  text: string;
  error: string;
}

const short = (s: string) => {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > 200 ? `${one.slice(0, 197)}...` : one;
};

/** Why a statement must not be executed, or undefined. */
export function refusalReason(s: SqlStatement): string | undefined {
  const first = s.tokens[0];
  const w = first?.k === "id" ? first.v.toUpperCase() : "";
  if (w === "ATTACH" || w === "DETACH") return `${w} opens or closes another database file`;
  if (w === "VACUUM" && s.tokens.some((t) => isKw(t, "INTO"))) return "VACUUM INTO writes a database file";
  if (s.tokens.some((t) => t.k === "id" && t.v.toLowerCase() === "load_extension")) return "load_extension loads native code";
  if (w === "PRAGMA") {
    let i = 1;
    if (s.tokens[2] && isPu(s.tokens[2], ".")) i = 3;
    const name = s.tokens[i]?.v.toLowerCase();
    if (name !== "foreign_keys" && name !== "defer_foreign_keys") return `PRAGMA ${name ?? ""} is not one of foreign_keys, defer_foreign_keys`;
  }
  if (s.tokens.some((t) => isKw(t, "RECURSIVE"))) return "recursive queries are not executed (they need not terminate)";
  return undefined;
}

export type SqliteModule = typeof NodeSqlite;

/** Node's built-in SQLite (`node:sqlite`, Node 22.5+), or undefined where this Node has none. */
export function nodeSqlite(): SqliteModule | undefined {
  try {
    const get = (process as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
    if (typeof get !== "function") return undefined;
    return get.call(process, "node:sqlite") as SqliteModule | undefined;
  } catch {
    return undefined;
  }
}

export interface AppliedResult {
  model: Model;
  executed: number;
  skipped: { data: number; control: number };
  refused: Refusal[];
  failures: Failure[];
  sqliteVersion: string;
}

/** Runs `files` (in order) statement by statement in a fresh `:memory:` database and reads the schema back. */
export function applyToSqlite(sqlite: SqliteModule, files: Array<{ path: string; text: string; statements: SqlStatement[] }>): AppliedResult {
  const db = new sqlite.DatabaseSync(":memory:", { enableForeignKeyConstraints: false, allowExtension: false });
  const result: AppliedResult = { model: new Map(), executed: 0, skipped: { data: 0, control: 0 }, refused: [], failures: [], sqliteVersion: process.versions.sqlite ?? "unknown" };
  try {
    for (const f of files) {
      for (const s of f.statements) {
        const refusal = refusalReason(s);
        if (refusal) {
          result.refused.push({ path: f.path, line: s.line, statement: s.index, text: short(s.text), reason: refusal });
          continue;
        }
        const kind = statementKind(s);
        if (kind === "data") {
          result.skipped.data++;
          continue;
        }
        try {
          db.exec(s.text);
          result.executed++;
        } catch (error) {
          result.failures.push({ path: f.path, line: s.line, statement: s.index, text: short(s.text), error: String((error as Error).message ?? error) });
        }
      }
    }
    result.model = readSqliteSchema(db);
  } finally {
    db.close();
  }
  return result;
}

type Row = Record<string, unknown>;

function readSqliteSchema(db: NodeSqlite.DatabaseSync): Model {
  const model: Model = new Map();
  const master = db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY name").all() as Row[];
  const sqlOf = new Map(master.map((r) => [`${r.type}:${String(r.name)}`, r.sql as string | null]));
  const at: Cite = { path: "(applied)", line: 0 };
  for (const t of master.filter((r) => r.type === "table" && !String(r.name).startsWith("sqlite_"))) {
    const name = String(t.name);
    const e = newEntity(name, at);
    const cols = db.prepare("SELECT * FROM pragma_table_xinfo(?) ORDER BY cid").all(name) as Row[];
    const pk: Array<{ n: number; c: string }> = [];
    for (const c of cols) {
      const hidden = Number(c.hidden ?? 0);
      if (hidden === 1) continue;
      const f: MField = { name: String(c.name), type: String(c.type ?? ""), notNull: Number(c.notnull) === 1, declaredAt: at };
      if (c.dflt_value !== null && c.dflt_value !== undefined) f.default = { kind: "expression", text: String(c.dflt_value) };
      if (hidden === 2) f.generated = "virtual";
      if (hidden === 3) f.generated = "stored";
      if (Number(c.pk) > 0) pk.push({ n: Number(c.pk), c: f.name });
      e.fields.push(f);
    }
    if (pk.length) e.pk = { columns: pk.sort((a, b) => a.n - b.n).map((x) => x.c), declaredAt: at };
    const fks = new Map<number, MFk>();
    for (const r of db.prepare("SELECT * FROM pragma_foreign_key_list(?) ORDER BY id, seq").all(name) as Row[]) {
      const id = Number(r.id);
      let fk = fks.get(id);
      if (!fk) {
        fk = { columns: [], table: String(r.table), refColumns: [], onDelete: String(r.on_delete).toLowerCase(), onUpdate: String(r.on_update).toLowerCase(), declaredAt: at };
        fks.set(id, fk);
      }
      fk.columns.push(String(r.from));
      if (r.to !== null && r.to !== undefined) fk.refColumns.push(String(r.to));
    }
    e.fks = [...fks.values()];
    for (const ix of db.prepare("SELECT * FROM pragma_index_list(?)").all(name) as Row[]) {
      const iname = String(ix.name);
      if (ix.origin === "pk") continue;
      const info = db.prepare("SELECT * FROM pragma_index_info(?) ORDER BY seqno").all(iname) as Row[];
      let columns = info.map((r) => (r.name === null ? "" : String(r.name)));
      let where: string | undefined;
      const isql = sqlOf.get(`index:${iname}`);
      if (isql) {
        // Expression elements and WHERE clauses are not in the pragma: read them from the stored CREATE INDEX text.
        const m: Model = new Map([[name.toLowerCase(), newEntity(name, at)]]);
        const toks = lexSql(isql);
        applyDeclared(m, isql, splitStatements(isql, toks), { path: "(applied)", notes: [] }, { schema: 0, data: 0, other: 0, notModelled: 0 });
        const parsed = m.get(name.toLowerCase())?.indexes[0];
        if (parsed) {
          if (columns.some((c) => c === "")) columns = parsed.columns;
          where = parsed.where;
        }
      }
      if (ix.origin === "u") e.uniques.push({ columns, declaredAt: at });
      else e.indexes.push({ name: iname, columns, unique: Number(ix.unique) === 1, ...(where ? { where } : {}), declaredAt: at });
    }
    const tsql = sqlOf.get(`table:${name}`);
    if (tsql) {
      // CHECK constraints are not exposed by any pragma: read them from the stored CREATE TABLE text.
      const m: Model = new Map();
      applyDeclared(m, tsql, splitStatements(tsql, lexSql(tsql)), { path: "(applied)", notes: [] }, { schema: 0, data: 0, other: 0, notModelled: 0 });
      const parsed = m.get(name.toLowerCase());
      if (parsed) e.checks = parsed.checks.map((c) => ({ ...c, declaredAt: at }));
      for (const f of parsed?.fields ?? []) if (f.autoIncrement) {
        const g = fieldOf(e, f.name);
        if (g) g.autoIncrement = true;
      }
    }
    model.set(name.toLowerCase(), e);
  }
  return model;
}

// ---------------------------------------------------------------------------------------------------------------------
// Comparison

const ws = (s: string) => s.replace(/\s+/g, " ").replace(/\s*([(),])\s*/g, "$1").trim();
const unparen = (s: string): string => {
  let x = s.trim();
  for (;;) {
    if (!(x.startsWith("(") && x.endsWith(")"))) return x;
    // Only strip when the outer parentheses enclose the whole text.
    let depth = 0;
    let whole = true;
    for (let i = 0; i < x.length; i++) {
      if (x[i] === "(") depth++;
      else if (x[i] === ")") depth--;
      if (depth === 0 && i < x.length - 1) {
        whole = false;
        break;
      }
    }
    if (!whole) return x;
    x = x.slice(1, -1).trim();
  }
};
export const normDefault = (s: string) => ws(unparen(s)).toLowerCase().replace(/[`"]/g, "");
const normExpr = (s: string) => ws(unparen(s)).toLowerCase().replace(/[`"[\]]/g, "");
const normAction = (a: string | undefined) => (a ?? "no action").toLowerCase();
const lc = (cols: string[]) => cols.map((c) => normExpr(c)).join(",");

export type CompareMode = "sql" | "drizzle";

/** Differences between a declared entity and the applied one, as sentences; empty when they agree. */
export function compareEntities(declared: MEntity, applied: MEntity, declaredModel: Model, appliedModel: Model, mode: CompareMode): string[] {
  const out: string[] = [];
  const dFields = new Map(declared.fields.map((f) => [f.name.toLowerCase(), f]));
  const aFields = new Map(applied.fields.map((f) => [f.name.toLowerCase(), f]));
  for (const [k, f] of dFields) {
    const a = aFields.get(k);
    if (!a) {
      out.push(`column ${f.name}: declared, absent from the applied schema`);
      continue;
    }
    const dt = mode === "sql" ? ws(f.type).toUpperCase() : f.type.toLowerCase();
    const at = mode === "sql" ? ws(a.type).toUpperCase() : a.type.toLowerCase();
    if (dt !== at) out.push(`column ${f.name}: type declared ${f.type || "(none)"}, applied ${a.type || "(none)"}`);
    if (f.notNull !== a.notNull) out.push(`column ${f.name}: declared ${f.notNull ? "NOT NULL" : "nullable"}, applied ${a.notNull ? "NOT NULL" : "nullable"}`);
    if (!!f.default !== !!a.default) out.push(`column ${f.name}: default declared ${f.default ? f.default.text : "(none)"}, applied ${a.default ? a.default.text : "(none)"}`);
    else if (f.default && a.default && normDefault(f.default.text) !== normDefault(a.default.text)) out.push(`column ${f.name}: default declared ${f.default.text}, applied ${a.default.text}`);
    if ((f.generated ?? "") !== (a.generated ?? "")) out.push(`column ${f.name}: generated declared ${f.generated ?? "no"}, applied ${a.generated ?? "no"}`);
  }
  for (const [k, a] of aFields) if (!dFields.has(k)) out.push(`column ${a.name}: in the applied schema, not declared`);
  const dpk = lc(declared.pk?.columns ?? []);
  const apk = lc(applied.pk?.columns ?? []);
  if (dpk !== apk) out.push(`primary key: declared (${declared.pk?.columns.join(", ") ?? ""}), applied (${applied.pk?.columns.join(", ") ?? ""})`);

  const pkOf = (model: Model, table: string) => model.get(table.toLowerCase())?.pk?.columns ?? [];
  const fkSig = (fk: MFk, model: Model) => `(${lc(fk.columns)}) -> ${fk.table.toLowerCase()}(${lc(fk.refColumns.length ? fk.refColumns : pkOf(model, fk.table))}) on delete ${normAction(fk.onDelete)} on update ${normAction(fk.onUpdate)}`;
  diffBags(declared.fks.map((x) => fkSig(x, declaredModel)), applied.fks.map((x) => fkSig(x, appliedModel)), "foreign key", out);
  const uniq = (e: MEntity) => [...e.uniques.map((u) => lc(u.columns)), ...e.indexes.filter((x) => x.unique && !x.where).map((x) => lc(x.columns))];
  diffBags(uniq(declared), uniq(applied), "unique", out);
  const idx = (e: MEntity) => e.indexes.filter((x) => !x.unique || x.where).map((x) => `${x.name.toLowerCase()}${x.unique ? " unique" : ""} (${lc(x.columns)})${x.where ? ` where ${normExpr(x.where)}` : ""}`);
  diffBags(idx(declared), idx(applied), "index", out);
  diffBags(declared.checks.map((c) => normExpr(c.text)), applied.checks.map((c) => normExpr(c.text)), "check", out);
  return out.sort();
}

function diffBags(declared: string[], applied: string[], what: string, out: string[]): void {
  const rest = [...applied];
  for (const d of declared) {
    const i = rest.indexOf(d);
    if (i >= 0) rest.splice(i, 1);
    else out.push(`${what} ${d}: declared, absent from the applied schema`);
  }
  for (const a of rest) out.push(`${what} ${a}: in the applied schema, not declared`);
}
