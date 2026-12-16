/**
 * Where a query filter's values come from, for one operation.
 *
 * The program reader keeps each filter as written (`eq(highlights.id, id)`). Here, for an operation, each value is
 * followed back through the calls that reach the query: a parameter becomes the argument its callers pass, until the
 * value is something this reader can name. What a value can be named:
 *
 * - `principal`: rooted at the request context's user (`ctx.user`, `this.ctx.user`) or at a handler parameter a
 *   user-injecting decorator fills (`@RequestUser() user`, `@RequestUserId() userId`). Which rule matched is kept: the rule is a reading of names,
 *   not a check that the context really holds the authenticated user.
 * - `input`: rooted at the request's input (`input` of a tRPC handler, a `@Param`/`@Body`/`@Query` parameter).
 * - `context`: a value a middleware or guard put on the request context (`ctx.highlight`, set by
 *   `ensureHighlightOwnership`), or a parameter another decorator fills. What it holds is the middleware's business.
 * - `literal`, `column`, `subquery`: as the filter states them.
 * - `derived`: a call's result over traced arguments (`actorUserId(ctx.actor)`); the call's meaning is not read.
 * - `generated`, `database` (Go analysis only): a value the application generates (a uuid, the clock), or one read
 *   from the database by the operation (`from`: the values the row was read by). Neither is the principal, whatever key
 *   the row was read by.
 * - `unresolved`: anything else (a local, a parameter with no caller in this operation, a destructured argument). Never
 *   guessed.
 *
 * Every source carries `through`: the steps from the query back to where the value was named.
 */
import type { TsProgram } from "@appport/assessment";

export interface FilterSource {
  kind: "principal" | "input" | "context" | "literal" | "column" | "subquery" | "derived" | "generated" | "database" | "unresolved";
  /** The value at the point it was named (`ctx.user.id`, `input.highlightId`, `ctx.highlight.id`). */
  expression: string;
  /** For `principal`, `input` and `context`: the naming rule or decorator that matched. */
  rule?: string;
  /** For `context` (and `principal` from `ctx.user`): the middleware that sets the member, if known. */
  setBy?: string;
  /** For `derived`: the sources of the call's arguments. For `database`: the values the row was read by. */
  from?: FilterSource[];
  /** One of several values found for it: on some paths the value is another source. */
  conditional?: boolean;
  /** Where the value was named, for sources read from a Go analysis (`path:line`). */
  at?: string;
  /** The steps, from the query outwards: `HighlightsRepo.delete: id`, `HighlightsService.delete: highlight.id`, … */
  through: string[];
}

export interface TraceScope {
  /** Parameters of each function, by `function:` id. */
  params: Map<string, Array<{ name: string; decorators: string[] }>>;
  /** For each function reached by the operation, the call sites into it from functions the operation reaches. */
  callers: Map<string, Array<{ caller: string; args: string[] }>>;
  /** The operation's handler (`function:` id). */
  handler: string;
  /** tRPC middlewares of the operation (`function:` ids): tRPC calls them with `opts`, not a function of the program. */
  middlewares?: Set<string>;
  /** tRPC: what the procedure's middlewares put on the context. */
  ctx?: Array<{ member: string; class?: string; setBy: string }>;
}

const PRINCIPAL_DECORATORS = /^(RequestUser|CurrentUser|AuthUser|SessionUser|AuthenticatedUser)(Id)?$/;
const INPUT_DECORATORS = /^(Param|Body|Query|Headers|UploadedFile|UploadedFiles)$/;
const LIMIT = 10;

const simple = (fn: string) => fn.replace(/^function:/, "").split(":").pop()!;

