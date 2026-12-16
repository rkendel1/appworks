import { describe, expect, it } from "vitest";
import { analyzeDataModel, analyzeTypeScript, assessRepository } from "@appport/assessment";
import { buildGraph, dataOverview, dataOverviewLines, dataTable, dataTableLines, diffGraphs, explain, explainLines, impact, summarize, type CapabilityGraph, type GraphEdge, type GraphNode } from "../src/index.js";
import { notesApp } from "./notes-app.js";

/**
 * A tRPC + Drizzle application in Karakeep's shapes, with its data model: a Drizzle schema, the SQL migrations generated
 * from it (one of them drifted from the schema), a better-sqlite3 connection that turns foreign keys on, relations(), and
 * procedures that delete highlights and bookmarks.
 */
const SCHEMA = `import { relations } from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const users = sqliteTable("user", {
  id: text("id").notNull().primaryKey(),
  email: text("email").notNull().unique(),
});

export const bookmarks = sqliteTable("bookmarks", {
  id: text("id").notNull().primaryKey(),
  userId: text("userId")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  title: text("title"),
});

export const highlights = sqliteTable("highlights", {
  id: text("id").notNull().primaryKey(),
  bookmarkId: text("bookmarkId")
    .notNull()
    .references(() => bookmarks.id, { onDelete: "cascade" }),
  userId: text("userId")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  color: text("color"),
});

export const lists = sqliteTable("lists", {
  id: text("id").notNull().primaryKey(),
  ownerId: text("ownerId").references(() => users.id, { onDelete: "set null" }),
});

export const tagsOnBookmarks = sqliteTable("tagsOnBookmarks", {
  bookmarkId: text("bookmarkId")
    .notNull()
    .references(() => bookmarks.id, { onDelete: "cascade" }),
  attachedAt: integer("attachedAt", { mode: "timestamp" }),
  attachedBy: text("attachedBy").notNull(),
});

export const notes = sqliteTable("notes", {
  id: text("id").notNull().primaryKey(),
  authorId: text("authorId").notNull(),
});

export const bookmarkTexts = sqliteTable("bookmarkTexts", {
  id: text("id")
    .notNull()
    .primaryKey()
    .references(() => bookmarks.id, { onDelete: "cascade" }),
  text: text("text"),
});

export const bookmarksRelations = relations(bookmarks, ({ one }) => ({
  text: one(bookmarkTexts, { fields: [bookmarks.id], references: [bookmarkTexts.id] }),
}));

export const notesRelations = relations(notes, ({ one }) => ({
  author: one(users, { fields: [notes.authorId], references: [users.id] }),
}));
`;

const MIGRATION_0 = `CREATE TABLE \`user\` (
\t\`id\` text PRIMARY KEY NOT NULL,
\t\`email\` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX \`user_email_unique\` ON \`user\` (\`email\`);--> statement-breakpoint
CREATE TABLE \`bookmarks\` (
\t\`id\` text PRIMARY KEY NOT NULL,
\t\`userId\` text NOT NULL,
\tFOREIGN KEY (\`userId\`) REFERENCES \`user\`(\`id\`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE \`highlights\` (
\t\`id\` text PRIMARY KEY NOT NULL,
\t\`bookmarkId\` text NOT NULL,
\t\`userId\` text NOT NULL,
\t\`color\` text,
\tFOREIGN KEY (\`bookmarkId\`) REFERENCES \`bookmarks\`(\`id\`) ON UPDATE no action ON DELETE cascade,
\tFOREIGN KEY (\`userId\`) REFERENCES \`user\`(\`id\`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE \`lists\` (
\t\`id\` text PRIMARY KEY NOT NULL,
\t\`ownerId\` text,
\tFOREIGN KEY (\`ownerId\`) REFERENCES \`user\`(\`id\`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE TABLE \`tagsOnBookmarks\` (
\t\`bookmarkId\` text NOT NULL,
\t\`attachedAt\` text,
\t\`attachedBy\` text,
\tFOREIGN KEY (\`bookmarkId\`) REFERENCES \`bookmarks\`(\`id\`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE \`bookmarkTexts\` (
\t\`id\` text PRIMARY KEY NOT NULL,
\t\`text\` text,
\tFOREIGN KEY (\`id\`) REFERENCES \`bookmarks\`(\`id\`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE \`notes\` (
\t\`id\` text PRIMARY KEY NOT NULL,
\t\`authorId\` text NOT NULL
);
`;
const MIGRATION_1 = "ALTER TABLE `bookmarks` ADD `title` text;\n";

