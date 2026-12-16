/**
 * A SQL data statement (SELECT, INSERT, UPDATE, DELETE, WITH), read as written: what it does, to which table, and which
 * rows (its filter). Statements may have holes: parts the code builds at run time (`"DELETE FROM memo WHERE id IN " +
 * clause`). A hole is never guessed: in a value position it is the value's expression, anywhere else the part it stands
 * in is unresolved. Placeholders (`?`, `$n`) are numbered in statement order and bound to the call's arguments when the
 * caller lists them.
 */
import type { FilterCondition, FilterValue, QueryFilter, QueryJoin } from "./query-filter.js";

/** A hole's marker in statement text: `\u0001<n>\u0001`, where `n` indexes the holes array. */
export const HOLE = (n: number) => `\u0001${n}\u0001`;

export interface SqlStatement {
  kind: "select" | "insert" | "update" | "delete" | "unknown";
  /** The table written (insert, update, delete) or read first (select); undefined if a hole or unread. */
  table?: string;
  /** Every table named in the statement, subqueries and joins included. */
  tables: string[];
  filter: QueryFilter;
  joins?: QueryJoin[];
  sets?: { columns: string[]; unresolved?: string };
  /** Parts the reader did not follow (a CTE's body, an `ON CONFLICT` clause, …): named, not read. */
  notes?: string[];
}

interface Tok {
  kind: "word" | "quoted" | "string" | "number" | "param" | "hole" | "op" | "punct";
  value: string;
  /** For a hole: its index. For a placeholder: its 1-based position. */
  n?: number;
}

function lex(text: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  let positional = 0;
  while (i < text.length) {
    const c = text[i]!;
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (c === "-" && text[i + 1] === "-") {
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      const e = text.indexOf("*/", i + 2);
      i = e < 0 ? text.length : e + 2;
      continue;
    }
    if (c === "\u0001") {
      const e = text.indexOf("\u0001", i + 1);
      out.push({ kind: "hole", value: text.slice(i, e + 1), n: Number(text.slice(i + 1, e)) });
      i = e + 1;
      continue;
    }
    if (c === "'") {
      let j = i + 1;
      while (j < text.length && !(text[j] === "'" && text[j + 1] !== "'")) j += text[j] === "'" ? 2 : 1;
      out.push({ kind: "string", value: text.slice(i, j + 1) });
      i = j + 1;
      continue;
    }
    if (c === "`" || c === '"' || c === "[") {
      const close = c === "[" ? "]" : c;
      const e = text.indexOf(close, i + 1);
      if (e < 0) break;
      out.push({ kind: "quoted", value: text.slice(i + 1, e) });
      i = e + 1;
      continue;
    }
    if (c === "?") {
      out.push({ kind: "param", value: "?", n: ++positional });
      i++;
      continue;
    }
    if (c === "$" && /\d/.test(text[i + 1] ?? "")) {
      let j = i + 1;
      while (/\d/.test(text[j] ?? "")) j++;
      out.push({ kind: "param", value: text.slice(i, j), n: Number(text.slice(i + 1, j)) });
      i = j;
      continue;
    }
    if ((c === ":" || c === "@") && /[A-Za-z_]/.test(text[i + 1] ?? "") && text[i - 1] !== ":") {
      let j = i + 1;
      while (/\w/.test(text[j] ?? "")) j++;
      out.push({ kind: "param", value: text.slice(i, j) });
      i = j;
      continue;
    }
    if (/\d/.test(c)) {
      let j = i;
      while (/[\d.]/.test(text[j] ?? "")) j++;
      out.push({ kind: "number", value: text.slice(i, j) });
      i = j;
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      let j = i;
      while (/[\w$]/.test(text[j] ?? "")) j++;
      out.push({ kind: "word", value: text.slice(i, j) });
      i = j;
      continue;
    }
    const two = text.slice(i, i + 2);
    if (["<=", ">=", "<>", "!=", "||", "::", "->"].includes(two)) {
      out.push({ kind: "op", value: two });
      i += 2;
      continue;
    }
    out.push({ kind: "=<>+-*/%".includes(c) ? "op" : "punct", value: c });
    i++;
  }
  return out;
}

