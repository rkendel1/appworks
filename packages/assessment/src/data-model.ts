/**
 * The data model of a repository, read statically, and checked against the schema its SQL migrations actually produce:
 * `appworks.data-model/1` (spec/data-model-1.md).
 *
 * Declared schema, from three kinds of source:
 * - SQL DDL files in migration/schema directories (SQLite, Postgres, MySQL subset; `sql-ddl.ts`);
 * - Drizzle schema code (`sqliteTable` / `pgTable` / `mysqlTable` consts, their column builders and extras, and
 *   `relations()` declarations, which are ORM relationships and never database constraints);
 * - Knex migration code (`knex.schema.createTable/alterTable/...` in a migration's `up`), with table and column names
 *   resolved through string constants, enums and const objects of the file or of modules it imports.
 * Code is read with the token reader the route and program readers use (`js.ts`); it is never evaluated.
 *
 * Applied schema: a SQLite-dialect SQL migration set is applied, statement by statement, to an empty in-memory SQLite
 * (`node:sqlite`) and read back (`sqlite_master`, `pragma_table_xinfo`, `pragma_foreign_key_list`, `pragma_index_list`).
 * Postgres/MySQL SQL and code-defined migrations are not applied: their applied schema is unknown.
 *
 * Enforcement: SQLite connection sites of the application (Go `sql.Open("sqlite", dsn)`, better-sqlite3 / node:sqlite /
 * sqlite3 `new Database(...)`, Knex configs with a SQLite client) and the `foreign_keys` setting each makes, cited. A
 * library's compiled-in default is never assumed: a site that sets nothing is `not-set`.
 */
import { createHash } from "node:crypto";
import { digestOf } from "@appport/protocol";
import { tokenize, type Token } from "./js.js";
import { readRepositoryFile, repositoryRoot, walkRepository } from "./files.js";
import {
  applyDeclared,
  applyToSqlite,
  compareEntities,
  fieldOf,
  lexSql,
  newEntity,
  nodeSqlite,
  renameColumn,
  renameTable,
  splitStatements,
  type AppliedResult,
  type Cite,
  type CompareMode,
  type DefaultKind,
  type Failure,
  type MEntity,
  type MField,
  type MFk,
  type Model,
  type ModelNote,
  type Refusal,
  type SqlStatement,
  type StatementCounts,
} from "./sql-ddl.js";

export const DATA_MODEL_FORMAT = "appworks.data-model/1" as const;
export const DATA_MODEL_ANALYZER = "appworks-data-model@1" as const;

export type DeclaredBy = "sql" | "drizzle" | "knex";
export type Dialect = "sqlite" | "postgres" | "mysql" | "unknown";
export type Enforced = "database" | "not-enforced" | "unknown";

export interface DataModelSource {
  kind: DeclaredBy;
  path: string;
  sha256: string;
  /** The schema (migration set or schema module) the source belongs to. */
  schema: string;
  dialect: Dialect;
  /** Position in its schema's apply order (SQL and Knex migrations). */
  order?: number;
  role?: "baseline" | "migration" | "schema";
  statements?: StatementCounts;
}

export interface DataModelField {
  name: string;
  type: string;
  nullable: boolean;
  default?: { kind: DefaultKind; text: string };
  applicationDefault?: true;
  applicationOnUpdate?: true;
  generated?: "virtual" | "stored";
  autoIncrement?: true;
  enum?: string[];
  primaryKey?: true;
  unique?: true;
  declaredAt: Cite;
}

export interface DataModelEntity {
  schema: string;
  name: string;
  /** False when a Knex table name could not be resolved; `name` is then `?` followed by the expression. */
  nameResolved?: false;
  declaredBy: DeclaredBy[];
  declaredAt: Cite[];
  /** In column order. */
  fields: DataModelField[];
  primaryKey: { name?: string; columns: string[]; declaredAt: Cite } | null;
  uniques: Array<{ name?: string; columns: string[]; declaredAt: Cite }>;
  indexes: Array<{ name: string; columns: string[]; unique: boolean; where?: string; declaredAt: Cite }>;
  checks: Array<{ name?: string; text: string; column?: string; declaredAt: Cite }>;
  applied: { status: "matches" | "differs" | "unknown"; against?: string; differences?: string[]; reason?: string };
}

export interface DataModelReference {
  schema: string;
  from: { table: string; columns: string[] };
  to: { table: string; columns: string[] };
  /** The target columns were not written: the parent's primary key, as declared. */
  toPrimaryKey?: true;
  name?: string;
  onDelete?: string;
  onUpdate?: string;
  declaredBy: DeclaredBy;
  declaredAt: Cite;
  enforced: Enforced;
  enforcement: { basis: string; sites: Cite[] };
  /** Whether the applied schema has the same foreign key (unknown when nothing was applied). */
  applied: "present" | "absent" | "unknown";
}

export interface DataModelOrmRelation {
  schema: string;
  declaredBy: "orm-relation";
  from: string;
  name: string;
  kind: "one" | "many";
  to: string;
  fields?: string[];
  references?: string[];
  relationName?: string;
  declaredAt: Cite;
}

export interface DataModelConnection {
  path: string;
  line: number;
  engine: "sqlite";
  /** How the code opens it. */
  via: "go-sql-open" | "better-sqlite3" | "node-sqlite" | "sqlite3" | "knex-config";
  role: "application" | "in-memory" | "test";
  foreignKeys: "on" | "off" | "not-set";
  /** Where the setting is made, when it is. */
  setAt?: Cite & { scope: "dsn" | "function" | "config" | "file" };
  text: string;
}

export interface DataModelSchema {
  id: string;
  kind: DeclaredBy;
  dialect: Dialect;
  dialectBasis: string;
  sources: string[];
  applied: {
    status: "applied" | "not-applied";
    reason?: string;
    /** For a Drizzle schema: the SQL migration set it is compared with, and why. */
    against?: string;
    link?: string;
    sqlite?: string;
    executed?: number;
    skippedData?: number;
    refused?: number;
    failed?: number;
    /** Tables the applied schema has that the declared schema lacks. */
    onlyApplied?: string[];
  };
}

export interface DataModel {
  format: typeof DATA_MODEL_FORMAT;
  analyzer: typeof DATA_MODEL_ANALYZER;
  schemas: DataModelSchema[];
  sources: DataModelSource[];
  entities: DataModelEntity[];
  references: DataModelReference[];
  ormRelations: DataModelOrmRelation[];
  connections: DataModelConnection[];
  refused: Refusal[];
  failures: Failure[];
  unknowns: ModelNote[];
  excluded: Array<{ path: string; reason: string }>;
  limitations: string[];
  digest: string;
}

export interface DataModelOptions {
  /** Apply SQLite SQL migration sets to an in-memory database (default true). */
  apply?: boolean;
}

// ---------------------------------------------------------------------------------------------------------------------
// Token helpers (the token reader of js.ts)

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

type Range = [number, number];

/** Top-level comma-separated ranges inside the bracket at `open`. */
function items(tokens: Token[], open: number): Range[] {
  const end = close(tokens, open);
  if (end < 0) return [];
  return split(tokens, open + 1, end);
}

function split(tokens: Token[], a: number, b: number): Range[] {
  const out: Range[] = [];
  let s = a;
  for (let i = a; i < b; i++) {
    const t = tokens[i]!;
    if (t.kind === "p" && OPEN[t.value]) {
      const c = close(tokens, i);
      if (c < 0 || c >= b) break;
      i = c;
      continue;
    }
    if (isP(t, ",")) {
      if (i > s) out.push([s, i]);
      s = i + 1;
    }
  }
  if (b > s) out.push([s, b]);
  return out;
}

const textOf = (tokens: Token[], [a, b]: Range) =>
  tokens
    .slice(a, b)
    .map((t) => (t.kind === "str" ? JSON.stringify(t.value) : t.kind === "tpl" ? `\`${t.value}\`` : t.value))
    .join(" ")
    .replace(/ ?([.()[\]]) ?/g, "$1")
    .replace(/,(?! )/g, ", ");

/** `key: value` entries of the object literal at `open` (`{`). */
function entries(tokens: Token[], open: number): Array<{ key: string; line: number; value: Range }> {
  const out: Array<{ key: string; line: number; value: Range }> = [];
  for (const [a, b] of items(tokens, open)) {
    const k = tokens[a];
    if (k && (k.kind === "id" || k.kind === "str") && isP(tokens[a + 1], ":")) out.push({ key: k.value, line: k.line, value: [a + 2, b] });
  }
  return out;
}

interface Call {
  name: string;
  line: number;
  toks: Token[];
  args: Range[];
}

/** A call chain `f(...).g(...).h(...)` starting at `a` (the first name); stops at the first token that continues no chain. */
function chain(toks: Token[], a: number, b: number): { calls: Call[]; end: number } {
  const calls: Call[] = [];
  let i = a;
  for (;;) {
    if (calls.length) {
      if (!isP(toks[i], ".") || !isId(toks[i + 1])) break;
      i++;
    }
    if (!isId(toks[i]) || i >= b) break;
    const name = toks[i]!.value;
    let j = i + 1;
    if (isP(toks[j], "<")) {
      // A type argument list (`$type<T>()`).
      let depth = 0;
      for (; j < b; j++) {
        if (isP(toks[j], "<")) depth++;
        else if (isP(toks[j], ">")) depth--;
        else if (isP(toks[j], ">>")) depth -= 2;
        if (depth <= 0) break;
      }
      j++;
    }
    if (!isP(toks[j], "(")) break;
    const c = close(toks, j);
    if (c < 0 || c >= b) break;
    calls.push({ name, line: toks[i]!.line, toks, args: split(toks, j + 1, c) });
    i = c + 1;
  }
  return { calls, end: i };
}

/** A function value at [a, b): its first parameter's name and its body range (block inner, or expression). */
function fnValue(toks: Token[], [a, b]: Range): { param?: string; body: Range; block: boolean } | undefined {
  let i = a;
  if (isId(toks[i], "async")) i++;
  if (isId(toks[i], "function")) {
    i++;
    if (isId(toks[i])) i++;
  }
  let param: string | undefined;
  if (isP(toks[i], "(")) {
    const c = close(toks, i);
    if (c < 0) return undefined;
    if (isId(toks[i + 1])) param = toks[i + 1]!.value;
    i = c + 1;
  } else if (isId(toks[i]) && isP(toks[i + 1], "=>")) {
    param = toks[i]!.value;
    i++;
  } else return undefined;
  // A return type annotation.
  if (isP(toks[i], ":")) while (i < b && !isP(toks[i], "=>") && !isP(toks[i], "{")) i++;
  if (isP(toks[i], "=>")) i++;
  if (isP(toks[i], "{")) {
    const c = close(toks, i);
    if (c < 0) return undefined;
    return { ...(param ? { param } : {}), body: [i + 1, c], block: true };
  }
  return { ...(param ? { param } : {}), body: [i, b], block: false };
}

// ---------------------------------------------------------------------------------------------------------------------
// Module index: string constants, enums and const objects, imports and re-exports (for names Knex code uses)

interface ModuleInfo {
  path: string;
  consts: Map<string, string>;
  members: Map<string, Map<string, string>>;
  imports: Map<string, { module: string; name: string }>;
  reexports: Array<{ module: string; names?: Map<string, string> }>;
}

const posix = {
  dirname: (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : ""),
  join: (...parts: string[]) => {
    const out: string[] = [];
    for (const seg of parts.join("/").split("/")) {
      if (!seg || seg === ".") continue;
      if (seg === "..") out.pop();
      else out.push(seg);
    }
    return out.join("/");
  },
};