const FILES: Record<string, string> = {
  "package.json": `{ "name": "kk-data", "private": true }\n`,
  "packages/db/package.json": `{ "name": "@kk/db", "dependencies": { "better-sqlite3": "11.0.0", "drizzle-orm": "0.44.0" } }\n`,
  "packages/db/schema.ts": SCHEMA,
  "packages/db/drizzle.config.ts": 'export default { dialect: "sqlite", schema: "./schema.ts", out: "./drizzle" };\n',
  "packages/db/drizzle/0000_init.sql": MIGRATION_0,
  "packages/db/drizzle/0001_title.sql": MIGRATION_1,
  "packages/db/drizzle/0002_scratch.sql": "CREATE TABLE `scratch` (`x` integer);\n--> statement-breakpoint\nDROP TABLE `scratch`;\n",
  "packages/db/drizzle/meta/_journal.json": JSON.stringify({ entries: [{ idx: 0, tag: "0000_init" }, { idx: 1, tag: "0001_title" }, { idx: 2, tag: "0002_scratch" }] }),
  "packages/db/sqlite.ts": 'import Database from "better-sqlite3";\nexport function open(filename: string) {\n  const sqlite = new Database(filename);\n  sqlite.pragma("foreign_keys = ON");\n  return sqlite;\n}\n',
  "packages/db/index.ts": "export type DB = { query: unknown };\n",
  "packages/trpc/package.json": `{ "name": "@kk/trpc", "dependencies": { "@trpc/server": "^11.9.0", "@kk/db": "workspace:*" } }\n`,
  "packages/trpc/index.ts": `import { initTRPC } from "@trpc/server";
const t = initTRPC.context<Context>().create({});
export const router = t.router;
export const procedure = t.procedure;
`,
  "packages/trpc/models/repo.ts": `import { eq } from "drizzle-orm";
import type { DB } from "@kk/db";
import { bookmarks, highlights, users } from "@kk/db/schema";

export class Repo {
  constructor(private db: DB) {}

  async getHighlight(id: string) {
    return await this.db.query.highlights.findFirst({ where: eq(highlights.id, id) });
  }

  async deleteHighlight(id: string) {
    await this.db.delete(highlights).where(eq(highlights.id, id));
  }

  async createHighlight(bookmarkId: string, userId: string) {
    await this.db.select().from(users).where(eq(users.id, userId));
    await this.db.insert(highlights).values({ bookmarkId, userId });
  }

  async deleteBookmark(id: string) {
    await this.db.delete(bookmarks).where(eq(bookmarks.id, id));
  }
}
`,
  "packages/trpc/routers/_app.ts": `import { z } from "zod";
import { procedure, router } from "../index";
import { Repo } from "../models/repo";

export const highlightsRouter = router({
  get: procedure.input(z.object({ id: z.string() })).query(async ({ input, ctx }) => {
    const repo: Repo = ctx.repo;
    return await repo.getHighlight(input.id);
  }),
  delete: procedure.input(z.object({ id: z.string() })).mutation(async ({ input, ctx }) => {
    const repo: Repo = ctx.repo;
    await repo.deleteHighlight(input.id);
  }),
  create: procedure.input(z.object({ bookmarkId: z.string() })).mutation(async ({ input, ctx }) => {
    const repo: Repo = ctx.repo;
    await repo.createHighlight(input.bookmarkId, ctx.user.id);
  }),
});

export const bookmarksRouter = router({
  delete: procedure.input(z.object({ id: z.string() })).mutation(async ({ input, ctx }) => {
    const repo: Repo = ctx.repo;
    await repo.deleteBookmark(input.id);
  }),
});

export const appRouter = router({
  highlights: highlightsRouter,
  bookmarks: bookmarksRouter,
});
`
};

function build(files = FILES, extra: { previous?: CapabilityGraph } = {}) {
  const app = notesApp(files);
  const assessment = assessRepository(app.repo, { scanner: 2 });
  const program = analyzeTypeScript(app.repo);
  const dataModel = analyzeDataModel(app.repo, { apply: true });
  const graph = buildGraph({ assessment, repo: app.repo, program, dataModel, createdAt: "2026-12-16T00:00:00Z", ...extra });
  return { app, assessment, program, dataModel, graph };
}

