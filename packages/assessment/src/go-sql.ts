/**
 * A Go SQL statement, rebuilt from the source around a statement literal: the literals concatenated to it, with the
 * code between them kept as holes (`"DELETE FROM memo WHERE id IN " + clause`); `fmt.Sprintf` verbs as holes; a WHERE
 * clause assembled from a slice (`strings.Join(where, " AND ")`) read from the slice's literal fragments in the same
 * function, each appended one marked conditional; and the arguments the statement is executed with, when the call lists
 * them. Nothing is evaluated, and nothing that is not written as a literal in the function is guessed.
 */
import { parseGo, type GoFile, type Token } from "./go.js";
import type { FilterCondition, QueryFilter } from "./query-filter.js";
import { HOLE, readSqlFilter, readSqlStatement, type SqlStatement } from "./sql-dml.js";

/** Methods of database/sql, sqlx and similar that take the statement and then its arguments. */
const SQL_METHODS = /^(Exec|ExecContext|Query|QueryContext|QueryRow|QueryRowContext|Get|GetContext|Select|SelectContext|Prepare|PrepareContext|MustExec|MustExecContext|Queryx|QueryxContext|QueryRowx|QueryRowxContext|NamedExec|NamedExecContext|NamedQuery|NamedQueryContext)$/;

export interface GoSqlStatement extends SqlStatement {
  /** The statement as rebuilt, holes written `{expression}`. */
  text: string;
  /** How the statement reaches the database: the method called, or none found in the function. */
  method?: string;
  /** The arguments after the statement, as written, when the call lists them one by one; absent for `args...`. */
  args?: string[];
  /** Where the arguments are a spread (`args...`), its expression. */
  spread?: string;
  /** The root of the value the method is called on (`tx`, `d`). */
  receiver?: string;
  /** The statement runs in a transaction, by what the function says: it opens one (`BeginTx`), or a handle named `tx`. */
  transaction?: { kind: "opened-here"; line: number } | { kind: "handle"; name: string };
}

const isP = (t: Token | undefined, v: string) => t?.kind === "punct" && t.value === v;
const OPEN: Record<string, string> = { "(": ")", "[": "]", "{": "}" };

function closeOf(t: Token[], open: number): number {
  let d = 0;
  for (let i = open; i < t.length; i++) {
    const x = t[i]!;
    if (x.kind !== "punct") continue;
    if (OPEN[x.value]) d++;
    else if (x.value === ")" || x.value === "]" || x.value === "}") if (--d === 0) return i;
  }
  return -1;
}

