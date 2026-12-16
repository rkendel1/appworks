/**
 * A TypeScript program, read statically: its classes and functions, the calls between them, the tables its queries name,
 * the guards and interceptors NestJS runs before a handler, and the tests that call a handler or request its route.
 *
 * Deterministic and token-based (the tokenizer the route reader uses): no type checker, no build, nothing executed. What
 * it resolves, it resolves by declared types and imports:
 * - `this.m()` to the class's own (or inherited) method; `this.f.m()` through the declared type of field or constructor
 *   parameter `f`; `X.m()` to a static method of class `X`; `f()` to a function of the file or an imported one;
 * - a call through an interface or abstract method to every class that implements or extends it (`via: "interface"`);
 * - `@UseGuards(G)` / `@UseInterceptors(I)` (on the class or the method) and `APP_GUARD` providers to `G.canActivate` and
 *   `I.intercept`, which NestJS calls before the handler (recorded as dispatch: the framework makes the call).
 * A call it cannot resolve is recorded as unresolved only if its name is the name of a function of the program: a call
 * by any other name cannot run the program's code except through a function passed to it, which the graph checks for
 * separately (a function named as a value). Calls through local variables, call results, `any`, and dependency
 * injection by token (`@Inject('x')`) are unresolved.
 *
 * Tables: a module-level string constant (or a string) passed to a call whose result is then queried
 * (`.select`, `.where`, `.insert`, `.delete`, ...) is a table the function reads or writes, at that line; and a Drizzle
 * table const (`sqliteTable("name", …)`) passed to `.insert/.update/.delete/.from` or a join, or named in
 * `.query.<t>.findFirst|findMany`.
 *
 * tRPC: procedures of `router({…})` consts at their key path from the root router, each with its handler (an inline
 * handler is a function of its own, `<router>.<key>`), the middleware chain from the base procedure (each middleware a
 * call from the handler, made by tRPC, and a guard), the `.input` schema, and what middlewares put on the context, through
 * which `ctx.member.m()` resolves. vitest tests (`test<Ctx>(…)`) call procedures through caller objects and their aliases.
 */
import { createHash } from "node:crypto";
import { tokenize, type Token } from "./js.js";
import { argsOf, chainFrom, chainStart, chainUse, drizzleQueryOptions, transactionOf, drizzleShape, knexShape, textOf, type QueryShape } from "./query-filter.js";
import { readRepositoryFile, walkRepository } from "./files.js";
import type { DeclaredFunction, ResolvedCallSite, UnresolvedCallSite } from "./analyze.js";

export const TS_PROGRAM_FORMAT = "appworks.ts-program/1" as const;
export const TS_PROGRAM_ANALYZER = "appworks-ts-program@5" as const;

export interface TsTableAccess {
  /** The function whose body holds the query. */
  symbol: string;
  path: string;
  line: number;
  table: string;
  /** The name the code uses for the table: the constant, or the string itself. */
  name: string;
  operation: "read" | "write" | "unknown";
  /** The query methods called on the result, in order. */
  methods: string[];
  /** Which rows the query touches, as written: its filter, joins and set columns (not for a joined table's own entry). */
  shape?: QueryShape;
}

export interface TsGuard {
  /** The handler the guard applies to. */
  symbol: string;
  path: string;
  line: number;
  scope: "method" | "class" | "global";
  decorator: string;
  /** The guard's or interceptor's class, or the decorator's argument text for a requirement (`RequirePermission(...)`). */
  argument: string;
  /** The method NestJS calls, when the argument is a class of the program. */
  target?: string;
}

export interface TsRoute {
  /** The handler, as the route reader names it: `<path>:<Class>.<method>`. */
  symbol: string;
  method: string;
  /** The route's path with the prefix the controller's module is mounted at (`RouterModule.register`). */
  path: string;
  prefix: string;
}

export interface TsTest {
  path: string;
  /** `describe > ... > it` names, as written (template text is kept as written). */
  name: string;
  /** Every part of the name is a string or template: a runner can select the test by it (`${…}` matching anything). */
  literal: boolean;
  line: number;
  endLine: number;
  /** Handlers the test calls directly, and routes it requests: each with the line. */
  calls: Array<{ symbol: string; line: number }>;
  requests: Array<{ method: string; url: string; line: number; symbols: string[] }>;
  /**
   * What the test asserts, as written: each line with an `expect(…)` or a supertest `.expect(…)`, quoted. `status` is the
   * HTTP status a `.expect(<number>)` asserts. Read, not executed: whether an assertion held is runtime evidence.
   */
  expects: Array<{ line: number; text: string; status?: number }>;
}

/**
 * A tRPC procedure: `key: <procedure>.input(…).use(…).query|mutation(handler)` in a `router({…})`, at the key path from
 * the root router (`highlights.delete` for `appRouter = router({ highlights: highlightsAppRouter })`).
 */
export interface TsProcedure {
  /** The key path from the root router. With more than one root router, prefixed with the root's name. */
  id: string;
  type: "query" | "mutation" | "subscription";
  /** The procedure's key in its router literal. */
  path: string;
  line: number;
  /** The router const that declares it: `<path>:<name>`. */
  router: string;
  /** The handler function (an inline handler is a function named `<router>.<key>`). */
  handler?: string;
  /** The procedure the chain starts from, as written (`t.procedure`). */
  base: string;
  /** Program functions the chain was built through, with their arguments (`createScopedAuthedProcedure("highlights")`). */
  requirements: Array<{ text: string; path: string; line: number }>;
  /** Every `.use(…)` from the base to the handler, in the order tRPC runs them. `target`: the middleware function. */
  middleware: Array<{ name: string; path: string; line: number; target?: string; factory?: string }>;
  /** `.input(schema)`: the schema as written; `fields` when it is a `z.object({…})` literal of the program. */
  input: Array<{ schema: string; path: string; line: number; fields?: string[] }>;
  /** The input fields the handler reads (`input.x`). */
  inputReads: string[];
  /** What the middlewares put on the context: a service (`member: new Class(…)`) or a value (a loaded record). */
  ctx: Array<{ member: string; class?: string; setBy: string }>;
}

export interface TsProgram {
  format: typeof TS_PROGRAM_FORMAT;
  analyzer: typeof TS_PROGRAM_ANALYZER;
  files: { analyzed: number; skipped: Array<{ path: string; reason: string }> };
  functions: Array<DeclaredFunction & { name: string; class?: string; params?: Array<{ name: string; decorators: string[] }> }>;
  resolved: Array<ResolvedCallSite & { nested: boolean }>;
  unresolved: UnresolvedCallSite[];
  tables: TsTableAccess[];
  /** Module-level string constants that name a table somewhere: name -> table. */
  tableNames: Record<string, string>;
  guards: TsGuard[];
  routes: TsRoute[];
  /** tRPC procedures of the program's root routers (see TsProcedure). */
  procedures: TsProcedure[];
  tests: TsTest[];
  limitations: string[];
  digest: string;
}

interface Deco {
  name: string;
  line: number;
  /** Tokens of the arguments, between the parentheses. */
  args: Token[];
}

interface Fn {
  symbol: string;
  name: string;
  path: string;
  cls?: string;
  startLine: number;
  endLine: number;
  open: number;
  close: number;
  decorators: Deco[];
  /** Parameters and locals declared with a type: name -> type. */
  locals: Map<string, string>;
  /** The parameters in order, with their decorators (`@RequestUser() user`); destructured ones as written. */
  params?: Array<{ name: string; decorators: string[] }>;
  /** Token ranges of inline functions read as functions of their own: their calls are theirs, not this function's. */
  skip?: Array<[number, number]>;
  /** For an inline function: the token range of the whole function expression. */
  span?: [number, number];
}

interface Cls {
  name: string;
  path: string;
  kind: "class" | "interface";
  abstract: boolean;
  extends: string[];
  implements: string[];
  decorators: Deco[];
  fields: Map<string, string>;
  methods: Map<string, Fn | null>; // null: declared without a body (interface, abstract, overload)
}

interface File {
  path: string;
  tokens: Token[];
  imports: Map<string, { module: string; name: string }>;
  classes: Map<string, Cls>;
  functions: Map<string, Fn>;
  consts: Map<string, string>;
  /** Module-level `const x = <expression>`: the expression's token range (end exclusive). */
  exprs: Map<string, { start: number; end: number }>;
  /** Drizzle tables: `const x = sqliteTable("name", …)` (or pgTable, mysqlTable): const name -> table name. */
  drizzle: Map<string, string>;
  /** String enums: `enum E { a = 'x' }`: enum -> member -> value. */
  enums: Map<string, Map<string, string>>;
  /** Functions written inline in expressions (tRPC handlers and middlewares), named by where they are. */
  inline: Fn[];
  test: boolean;
  /** Source lines, kept for test files only (their assertions are quoted). */
  lines?: string[];
}

const isP = (t: Token | undefined, v: string) => t?.kind === "p" && t.value === v;
const isId = (t: Token | undefined, v?: string) => t?.kind === "id" && (v === undefined || t.value === v);
const OPEN: Record<string, string> = { "(": ")", "[": "]", "{": "}" };

function close(tokens: Token[], open: number): number {
  const stack: string[] = [];
  for (let i = open; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t.kind !== "p") continue;
    if (OPEN[t.value]) stack.push(OPEN[t.value]!);
    else if (t.value === ")" || t.value === "]" || t.value === "}") {
      if (stack.pop() !== t.value) return -1;
      if (!stack.length) return i;
    }
  }
  return -1;
}

/** Skips a type parameter list `<...>` starting at `i`; returns the index after it. */
function skipAngles(tokens: Token[], i: number): number {
  if (!isP(tokens[i], "<")) return i;
  let depth = 0;
  for (let j = i; j < tokens.length; j++) {
    const t = tokens[j]!;
    if (t.kind !== "p") continue;
    if (t.value === "<") depth++;
    else if (t.value === ">") depth--;
    else if (t.value === ">>") depth -= 2;
    else if (OPEN[t.value]) j = close(tokens, j);
    if (depth <= 0) return j + 1;
  }
  return tokens.length;
}

const STATEMENT = new Set(["export", "const", "let", "var", "function", "class", "interface", "import", "type", "enum", "async", "abstract", "declare"]);
const DRIZZLE_TABLE = /^(sqliteTable|pgTable|mysqlTable)$/;
const MODIFIERS = new Set(["public", "private", "protected", "readonly", "static", "abstract", "override", "async", "declare", "accessor", "get", "set", "export", "default"]);
const KEYWORDS = new Set(["if", "for", "while", "switch", "catch", "return", "function", "typeof", "await", "new", "super", "import", "void", "delete", "in", "of", "instanceof", "yield", "throw", "case", "do", "else"]);
const QUERY = /^(select|first|pluck|where\w*|orWhere\w*|andWhere\w*|whereIn|join|leftJoin|rightJoin|innerJoin|count\w*|sum|max|min|avg|orderBy|groupBy|having|limit|offset|distinct|columns|insert|update|delete|del|upsert|merge|onConflict|ignore|increment|decrement|truncate|returning|forUpdate|then)$/;
const QUERY_ONLY = /^(select|first|pluck|where\w*|orWhere\w*|andWhere\w*|whereIn|join|leftJoin|rightJoin|innerJoin|insert|delete|del|upsert|onConflict|returning|orderBy|groupBy|forUpdate|increment|decrement|truncate)$/;
const WRITES = /^(insert|update|delete|del|upsert|merge|increment|decrement|truncate)$/;
const READS = /^(select|first|pluck|count\w*|sum|max|min|avg|then)$/;