const kw = (t: Tok | undefined, ...words: string[]) => t?.kind === "word" && words.includes(t.value.toUpperCase());
const isP = (t: Tok | undefined, v: string) => t?.kind === "punct" && t.value === v;

function closeParen(t: Tok[], open: number): number {
  let d = 0;
  for (let i = open; i < t.length; i++) {
    if (isP(t[i], "(")) d++;
    else if (isP(t[i], ")") && --d === 0) return i;
  }
  return t.length - 1;
}

function render(t: Tok[], s: number, e: number, holes: string[]): string {
  return t
    .slice(s, e)
    .map((x) => (x.kind === "hole" ? `{${holes[x.n!] ?? "?"}}` : x.kind === "quoted" ? x.value : x.value))
    .join(" ")
    .replace(/ ?\. ?/g, ".")
    .replace(/\( /g, "(")
    .replace(/ \)/g, ")")
    .replace(/ ,/g, ",");
}

/** A name, possibly qualified (`memo`.`id`, `m.id`), starting at `i`: its text and the index after it. */
function name(t: Tok[], i: number): { text: string; next: number } | undefined {
  const part = (x: Tok | undefined) => x && (x.kind === "quoted" || (x.kind === "word" && !RESERVED.has(x.value.toUpperCase())));
  if (!part(t[i])) return undefined;
  let text = t[i]!.value;
  let j = i + 1;
  while (isP(t[j], ".") && (part(t[j + 1]) || (t[j + 1]?.kind === "op" && t[j + 1]!.value === "*"))) {
    text += `.${t[j + 1]!.value}`;
    j += 2;
  }
  return { text, next: j };
}

const RESERVED = new Set([
  "SELECT", "FROM", "WHERE", "AND", "OR", "NOT", "IN", "IS", "NULL", "EXISTS", "JOIN", "INNER", "LEFT", "RIGHT", "FULL", "OUTER", "CROSS", "ON", "AS",
  "GROUP", "ORDER", "BY", "HAVING", "LIMIT", "OFFSET", "UNION", "INSERT", "INTO", "VALUES", "UPDATE", "SET", "DELETE", "RETURNING", "WITH", "LIKE",
  "ILIKE", "BETWEEN", "CASE", "WHEN", "THEN", "ELSE", "END", "DISTINCT", "ON", "CONFLICT", "DO", "NOTHING", "USING", "RECURSIVE", "ALL", "ASC", "DESC",
  "FOR", "TRUE", "FALSE", "ESCAPE", "COLLATE", "GLOB", "REGEXP", "WINDOW", "OVER", "PARTITION"
]);

const CLAUSE_END = ["GROUP", "ORDER", "LIMIT", "OFFSET", "HAVING", "RETURNING", "UNION", "WINDOW", "FOR", "ON"];

class Reader {
  tables = new Set<string>();
  notes: string[] = [];
  /** Names a WITH clause defines: not tables of the schema. */
  ctes = new Set<string>();
  constructor(
    readonly t: Tok[],
    readonly holes: string[],
    readonly args: string[] | undefined
  ) {}

  value(s: number, e: number): FilterValue {
    const t = this.t;
    const expression = render(t, s, e, this.holes);
    if (e - s === 1) {
      const x = t[s]!;
      if (x.kind === "param") return { expression: x.value, kind: "placeholder", ...(x.n ? { index: x.n } : {}), ...(x.n && this.args?.[x.n - 1] !== undefined ? { argument: this.args[x.n - 1]! } : {}) };
      if (x.kind === "string" || x.kind === "number" || kw(x, "TRUE", "FALSE", "NULL")) return { expression, kind: "literal" };
      if (x.kind === "hole") return { expression: this.holes[x.n!] ?? "?", kind: "expression" };
    }
    if (isP(t[s], "(") && kw(t[s + 1], "SELECT", "WITH")) {
      const inner = this.child(t.slice(s + 1, closeParen(t, s)));
      const st = inner.statement(0, inner.t.length);
      for (const x of st.tables) this.tables.add(x);
      return { expression, kind: "subquery", tables: st.tables };
    }
    const n = name(t, s);
    if (n && n.next === e) return { expression: n.text, kind: "column" };
    return { expression, kind: "expression" };
  }

