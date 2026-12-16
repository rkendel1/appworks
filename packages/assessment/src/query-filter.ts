/**
 * Which rows a query touches, read from the query as written: its filter (`WHERE`), its joins and the columns it sets.
 *
 * Shared by the TypeScript reader (Drizzle and Knex chains) and the SQL statement reader (Go's SQL literals). A filter is
 * kept as the code states it: the column as the code names it, the operator, and the value's expression. Where a value
 * comes from (a parameter, the authenticated principal, request input) is decided later, per operation, by the graph
 * builder, which knows the calls that reach the query. Nothing here says a filter enforces anything: a filter on a
 * `user_id` column is a filter, not an ownership guarantee.
 */
import type { Token } from "./js.js";

export interface FilterCondition {
  /** The column as the code names it, resolved where a constant or enum names it: `highlights.userId`, `owner_id`. */
  column: string;
  /** `=`, `!=`, `<`, `<=`, `>`, `>=`, `in`, `not in`, `is null`, `is not null`, `like`, `exists`, … or the builder's method. */
  op: string;
  value?: FilterValue;
  /** Applied only when this runtime condition holds (`color ? eq(…) : undefined`): the condition's expression. */
  when?: string;
}

export interface FilterValue {
  /** The value's expression as written (`ctx.user.id`, `input.id`, `?`, `'PUBLIC'`). */
  expression: string;
  kind: "expression" | "literal" | "column" | "subquery" | "placeholder";
  /** For a subquery: the tables it names. */
  tables?: string[];
  /** For a SQL placeholder: its position among the statement's placeholders (1-based) and the bound argument, if read. */
  index?: number;
  argument?: string;
}

/**
 * A query's filter. `status: "none"`: the query has no filter, so it touches every row of its table. `"read"`: `all`
 * holds conditions every touched row satisfies; each entry of `any` is one OR, whose alternatives (each a list of
 * conditions that all hold) a touched row satisfies at least one of; and `unresolved`
 * the parts not read (raw SQL, a filter built elsewhere and passed in, a dynamic fragment); with any unresolved part the
 * filter may be stricter or looser than the conditions say. `"not-read"`: the query continues where it was not followed
 * (a builder kept in a variable), so whether it has a filter is unknown.
 */
export type QueryFilter =
  | { status: "none" }
  | { status: "read"; all: FilterCondition[]; any?: FilterCondition[][][]; unresolved: string[] }
  | { status: "not-read"; reason: string };

export interface QueryJoin {
  table: string;
  kind: string;
  on: FilterCondition[];
  unresolved?: string[];
}

export interface QueryShape {
  filter: QueryFilter;
  /** The query runs in a transaction: inside a `.transaction(…)` callback, or on a handle passed in (by its name). */
  transaction?: { kind: "callback"; line: number } | { kind: "handle"; name: string } | { kind: "opened-here"; line: number };
  joins?: QueryJoin[];
  /** Columns an insert or update sets; `["?"]`-style unknowns are kept as unresolved. */
  sets?: { columns: string[]; unresolved?: string };
}

// ---- tokens ----

const isP = (t: Token | undefined, v: string) => t?.kind === "p" && t.value === v;
const isId = (t: Token | undefined, v?: string) => t?.kind === "id" && (v === undefined || t.value === v);
const OPEN: Record<string, string> = { "(": ")", "[": "]", "{": "}" };
const CLOSE: Record<string, string> = { ")": "(", "]": "[", "}": "{" };

export function closeOf(t: Token[], open: number): number {
  const stack: string[] = [];
  for (let i = open; i < t.length; i++) {
    const x = t[i]!;
    if (x.kind !== "p") continue;
    if (OPEN[x.value]) stack.push(OPEN[x.value]!);
    else if (CLOSE[x.value]) {
      if (stack.pop() !== x.value) return -1;
      if (!stack.length) return i;
    }
  }
  return -1;
}