/** The first type name of a type annotation starting at `i` (after the colon): `Foo`, `Foo<...>` -> Foo; `Promise<Foo>` -> Promise. */
function typeName(tokens: Token[], i: number): string | undefined {
  let j = i;
  while (isId(tokens[j], "readonly")) j++;
  if (!isId(tokens[j])) return undefined;
  let name = tokens[j]!.value;
  // A qualified name (Knex.Transaction) keeps its last part.
  while (isP(tokens[j + 1], ".") && isId(tokens[j + 2])) {
    name = tokens[j + 2]!.value;
    j += 2;
  }
  return name;
}

function decorator(tokens: Token[], at: number): { deco: Deco; next: number } {
  // @Name or @a.b.Name, optionally called.
  let j = at + 1;
  let name = tokens[j]?.value ?? "";
  while (isP(tokens[j + 1], ".") && isId(tokens[j + 2])) {
    name = tokens[j + 2]!.value;
    j += 2;
  }
  if (isP(tokens[j + 1], "(")) {
    const end = close(tokens, j + 1);
    return { deco: { name, line: tokens[at]!.line, args: tokens.slice(j + 2, end) }, next: end + 1 };
  }
  return { deco: { name, line: tokens[at]!.line, args: [] }, next: j + 1 };
}

/** Parameter and local names with declared types in a token range: `name: Type` after `(`, `,`, `let`, `const`, a modifier. */
function typedNames(tokens: Token[], from: number, to: number, into: Map<string, string>): void {
  for (let i = from; i < to; i++) {
    // `const x = [await] new C(…)`: x is a C. `const x = [await] C.m(…)`: x is what C's static method m returns, worked
    // out when a call through x is resolved (FACTORY marks it).
    if (isId(tokens[i]) && isP(tokens[i + 1], "=") && (isId(tokens[i - 1], "const") || isId(tokens[i - 1], "let") || isId(tokens[i - 1], "var")) && !into.has(tokens[i]!.value)) {
      let k = i + 2;
      if (isId(tokens[k], "await")) k++;
      if (isId(tokens[k], "new") && isId(tokens[k + 1]) && /^[A-Z]/.test(tokens[k + 1]!.value) && isP(tokens[k + 2], "(")) into.set(tokens[i]!.value, tokens[k + 1]!.value);
      else if (isId(tokens[k]) && /^[A-Z]/.test(tokens[k]!.value) && isP(tokens[k + 1], ".") && isId(tokens[k + 2]) && isP(tokens[k + 3], "(")) into.set(tokens[i]!.value, `${FACTORY}${tokens[k]!.value}.${tokens[k + 2]!.value}`);
      continue;
    }
    if (!isId(tokens[i]) || !isP(tokens[i + 1], ":")) continue;
    const before = tokens[i - 1];
    if (!(isP(before, "(") || isP(before, ",") || isId(before, "let") || isId(before, "const") || isId(before, "var") || (before?.kind === "id" && MODIFIERS.has(before.value)) || isP(before, ")"))) continue;
    const type = typeName(tokens, i + 2);
    if (type) into.set(tokens[i]!.value, type);
  }
}

/** Marks a local assigned from a static call `C.m(…)`, whose class is that of what m returns. */
const FACTORY = "\u0000factory:";

/** The parameters of a list opened at `open`: each one's name (or destructuring pattern, as written) and decorators. */
function paramsOf(tokens: Token[], open: number): Array<{ name: string; decorators: string[] }> {
  if (!isP(tokens[open], "(")) return [];
  return argsOf(tokens, open).map(([a, b]) => {
    const decorators: string[] = [];
    let i = a;
    while (isP(tokens[i], "@") && isId(tokens[i + 1])) {
      decorators.push(tokens[i + 1]!.value);
      i += 2;
      if (isP(tokens[i], "(")) i = close(tokens, i) + 1;
    }
    while (isId(tokens[i]) && MODIFIERS.has(tokens[i]!.value) && (isId(tokens[i + 1]) || isP(tokens[i + 1], "{") || isP(tokens[i + 1], "["))) i++;
    if (isP(tokens[i], "...")) i++;
    let end = i + 1;
    if (isP(tokens[i], "{") || isP(tokens[i], "[")) end = close(tokens, i) + 1;
    return { name: textOf(tokens, i, Math.min(end, b)), decorators };
  });
}

/** Reads one file's declarations. */
function readFile(path: string, text: string): File {
  const tokens = tokenize(text);
  const file: File = { path, tokens, imports: new Map(), classes: new Map(), functions: new Map(), consts: new Map(), exprs: new Map(), drizzle: new Map(), enums: new Map(), inline: [], test: /\.(spec|test|e2e-spec)\.[cm]?ts$/.test(path) || /(^|\/)(test|tests|__tests__|__mocks__)\//.test(path) };
  if (file.test) file.lines = text.split("\n");
  let pending: Deco[] = [];
  // Declarations are read at the top level; any other block is skipped whole (at the end of the loop).
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (isId(t, "import") && !isP(tokens[i + 1], "(")) {
      const end = tokens.findIndex((x, k) => k > i && (x.kind === "str" || isP(x, ";")));
      const from = tokens[end];
      if (from?.kind === "str") {
        for (let k = i + 1; k < end; k++) {
          if (!isId(tokens[k]) || ["type", "from", "as", "import"].includes(tokens[k]!.value)) continue;
          if (isId(tokens[k + 1], "as") && isId(tokens[k + 2])) {
            file.imports.set(tokens[k + 2]!.value, { module: from.value, name: tokens[k]!.value === "*" ? "*" : tokens[k]!.value });
            k += 2;
          } else file.imports.set(tokens[k]!.value, { module: from.value, name: isP(tokens[k - 1], "{") || isP(tokens[k - 1], ",") ? tokens[k]!.value : "default" });
        }
        i = end;
      }
      continue;
    }
    if (isP(t, "@") && isId(tokens[i + 1])) {
      const { deco, next } = decorator(tokens, i);
      pending.push(deco);
      i = next - 1;
      continue;
    }
    if (isId(t, "enum") && isId(tokens[i + 1]) && isP(tokens[i + 2], "{")) {
      const end = close(tokens, i + 2);
      if (end < 0) break;
      const members = new Map<string, string>();
      for (const [a, b] of argsOf(tokens, i + 2)) if (b - a === 3 && (isId(tokens[a]) || tokens[a]!.kind === "str") && isP(tokens[a + 1], "=") && tokens[a + 2]!.kind === "str") members.set(tokens[a]!.value, tokens[a + 2]!.value);
      file.enums.set(tokens[i + 1]!.value, members);
      i = end;
      pending = [];
      continue;
    }
    if (isId(t, "class") || (isId(t, "interface") && isId(tokens[i + 1]))) {
      const kind = t.value === "class" ? "class" : "interface";
      const name = isId(tokens[i + 1]) && !["extends", "implements"].includes(tokens[i + 1]!.value) ? tokens[i + 1]!.value : "default";
      const abstract = isId(tokens[i - 1], "abstract");
      let j = i + 1;
      const ext: string[] = [];
      const impl: string[] = [];
      let list: string[] | undefined;
      while (j < tokens.length && !isP(tokens[j], "{")) {
        if (isId(tokens[j], "extends")) list = ext;
        else if (isId(tokens[j], "implements")) list = impl;
        else if (isP(tokens[j], "<")) {
          j = skipAngles(tokens, j);
          continue;
        } else if (list && isId(tokens[j]) && !isP(tokens[j - 1], ".")) list.push(tokens[j]!.value);
        j++;
      }
      const end = close(tokens, j);
      if (end < 0) break;
      const cls: Cls = { name, path, kind, abstract: abstract || kind === "interface", extends: ext, implements: impl, decorators: pending, fields: new Map(), methods: new Map() };
      pending = [];
      readMembers(file, cls, j, end);
      file.classes.set(name, cls);
      i = end;
      continue;
    }
    if (isId(t, "function") && isId(tokens[i + 1])) {
      const name = tokens[i + 1]!.value;
      const open = tokens.findIndex((x, k) => k > i && isP(x, "("));
      const body = bodyAfter(tokens, close(tokens, open) + 1);
      if (body >= 0) {
        const fn = makeFn(file, name, undefined, startOf(tokens, i), body, pending);
        typedNames(tokens, open, body, fn.locals);
        fn.params = paramsOf(tokens, open);
        file.functions.set(name, fn);
        i = fn.close;
      }
      pending = [];
      continue;
    }
    if ((isId(t, "const") || isId(t, "let")) && isId(tokens[i + 1])) {
      const name = tokens[i + 1]!.value;
      let j = i + 2;
      if (isP(tokens[j], ":")) while (j < tokens.length && !isP(tokens[j], "=") && !isP(tokens[j], ";")) j++;
      if (isP(tokens[j], "=")) {
        const v = tokens[j + 1];
        if (v?.kind === "str" && (isP(tokens[j + 2], ";") || tokens[j + 2]?.line !== v.line)) file.consts.set(name, v.value);
        file.exprs.set(name, { start: j + 1, end: statementEnd(tokens, j + 1) });
        if (isId(v) && DRIZZLE_TABLE.test(v!.value) && isP(tokens[j + 2], "(") && tokens[j + 3]?.kind === "str") file.drizzle.set(name, tokens[j + 3]!.value);
        // const f = (async) (...) => { ... } / function (...) { ... }
        let k = j + 1;
        if (isId(tokens[k], "async")) k++;
        if (isId(tokens[k], "function")) k++;
        if (isP(tokens[k], "(")) {
          const pc = close(tokens, k);
          let b = pc + 1;
          if (isP(tokens[b], ":")) b = bodyAfter(tokens, b) - 1;
          if (isP(tokens[b], "=>")) b++;
          if (isP(tokens[b], "{")) {
            const fn = makeFn(file, name, undefined, startOf(tokens, i), b, pending);
            typedNames(tokens, k, b, fn.locals);
            fn.params = paramsOf(tokens, k);
            file.functions.set(name, fn);
            i = fn.close;
          }
        }
      }
      pending = [];
      continue;
    }
    if (t.kind === "p" && OPEN[t.value]) {
      const end = close(tokens, i);
      if (end > i) i = end;
      pending = [];
    }
  }
  return file;
}