  /** A reader for a nested statement, sharing the names the WITH clauses define. */
  child(tokens: Tok[]): Reader {
    const r = new Reader(tokens, this.holes, undefined);
    r.ctes = this.ctes;
    return r;
  }

  /** A condition list: top-level OR alternatives of AND lists. */
  filter(s: number, e: number): { all: FilterCondition[]; any: FilterCondition[][][]; unresolved: string[] } {
    const t = this.t;
    const or = this.split(s, e, "OR");
    if (or.length > 1) {
      const alts: FilterCondition[][] = [];
      for (const [a, b] of or) {
        const r = this.filter(a, b);
        if (r.any.length || r.unresolved.length) return { all: [], any: [], unresolved: [render(t, s, e, this.holes)] };
        alts.push(r.all);
      }
      return { all: [], any: [alts], unresolved: [] };
    }
    const out = { all: [] as FilterCondition[], any: [] as FilterCondition[][][], unresolved: [] as string[] };
    for (const [a, b] of this.split(s, e, "AND")) {
      if (isP(t[a], "(") && closeParen(t, a) === b - 1 && !kw(t[a + 1], "SELECT", "WITH")) {
        const r = this.filter(a + 1, b - 1);
        out.all.push(...r.all);
        out.any.push(...r.any);
        out.unresolved.push(...r.unresolved);
        continue;
      }
      const c = this.condition(a, b);
      if (c) out.all.push(c);
      else out.unresolved.push(render(t, a, b, this.holes));
    }
    return out;
  }

  /** Top-level ranges of [s, e) split on a keyword (`AND` not inside `BETWEEN x AND y`). */
  split(s: number, e: number, word: "AND" | "OR"): Array<[number, number]> {
    const t = this.t;
    const out: Array<[number, number]> = [];
    let start = s;
    let d = 0;
    let between = false;
    let kase = 0;
    for (let i = s; i < e; i++) {
      if (isP(t[i], "(")) d++;
      else if (isP(t[i], ")")) d--;
      else if (d === 0 && kw(t[i], "CASE")) kase++;
      else if (d === 0 && kw(t[i], "END")) kase--;
      else if (d === 0 && kw(t[i], "BETWEEN")) between = true;
      else if (d === 0 && kase === 0 && kw(t[i], word)) {
        if (word === "AND" && between) {
          between = false;
          continue;
        }
        out.push([start, i]);
        start = i + 1;
      }
    }
    out.push([start, e]);
    return out.filter(([a, b]) => b > a);
  }

  condition(s: number, e: number): FilterCondition | undefined {
    const t = this.t;
    if (kw(t[s], "EXISTS") || (kw(t[s], "NOT") && kw(t[s + 1], "EXISTS"))) {
      const at = kw(t[s], "NOT") ? s + 2 : s + 1;
      return { column: "(subquery)", op: kw(t[s], "NOT") ? "not exists" : "exists", value: this.value(at, e) };
    }
    const n = name(t, s);
    if (!n) return undefined;
    let i = n.next;
    const column = n.text;
    if (kw(t[i], "IS")) {
      const not = kw(t[i + 1], "NOT");
      if (kw(t[i + (not ? 2 : 1)], "NULL") && i + (not ? 3 : 2) === e) return { column, op: not ? "is not null" : "is null" };
      return undefined;
    }
    let not = false;
    if (kw(t[i], "NOT")) (not = true), i++;
    if (kw(t[i], "IN")) {
      i++;
      if (i >= e) return undefined;
      if (t[i]!.kind === "hole" && i + 1 === e) return { column, op: not ? "not in" : "in", value: { expression: this.holes[t[i]!.n!] ?? "?", kind: "expression" } };
      if (isP(t[i], "(") && closeParen(t, i) === e - 1) {
        if (kw(t[i + 1], "SELECT", "WITH")) return { column, op: not ? "not in" : "in", value: this.value(i, e) };
        const single = this.value(i + 1, e - 1);
        return { column, op: not ? "not in" : "in", value: single.kind === "placeholder" || single.kind === "expression" && e - i === 3 ? single : { expression: render(t, i, e, this.holes), kind: "expression" } };
      }
      return undefined;
    }
    if (kw(t[i], "LIKE", "ILIKE", "GLOB", "REGEXP")) return { column, op: `${not ? "not " : ""}${t[i]!.value.toLowerCase()}`, value: this.value(i + 1, e) };
    if (kw(t[i], "BETWEEN")) return { column, op: not ? "not between" : "between", value: { expression: render(t, i + 1, e, this.holes), kind: "expression" } };
    if (not) return undefined;
    const op = t[i];
    if (op?.kind === "op" && ["=", "!=", "<>", "<", "<=", ">", ">="].includes(op.value) && i + 1 < e) return { column, op: op.value === "<>" ? "!=" : op.value, value: this.value(i + 1, e) };
    return undefined;
  }

