import { describe, expect, it } from "vitest";
import { analyzeTypeScript, assessRepository } from "@appport/assessment";
import { buildGraph, checkFinding, cleanupReport, dataContract, diffEffects, columnDependents, operationEffects, ownershipOf, ownershipReport, resolveCitation, tableModifiers, unverifiedAccess, type Access, type CapabilityGraph, type Finding } from "../src/index.js";
import { lineOf, notesApp } from "./notes-app.js";

/**
 * A small tRPC + Drizzle + vitest application in Karakeep's shapes: a base procedure built through middlewares and a
 * scoped-procedure factory, a router mounted by key in the app router, a middleware that puts a service on the context and
 * one that loads a record, a repository querying Drizzle tables (one in a transaction), and vitest tests calling the
 * procedures through a caller alias.
 */
const FILES: Record<string, string> = {
  "package.json": `{ "name": "kk-notes", "private": true }\n`,
  "packages/db/package.json": `{ "name": "@kk/db" }\n`,
  "packages/db/schema.ts": `import { sqliteTable, text } from "drizzle-orm/sqlite-core";

export const users = sqliteTable("user", {
  id: text("id").notNull().primaryKey(),
});

export const highlights = sqliteTable(
  "highlights",
  {
    id: text("id").notNull().primaryKey(),
    userId: text("userId").notNull(),
    color: text("color"),
  },
);

export const auditLog = sqliteTable("audit", { id: text("id") });
`,
  "packages/db/index.ts": `export type DB = { query: unknown };\n`,
  "packages/trpc/package.json": `{ "name": "@kk/trpc", "dependencies": { "@trpc/server": "^11.9.0", "@kk/db": "workspace:*" }, "devDependencies": { "vitest": "^4.1.11" } }\n`,
  "packages/trpc/lib/pages.ts": `// A program function named next: \`opts.next()\` must still not count as an unresolved call to it.
export function next(cursor: string) {
  return cursor;
}
`,
  "packages/trpc/lib/rateLimit.ts": `export function createRateLimitMiddleware<T>(config: { name: string }) {
  return async function rateLimitMiddleware(opts: { next: () => Promise<T> }) {
    if (!config.name) {
      return opts.next();
    }
    return opts.next();
  };
}
`,
  "packages/trpc/index.ts": `import { initTRPC, TRPCError } from "@trpc/server";
import { createRateLimitMiddleware } from "./lib/rateLimit";

const t = initTRPC.context<Context>().create({});
export const createCallerFactory = t.createCallerFactory;
export const router = t.router;
export const procedure = t.procedure.use(function rejectMutationsInReadOnlyModes(opts) {
  return opts.next();
});

export const authedProcedure = procedure
  .use(createRateLimitMiddleware({ name: "globalAuthed" }))
  .use(function isAuthed(opts) {
    const user = opts.ctx.user;
    if (!user?.id) {
      throw new TRPCError({ code: "UNAUTHORIZED" });
    }
    return opts.next({
      ctx: {
        user,
      },
    });
  });

function hasScope(scopes: string[], scope: string) {
  return scopes.includes(scope);
}

export function createScopedAuthedProcedure(resource: string) {
  return authedProcedure.use((opts) => {
    if (opts.ctx.auth?.type !== "apiKey") {
      return opts.next();
    }
    if (hasScope(opts.ctx.auth.scopes, resource)) {
      return opts.next();
    }
    throw new TRPCError({ code: "FORBIDDEN" });
  });
}
`,
  "packages/trpc/models/highlights.repo.ts": `import { eq } from "drizzle-orm";
import type { DB } from "@kk/db";
import { auditLog, highlights } from "@kk/db/schema";

export class HighlightsRepo {
  constructor(private db: DB) {}

  async get(id: string) {
    return await this.db.query.highlights.findFirst({ where: eq(highlights.id, id) });
  }

  async create(userId: string, color: string) {
    return await this.db.transaction(async (tx) => {
      const [row] = await tx.insert(highlights).values({ userId, color }).returning();
      return row;
    });
  }

  async delete(id: string) {
    const result = await this.db
      .delete(highlights)
      .where(eq(highlights.id, id))
      .returning();
    return result[0] ?? null;
  }

  async update(id: string, color: string) {
    return await this.db.update(highlights).set({ color }).where(eq(highlights.id, id));
  }

  async purge() {
    await this.db.delete(auditLog);
  }
}
`,
  "packages/trpc/models/highlights.service.ts": `import { TRPCError } from "@trpc/server";
import type { DB } from "@kk/db";
import { HighlightsRepo } from "./highlights.repo";

export class HighlightsService {
  private repo: HighlightsRepo;

  constructor(db: DB) {
    this.repo = new HighlightsRepo(db);
  }

  async get(userId: string, id: string) {
    const highlight = await this.repo.get(id);
    if (!highlight || highlight.userId !== userId) {
      throw new TRPCError({ code: "NOT_FOUND", message: "Highlight not found" });
    }
    return highlight;
  }

  async create(userId: string, color: string) {
    return await this.repo.create(userId, color);
  }

  async delete(highlight: { id: string }) {
    return await this.repo.delete(highlight.id);
  }

  async update(highlight: { id: string }, color: string) {
    return await this.repo.update(highlight.id, color);
  }
}
`,
  "packages/trpc/routers/schemas.ts": `import { z } from "zod";

export const zUpdateHighlightSchema = z.object({
  highlightId: z.string(),
  color: z.string().optional(),
});
`,
  "packages/trpc/routers/highlights.ts": `import { experimental_trpcMiddleware } from "@trpc/server";
import { z } from "zod";

import { createScopedAuthedProcedure, router } from "../index";
import { HighlightsService } from "../models/highlights.service";
import { zUpdateHighlightSchema } from "./schemas";

const highlightsProcedure = createScopedAuthedProcedure("highlights").use(
  (opts) => {
    return opts.next({
      ctx: {
        ...opts.ctx,
        highlightsService: new HighlightsService(opts.ctx.db),
      },
    });
  },
);

const ensureHighlightOwnership = experimental_trpcMiddleware<{
  ctx: HighlightsContext;
  input: { highlightId: string };
}>().create(async (opts) => {
  const highlight = await opts.ctx.highlightsService.get(
    opts.ctx.user.id,
    opts.input.highlightId,
  );
  return opts.next({
    ctx: {
      ...opts.ctx,
      highlight,
    },
  });
});

export const highlightsAppRouter = router({
  create: highlightsProcedure
    .input(z.object({ color: z.string() }))
    .mutation(async ({ input, ctx }) => {
      return await ctx.highlightsService.create(ctx.user.id, input.color);
    }),
  get: highlightsProcedure
    .input(z.object({ highlightId: z.string() }))
    .use(ensureHighlightOwnership)
    .query(({ ctx }) => {
      return ctx.highlight;
    }),
  delete: highlightsProcedure
    .input(z.object({ highlightId: z.string() }))
    .use(ensureHighlightOwnership)
    .mutation(async ({ ctx }) => {
      return await ctx.highlightsService.delete(ctx.highlight);
    }),
  update: highlightsProcedure
    .input(zUpdateHighlightSchema)
    .use(ensureHighlightOwnership)
    .mutation(async ({ input, ctx }) => {
      return await ctx.highlightsService.update(ctx.highlight, input.color);
    }),
});
`,
  "packages/trpc/routers/_app.ts": `import { router } from "../index";
import { highlightsAppRouter } from "./highlights";

export const appRouter = router({
  highlights: highlightsAppRouter,
});
export type AppRouter = typeof appRouter;
`,
  "packages/trpc/routers/highlights.test.ts": `import { describe, expect, test } from "vitest";

import type { CustomTestContext } from "../testUtils";

describe("Highlight Routes", () => {
  test<CustomTestContext>("delete highlight", async ({ apiCallers }) => {
    const api = apiCallers[0].highlights;
    const created = await api.create({ color: "yellow" });
    await api.delete({ highlightId: created.id });
    await expect(() => api.get({ highlightId: created.id })).rejects.toThrow(/not found/);
  });

  test<CustomTestContext>("update directly", async ({ apiCallers }) => {
    const res = await apiCallers[0].highlights.update({ highlightId: "h1", color: "blue" });
    expect(res.color).toEqual("blue");
  });

  test<CustomTestContext>("owner reads", async ({ apiCallers }) => {
    const ownerApi = apiCallers[0];
    await ownerApi.highlights.get({ highlightId: "h1" });
  });

  test("a set is not a caller", () => {
    const seen = new Set<string>();
    seen.delete("x");
  });
});
`,
};

