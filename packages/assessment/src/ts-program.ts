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
 * (`.select`, `.where`, `.insert`, `.delete`, ...) is a table the function reads or writes, at that line.
 */
import { createHash } from "node:crypto";
import { tokenize, type Token } from "./js.js";
import { readRepositoryFile, walkRepository } from "./files.js";
import type { DeclaredFunction, ResolvedCallSite, UnresolvedCallSite } from "./analyze.js";

export const TS_PROGRAM_FORMAT = "appworks.ts-program/1" as const;
export const TS_PROGRAM_ANALYZER = "appworks-ts-program@2" as const;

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

export interface TsProgram {
  format: typeof TS_PROGRAM_FORMAT;
  analyzer: typeof TS_PROGRAM_ANALYZER;
  files: { analyzed: number; skipped: Array<{ path: string; reason: string }> };
  functions: Array<DeclaredFunction & { name: string; class?: string }>;
  resolved: Array<ResolvedCallSite & { nested: boolean }>;
  unresolved: UnresolvedCallSite[];
  tables: TsTableAccess[];
  /** Module-level string constants that name a table somewhere: name -> table. */
  tableNames: Record<string, string>;
  guards: TsGuard[];
  routes: TsRoute[];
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
    if (!isId(tokens[i]) || !isP(tokens[i + 1], ":")) continue;
    const before = tokens[i - 1];
    if (!(isP(before, "(") || isP(before, ",") || isId(before, "let") || isId(before, "const") || isId(before, "var") || (before?.kind === "id" && MODIFIERS.has(before.value)) || isP(before, ")"))) continue;
    const type = typeName(tokens, i + 2);
    if (type) into.set(tokens[i]!.value, type);
  }
}