  /** The first top-level index in [s, e) of one of the keywords, or e. */
  until(s: number, e: number, words: string[]): number {
    const t = this.t;
    let d = 0;
    for (let i = s; i < e; i++) {
      if (isP(t[i], "(")) d++;
      else if (isP(t[i], ")")) d--;
      else if (d === 0 && t[i]!.kind === "word" && words.includes(t[i]!.value.toUpperCase())) return i;
    }
    return e;
  }

  /** A table reference at `i`: its name, and the index after it and any alias. */
  tableRef(i: number, e: number): { table?: string; next: number; hole?: string; cte?: string } {
    const t = this.t;
    if (t[i]?.kind === "hole") return { hole: this.holes[t[i]!.n!] ?? "?", next: i + 1 };
    if (isP(t[i], "(")) {
      const c = closeParen(t, i);
      const inner = this.child(t.slice(i + 1, c));
      const st = inner.statement(0, inner.t.length);
      for (const x of st.tables) this.tables.add(x);
      let j = c + 1;
      if (kw(t[j], "AS")) j++;
      if (name(t, j)) j++;
      return { next: j };
    }
    const n = name(t, i);
    if (!n) return { next: i };
    const table = n.text.split(".").pop()!;
    if (this.ctes.has(table)) {
      let j = n.next;
      if (kw(t[j], "AS")) j++;
      if (j < e && (t[j]?.kind === "quoted" || (t[j]?.kind === "word" && !RESERVED.has(t[j]!.value.toUpperCase())))) j++;
      return { next: j, cte: table };
    }
    this.tables.add(table);
    let j = n.next;
    if (kw(t[j], "AS")) j++;
    if (j < e && (t[j]?.kind === "quoted" || (t[j]?.kind === "word" && !RESERVED.has(t[j]!.value.toUpperCase())))) j++;
    return { table, next: j };
  }

  where(s: number, e: number, holeOnly: string): QueryFilter {
    const w = this.until(s, e, ["WHERE"]);
    if (w === e) {
      // No WHERE, but a hole after the table may hold one.
      const hole = this.t.slice(s, e).find((x) => x.kind === "hole");
      return hole ? { status: "read", all: [], unresolved: [`${holeOnly}: {${this.holes[hole.n!]}}`] } : { status: "none" };
    }
    const end = this.until(w + 1, e, CLAUSE_END.filter((x) => x !== "ON"));
    const r = this.filter(w + 1, end);
    return { status: "read", all: r.all, ...(r.any.length ? { any: r.any } : {}), unresolved: r.unresolved };
  }