const ROUTER = "packages/trpc/routers/highlights.ts";
const REPO = "packages/trpc/models/highlights.repo.ts";
const TEST = "packages/trpc/routers/highlights.test.ts";
const DELETE = "operation:trpc.highlights.delete";
const UPDATE = "operation:trpc.highlights.update";

function setup() {
  const app = notesApp(FILES);
  const assessment = assessRepository(app.repo, { scanner: 2 });
  const program = analyzeTypeScript(app.repo);
  const graph = buildGraph({ assessment, repo: app.repo, program, createdAt: "2026-12-16T00:00:00Z" });
  return { app, assessment, program, graph };
}

/** The application with an ownership predicate added to the highlight delete: `and(eq(id), eq(userId, ctx.user.id))`. */
function ownerPredicate(): Record<string, string> {
  return {
    ...FILES,
    [REPO]: FILES[REPO]!.replace('import { eq } from "drizzle-orm";', 'import { and, eq } from "drizzle-orm";').replace("async delete(id: string) {", "async delete(id: string, userId: string) {").replace(".where(eq(highlights.id, id))\n      .returning();", ".where(and(eq(highlights.id, id), eq(highlights.userId, userId)))\n      .returning();"),
    "packages/trpc/models/highlights.service.ts": FILES["packages/trpc/models/highlights.service.ts"]!.replace("async delete(highlight: { id: string }) {\n    return await this.repo.delete(highlight.id);", "async delete(highlight: { id: string }, userId: string) {\n    return await this.repo.delete(highlight.id, userId);"),
    [ROUTER]: FILES[ROUTER]!.replace("ctx.highlightsService.delete(ctx.highlight)", "ctx.highlightsService.delete(ctx.highlight, ctx.user.id)")
  };
}