/** The end (exclusive) of a statement starting at `from`: its `;`, or the next declaration at depth 0 on a new line. */
function statementEnd(tokens: Token[], from: number): number {
  for (let k = from; k < tokens.length; k++) {
    const t = tokens[k]!;
    if (t.kind === "p" && OPEN[t.value]) {
      const e = close(tokens, k);
      if (e < 0) return tokens.length;
      k = e;
      continue;
    }
    if (isP(t, ";") || (t.kind === "p" && (t.value === ")" || t.value === "]" || t.value === "}"))) return k;
    const prev = tokens[k - 1]!;
    if (k > from && t.line > prev.line && t.kind === "id" && STATEMENT.has(t.value) && !(prev.kind === "p" && /^(\.|\?\.|=|\(|,|=>|\?|:|\|\||&&|\?\?|\+|-|\*|\/)$/.test(prev.value))) return k;
  }
  return tokens.length;
}

/** The line a declaration starts on, counting the `export`/`async` before it. */
function startOf(tokens: Token[], i: number): number {
  let j = i;
  while (j > 0 && isId(tokens[j - 1]) && MODIFIERS.has(tokens[j - 1]!.value) && tokens[j - 1]!.line >= tokens[i]!.line - 1) j--;
  return tokens[j]!.line;
}

/** After a parameter list: skips a return type annotation and returns the body's `{`, or -1 for none (`;`). */
function bodyAfter(tokens: Token[], i: number): number {
  let j = i;
  if (isP(tokens[j], ":")) {
    j++;
    for (; j < tokens.length; j++) {
      const t = tokens[j]!;
      if (isP(t, "<")) {
        j = skipAngles(tokens, j) - 1;
        continue;
      }
      if (isP(t, "{")) {
        const prev = tokens[j - 1]!;
        if (isP(prev, ":") || isP(prev, "|") || isP(prev, "&") || isP(prev, ",") || isP(prev, "=>") || isP(prev, "(")) {
          j = close(tokens, j);
          continue;
        }
        return j;
      }
      if (isP(t, "(") || isP(t, "[")) {
        j = close(tokens, j);
        continue;
      }
      if (isP(t, ";") || isP(t, "=>")) return isP(t, "=>") && isP(tokens[j + 1], "{") ? j + 1 : -1;
    }
    return -1;
  }
  if (isP(tokens[j], "=>")) j++;
  return isP(tokens[j], "{") ? j : -1;
}

function makeFn(file: File, name: string, cls: string | undefined, startLine: number, open: number, decorators: Deco[]): Fn {
  const end = close(file.tokens, open);
  const symbol = `${file.path}:${cls ? `${cls}.` : ""}${name}`;
  const fn: Fn = { symbol, name, path: file.path, startLine: decorators.length ? Math.min(startLine, ...decorators.map((d) => d.line)) : startLine, endLine: file.tokens[end]!.line, open, close: end, decorators, locals: new Map(), ...(cls ? { cls } : {}) };
  typedNames(file.tokens, open, end, fn.locals);
  return fn;
}

function readMembers(file: File, cls: Cls, open: number, end: number): void {
  const tokens = file.tokens;
  let pending: Deco[] = [];
  for (let i = open + 1; i < end; i++) {
    if (isP(tokens[i], ";") || isP(tokens[i], ",")) continue;
    if (isP(tokens[i], "@") && isId(tokens[i + 1])) {
      const { deco, next } = decorator(tokens, i);
      pending.push(deco);
      i = next - 1;
      continue;
    }
    const first = i;
    let j = i;
    while (isId(tokens[j]) && MODIFIERS.has(tokens[j]!.value) && (isId(tokens[j + 1]) || tokens[j + 1]?.kind === "str" || isP(tokens[j + 1], "[") || isP(tokens[j + 1], "*"))) j++;
    if (isP(tokens[j], "*")) j++;
    const nameToken = tokens[j];
    if (!nameToken) break;
    let name: string;
    if (isP(nameToken, "[")) {
      const e = close(tokens, j);
      name = "[computed]";
      j = e + 1;
    } else {
      name = nameToken.value;
      j++;
    }
    if (isP(tokens[j], "?") || isP(tokens[j], "!")) j++;
    if (isP(tokens[j], "<")) j = skipAngles(tokens, j);
    if (isP(tokens[j], "(")) {
      const pc = close(tokens, j);
      if (name === "constructor") {
        for (let k = j + 1; k < pc; k++) {
          // `private readonly x: Type` declares a field; decorators (@Inject(...)) before it are skipped.
          if (isP(tokens[k], "@")) {
            k = decorator(tokens, k).next - 1;
            continue;
          }
          if (isId(tokens[k]) && MODIFIERS.has(tokens[k]!.value) && isId(tokens[k + 1])) {
            let m = k;
            while (isId(tokens[m]) && MODIFIERS.has(tokens[m]!.value)) m++;
            if (isId(tokens[m]) && isP(tokens[m + 1], ":")) {
              const type = typeName(tokens, m + 2);
              if (type) cls.fields.set(tokens[m]!.value, type);
            }
          }
        }
      }
      const body = bodyAfter(tokens, pc + 1);
      if (body >= 0) {
        const fn = makeFn(file, name, cls.name, startOf(tokens, first), body, pending);
        typedNames(tokens, j, body, fn.locals);
        fn.params = paramsOf(tokens, j);
        if (!cls.methods.get(name)) cls.methods.set(name, fn);
        i = fn.close;
      } else {
        if (!cls.methods.has(name)) cls.methods.set(name, null);
        let k = pc + 1;
        while (k < end && !isP(tokens[k], ";") && tokens[k]!.line === tokens[pc]!.line) k++;
        i = isP(tokens[k], ";") ? k : k - 1;
      }
      pending = [];
      continue;
    }
    // A property: a type, an initializer (an arrow function counts as a method), or neither.
    if (isP(tokens[j], ":")) {
      const type = typeName(tokens, j + 1);
      if (type) cls.fields.set(name, type);
      while (j < end && !isP(tokens[j], "=") && !isP(tokens[j], ";") && !(tokens[j]!.line > nameToken.line && depthZeroMember(tokens, j))) {
        if (isP(tokens[j], "<")) {
          j = skipAngles(tokens, j);
          continue;
        }
        if (tokens[j]!.kind === "p" && OPEN[tokens[j]!.value]) j = close(tokens, j);
        j++;
      }
    }
    if (isP(tokens[j], "=")) {
      let k = j + 1;
      if (isId(tokens[k], "async")) k++;
      if (isP(tokens[k], "(") || isId(tokens[k], "function")) {
        if (isId(tokens[k], "function")) k++;
        const pc = close(tokens, k);
        const body = bodyAfter(tokens, pc + 1);
        if (body >= 0) {
          const fn = makeFn(file, name, cls.name, startOf(tokens, first), body, pending);
          cls.methods.set(name, fn);
          i = fn.close;
          pending = [];
          continue;
        }
      }
      // Skip the initializer to the end of the member.
      for (k = j + 1; k < end; k++) {
        if (isP(tokens[k], ";")) break;
        if (tokens[k]!.kind === "p" && OPEN[tokens[k]!.value]) {
          k = close(tokens, k);
          continue;
        }
        if (tokens[k]!.line > tokens[j]!.line && depthZeroMember(tokens, k)) {
          k--;
          break;
        }
      }
      i = k;
    } else i = isP(tokens[j], ";") ? j : j - 1;
    pending = [];
  }
}

/** Whether a token can start a class member (used to end a member written without a semicolon). */
function depthZeroMember(tokens: Token[], j: number): boolean {
  const t = tokens[j]!;
  return isP(t, "@") || (t.kind === "id" && (MODIFIERS.has(t.value) || isP(tokens[j + 1], "(") || isP(tokens[j + 1], ":") || isP(tokens[j + 1], "=")));
}

/** Ranges of nested functions (arrow functions and function expressions) in a body: a call there runs only if they do. */
function nestedSpans(tokens: Token[], open: number, end: number): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  for (let i = open + 1; i < end; i++) {
    if (isP(tokens[i], "=>")) {
      if (isP(tokens[i + 1], "{")) spans.push([i, close(tokens, i + 1)]);
      else {
        let k = i + 1;
        for (; k < end; k++) {
          const t = tokens[k]!;
          if (t.kind === "p" && OPEN[t.value]) k = close(tokens, k);
          else if (isP(t, ",") || isP(t, ")") || isP(t, ";") || isP(t, "]") || isP(t, "}")) break;
        }
        spans.push([i, k]);
      }
    } else if (isId(tokens[i], "function")) {
      const p = tokens.findIndex((x, k) => k > i && isP(x, "("));
      const b = bodyAfter(tokens, close(tokens, p) + 1);
      if (b > 0) spans.push([i, close(tokens, b)]);
    }
  }
  return spans;
}

// ---- expression shapes (tRPC chains, inline functions, object literals) ------------------------------------------

interface Step {
  name: string;
  at: number;
  line: number;
  /** The call's parentheses: `(` and `)` token indices. */
  args?: [number, number];
}

/** A member chain `a.b<T>(…)[0].c(…)` filling exactly `[s, e)`; undefined for any other expression. */
function parseChain(t: Token[], s: number, e: number): Step[] | undefined {
  const steps: Step[] = [];
  let k = s;
  while (k < e) {
    if (steps.length) {
      if (!(isP(t[k], ".") || isP(t[k], "?."))) return undefined;
      k++;
    }
    if (!isId(t[k]) || k >= e) return undefined;
    const step: Step = { name: t[k]!.value, at: k, line: t[k]!.line };
    k++;
    if (isP(t[k], "<")) {
      const after = skipAngles(t, k);
      if (isP(t[after], "(")) k = after;
    }
    if (isP(t[k], "(") && k < e) {
      const c = close(t, k);
      if (c < 0 || c >= e) return undefined;
      step.args = [k, c];
      k = c + 1;
    }
    while (k < e && (isP(t[k], "[") || isP(t[k], "!"))) k = isP(t[k], "!") ? k + 1 : close(t, k) + 1;
    steps.push(step);
  }
  return steps.length ? steps : undefined;
}

interface InlineShape {
  start: number;
  params: [number, number];
  /** The body's `{`, or the `=>` of an expression body. */
  body: number;
  /** The body's `}`, or the end (exclusive) of an expression body. */
  end: number;
  named?: string;
}