function text(t: Token[], s: number, e: number): string {
  let out = "";
  for (let i = s; i < e; i++) {
    const x = t[i]!;
    const v = x.kind === "string" ? JSON.stringify(x.value) : x.kind === "rune" ? `'${x.value}'` : x.value;
    const prev = t[i - 1];
    if (i > s && prev && ((prev.kind !== "punct" && x.kind !== "punct") || (x.kind === "punct" && !/^[.()[\],]$/.test(x.value) && x.value !== "...") || (prev.kind === "punct" && !/^[.([]$/.test(prev.value) && prev.value !== "*" && prev.value !== "&"))) out += " ";
    out += v;
  }
  return out;
}

/** The end (exclusive) of an operand starting at `s`: a run of selectors, calls and indexes on one line. */
function operandEnd(t: Token[], s: number, limit: number): number {
  let k = s;
  while (k < limit) {
    const x = t[k]!;
    if (x.kind === "punct" && (x.value === "(" || x.value === "[" || x.value === "{")) {
      if (x.value === "{" && k > s && !(t[k - 1]?.kind === "ident" || isP(t[k - 1], "]"))) break;
      const c = closeOf(t, k);
      if (c < 0) return limit;
      k = c + 1;
      continue;
    }
    if (x.kind === "punct" && !(x.value === "." || x.value === "*" || x.value === "&")) break;
    if (k > s && x.line > t[k - 1]!.endLine && !isP(t[k - 1], ".")) break;
    k++;
  }
  return k;
}

/** Top-level argument ranges of a call opened at `open`. */
function args(t: Token[], open: number): Array<[number, number]> {
  const end = closeOf(t, open);
  const out: Array<[number, number]> = [];
  let start = open + 1;
  for (let i = open + 1; i < end; i++) {
    const x = t[i]!;
    if (x.kind === "punct" && OPEN[x.value]) {
      i = closeOf(t, i);
      continue;
    }
    if (isP(x, ",")) {
      if (i > start) out.push([start, i]);
      start = i + 1;
    }
  }
  if (end > start) out.push([start, end]);
  return out;
}

interface Built {
  sql: string;
  holes: string[];
  end: number;
}

/** A `fmt.Sprintf` call whose format is the literal at `i`: the format with each verb a hole for its argument. */
function sprintf(t: Token[], i: number, holes: string[]): { sql: string; end: number } | undefined {
  if (!(isP(t[i - 1], "(") && t[i - 2]?.value === "Sprintf" && isP(t[i - 3], "."))) return undefined;
  const list = args(t, i - 1);
  if (!list.length || list[0]![0] !== i) return undefined;
  let k = 1;
  const sql = t[i]!.value.replace(/%[-+# 0]*\d*(\.\d+)?[sdvqx]/g, () => {
    const a = list[k++];
    holes.push(a ? text(t, a[0], a[1]) : "?");
    return HOLE(holes.length - 1);
  });
  return { sql, end: closeOf(t, i - 1) + 1 };
}

/** The statement expression starting with the literal at `i`, up to `limit`: literals concatenated, code as holes. */
function build(t: Token[], i: number, limit: number): Built {
  const holes: string[] = [];
  const first = sprintf(t, i, holes);
  let sql = first ? first.sql : t[i]!.value;
  let j = first ? first.end : i + 1;
  while (j < limit && isP(t[j], "+")) {
    const s = j + 1;
    if (t[s]?.kind === "string" && !isP(t[s + 1], ".") && !isP(t[s + 1], "(") && !isP(t[s + 1], "[")) {
      sql += t[s]!.value;
      j = s + 1;
      continue;
    }
    const e = operandEnd(t, s, limit);
    if (e === s) break;
    holes.push(text(t, s, e));
    sql += HOLE(holes.length - 1);
    j = e;
  }
  return { sql, holes, end: j };
}

/** The call the expression at [s, …) is an argument of: its method, the argument's position and the call's arguments. */
function enclosingCall(t: Token[], s: number, from: number): { method: string; position: number; list: Array<[number, number]>; receiver?: string } | undefined {
  let d = 0;
  for (let i = s - 1; i >= from; i--) {
    const x = t[i]!;
    if (x.kind !== "punct") continue;
    if (x.value === ")" || x.value === "]" || x.value === "}") d++;
    else if (OPEN[x.value]) {
      if (d === 0) {
        if (x.value !== "(" || t[i - 1]?.kind !== "ident") return undefined;
        const list = args(t, i);
        const position = list.findIndex(([a, b]) => a <= s && s < b);
        // The receiver's root (`tx` of `tx.ExecContext`, `d` of `d.db.QueryContext`).
        let r = i - 1;
        while (isP(t[r - 1], ".") && t[r - 2]?.kind === "ident") r -= 2;
        return { method: t[i - 1]!.value, position, list, ...(r < i - 1 ? { receiver: t[r]!.value } : {}) };
      }
      d--;
    } else if (d === 0 && (x.value === ";" || x.value === ":=" || x.value === "=")) return undefined;
  }
  return undefined;
}

/** The variable an expression starting at `s` is assigned to (`query := …`, `stmt = …`), if any. */
function assignedTo(t: Token[], s: number): string | undefined {
  if ((isP(t[s - 1], ":=") || isP(t[s - 1], "=")) && t[s - 2]?.kind === "ident" && !isP(t[s - 3], ",") && !isP(t[s - 3], ".")) return t[s - 2]!.value;
  return undefined;
}

function bind(t: Token[], call: { method: string; position: number; list: Array<[number, number]> }): { args?: string[]; spread?: string } {
  const rest = call.list.slice(call.position + 1);
  const last = rest.at(-1);
  if (last && isP(t[last[1] - 1], "...")) return { spread: text(t, last[0], last[1] - 1) };
  return { args: rest.map(([a, b]) => text(t, a, b)) };
}

/**
 * Fragments of a condition slice (`where`), in the body [from, to): the literal elements it starts with and each
 * `append(where, …)`, with the argument appended beside it (`where, args = append(where, "id = ?"), append(args, v)`).
 */
function fragments(t: Token[], name: string, from: number, to: number): Array<{ sql: string; holes: string[]; line: number; initial: boolean; args?: string[]; unread?: string }> {
  const out: Array<{ sql: string; holes: string[]; line: number; initial: boolean; args?: string[]; unread?: string }> = [];
  for (let i = from; i < to; i++) {
    if (t[i]?.kind !== "ident" || t[i]!.value !== name || isP(t[i - 1], ".")) continue;
    // Passed to another function (`filter.AppendConditions(…, &where, …)`): it may add conditions this reader cannot see.
    const at = isP(t[i - 1], "&") ? i - 1 : i;
    if ((isP(t[at - 1], "(") || isP(t[at - 1], ",")) && (isP(t[i + 1], ",") || isP(t[i + 1], ")"))) {
      let o = at - 1;
      for (let d = 0; o > from; o--) {
        if (isP(t[o], ")")) d++;
        else if (isP(t[o], "(")) {
          if (d === 0) break;
          d--;
        }
      }
      const callee = t[o - 1]?.kind === "ident" ? t[o - 1]!.value : "";
      if (callee !== "append" && callee !== "Join" && callee !== "len") {
        const chain = isP(t[o - 2], ".") && t[o - 3]?.kind === "ident" ? `${t[o - 3]!.value}.${callee}` : callee;
        out.push({ sql: "", holes: [], line: t[i]!.line, initial: false, unread: `${isP(t[at], "&") ? "&" : ""}${name} is passed to ${chain || "a call"}, which may add conditions` });
      }
      continue;
    }
    // name := []string{…} (or name, args := []string{…}, …)
    let position = 0;
    for (let b = i; isP(t[b - 1], ",") && t[b - 2]?.kind === "ident"; b -= 2) position++;
    let k = i + 1;
    while (isP(t[k], ",") && t[k + 1]?.kind === "ident") k += 2;
    if (!(isP(t[k], ":=") || isP(t[k], "="))) continue;
    let v = k + 1;
    // Which value on the right is this name's: the same position as on the left.
    for (let p = 0; p < position; p++) {
      const e = operandEnd(t, v, to);
      if (!isP(t[e], ",")) break;
      v = e + 1;
    }
    if (isP(t[v], "[") && isP(t[v + 1], "]") && t[v + 2]?.value === "string" && isP(t[v + 3], "{")) {
      const c = closeOf(t, v + 3);
      for (const [a, b] of args(t, v + 3)) {
        if (t[a]?.kind === "string") {
          const built = build(t, a, b);
          out.push({ sql: built.sql, holes: built.holes, line: t[a]!.line, initial: true });
        } else out.push({ sql: "", holes: [], line: t[a]!.line, initial: true, unread: text(t, a, b) });
      }
      i = c;
      continue;
    }
    if (t[v]?.value === "append" && isP(t[v + 1], "(")) {
      const list = args(t, v + 1);
      if (!list.length || text(t, list[0]![0], list[0]![1]) !== name) continue;
      // The argument appended beside it: the next value on the right that is an append to another slice.
      const after = closeOf(t, v + 1) + 1;
      let bound: string[] | undefined;
      if (isP(t[after], ",") && t[after + 1]?.value === "append" && isP(t[after + 2], "(")) bound = args(t, after + 2).slice(1).map(([a, b]) => text(t, a, b));
      for (const [a, b] of list.slice(1)) {
        if (t[a]?.kind === "string" || (t[a]?.value === "fmt" && t[a + 2]?.value === "Sprintf" && t[a + 4]?.kind === "string")) {
          const at = t[a]!.kind === "string" ? a : a + 4;
          const built = build(t, at, b);
          out.push({ sql: built.sql, holes: built.holes, line: t[a]!.line, initial: false, ...(bound ? { args: bound } : {}) });
        } else out.push({ sql: "", holes: [], line: t[a]!.line, initial: false, unread: text(t, a, b) });
      }
      i = after;
    }
  }
  return out;
}

/** Replaces an unresolved `{strings.Join(where, " AND ")}` part of a filter with the slice's fragments. */
function expand(filter: QueryFilter, t: Token[], from: number, to: number): QueryFilter {
  if (filter.status !== "read") return filter;
  const unresolved: string[] = [];
  const all: FilterCondition[] = [...filter.all];
  for (const u of filter.unresolved) {
    const m = /\{strings\.Join\((\w+), "\s*AND\s*"\)\}/.exec(u);
    if (!m) {
      unresolved.push(u);
      continue;
    }
    // What else the part holds (`{groupBy}` after the joined slice) stays unresolved.
    const restOf = u.replace(m[0], "").trim();
    if (restOf) unresolved.push(restOf);
    const parts = fragments(t, m[1]!, from, to);
    if (!parts.length) {
      unresolved.push(u);
      continue;
    }
    for (const p of parts) {
      if (/^\s*1\s*=\s*1\s*$/.test(p.sql)) continue; // the slice's always-true seed
      if (p.unread !== undefined) {
        unresolved.push(p.initial || p.unread.includes(" is passed to ") ? `${p.unread}${p.initial ? "" : ` (line ${p.line})`}` : `appended at line ${p.line}: ${p.unread}`);
        continue;
      }
      const r = readSqlFilter(p.sql, p.holes, p.args);
      for (const c of r.all) all.push(p.initial ? c : { ...c, when: `appended to ${m[1]} at line ${p.line}` });
      if (r.any.length) unresolved.push(`${p.initial ? "" : `appended at line ${p.line}: `}an OR fragment`);
      unresolved.push(...r.unresolved.map((x) => `${p.initial ? "" : `appended at line ${p.line}: `}${x}`));
    }
  }
  return { status: "read", all, ...(filter.any ? { any: filter.any } : {}), unresolved };
}

/**
 * The statement whose literal is token `i`, in a function body [from, to]. Returns undefined when the literal is a
 * part of a larger concatenation that does not start with it.
 */
export function goSqlStatement(t: Token[], i: number, from: number, to: number): GoSqlStatement | undefined {
  if (isP(t[i - 1], "+")) return undefined;
  const built = build(t, i, to);
  const call = enclosingCall(t, sprintfStart(t, i), from);
  let bound: { args?: string[]; spread?: string } = {};
  let method: string | undefined;
  let receiver: string | undefined;
  if (call && SQL_METHODS.test(call.method) && call.position >= 0) {
    method = call.method;
    receiver = call.receiver;
    bound = bind(t, call);
  } else {
    const name = assignedTo(t, sprintfStart(t, i));
    if (name) {
      for (let k = built.end; k < to; k++) {
        if (!(t[k]?.kind === "ident" && t[k]!.value === name && !isP(t[k - 1], "."))) continue;
        const c = enclosingCall(t, k, from);
        if (c && SQL_METHODS.test(c.method) && c.list[c.position]?.[0] === k && c.list[c.position]?.[1] === k + 1) {
          method = c.method;
          receiver = c.receiver;
          bound = bind(t, c);
          break;
        }
      }
    }
  }
  const st = readSqlStatement(built.sql, built.holes, bound.args);
  const filter = expand(st.filter, t, from, to);
  const shown = built.sql.replace(/\u0001(\d+)\u0001/g, (_, n) => `{${built.holes[Number(n)]}}`);
  let transaction: GoSqlStatement["transaction"];
  for (let k = from; k < to && !transaction; k++) if (isP(t[k], ".") && /^(BeginTx|Begin|BeginTxx|Beginx)$/.test(t[k + 1]?.value ?? "") && isP(t[k + 2], "(")) transaction = { kind: "opened-here", line: t[k]!.line };
  if (!transaction && receiver && /^(tx|trx|txn)$/.test(receiver)) transaction = { kind: "handle", name: receiver };
  return { ...st, filter, text: shown, ...(method ? { method } : {}), ...(receiver ? { receiver } : {}), ...(transaction ? { transaction } : {}), ...(bound.args ? { args: bound.args } : {}), ...(bound.spread ? { spread: bound.spread } : {}) };
}

function sprintfStart(t: Token[], i: number): number {
  return isP(t[i - 1], "(") && t[i - 2]?.value === "Sprintf" && isP(t[i - 3], ".") && t[i - 4]?.kind === "ident" ? i - 4 : i;
}

/**
 * Every SQL statement literal in a Go file's function bodies (the literals the assessment's persistence evidence cites):
 * per literal, the function holding it and the statement rebuilt around it. A file that does not parse gives none.
 */
export function goSqlStatements(source: string): Array<{ line: number; endLine: number; function: string; statement: GoSqlStatement }> {
  let file: GoFile;
  try {
    file = parseGo(source);
  } catch {
    return [];
  }
  const out: Array<{ line: number; endLine: number; function: string; statement: GoSqlStatement }> = [];
  for (const fn of file.functions) {
    if (!fn.body) continue;
    const [from, to] = fn.body;
    for (let i = from; i <= to; i++) {
      const x = file.tokens[i]!;
      if (x.kind !== "string" || !STATEMENT.test(x.value)) continue;
      const statement = goSqlStatement(file.tokens, i, from, to);
      if (statement) out.push({ line: x.line, endLine: x.endLine, function: `${fn.receiverType ? `${fn.receiverType}.` : ""}${fn.name}`, statement });
    }
  }
  return out;
}

const STATEMENT = /^\s*(SELECT|INSERT|UPDATE|DELETE|REPLACE|UPSERT|MERGE|WITH)\s/;