  statement(s: number, e: number): SqlStatement {
    const t = this.t;
    if (kw(t[s], "WITH")) {
      // Each CTE is read for its tables; the main statement after the list is read as a statement.
      let i = s + 1;
      if (kw(t[i], "RECURSIVE")) i++;
      for (;;) {
        const n = name(t, i);
        if (!n) break;
        this.ctes.add(n.text);
        i = n.next;
        if (isP(t[i], "(")) i = closeParen(t, i) + 1;
        if (!kw(t[i], "AS")) break;
        i++;
        if (kw(t[i], "NOT")) i++;
        if (kw(t[i], "MATERIALIZED")) i++;
        if (!isP(t[i], "(")) break;
        const c = closeParen(t, i);
        const inner = this.child(t.slice(i + 1, c));
        const st = inner.statement(0, inner.t.length);
        for (const x of st.tables) this.tables.add(x);
        this.notes.push(`CTE ${n.text} reads ${st.tables.join(", ") || "no table it could name"}; its rows are not followed into the main statement`);
        i = c + 1;
        if (isP(t[i], ",")) i++;
        else break;
      }
      const main = this.statement(i, e);
      return { ...main, tables: [...this.tables].sort(), ...(this.notes.length ? { notes: [...new Set(this.notes)] } : {}) };
    }
    if (kw(t[s], "DELETE")) {
      let i = s + 1;
      if (kw(t[i], "FROM")) i++;
      const ref = this.tableRef(i, e);
      const filter = this.where(ref.next, e, "after the table");
      return this.done({ kind: "delete", ...(ref.table ? { table: ref.table } : {}), filter });
    }
    if (kw(t[s], "UPDATE")) {
      let i = s + 1;
      while (kw(t[i], "OR") && t[i + 1]?.kind === "word") i += 2;
      const ref = this.tableRef(i, e);
      const set = this.until(ref.next, e, ["SET"]);
      const where = this.until(set + 1, e, ["WHERE", "FROM", "RETURNING"]);
      const columns: string[] = [];
      let unresolved: string | undefined;
      for (const [a, b] of this.commaSplit(set + 1, where)) {
        const n = name(this.t, a);
        if (n && this.t[n.next]?.value === "=") columns.push(n.text.split(".").pop()!);
        else unresolved = (unresolved ? `${unresolved}, ` : "") + render(t, a, b, this.holes);
      }
      const filter = this.where(where, e, "after SET");
      return this.done({ kind: "update", ...(ref.table ? { table: ref.table } : {}), filter, sets: { columns, ...(unresolved ? { unresolved } : {}) } });
    }
    if (kw(t[s], "INSERT", "REPLACE", "UPSERT")) {
      let i = s + 1;
      while (kw(t[i], "OR", "IGNORE", "REPLACE", "ROLLBACK", "ABORT", "FAIL")) i++;
      if (kw(t[i], "INTO")) i++;
      const ref = this.tableRef(i, e);
      let sets: SqlStatement["sets"];
      if (isP(t[ref.next], "(")) {
        const c = closeParen(t, ref.next);
        const parts = this.commaSplit(ref.next + 1, c);
        const columns = parts.map(([a]) => name(t, a)?.text).filter((x): x is string => !!x);
        sets = columns.length === parts.length ? { columns } : { columns, unresolved: render(t, ref.next, c + 1, this.holes) };
      } else if (t[ref.next]?.kind === "hole") sets = { columns: [], unresolved: `{${this.holes[t[ref.next]!.n!]}}` };
      const select = this.until(ref.next, e, ["SELECT"]);
      if (select < e) {
        const inner = this.child(t.slice(select, e));
        for (const x of inner.statement(0, inner.t.length).tables) this.tables.add(x);
      }
      if (this.until(ref.next, e, ["CONFLICT"]) < e) this.notes.push("ON CONFLICT clause not read: an insert may update an existing row");
      return this.done({ kind: "insert", ...(ref.table ? { table: ref.table } : {}), filter: { status: "none" }, ...(sets ? { sets } : {}) });
    }
    if (kw(t[s], "SELECT")) {
      const from = this.until(s + 1, e, ["FROM"]);
      // Subqueries in the select list.
      for (let i = s + 1; i < from; i++) if (isP(t[i], "(") && kw(t[i + 1], "SELECT")) this.value(i, closeParen(t, i) + 1);
      if (from === e) return this.done({ kind: "select", filter: { status: "none" } });
      const ref = this.tableRef(from + 1, e);
      const joins: QueryJoin[] = [];
      let i = ref.next;
      const stop = this.until(i, e, ["WHERE", "GROUP", "ORDER", "LIMIT", "OFFSET", "HAVING", "UNION", "WINDOW"]);
      while (i < stop) {
        if (isP(t[i], ",")) {
          const r = this.tableRef(i + 1, stop);
          joins.push({ table: r.table ?? r.hole ?? "?", kind: "cross", on: [] });
          i = r.next;
          continue;
        }
        const k = i;
        while (kw(t[i], "INNER", "LEFT", "RIGHT", "FULL", "OUTER", "CROSS", "NATURAL")) i++;
        if (!kw(t[i], "JOIN")) {
          if (t[i]?.kind === "hole") this.notes.push(`a fragment after FROM is built at run time: {${this.holes[t[i]!.n!]}}`);
          i++;
          continue;
        }
        const kind = render(t, k, i + 1, this.holes).toLowerCase();
        const r = this.tableRef(i + 1, stop);
        i = r.next;
        if (kw(t[i], "ON")) {
          const end = this.until(i + 1, stop, ["JOIN", "INNER", "LEFT", "RIGHT", "FULL", "CROSS", "NATURAL"]);
          const f = this.filter(i + 1, end);
          joins.push({ table: r.table ?? r.hole ?? "?", kind, on: f.all, ...(f.any.length || f.unresolved.length ? { unresolved: [...f.unresolved, ...(f.any.length ? ["(or)"] : [])] } : {}) });
          i = end;
        } else joins.push({ table: r.table ?? r.hole ?? "?", kind, on: [] });
      }
      let filter = this.where(stop, e, "after FROM");
      const union = this.until(stop, e, ["UNION"]);
      if (union < e) {
        const inner = this.child(t.slice(union + 1 + (kw(t[union + 1], "ALL") ? 1 : 0), e));
        for (const x of inner.statement(0, inner.t.length).tables) this.tables.add(x);
        this.notes.push("UNION: the rows of the other select are not described by this filter");
        if (filter.status === "read") filter = { ...filter, unresolved: [...filter.unresolved, "UNION"] };
      }
      return this.done({ kind: "select", ...(ref.table ? { table: ref.table } : {}), filter, ...(joins.length ? { joins } : {}) });
    }
    return this.done({ kind: "unknown", filter: { status: "not-read", reason: "not a statement this reader knows" } });
  }