const writes = (subject: string, table: string, citations: Finding["citations"]): Finding =>
  ({ id: `writes.${table}`, kind: "relationship", subject, relation: "writes", object: { kind: "data", key: `table:${table}`, label: table }, statement: `writes ${table}`, citations }) as Finding;

describe("tRPC + Drizzle + vitest program analysis", () => {
  it("reads procedures by their key path, with the middleware chain, the input schema and what the context holds", () => {
    const { program } = setup();
    expect(program.procedures.map((p) => `${p.id} ${p.type}`).sort()).toEqual(["highlights.create mutation", "highlights.delete mutation", "highlights.get query", "highlights.update mutation"]);
    const del = program.procedures.find((p) => p.id === "highlights.delete")!;
    expect(del.handler).toBe(`${ROUTER}:highlightsAppRouter.delete`);
    expect(del.base).toBe("t.procedure");
    expect(del.requirements.map((r) => r.text)).toEqual(['createScopedAuthedProcedure("highlights")']);
    // In the order tRPC runs them: the base procedure's, the factory's, the router's, then the procedure's own.
    expect(del.middleware.map((m) => m.name)).toEqual(["procedure.rejectMutationsInReadOnlyModes", "createRateLimitMiddleware(…)", "authedProcedure.isAuthed", "createScopedAuthedProcedure.use#1", "highlightsProcedure.use#1", "ensureHighlightOwnership"]);
    const rate = del.middleware[1]!;
    expect(rate.target).toBe("packages/trpc/lib/rateLimit.ts:createRateLimitMiddleware.rateLimitMiddleware");
    expect(rate.factory).toBe("packages/trpc/lib/rateLimit.ts:createRateLimitMiddleware");
    expect(del.middleware.at(-1)!.target).toBe(`${ROUTER}:ensureHighlightOwnership`);
    const inputLine = FILES[ROUTER]!.split("\n").findIndex((l, i, all) => l.includes(".input(z.object({ highlightId") && all[i - 1]!.includes("delete:")) + 1;
    expect(del.input).toEqual([{ schema: "z.object({highlightId:z.string()})", path: ROUTER, line: inputLine, fields: ["highlightId"] }]);
    const upd = program.procedures.find((p) => p.id === "highlights.update")!;
    expect(upd.input.map((i) => `${i.schema} ${i.fields?.join(",")}`)).toEqual(["zUpdateHighlightSchema highlightId,color"]);
    expect(upd.inputReads).toEqual(["color"]);
    expect(del.ctx).toEqual([
      { member: "user", setBy: "packages/trpc/index.ts:authedProcedure.isAuthed" },
      { member: "highlightsService", class: "HighlightsService", setBy: `${ROUTER}:highlightsProcedure.use#1` },
      { member: "highlight", setBy: `${ROUTER}:ensureHighlightOwnership` }
    ]);
    // The create procedure has no ownership middleware.
    expect(program.procedures.find((p) => p.id === "highlights.create")!.middleware.map((m) => m.name)).not.toContain("ensureHighlightOwnership");
  });

  it("resolves calls through the context, runs middlewares before the handler, and reads Drizzle tables", () => {
    const { program } = setup();
    const call = (caller: string, target: string) => program.resolved.find((s) => s.caller.endsWith(caller) && s.targets.some((t) => t.endsWith(target)));
    expect(call("highlightsAppRouter.delete", "HighlightsService.delete")?.via).toBe("direct");
    // `opts.ctx.highlightsService.get` in a middleware, set by the middleware before it.
    expect(call(":ensureHighlightOwnership", "HighlightsService.get")?.via).toBe("direct");
    // tRPC calls each middleware: a dispatch from the handler.
    expect(call("highlightsAppRouter.delete", ":ensureHighlightOwnership")?.via).toBe("interface");
    expect(call("highlightsAppRouter.delete", "createRateLimitMiddleware.rateLimitMiddleware")?.callee).toBe(".use(createRateLimitMiddleware(…))");
    // A call in an inline middleware is the middleware's, not the enclosing factory's.
    expect(call("createScopedAuthedProcedure.use#1", ":hasScope")).toBeDefined();
    expect(call(":createScopedAuthedProcedure", ":hasScope")).toBeUndefined();
    // `opts.next()` is tRPC's continuation, `this.db.delete(table)` a query: neither is an unresolved call.
    expect(program.unresolved.filter((u) => /next|db\.delete|db\.update/.test(u.callee))).toEqual([]);
    const tables = program.tables.map((t) => `${t.symbol.split(":").pop()} ${t.operation} ${t.table} ${t.methods.join(".")}`).sort();
    expect(tables).toEqual([
      "HighlightsRepo.create write highlights insert.values.returning",
      "HighlightsRepo.delete write highlights delete.where.returning",
      "HighlightsRepo.get read highlights findFirst",
      "HighlightsRepo.purge write audit delete",
      "HighlightsRepo.update write highlights update.set.where"
    ]);
    expect(program.tableNames).toEqual({ auditLog: "audit", highlights: "highlights" });
  });

  it("links vitest tests to the procedures they call, through caller aliases, and keeps what they assert", () => {
    const { program } = setup();
    const callsOf = (name: string) => [...new Set(program.tests.find((t) => t.name === name)!.calls.map((c) => c.symbol.split(":").pop()))].sort();
    expect(callsOf("Highlight Routes > delete highlight")).toEqual(["highlightsAppRouter.create", "highlightsAppRouter.delete", "highlightsAppRouter.get"]);
    expect(callsOf("Highlight Routes > update directly")).toEqual(["highlightsAppRouter.update"]);
    expect(callsOf("Highlight Routes > owner reads")).toEqual(["highlightsAppRouter.get"]);
    expect(callsOf("Highlight Routes > a set is not a caller")).toEqual([]);
    const del = program.tests.find((t) => t.name === "Highlight Routes > delete highlight")!;
    expect(del.literal).toBe(true);
    expect(del.expects.map((e) => e.text)).toEqual(["await expect(() => api.get({ highlightId: created.id })).rejects.toThrow(/not found/);"]);
  });

  it("adds each procedure to the graph as an operation, with guards, tables, a call graph and its tests", () => {
    const { graph } = setup();
    const op = graph.nodes.find((n) => n.id === DELETE)!;
    expect(op.status).toBe("observed");
    expect(op.attributes.origin).toBe("program");
    expect((op.attributes.procedure as { type: string }).type).toBe("mutation");
    expect(graph.evidence.find((e) => e.id === op.evidence[0])!.kind).toBe("ts.trpc-procedure");
    const out = (from: string, kind: string) => graph.edges.filter((e) => e.from === from && e.kind === kind).map((e) => e.to).sort();
    expect(out("application:kk-notes", "exposes")).toContain(DELETE);
    expect(graph.edges.find((e) => e.from === DELETE && e.attributes.role === "handler")!.to).toBe(`function:${ROUTER}:highlightsAppRouter.delete`);
    expect(out(DELETE, "writes")).toEqual(["data:table:highlights"]);
    // The read is the ownership middleware's: on the path because tRPC runs it before the handler.
    expect(out(DELETE, "reads")).toEqual(["data:table:highlights"]);
    expect(out(DELETE, "writes")).not.toContain("data:table:audit");
    expect(out(DELETE, "covered-by")).toEqual([`test:${TEST}#Highlight Routes > delete highlight`]);
    expect(out(UPDATE, "covered-by")).toEqual([`test:${TEST}#Highlight Routes > update directly`]);
    const guards = graph.edges.filter((e) => e.from === DELETE && e.kind === "guarded-by").sort((a, b) => Number(a.attributes.order ?? 0) - Number(b.attributes.order ?? 0));
    expect(guards.map((g) => g.to)).toEqual([
      'authority:requirement:createScopedAuthedProcedure("highlights")',
      "authority:middleware:packages/trpc/index.ts:procedure.rejectMutationsInReadOnlyModes",
      "authority:middleware:packages/trpc/lib/rateLimit.ts:createRateLimitMiddleware.rateLimitMiddleware",
      "authority:middleware:packages/trpc/index.ts:authedProcedure.isAuthed",
      "authority:middleware:packages/trpc/index.ts:createScopedAuthedProcedure.use#1",
      `authority:middleware:${ROUTER}:highlightsProcedure.use#1`,
      `authority:middleware:${ROUTER}:ensureHighlightOwnership`
    ]);
    expect(graph.nodes.find((n) => n.id === `authority:middleware:${ROUTER}:ensureHighlightOwnership`)!.attributes.decides).toBe(`function:${ROUTER}:ensureHighlightOwnership`);
    expect(op.attributes.reachabilityComplete).toBe(true);
    expect(graph.nodes.find((n) => n.id === "data:table:highlights")!.attributes.names).toEqual(["highlights"]);
    // No operation is made twice.
    expect(graph.nodes.filter((n) => n.kind === "operation").map((n) => n.id).sort()).toEqual(["operation:trpc.highlights.create", DELETE, "operation:trpc.highlights.get", UPDATE]);
  });

  it("places citations on a procedure's path and checks claims against it", () => {
    const { app, graph } = setup();
    const at = (path: string, text: string) => lineOf(path, text, FILES);
    const rel = (op: string, c: { path: string; line: number; quote: string }) => resolveCitation(graph, app.repo, c, op).relation;
    expect(rel(DELETE, at(ROUTER, "return await ctx.highlightsService.delete(ctx.highlight)"))).toBe("handler");
    expect(rel(DELETE, at(REPO, ".delete(highlights)"))).toBe("transitive");
    // Through a middleware tRPC runs: dispatch.
    expect(rel(DELETE, at(REPO, "this.db.query.highlights.findFirst"))).toBe("dispatch");
    expect(rel(DELETE, at(REPO, "this.db.delete(auditLog)"))).toBe("unreached");
    expect(checkFinding(graph, app.repo, writes(DELETE, "highlights", [at(REPO, ".delete(highlights)")])).reasons).toEqual([]);
    expect(checkFinding(graph, app.repo, writes(DELETE, "audit", [at(REPO, "this.db.delete(auditLog)")])).reasons.join("; ")).toMatch(/does not reach/);
    const covered = (citation: { path: string; line: number; quote: string }): Finding => ({ id: "covered", kind: "relationship", subject: UPDATE, relation: "covered-by", object: `test:${TEST}#Highlight Routes > update directly`, statement: "calls it", citations: [citation] }) as Finding;
    expect(checkFinding(graph, app.repo, covered(at(TEST, "apiCallers[0].highlights.update("))).reasons).toEqual([]);
    expect(checkFinding(graph, app.repo, covered(at(TEST, "expect(res.color)"))).reasons.join("; ")).toMatch(/calls update/);
  });

  it("leaves a NestJS program's output without procedures, and the analysis deterministic", () => {
    const { app, program } = setup();
    expect(analyzeTypeScript(app.repo).digest).toBe(program.digest);
    const nest = notesApp({ "package.json": `{ "name": "n" }\n`, "src/a.ts": `export class A {\n  run(): void {\n    this.go();\n  }\n  go(): void {}\n}\n` });
    const p = analyzeTypeScript(nest.repo);
    expect(p.procedures).toEqual([]);
    expect(p.analyzer).toBe("appworks-ts-program@5");
  });
});