/** A function expression or arrow function filling exactly `[s, e)`. */
function inlineFunction(t: Token[], s: number, e: number): InlineShape | undefined {
  let k = s;
  if (isId(t[k], "async")) k++;
  if (isId(t[k], "function")) {
    k++;
    if (isP(t[k], "*")) k++;
    const named = isId(t[k]) ? t[k]!.value : undefined;
    if (named) k++;
    if (isP(t[k], "<")) k = skipAngles(t, k);
    if (!isP(t[k], "(")) return undefined;
    const pc = close(t, k);
    const b = bodyAfter(t, pc + 1);
    if (b < 0) return undefined;
    const c = close(t, b);
    if (c !== e - 1) return undefined;
    return { start: s, params: [k, pc], body: b, end: c, ...(named ? { named } : {}) };
  }
  if (isP(t[k], "<")) k = skipAngles(t, k);
  let params: [number, number];
  if (isP(t[k], "(")) {
    const pc = close(t, k);
    if (pc < 0) return undefined;
    params = [k, pc];
    k = pc + 1;
  } else if (isId(t[k]) && isP(t[k + 1], "=>")) {
    params = [k, k];
    k++;
  } else return undefined;
  if (isP(t[k], ":"))
    while (k < e && !isP(t[k], "=>")) {
      if (isP(t[k], "<")) {
        k = skipAngles(t, k);
        continue;
      }
      if (t[k]!.kind === "p" && OPEN[t[k]!.value]) k = close(t, k);
      k++;
    }
  if (!isP(t[k], "=>") || k >= e - 1) return undefined;
  if (isP(t[k + 1], "{") && close(t, k + 1) === e - 1) return { start: s, params, body: k + 1, end: e - 1 };
  return { start: s, params, body: k, end: e };
}

/** The keys of an object literal at `open` (`key: v`, `"key": v`, shorthand `key`), each with its value's range; spreads are skipped. */
function objectEntries(t: Token[], open: number): Array<{ key: string; line: number; s: number; e: number }> {
  const end = close(t, open);
  const out: Array<{ key: string; line: number; s: number; e: number }> = [];
  for (let k = open + 1; k < end; k++) {
    const from = k;
    let stop = k;
    for (; stop < end && !isP(t[stop], ","); stop++) if (t[stop]!.kind === "p" && OPEN[t[stop]!.value]) stop = close(t, stop);
    const key = t[from]!;
    if ((key.kind === "id" || key.kind === "str") && isP(t[from + 1], ":")) out.push({ key: key.value, line: key.line, s: from + 2, e: stop });
    else if (key.kind === "id" && stop === from + 1) out.push({ key: key.value, line: key.line, s: from, e: from + 1 });
    else if (key.kind === "id" && isP(t[from + 1], "(")) {
      /* a method: not a procedure or a mount */
    }
    k = stop;
  }
  return out;
}

/** The expression of a function's first `return` at the body's own level: `[start, end)`. */
function returnExpr(t: Token[], fn: { open: number; close: number }): [number, number] | undefined {
  if (!isP(t[fn.open], "{")) return [fn.open + 1, fn.close];
  for (let k = fn.open + 1; k < fn.close; k++) {
    if (t[k]!.kind === "p" && OPEN[t[k]!.value]) {
      k = close(t, k);
      continue;
    }
    if (isId(t[k], "return")) return [k + 1, statementEnd(t, k + 1)];
  }
  return undefined;
}