function openOf(t: Token[], close: number): number {
  const stack: string[] = [];
  for (let i = close; i >= 0; i--) {
    const x = t[i]!;
    if (x.kind !== "p") continue;
    if (CLOSE[x.value]) stack.push(CLOSE[x.value]!);
    else if (OPEN[x.value]) {
      if (stack.pop() !== x.value) return -1;
      if (!stack.length) return i;
    }
  }
  return -1;
}

/** The source text of a token range, normalised: `ctx.user.id`, `eq(highlights.id, id)`. */
export function textOf(t: Token[], from: number, to: number): string {
  let out = "";
  for (let i = from; i < to; i++) {
    const x = t[i]!;
    const s = x.kind === "str" ? `'${x.value}'` : x.kind === "tpl" ? `\`${x.value}\`` : x.value;
    const prev = t[i - 1];
    const word = (y: Token | undefined) => !!y && (y.kind === "id" || y.kind === "num" || y.kind === "str" || y.kind === "tpl");
    if (i > from && ((word(prev) && word(x)) || (x.kind === "p" && !/^(\.|\?\.|\(|\)|\[|\]|,|!)$/.test(x.value)) || (prev?.kind === "p" && !/^(\.|\?\.|\(|\[|!)$/.test(prev.value)))) out += " ";
    out += s;
  }
  return out.replace(/ ,/g, ",");
}

/** Top-level comma-separated ranges inside `(…)`, `[…]` or `{…}` opened at `open`. */
export function argsOf(t: Token[], open: number): Array<[number, number]> {
  const end = closeOf(t, open);
  const out: Array<[number, number]> = [];
  let start = open + 1;
  for (let i = open + 1; i < end; i++) {
    if (OPEN[t[i]!.value] && t[i]!.kind === "p") {
      i = closeOf(t, i);
      continue;
    }
    if (isP(t[i], ",")) {
      if (i > start) out.push([start, i]);
      start = i + 1;
    }
  }
  if (end > start) out.push([start, end]);
  return out;
}

/** Strips enclosing parentheses and a trailing `!` from a range. */
function trim(t: Token[], [s, e]: [number, number]): [number, number] {
  while (e - s >= 2 && isP(t[s], "(") && closeOf(t, s) === e - 1) (s++, e--);
  return [s, e];
}

/** The index of the first top-level token in a range equal to `p`, or -1. */
function topLevel(t: Token[], [s, e]: [number, number], p: string): number {
  for (let i = s; i < e; i++) {
    if (t[i]!.kind === "p" && OPEN[t[i]!.value]) {
      i = closeOf(t, i);
      continue;
    }
    if (isP(t[i], p)) return i;
  }
  return -1;
}

// ---- chains ----

export interface ChainCall {
  name: string;
  /** The `(` and its `)`. */
  open: number;
  close: number;
}

/** The method calls chained after index `from` (`.where(…).returning()`), until the chain ends. */
export function chainFrom(t: Token[], from: number, limit: number): { calls: ChainCall[]; end: number } {
  const calls: ChainCall[] = [];
  let m = from;
  while (m < limit && (isP(t[m], ".") || isP(t[m], "?.")) && isId(t[m + 1])) {
    // Type arguments (`.select<Row>(…)`) are skipped.
    let p = m + 2;
    if (isP(t[p], "<")) {
      let depth = 0;
      for (; p < limit; p++) {
        const v = t[p]!.kind === "p" ? t[p]!.value : "";
        if (v === "(" || v === "[" || v === "{") {
          const c = closeOf(t, p);
          if (c < 0) break;
          p = c;
          continue;
        }
        if (v === "<") depth++;
        else if (/^>+$/.test(v)) depth -= v.length;
        else if (v === ";" || v === ")" || v === "}") break;
        if (depth <= 0) break;
      }
      p++;
    }
    if (!isP(t[p], "(")) break;
    const c = closeOf(t, p);
    if (c < 0) break;
    calls.push({ name: t[m + 1]!.value, open: p, close: c });
    m = c + 1;
  }
  return { calls, end: m };
}

/**
 * Where a chain that reaches index `at` begins (`this.knex(T)`, `ctx.db.delete(t)`, `db.select().from(t)`), and how its
 * value is used: `"awaited"` (after `await` or `return`, or an arrow's body), `"assigned"` (kept in a variable), or
 * `"other"` (an argument, a property, …).
 */
export function chainUse(t: Token[], at: number): "awaited" | "assigned" | "other" {
  const i = chainStart(t, at);
  const before = t[i - 1];
  if (isId(before, "await") || isId(before, "return") || isP(before, "=>")) return "awaited";
  if (isP(before, "=")) return "assigned";
  return "other";
}

/** The index of the first token of the chain that reaches `at` (`this` of `this.knex(T)…`, `tx` of `tx.insert(t)`). */
export function chainStart(t: Token[], at: number): number {
  let i = at;
  for (;;) {
    const prev = t[i - 1];
    if (isP(prev, ")") || isP(prev, "]")) {
      const o = openOf(t, i - 1);
      if (o < 0) break;
      i = o;
      continue;
    }
    if (isP(prev, ".") || isP(prev, "?.") || isP(prev, "!")) {
      i -= 1;
      continue;
    }
    if (isId(prev) && !isId(prev, "await") && !isId(prev, "return") && (i === at || isP(t[i], ".") || isP(t[i], "?.") || isP(t[i], "("))) {
      i -= 1;
      continue;
    }
    break;
  }
  return i;
}

/**
 * Whether the query whose chain starts at `start` runs in a transaction, by what the code says: inside the callback of a
 * `.transaction(…)` call (`db.transaction(async (tx) => …)`, `knex.transaction(…)`) within [from, to), or on a handle a
 * function was given, by its name (`tx`, `trx`). A reading of the code, not of the driver's behaviour.
 */
export function transactionOf(t: Token[], start: number, from: number, to: number, params: string[]): { kind: "callback"; line: number } | { kind: "handle"; name: string } | undefined {
  for (let i = from; i < to; i++) {
    if (!(isId(t[i], "transaction") && isP(t[i + 1], "(") && (isP(t[i - 1], ".") || isP(t[i - 1], "?.")))) continue;
    const c = closeOf(t, i + 1);
    if (c > start && i + 1 < start) return { kind: "callback", line: t[i]!.line };
  }
  const root = t[start];
  if (isId(root) && /^(tx|trx|txn|transaction)$/.test(root!.value) && params.includes(root!.value)) return { kind: "handle", name: root!.value };
  return undefined;
}

// ---- Drizzle ----

const DRIZZLE_OPS: Record<string, string> = {
  eq: "=", ne: "!=", gt: ">", gte: ">=", lt: "<", lte: "<=", like: "like", ilike: "ilike", notLike: "not like", notIlike: "not ilike",
  inArray: "in", notInArray: "not in", isNull: "is null", isNotNull: "is not null", between: "between", notBetween: "not between",
  exists: "exists", notExists: "not exists", arrayContains: "array contains", arrayContained: "array contained", arrayOverlaps: "array overlaps"
};

export interface DrizzleNames {
  /** The table a name stands for (`highlights` → `highlights`), or undefined if it is no table of the program. */
  table(name: string): string | undefined;
}

interface Acc {
  all: FilterCondition[];
  any: FilterCondition[][][];
  unresolved: string[];
}

/**
 * A Drizzle filter expression (`and(eq(highlights.id, id), eq(highlights.userId, ctx.user.id))`). `aliases` maps a
 * callback's parameter (`where: (t, { eq }) => eq(t.id, x)`) to its table.
 */
export function drizzleFilter(t: Token[], range: [number, number], names: DrizzleNames, aliases: Map<string, string> = new Map()): Acc {
  const acc: Acc = { all: [], any: [], unresolved: [] };
  readDrizzle(t, range, names, aliases, acc, undefined);
  return acc;
}

function drizzleColumn(t: Token[], [s, e]: [number, number], names: DrizzleNames, aliases: Map<string, string>): string | undefined {
  if (e - s === 3 && isId(t[s]) && isP(t[s + 1], ".") && isId(t[s + 2])) {
    const table = aliases.get(t[s]!.value) ?? names.table(t[s]!.value);
    if (table) return `${table}.${t[s + 2]!.value}`;
  }
  return undefined;
}

function valueOf(t: Token[], r: [number, number], names: DrizzleNames, aliases: Map<string, string>): FilterValue {
  const [s, e] = trim(t, r);
  const expression = textOf(t, s, e);
  if (e - s === 1 && (t[s]!.kind === "str" || t[s]!.kind === "num" || isId(t[s], "true") || isId(t[s], "false") || isId(t[s], "null"))) return { expression, kind: "literal" };
  const column = drizzleColumn(t, [s, e], names, aliases);
  if (column) return { expression: column, kind: "column" };
  // A subquery: a `.select(` / `.from(` chain in the value.
  let sub = false;
  const tables = new Set<string>();
  for (let i = s; i < e; i++) {
    if ((isP(t[i], ".") && /^(select|from|selectDistinct)$/.test(t[i + 1]?.value ?? "") && isP(t[i + 2], "(")) || (isId(t[i]) && /^(select|selectDistinct)$/.test(t[i]!.value) && isP(t[i + 1], "(") && i === s)) sub = true;
    if (isP(t[i], ".") && t[i + 1]?.value === "from" && isP(t[i + 2], "(") && isId(t[i + 3])) {
      const table = names.table(t[i + 3]!.value);
      if (table) tables.add(table);
    }
  }
  if (sub) return { expression, kind: "subquery", tables: [...tables].sort() };
  return { expression, kind: "expression" };
}

function readDrizzle(t: Token[], range: [number, number], names: DrizzleNames, aliases: Map<string, string>, acc: Acc, when: string | undefined): void {
  const [s, e] = trim(t, range);
  if (e <= s) return;
  // `cond ? A : undefined` (or the reverse): A applies only when `cond` holds.
  const q = topLevel(t, [s, e], "?");
  if (q > s) {
    const c = topLevel(t, [q + 1, e], ":");
    if (c > q) {
      const cond = textOf(t, s, q);
      const nothing = (r: [number, number]) => r[1] - r[0] === 1 && (isId(t[r[0]], "undefined") || isId(t[r[0]], "null"));
      const a: [number, number] = [q + 1, c];
      const b: [number, number] = [c + 1, e];
      if (nothing(b)) return readDrizzle(t, a, names, aliases, acc, when ? `${when} && ${cond}` : cond);
      if (nothing(a)) return readDrizzle(t, b, names, aliases, acc, when ? `${when} && !(${cond})` : `!(${cond})`);
      acc.unresolved.push(textOf(t, s, e));
      return;
    }
  }
  if (isId(t[s]) && isP(t[s + 1], "(") && closeOf(t, s + 1) === e - 1) {
    const fn = t[s]!.value;
    const args = argsOf(t, s + 1);
    if (fn === "and") {
      for (const a of args) readDrizzle(t, a, names, aliases, acc, when);
      return;
    }
    if (fn === "or") {
      const groups: FilterCondition[][] = [];
      for (const a of args) {
        const g: Acc = { all: [], any: [], unresolved: [] };
        readDrizzle(t, a, names, aliases, g, undefined);
        if (g.any.length || g.unresolved.length) {
          acc.unresolved.push(textOf(t, s, e));
          return;
        }
        groups.push(g.all);
      }
      if (when) for (const g of groups) for (const c of g) c.when = c.when ? `${when} && ${c.when}` : when;
      if (groups.length === 1) acc.all.push(...groups[0]!);
      else if (groups.length > 1) acc.any.push(groups);
      return;
    }
    const op = DRIZZLE_OPS[fn];
    if (op) {
      const left = args[0] ? drizzleColumn(t, trim(t, args[0]), names, aliases) : undefined;
      const right = args[1] ? drizzleColumn(t, trim(t, args[1]), names, aliases) : undefined;
      const cond = (column: string, value?: FilterValue): FilterCondition => ({ column, op, ...(value ? { value } : {}), ...(when ? { when } : {}) });
      if (op === "exists" || op === "not exists") {
        acc.all.push(cond("(subquery)", args[0] ? valueOf(t, args[0], names, aliases) : undefined));
        return;
      }
      if (left) {
        acc.all.push(cond(left, args[1] ? valueOf(t, args[1], names, aliases) : undefined));
        return;
      }
      if (right && args[0]) {
        acc.all.push(cond(right, valueOf(t, args[0], names, aliases)));
        return;
      }
    }
  }
  acc.unresolved.push(textOf(t, s, e));
}

// ---- Knex ----

export interface KnexNames {
  /** The string a constant or enum member names (`FieldNameNote.id` → `id`), if it is one. */
  resolve(expression: string): string | undefined;
}

function knexColumn(t: Token[], r: [number, number], names: KnexNames): string | undefined {
  const [s, e] = trim(t, r);
  if (e - s === 1 && t[s]!.kind === "str") return t[s]!.value;
  if (e - s === 1 && t[s]!.kind === "tpl") {
    const x = t[s]!;
    if (!x.quasis || !x.exprs) return undefined;
    let out = x.quasis[0] ?? "";
    for (let i = 0; i < x.exprs.length; i++) {
      const v = names.resolve(x.exprs[i]!.trim());
      if (v === undefined) return undefined;
      out += v + (x.quasis[i + 1] ?? "");
    }
    return out;
  }
  return names.resolve(textOf(t, s, e));
}

const KNEX_OPS: Record<string, string> = { whereIn: "in", whereNotIn: "not in", whereNull: "is null", whereNotNull: "is not null", whereLike: "like", whereILike: "ilike", whereBetween: "between", whereNotBetween: "not between", whereExists: "exists", whereNotExists: "not exists" };

/**
 * The filter, joins and set columns of a Knex chain's calls (`.where(F.id, id).delete()`). `use` says how the chain's
 * value is used: a filter is `none` only for a chain that is awaited or returned whole.
 */
export function knexShape(t: Token[], calls: ChainCall[], names: KnexNames, use: "awaited" | "assigned" | "other"): QueryShape {
  const groups: FilterCondition[][] = [[]];
  const unresolved: string[] = [];
  const joins: QueryJoin[] = [];
  let sets: QueryShape["sets"];
  let filtered = false;
  const value = (r: [number, number]): FilterValue => {
    const [s, e] = trim(t, r);
    const expression = textOf(t, s, e);
    if (e - s === 1 && (t[s]!.kind === "str" || t[s]!.kind === "num" || isId(t[s], "true") || isId(t[s], "false") || isId(t[s], "null"))) return { expression, kind: "literal" };
    for (let i = s; i < e; i++) if (isP(t[i], ".") && /^(select|from)$/.test(t[i + 1]?.value ?? "") && isP(t[i + 2], "(")) return { expression, kind: "subquery" };
    if (isId(t[s], "function") || topLevel(t, [s, e], "=>") >= 0) return { expression, kind: "subquery" };
    return { expression, kind: "expression" };
  };
  const objectSets = (open: number) => {
    const columns: string[] = [];
    for (const [s, e] of argsOf(t, open)) {
      const colon = topLevel(t, [s, e], ":");
      if (colon < 0) {
        // `{ id }` shorthand, or a spread.
        if (e - s === 1 && isId(t[s])) columns.push(t[s]!.value);
        else return undefined;
        continue;
      }
      const key = isP(t[s], "[") ? knexColumn(t, [s + 1, closeOf(t, s)], names) : t[s]!.kind === "str" || isId(t[s]) ? t[s]!.value : undefined;
      if (key === undefined) return undefined;
      columns.push(key);
    }
    return columns;
  };
  for (const c of calls) {
    const args = argsOf(t, c.open);
    const where = /^(where|andWhere|orWhere)/.exec(c.name);
    if (where) {
      filtered = true;
      if (c.name.startsWith("orWhere")) groups.push([]);
      const group = groups.at(-1)!;
      const base = c.name.replace(/^(and|or)W/, "w");
      const first = args[0];
      if (!first) continue;
      if (base === "where" && args.length === 1 && isP(t[first[0]], "{") && closeOf(t, first[0]) === first[1] - 1) {
        // `.where({ a: x, b: y })`
        for (const [s, e] of argsOf(t, first[0])) {
          const colon = topLevel(t, [s, e], ":");
          const key = colon < 0 ? (e - s === 1 && isId(t[s]) ? t[s]!.value : undefined) : isP(t[s], "[") ? knexColumn(t, [s + 1, closeOf(t, s)], names) : t[s]!.kind === "str" || isId(t[s]) ? t[s]!.value : undefined;
          if (key === undefined) unresolved.push(textOf(t, s, e));
          else group.push({ column: key, op: "=", value: colon < 0 ? { expression: key, kind: "expression" } : value([colon + 1, e]) });
        }
        continue;
      }
      const column = knexColumn(t, first, names);
      if (column === undefined) {
        unresolved.push(`${c.name}(${textOf(t, c.open + 1, c.close)})`);
        continue;
      }
      if (base === "where" && args.length === 3 && t[args[1]![0]]!.kind === "str") group.push({ column, op: t[args[1]![0]]!.value.toLowerCase(), value: value(args[2]!) });
      else if (base === "where" && args.length === 2) group.push({ column, op: "=", value: value(args[1]!) });
      else if (KNEX_OPS[base]) group.push({ column, op: KNEX_OPS[base]!, ...(args[1] ? { value: value(args[1]) } : {}) });
      else group.push({ column, op: base, ...(args[1] ? { value: value(args[1]) } : {}) });
      continue;
    }
    if (/^(join|innerJoin|leftJoin|rightJoin|fullOuterJoin|leftOuterJoin|rightOuterJoin|crossJoin)$/.test(c.name) && args[0]) {
      const table = knexColumn(t, args[0], names) ?? textOf(t, args[0][0], args[0][1]);
      if (args.length === 3) {
        const a = knexColumn(t, args[1]!, names);
        const b = knexColumn(t, args[2]!, names);
        if (a !== undefined && b !== undefined) joins.push({ table, kind: c.name, on: [{ column: a, op: "=", value: { expression: b, kind: "column" } }] });
        else joins.push({ table, kind: c.name, on: [], unresolved: [textOf(t, c.open + 1, c.close)] });
      } else if (args.length === 4 && t[args[2]![0]]!.kind === "str") {
        const a = knexColumn(t, args[1]!, names);
        const b = knexColumn(t, args[3]!, names);
        if (a !== undefined && b !== undefined) joins.push({ table, kind: c.name, on: [{ column: a, op: t[args[2]![0]]!.value, value: { expression: b, kind: "column" } }] });
        else joins.push({ table, kind: c.name, on: [], unresolved: [textOf(t, c.open + 1, c.close)] });
      } else joins.push({ table, kind: c.name, on: [], unresolved: [textOf(t, c.open + 1, c.close)] });
      continue;
    }
    if (/^(update|insert|upsert)$/.test(c.name) && args[0]) {
      const [s, e] = trim(t, args[0]);
      const columns = isP(t[s], "{") && closeOf(t, s) === e - 1 ? objectSets(s) : undefined;
      sets = columns ? { columns } : { columns: [], unresolved: textOf(t, s, e) };
    }
  }
  const all = groups.length === 1 ? groups[0]! : [];
  const any = groups.length > 1 ? [groups] : undefined;
  const filter: QueryFilter = filtered ? { status: "read", all, ...(any ? { any } : {}), unresolved } : use === "awaited" ? { status: "none" } : { status: "not-read", reason: use === "assigned" ? "the query is kept in a variable and may be filtered later" : "the query is passed on and may be filtered elsewhere" };
  return { filter, ...(joins.length ? { joins } : {}), ...(sets ? { sets } : {}) };
}

/** The filter, joins and set columns of a Drizzle chain's calls (`.where(…)`, `.set({…})`, `.values({…})`, `.innerJoin(t, …)`). */
export function drizzleShape(t: Token[], calls: ChainCall[], names: DrizzleNames, use: "awaited" | "assigned" | "other"): QueryShape {
  let acc: Acc | undefined;
  const joins: QueryJoin[] = [];
  let sets: QueryShape["sets"];
  for (const c of calls) {
    const args = argsOf(t, c.open);
    if (c.name === "where" && args[0]) {
      const r = drizzleFilter(t, args[0], names);
      if (!acc) acc = r;
      else (acc.all.push(...r.all), acc.any.push(...r.any), acc.unresolved.push(...r.unresolved));
      continue;
    }
    if (/^(innerJoin|leftJoin|rightJoin|fullJoin|crossJoin|join)$/.test(c.name) && args[0]) {
      const table = names.table(textOf(t, args[0][0], args[0][1])) ?? textOf(t, args[0][0], args[0][1]);
      const on = args[1] ? drizzleFilter(t, args[1], names) : { all: [], any: [], unresolved: [] };
      joins.push({ table, kind: c.name, on: on.all, ...(on.any.length || on.unresolved.length ? { unresolved: [...on.unresolved, ...(on.any.length ? ["(or)"] : [])] } : {}) });
      continue;
    }
    if ((c.name === "set" || c.name === "values") && args[0]) {
      const [s, e] = trim(t, args[0]);
      if (isP(t[s], "{") && closeOf(t, s) === e - 1) {
        const columns: string[] = [];
        let bad = false;
        for (const [a, b] of argsOf(t, s)) {
          const colon = topLevel(t, [a, b], ":");
          if (colon < 0 && b - a === 1 && isId(t[a])) columns.push(t[a]!.value);
          else if (colon > a && (isId(t[a]) || t[a]!.kind === "str")) columns.push(t[a]!.value);
          else bad = true;
        }
        sets = bad ? { columns, unresolved: textOf(t, s, e) } : { columns };
      } else sets = { columns: [], unresolved: textOf(t, s, e) };
    }
  }
  const filter: QueryFilter = acc
    ? { status: "read", all: acc.all, ...(acc.any.length ? { any: acc.any } : {}), unresolved: acc.unresolved }
    : use === "awaited"
      ? { status: "none" }
      : { status: "not-read", reason: use === "assigned" ? "the query is kept in a variable and may be filtered later" : "the query is passed on and may be filtered elsewhere" };
  return { filter, ...(joins.length ? { joins } : {}), ...(sets ? { sets } : {}) };
}

/**
 * The filter of a Drizzle relational query's options (`findFirst({ where: eq(t.id, id) })`, or the callback form
 * `where: (t, { eq }) => eq(t.id, id)`), given the table its key names.
 */
export function drizzleQueryOptions(t: Token[], open: number, table: string, names: DrizzleNames): QueryShape {
  const args = argsOf(t, open);
  const first = args[0];
  if (!first) return { filter: { status: "none" } };
  const [s, e] = trim(t, first);
  if (!(isP(t[s], "{") && closeOf(t, s) === e - 1)) return { filter: { status: "not-read", reason: "the query's options are built elsewhere" } };
  for (const [a, b] of argsOf(t, s)) {
    if (!(isId(t[a], "where") && isP(t[a + 1], ":"))) continue;
    const v: [number, number] = [a + 2, b];
    const arrow = topLevel(t, v, "=>");
    if (arrow > a + 2) {
      const aliases = new Map<string, string>();
      const p = trim(t, [a + 2, arrow]);
      const params = isP(t[a + 2], "(") ? argsOf(t, a + 2) : [p];
      const first = params[0];
      if (first && first[1] - first[0] === 1 && isId(t[first[0]])) aliases.set(t[first[0]]!.value, table);
      const r = drizzleFilter(t, [arrow + 1, b], names, aliases);
      return { filter: { status: "read", all: r.all, ...(r.any.length ? { any: r.any } : {}), unresolved: r.unresolved } };
    }
    const r = drizzleFilter(t, v, names);
    return { filter: { status: "read", all: r.all, ...(r.any.length ? { any: r.any } : {}), unresolved: r.unresolved } };
  }
  return { filter: { status: "none" } };
}