describe("record-level effects: filters and where their values come from", () => {
  type Via = { function: string; effect: string; filter?: { status: string; all?: Array<{ column: string; op: string; value?: { expression: string; sources?: Array<{ kind: string; expression: string; rule?: string; setBy?: string; through: string[] }> } }> }; sets?: { columns: string[] } };
  const via = (graph: ReturnType<typeof buildGraph>, op: string, kind: string, table: string) => (graph.edges.find((e) => e.id === `${kind}:${op}->data:table:${table}`)?.attributes.via ?? []) as Via[];

  it("keeps a delete's filter as written and traces its value to the record a middleware loaded, not to the principal", () => {
    const { graph } = setup();
    const del = via(graph, DELETE, "writes", "highlights").find((v) => v.effect === "delete")!;
    expect(del.function).toBe(`${REPO}:HighlightsRepo.delete`);
    expect(del.filter!.status).toBe("read");
    expect(del.filter!.all!.map((c) => `${c.column} ${c.op} ${c.value?.expression}`)).toEqual(["highlights.id = id"]);
    const [source] = del.filter!.all![0]!.value!.sources!;
    expect(source).toMatchObject({ kind: "context", expression: "ctx.highlight.id", setBy: `${ROUTER}:ensureHighlightOwnership` });
    expect(source!.through).toEqual(["HighlightsRepo.delete: id", "HighlightsService.delete: highlight.id", "highlightsAppRouter.delete: ctx.highlight.id"]);
    // The middleware's read of the same table is filtered by the request input.
    const get = via(graph, DELETE, "reads", "highlights").find((v) => v.function.endsWith("HighlightsRepo.get"))!;
    expect(get.filter!.all![0]!.value!.sources![0]).toMatchObject({ kind: "input", expression: "opts.input.highlightId", rule: "tRPC middleware opts.input" });
    // An insert has no filter: it says which columns it sets.
    const create = via(graph, "operation:trpc.highlights.create", "writes", "highlights")[0]!;
    expect(create.effect).toBe("insert");
    expect(create.filter).toBeUndefined();
    expect(create.sets!.columns).toEqual(["userId", "color"]);
  });

  it("sees an ownership predicate added to a delete, its value traced to ctx.user, and sees it gone when removed", () => {
    const withOwner = ownerPredicate();
    expect(withOwner[REPO]).not.toBe(FILES[REPO]);
    const app = notesApp(withOwner);
    const graph = buildGraph({ assessment: assessRepository(app.repo, { scanner: 2 }), repo: app.repo, program: analyzeTypeScript(app.repo), createdAt: "2026-12-16T00:00:00Z" });
    const del = via(graph, DELETE, "writes", "highlights").find((v) => v.effect === "delete")!;
    expect(del.filter!.all!.map((c) => `${c.column} ${c.op} ${c.value?.expression}`)).toEqual(["highlights.id = id", "highlights.userId = userId"]);
    expect(del.filter!.all![1]!.value!.sources).toEqual([
      { kind: "principal", expression: "ctx.user.id", rule: "ctx.user (the request context's user)", setBy: "packages/trpc/index.ts:authedProcedure.isAuthed", through: ["HighlightsRepo.delete: userId", "HighlightsService.delete: userId", "highlightsAppRouter.delete: ctx.user.id"] }
    ]);
    // The unmodified application: no such predicate, and nothing claims one.
    const { graph: before } = setup();
    const plain = via(before, DELETE, "writes", "highlights").find((v) => v.effect === "delete")!;
    expect(plain.filter!.all!.some((c) => c.column === "highlights.userId")).toBe(false);
  });
});