class Repo {
  private texts = new Map<string, string | null>();
  private tokenCache = new Map<string, Token[] | null>();
  private modules = new Map<string, ModuleInfo | null>();
  private packages?: Map<string, { dir: string; source?: string; main?: string }>;
  constructor(readonly root: string, readonly files: Set<string>, readonly notes: ModelNote[]) {}
  text(path: string): string | undefined {
    if (!this.texts.has(path)) {
      try {
        this.texts.set(path, this.files.has(path) ? readRepositoryFile(this.root, path) : null);
      } catch {
        this.texts.set(path, null);
      }
    }
    return this.texts.get(path) ?? undefined;
  }
  tokens(path: string): Token[] | undefined {
    if (!this.tokenCache.has(path)) {
      const text = this.text(path);
      let toks: Token[] | null = null;
      if (text !== undefined) {
        try {
          toks = tokenize(text);
        } catch (error) {
          this.notes.push({ path, line: (error as { line?: number }).line ?? 0, text: "", reason: `not tokenized: ${(error as Error).message}` });
        }
      }
      this.tokenCache.set(path, toks);
    }
    return this.tokenCache.get(path) ?? undefined;
  }
  private packageMap() {
    if (!this.packages) {
      this.packages = new Map();
      for (const f of this.files) {
        if (!f.endsWith("package.json")) continue;
        if (f !== "package.json" && !f.endsWith("/package.json")) continue;
        try {
          const json = JSON.parse(this.text(f) ?? "{}") as { name?: string; source?: string; main?: string };
          if (json.name && !this.packages.has(json.name)) this.packages.set(json.name, { dir: posix.dirname(f), ...(json.source ? { source: json.source } : {}), ...(json.main ? { main: json.main } : {}) });
        } catch {
          /* not JSON */
        }
      }
    }
    return this.packages;
  }
  private firstFile(candidates: string[]): string | undefined {
    for (const c of candidates) if (this.files.has(c)) return c;
    return undefined;
  }
  private fileCandidates(base: string): string[] {
    const stripped = base.replace(/\.(m|c)?js$/, "");
    return [base, `${stripped}.ts`, `${stripped}.tsx`, `${stripped}.mts`, `${stripped}.cts`, `${stripped}.js`, `${stripped}.mjs`, `${stripped}.cjs`, `${base}/index.ts`, `${base}/index.js`];
  }
  resolveModule(from: string, spec: string): string | undefined {
    if (spec.startsWith(".")) return this.firstFile(this.fileCandidates(posix.join(posix.dirname(from), spec)));
    const parts = spec.split("/");
    const name = spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]!;
    const sub = parts.slice(spec.startsWith("@") ? 2 : 1).join("/");
    const pkg = this.packageMap().get(name);
    if (!pkg) return undefined;
    const at = (p: string) => posix.join(pkg.dir, p);
    if (sub) return this.firstFile([...this.fileCandidates(at(`src/${sub}`)), ...this.fileCandidates(at(sub))]);
    const fromMain = pkg.main ? pkg.main.replace(/^\.?\/?dist\/(cjs\/|esm\/)?/, "src/") : undefined;
    return this.firstFile([...(pkg.source ? [at(pkg.source)] : []), ...this.fileCandidates(at("src/index")), ...this.fileCandidates(at("index")), ...(fromMain ? this.fileCandidates(at(fromMain)) : [])]);
  }
  module(path: string): ModuleInfo | undefined {
    if (this.modules.has(path)) return this.modules.get(path) ?? undefined;
    const t = this.tokens(path);
    if (!t) {
      this.modules.set(path, null);
      return undefined;
    }
    const m: ModuleInfo = { path, consts: new Map(), members: new Map(), imports: new Map(), reexports: [] };
    for (let i = 0; i < t.length; i++) {
      const x = t[i]!;
      if ((isId(x, "const") || isId(x, "let") || isId(x, "var")) && isId(t[i + 1])) {
        const name = t[i + 1]!.value;
        let j = i + 2;
        if (isP(t[j], ":")) while (j < t.length && j < i + 12 && !isP(t[j], "=")) j++;
        if (!isP(t[j], "=")) continue;
        j++;
        const v = t[j];
        if (v && (v.kind === "str" || (v.kind === "tpl" && !v.exprs?.length)) && (isP(t[j + 1], ";") || isId(t[j + 1], "as") || !t[j + 1] || t[j + 1]!.line > v.endLine)) m.consts.set(name, v.value);
        else if (isId(v, "require") && isP(t[j + 1], "(") && t[j + 2]?.kind === "str") m.imports.set(name, { module: t[j + 2]!.value, name: "*" });
        else {
          let o = j;
          if (isId(t[o], "Object") && isP(t[o + 1], ".") && isId(t[o + 2], "freeze") && isP(t[o + 3], "(")) o += 4;
          if (isP(t[o], "{")) {
            const map = new Map<string, string>();
            for (const e of entries(t, o)) {
              const val = t[e.value[0]];
              if (e.value[1] - e.value[0] === 1 && val && (val.kind === "str" || val.kind === "num")) map.set(e.key, val.value);
            }
            if (map.size) m.members.set(name, map);
          }
        }
        continue;
      }
      if ((isId(x, "const") || isId(x, "let") || isId(x, "var")) && isP(t[i + 1], "{")) {
        const c = close(t, i + 1);
        if (c > 0 && isP(t[c + 1], "=") && isId(t[c + 2], "require") && isP(t[c + 3], "(") && t[c + 4]?.kind === "str") {
          const mod = t[c + 4]!.value;
          for (const [a, b] of split(t, i + 2, c)) {
            if (b - a === 1 && isId(t[a])) m.imports.set(t[a]!.value, { module: mod, name: t[a]!.value });
            else if (isId(t[a]) && isP(t[a + 1], ":") && isId(t[a + 2])) m.imports.set(t[a + 2]!.value, { module: mod, name: t[a]!.value });
          }
        }
        continue;
      }
      if (isId(x, "enum") && isId(t[i + 1]) && isP(t[i + 2], "{")) {
        const map = new Map<string, string>();
        let n = 0;
        for (const [a, b] of items(t, i + 2)) {
          const k = t[a];
          if (!k || (k.kind !== "id" && k.kind !== "str")) continue;
          if (isP(t[a + 1], "=") && b - a === 3 && (t[a + 2]!.kind === "str" || t[a + 2]!.kind === "num")) {
            map.set(k.value, t[a + 2]!.value);
            if (t[a + 2]!.kind === "num") n = Number(t[a + 2]!.value) + 1;
          } else if (b - a === 1) map.set(k.value, String(n++));
        }
        m.members.set(t[i + 1]!.value, map);
        continue;
      }
      if (isId(x, "import") && !isId(t[i + 1], "type") && !isP(t[i + 1], "(")) {
        let j = i + 1;
        const names: Array<[string, string]> = [];
        while (j < t.length && !isId(t[j], "from") && !isP(t[j], ";") && t[j]!.kind !== "str") {
          if (isId(t[j]) && !isId(t[j], "as") && !isId(t[j], "type") && (isP(t[j - 1], "{") || isP(t[j - 1], ",")) && (isP(t[j + 1], ",") || isP(t[j + 1], "}") || isId(t[j + 1], "as"))) {
            const local = isId(t[j + 1], "as") && isId(t[j + 2]) ? t[j + 2]!.value : t[j]!.value;
            const inBraces = (() => {
              for (let k = j; k > i; k--) {
                if (isP(t[k], "}")) return false;
                if (isP(t[k], "{")) return true;
              }
              return false;
            })();
            names.push([local, inBraces ? t[j]!.value : "default"]);
          } else if (isP(t[j], "*") && isId(t[j + 1], "as") && isId(t[j + 2])) names.push([t[j + 2]!.value, "*"]);
          else if (isId(t[j]) && j === i + 1 && !isId(t[j], "as")) names.push([t[j]!.value, "default"]);
          j++;
        }
        const mod = isId(t[j], "from") ? t[j + 1] : t[j];
        if (mod?.kind === "str") for (const [local, name] of names) m.imports.set(local, { module: mod.value, name });
        continue;
      }
      if (isId(x, "export") && isP(t[i + 1], "*") && isId(t[i + 2], "from") && t[i + 3]?.kind === "str") {
        m.reexports.push({ module: t[i + 3]!.value });
        continue;
      }
      if (isId(x, "export") && isP(t[i + 1], "{")) {
        const c = close(t, i + 1);
        if (c > 0 && isId(t[c + 1], "from") && t[c + 2]?.kind === "str") {
          const names = new Map<string, string>();
          for (const [a, b] of split(t, i + 2, c)) {
            if (b - a === 1 && isId(t[a])) names.set(t[a]!.value, t[a]!.value);
            else if (isId(t[a]) && isId(t[a + 1], "as") && isId(t[a + 2])) names.set(t[a + 2]!.value, t[a]!.value);
          }
          m.reexports.push({ module: t[c + 2]!.value, names });
        }
      }
    }
    this.modules.set(path, m);
    return m;
  }
  /** The string value of an exported name of a module. */
  exported(path: string, name: string, depth = 0): string | undefined {
    if (depth > 8) return undefined;
    const m = this.module(path);
    if (!m) return undefined;
    if (m.consts.has(name)) return m.consts.get(name);
    const imp = m.imports.get(name);
    if (imp && imp.name !== "*") {
      const mod = this.resolveModule(path, imp.module);
      if (mod) return this.exported(mod, imp.name, depth + 1);
    }
    for (const r of m.reexports) {
      if (r.names && !r.names.has(name)) continue;
      const mod = this.resolveModule(path, r.module);
      const v = mod ? this.exported(mod, r.names?.get(name) ?? name, depth + 1) : undefined;
      if (v !== undefined) return v;
    }
    return undefined;
  }
  exportedMember(path: string, obj: string, member: string, depth = 0): string | undefined {
    if (depth > 8) return undefined;
    const m = this.module(path);
    if (!m) return undefined;
    const own = m.members.get(obj);
    if (own) return own.get(member);
    const imp = m.imports.get(obj);
    if (imp) {
      const mod = this.resolveModule(path, imp.module);
      if (!mod) return undefined;
      return imp.name === "*" ? this.exported(mod, member, depth + 1) : this.exportedMember(mod, imp.name, member, depth + 1);
    }
    for (const r of m.reexports) {
      if (r.names && !r.names.has(obj)) continue;
      const mod = this.resolveModule(path, r.module);
      const v = mod ? this.exportedMember(mod, r.names?.get(obj) ?? obj, member, depth + 1) : undefined;
      if (v !== undefined) return v;
    }
    return undefined;
  }
  /** The string value of an expression: a string, a constant, `Enum.member` or `obj.member`; else undefined. */
  value(path: string, toks: Token[], [a, b]: Range): string | undefined {
    const x = toks[a];
    if (!x) return undefined;
    if (b - a === 1) {
      if (x.kind === "str" || x.kind === "num") return x.value;
      if (x.kind === "tpl" && !x.exprs?.length) return x.value;
      if (x.kind === "id") return this.exported(path, x.value);
    }
    if (b - a === 3 && isId(x) && isP(toks[a + 1], ".") && isId(toks[a + 2])) return this.exportedMember(path, x.value, toks[a + 2]!.value);
    return undefined;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Discovery

const MIGRATION_DIR = /^(migrations?|drizzle|schemas?|db|database|sql)$/i;
const TEST_DIR = /^(test|tests|__tests__|__mocks__|e2e|fixtures?|__fixtures__|testdata|seeds?|examples?)$/i;
const TEST_FILE = /(\.(test|spec|e2e-spec)\.[cm]?[jt]sx?$)|(_test\.go$)/;
const DIALECT_DIR = /^(sqlite3?|postgres(ql)?|pg|mysql|mariadb)$/i;
const DDL = /\b(CREATE\s+(UNIQUE\s+)?(TABLE|INDEX)|ALTER\s+TABLE|DROP\s+(TABLE|INDEX))\b/i;
const CODE = /\.(ts|tsx|mts|cts|js|mjs|cjs)$/;

const dirs = (path: string) => path.split("/").slice(0, -1);
const isTestPath = (path: string) => dirs(path).some((d) => TEST_DIR.test(d)) || TEST_FILE.test(path);
const dialectOfName = (n: string): Dialect => (/^sqlite/i.test(n) ? "sqlite" : /^(postgres|pg)/i.test(n) ? "postgres" : /^(mysql|mariadb)/i.test(n) ? "mysql" : "unknown");
const sha = (text: string) => `sha256:${createHash("sha256").update(text).digest("hex")}`;
const byPath = <T extends { path: string; line?: number }>(a: T, b: T) => (a.path < b.path ? -1 : a.path > b.path ? 1 : (a.line ?? 0) - (b.line ?? 0));
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** The migration set a SQL file belongs to: the deepest migration-named directory, plus a dialect directory under it. */
function sqlSetOf(path: string): string | undefined {
  const d = dirs(path);
  let at = -1;
  for (let i = 0; i < d.length; i++) if (MIGRATION_DIR.test(d[i]!)) at = i;
  if (at < 0) return undefined;
  const end = d[at + 1] && DIALECT_DIR.test(d[at + 1]!) ? at + 2 : at + 1;
  return d.slice(0, end).join("/");
}

const BASELINE = /^(LATEST|schema|baseline.*|init.*schema|.*_schema)\.sql$/i;

// ---------------------------------------------------------------------------------------------------------------------
// Drizzle

const DRIZZLE_TABLE = /^(sqliteTable|pgTable|mysqlTable)$/;
const SQLITE_TYPES: Record<string, string> = { text: "text", integer: "integer", int: "integer", real: "real", blob: "blob", numeric: "numeric" };
const PG_MYSQL_BUILDERS = new Set(["text", "varchar", "char", "integer", "int", "smallint", "bigint", "serial", "smallserial", "bigserial", "boolean", "timestamp", "date", "time", "interval", "numeric", "decimal", "real", "doublePrecision", "double", "float", "json", "jsonb", "uuid", "inet", "cidr", "macaddr", "tinyint", "mediumint", "datetime", "mediumtext", "longtext", "tinytext", "binary", "varbinary", "year", "mysqlEnum", "pgEnum", "customType", "blob"]);

interface DrizzleColumn {
  key: string;
  field: MField;
  pk?: boolean;
  unique?: { name?: string };
  ref?: { table: string; key: string; onDelete?: string; onUpdate?: string; line: number };
}

interface DrizzleTable {
  constName: string;
  path: string;
  line: number;
  fn: string;
  name: string;
  nameResolved: boolean;
  columns: DrizzleColumn[];
  extras?: Range;
  toks: Token[];
}

interface Helper {
  params: Array<{ name: string; def?: Range }>;
  body: Range;
}

function drizzleHelpers(t: Token[]): Map<string, Helper> {
  const out = new Map<string, Helper>();
  for (let i = 0; i < t.length; i++) {
    let name: string | undefined;
    let fnStart = -1;
    if (isId(t[i], "function") && isId(t[i + 1]) && isP(t[i + 2], "(")) {
      name = t[i + 1]!.value;
      fnStart = i;
    } else if ((isId(t[i], "const") || isId(t[i], "let")) && isId(t[i + 1]) && isP(t[i + 2], "=") && (isP(t[i + 3], "(") || isId(t[i + 3], "function"))) {
      name = t[i + 1]!.value;
      fnStart = i + 3;
    }
    if (!name) continue;
    const parenAt = isId(t[fnStart], "function") ? fnStart + 2 : fnStart;
    if (!isP(t[parenAt], "(")) continue;
    const pc = close(t, parenAt);
    if (pc < 0) continue;
    const params: Helper["params"] = [];
    for (const [a, b] of split(t, parenAt + 1, pc)) {
      if (!isId(t[a])) continue;
      let k = a + 1;
      if (isP(t[k], ":")) while (k < b && !isP(t[k], "=")) k++;
      params.push({ name: t[a]!.value, ...(isP(t[k], "=") ? { def: [k + 1, b] as Range } : {}) });
    }
    const fv = fnValue(t, [isId(t[fnStart], "function") ? fnStart : parenAt, t.length]);
    if (!fv) continue;
    let body: Range | undefined;
    if (fv.block) {
      for (let k = fv.body[0]; k < fv.body[1]; k++) {
        if (isId(t[k], "return")) {
          let e = k + 1;
          while (e < fv.body[1] && !isP(t[e], ";")) {
            if (t[e]!.kind === "p" && OPEN[t[e]!.value]) e = close(t, e);
            e++;
          }
          body = [k + 1, Math.min(e, fv.body[1])];
          break;
        }
        if (t[k]!.kind === "p" && OPEN[t[k]!.value]) k = close(t, k);
      }
    } else {
      let e = fv.body[0];
      while (e < t.length && !isP(t[e], ";")) {
        if (t[e]!.kind === "p" && OPEN[t[e]!.value]) e = close(t, e);
        if (e < 0) break;
        e++;
      }
      body = [fv.body[0], e];
    }
    if (body && isId(t[body[0]])) out.set(name, { params, body });
  }
  return out;
}

/** The column builder chain at [a, b), with a same-file helper call (`createdAtField("x")`) inlined. */
function columnCalls(t: Token[], [a, b]: Range, helpers: Map<string, Helper>): Call[] {
  const { calls } = chain(t, a, b);
  const first = calls[0];
  const helper = first ? helpers.get(first.name) : undefined;
  if (!first || !helper) return calls;
  const subst = new Map<string, Token[]>();
  helper.params.forEach((p, i) => {
    const arg = first.args[i];
    const r = arg ?? p.def;
    if (r) subst.set(p.name, t.slice(r[0], r[1]));
  });
  const body: Token[] = [];
  for (let k = helper.body[0]; k < helper.body[1]; k++) {
    const x = t[k]!;
    if (x.kind === "id" && subst.has(x.value) && !isP(t[k - 1], ".") && !isP(t[k + 1], ":")) body.push(...subst.get(x.value)!);
    else body.push(x);
  }
  const inner = chain(body, 0, body.length).calls;
  return [...inner, ...calls.slice(1)];
}

const literalDefault = (toks: Token[], r: Range): { kind: DefaultKind; text: string } => {
  const x = toks[r[0]];
  if (r[1] - r[0] === 1 && x) {
    if (x.kind === "str") return { kind: "literal", text: `'${x.value.replace(/'/g, "''")}'` };
    if (x.kind === "num" || isId(x, "true") || isId(x, "false") || isId(x, "null")) return { kind: "literal", text: x.value };
  }
  if (r[1] - r[0] === 2 && isP(x, "-") && toks[r[0] + 1]?.kind === "num") return { kind: "literal", text: `-${toks[r[0] + 1]!.value}` };
  if (isId(x, "sql") && toks[r[0] + 1]?.kind === "tpl") return { kind: "sql", text: toks[r[0] + 1]!.value };
  return { kind: "expression", text: textOf(toks, r) };
};

/** Option string values of an object literal argument: `{ onDelete: "cascade" }`. */
function optionStrings(toks: Token[], r: Range | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (!r || !isP(toks[r[0]], "{")) return out;
  for (const e of entries(toks, r[0])) {
    const v = toks[e.value[0]];
    if (e.value[1] - e.value[0] === 1 && v && (v.kind === "str" || v.kind === "id" || v.kind === "num")) out.set(e.key, v.value);
  }
  return out;
}

/** The last `X.y` in a range: the table const and key a `() => X.y` reference names. */
function memberRef(toks: Token[], [a, b]: Range): { obj: string; key: string } | undefined {
  for (let k = b - 3; k >= a; k--) if (isId(toks[k]) && isP(toks[k + 1], ".") && isId(toks[k + 2])) return { obj: toks[k]!.value, key: toks[k + 2]!.value };
  return undefined;
}

function readDrizzleFile(repo: Repo, path: string, notes: ModelNote[]): { tables: DrizzleTable[]; relations: Array<{ toks: Token[]; at: number; line: number; constName?: string }> } {
  const t = repo.tokens(path);
  const tables: DrizzleTable[] = [];
  const relations: Array<{ toks: Token[]; at: number; line: number }> = [];
  if (!t) return { tables, relations };
  const helpers = drizzleHelpers(t);
  for (let i = 0; i < t.length; i++) {
    if (isId(t[i], "relations") && isP(t[i + 1], "(") && !isP(t[i - 1], ".") && !isId(t[i - 1], "function")) {
      relations.push({ toks: t, at: i + 1, line: t[i]!.line });
      continue;
    }
    if (!(isId(t[i]) && DRIZZLE_TABLE.test(t[i]!.value) && isP(t[i + 1], "("))) continue;
    if (isP(t[i - 1], ".")) continue;
    const constName = isP(t[i - 1], "=") && isId(t[i - 2]) ? t[i - 2]!.value : undefined;
    if (!constName) {
      notes.push({ path, line: t[i]!.line, text: textOf(t, [i, Math.min(i + 4, t.length)]), reason: "Drizzle table not assigned to a const: not read" });
      continue;
    }
    const args = items(t, i + 1);
    const nameArg = args[0];
    const nameValue = nameArg ? repo.value(path, t, nameArg) : undefined;
    const colsArg = args[1];
    const table: DrizzleTable = { constName, path, line: t[i]!.line, fn: t[i]!.value, name: nameValue ?? `?${nameArg ? textOf(t, nameArg) : ""}`, nameResolved: nameValue !== undefined, columns: [], toks: t, ...(args[2] ? { extras: args[2] } : {}) };
    if (!nameValue) notes.push({ path, line: table.line, text: nameArg ? textOf(t, nameArg) : "", reason: "Drizzle table name is not a string or a resolvable constant" });
    if (!colsArg || !isP(t[colsArg[0]], "{")) {
      notes.push({ path, line: table.line, text: constName, reason: "Drizzle columns are not an object literal: not read" });
      tables.push(table);
      continue;
    }
    for (const e of entries(t, colsArg[0])) {
      const calls = columnCalls(t, e.value, helpers);
      const b = calls[0];
      if (!b) {
        notes.push({ path, line: e.line, text: textOf(t, e.value).slice(0, 200), reason: "Drizzle column is not a builder call: not read" });
        continue;
      }
      const known = table.fn === "sqliteTable" ? b.name in SQLITE_TYPES : PG_MYSQL_BUILDERS.has(b.name);
      if (!known) notes.push({ path, line: e.line, text: `${e.key}: ${b.name}(…)`, reason: "Drizzle column builder not recognized; its name is recorded as the type" });
      let colName = e.key;
      const a0 = b.args[0];
      if (a0 && b.toks[a0[0]]?.kind === "str" && a0[1] - a0[0] === 1) colName = b.toks[a0[0]]!.value;
      const opts = b.args.find((r) => isP(b.toks[r[0]], "{"));
      const field: MField = { name: colName, type: table.fn === "sqliteTable" ? (SQLITE_TYPES[b.name] ?? b.name) : b.name, notNull: false, declaredAt: { path, line: e.line } };
      if (opts) {
        const en = entries(b.toks, opts[0]).find((x) => x.key === "enum");
        if (en && isP(b.toks[en.value[0]], "[")) field.enum = items(b.toks, en.value[0]).map((r) => repo.value(path, b.toks, r) ?? textOf(b.toks, r));
      }
      const col: DrizzleColumn = { key: e.key, field };
      for (const c of calls.slice(1)) {
        switch (c.name) {
          case "notNull":
            field.notNull = true;
            break;
          case "primaryKey": {
            col.pk = true;
            field.notNull = true; // Drizzle's primaryKey() makes the column NOT NULL.
            if (optionStrings(c.toks, c.args[0]).get("autoIncrement") === "true") field.autoIncrement = true;
            break;
          }
          case "unique": {
            const n = c.args[0] && c.toks[c.args[0][0]]?.kind === "str" ? c.toks[c.args[0][0]]!.value : undefined;
            col.unique = n ? { name: n } : {};
            break;
          }
          case "default":
            if (c.args[0]) field.default = literalDefault(c.toks, c.args[0]);
            break;
          case "$defaultFn":
          case "$default":
            field.applicationDefault = true;
            break;
          case "$onUpdate":
          case "$onUpdateFn":
            field.applicationOnUpdate = true;
            break;
          case "generatedAlwaysAs":
            field.generated = optionStrings(c.toks, c.args[1]).get("mode") === "stored" ? "stored" : "virtual";
            break;
          case "references": {
            const target = c.args[0] ? memberRef(c.toks, c.args[0]) : undefined;
            const o = optionStrings(c.toks, c.args[1]);
            if (!target) {
              notes.push({ path, line: c.line, text: c.args[0] ? textOf(c.toks, c.args[0]) : "", reason: "Drizzle reference target is not `() => table.column`: not read" });
              break;
            }
            col.ref = { table: target.obj, key: target.key, line: c.line, ...(o.get("onDelete") ? { onDelete: o.get("onDelete")! } : {}), ...(o.get("onUpdate") ? { onUpdate: o.get("onUpdate")! } : {}) };
            break;
          }
          default:
            break;
        }
      }
      table.columns.push(col);
    }
    tables.push(table);
  }
  return { tables, relations };
}

// ---------------------------------------------------------------------------------------------------------------------
// Knex

const KNEX_SCHEMA = new Set(["createTable", "createTableIfNotExists", "alterTable", "table", "dropTable", "dropTableIfExists", "renameTable", "raw"]);
const KNEX_TYPES = new Set(["increments", "bigIncrements", "integer", "bigInteger", "bigint", "tinyint", "smallint", "mediumint", "text", "string", "float", "double", "decimal", "boolean", "date", "datetime", "time", "timestamp", "binary", "enum", "enu", "json", "jsonb", "uuid", "specificType", "geometry", "geography", "point"]);
const KNEX_SCHEMA_RE = /\.schema\s*\.\s*(createTable|createTableIfNotExists|alterTable|table|dropTable|dropTableIfExists|renameTable)\s*\(/;

/** The body of a migration's `up` function, if the file declares one. */
function upRange(t: Token[]): Range | undefined {
  for (let i = 0; i < t.length; i++) {
    if (!isId(t[i], "up")) continue;
    const prev = t[i - 1];
    const declared =
      isId(prev, "function") ||
      ((isId(prev, "const") || isId(prev, "let") || isId(prev, "var")) && isP(t[i + 1], "=")) ||
      (isP(prev, ".") && isId(t[i - 2], "exports") && isP(t[i + 1], "=")) ||
      ((isP(prev, "{") || isP(prev, ",") || isId(prev, "async")) && (isP(t[i + 1], "(") || isP(t[i + 1], ":")));
    if (!declared) continue;
    let j = i + 1;
    if (isP(t[j], "=") || isP(t[j], ":")) j++;
    const start = isP(t[j], "(") && !isId(prev, "function") ? j : isId(prev, "function") ? j : j;
    const fv = fnValue(t, [start, t.length]);
    if (fv) {
      if (fv.block) return fv.body;
      let e = fv.body[0];
      while (e < t.length && !isP(t[e], ";")) {
        if (t[e]!.kind === "p" && OPEN[t[e]!.value]) e = close(t, e);
        if (e < 0) return undefined;
        e++;
      }
      return [fv.body[0], e];
    }
  }
  return undefined;
}

interface KnexFk {
  columns: string[];
  refColumns: string[];
  table?: string;
  onDelete?: string;
  onUpdate?: string;
  name?: string;
  line: number;
}

function readKnexFile(repo: Repo, path: string, model: Model, notes: ModelNote[], unresolvedNames: Set<string>): void {
  const t = repo.tokens(path);
  if (!t) return;
  const range = upRange(t);
  if (!range) notes.push({ path, line: 1, text: "", reason: "no `up` function found: the whole file is read" });
  const [from, to] = range ?? [0, t.length];
  const note = (line: number, text: string, reason: string) => notes.push({ path, line, text: text.slice(0, 200), reason });
  const name = (toks: Token[], r: Range | undefined): { value: string; resolved: boolean } => {
    if (!r) return { value: "?", resolved: false };
    const v = repo.value(path, toks, r);
    return v !== undefined ? { value: v, resolved: true } : { value: `?${textOf(toks, r)}`, resolved: false };
  };
  const names = (toks: Token[], r: Range | undefined): string[] => {
    if (!r) return [];
    if (isP(toks[r[0]], "[")) return items(toks, r[0]).map((x) => name(toks, x).value);
    return [name(toks, r).value];
  };
  for (let i = from; i < to; i++) {
    const x = t[i]!;
    if (isId(x, "raw") && isP(t[i - 1], ".") && isP(t[i + 1], "(")) {
      note(x.line, textOf(t, [i, Math.min(close(t, i + 1) + 1, to)]), "raw SQL in a Knex migration is not read");
      continue;
    }
    if (!(isId(x) && KNEX_SCHEMA.has(x.value) && isP(t[i - 1], ".") && isP(t[i + 1], "("))) continue;
    if (!(isId(t[i - 2], "schema") || isP(t[i - 2], ")"))) continue;
    const args = items(t, i + 1);
    const method = x.value;
    const at = { path, line: x.line };
    if (method === "dropTable" || method === "dropTableIfExists") {
      const n = name(t, args[0]);
      model.delete(n.value.toLowerCase());
      continue;
    }
    if (method === "renameTable") {
      const a = name(t, args[0]);
      const b = name(t, args[1]);
      if (!renameTable(model, a.value, b.value)) note(x.line, `${a.value} -> ${b.value}`, "renameTable of a table not in the declared schema");
      continue;
    }
    const tn = name(t, args[0]);
    if (!tn.resolved) {
      unresolvedNames.add(tn.value.toLowerCase());
      note(x.line, tn.value.slice(1), "Knex table name is not a string or a resolvable constant");
    }
    let e = model.get(tn.value.toLowerCase());
    if (method === "createTable" || method === "createTableIfNotExists") {
      if (e && method === "createTableIfNotExists") continue;
      e = newEntity(tn.value, at);
      model.set(tn.value.toLowerCase(), e);
    } else if (!e) {
      note(x.line, tn.value, "alterTable of a table not in the declared schema");
      continue;
    }
    const cb = args[1] ? fnValue(t, args[1]) : undefined;
    if (!cb || !cb.param) {
      note(x.line, tn.value, "Knex table callback not read");
      continue;
    }
    const p = cb.param;
    const [ba, bb] = cb.body;
    for (let j = ba; j < bb; j++) {
      if (!(isId(t[j], p) && isP(t[j + 1], ".") && !isP(t[j - 1], "."))) continue;
      const { calls, end } = chain(t, j + 2, bb);
      j = Math.max(j, end - 1);
      const first = calls[0];
      if (!first) continue;
      knexStatement(repo, path, model, e, calls, name, names, note);
    }
    i = close(t, i + 1);
    if (i < 0) break;
  }
}

function knexStatement(
  repo: Repo,
  path: string,
  model: Model,
  e: MEntity,
  calls: Call[],
  name: (toks: Token[], r: Range | undefined) => { value: string; resolved: boolean },
  names: (toks: Token[], r: Range | undefined) => string[],
  note: (line: number, text: string, reason: string) => void,
): void {
  const first = calls[0]!;
  const at = (line: number): Cite => ({ path, line });
  const strArg = (c: Call, k: number) => (c.args[k] ? repo.value(path, c.toks, c.args[k]!) : undefined);
  const objOpt = (c: Call, k: number, key: string) => {
    const r = c.args[k];
    if (!r || !isP(c.toks[r[0]], "{")) return undefined;
    const en = entries(c.toks, r[0]).find((x) => x.key === key);
    return en ? (repo.value(path, c.toks, en.value) ?? textOf(c.toks, en.value)) : undefined;
  };
  const fkFrom = (cols: string[], rest: Call[], line: number): KnexFk => {
    const fk: KnexFk = { columns: cols, refColumns: [], line };
    for (const c of rest) {
      if (c.name === "references") {
        const r = c.args[0];
        const ref = r && isP(c.toks[r[0]], "[") ? names(c.toks, r) : [name(c.toks, r).value];
        if (ref.length === 1 && ref[0]!.includes(".") && !ref[0]!.startsWith("?")) {
          const [tbl, col] = [ref[0]!.slice(0, ref[0]!.lastIndexOf(".")), ref[0]!.slice(ref[0]!.lastIndexOf(".") + 1)];
          fk.table = fk.table ?? tbl;
          fk.refColumns = [col];
        } else fk.refColumns = ref;
        const kn = objOpt(c, 1, "foreignKeyConstraintName") ?? strArg(c, 1);
        if (kn) fk.name = kn;
      } else if (c.name === "inTable") fk.table = name(c.toks, c.args[0]).value;
      else if (c.name === "onDelete") fk.onDelete = (strArg(c, 0) ?? "?").toLowerCase();
      else if (c.name === "onUpdate") fk.onUpdate = (strArg(c, 0) ?? "?").toLowerCase();
      else if (c.name === "withKeyName") fk.name = strArg(c, 0);
    }
    return fk;
  };
  const pushFk = (fk: KnexFk) => {
    if (!fk.refColumns.length && !fk.table) return;
    e.fks.push({ columns: fk.columns, table: fk.table ?? "?", refColumns: fk.refColumns, declaredAt: at(fk.line), ...(fk.onDelete ? { onDelete: fk.onDelete } : {}), ...(fk.onUpdate ? { onUpdate: fk.onUpdate } : {}), ...(fk.name ? { name: fk.name } : {}) });
  };
  const defaultName = (kind: string, cols: string[]) => `${e.name}_${cols.join("_")}_${kind}`.toLowerCase().replace(/[-.]/g, "_");

  if (KNEX_TYPES.has(first.name)) {
    const n = name(first.toks, first.args[0]);
    if (!n.resolved) note(first.line, n.value.slice(1), "Knex column name is not a string or a resolvable constant");
    const type = first.name === "enu" ? "enum" : first.name === "specificType" ? (strArg(first, 1) ?? "specificType") : first.name;
    const field: MField = { name: n.value, type, notNull: false, declaredAt: at(first.line) };
    let pk = false;
    let altered = false;
    if (first.name === "increments" || first.name === "bigIncrements") {
      field.notNull = true;
      field.autoIncrement = true;
      if (objOpt(first, 1, "primaryKey") !== "false") pk = true;
    }
    if (first.name === "enum" || first.name === "enu") {
      const r = first.args[1];
      if (r && isP(first.toks[r[0]], "[")) field.enum = items(first.toks, r[0]).map((v) => repo.value(path, first.toks, v) ?? textOf(first.toks, v));
    }
    const rest = calls.slice(1);
    for (const c of rest) {
      switch (c.name) {
        case "notNullable":
        case "notNull":
          field.notNull = true;
          break;
        case "nullable":
          field.notNull = false;
          break;
        case "defaultTo": {
          const r = c.args[0];
          if (!r) break;
          const text = textOf(c.toks, r);
          const v = repo.value(path, c.toks, r);
          if (/\.fn\.now\(\)$/.test(text)) field.default = { kind: "now", text };
          else if (/\.raw\(/.test(text)) field.default = { kind: "raw", text };
          else if (v !== undefined) field.default = { kind: "literal", text: c.toks[r[0]]?.kind === "num" ? v : `'${v}'` };
          else field.default = literalDefault(c.toks, r);
          break;
        }
        case "primary":
          pk = true;
          break;
        case "unique": {
          const nm = strArg(c, 0) ?? objOpt(c, 0, "indexName");
          e.uniques.push({ columns: [field.name], declaredAt: at(c.line), ...(nm ? { name: nm } : {}) });
          break;
        }
        case "index":
          e.indexes.push({ name: strArg(c, 0) ?? defaultName("index", [field.name]), columns: [field.name], unique: false, declaredAt: at(c.line) });
          break;
        case "alter":
          altered = true;
          break;
        case "checkIn":
        case "checkNotIn":
        case "checkBetween":
        case "checkLength":
        case "checkRegex":
        case "checkPositive":
        case "checkNegative":
          e.checks.push({ text: `${c.name}(${c.args.map((r) => textOf(c.toks, r)).join(", ")})`, column: field.name, declaredAt: at(c.line) });
          break;
        default:
          break;
      }
    }
    const existing = e.fields.findIndex((f) => f.name.toLowerCase() === field.name.toLowerCase());
    if (existing >= 0) {
      if (!altered) note(first.line, field.name, "column declared twice; the later declaration is kept");
      e.fields.splice(existing, 1, field);
    } else e.fields.push(field);
    if (pk) e.pk = { columns: [field.name], declaredAt: field.declaredAt };
    if (rest.some((c) => c.name === "references")) pushFk(fkFrom([field.name], rest, rest.find((c) => c.name === "references")!.line));
    return;
  }
  switch (first.name) {
    case "timestamps": {
      const camel = strArg(first, 2) === "true" || first.toks[first.args[2]?.[0] ?? -1]?.value === "true";
      const now = first.toks[first.args[1]?.[0] ?? -1]?.value === "true";
      const useTs = first.toks[first.args[0]?.[0] ?? -1]?.value !== "false";
      for (const n of camel ? ["createdAt", "updatedAt"] : ["created_at", "updated_at"]) {
        const f: MField = { name: n, type: useTs ? "timestamp" : "datetime", notNull: now, declaredAt: at(first.line), ...(now ? { default: { kind: "now" as const, text: "now" } } : {}) };
        e.fields.push(f);
      }
      return;
    }
    case "primary": {
      const cols = names(first.toks, first.args[0]);
      const nm = strArg(first, 1) ?? objOpt(first, 1, "constraintName");
      e.pk = { columns: cols, declaredAt: at(first.line), ...(nm ? { name: nm } : {}) };
      return;
    }
    case "unique": {
      const cols = names(first.toks, first.args[0]);
      const nm = objOpt(first, 1, "indexName") ?? strArg(first, 1);
      e.uniques.push({ columns: cols, declaredAt: at(first.line), ...(nm ? { name: nm } : {}) });
      return;
    }
    case "index": {
      const cols = names(first.toks, first.args[0]);
      e.indexes.push({ name: strArg(first, 1) ?? objOpt(first, 2, "indexName") ?? defaultName("index", cols), columns: cols, unique: false, declaredAt: at(first.line) });
      return;
    }
    case "foreign": {
      const cols = names(first.toks, first.args[0]);
      const fk = fkFrom(cols, calls.slice(1), first.line);
      const nm = strArg(first, 1);
      if (nm) fk.name = nm;
      pushFk(fk);
      return;
    }
    case "dropColumn":
    case "dropColumns": {
      for (const r of first.args) {
        const col = name(first.toks, r).value.toLowerCase();
        e.fields = e.fields.filter((f) => f.name.toLowerCase() !== col);
      }
      return;
    }
    case "renameColumn": {
      renameColumn(model, e, name(first.toks, first.args[0]).value, name(first.toks, first.args[1]).value);
      return;
    }
    case "dropForeign": {
      const cols = names(first.toks, first.args[0]).join(",").toLowerCase();
      e.fks = e.fks.filter((f) => f.columns.join(",").toLowerCase() !== cols && f.name?.toLowerCase() !== cols);
      return;
    }
    case "dropUnique": {
      const cols = names(first.toks, first.args[0]).join(",").toLowerCase();
      e.uniques = e.uniques.filter((u) => u.columns.join(",").toLowerCase() !== cols);
      return;
    }
    case "dropIndex": {
      const cols = names(first.toks, first.args[0]).join(",").toLowerCase();
      const nm = strArg(first, 1)?.toLowerCase();
      e.indexes = e.indexes.filter((x) => x.columns.join(",").toLowerCase() !== cols && x.name.toLowerCase() !== nm);
      return;
    }
    case "dropPrimary":
      delete e.pk;
      return;
    case "dropTimestamps":
      e.fields = e.fields.filter((f) => !/^(created_at|updated_at|createdAt|updatedAt)$/.test(f.name));
      return;
    case "setNullable":
    case "dropNullable": {
      const f = fieldOf(e, name(first.toks, first.args[0]).value);
      if (f) f.notNull = first.name === "dropNullable";
      return;
    }
    case "check":
      e.checks.push({ text: first.args.map((r) => textOf(first.toks, r)).join(", "), declaredAt: at(first.line) });
      return;
    case "comment":
    case "engine":
    case "charset":
    case "collate":
    case "inherits":
      return;
    default:
      note(first.line, `${first.name}(…)`, "Knex table builder call not modelled");
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Connections

const FK_VALUE = /foreign_keys\s*(?:=|\()\s*['"]?\s*(on|off|true|false|yes|no|1|0)\b/i;
const onOff = (v: string): "on" | "off" => (/^(on|true|yes|1)$/i.test(v) ? "on" : "off");

function goConnections(repo: Repo, path: string): DataModelConnection[] {
  const text = repo.text(path);
  if (!text || !/sql[x]?\.(Open|Connect|MustOpen|MustConnect)\s*\(/.test(text)) return [];
  const out: DataModelConnection[] = [];
  const lineAt = (i: number) => text.slice(0, i).split("\n").length;
  const re = /\b(sqlx?)\.(Open|Connect|MustOpen|MustConnect)\s*\(/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    // The call's argument text, to its closing parenthesis (Go strings skipped).
    let depth = 1;
    let k = m.index + m[0].length;
    for (; k < text.length && depth > 0; k++) {
      const c = text[k];
      if (c === '"') {
        for (k++; k < text.length && text[k] !== '"'; k++) if (text[k] === "\\") k++;
      } else if (c === "`") {
        for (k++; k < text.length && text[k] !== "`"; k++);
      } else if (c === "(") depth++;
      else if (c === ")") depth--;
    }
    const args = text.slice(m.index + m[0].length, k - 1);
    const driver = /^\s*"([^"]*)"/.exec(args)?.[1];
    if (!driver || !/^(sqlite3?|libsql)$/.test(driver)) continue;
    const line = lineAt(m.index);
    const conn: DataModelConnection = { path, line, engine: "sqlite", via: "go-sql-open", role: isTestPath(path) ? "test" : "application", foreignKeys: "not-set", text: text.slice(m.index, k).replace(/\s+/g, " ").slice(0, 240) };
    const dsn = /_pragma=foreign_keys\((\w+)\)/i.exec(args) ?? /[?&]_(?:foreign_keys|fk)=(\w+)/i.exec(args);
    if (dsn) {
      conn.foreignKeys = onOff(dsn[1]!);
      conn.setAt = { path, line, scope: "dsn" };
    } else {
      const pragma = /PRAGMA\s+foreign_keys\s*=\s*(\w+)/i.exec(text);
      if (pragma) {
        conn.foreignKeys = onOff(pragma[1]!);
        conn.setAt = { path, line: lineAt(pragma.index), scope: "file" };
      }
    }
    out.push(conn);
  }
  return out;
}

/** The innermost `{ … }` around token `i` that is a function body (or any block, for `object`). */
function enclosing(t: Token[], i: number, kind: "function" | "object"): Range {
  let depth = 0;
  let parens = 0;
  for (let k = i; k >= 0; k--) {
    const x = t[k]!;
    if (kind === "function" && depth === 0 && parens <= 0 && isP(x, "=>") && !isP(t[k + 1], "{")) {
      // An arrow function with an expression body: the expression, to the `;` or closing bracket that ends it.
      let d = 0;
      let e = i;
      for (; e < t.length; e++) {
        const y = t[e]!;
        if (y.kind === "p" && OPEN[y.value]) d++;
        else if (isP(y, ")") || isP(y, "]") || isP(y, "}")) {
          if (d === 0) break;
          d--;
        } else if (d === 0 && (isP(y, ";") || isP(y, ","))) break;
      }
      return [k, e];
    }
    if (isP(x, ")") || isP(x, "]")) parens++;
    else if (isP(x, "(") || isP(x, "[")) parens--;
    if (isP(x, "}")) depth++;
    else if (isP(x, "{")) {
      if (depth > 0) {
        depth--;
        continue;
      }
      const prev = t[k - 1];
      if (kind === "object" || isP(prev, ")") || isP(prev, "=>") || (prev?.kind === "id" && !["return", "in", "of"].includes(prev.value) && isP(t[k - 2], ")"))) {
        const c = close(t, k);
        return [k, c < 0 ? t.length : c];
      }
    }
  }
  return [0, t.length];
}

function fkSetting(t: Token[], [a, b]: Range): { value: "on" | "off"; line: number } | undefined {
  for (let k = a; k < b; k++) {
    const x = t[k]!;
    if (x.kind !== "str" && x.kind !== "tpl") continue;
    const m = FK_VALUE.exec(x.value);
    if (m) return { value: onOff(m[1]!), line: x.line };
  }
  return undefined;
}

function jsConnections(repo: Repo, path: string): DataModelConnection[] {
  const text = repo.text(path);
  if (!text || !/better-sqlite3|node:sqlite|["']sqlite3["']|client\s*:/.test(text)) return [];
  const t = repo.tokens(path);
  if (!t) return [];
  const m = repo.module(path);
  const ctors = new Map<string, DataModelConnection["via"]>();
  for (const [local, imp] of m?.imports ?? []) {
    if (imp.module === "better-sqlite3" && (imp.name === "default" || imp.name === "*")) ctors.set(local, "better-sqlite3");
    if ((imp.module === "node:sqlite" || imp.module === "sqlite") && imp.name === "DatabaseSync") ctors.set(local, "node-sqlite");
    if (imp.module === "sqlite3") ctors.set(local, "sqlite3");
  }
  const role = isTestPath(path) ? "test" : "application";
  const out: DataModelConnection[] = [];
  const line = (k: number) => t[k]!.line;
  const lineText = (k: number) => (text.split("\n")[line(k) - 1] ?? "").trim().slice(0, 240);
  for (let k = 0; k < t.length; k++) {
    let via: DataModelConnection["via"] | undefined;
    let argOpen = -1;
    if (isId(t[k], "new") && isId(t[k + 1]) && ctors.has(t[k + 1]!.value)) {
      via = ctors.get(t[k + 1]!.value);
      argOpen = k + 2;
      if (via === "sqlite3" && isP(t[k + 2], ".") && isId(t[k + 3], "Database")) argOpen = k + 4;
      else if (via === "sqlite3") via = undefined;
      if (!isP(t[argOpen], "(")) via = undefined;
    }
    if (via) {
      const first = items(t, argOpen)[0];
      const memory = first && t[first[0]]?.kind === "str" && (t[first[0]]!.value === ":memory:" || t[first[0]]!.value === "");
      const conn: DataModelConnection = { path, line: line(k), engine: "sqlite", via, role: memory ? "in-memory" : role, foreignKeys: "not-set", text: lineText(k) };
      const set = fkSetting(t, enclosing(t, k, "function"));
      if (set) {
        conn.foreignKeys = set.value;
        conn.setAt = { path, line: set.line, scope: "function" };
      }
      out.push(conn);
      continue;
    }
    if (isId(t[k], "client") && isP(t[k + 1], ":") && t[k + 2]?.kind === "str" && /^(better-sqlite3|sqlite3|sqlite)$/.test(t[k + 2]!.value)) {
      const conn: DataModelConnection = { path, line: line(k), engine: "sqlite", via: "knex-config", role, foreignKeys: "not-set", text: lineText(k) };
      const set = fkSetting(t, enclosing(t, k, "object"));
      if (set) {
        conn.foreignKeys = set.value;
        conn.setAt = { path, line: set.line, scope: "config" };
      }
      out.push(conn);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// The analysis

const LIMITATIONS = [
  "Static reading only: no application code is evaluated. Drizzle and Knex schemas are read from builder calls whose names and arguments are literal, or constants, enums and const objects resolvable through imports of the repository; a computed name is recorded as unknown.",
  "SQL: the DDL subset common to SQLite, Postgres and MySQL (CREATE TABLE/INDEX, ALTER TABLE, RENAME, DROP). Views, triggers, types, sequences, functions and partitions are reported as not modelled. A SQL file is a migration only inside a directory named migration(s), drizzle, schema(s), db, database or sql; test, fixture, seed and example directories are excluded.",
  "Migration order is lexical by path within a set, with a baseline file (LATEST.sql, schema.sql, baseline*.sql) first. A Drizzle `meta/_journal.json` is checked against that order when present; other migration tools' own ordering is not read.",
  "Applied schema: only SQLite-dialect SQL sets are applied, to an empty in-memory SQLite (node:sqlite), statement by statement, with foreign-key enforcement off unless the files turn it on, and without the migration tool's transaction wrapping. Data statements (INSERT, UPDATE, DELETE, SELECT, WITH) are not executed; on an empty database they cannot change the schema. ATTACH, DETACH, VACUUM INTO, load_extension, recursive queries and PRAGMAs other than foreign_keys/defer_foreign_keys are refused. Postgres and MySQL SQL, and Knex and other code-defined migrations, are declared only: their applied schema is unknown.",
  "Comparison of declared and applied: columns (type, nullability, default, generated), primary key, foreign keys (with actions; an omitted action is NO ACTION), unique column sets (constraint or unique index alike), other indexes by name and columns, and CHECK texts (read from the stored CREATE TABLE text, which no pragma exposes). A Drizzle schema is compared with the SQL migration set its drizzle.config names (or the one drizzle directory of its package); Drizzle types are compared as SQLite types, and `$defaultFn`/`$onUpdate` are application values, never database defaults.",
  "Enforcement: SQLite connection sites are Go `sql.Open`/`sqlx.Open` with a sqlite driver name, `new X(...)` where X is imported from better-sqlite3, node:sqlite or sqlite3, and Knex configs with a SQLite client. The foreign_keys setting is read from the DSN, from a string in the enclosing function or config object, or (Go) from a PRAGMA string in the same file. A setting made elsewhere (another function, a pool hook in another module) is not seen; a library's compiled-in default is never assumed. A foreign key is `database` only when every application SQLite site sets foreign_keys on, `not-enforced` when every one sets it off, and `unknown` otherwise; non-SQLite and dialect-less (Knex) schemas are `unknown`.",
  "ORM relations (Drizzle `relations()`) are recorded as declared by the ORM; they are never database constraints and never ownership.",
];

export function analyzeDataModel(rootPath: string, options: DataModelOptions = {}): DataModel {
  const root = repositoryRoot(rootPath);
  const walk = walkRepository(root);
  const unknowns: ModelNote[] = [];
  const repo = new Repo(root, new Set(walk.files.map((f) => f.path)), unknowns);
  const excluded: Array<{ path: string; reason: string }> = walk.skipped.filter((s) => s.reason === "excluded-directory").map((s) => ({ path: s.path, reason: "excluded directory (dependencies, build output or VCS)" }));
  const sources: DataModelSource[] = [];
  const schemas: DataModelSchema[] = [];
  const entities: DataModelEntity[] = [];
  const references: DataModelReference[] = [];
  const ormRelations: DataModelOrmRelation[] = [];
  const refused: Refusal[] = [];
  const failures: Failure[] = [];
  const sqlite = options.apply === false ? undefined : nodeSqlite();

  // --- Connections (decide enforcement)
  const connections: DataModelConnection[] = [];
  for (const f of walk.files) {
    if (f.path.endsWith(".go")) connections.push(...goConnections(repo, f.path));
    else if (CODE.test(f.path) && !f.path.endsWith(".d.ts")) connections.push(...jsConnections(repo, f.path));
  }
  const appSites = connections.filter((c) => c.role === "application");
  const enforcementFor = (dialect: Dialect): { enforced: Enforced; basis: string; sites: Cite[] } => {
    const sites = appSites.map((c) => ({ path: c.path, line: c.setAt?.line ?? c.line }));
    if (dialect !== "sqlite") return { enforced: "unknown", basis: dialect === "unknown" ? "the engine is chosen at run time; enforcement is not read for it" : `enforcement on ${dialect} is not read`, sites };
    if (!appSites.length) return { enforced: "unknown", basis: "no application SQLite connection site found", sites };
    if (appSites.every((c) => c.foreignKeys === "on")) return { enforced: "database", basis: "every application SQLite connection sets foreign_keys on", sites };
    if (appSites.every((c) => c.foreignKeys === "off")) return { enforced: "not-enforced", basis: "every application SQLite connection sets foreign_keys off", sites };
    return { enforced: "unknown", basis: appSites.some((c) => c.foreignKeys === "not-set") ? "an application SQLite connection does not set foreign_keys (the library default is not assumed)" : "application SQLite connections disagree", sites };
  };

  // --- Drizzle config: dialect and the schema -> out link
  const drizzleConfigs: Array<{ path: string; dialect?: string; schema: string[]; out?: string }> = [];
  for (const f of walk.files) {
    if (!/(^|\/)drizzle\.config\.[cm]?[jt]s$/.test(f.path)) continue;
    const t = repo.tokens(f.path);
    if (!t) continue;
    const dir = posix.dirname(f.path);
    const cfg: { path: string; dialect?: string; schema: string[]; out?: string } = { path: f.path, schema: [] };
    for (let i = 0; i < t.length; i++) {
      if (!(isId(t[i]) && isP(t[i + 1], ":"))) continue;
      const key = t[i]!.value;
      const v = t[i + 2];
      if (key === "dialect" && v?.kind === "str") cfg.dialect = v.value;
      if (key === "out" && v?.kind === "str") cfg.out = posix.join(dir, v.value);
      if (key === "schema" && v?.kind === "str") cfg.schema.push(posix.join(dir, v.value));
      if (key === "schema" && isP(v, "[")) for (const r of items(t, i + 2)) if (t[r[0]]?.kind === "str") cfg.schema.push(posix.join(dir, t[r[0]]!.value));
    }
    drizzleConfigs.push(cfg);
  }

  // --- SQL sets
  const sqlSets = new Map<string, string[]>();
  const sqlFiles = walk.files.filter((f) => /\.sql$/i.test(f.path));
  // A set is a migration directory with at least one DDL file; every SQL file of the set is part of it (data migrations too).
  const ddlSets = new Set(sqlFiles.filter((f) => DDL.test(repo.text(f.path) ?? "") && !dirs(f.path).some((d) => TEST_DIR.test(d))).map((f) => sqlSetOf(f.path)).filter((s): s is string => !!s));
  for (const f of sqlFiles) {
    const text = repo.text(f.path);
    const set0 = sqlSetOf(f.path);
    if (text === undefined || !(DDL.test(text) || (set0 && ddlSets.has(set0)))) continue;
    if (dirs(f.path).some((d) => TEST_DIR.test(d))) {
      excluded.push({ path: f.path, reason: "SQL with DDL in a test, fixture, seed or example directory" });
      continue;
    }
    const set = sqlSetOf(f.path);
    if (!set) {
      excluded.push({ path: f.path, reason: "SQL with DDL outside a migration or schema directory" });
      continue;
    }
    sqlSets.set(set, [...(sqlSets.get(set) ?? []), f.path]);
  }
  const appliedModels = new Map<string, { model: Model; result: AppliedResult }>();
  const declaredModels = new Map<string, Model>();
  for (const [set, paths] of [...sqlSets].sort((a, b) => cmp(a[0], b[0]))) {
    const ordered = [...paths].sort((a, b) => {
      const ba = BASELINE.test(a.slice(a.lastIndexOf("/") + 1)) && posix.dirname(a) === set;
      const bb = BASELINE.test(b.slice(b.lastIndexOf("/") + 1)) && posix.dirname(b) === set;
      return ba !== bb ? (ba ? -1 : 1) : cmp(a, b);
    });
    // Dialect: a dialect directory, a drizzle.config naming the set, or the SQL's own syntax.
    const segment = set.split("/").pop()!;
    let dialect: Dialect = DIALECT_DIR.test(segment) ? dialectOfName(segment) : "unknown";
    let dialectBasis = dialect !== "unknown" ? `directory ${segment}` : "";
    const cfg = drizzleConfigs.find((c) => c.out === set);
    if (dialect === "unknown" && cfg?.dialect) {
      dialect = dialectOfName(cfg.dialect === "turso" ? "sqlite" : cfg.dialect);
      dialectBasis = `${cfg.path} dialect "${cfg.dialect}"`;
    }
    if (dialect === "unknown") {
      const all = ordered.map((p) => repo.text(p) ?? "").join("\n");
      if (/\bAUTO_INCREMENT\b|\bENGINE\s*=/i.test(all)) dialect = "mysql";
      else if (/\b(BIGSERIAL|SERIAL|JSONB|TIMESTAMPTZ)\b|::\w|\$\$/i.test(all)) dialect = "postgres";
      else if (/\bAUTOINCREMENT\b|\bWITHOUT\s+ROWID\b|\bSTRICT\b/i.test(all)) dialect = "sqlite";
      dialectBasis = dialect === "unknown" ? "not determined" : "syntax of the SQL";
    }
    // A Drizzle journal's order, when present, must agree with the lexical order.
    const journal = repo.text(`${set}/meta/_journal.json`);
    if (journal) {
      try {
        const tags = ((JSON.parse(journal) as { entries?: Array<{ tag?: string; idx?: number }> }).entries ?? []).slice().sort((a, b) => (a.idx ?? 0) - (b.idx ?? 0)).map((e) => `${set}/${e.tag}.sql`);
        const lexical = ordered.filter((p) => posix.dirname(p) === set);
        if (tags.join("\n") !== lexical.join("\n")) unknowns.push({ path: `${set}/meta/_journal.json`, line: 1, text: `${tags.length} journal entries, ${lexical.length} files`, reason: "the Drizzle journal's order or entries differ from the files' lexical order" });
      } catch {
        unknowns.push({ path: `${set}/meta/_journal.json`, line: 1, text: "", reason: "journal is not JSON" });
      }
    }
    const declared: Model = new Map();
    const temp = new Set<string>();
    const files: Array<{ path: string; text: string; statements: SqlStatement[] }> = [];
    ordered.forEach((path, order) => {
      const text = repo.text(path) ?? "";
      const counts: StatementCounts = { schema: 0, data: 0, other: 0, notModelled: 0 };
      const isBaseline = BASELINE.test(path.slice(path.lastIndexOf("/") + 1)) && posix.dirname(path) === set;
      sources.push({ kind: "sql", path, sha256: sha(text), schema: set, dialect, order, role: isBaseline ? "baseline" : "migration", statements: counts });
      let statements: SqlStatement[];
      try {
        statements = splitStatements(text, lexSql(text));
      } catch (error) {
        unknowns.push({ path, line: (error as { line?: number }).line ?? 0, text: "", reason: `SQL not read: ${(error as Error).message}` });
        return;
      }
      files.push({ path, text, statements });
      applyDeclared(declared, text, statements, { path, notes: unknowns }, counts, temp);
    });
    declaredModels.set(set, declared);
    const schema: DataModelSchema = { id: set, kind: "sql", dialect, dialectBasis, sources: ordered, applied: { status: "not-applied" } };
    if (dialect !== "sqlite") schema.applied.reason = `dialect ${dialect}: only SQLite SQL is applied`;
    else if (options.apply === false) schema.applied.reason = "applying was turned off";
    else if (!sqlite) schema.applied.reason = "node:sqlite is not available in this Node";
    else {
      const result = applyToSqlite(sqlite, files);
      appliedModels.set(set, { model: result.model, result });
      refused.push(...result.refused);
      failures.push(...result.failures);
      schema.applied = { status: "applied", sqlite: result.sqliteVersion, executed: result.executed, skippedData: result.skipped.data, refused: result.refused.length, failed: result.failures.length, onlyApplied: [...result.model.values()].filter((e) => !declared.has(e.name.toLowerCase())).map((e) => e.name).sort(cmp) };
    }
    schemas.push(schema);
  }

  // --- Drizzle schemas
  const drizzleFiles = walk.files.filter((f) => CODE.test(f.path) && !f.path.endsWith(".d.ts") && /\b(sqliteTable|pgTable|mysqlTable)\s*\(/.test(repo.text(f.path) ?? ""));
  const drizzleTables: DrizzleTable[] = [];
  const drizzleRelations: Array<{ toks: Token[]; at: number; line: number; path: string }> = [];
  for (const f of drizzleFiles) {
    if (isTestPath(f.path)) {
      excluded.push({ path: f.path, reason: "Drizzle tables in a test file or directory" });
      continue;
    }
    const r = readDrizzleFile(repo, f.path, unknowns);
    drizzleTables.push(...r.tables);
    drizzleRelations.push(...r.relations.map((x) => ({ ...x, path: f.path })));
    const text = repo.text(f.path) ?? "";
    const cfg = drizzleConfigs.find((c) => c.schema.some((s) => s === f.path || f.path.startsWith(`${s.replace(/\/?\*.*$/, "")}/`)));
    const dialect: Dialect = r.tables.some((t) => t.fn === "sqliteTable") ? "sqlite" : r.tables.some((t) => t.fn === "pgTable") ? "postgres" : "mysql";
    sources.push({ kind: "drizzle", path: f.path, sha256: sha(text), schema: cfg ? `drizzle:${cfg.path}` : f.path, dialect, role: "schema" });
  }
  const tableByConst = new Map<string, DrizzleTable[]>();
  for (const t of drizzleTables) tableByConst.set(t.constName, [...(tableByConst.get(t.constName) ?? []), t]);
  const constTable = (name: string, from: string) => {
    const all = tableByConst.get(name) ?? [];
    return all.find((t) => t.path === from) ?? (all.length === 1 ? all[0] : undefined);
  };
  const colOf = (t: DrizzleTable | undefined, key: string) => t?.columns.find((c) => c.key === key)?.field.name;
  const drizzleSchemaOf = (path: string) => sources.find((s) => s.kind === "drizzle" && s.path === path)!.schema;
  const drizzleModels = new Map<string, Model>();
  for (const dt of drizzleTables) {
    const schemaId = drizzleSchemaOf(dt.path);
    const model = drizzleModels.get(schemaId) ?? new Map<string, MEntity>();
    drizzleModels.set(schemaId, model);
    const e = newEntity(dt.name, { path: dt.path, line: dt.line });
    for (const c of dt.columns) {
      e.fields.push(c.field);
      if (c.pk) e.pk = { columns: [c.field.name], declaredAt: c.field.declaredAt };
      if (c.unique) e.uniques.push({ columns: [c.field.name], declaredAt: c.field.declaredAt, ...(c.unique.name ? { name: c.unique.name } : {}) });
      if (c.ref) {
        const target = constTable(c.ref.table, dt.path);
        const refCol = colOf(target, c.ref.key);
        if (!target || !refCol) unknowns.push({ path: dt.path, line: c.ref.line, text: `${c.ref.table}.${c.ref.key}`, reason: "Drizzle reference target is not a table const of the repository" });
        e.fks.push({ columns: [c.field.name], table: target?.name ?? `?${c.ref.table}`, refColumns: [refCol ?? `?${c.ref.key}`], declaredAt: { path: dt.path, line: c.ref.line }, ...(c.ref.onDelete ? { onDelete: c.ref.onDelete.toLowerCase() } : {}), ...(c.ref.onUpdate ? { onUpdate: c.ref.onUpdate.toLowerCase() } : {}) });
      }
    }
    if (dt.extras) drizzleExtras(repo, dt, e, constTable, colOf, unknowns);
    if (model.has(dt.name.toLowerCase())) unknowns.push({ path: dt.path, line: dt.line, text: dt.name, reason: "Drizzle table name declared twice; the later declaration is kept" });
    model.set(dt.name.toLowerCase(), e);
  }
  for (const [schemaId, paths] of groupBy(sources.filter((s) => s.kind === "drizzle"), (s) => s.schema)) {
    const cfg = drizzleConfigs.find((c) => `drizzle:${c.path}` === schemaId);
    const dialect = paths[0]!.dialect;
    let against: string | undefined;
    let link = "";
    if (cfg?.out && sqlSets.has(cfg.out)) {
      against = cfg.out;
      link = `${cfg.path} out "${cfg.out}"`;
    } else {
      const pkgDir = (p: string) => {
        let d = posix.dirname(p);
        while (d && !repo.files.has(`${d}/package.json`)) d = posix.dirname(d);
        return d;
      };
      const mine = pkgDir(paths[0]!.path);
      const candidates = [...sqlSets.keys()].filter((s) => s.split("/").includes("drizzle") && pkgDir(`${s}/x.sql`) === mine);
      if (candidates.length === 1) {
        against = candidates[0];
        link = "the one drizzle SQL directory of the same package";
      }
    }
    const schema: DataModelSchema = { id: schemaId, kind: "drizzle", dialect, dialectBasis: "Drizzle table function", sources: paths.map((p) => p.path).sort(cmp), applied: { status: "not-applied" } };
    const applied = against ? appliedModels.get(against) : undefined;
    if (against && applied) {
      const declared = drizzleModels.get(schemaId)!;
      schema.applied = { status: "applied", against, link, onlyApplied: [...applied.model.values()].filter((e) => !declared.has(e.name.toLowerCase())).map((e) => e.name).sort(cmp) };
    } else schema.applied.reason = against ? `the SQL set ${against} was not applied` : "no SQL migration set is linked to this Drizzle schema; code is never run";
    schemas.push(schema);
  }
  for (const rel of drizzleRelations) {
    const schemaId = drizzleSchemaOf(rel.path);
    const t = rel.toks;
    const args = items(t, rel.at);
    const fromConst = args[0] && isId(t[args[0][0]]) ? t[args[0][0]]!.value : undefined;
    const from = fromConst ? constTable(fromConst, rel.path) : undefined;
    const fv = args[1] ? fnValue(t, args[1]) : undefined;
    if (!from || !fv) {
      unknowns.push({ path: rel.path, line: rel.line, text: fromConst ?? "", reason: "relations() not read: the table or the callback is not literal" });
      continue;
    }
    let obj = fv.body[0];
    if (isP(t[obj], "(")) obj++;
    if (!isP(t[obj], "{")) continue;
    for (const en of entries(t, obj)) {
      const { calls } = chain(t, en.value[0], en.value[1]);
      const c = calls[0];
      if (!c || (c.name !== "one" && c.name !== "many")) continue;
      const toConst = c.args[0] && isId(t[c.args[0][0]]) ? t[c.args[0][0]]!.value : "?";
      const to = constTable(toConst, rel.path);
      const r: DataModelOrmRelation = { schema: schemaId, declaredBy: "orm-relation", from: from.name, name: en.key, kind: c.name, to: to?.name ?? `?${toConst}`, declaredAt: { path: rel.path, line: en.line } };
      const opt = c.args[1];
      if (opt && isP(t[opt[0]], "{")) {
        for (const o of entries(t, opt[0])) {
          if ((o.key === "fields" || o.key === "references") && isP(t[o.value[0]], "[")) {
            r[o.key] = items(t, o.value[0]).map((x) => {
              const m = memberRef(t, x);
              return m ? (colOf(constTable(m.obj, rel.path), m.key) ?? `?${m.obj}.${m.key}`) : textOf(t, x);
            });
          }
          if (o.key === "relationName" && t[o.value[0]]?.kind === "str") r.relationName = t[o.value[0]]!.value;
        }
      }
      ormRelations.push(r);
    }
  }

  // --- Knex migrations
  const knexDirs = new Map<string, string[]>();
  for (const f of walk.files) {
    if (!CODE.test(f.path) || f.path.endsWith(".d.ts")) continue;
    const text = repo.text(f.path);
    if (!text || !KNEX_SCHEMA_RE.test(text)) continue;
    if (isTestPath(f.path)) {
      excluded.push({ path: f.path, reason: "Knex schema builder in a test file or directory" });
      continue;
    }
    if (!dirs(f.path).some((d) => /^migrations?$/i.test(d))) {
      excluded.push({ path: f.path, reason: "Knex schema builder outside a migrations directory" });
      continue;
    }
    const dir = posix.dirname(f.path);
    knexDirs.set(dir, [...(knexDirs.get(dir) ?? []), f.path]);
  }
  const knexModels = new Map<string, { model: Model; unresolved: Set<string> }>();
  for (const [dir, paths] of [...knexDirs].sort((a, b) => cmp(a[0], b[0]))) {
    const model: Model = new Map();
    const unresolved = new Set<string>();
    const ordered = [...paths].sort(cmp);
    ordered.forEach((path, order) => {
      sources.push({ kind: "knex", path, sha256: sha(repo.text(path) ?? ""), schema: dir, dialect: "unknown", order, role: "migration" });
      readKnexFile(repo, path, model, unknowns, unresolved);
    });
    knexModels.set(dir, { model, unresolved });
    schemas.push({ id: dir, kind: "knex", dialect: "unknown", dialectBasis: "Knex migrations run on the engine the application is configured with", sources: ordered, applied: { status: "not-applied", reason: "code-defined migrations are never run" } });
  }

  // --- Entities and references
  const emit = (schemaId: string, kind: DeclaredBy, dialect: Dialect, model: Model, applied: Model | undefined, mode: CompareMode, against: string | undefined, notAppliedReason: string, unresolved?: Set<string>) => {
    const enforcement = enforcementFor(kind === "knex" ? "unknown" : dialect);
    for (const e of model.values()) {
      const pkCols = new Set((e.pk?.columns ?? []).map((c) => c.toLowerCase()));
      const singleUnique = new Set(e.uniques.filter((u) => u.columns.length === 1).map((u) => u.columns[0]!.toLowerCase()));
      const a = applied?.get(e.name.toLowerCase());
      const differences = applied ? (a ? compareEntities(e, a, model, applied, mode) : ["table: declared, absent from the applied schema"]) : undefined;
      entities.push({
        schema: schemaId,
        name: e.name,
        ...(unresolved?.has(e.name.toLowerCase()) ? { nameResolved: false as const } : {}),
        declaredBy: [kind],
        declaredAt: [...e.declaredAt].sort(byPath),
        fields: e.fields.map((f) => ({
          name: f.name,
          type: f.type,
          nullable: !f.notNull,
          ...(f.default ? { default: f.default } : {}),
          ...(f.applicationDefault ? { applicationDefault: true as const } : {}),
          ...(f.applicationOnUpdate ? { applicationOnUpdate: true as const } : {}),
          ...(f.generated ? { generated: f.generated } : {}),
          ...(f.autoIncrement ? { autoIncrement: true as const } : {}),
          ...(f.enum ? { enum: f.enum } : {}),
          ...(pkCols.has(f.name.toLowerCase()) ? { primaryKey: true as const } : {}),
          ...(singleUnique.has(f.name.toLowerCase()) ? { unique: true as const } : {}),
          declaredAt: f.declaredAt,
        })),
        primaryKey: e.pk ? { ...(e.pk.name ? { name: e.pk.name } : {}), columns: e.pk.columns, declaredAt: e.pk.declaredAt } : null,
        uniques: e.uniques.map((u) => ({ ...(u.name ? { name: u.name } : {}), columns: u.columns, declaredAt: u.declaredAt })).sort((x, y) => cmp(x.columns.join(","), y.columns.join(",")) || byPath(x.declaredAt, y.declaredAt)),
        indexes: e.indexes.map((x) => ({ name: x.name, columns: x.columns, unique: x.unique, ...(x.where ? { where: x.where } : {}), declaredAt: x.declaredAt })).sort((x, y) => cmp(x.name, y.name)),
        checks: e.checks.map((c) => ({ ...(c.name ? { name: c.name } : {}), text: c.text, ...(c.column ? { column: c.column } : {}), declaredAt: c.declaredAt })).sort((x, y) => byPath(x.declaredAt, y.declaredAt) || cmp(x.text, y.text)),
        applied: differences ? { status: differences.length ? "differs" : "matches", ...(against ? { against } : {}), ...(differences.length ? { differences } : {}) } : { status: "unknown", reason: notAppliedReason },
      });
      for (const fk of e.fks) {
        const parent = model.get(fk.table.toLowerCase());
        const implicit = !fk.refColumns.length;
        const toCols = implicit ? (parent?.pk?.columns ?? []) : fk.refColumns;
        let appliedState: DataModelReference["applied"] = "unknown";
        if (applied) {
          const sig = (x: MFk, m: Model) => `${x.columns.join(",").toLowerCase()}>${x.table.toLowerCase()}(${(x.refColumns.length ? x.refColumns : (m.get(x.table.toLowerCase())?.pk?.columns ?? [])).join(",").toLowerCase()})/${(x.onDelete ?? "no action").toLowerCase()}/${(x.onUpdate ?? "no action").toLowerCase()}`;
          appliedState = a?.fks.some((x) => sig(x, applied) === sig(fk, model)) ? "present" : "absent";
        }
        references.push({
          schema: schemaId,
          from: { table: e.name, columns: fk.columns },
          to: { table: fk.table, columns: toCols },
          ...(implicit ? { toPrimaryKey: true as const } : {}),
          ...(fk.name ? { name: fk.name } : {}),
          ...(fk.onDelete ? { onDelete: fk.onDelete } : {}),
          ...(fk.onUpdate ? { onUpdate: fk.onUpdate } : {}),
          declaredBy: kind,
          declaredAt: fk.declaredAt,
          enforced: enforcement.enforced,
          enforcement: { basis: enforcement.basis, sites: enforcement.sites },
          applied: appliedState,
        });
      }
    }
  };
  for (const s of schemas) {
    if (s.kind === "sql") {
      const ap = appliedModels.get(s.id);
      emit(s.id, "sql", s.dialect, declaredModels.get(s.id)!, ap?.model, "sql", ap ? s.id : undefined, s.applied.reason ?? "not applied");
    } else if (s.kind === "drizzle") {
      const ap = s.applied.against ? appliedModels.get(s.applied.against) : undefined;
      emit(s.id, "drizzle", s.dialect, drizzleModels.get(s.id) ?? new Map(), s.applied.status === "applied" ? ap?.model : undefined, "drizzle", s.applied.against, s.applied.reason ?? "not applied");
    } else {
      const k = knexModels.get(s.id)!;
      emit(s.id, "knex", "unknown", k.model, undefined, "sql", undefined, s.applied.reason ?? "not applied", k.unresolved);
    }
  }

  const body = {
    format: DATA_MODEL_FORMAT,
    analyzer: DATA_MODEL_ANALYZER,
    schemas: schemas.sort((a, b) => cmp(a.id, b.id)),
    sources: sources.sort((a, b) => cmp(a.schema, b.schema) || (a.order ?? 0) - (b.order ?? 0) || cmp(a.path, b.path)),
    entities: entities.sort((a, b) => cmp(a.schema, b.schema) || cmp(a.name, b.name)),
    references: references.sort((a, b) => cmp(a.schema, b.schema) || cmp(a.from.table, b.from.table) || cmp(a.from.columns.join(","), b.from.columns.join(",")) || cmp(a.to.table, b.to.table) || byPath(a.declaredAt, b.declaredAt)),
    ormRelations: ormRelations.sort((a, b) => cmp(a.schema, b.schema) || cmp(a.from, b.from) || cmp(a.name, b.name)),
    connections: connections.sort(byPath),
    refused: refused.sort((a, b) => byPath(a, b) || a.statement - b.statement),
    failures: failures.sort((a, b) => byPath(a, b) || a.statement - b.statement),
    unknowns: dedupe(unknowns).sort((a, b) => byPath(a, b) || cmp(a.reason, b.reason) || cmp(a.text, b.text)),
    excluded: excluded.sort((a, b) => cmp(a.path, b.path) || cmp(a.reason, b.reason)),
    limitations: LIMITATIONS,
  };
  return { ...body, digest: digestOf(body) };
}

function groupBy<T>(xs: T[], key: (x: T) => string): Array<[string, T[]]> {
  const m = new Map<string, T[]>();
  for (const x of xs) m.set(key(x), [...(m.get(key(x)) ?? []), x]);
  return [...m].sort((a, b) => cmp(a[0], b[0]));
}

function dedupe(notes: ModelNote[]): ModelNote[] {
  const seen = new Set<string>();
  return notes.filter((n) => {
    const k = `${n.path}\0${n.line}\0${n.reason}\0${n.text}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** Drizzle's third argument: `(t) => [index(...).on(...), unique().on(...), primaryKey({...}), foreignKey({...}), check(...)]`. */
function drizzleExtras(
  repo: Repo,
  dt: DrizzleTable,
  e: MEntity,
  constTable: (name: string, from: string) => DrizzleTable | undefined,
  colOf: (t: DrizzleTable | undefined, key: string) => string | undefined,
  notes: ModelNote[],
): void {
  const t = dt.toks;
  const fv = fnValue(t, dt.extras!);
  if (!fv) {
    notes.push({ path: dt.path, line: dt.line, text: textOf(t, dt.extras!).slice(0, 200), reason: "Drizzle table extras are not a function: not read" });
    return;
  }
  const p = fv.param;
  let elements: Range[] = [];
  let k = fv.body[0];
  if (fv.block) {
    while (k < fv.body[1] && !isId(t[k], "return")) k++;
    k++;
  }
  if (isP(t[k], "(")) k++;
  if (isP(t[k], "[")) elements = items(t, k);
  else if (isP(t[k], "{")) elements = entries(t, k).map((x) => x.value);
  const col = (r: Range): string => {
    const m = r[1] - r[0] === 3 && isId(t[r[0]]) && isP(t[r[0] + 1], ".") && isId(t[r[0] + 2]) ? { obj: t[r[0]]!.value, key: t[r[0] + 2]!.value } : undefined;
    if (m && m.obj === p) return colOf(dt, m.key) ?? `?${m.key}`;
    if (m) return colOf(constTable(m.obj, dt.path), m.key) ?? `?${m.obj}.${m.key}`;
    if (isId(t[r[0]], "sql") && t[r[0] + 1]?.kind === "tpl") return t[r[0] + 1]!.value;
    return textOf(t, r);
  };
  const colList = (r: Range | undefined) => (r && isP(t[r[0]], "[") ? items(t, r[0]).map(col) : []);
  for (const el of elements) {
    const { calls } = chain(t, el[0], el[1]);
    const c = calls[0];
    if (!c) continue;
    const at: Cite = { path: dt.path, line: c.line };
    const nameArg = c.args[0] && t[c.args[0][0]]?.kind === "str" ? t[c.args[0][0]]!.value : undefined;
    const on = calls.find((x) => x.name === "on");
    const onCols = on ? on.args.map(col) : [];
    switch (c.name) {
      case "index":
      case "uniqueIndex": {
        const where = calls.find((x) => x.name === "where");
        e.indexes.push({ name: nameArg ?? `${dt.name}_${onCols.join("_")}_index`, columns: onCols, unique: c.name === "uniqueIndex", ...(where && where.args[0] ? { where: col(where.args[0]) } : {}), declaredAt: at });
        break;
      }
      case "unique":
        e.uniques.push({ columns: onCols, declaredAt: at, ...(nameArg ? { name: nameArg } : {}) });
        break;
      case "primaryKey": {
        const o = c.args[0] && isP(t[c.args[0][0]], "{") ? entries(t, c.args[0][0]) : undefined;
        const cols = o ? colList(o.find((x) => x.key === "columns")?.value) : c.args.map(col);
        const n = o?.find((x) => x.key === "name");
        e.pk = { columns: cols, declaredAt: at, ...(n && t[n.value[0]]?.kind === "str" ? { name: t[n.value[0]]!.value } : {}) };
        break;
      }
      case "foreignKey": {
        const o = c.args[0] && isP(t[c.args[0][0]], "{") ? entries(t, c.args[0][0]) : [];
        const fr = o.find((x) => x.key === "foreignColumns");
        const firstTarget = fr && isP(t[fr.value[0]], "[") ? items(t, fr.value[0])[0] : undefined;
        const tm = firstTarget ? memberRef(t, firstTarget) : undefined;
        const target = tm ? constTable(tm.obj, dt.path) : undefined;
        const n = o.find((x) => x.key === "name");
        const fk: MFk = { columns: colList(o.find((x) => x.key === "columns")?.value), table: target?.name ?? `?${tm?.obj ?? ""}`, refColumns: colList(fr?.value), declaredAt: at };
        if (n && t[n.value[0]]?.kind === "str") fk.name = t[n.value[0]]!.value;
        const od = calls.find((x) => x.name === "onDelete");
        const ou = calls.find((x) => x.name === "onUpdate");
        if (od?.args[0] && t[od.args[0][0]]?.kind === "str") fk.onDelete = t[od.args[0][0]]!.value.toLowerCase();
        if (ou?.args[0] && t[ou.args[0][0]]?.kind === "str") fk.onUpdate = t[ou.args[0][0]]!.value.toLowerCase();
        if (!target) notes.push({ path: dt.path, line: c.line, text: textOf(t, el).slice(0, 200), reason: "Drizzle foreignKey target is not a table const of the repository" });
        e.fks.push(fk);
        break;
      }
      case "check":
        e.checks.push({ ...(nameArg ? { name: nameArg } : {}), text: c.args[1] ? col(c.args[1]) : "", declaredAt: at });
        break;
      default:
        notes.push({ path: dt.path, line: c.line, text: `${c.name}(…)`, reason: "Drizzle table extra not modelled" });
    }
  }
  void repo;
}