function normalize(expression: string): string {
  return expression.trim().replace(/^await\s+/, "").replace(/\?\./g, ".").replace(/!(?=[.\[]|$)/g, "").replace(/\s+as\s+[\w$.<>\[\]]+$/, "").trim();
}

/** Every source of `expression`, a value in function `fn` (a `function:` id), within the operation's scope. */
export function traceValue(expression: string, fn: string, scope: TraceScope, through: string[] = [], depth = 0, seen = new Set<string>()): FilterSource[] {
  const e = normalize(expression);
  const step = [...through, `${simple(fn)}: ${e}`];
  const key = `${fn}\0${e}`;
  if (seen.has(key) || depth > LIMIT) return [{ kind: "unresolved", expression: e, through: step }];
  seen = new Set(seen).add(key);
  if (/^('.*'|".*"|`[^`$]*`|-?\d+(\.\d+)?|true|false|null|undefined)$/.test(e)) return [{ kind: "literal", expression: e, through: step }];
  if (/^(this\.)?(opts\.)?ctx\.user(\.|$)/.test(e)) {
    const set = e.startsWith("this.") ? undefined : scope.ctx?.find((c) => c.member === "user");
    return [{ kind: "principal", expression: e, rule: e.startsWith("this.") ? "this.ctx.user (the context a model was built with)" : "ctx.user (the request context's user)", ...(set ? { setBy: set.setBy } : {}), through: step }];
  }
  const call = /^([A-Za-z_$][\w$.]*)\((.*)\)$/s.exec(e);
  if (call && balanced(call[2]!)) {
    const args = splitArgs(call[2]!);
    const from = args.flatMap((a) => traceValue(a, fn, scope, step, depth + 1, seen));
    return [{ kind: "derived", expression: e, ...(from.length ? { from } : {}), through: step }];
  }
  const m = /^([A-Za-z_$][\w$]*)(.*)$/s.exec(e);
  if (!m) return [{ kind: "unresolved", expression: e, through: step }];
  const [, root, rest] = m as unknown as [string, string, string];
  const params = scope.params.get(fn) ?? [];
  const index = params.findIndex((p) => p.name === root);
  const pattern = index < 0 ? params.findIndex((p) => /^[{[]/.test(p.name) && new RegExp(`(^|[{,\\s])${root.replace(/\$/g, "\\$")}(\\s*[,}=]|$)`).test(p.name)) : -1;
  if (index < 0 && pattern < 0) return [{ kind: "unresolved", expression: e, through: step }];
  const param = params[index >= 0 ? index : pattern]!;
  const principal = param.decorators.find((d) => PRINCIPAL_DECORATORS.test(d));
  if (principal) return [{ kind: "principal", expression: e, rule: `@${principal}() parameter`, through: step }];
  const input = param.decorators.find((d) => INPUT_DECORATORS.test(d));
  if (input) return [{ kind: "input", expression: e, rule: `@${input}() parameter`, through: step }];
  if (param.decorators.length) return [{ kind: "context", expression: e, rule: `@${param.decorators[0]}() parameter`, through: step }];
  const callers = scope.callers.get(fn) ?? [];
  // A tRPC middleware's `opts`: `opts.input` is the request input, `opts.ctx` the context as the middlewares before it left it.
  if (scope.middlewares?.has(fn) && index >= 0 && !callers.length) {
    if (/^\.input(\.|$)/.test(rest)) return [{ kind: "input", expression: e, rule: "tRPC middleware opts.input", through: step }];
    const member = /^\.ctx\.([A-Za-z_$][\w$]*)/.exec(rest)?.[1];
    const set = member ? scope.ctx?.find((c) => c.member === member) : undefined;
    if (set) return [{ kind: "context", expression: e, rule: `ctx.${member}`, setBy: set.setBy, through: step }];
  }
  if (fn === scope.handler || !callers.length) {
    // The operation's entry: a tRPC handler's `{ input, ctx }`.
    if (pattern >= 0 && root === "input") return [{ kind: "input", expression: e, rule: "tRPC procedure input", through: step }];
    if (pattern >= 0 && root === "ctx") {
      const member = /^\.([A-Za-z_$][\w$]*)/.exec(rest)?.[1];
      const set = member ? scope.ctx?.find((c) => c.member === member) : undefined;
      if (set) return [{ kind: "context", expression: e, rule: `ctx.${member}`, setBy: set.setBy, through: step }];
      return [{ kind: "unresolved", expression: e, through: [...step, `ctx.${member ?? ""} is not set by a middleware the reader knows`] }];
    }
    return [{ kind: "unresolved", expression: e, through: [...step, fn === scope.handler ? "a handler parameter the reader does not name" : "no caller in this operation"] }];
  }
  if (pattern >= 0) return [{ kind: "unresolved", expression: e, through: [...step, "a destructured parameter"] }];
  const out: FilterSource[] = [];
  for (const c of callers) {
    const arg = c.args[index];
    if (arg === undefined) {
      out.push({ kind: "unresolved", expression: e, through: [...step, `${simple(c.caller)} passes no argument ${index + 1}`] });
      continue;
    }
    if (/^\.\.\./.test(arg.trim())) {
      out.push({ kind: "unresolved", expression: e, through: [...step, `${simple(c.caller)} passes a spread`] });
      continue;
    }
    out.push(...traceValue(`${arg}${rest}`, c.caller, scope, step, depth + 1, seen));
  }
  return dedupe(out);
}

function balanced(s: string): boolean {
  let d = 0;
  for (const c of s) {
    if ("([{".includes(c)) d++;
    if (")]}".includes(c)) d--;
    if (d < 0) return false;
  }
  return d === 0;
}

function splitArgs(s: string): string[] {
  const out: string[] = [];
  let d = 0;
  let cur = "";
  let quote: string | undefined;
  for (const c of s) {
    if (quote) {
      cur += c;
      if (c === quote) quote = undefined;
      continue;
    }
    if (c === "'" || c === '"' || c === "`") quote = c;
    if ("([{".includes(c)) d++;
    if (")]}".includes(c)) d--;
    if (c === "," && d === 0) {
      if (cur.trim()) out.push(cur.trim());
      cur = "";
    } else cur += c;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function dedupe(list: FilterSource[]): FilterSource[] {
  const seen = new Set<string>();
  return list.filter((s) => {
    const k = JSON.stringify([s.kind, s.expression, s.rule, s.setBy, s.through]);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** The scope for tracing within one operation: the reached functions' parameters and the call sites between them. */
export function traceScope(program: TsProgram, reached: Set<string>, handler: string, ctx?: TraceScope["ctx"]): TraceScope {
  const middlewares = new Set(program.guards.filter((g) => g.decorator === "trpc.use" && `function:${g.symbol}` === handler && g.target).map((g) => `function:${g.target}`));
  const params = new Map<string, Array<{ name: string; decorators: string[] }>>();
  for (const f of program.functions) if (f.params && reached.has(`function:${f.symbol}`)) params.set(`function:${f.symbol}`, f.params);
  const callers = new Map<string, Array<{ caller: string; args: string[] }>>();
  for (const site of program.resolved) {
    const caller = `function:${site.caller}`;
    if (!reached.has(caller) || !site.args) continue;
    for (const target of site.targets) {
      const to = `function:${target}`;
      if (!reached.has(to)) continue;
      const list = callers.get(to) ?? [];
      if (!list.some((x) => x.caller === caller && x.args.join("\0") === site.args!.join("\0"))) list.push({ caller, args: site.args });
      callers.set(to, list);
    }
  }
  return { params, callers, handler, ...(middlewares.size ? { middlewares } : {}), ...(ctx ? { ctx } : {}) };
}