describe("impact queries over record-level effects", () => {
  const owned = () => {
    const app = notesApp(ownerPredicate());
    return buildGraph({ assessment: assessRepository(app.repo, { scanner: 2 }), repo: app.repo, program: analyzeTypeScript(app.repo), createdAt: "2026-12-16T00:00:00Z" });
  };

  it("answers what an operation does to records, and which operations modify a table", () => {
    const { graph } = setup();
    const del = operationEffects(graph, DELETE);
    expect(del.deletes.map((a) => `${a.table} ${a.function.split(":").pop()}`)).toEqual(["highlights HighlightsRepo.delete"]);
    expect(del.creates).toEqual([]);
    expect(del.reads.map((a) => a.table)).toContain("highlights");
    const mods = tableModifiers(graph, "highlights");
    expect(mods.operations.map((o) => `${o.operation} ${o.effects.join(",")}`)).toEqual(expect.arrayContaining([`${DELETE} delete`, `${UPDATE} update`, "operation:trpc.highlights.create insert"]));
  });

  it("reports a delete filtered by a middleware-loaded record as not filtered by the principal, and the mutated one as filtered", () => {
    const { graph } = setup();
    const before = ownershipReport(graph).operations.find((o) => o.operation === DELETE)!;
    expect(before.verdict).toBe("no write filtered by the principal");
    expect(before.guards.length).toBeGreaterThan(0);
    expect(unverifiedAccess(graph).operations.map((o) => o.operation)).toContain(DELETE);

    const after = owned();
    const report = ownershipReport(after).operations.find((o) => o.operation === DELETE)!;
    expect(report.verdict).toBe("every write filtered by the principal");
    expect(report.writes[0]!.ownership).toMatchObject({ kind: "principal-filter", conditions: [{ column: "highlights.userId" }] });
    expect(unverifiedAccess(after).operations.map((o) => o.operation)).not.toContain(DELETE);
    // The column the predicate uses now has a dependent the original did not.
    const uses = (g: CapabilityGraph) => columnDependents(g, "highlights", "userId").uses.filter((u) => u.access.operation === DELETE && u.access.effect === "delete");
    expect(uses(graph)).toEqual([]);
    expect(uses(after).map((u) => u.in)).toEqual([["filter highlights.userId ="]]);
  });

  it("projects a data contract that is reproducible and moves with a predicate, and a diff that names the change", () => {
    const { graph } = setup();
    const contract = dataContract(graph);
    expect(dataContract(setup().graph).digest).toBe(contract.digest);
    const del = contract.operations.find((o) => o.operation === DELETE)!;
    expect(del.deletes.map((d) => `${d.table} ${d.principal}`)).toEqual(["highlights no-principal-filter"]);
    expect(del.principal).toBe("no write filtered by the principal");
    expect(contract.unverified.operationsWithoutPrincipalFilter).toContain(DELETE);
    expect(contract.scope.provesAuthorization).toBe(false);
    const after = owned();
    expect(dataContract(after).digest).not.toBe(contract.digest);
    expect(dataContract(after).operations.find((o) => o.operation === DELETE)!.deletes.map((d) => d.principal)).toEqual(["principal-filter"]);
    const d = diffEffects(graph, after);
    expect(d.principalGained.map((c) => `${c.operation} ${c.table} ${c.effect}`)).toEqual([`${DELETE} highlights delete`]);
    expect(diffEffects(after, graph).principalLost.map((c) => c.operation)).toEqual([DELETE]);
    expect(diffEffects(graph, setup().graph)).toEqual({ added: [], removed: [], changed: [], principalLost: [], principalGained: [], nowEveryRow: [] });
  });

  const access = (over: Partial<Access>): Access => ({ operation: "operation:x", table: "t", relation: "writes", status: "inferred", effect: "delete", function: "f", depth: 0, path: "a.go", line: 1, ...over });
  const cond = (column: string, sources: Array<{ kind: string; expression: string }>, extra: object = {}) => ({ column, op: "=", value: { expression: "v", kind: "expression", sources: sources.map((s) => ({ ...s, through: [] })) }, ...extra });

  it("never reads an untraced value as 'not the principal'", () => {
    expect(ownershipOf(access({ filter: { status: "read", all: [cond("id", [{ kind: "unresolved", expression: "clause" }])], unresolved: [] } })).kind).toBe("unknown");
    expect(ownershipOf(access({ filter: { status: "read", all: [cond("id", [{ kind: "input", expression: "input.id" }])], unresolved: [] } })).kind).toBe("no-principal-filter");
    expect(ownershipOf(access({ filter: { status: "read", all: [cond("id", [{ kind: "input", expression: "input.id" }])], unresolved: ["{where}"] } })).kind).toBe("unknown");
    expect(ownershipOf(access({ filter: { status: "not-read", reason: "built in a variable" } })).kind).toBe("unknown");
    expect(ownershipOf(access({ filter: { status: "none" } }))).toMatchObject({ kind: "no-principal-filter", filter: "none" });
    // The principal under a runtime condition, or on one call path of two, is conditional, not established.
    expect(ownershipOf(access({ filter: { status: "read", all: [cond("user_id", [{ kind: "principal", expression: "ctx.user.id" }], { when: "if (mine)" })], unresolved: [] } })).kind).toBe("conditional-principal-filter");
    expect(ownershipOf(access({ filter: { status: "read", all: [cond("user_id", [{ kind: "principal", expression: "ctx.user.id" }, { kind: "input", expression: "input.userId" }])], unresolved: [] } })).kind).toBe("conditional-principal-filter");
  });

  it("separates cleanup the application does from cascades the database enforces, and says what a failed cleanup leaves", () => {
    const via = (table: string, transaction?: object) => ({ function: "f:deleteAll", depth: 1, effect: "delete", path: "s.ts", line: 1, filter: { status: "read", all: [{ column: table === "memo" || table === "space" ? "id" : "memo_id", op: "=" }], unresolved: [] }, ...(transaction ? { transaction } : {}) });
    const graph = (transaction?: object) =>
      ({
        digest: "g",
        nodes: [],
        edges: [
          ...["memo", "reaction", "memo_share", "space"].map((t) => ({ id: `w${t}`, kind: "writes", from: "operation:del", to: `data:table:${t}`, status: "inferred", attributes: { via: [via(t, transaction)] } })),
          { id: "r", kind: "references", from: "data:table:memo_share", to: "data:table:memo", status: "observed", attributes: { foreignKeys: [{ onDelete: "cascade", enforced: "database" }] } }
        ]
      }) as unknown as CapabilityGraph;
    const [plain] = cleanupReport(graph(), "memo").operations;
    expect(plain!.cleanup.map((c) => `${c.table} ${c.relation} ${c.declaredCascade}`)).toEqual(["memo_share declared enforced", "reaction by-name none declared"]);
    expect(plain!.alsoDeletes).toEqual(["space"]);
    expect(plain!.ifCleanupFails).toMatch(/outside any transaction/);
    expect(cleanupReport(graph({ kind: "handle", name: "tx" }), "memo").operations[0]!.ifCleanupFails).toMatch(/^every delete runs in a transaction/);
  });
});