/** Source text of `[s, e)` on one line, for labels. */
function render(t: Token[], s: number, e: number, max = 120): string {
  let out = "";
  for (let k = s; k < e; k++) {
    const x = t[k]!;
    const text = x.kind === "str" ? JSON.stringify(x.value) : x.kind === "tpl" ? `\`${x.value}\`` : x.value;
    if (out && /[\w$]$/.test(out) && /^[\w$"]/.test(text)) out += " ";
    out += text;
    if (out.length > max) return `${out.slice(0, max)}…`;
  }
  return out;
}

function resolveModule(from: string, module: string, files: Map<string, File>, packages: Map<string, string>): string | undefined {
  let base: string | undefined;
  let alternate: string | undefined;
  if (module.startsWith(".")) {
    const parts = from.split("/").slice(0, -1);
    for (const seg of module.split("/")) {
      if (seg === "." || seg === "") continue;
      if (seg === "..") parts.pop();
      else parts.push(seg);
    }
    base = parts.join("/");
  } else {
    const pkg = [...packages.keys()].filter((name) => module === name || module.startsWith(`${name}/`)).sort((a, b) => b.length - a.length)[0];
    if (!pkg) return undefined;
    const dir = packages.get(pkg)!;
    base = `${dir ? `${dir}/` : ""}${module === pkg ? "src/index" : `src/${module.slice(pkg.length + 1)}`}`;
    // A package without src/ (its sources at its root, as in Karakeep's workspace packages).
    alternate = `${dir ? `${dir}/` : ""}${module === pkg ? "index" : module.slice(pkg.length + 1)}`;
  }
  for (const c of [`${base}.ts`, `${base}/index.ts`, base.replace(/\.js$/, ".ts")]) if (files.has(c)) return c;
  if (alternate) for (const c of [`${alternate}.ts`, `${alternate}/index.ts`, alternate.replace(/\.js$/, ".ts")]) if (files.has(c)) return c;
  return undefined;
}

/**
 * `overlay`: files read as if they were in the repository at these paths (an AppWorks probe the plan will add to the
 * clone), replacing a file of the same path. They are part of the program's digest.
 */
export function analyzeTypeScript(root: string, options: { include?: (path: string) => boolean; overlay?: Record<string, string> } = {}): TsProgram {
  const walk = walkRepository(root);
  const files = new Map<string, File>();
  const skipped: Array<{ path: string; reason: string }> = [];
  const packages = new Map<string, string>();
  for (const f of walk.files) {
    if (/(^|\/)package\.json$/.test(f.path)) {
      try {
        const name = (JSON.parse(readRepositoryFile(root, f.path)) as { name?: string }).name;
        if (name) packages.set(name, f.path.replace(/\/?package\.json$/, ""));
      } catch {
        /* not ours to judge */
      }
    }
    if (!/\.[cm]?ts$/.test(f.path) || /\.d\.[cm]?ts$/.test(f.path) || (options.include && !options.include(f.path))) continue;
    try {
      files.set(f.path, readFile(f.path, readRepositoryFile(root, f.path)));
    } catch (error) {
      skipped.push({ path: f.path, reason: (error as Error).message });
    }
  }
  for (const [path, text] of Object.entries(options.overlay ?? {}).sort(([a], [b]) => (a < b ? -1 : 1))) files.set(path, readFile(path, text));
  // Re-exports (`export * from './x'`, `export { A } from './x'`) are followed when resolving an imported name.
  const reexports = new Map<string, string[]>();
  for (const file of files.values()) {
    const t = file.tokens;
    for (let i = 0; i < t.length; i++) {
      if (!isId(t[i], "export")) continue;
      const end = t.findIndex((x, k) => k > i && (isP(x, ";") || x.line > t[i]!.line + 20));
      const from = t.slice(i, end < 0 ? undefined : end).findIndex((x) => isId(x, "from"));
      if (from < 0) continue;
      const mod = t[i + from + 1];
      if (mod?.kind !== "str") continue;
      const target = resolveModule(file.path, mod.value, files, packages);
      if (target) reexports.set(file.path, [...(reexports.get(file.path) ?? []), target]);
    }
  }
  const classesByName = new Map<string, Cls[]>();
  const functionNames = new Set<string>();
  for (const f of files.values()) {
    for (const c of f.classes.values()) {
      classesByName.set(c.name, [...(classesByName.get(c.name) ?? []), c]);
      for (const [m, fn] of c.methods) if (fn) functionNames.add(m);
    }
    for (const fn of f.functions.values()) functionNames.add(fn.name);
  }
  const declaredIn = (path: string, name: string, seen = new Set<string>()): { cls?: Cls; fn?: Fn; value?: string } | undefined => {
    if (seen.has(path)) return undefined;
    seen.add(path);
    const f = files.get(path);
    if (!f) return undefined;
    if (f.classes.has(name)) return { cls: f.classes.get(name)! };
    if (f.functions.has(name)) return { fn: f.functions.get(name)! };
    if (f.consts.has(name)) return { value: f.consts.get(name)! };
    const imp = f.imports.get(name);
    if (imp) {
      const target = resolveModule(path, imp.module, files, packages);
      if (target) return declaredIn(target, imp.name, seen);
    }
    for (const r of reexports.get(path) ?? []) {
      const found = declaredIn(r, name, seen);
      if (found) return found;
    }
    return undefined;
  };
  const lookup = (file: File, name: string) => declaredIn(file.path, name) ?? (classesByName.get(name)?.length === 1 ? { cls: classesByName.get(name)![0]! } : undefined);
  const classOf = (file: File, name: string): Cls | undefined => lookup(file, name)?.cls;

  /** The class a method is found on, walking `extends`. */
  const method = (cls: Cls, name: string, seen = new Set<Cls>()): { owner: Cls; fn: Fn | null } | undefined => {
    if (seen.has(cls)) return undefined;
    seen.add(cls);
    if (cls.methods.has(name)) return { owner: cls, fn: cls.methods.get(name)! };
    const file = files.get(cls.path)!;
    for (const e of cls.extends) {
      const parent = classOf(file, e);
      if (parent) {
        const found = method(parent, name, seen);
        if (found) return found;
      }
    }
    return undefined;
  };
  /**
   * The class a static call `C.m(…)` returns: every `return` of m (bare `return`, `null` and `undefined` aside) is
   * `[await] new X(…)` or another such static call, and all name the same class. Anything else, or none: unknown.
   */
  const factoryClass = (file: File, call: string, depth = 0): Cls | undefined => {
    const [owner, name] = call.split(".") as [string, string];
    const c = classOf(file, owner);
    const fn = c ? method(c, name)?.fn : undefined;
    if (!c || !fn || depth > 3) return undefined;
    const home = files.get(fn.path)!;
    const t = home.tokens;
    const found = new Set<Cls>();
    for (let k = fn.open + 1; k < fn.close; k++) {
      if (!isId(t[k], "return") || (fn.skip ?? []).some(([a, b]) => k > a && k < b)) continue;
      let i = k + 1;
      if (isP(t[i], ";") || isP(t[i], "}") || isId(t[i], "null") || isId(t[i], "undefined")) continue;
      if (isId(t[i], "await")) i++;
      let got: Cls | undefined;
      if (isId(t[i], "new") && isId(t[i + 1]) && isP(t[i + 2], "(")) got = classOf(home, t[i + 1]!.value);
      else if (isId(t[i]) && isP(t[i + 1], ".") && isId(t[i + 2]) && isP(t[i + 3], "(")) got = factoryClass(home, `${t[i]!.value === "this" ? c.name : t[i]!.value}.${t[i + 2]!.value}`, depth + 1);
      if (!got) return undefined;
      found.add(got);
    }
    return found.size === 1 ? [...found][0] : undefined;
  };
  const implementers = (cls: Cls): Cls[] => {
    const out: Cls[] = [];
    for (const list of classesByName.values())
      for (const c of list) {
        if (c === cls || c.kind !== "class") continue;
        const file = files.get(c.path)!;
        if ([...c.implements, ...c.extends].some((n) => classOf(file, n) === cls)) out.push(c, ...implementers(c));
      }
    return [...new Set(out)];
  };
  /** Targets of calling `name` on a value of class `cls`: the method, or each implementation behind an interface or abstract method. */
  const targets = (cls: Cls, name: string): { via: "direct" | "interface"; symbols: string[] } | undefined => {
    const found = method(cls, name);
    if (found?.fn && !(cls.kind === "interface")) {
      const overriding = implementers(cls).map((c) => c.methods.get(name)).filter((f): f is Fn => !!f);
      if (cls.abstract && overriding.length) return { via: "interface", symbols: [found.fn.symbol, ...overriding.map((f) => f.symbol)] };
      return { via: "direct", symbols: [found.fn.symbol] };
    }
    const impl = implementers(cls).map((c) => method(c, name)?.fn).filter((f): f is Fn => !!f);
    return impl.length ? { via: "interface", symbols: [...new Set(impl.map((f) => f.symbol))] } : undefined;
  };

  // ---- tRPC: routers, procedures, middleware chains, what middlewares put on the context ---------------------------
  /** A declaration followed through imports and re-exports: `pick` says what to take from the file that has `name`. */
  const follow = <T>(path: string, name: string, pick: (f: File, name: string) => T | undefined, seen = new Set<string>()): T | undefined => {
    if (seen.has(path)) return undefined;
    seen.add(path);
    const f = files.get(path);
    if (!f) return undefined;
    const found = pick(f, name);
    if (found !== undefined) return found;
    if (f.classes.has(name) || f.functions.has(name) || f.exprs.has(name)) return undefined;
    const imp = f.imports.get(name);
    if (imp) {
      const target = resolveModule(path, imp.module, files, packages);
      return target ? follow(target, imp.name, pick, seen) : undefined;
    }
    for (const r of reexports.get(path) ?? []) {
      const hit = follow(r, name, pick, seen);
      if (hit !== undefined) return hit;
    }
    return undefined;
  };
  const exprOf = (file: File, name: string) => follow(file.path, name, (f, n) => (f.exprs.has(n) ? { file: f, name: n, ...f.exprs.get(n)! } : undefined));
  const drizzleByName = new Map<string, Set<string>>();
  for (const f of files.values()) for (const [n, table] of f.drizzle) drizzleByName.set(n, new Set([...(drizzleByName.get(n) ?? []), table]));
  /** The Drizzle table a name stands for in a file: a table const of the program, imported or declared there. */
  const drizzleTable = (file: File, name: string) => follow(file.path, name, (f, n) => f.drizzle.get(n));
  const fileOf = (fn: Fn) => files.get(fn.path)!;
  /** The string a name or enum member stands for in a file (`FieldNameNote.id` → `id`, `TableNote` → `note`). */
  const resolveName = (file: File, expression: string): string | undefined => {
    const m = /^([A-Za-z_$][\w$]*)(?:\.([A-Za-z_$][\w$]*))?$/.exec(expression);
    if (!m) return undefined;
    if (m[2]) return follow(file.path, m[1]!, (f, n) => f.enums.get(n)?.get(m[2]!));
    return follow(file.path, m[1]!, (f, n) => f.consts.get(n));
  };

  const inlineAt = new Map<string, Fn>();
  const namesIn = new Map<string, Set<string>>();
  /** An inline function as a function of its own, named by where it is (`highlightsAppRouter.delete`). */
  const synth = (file: File, shape: InlineShape, name: string): Fn => {
    const key = `${file.path}#${shape.start}`;
    const had = inlineAt.get(key);
    if (had) return had;
    const t = file.tokens;
    const names = namesIn.get(file.path) ?? new Set([...file.functions.keys()]);
    namesIn.set(file.path, names);
    const unique = names.has(name) ? `${name}@L${t[shape.start]!.line}` : name;
    names.add(unique);
    const block = isP(t[shape.body], "{");
    const fn: Fn = { symbol: `${file.path}:${unique}`, name: unique, path: file.path, startLine: t[shape.start]!.line, endLine: t[block ? shape.end : shape.end - 1]!.line, open: shape.body, close: shape.end, decorators: [], locals: new Map(), span: [shape.start, block ? shape.end : shape.end - 1] };
    typedNames(t, shape.params[0], shape.body, fn.locals);
    fn.params = isP(t[shape.params[0]], "(") ? paramsOf(t, shape.params[0]) : isId(t[shape.params[0]]) ? [{ name: t[shape.params[0]]!.value, decorators: [] }] : [];
    typedNames(t, shape.body, shape.end, fn.locals);
    file.inline.push(fn);
    inlineAt.set(key, fn);
    return fn;
  };
  const trimComma = (t: Token[], s: number, e: number) => (e > s && isP(t[e - 1], ",") ? e - 1 : e);

  type Middleware = { name: string; fn?: Fn; factory?: string };
  /**
   * The middleware an expression passed to `.use(…)` is: an inline function; a function of the program; a const holding
   * `….create(fn)` / `t.middleware(fn)`; or a call of a program function (a factory) whose `return` is one of these.
   */
  const middlewareOf = (file: File, s: number, e0: number, owner: string, n: number, hint?: string, depth = 0): Middleware => {
    const t = file.tokens;
    const e = trimComma(t, s, e0);
    const label = render(t, s, e, 80);
    if (depth > 8) return { name: label };
    const shape = inlineFunction(t, s, e);
    if (shape) {
      const fn = synth(file, shape, hint ?? (shape.named ? `${owner}.${shape.named}` : n ? `${owner}.use#${n}` : `${owner}.returned`));
      return { name: hint ?? fn.name.replace(/@L\d+$/, ""), fn };
    }
    if (e - s === 1 && isId(t[s])) {
      const name = t[s]!.value;
      const d = lookup(file, name);
      if (d?.fn) return { name, fn: d.fn };
      const x = exprOf(file, name);
      if (x) return { ...middlewareOf(x.file, x.start, x.end, x.name, 1, x.name, depth + 1), name };
      return { name };
    }
    const steps = parseChain(t, s, e);
    const last = steps?.at(-1);
    if (steps && last?.args) {
      const [a, c] = last.args;
      if (last.name === "create" || last.name === "middleware") {
        const inner = inlineFunction(t, a + 1, trimComma(t, a + 1, c));
        if (inner) {
          const fn = synth(file, inner, hint ?? (n ? `${owner}.use#${n}` : `${owner}.returned`));
          return { name: hint ?? fn.name.replace(/@L\d+$/, ""), fn };
        }
      }
      if (steps.length === 1) {
        const d = lookup(file, last.name)?.fn;
        if (d) {
          const name = `${last.name}(${a + 1 < c ? "…" : ""})`;
          const r = returnExpr(fileOf(d).tokens, d);
          const inner = r ? middlewareOf(fileOf(d), r[0], r[1], d.name, 0, undefined, depth + 1) : undefined;
          return { name, fn: inner?.fn ?? d, factory: d.symbol };
        }
      }
    }
    return { name: label };
  };

  type Chain = { base: string; requirements: TsProcedure["requirements"]; middleware: Array<Middleware & { path: string; line: number }>; input: TsProcedure["input"] };
  const CHAIN_METHODS = new Set(["use", "input", "output", "meta", "query", "mutation", "subscription", "concat", "unstable_concat"]);
  const zodFields = (file: File, s: number, e: number, depth = 0): string[] | undefined => {
    const t = file.tokens;
    if (e - s === 1 && isId(t[s]) && depth < 4) {
      const x = exprOf(file, t[s]!.value);
      return x ? zodFields(x.file, x.start, x.end, depth + 1) : undefined;
    }
    const steps = parseChain(t, s, e);
    const obj = steps?.[1];
    if (!steps || steps[0]!.name !== "z" || obj?.name !== "object" || !obj.args || !isP(t[obj.args[0] + 1], "{")) return undefined;
    if (steps.slice(2).some((x) => !["strict", "passthrough", "strip", "readonly", "describe"].includes(x.name))) return undefined;
    return objectEntries(t, obj.args[0] + 1).map((x) => x.key);
  };
  const chainCache = new Map<string, Chain>();
  /** A procedure's chain `[s, e)`, the terminal `.query(…)`/`.mutation(…)` excluded, followed back to its base. */
  const chainOf = (file: File, s: number, e: number, owner: string, depth = 0): Chain => {
    const key = `${file.path}#${s}#${e}`;
    const cached = chainCache.get(key);
    if (cached) return cached;
    const t = file.tokens;
    const out: Chain = { base: render(t, s, e, 80), requirements: [], middleware: [], input: [] };
    chainCache.set(key, out);
    const steps = parseChain(t, s, e);
    if (!steps || depth > 12) return out;
    let i = 0;
    const first = steps[0]!;
    if (!first.args && (steps.length === 1 || CHAIN_METHODS.has(steps[1]!.name))) {
      const x = exprOf(file, first.name);
      if (x) Object.assign(out, structuredCopy(chainOf(x.file, x.start, x.end, x.name, depth + 1)));
      else out.base = first.name;
      i = 1;
    } else if (!first.args) {
      while (i < steps.length && !CHAIN_METHODS.has(steps[i]!.name) && !steps[i]!.args) i++;
      out.base = steps.slice(0, i).map((x) => x.name).join(".");
    } else {
      const d = lookup(file, first.name)?.fn;
      const r = d ? returnExpr(fileOf(d).tokens, d) : undefined;
      if (d && r) Object.assign(out, structuredCopy(chainOf(fileOf(d), r[0], r[1], d.name, depth + 1)));
      else out.base = render(t, first.at, first.args[1] + 1, 80);
      out.requirements.push({ text: render(t, first.at, first.args[1] + 1, 120), path: file.path, line: first.line });
      i = 1;
    }
    let uses = 0;
    for (const step of steps.slice(i)) {
      if (!step.args) continue;
      const [a, c] = step.args;
      if (step.name === "use") out.middleware.push({ ...middlewareOf(file, a + 1, c, owner, ++uses), path: file.path, line: step.line });
      else if (step.name === "input") {
        const e2 = trimComma(t, a + 1, c);
        const fields = zodFields(file, a + 1, e2);
        out.input.push({ schema: render(t, a + 1, e2, 120), path: file.path, line: step.line, ...(fields ? { fields } : {}) });
      }
    }
    return out;
  };
  const structuredCopy = (c: Chain): Chain => ({ base: c.base, requirements: [...c.requirements], middleware: [...c.middleware], input: [...c.input] });

  // Routers: `const x = router({ … })` (or `t.router`, `createTRPCRouter`), keyed `<path>:<name>`.
  type Router = { file: File; name: string; line: number; entries: Array<{ key: string; line: number; s: number; e: number }> };
  const routers = new Map<string, Router>();
  for (const file of files.values()) {
    if (file.test) continue;
    for (const [name, x] of file.exprs) {
      const steps = parseChain(file.tokens, x.start, x.end);
      const last = steps?.at(-1);
      if (!steps || steps.length > 2 || !last?.args || !/^(router|createTRPCRouter|createRouter)$/.test(last.name) || !isP(file.tokens[last.args[0] + 1], "{")) continue;
      if (close(file.tokens, last.args[0] + 1) !== trimComma(file.tokens, last.args[0] + 1, last.args[1]) - 1) continue;
      routers.set(`${file.path}:${name}`, { file, name, line: file.tokens[x.start]!.line, entries: objectEntries(file.tokens, last.args[0] + 1) });
    }
  }
  const mountOf = (r: Router, entry: Router["entries"][number]) => {
    if (entry.e - entry.s !== 1 || !isId(r.file.tokens[entry.s])) return undefined;
    const x = exprOf(r.file, r.file.tokens[entry.s]!.value);
    return x ? routers.get(`${x.file.path}:${x.name}`) : undefined;
  };
  const mounted = new Set<Router>();
  for (const r of routers.values()) for (const entry of r.entries) {
    const child = mountOf(r, entry);
    if (child && child !== r) mounted.add(child);
  }
  const roots = [...routers.values()].filter((r) => !mounted.has(r));
  const procedures: TsProcedure[] = [];
  const handlerChains: Array<{ proc: TsProcedure; chain: Chain; handler?: Fn }> = [];
  const visit = (r: Router, prefix: string[], seen: Set<Router>) => {
    if (seen.has(r)) return;
    const inner = new Set([...seen, r]);
    const t = r.file.tokens;
    for (const entry of r.entries) {
      const child = mountOf(r, entry);
      if (child) {
        visit(child, [...prefix, entry.key], inner);
        continue;
      }
      const steps = parseChain(t, entry.s, entry.e);
      const last = steps?.at(-1);
      if (!steps || steps.length < 2 || !last?.args || !/^(query|mutation|subscription)$/.test(last.name)) continue;
      const owner = `${r.name}.${entry.key}`;
      const [a, c] = last.args;
      const e = trimComma(t, a + 1, c);
      const shape = inlineFunction(t, a + 1, e);
      const handler = shape ? synth(r.file, shape, owner) : e - a === 2 && isId(t[a + 1]) ? lookup(r.file, t[a + 1]!.value)?.fn : undefined;
      const chain = chainOf(r.file, entry.s, last.at - 1, owner);
      const reads = new Set<string>();
      if (handler) {
        const ht = fileOf(handler).tokens;
        for (let k = handler.open; k < handler.close; k++) if (isId(ht[k], "input") && (isP(ht[k + 1], ".") || isP(ht[k + 1], "?.")) && isId(ht[k + 2]) && !isP(ht[k - 1], ".")) reads.add(ht[k + 2]!.value);
      }
      const proc: TsProcedure = { id: [...prefix, entry.key].join("."), type: last.name as TsProcedure["type"], path: r.file.path, line: entry.line, router: `${r.file.path}:${r.name}`, ...(handler ? { handler: handler.symbol } : {}), base: chain.base, requirements: chain.requirements, middleware: chain.middleware.map((m) => ({ name: m.name, path: m.path, line: m.line, ...(m.fn ? { target: m.fn.symbol } : {}), ...(m.factory ? { factory: m.factory } : {}) })), input: chain.input, inputReads: [...reads].sort(), ctx: [] };
      procedures.push(proc);
      handlerChains.push({ proc, chain, ...(handler ? { handler } : {}) });
    }
  };
  for (const r of roots.sort((a, b) => (a.file.path + a.name < b.file.path + b.name ? -1 : 1))) visit(r, roots.filter((x) => x.entries.length).length > 1 ? [r.name] : [], new Set());
  // What each middleware puts on the context (`opts.next({ ctx: { member: new Class(…), record } })`), and so the class a
  // `ctx.member.method()` call reaches in the middlewares after it and in the handler.
  const ctxSets = (fn: Fn): Array<{ member: string; cls?: Cls }> => {
    const t = fileOf(fn).tokens;
    const out: Array<{ member: string; cls?: Cls }> = [];
    for (let k = fn.open; k < fn.close; k++) {
      if (!(isId(t[k], "next") && isP(t[k + 1], "(") && isP(t[k + 2], "{"))) continue;
      const ctx = objectEntries(t, k + 2).find((x) => x.key === "ctx");
      if (!ctx || !isP(t[ctx.s], "{")) continue;
      for (const m of objectEntries(t, ctx.s)) {
        const cls = isId(t[m.s], "new") && isId(t[m.s + 1]) ? classOf(fileOf(fn), t[m.s + 1]!.value) : undefined;
        out.push({ member: m.key, ...(cls ? { cls } : {}) });
      }
    }
    return out;
  };
  const middlewares = new Set<Fn>(handlerChains.flatMap((h) => h.chain.middleware.flatMap((m) => (m.fn ? [m.fn] : []))));
  const ctxOf = new Map<Fn, Map<string, Cls>>();
  const addCtx = (fn: Fn, members: Map<string, Cls>) => {
    const m = ctxOf.get(fn) ?? new Map<string, Cls>();
    for (const [k, v] of members) if (!m.has(k)) m.set(k, v);
    ctxOf.set(fn, m);
  };
  for (const { proc, chain, handler } of handlerChains) {
    const current = new Map<string, Cls>();
    for (const mw of chain.middleware) {
      if (!mw.fn) continue;
      addCtx(mw.fn, current);
      for (const set of ctxSets(mw.fn)) {
        if (set.cls) current.set(set.member, set.cls);
        else current.delete(set.member);
        if (!proc.ctx.some((x) => x.member === set.member && x.setBy === mw.fn!.symbol)) proc.ctx.push({ member: set.member, ...(set.cls ? { class: set.cls.name } : {}), setBy: mw.fn.symbol });
      }
    }
    if (handler) addCtx(handler, current);
  }
  // Inline functions inside another function are their own: the enclosing function's scans skip them.
  for (const f of files.values()) {
    if (!f.inline.length) continue;
    const enclosing = [...[...f.classes.values()].flatMap((c) => [...c.methods.values()].filter((m): m is Fn => !!m)), ...f.functions.values(), ...f.inline];
    for (const fn of enclosing)
      for (const child of f.inline) if (child !== fn && fn.open < child.span![0] && child.span![1] <= fn.close) (fn.skip ??= []).push(child.span!);
  }

  const functions: TsProgram["functions"] = [];
  const resolved: TsProgram["resolved"] = [];
  const unresolved: UnresolvedCallSite[] = [];
  const tables: TsTableAccess[] = [];
  const tableNames: Record<string, string> = {};
  const all: Fn[] = [];
  for (const f of files.values()) {
    for (const c of f.classes.values()) for (const fn of c.methods.values()) if (fn) all.push(fn);
    for (const fn of f.functions.values()) all.push(fn);
    all.push(...f.inline);
  }
  for (const fn of all) {
    const file = files.get(fn.path)!;
    if (!file.test) functions.push({ symbol: fn.symbol, path: fn.path, startLine: fn.startLine, endLine: fn.endLine, name: fn.name, ...(fn.cls ? { class: fn.cls } : {}), ...(fn.params ? { params: fn.params } : {}) });
  }
  for (const fn of all) {
    const file = files.get(fn.path)!;
    if (file.test) continue;
    const t = file.tokens;
    const cls = fn.cls ? file.classes.get(fn.cls) : undefined;
    const spans = nestedSpans(t, fn.open, fn.close);
    const nested = (k: number) => spans.some(([a, b]) => a < k && k < b);
    const own = (k: number) => !fn.skip?.some(([a, b]) => a <= k && k <= b);
    const ctx = ctxOf.get(fn);
    const seen = new Set<string>();
    for (let k = fn.open + 1; k < fn.close; k++) {
      // A keyword is a call only as a member name (`this.service.delete(…)`).
      if (!isP(t[k], "(") || !isId(t[k - 1]) || (KEYWORDS.has(t[k - 1]!.value) && !isP(t[k - 2], ".") && !isP(t[k - 2], "?.")) || isId(t[k - 2], "function") || isId(t[k - 2], "new") || !own(k)) continue;
      const parts = [t[k - 1]!.value];
      let j = k - 1;
      while ((isP(t[j - 1], ".") || isP(t[j - 1], "?.")) && isId(t[j - 2])) {
        parts.unshift(t[j - 2]!.value);
        j -= 2;
      }
      const complex = isP(t[j - 1], ".") || isP(t[j - 1], "?.");
      const callee = parts.join(".");
      const name = parts.at(-1)!;
      const line = t[k]!.line;
      // A keyword method on a call's result (`knex(T).where(…).delete()`) is a query builder's, as before.
      if (KEYWORDS.has(name) && complex) continue;
      // A Drizzle query (`db.delete(table)`): the table access is read below; it is no call into the program.
      if (/^(insert|update|delete|from)$/.test(name) && isId(t[k + 1]) && (isP(t[k + 2], ")") || isP(t[k + 2], ",")) && drizzleByName.size && drizzleTable(file, t[k + 1]!.value) !== undefined) continue;
      let hit: { via: "direct" | "interface"; symbols: string[] } | undefined;
      // tRPC: `ctx.member.m()` (or `opts.ctx.member.m()`) where a middleware before this function set `member: new Class(…)`.
      const ci = parts[0] === "ctx" ? 0 : parts[1] === "ctx" ? 1 : -1;
      const service = ctx && !complex && ci >= 0 && parts.length === ci + 3 ? ctx.get(parts[ci + 1]!) : undefined;
      if (service) hit = targets(service, name);
      else if (!complex && parts[0] === "this" && cls) {
        if (parts.length === 2) hit = targets(cls, name);
        else if (parts.length === 3) {
          let type: string | undefined;
          for (let c: Cls | undefined = cls; c && !type; c = c.extends.map((e) => classOf(files.get(c!.path)!, e)).find(Boolean)) type = c.fields.get(parts[1]!);
          const typed = type ? classOf(file, type) : undefined;
          if (typed) hit = targets(typed, name);
          else if (type && !functionNames.has(name)) continue; // a field of a type outside the program
        }
      } else if (!complex && parts.length === 1) {
        if (fn.locals.has(name)) {
          /* a parameter or local: a function value */
        } else {
          const d = lookup(file, name);
          if (d?.fn) hit = { via: "direct", symbols: [d.fn.symbol] };
        }
      } else if (!complex && parts.length === 2) {
        const local = fn.locals.get(parts[0]!);
        const c = local?.startsWith(FACTORY) ? factoryClass(file, local.slice(FACTORY.length)) : local ? classOf(file, local) : fn.locals.has(parts[0]!) ? undefined : classOf(file, parts[0]!);
        if (c) hit = targets(c, name);
        else if (local && !functionNames.has(name)) continue;
      }
      if (hit) {
        const key = `${line}\0${hit.symbols.join(",")}`;
        if (seen.has(key)) continue;
        seen.add(key);
        resolved.push({ path: fn.path, line, caller: fn.symbol, callee, targets: hit.symbols, via: hit.via, nested: nested(k), args: argsOf(t, k).map(([a, b]) => textOf(t, a, b)) });
      } else if (functionNames.has(name) && !(name === "next" && parts.length === 2 && middlewares.has(fn))) {
        // (`opts.next()` in a tRPC middleware is tRPC's continuation to the next middleware or the handler.)
        const key = `u${line}\0${callee}`;
        if (seen.has(key)) continue;
        seen.add(key);
        unresolved.push({ path: fn.path, line, caller: fn.symbol, callee });
      }
    }
    // Tables: a string constant (or string) passed to a call whose result is queried.
    for (let k = fn.open + 1; k < fn.close; k++) {
      if (!isP(t[k], "(") || !isId(t[k - 1]) || !own(k)) continue;
      const end = close(t, k);
      // One argument, with or without a trailing comma (`knex(\n  TableNote,\n)` as formatters write it).
      if (end !== k + 2 && !(end === k + 3 && isP(t[k + 2], ","))) continue;
      const arg = t[k + 1]!;
      let table: string | undefined;
      let named = arg.value;
      if (arg.kind === "str" && /^[a-z_][a-z0-9_]*$/i.test(arg.value)) table = arg.value;
      else if (arg.kind === "id") {
        const d = lookup(file, arg.value);
        if (d?.value && /^[a-z_][a-z0-9_]*$/i.test(d.value)) table = d.value;
        named = arg.value;
      }
      if (!table) continue;
      const chain = chainFrom(t, end + 1, fn.close).calls;
      const methods = chain.map((c) => c.name);
      // A query: the chain starts with a query method and has one that only a query builder has (not `update`, which a hash has too).
      if (!methods.length || !QUERY.test(methods[0]!) || !methods.some((m) => QUERY_ONLY.test(m))) continue;
      const operation = methods.some((m) => WRITES.test(m)) ? "write" : methods.some((m) => READS.test(m) || /^where|^orWhere|^andWhere|^join/.test(m)) ? "read" : "unknown";
      const shape = knexShape(t, chain, { resolve: (e) => resolveName(file, e) }, chainUse(t, k - 1));
      const tx = transactionOf(t, chainStart(t, k - 1), fn.open, fn.close, (fn.params ?? []).map((p) => p.name));
      if (tx) shape.transaction = tx;
      tables.push({ symbol: fn.symbol, path: fn.path, line: arg.line, table, name: named, operation, methods, shape });
      tableNames[named] = table;
    }
    // Drizzle: `.insert(t)`, `.update(t)`, `.delete(t)` write; `.from(t)`, a join on `t`, `.query.t.findFirst|findMany()`
    // read; `t` a table const of the program (`sqliteTable("name", …)`), on any receiver (`db`, `ctx.db`, `tx`, `this.db`).
    if (drizzleByName.size) {
      const chainAfter = (from: number) => {
        const out: string[] = [];
        for (let m = from; m < fn.close; m++) {
          if ((isP(t[m], ".") || isP(t[m], "?.")) && isId(t[m + 1]) && isP(t[m + 2], "(")) {
            out.push(t[m + 1]!.value);
            m = close(t, m + 2);
            continue;
          }
          break;
        }
        return out;
      };
      for (let k = fn.open + 1; k < fn.close; k++) {
        if (!(isP(t[k], ".") || isP(t[k], "?.")) || !isId(t[k + 1]) || !own(k)) continue;
        const m = t[k + 1]!.value;
        let name: string | undefined;
        let table: string | undefined;
        let methods: string[] = [];
        let operation: TsTableAccess["operation"] = "read";
        let shape: QueryShape | undefined;
        const dnames = { table: (n: string) => drizzleTable(file, n) };
        if (/^(insert|update|delete|from|join|innerJoin|leftJoin|rightJoin|fullJoin|crossJoin)$/.test(m) && isP(t[k + 2], "(") && isId(t[k + 3]) && (isP(t[k + 4], ")") || (isP(t[k + 4], ",") && /join$/i.test(m)))) {
          name = t[k + 3]!.value;
          table = drizzleTable(file, name);
          methods = [m, ...chainAfter(close(t, k + 2) + 1)];
          operation = /^(insert|update|delete)$/.test(m) ? "write" : "read";
          // The filter belongs to the table the query starts from (`from`, or the one written to), not to a joined one.
          if (!/join$/i.test(m)) {
            shape = drizzleShape(t, chainFrom(t, close(t, k + 2) + 1, fn.close).calls, dnames, chainUse(t, k));
            const tx = transactionOf(t, chainStart(t, k), fn.open, fn.close, (fn.params ?? []).map((p) => p.name));
            if (tx) shape.transaction = tx;
          }
        } else if (m === "query" && isP(t[k + 2], ".") && isId(t[k + 3]) && isP(t[k + 4], ".") && /^(findFirst|findMany)$/.test(t[k + 5]?.value ?? "") && isP(t[k + 6], "(")) {
          // The relational query API names the table by its key in the schema: the const's name.
          name = t[k + 3]!.value;
          const named = drizzleByName.get(name);
          table = drizzleTable(file, name) ?? (named?.size === 1 ? [...named][0] : undefined);
          methods = [t[k + 5]!.value];
          if (table) shape = drizzleQueryOptions(t, k + 6, table, dnames);
        }
        if (!table || !name) continue;
        const line = t[k + 1]!.line;
        if (tables.some((x) => x.symbol === fn.symbol && x.line === line && x.table === table && x.operation === operation)) continue;
        tables.push({ symbol: fn.symbol, path: fn.path, line, table, name, operation, methods, ...(shape ? { shape } : {}) });
        tableNames[name] = table;
      }
    }
  }

  // Routes and their mount prefixes: RouterModule.register([{ path, module }]) and @Module({ controllers: [...] }).
  const moduleOfController = new Map<Cls, Cls>();
  const prefixOfModule = new Map<Cls, string>();
  const globalGuards: Array<{ cls: Cls; line: number; path: string; name: string }> = [];
  const constValue = (file: File, tokens: Token[]): string | undefined => {
    if (tokens.length === 1 && tokens[0]!.kind === "str") return tokens[0]!.value;
    if (tokens.length === 1 && isId(tokens[0])) return lookup(file, tokens[0]!.value)?.value;
    return undefined;
  };
  const objectField = (tokens: Token[], from: number, to: number, key: string): Token[] | undefined => {
    for (let i = from; i < to; i++) {
      if (!isId(tokens[i], key) || !isP(tokens[i + 1], ":")) continue;
      let k = i + 2;
      const out: Token[] = [];
      for (; k < to && !isP(tokens[k], ","); k++) {
        if (tokens[k]!.kind === "p" && OPEN[tokens[k]!.value]) {
          const e = close(tokens, k);
          out.push(...tokens.slice(k, e + 1));
          k = e;
          continue;
        }
        out.push(tokens[k]!);
      }
      return out;
    }
    return undefined;
  };
  for (const file of files.values()) {
    if (file.test) continue;
    for (const c of file.classes.values()) {
      const mod = c.decorators.find((d) => d.name === "Module");
      if (!mod) continue;
      const controllers = objectField(mod.args, 0, mod.args.length, "controllers");
      for (const tok of controllers ?? []) if (isId(tok)) {
        const ctl = classOf(file, tok.value);
        if (ctl) moduleOfController.set(ctl, c);
      }
      // { provide: APP_GUARD, useClass: X }
      const a = mod.args;
      for (let i = 0; i < a.length; i++) {
        if (!isId(a[i], "provide") || !isId(a[i + 2], "APP_GUARD")) continue;
        const end = a.findIndex((x, k) => k > i && isP(x, "}"));
        const use = objectField(a, i, end < 0 ? a.length : end, "useClass");
        const g = use?.length === 1 && isId(use[0]) ? classOf(file, use[0]!.value) : undefined;
        if (g) globalGuards.push({ cls: g, line: a[i]!.line, path: file.path, name: g.name });
      }
    }
    const t = file.tokens;
    for (let i = 0; i < t.length; i++) {
      if (!(isId(t[i], "RouterModule") && isP(t[i + 1], ".") && isId(t[i + 2], "register") && isP(t[i + 3], "("))) continue;
      let list = t.slice(i + 4, close(t, i + 3));
      if (list.length === 1 && isId(list[0])) {
        const name = list[0]!.value;
        const at = t.findIndex((x, k) => isId(x, name) && (isId(t[k - 1], "const") || isId(t[k - 1], "let")));
        const eq = t.findIndex((x, k) => k > at && isP(x, "="));
        if (at >= 0 && isP(t[eq + 1], "[")) list = t.slice(eq + 2, close(t, eq + 1));
      }
      for (let k = 0; k < list.length; k++) {
        if (!isP(list[k], "{")) continue;
        const e = close(list, k);
        const path = objectField(list, k + 1, e, "path");
        const module = objectField(list, k + 1, e, "module");
        const prefix = path ? constValue(file, path) : undefined;
        const m = module?.length === 1 && isId(module[0]) ? classOf(file, module[0]!.value) : undefined;
        if (prefix !== undefined && m) prefixOfModule.set(m, prefix);
        k = e;
      }
    }
  }
  // A module imported by a mounted module inherits its prefix (RouterModule applies to the module's own controllers; HedgeDoc's API modules declare them directly).
  const ROUTE = new Set(["Get", "Post", "Put", "Patch", "Delete", "Head", "Options", "All"]);
  const routes: TsRoute[] = [];
  const guards: TsGuard[] = [];
  const handlerSites = (fn: Fn, file: File, d: Deco, scope: "method" | "class", kind: "guard" | "interceptor") => {
    for (const a of d.args) {
      if (!isId(a)) continue;
      const g = classOf(file, a.value);
      const target = g ? method(g, kind === "guard" ? "canActivate" : "intercept")?.fn : undefined;
      guards.push({ symbol: fn.symbol, path: file.path, line: d.line, scope, decorator: d.name, argument: a.value, ...(target ? { target: target.symbol } : {}) });
      if (target) resolved.push({ path: file.path, line: d.line, caller: fn.symbol, callee: `@${d.name}(${a.value})`, targets: [target.symbol], via: "interface", nested: false });
    }
  };
  for (const file of files.values()) {
    if (file.test) continue;
    for (const c of file.classes.values()) {
      const ctl = c.decorators.find((d) => d.name === "Controller");
      if (!ctl) continue;
      const base = constValue(file, ctl.args) ?? "";
      const module = moduleOfController.get(c);
      const prefix = module ? (prefixOfModule.get(module) ?? "") : "";
      for (const fn of c.methods.values()) {
        if (!fn) continue;
        const r = fn.decorators.find((d) => ROUTE.has(d.name));
        if (!r) continue;
        const sub = constValue(file, r.args) ?? "";
        const join = (...p: string[]) => `/${p.flatMap((x) => x.split("/")).filter(Boolean).join("/")}`;
        routes.push({ symbol: fn.symbol, method: r.name.toUpperCase(), path: join(prefix, base, sub), prefix });
        for (const d of c.decorators) {
          if (d.name === "UseGuards") handlerSites(fn, file, d, "class", "guard");
          else if (d.name === "UseInterceptors") handlerSites(fn, file, d, "class", "interceptor");
        }
        for (const d of fn.decorators) {
          if (d.name === "UseGuards") handlerSites(fn, file, d, "method", "guard");
          else if (d.name === "UseInterceptors") handlerSites(fn, file, d, "method", "interceptor");
          else if (/permission|role|public|auth|scope|polic/i.test(d.name))
            guards.push({ symbol: fn.symbol, path: file.path, line: d.line, scope: "method", decorator: d.name, argument: d.args.map((x) => x.value).join("") });
        }
        for (const g of globalGuards) {
          const target = method(g.cls, "canActivate")?.fn;
          guards.push({ symbol: fn.symbol, path: g.path, line: g.line, scope: "global", decorator: "APP_GUARD", argument: g.name, ...(target ? { target: target.symbol } : {}) });
          if (target) resolved.push({ path: g.path, line: g.line, caller: fn.symbol, callee: `APP_GUARD ${g.name}`, targets: [target.symbol], via: "interface", nested: false });
        }
      }
    }
  }

  // tRPC middlewares run before the handler: each is a call from the handler (dispatch: tRPC makes it), and a guard.
  for (const p of procedures) {
    if (!p.handler) continue;
    for (const r of p.requirements) guards.push({ symbol: p.handler, path: r.path, line: r.line, scope: "method", decorator: "trpc.procedure", argument: r.text });
    for (const m of p.middleware) {
      guards.push({ symbol: p.handler, path: m.path, line: m.line, scope: "method", decorator: "trpc.use", argument: m.name, ...(m.target ? { target: m.target } : {}) });
      if (m.target && !resolved.some((x) => x.caller === p.handler && x.line === m.line && x.path === m.path && x.targets[0] === m.target))
        resolved.push({ path: m.path, line: m.line, caller: p.handler, callee: `.use(${m.name})`, targets: [m.target], via: "interface", nested: false });
    }
  }

  // Tests: it()/test() blocks (vitest's `test<Context>(…)` too); the handlers they call (through a variable typed as the
  // controller, or a tRPC caller: `caller.router.procedure(…)`, directly or through a local alias), and the routes they request.
  const tests: TsTest[] = [];
  const procedureByPath = new Map<string, string[]>();
  for (const p of procedures) if (p.handler) {
    const key = roots.filter((x) => x.entries.length).length > 1 ? p.id.split(".").slice(1).join(".") : p.id;
    procedureByPath.set(key, [...new Set([...(procedureByPath.get(key) ?? []), p.handler])]);
  }
  /** `const x = a.b[0].c;` in `[from, to)`: x -> the member path, indices dropped. */
  const aliasesIn = (t: Token[], from: number, to: number) => {
    const out = new Map<string, string[]>();
    for (let k = from; k < to; k++) {
      if (!(isId(t[k], "const") || isId(t[k], "let")) || !isId(t[k + 1]) || !isP(t[k + 2], "=")) continue;
      const steps = parseChain(t, k + 3, statementEnd(t, k + 3));
      if (steps && !steps.some((x) => x.args)) out.set(t[k + 1]!.value, steps.map((x) => x.name));
    }
    return out;
  };
  /** The member path a call at `(` (index k) is made on, aliases expanded: `api.delete(` -> apiCallers.highlights.delete. */
  const callPath = (t: Token[], k: number, aliases: Map<string, string[]>): string[] => {
    const parts: string[] = [];
    let j = k - 1;
    while (isId(t[j])) {
      parts.unshift(t[j]!.value);
      if (!(isP(t[j - 1], ".") || isP(t[j - 1], "?."))) break;
      // Before the dot: the previous member, after any `!` and index (`apiCallers[0].highlights`).
      let p = j - 2;
      if (isP(t[p], "!")) p--;
      while (isP(t[p], "]")) {
        let depth = 0;
        for (; p >= 0; p--) {
          if (isP(t[p], "]")) depth++;
          else if (isP(t[p], "[") && --depth === 0) break;
        }
        p--;
      }
      j = p;
    }
    for (let n = 0; n < 5 && aliases.has(parts[0]!); n++) parts.splice(0, 1, ...aliases.get(parts[0]!)!);
    return parts;
  };
  const routeRegex = routes.map((r) => ({ r, re: new RegExp(`^${r.path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\/:[^/]+/g, "/[^/]+")}/?$`) }));
  for (const file of files.values()) {
    if (!file.test) continue;
    const t = file.tokens;
    const types = new Map<string, string>();
    typedNames(t, 0, t.length, types);
    const fileAliases = procedureByPath.size ? aliasesIn(t, 0, t.length) : new Map<string, string[]>();
    const walkBlock = (from: number, to: number, names: string[], literal = true) => {
      for (let i = from; i < to; i++) {
        if (!(isId(t[i]) && ["describe", "it", "test"].includes(t[i]!.value)) || isP(t[i - 1], ".")) continue;
        // vitest: `test<Context>("name", …)`.
        const o = isP(t[i + 1], "<") ? skipAngles(t, i + 1) : i + 1;
        if (!isP(t[o], "(")) continue;
        const end = close(t, o);
        if (end < 0) continue;
        const label = t[o + 1]?.kind === "str" || t[o + 1]?.kind === "tpl" ? t[o + 1]!.value : isId(t[o + 1]) ? t[o + 1]!.value : "?";
        const isLiteral = literal && (t[o + 1]?.kind === "str" || t[o + 1]?.kind === "tpl");
        if (t[i]!.value === "describe") walkBlock(o + 1, end, [...names, label], isLiteral);
        else {
          const calls: TsTest["calls"] = [];
          const requests: TsTest["requests"] = [];
          const expects: TsTest["expects"] = [];
          const aliases = procedureByPath.size ? new Map([...fileAliases, ...aliasesIn(t, o + 1, end)]) : fileAliases;
          for (let k = o + 1; k < end; k++) {
            if (isId(t[k], "expect") && isP(t[k + 1], "(")) {
              const line = t[k]!.line;
              const status = isP(t[k - 1], ".") && t[k + 2]?.kind === "num" && isP(t[k + 3], ")") ? Number(t[k + 2]!.value) : undefined;
              const seen = expects.find((e) => e.line === line);
              if (!seen) expects.push({ line, text: (file.lines?.[line - 1] ?? "").trim().slice(0, 240), ...(status !== undefined ? { status } : {}) });
              else if (status !== undefined && seen.status === undefined) seen.status = status;
            }
            if (!isP(t[k], "(") || !isId(t[k - 1])) continue;
            const name = t[k - 1]!.value;
            if (isP(t[k - 2], ".") && isId(t[k - 3])) {
              const c = types.get(t[k - 3]!.value);
              const cls = c ? classOf(file, c) : undefined;
              const target = cls ? method(cls, name)?.fn : undefined;
              if (target && routes.some((r) => r.symbol === target.symbol)) calls.push({ symbol: target.symbol, line: t[k]!.line });
            }
            if (procedureByPath.size && isP(t[k - 2], ".")) {
              // A tRPC caller: the longest key path the call's member path ends with, on a caller-like root.
              const path = callPath(t, k, aliases);
              if (path.length >= 3 && /caller|api|trpc|client/i.test(path[0]!))
                for (let n = 1; n <= path.length - 2; n++) {
                  const handlers = procedureByPath.get(path.slice(n).join("."));
                  if (!handlers) continue;
                  for (const h of handlers) if (!calls.some((c) => c.symbol === h && c.line === t[k]!.line)) calls.push({ symbol: h, line: t[k]!.line });
                  break;
                }
            }
            if (["get", "post", "put", "patch", "delete"].includes(name) && (isP(t[k - 2], ".") || isP(t[k - 2], "?."))) {
              const a = t[k + 1];
              let url: string | undefined;
              if (a?.kind === "str") url = a.value;
              else if (a?.kind === "tpl") url = (a.quasis ?? [a.value]).map((q, n) => `${q}${n < (a.exprs?.length ?? 0) ? (constValue(file, tokenize(a.exprs![n]!)) ?? "{}") : ""}`).join("");
              if (url === undefined || !url.startsWith("/")) continue;
              const plain = url.split("?")[0]!;
              const symbols = routeRegex.filter(({ r, re }) => r.method === name.toUpperCase() && re.test(plain.replace(/\{\}/g, "x"))).map(({ r }) => r.symbol);
              requests.push({ method: name.toUpperCase(), url, line: t[k]!.line, symbols });
            }
          }
          tests.push({ path: file.path, name: [...names, label].join(" > "), literal: isLiteral, line: t[i]!.line, endLine: t[end]!.line, calls, requests, expects });
        }
        i = end;
      }
    };
    walkBlock(0, t.length, []);
  }

  const limitations = [
    "Calls are resolved by declared types, imports and class names, with no type checker; a local assigned `new C(…)` is a C, and one assigned a static call `C.m(…)` is the class every `return` of m constructs (directly or through another such call). Calls through other locals without a type annotation, call results, `any`, generics and DI tokens are unresolved; a call by a name no program function has is not counted at all.",
    "Interface and abstract calls dispatch to every implementing or extending class of the program.",
    "Guards and interceptors are read from @UseGuards/@UseInterceptors on the controller and the method, and from APP_GUARD providers; APP_INTERCEPTOR, middleware, pipes and param decorators (createParamDecorator) are not traced.",
    "A table is a string constant or string passed to a call that is then queried with a Knex-style method chain; raw SQL, query builders built across statements, and ORMs are not read.",
    "Route prefixes are read from RouterModule.register for modules that declare the controller directly; other mounting (setGlobalPrefix, versioning) is not read.",
    "Tests are it()/test() blocks (with or without vitest's type argument): a test covers an operation when it calls the handler through a variable typed as the controller, requests the route's path (string or template whose expressions are module constants), or calls a tRPC procedure by its key path on a caller (a member path whose root is named like a caller or api, through `const` aliases).",
    "tRPC: procedures are `key: <chain>.query|mutation|subscription(handler)` entries of `router({…})` consts, mounted by key from the root routers (routers no other router mounts); `mergeRouters`, routers built in functions and procedures held in other consts are not read. A middleware is an inline function, a program function, a const holding `….create(fn)`/`t.middleware(fn)`, or a factory call whose `return` is one; what a middleware does (authenticate, rate-limit, trace) is not judged: each is recorded as a guard. `ctx.member.m()` resolves only through `member: new Class(…)` set by an earlier middleware of the same procedure.",
    "Drizzle: a table is a `sqliteTable`/`pgTable`/`mysqlTable` const of the program passed as the only argument of `.insert/.update/.delete/.from` (or first of a join), or the key in `.query.<key>.findFirst|findMany`; raw `sql` templates, `db.run`, aliased tables and tables passed through variables are not read.",
  ];
  const body = { format: TS_PROGRAM_FORMAT, analyzer: TS_PROGRAM_ANALYZER, files: { analyzed: files.size, skipped }, functions, resolved, unresolved, tables, tableNames, guards, routes, procedures, tests, limitations };
  const sorted = JSON.stringify(body);
  return { ...body, digest: `sha256:${createHash("sha256").update(sorted).digest("hex")}` };
}