/** Reads one file's declarations. */
function readFile(path: string, text: string): File {
  const tokens = tokenize(text);
  const file: File = { path, tokens, imports: new Map(), classes: new Map(), functions: new Map(), consts: new Map(), test: /\.(spec|test|e2e-spec)\.[cm]?ts$/.test(path) || /(^|\/)(test|tests|__tests__|__mocks__)\//.test(path) };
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

function resolveModule(from: string, module: string, files: Map<string, File>, packages: Map<string, string>): string | undefined {
  let base: string | undefined;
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
  }
  for (const c of [`${base}.ts`, `${base}/index.ts`, base.replace(/\.js$/, ".ts")]) if (files.has(c)) return c;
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

  const functions: TsProgram["functions"] = [];
  const resolved: TsProgram["resolved"] = [];
  const unresolved: UnresolvedCallSite[] = [];
  const tables: TsTableAccess[] = [];
  const tableNames: Record<string, string> = {};
  const all: Fn[] = [];
  for (const f of files.values()) {
    for (const c of f.classes.values()) for (const fn of c.methods.values()) if (fn) all.push(fn);
    for (const fn of f.functions.values()) all.push(fn);
  }
  for (const fn of all) {
    const file = files.get(fn.path)!;
    if (!file.test) functions.push({ symbol: fn.symbol, path: fn.path, startLine: fn.startLine, endLine: fn.endLine, name: fn.name, ...(fn.cls ? { class: fn.cls } : {}) });
  }
  for (const fn of all) {
    const file = files.get(fn.path)!;
    if (file.test) continue;
    const t = file.tokens;
    const cls = fn.cls ? file.classes.get(fn.cls) : undefined;
    const spans = nestedSpans(t, fn.open, fn.close);
    const nested = (k: number) => spans.some(([a, b]) => a < k && k < b);
    const seen = new Set<string>();
    for (let k = fn.open + 1; k < fn.close; k++) {
      if (!isP(t[k], "(") || !isId(t[k - 1]) || KEYWORDS.has(t[k - 1]!.value) || isId(t[k - 2], "function") || isId(t[k - 2], "new")) continue;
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
      let hit: { via: "direct" | "interface"; symbols: string[] } | undefined;
      if (!complex && parts[0] === "this" && cls) {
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
        const c = local ? classOf(file, local) : fn.locals.has(parts[0]!) ? undefined : classOf(file, parts[0]!);
        if (c) hit = targets(c, name);
        else if (local && !functionNames.has(name)) continue;
      }
      if (hit) {
        const key = `${line}\0${hit.symbols.join(",")}`;
        if (seen.has(key)) continue;
        seen.add(key);
        resolved.push({ path: fn.path, line, caller: fn.symbol, callee, targets: hit.symbols, via: hit.via, nested: nested(k) });
      } else if (functionNames.has(name)) {
        const key = `u${line}\0${callee}`;
        if (seen.has(key)) continue;
        seen.add(key);
        unresolved.push({ path: fn.path, line, caller: fn.symbol, callee });
      }
    }
    // Tables: a string constant (or string) passed to a call whose result is queried.
    for (let k = fn.open + 1; k < fn.close; k++) {
      if (!isP(t[k], "(") || !isId(t[k - 1])) continue;
      const end = close(t, k);
      if (end !== k + 2) continue;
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
      const methods: string[] = [];
      for (let m = end + 1; m < fn.close; m++) {
        if ((isP(t[m], ".") || isP(t[m], "?.")) && isId(t[m + 1]) && isP(t[m + 2], "(")) {
          methods.push(t[m + 1]!.value);
          m = close(t, m + 2);
          continue;
        }
        break;
      }
      // A query: the chain starts with a query method and has one that only a query builder has (not `update`, which a hash has too).
      if (!methods.length || !QUERY.test(methods[0]!) || !methods.some((m) => QUERY_ONLY.test(m))) continue;
      const operation = methods.some((m) => WRITES.test(m)) ? "write" : methods.some((m) => READS.test(m) || /^where|^orWhere|^andWhere|^join/.test(m)) ? "read" : "unknown";
      tables.push({ symbol: fn.symbol, path: fn.path, line: arg.line, table, name: named, operation, methods });
      tableNames[named] = table;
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

  // Tests: it()/test() blocks; the handlers they call (through a variable typed as the controller) and the routes they request.
  const tests: TsTest[] = [];
  const routeRegex = routes.map((r) => ({ r, re: new RegExp(`^${r.path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\/:[^/]+/g, "/[^/]+")}/?$`) }));
  for (const file of files.values()) {
    if (!file.test) continue;
    const t = file.tokens;
    const types = new Map<string, string>();
    typedNames(t, 0, t.length, types);
    const walkBlock = (from: number, to: number, names: string[], literal = true) => {
      for (let i = from; i < to; i++) {
        if (!(isId(t[i]) && ["describe", "it", "test"].includes(t[i]!.value) && isP(t[i + 1], "(")) || isP(t[i - 1], ".")) continue;
        const end = close(t, i + 1);
        if (end < 0) continue;
        const label = t[i + 2]?.kind === "str" || t[i + 2]?.kind === "tpl" ? t[i + 2]!.value : isId(t[i + 2]) ? t[i + 2]!.value : "?";
        const isLiteral = literal && (t[i + 2]?.kind === "str" || t[i + 2]?.kind === "tpl");
        if (t[i]!.value === "describe") walkBlock(i + 2, end, [...names, label], isLiteral);
        else {
          const calls: TsTest["calls"] = [];
          const requests: TsTest["requests"] = [];
          const expects: TsTest["expects"] = [];
          for (let k = i + 2; k < end; k++) {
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
    "Calls are resolved by declared types, imports and class names, with no type checker: calls through locals without a type annotation, call results, `any`, generics and DI tokens are unresolved; a call by a name no program function has is not counted at all.",
    "Interface and abstract calls dispatch to every implementing or extending class of the program.",
    "Guards and interceptors are read from @UseGuards/@UseInterceptors on the controller and the method, and from APP_GUARD providers; APP_INTERCEPTOR, middleware, pipes and param decorators (createParamDecorator) are not traced.",
    "A table is a string constant or string passed to a call that is then queried with a Knex-style method chain; raw SQL, query builders built across statements, and ORMs are not read.",
    "Route prefixes are read from RouterModule.register for modules that declare the controller directly; other mounting (setGlobalPrefix, versioning) is not read.",
    "Tests are it()/test() blocks: a test covers an operation when it calls the handler through a variable typed as the controller, or requests the route's path (string or template whose expressions are module constants).",
  ];
  const body = { format: TS_PROGRAM_FORMAT, analyzer: TS_PROGRAM_ANALYZER, files: { analyzed: files.size, skipped }, functions, resolved, unresolved, tables, tableNames, guards, routes, tests, limitations };
  const sorted = JSON.stringify(body);
  return { ...body, digest: `sha256:${createHash("sha256").update(sorted).digest("hex")}` };
}