const node = (g: CapabilityGraph, id: string) => g.nodes.find((n) => n.id === id) as GraphNode;
const edge = (g: CapabilityGraph, id: string) => g.edges.find((e) => e.id === id) as GraphEdge;
const ref = (from: string, to: string) => `references:data:table:${from}->data:table:${to}`;

describe("the data model in the capability graph", () => {
  const { graph, dataModel, app } = build();

  it("records the data model as a source with its digest, and cites its files", async () => {
    expect(graph.format).toBe("appworks.capability-graph/3");
    expect(graph.sources).toContainEqual({ kind: "data-model", format: "appworks.data-model/1", digest: dataModel.digest, name: "appworks-data-model@1" });
    for (const f of ["packages/db/schema.ts", "packages/db/drizzle/0000_init.sql", "packages/db/drizzle/0001_title.sql", "packages/db/sqlite.ts"]) expect(graph.files[f], f).toMatch(/^sha256:/);
    // A migration no table's declaration cites still shapes the applied schema: it is digested too.
    expect(graph.evidence.some((e) => e.location?.path === "packages/db/drizzle/0002_scratch.sql")).toBe(false);
    expect(graph.files["packages/db/drizzle/0002_scratch.sql"]).toMatch(/^sha256:/);
    // Deterministic: the same files give the same graph, also a second later (the fixture's commit dates are fixed; with
    // the clock's, a build across a second boundary got another revision and failed here intermittently).
    await new Promise((resolve) => setTimeout(resolve, 1100));
    expect(build().graph.digest).toBe(graph.digest);
  });

  it("makes one node per table name, with each schema's declaration kept apart", () => {
    const h = node(graph, "data:table:highlights");
    expect(h.status).toBe("observed");
    expect(h.attributes.names).toEqual(["highlights"]);
    const schemas = h.attributes.schemas as Array<{ schema: string; fields: Array<{ name: string }>; primaryKey: { columns: string[] }; applied: { status: string } }>;
    expect(schemas.map((s) => s.schema)).toEqual(["drizzle:packages/db/drizzle.config.ts", "packages/db/drizzle"]);
    expect(schemas[0]!.fields.map((f) => f.name)).toEqual(["id", "bookmarkId", "userId", "color"]);
    expect(schemas[0]!.primaryKey.columns).toEqual(["id"]);
    expect(schemas.map((s) => s.applied.status)).toEqual(["matches", "matches"]);
    expect(h.attributes.appliedSchema).toBe("matches");
    // The Drizzle const `users` names the table `user`: the program's reads and writes and the model meet on `user`.
    expect(graph.nodes.some((n) => n.id === "data:table:users")).toBe(false);
    expect(node(graph, "data:table:user").attributes.names).toEqual(["users"]);
    const declaration = graph.evidence.find((e) => e.kind === "data.table-declared" && e.subject === "highlights" && e.location?.path === "packages/db/schema.ts");
    expect(declaration?.location?.startLine).toBe(17);
  });

  it("keeps a declared-versus-applied difference as a contradiction, with both sides", () => {
    const t = node(graph, "data:table:tagsOnBookmarks");
    expect(t.status).toBe("contradictory");
    const drift = t.evidence.map((r) => graph.evidence.find((e) => e.id === r)!).filter((e) => e.kind === "data.applied-differs");
    expect(drift.map((e) => e.statement).join("\n")).toMatch(/attachedAt: type declared integer, applied TEXT/);
    expect(drift.map((e) => e.statement).join("\n")).toMatch(/attachedBy: declared NOT NULL, applied nullable/);
    expect(drift.every((e) => e.status === "contradictory" && /declared at packages\/db\/schema\.ts:\d+; applied from packages\/db\/drizzle\/0000_init\.sql:\d+/.test(e.statement))).toBe(true);
    // Both declarations stay on the node.
    expect(t.evidence.map((r) => graph.evidence.find((e) => e.id === r)!).filter((e) => e.kind === "data.table-declared").map((e) => e.location?.path).sort()).toEqual(["packages/db/drizzle/0000_init.sql", "packages/db/schema.ts"]);
  });

  it("makes foreign keys `references` edges in the data layer, with actions, enforcement and its cited basis", () => {
    const e = edge(graph, ref("highlights", "bookmarks"));
    expect(e.layer).toBe("data");
    expect(e.status).toBe("observed");
    expect(e.attributes).toMatchObject({ columns: ["bookmarkId"], refColumns: ["id"], onDelete: "cascade", onUpdate: "no action", declaredBy: ["drizzle", "sql"], enforced: "database" });
    const basis = e.evidence.map((r) => graph.evidence.find((x) => x.id === r)!).find((x) => x.kind === "data.fk-enforcement")!;
    expect(basis.location).toEqual({ path: "packages/db/sqlite.ts", startLine: 4, endLine: 4 });
    expect(edge(graph, ref("lists", "user")).attributes.onDelete).toBe("set null");
  });

  it("makes a foreign key the applied schema lacks contradictory, keeping the declaration", () => {
    const { app } = build();
    const assessment = assessRepository(app.repo, { scanner: 2 });
    const model = analyzeDataModel(app.repo, { apply: true });
    const absent = { ...model, references: model.references.map((r) => (r.schema.startsWith("drizzle:") && r.from.table === "lists" ? { ...r, applied: "absent" as const } : r)) };
    const g = buildGraph({ assessment, repo: app.repo, dataModel: absent, createdAt: "2026-12-16T00:00:00Z" });
    const e = edge(g, ref("lists", "user"));
    expect(e.status).toBe("contradictory");
    expect(e.evidence.map((r) => g.evidence.find((x) => x.id === r)!.kind).sort()).toEqual(["data.fk-enforcement", "data.foreign-key", "data.foreign-key", "data.fk-not-applied"].sort());
  });

  it("makes an ORM relation a reference of its own kind, never a database constraint", () => {
    const e = edge(graph, ref("notes", "user"));
    expect(e.attributes).toMatchObject({ declaredBy: ["orm-relation"], enforced: "application-or-orm", foreignKeys: [], columns: ["authorId"] });
    expect(dataTable(graph, "notes").references).toEqual([]);
    // One-to-one written on the referenced side: the inverse of bookmarkTexts' key, not a reference bookmarks -> bookmarkTexts.
    expect(graph.edges.some((x) => x.id === ref("bookmarks", "bookmarkTexts"))).toBe(false);
    expect(edge(graph, ref("bookmarkTexts", "bookmarks")).attributes).toMatchObject({ onDelete: "cascade", declaredBy: ["drizzle", "orm-relation", "sql"], enforced: "database", ormRelations: [{ name: "bookmarks.text", inverse: true, fields: ["id"], references: ["id"] }] });
  });

  it("derives no ownership from a userId column or a foreign key to the user table", () => {
    const fromData = graph.edges.filter((x) => x.from.startsWith("data:"));
    expect(new Set(fromData.map((x) => x.kind))).toEqual(new Set(["references", "stored-in"]));
    expect(graph.edges.some((x) => /own/i.test(x.kind) || (x.kind === "guarded-by" && x.to.startsWith("data:")))).toBe(false);
    expect(graph.nodes.some((n) => n.kind === "authority" && /userId|user/.test(n.id))).toBe(false);
  });

  it("adds the systems the data model shows, and stored-in edges from the schema dialect", () => {
    expect(node(graph, "data:system:sqlite").attributes).toMatchObject({ engine: "sqlite", connections: [{ path: "packages/db/sqlite.ts", line: 3, role: "application", foreignKeys: "on" }] });
    expect(edge(graph, "stored-in:data:table:highlights->data:system:sqlite").layer).toBe("data");
    expect(graph.nodes.filter((n) => n.id.startsWith("data:system:")).map((n) => n.id)).toEqual(["data:system:sqlite"]);
    const s = summarize(graph);
    expect(s.layers.data).toBe(graph.edges.filter((x) => x.kind === "references" || x.kind === "stored-in").length);
    expect(s.layers.data).toBeGreaterThan(0);
  });

  it("joins the program's reads and writes to the same nodes, with what each access does and where", () => {
    const w = edge(graph, "writes:operation:trpc.highlights.delete->data:table:highlights");
    expect(w.attributes.effects).toEqual(["delete"]);
    expect(w.attributes.via).toMatchObject([{ function: "packages/trpc/models/repo.ts:Repo.deleteHighlight", depth: 1, effect: "delete", path: "packages/trpc/models/repo.ts" }]);
    expect(edge(graph, "writes:operation:trpc.highlights.create->data:table:highlights").attributes.effects).toEqual(["insert"]);
  });

  it("answers the overview and the table questions, with the cascade labelled as a prediction", () => {
    const o = dataOverview(graph);
    expect(o.totals).toMatchObject({ tables: 7, declared: 7, foreignKeys: 6, ormOnlyReferences: 1, byOnDelete: { cascade: 5, "set null": 1 }, byEnforcement: { database: 6 }, drift: 2 });
    expect(dataOverviewLines(o).join("\n")).toMatch(/CONTRADICTORY tagsOnBookmarks/);
    const u = dataTable(graph, "users"); // by the code's name
    expect(u.table).toBe("user");
    expect(u.referencedBy.map((r) => `${r.from}:${r.onDelete}`).sort()).toEqual(["bookmarks:cascade", "highlights:cascade", "lists:set null"]);
    const text = dataTableLines(u).join("\n");
    expect(text).toMatch(/STATIC PREDICTION from declared foreign keys, not observed behaviour/);
    expect(text).toMatch(/bookmarks rows whose \(userId\) reference it would be deleted \(ON DELETE CASCADE\)  \[database/);
    expect(text).toMatch(/then highlights rows whose \(bookmarkId\) reference it would be deleted/);
    expect(text).toMatch(/lists rows whose \(ownerId\) reference it would have the referencing column\(s\) set to NULL/);
    expect(text).toMatch(/ORM relations \(notes\) with no foreign key declare no database action/);
    // Deleting a highlight cascades to nothing; deleting a bookmark (an operation does) cascades to highlights.
    const h = dataTable(graph, "highlights");
    expect(h.cascade).toEqual([]);
    expect(dataTableLines(h).join("\n")).toMatch(/by declaration, the delete affects no other table/);
    expect(h.deleters.direct.map((d) => d.operation)).toEqual(["operation:trpc.highlights.delete"]);
    expect(h.deleters.byCascade).toMatchObject([{ operation: "operation:trpc.bookmarks.delete", deletes: "bookmarks", path: ["highlights", "bookmarks"], enforcement: ["database"] }]);
    expect(h.reads.map((r) => r.operation)).toEqual(["operation:trpc.highlights.get"]);
    expect(explainLines(explain(graph, "data:table:highlights")).join("\n")).toMatch(/references -> data:table:bookmarks  \[observed\] .*"onDelete":"cascade"/);
  });

  it("shows a changed migration's tables in impact, and a successor graph keeps its history", () => {
    const revision = app.commit({ "packages/db/drizzle/0001_title.sql": "ALTER TABLE `bookmarks` ADD `title` text;\nCREATE INDEX `bookmarks_title` ON `bookmarks` (`title`);\n" }, "index bookmarks.title");
    const i = impact(graph, app.repo);
    expect(i.changed).toEqual(["packages/db/drizzle/0001_title.sql"]);
    expect(i.nodes).toContain("data:table:bookmarks");
    expect(i.nodes).not.toContain("data:table:highlights");
    const assessment = assessRepository(app.repo, { scanner: 2 });
    const next = buildGraph({ assessment, repo: app.repo, program: analyzeTypeScript(app.repo), dataModel: analyzeDataModel(app.repo, { apply: true }), previous: graph, createdAt: "2026-12-16T00:00:00Z" });
    expect(next.application.revision).toBe(revision);
    expect(next.previous).toBe(graph.digest);
    const d = diffGraphs(graph, next);
    expect(d.files.changed).toContain("packages/db/drizzle/0001_title.sql");
    // The drizzle schema has no such index: the new difference is a contradiction, not a rewrite of the old graph.
    expect(node(next, "data:table:bookmarks").status).toBe("contradictory");
    expect(d.nodes.status).toContainEqual({ id: "data:table:bookmarks", from: "observed", to: "contradictory" });
    expect(node(graph, "data:table:bookmarks").status).toBe("observed");
  });
});

describe("data identities", () => {
  it("keep foreign keys, ORM relations, tables and their edges when a declaration only moves", () => {
    const before = build().graph;
    // The same schema with two lines added above everything: every declaration moves, none changes.
    const after = build({ ...FILES, "packages/db/schema.ts": `// moved\n// down\n${SCHEMA}` }).graph;
    const ids = (g: CapabilityGraph, kinds: string[]) => g.evidence.filter((e) => kinds.includes(e.kind)).map((e) => e.id).sort();
    expect(ids(before, ["data.foreign-key", "data.orm-relation", "data.table-declared"]).length).toBeGreaterThan(0);
    expect(ids(after, ["data.foreign-key", "data.orm-relation", "data.table-declared"])).toEqual(ids(before, ["data.foreign-key", "data.orm-relation", "data.table-declared"]));
    const data = (g: CapabilityGraph) => g.edges.filter((e) => e.layer === "data").map((e) => ({ id: e.id, evidence: [...e.evidence].sort(), fks: ((e.attributes.foreignKeys as Array<{ id: string }>) ?? []).map((c) => c.id) }));
    expect(data(after)).toEqual(data(before));
    expect(data(before).flatMap((e) => e.fks)).toContain("fk:highlights(bookmarkId)->bookmarks(id)");
    // The location is what moved.
    const fk = (g: CapabilityGraph) => g.evidence.find((e) => e.kind === "data.foreign-key" && e.subject === "highlights->bookmarks" && e.location?.path === "packages/db/schema.ts")!;
    expect(fk(after).id).toBe(fk(before).id);
    expect(fk(after).location!.startLine).toBe(fk(before).location!.startLine + 2);
  });
});

describe("cascade prediction across enforcement", () => {
  // A hand-made graph: a parent whose children cascade (enforced by the database), are set null (not enforced), and are
  // restricted (unknown enforcement), and a grandchild reached through a not-enforced cascade.
  const fk = (from: string, to: string, onDelete: string, enforced: string): GraphEdge => ({
    id: ref(from, to),
    kind: "references",
    layer: "data",
    from: `data:table:${from}`,
    to: `data:table:${to}`,
    status: "observed",
    evidence: [],
    attributes: { columns: [`${to}Id`], refColumns: ["id"], onDelete, onUpdate: "no action", declaredBy: ["sql"], enforced, foreignKeys: [{ columns: [`${to}Id`], refColumns: ["id"], onDelete, onUpdate: "no action", declaredBy: ["sql"], enforced, declarations: [{ schema: "db", dialect: "sqlite", declaredBy: "sql", onDelete, onUpdate: "no action", written: {}, enforced, enforcementBasis: enforced === "unknown" ? "an application SQLite connection does not set foreign_keys" : "x", enforcementSites: [], applied: "present", declaredAt: { path: "schema.sql", line: 1 } }] }] }
  });
  const table = (name: string): GraphNode => ({ id: `data:table:${name}`, kind: "data", label: name, status: "observed", evidence: [], attributes: {} });
  const graph = {
    format: "appworks.capability-graph/3",
    application: { name: "x" },
    digest: "sha256:x",
    sources: [],
    files: {},
    nodes: ["parent", "child", "grandchild", "nulled", "blocker", "loop"].map(table),
    edges: [fk("child", "parent", "cascade", "database"), fk("grandchild", "child", "cascade", "not-enforced"), fk("nulled", "parent", "set null", "not-enforced"), fk("blocker", "parent", "no action", "unknown"), fk("loop", "grandchild", "cascade", "database"), fk("grandchild", "loop", "cascade", "database")],
    evidence: [],
    unknowns: [],
    findings: { accepted: [], rejected: [], uncertain: [], carried: [], stale: [], contradictory: [], reviews: [], citations: {} }
  } as unknown as CapabilityGraph;

  it("labels every step with its enforcement, recursively, and stops at cycles", () => {
    const r = dataTable(graph, "parent");
    expect(r.cascade.map((s) => `${s.table}:${s.action}:${s.enforced}`)).toEqual(["blocker:no action:unknown", "child:cascade:database", "nulled:set null:not-enforced"]);
    const child = r.cascade.find((s) => s.table === "child")!;
    expect(child.then!.map((s) => `${s.table}:${s.enforced}`)).toEqual(["grandchild:not-enforced"]);
    // SET NULL and NO ACTION stop the walk: no row is deleted there.
    expect(r.cascade.find((s) => s.table === "nulled")!.then).toBeUndefined();
    expect(r.cascade.find((s) => s.table === "blocker")!.then).toBeUndefined();
    expect(child.then![0]!.then![0]!.table).toBe("loop");
    expect(child.then![0]!.then![0]!.then![0]).toMatchObject({ table: "grandchild", cycle: true });
    const text = dataTableLines(r).join("\n");
    expect(text).toMatch(/child rows .* would be deleted \(ON DELETE CASCADE\)  \[database: enforced by the database\]/);
    expect(text).toMatch(/then grandchild rows .* would be deleted \(ON DELETE CASCADE\)  \[not-enforced: only if the application does it\]/);
    expect(text).toMatch(/nulled rows .* set to NULL .*\[not-enforced: only if the application does it\]/);
    expect(text).toMatch(/blocker rows .* would make the delete fail .*\[unknown: an application SQLite connection does not set foreign_keys\]/);
    expect(text).toMatch(/\(cycle: already on this path\)/);
  });
});