  commaSplit(s: number, e: number): Array<[number, number]> {
    const out: Array<[number, number]> = [];
    let d = 0;
    let start = s;
    for (let i = s; i < e; i++) {
      if (isP(this.t[i], "(")) d++;
      else if (isP(this.t[i], ")")) d--;
      else if (d === 0 && isP(this.t[i], ",")) {
        out.push([start, i]);
        start = i + 1;
      }
    }
    if (e > start) out.push([start, e]);
    return out;
  }

  done(st: Omit<SqlStatement, "tables">): SqlStatement {
    return { ...st, tables: [...this.tables].sort(), ...(this.notes.length ? { notes: [...this.notes] } : {}) };
  }
}

/**
 * Reads a statement. `holes[n]` is the source of the code fragment marked `HOLE(n)` in `text`; `args`, when the call
 * lists its arguments one by one, binds the n-th placeholder to `args[n - 1]`.
 */
export function readSqlStatement(text: string, holes: string[] = [], args?: string[]): SqlStatement {
  const tokens = lex(text);
  const r = new Reader(tokens, holes, args);
  return r.statement(0, tokens.length);
}

/** A condition list alone (a WHERE fragment), read as `readSqlStatement` reads a WHERE clause. */
export function readSqlFilter(text: string, holes: string[] = [], args?: string[]): { all: FilterCondition[]; any: FilterCondition[][][]; unresolved: string[] } {
  const tokens = lex(text);
  const r = new Reader(tokens, holes, args);
  return r.filter(0, tokens.length);
}
