/**
 * The data-model extractor (`appworks.data-model/1`): declared schema from SQL DDL, Drizzle and Knex; the applied schema
 * of SQLite SQL migrations; their comparison; refusals; and foreign-key enforcement from connection sites.
 */
import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { analyzeDataModel, DATA_MODEL_FORMAT, type DataModel, type DataModelEntity } from "../src/index.js";
import { tempDir, treeHash, writeTree } from "./helpers.js";

const model = (files: Record<string, string>, order: "as-given" | "reversed" = "as-given") => analyzeDataModel(writeTree(tempDir("data-model-"), files, order));
const entity = (m: DataModel, schema: string, name: string): DataModelEntity => {
  const e = m.entities.find((x) => x.schema === schema && x.name === name);
  if (!e) throw new Error(`no entity ${schema}/${name}: ${m.entities.map((x) => `${x.schema}/${x.name}`).join(", ")}`);
  return e;
};
const fields = (e: DataModelEntity) => e.fields.map((f) => `${f.name}:${f.type}${f.nullable ? "" : "!"}${f.primaryKey ? "*" : ""}${f.default ? `=${f.default.text}` : ""}`);
const refs = (m: DataModel, schema: string) => m.references.filter((r) => r.schema === schema).map((r) => `${r.from.table}(${r.from.columns.join(",")})->${r.to.table}(${r.to.columns.join(",")}) ${r.onDelete ?? "-"}/${r.onUpdate ?? "-"}`);

const SQLITE_LATEST = `-- users
CREATE TABLE "user" (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE, -- inline unique
  created_ts BIGINT NOT NULL DEFAULT (strftime('%s', 'now')),
  row_status TEXT NOT NULL CHECK (row_status IN ('NORMAL', 'ARCHIVED')) DEFAULT 'NORMAL'
);
/* a block
   comment; with a semicolon */
CREATE TABLE [memo] (
  \`id\` INTEGER PRIMARY KEY,
  creator_id INTEGER NOT NULL REFERENCES "user"(id) ON DELETE SET NULL,
  uid TEXT NOT NULL,
  UNIQUE (creator_id, uid)
);
CREATE TABLE memo_share (
  memo_id INTEGER NOT NULL,
  owner_id INTEGER,
  PRIMARY KEY (memo_id, owner_id),
  FOREIGN KEY (memo_id) REFERENCES memo(id) ON DELETE CASCADE ON UPDATE RESTRICT
  FOREIGN KEY (owner_id) REFERENCES user ON DELETE CASCADE
);
CREATE UNIQUE INDEX idx_memo_uid ON memo(uid);
CREATE INDEX idx_share_owner ON memo_share(owner_id) WHERE owner_id IS NOT NULL;
`;

const SQLITE_MIGRATION = `ALTER TABLE memo ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;--> statement-breakpoint
ALTER TABLE memo RENAME COLUMN uid TO public_id;--> statement-breakpoint
CREATE TABLE \`__new_tag\` (\`id\` text PRIMARY KEY NOT NULL, \`name\` text);--> statement-breakpoint
INSERT INTO \`__new_tag\` SELECT 1, 'x';--> statement-breakpoint
ALTER TABLE \`__new_tag\` RENAME TO \`tag\`;--> statement-breakpoint
DROP INDEX IF EXISTS idx_share_owner;
`;

describe("SQL DDL: declared, applied and compared", () => {
  const m = model({
    "store/migration/sqlite/LATEST.sql": SQLITE_LATEST,
    "store/migration/sqlite/0.2/01__changes.sql": SQLITE_MIGRATION,
    "store/migration/sqlite/0.2/README.md": "not sql",
  });
  const set = "store/migration/sqlite";

  it("orders a set with its baseline first, then migrations lexically, each with its sha256", () => {
    expect(m.format).toBe(DATA_MODEL_FORMAT);
    const srcs = m.sources.filter((s) => s.schema === set);
    expect(srcs.map((s) => [s.path, s.order, s.role, s.dialect])).toEqual([
      ["store/migration/sqlite/LATEST.sql", 0, "baseline", "sqlite"],
      ["store/migration/sqlite/0.2/01__changes.sql", 1, "migration", "sqlite"],
    ]);
    expect(srcs[0]!.sha256).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(m.schemas.find((s) => s.id === set)).toMatchObject({ kind: "sql", dialect: "sqlite", dialectBasis: "directory sqlite" });
  });

  it("reads columns, types, NOT NULL, defaults, keys, uniques, checks and indexes, with quoting of every kind", () => {
    expect(fields(entity(m, set, "user"))).toEqual(["id:INTEGER*", "username:TEXT!", "created_ts:BIGINT!=(strftime('%s', 'now'))", "row_status:TEXT!='NORMAL'"]);
    const user = entity(m, set, "user");
    expect(user.fields[0]).toMatchObject({ autoIncrement: true, declaredAt: { path: "store/migration/sqlite/LATEST.sql", line: 3 } });
    expect(user.fields[1]!.unique).toBe(true);
    expect(user.checks.map((c) => c.text)).toEqual(["row_status IN ('NORMAL', 'ARCHIVED')"]);
    const memo = entity(m, set, "memo");
    expect(fields(memo)).toEqual(["id:INTEGER*", "creator_id:INTEGER!", "public_id:TEXT!", "pinned:INTEGER!=0"]);
    expect(memo.uniques.map((u) => u.columns)).toEqual([["creator_id", "public_id"]]);
    expect(memo.indexes).toMatchObject([{ name: "idx_memo_uid", columns: ["public_id"], unique: true }]);
    expect(entity(m, set, "memo_share").primaryKey?.columns).toEqual(["memo_id", "owner_id"]);
    // DROP INDEX removed the partial index; the rebuilt table took its final name.
    expect(entity(m, set, "memo_share").indexes).toEqual([]);
    expect(fields(entity(m, set, "tag"))).toEqual(["id:text!*", "name:text"]);
    expect(m.entities.filter((e) => e.schema === set).map((e) => e.name)).toEqual(["memo", "memo_share", "tag", "user"]);
  });

  it("reads inline REFERENCES and table-level FOREIGN KEY with actions, the implicit primary-key target, and constraints SQLite accepts without a comma", () => {
    expect(refs(m, set)).toEqual(["memo(creator_id)->user(id) set null/-", "memo_share(memo_id)->memo(id) cascade/restrict", "memo_share(owner_id)->user(id) cascade/-"]);
    expect(m.references.find((r) => r.from.columns[0] === "owner_id")).toMatchObject({ toPrimaryKey: true, declaredBy: "sql", declaredAt: { line: 21 } });
    expect(m.unknowns.map((u) => u.reason)).toContain("table constraint not separated from the previous one by a comma (SQLite accepts this); read as a constraint of its own");
  });

  it("applies the set to an in-memory SQLite and finds that every table matches its declaration", () => {
    expect(m.schemas.find((s) => s.id === set)!.applied).toMatchObject({ status: "applied", failed: 0, refused: 0, skippedData: 1, onlyApplied: [] });
    for (const e of m.entities.filter((x) => x.schema === set)) expect([e.name, e.applied]).toEqual([e.name, { status: "matches", against: set }]);
    expect(m.references.filter((r) => r.schema === set).every((r) => r.applied === "present")).toBe(true);
  });

  it("records an applied difference and the failed statement behind it, and carries on", () => {
    const d = model({
      "db/migrations/sqlite/001_init.sql": "CREATE TABLE a (id INTEGER PRIMARY KEY, n TEXT);\nCREATE INDEX a_missing ON a(no_such_column);\nCREATE TABLE b (id INTEGER PRIMARY KEY);\n",
    });
    expect(d.failures).toMatchObject([{ path: "db/migrations/sqlite/001_init.sql", line: 2, statement: 1 }]);
    expect(d.failures[0]!.error).toMatch(/no_such_column/);
    expect(entity(d, "db/migrations/sqlite", "a").applied).toEqual({ status: "differs", against: "db/migrations/sqlite", differences: ["index a_missing (no_such_column): declared, absent from the applied schema"] });
    expect(entity(d, "db/migrations/sqlite", "b").applied.status).toBe("matches");
  });

  it("refuses ATTACH, DETACH, VACUUM INTO, load_extension, recursive queries and PRAGMAs other than foreign_keys, and executes none of them", () => {
    // Absolute paths inside the repository, so a file the database would write is seen by the tree hash.
    const root = tempDir("data-model-");
    writeTree(root, {
      "migrations/sqlite/001.sql": [
        "PRAGMA foreign_keys = OFF;",
        `ATTACH DATABASE '${root}/stolen.db' AS x;`,
        "CREATE TABLE t (id INTEGER PRIMARY KEY);",
        "PRAGMA journal_mode = WAL;",
        "SELECT load_extension('evil');",
        `VACUUM INTO '${root}/copy.db';`,
        "DETACH DATABASE x;",
        "CREATE TABLE r AS WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT x FROM c;",
        "PRAGMA main.defer_foreign_keys = ON;",
      ].join("\n"),
    });
    const before = treeHash(root);
    const d = analyzeDataModel(root);
    expect(d.refused.map((r) => [r.line, r.reason.split(" ")[0]])).toEqual([
      [2, "ATTACH"],
      [4, "PRAGMA"],
      [5, "load_extension"],
      [6, "VACUUM"],
      [7, "DETACH"],
      [8, "recursive"],
    ]);
    expect(d.failures).toEqual([]);
    expect(d.schemas[0]!.applied).toMatchObject({ status: "applied", executed: 3, refused: 6 });
    expect(entity(d, "migrations/sqlite", "t").applied.status).toBe("matches");
    expect(treeHash(root)).toBe(before);
    expect(readdirSync(root)).toEqual(["migrations"]);
  });

  it("reads Postgres and MySQL DDL as declared only, with their quirks", () => {
    const d = model({
      "db/migrations/postgres/001.sql": `CREATE TYPE mood AS ENUM ('sad', 'ok');
CREATE TABLE "account" (id SERIAL PRIMARY KEY, name TEXT NOT NULL DEFAULT 'x'::text, created TIMESTAMP WITH TIME ZONE DEFAULT now(), tags text[]);
CREATE TABLE note (id BIGSERIAL PRIMARY KEY, account_id INT, body TEXT);
CREATE FUNCTION touch() RETURNS trigger AS $$ BEGIN NEW.x := 1; RETURN NEW; END; $$ LANGUAGE plpgsql;
ALTER TABLE note ADD CONSTRAINT note_account_fk FOREIGN KEY (account_id) REFERENCES account(id) ON DELETE CASCADE, ALTER COLUMN body SET NOT NULL;
ALTER TABLE ONLY note ADD CONSTRAINT note_body_uq UNIQUE (body);
ALTER TABLE note DROP CONSTRAINT note_body_uq;
`,
      "db/migrations/mysql/001.sql": "CREATE TABLE `item` (\n  `id` INT NOT NULL AUTO_INCREMENT,\n  `key` VARCHAR(64) NOT NULL,\n  `owner` INT,\n  PRIMARY KEY (`id`),\n  KEY `idx_owner` (`owner`),\n  UNIQUE KEY `uq_key` (`key`)\n) ENGINE=InnoDB;\n",
    });
    const pg = "db/migrations/postgres";
    expect(fields(entity(d, pg, "account"))).toEqual(["id:SERIAL*", "name:TEXT!='x'::text", "created:TIMESTAMP WITH TIME ZONE=now()", "tags:text[]"]);
    expect(fields(entity(d, pg, "note"))).toEqual(["id:BIGSERIAL*", "account_id:INT", "body:TEXT!"]);
    expect(entity(d, pg, "note").uniques).toEqual([]);
    expect(refs(d, pg)).toEqual(["note(account_id)->account(id) cascade/-"]);
    expect(d.references[0]).toMatchObject({ name: "note_account_fk", enforced: "unknown", applied: "unknown" });
    expect(entity(d, pg, "note").applied).toEqual({ status: "unknown", reason: "dialect postgres: only SQLite SQL is applied" });
    expect(d.unknowns.filter((u) => u.path.endsWith("postgres/001.sql")).map((u) => u.reason)).toEqual(["CREATE TYPE is not modelled", "CREATE FUNCTION is not modelled"]);
    const item = entity(d, "db/migrations/mysql", "item");
    expect(fields(item)).toEqual(["id:INT!*", "key:VARCHAR(64)!", "owner:INT"]);
    expect(item.indexes).toMatchObject([{ name: "idx_owner", columns: ["owner"], unique: false }]);
    expect(item.uniques).toMatchObject([{ name: "uq_key", columns: ["key"] }]);
  });

  it("discovers SQL only in migration directories, and records what it leaves out", () => {
    const d = model({
      "app/seed.sql": "CREATE TABLE seeded (id INT);",
      "db/test/fixture.sql": "CREATE TABLE fixture (id INT);",
      "db/migrations/001.sql": "CREATE TABLE real_table (id INTEGER PRIMARY KEY);",
      "db/migrations/002_data.sql": "UPDATE real_table SET id = id;",
      "node_modules/pkg/migrations/1.sql": "CREATE TABLE dep (id INT);",
    });
    expect(d.entities.map((e) => e.name)).toEqual(["real_table"]);
    expect(d.sources.map((s) => s.path)).toEqual(["db/migrations/001.sql", "db/migrations/002_data.sql"]);
    expect(d.excluded).toEqual([
      { path: "app/seed.sql", reason: "SQL with DDL outside a migration or schema directory" },
      { path: "db/test/fixture.sql", reason: "SQL with DDL in a test, fixture, seed or example directory" },
      { path: "node_modules", reason: "excluded directory (dependencies, build output or VCS)" },
    ]);
  });
});

const DRIZZLE_SCHEMA = `import { relations, sql } from "drizzle-orm";
import { foreignKey, index, integer, primaryKey, sqliteTable, text, unique, uniqueIndex } from "drizzle-orm/sqlite-core";

function createdAtField(colName = "createdAt") {
  return integer(colName, { mode: "timestamp" }).notNull().$defaultFn(() => new Date());
}

export const users = sqliteTable("user", {
  id: text("id").notNull().primaryKey().$defaultFn(() => "x"),
  email: text("email").notNull().unique(),
  role: text("role", { enum: ["admin", "user"] }).default("user"),
  createdAt: createdAtField(),
});

export const lists = sqliteTable(
  "lists",
  {
    id: text("id").primaryKey(),
    userId: text("userId").notNull().references(() => users.id, { onDelete: "cascade" }),
    parentId: text("parentId").references((): any => lists.id, { onDelete: "set null" }),
    savedAt: createdAtField("savedAt"),
    archived: integer("archived", { mode: "boolean" }).notNull().default(false),
  },
  (l) => [unique("lists_userId_id_idx").on(l.userId, l.id), index("lists_userId_idx").on(l.userId)],
);

export const items = sqliteTable(
  "items",
  {
    listId: text("listId").notNull(),
    userId: text("userId").notNull(),
    position: integer("position").notNull().default(sql\`(0)\`),
  },
  (t) => [
    primaryKey({ columns: [t.listId, t.position] }),
    uniqueIndex("items_list_pos").on(t.listId, t.position),
    foreignKey({ columns: [t.userId, t.listId], foreignColumns: [lists.userId, lists.id], name: "items_owner_fk" }).onDelete("cascade"),
  ],
);

export const listRelations = relations(lists, ({ one, many }) => ({
  user: one(users, { fields: [lists.userId], references: [users.id] }),
  items: many(items),
}));
`;

const DRIZZLE_SQL = `CREATE TABLE \`user\` (
\t\`id\` text PRIMARY KEY NOT NULL,
\t\`email\` text NOT NULL,
\t\`role\` text DEFAULT 'user',
\t\`createdAt\` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX \`user_email_unique\` ON \`user\` (\`email\`);--> statement-breakpoint
CREATE TABLE \`lists\` (
\t\`id\` text PRIMARY KEY NOT NULL,
\t\`userId\` text NOT NULL,
\t\`parentId\` text,
\t\`savedAt\` integer NOT NULL,
\t\`archived\` integer DEFAULT false NOT NULL,
\tFOREIGN KEY (\`userId\`) REFERENCES \`user\`(\`id\`) ON UPDATE no action ON DELETE cascade,
\tFOREIGN KEY (\`parentId\`) REFERENCES \`lists\`(\`id\`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX \`lists_userId_id_idx\` ON \`lists\` (\`userId\`,\`id\`);--> statement-breakpoint
CREATE INDEX \`lists_userId_idx\` ON \`lists\` (\`userId\`);--> statement-breakpoint
CREATE TABLE \`items\` (
\t\`listId\` text NOT NULL,
\t\`userId\` text,
\t\`position\` integer DEFAULT (0) NOT NULL,
\tPRIMARY KEY(\`listId\`, \`position\`),
\tFOREIGN KEY (\`userId\`,\`listId\`) REFERENCES \`lists\`(\`userId\`,\`id\`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX \`items_list_pos\` ON \`items\` (\`listId\`,\`position\`);
`;

describe("Drizzle schema code", () => {
  const files = {
    "packages/db/package.json": JSON.stringify({ name: "@x/db" }),
    "packages/db/schema.ts": DRIZZLE_SCHEMA,
    "packages/db/drizzle.config.ts": 'export default { dialect: "sqlite", schema: "./schema.ts", out: "./drizzle" };\n',
    "packages/db/drizzle/0000_init.sql": DRIZZLE_SQL,
    "packages/db/drizzle/meta/_journal.json": JSON.stringify({ entries: [{ idx: 0, tag: "0000_init" }] }),
  };
  const m = model(files);
  const schema = "drizzle:packages/db/drizzle.config.ts";

  it("reads columns through builders, modifiers and a same-file helper, without evaluating defaults", () => {
    const user = entity(m, schema, "user");
    expect(fields(user)).toEqual(["id:text!*", "email:text!", "role:text='user'", "createdAt:integer!"]);
    expect(user.fields.find((f) => f.name === "role")!.enum).toEqual(["admin", "user"]);
    expect(user.fields.find((f) => f.name === "createdAt")).toMatchObject({ applicationDefault: true, declaredAt: { path: "packages/db/schema.ts", line: 12 } });
    expect(user.fields.find((f) => f.name === "email")!.unique).toBe(true);
    expect(fields(entity(m, schema, "lists"))).toEqual(["id:text!*", "userId:text!", "parentId:text", "savedAt:integer!", "archived:integer!=false"]);
    expect(entity(m, schema, "items").fields.find((f) => f.name === "position")!.default).toEqual({ kind: "sql", text: "(0)" });
  });

  it("reads references (cascade, set null, self), composite keys and foreign keys, uniques and indexes from the extras", () => {
    expect(refs(m, schema)).toEqual(["items(userId,listId)->lists(userId,id) cascade/-", "lists(parentId)->lists(id) set null/-", "lists(userId)->user(id) cascade/-"]);
    expect(m.references.find((r) => r.name === "items_owner_fk")).toMatchObject({ declaredBy: "drizzle", declaredAt: { path: "packages/db/schema.ts", line: 37 } });
    const items = entity(m, schema, "items");
    expect(items.primaryKey?.columns).toEqual(["listId", "position"]);
    expect(items.indexes).toMatchObject([{ name: "items_list_pos", columns: ["listId", "position"], unique: true }]);
    expect(entity(m, schema, "lists").uniques).toMatchObject([{ name: "lists_userId_id_idx", columns: ["userId", "id"] }]);
  });

  it("records relations() as ORM relationships, never as references", () => {
    expect(m.ormRelations).toEqual([
      { schema, declaredBy: "orm-relation", from: "lists", name: "items", kind: "many", to: "items", declaredAt: { path: "packages/db/schema.ts", line: 43 } },
      { schema, declaredBy: "orm-relation", from: "lists", name: "user", kind: "one", to: "user", fields: ["userId"], references: ["id"], declaredAt: { path: "packages/db/schema.ts", line: 42 } },
    ]);
    expect(m.references.every((r) => (r.declaredBy as string) !== "orm-relation")).toBe(true);
  });

  it("compares the schema with the applied migrations its drizzle.config names, and reports the drift", () => {
    expect(m.schemas.find((s) => s.id === schema)!.applied).toMatchObject({ status: "applied", against: "packages/db/drizzle", link: 'packages/db/drizzle.config.ts out "packages/db/drizzle"' });
    expect(entity(m, schema, "user").applied.status).toBe("matches");
    expect(entity(m, schema, "lists").applied.status).toBe("matches");
    // The migration left items.userId nullable; the schema says NOT NULL.
    expect(entity(m, schema, "items").applied).toEqual({ status: "differs", against: "packages/db/drizzle", differences: ["column userId: declared NOT NULL, applied nullable"] });
    expect(m.unknowns).toEqual([]);
  });
});

describe("Knex migration code", () => {
  const files = {
    "package.json": JSON.stringify({ name: "root" }),
    "shared/package.json": JSON.stringify({ name: "@x/shared", source: "src/index.ts" }),
    "shared/src/index.ts": "export * from './tables.js'\n",
    "shared/src/tables.ts": "export enum TableName { User = 'users', Doc = 'document' }\nexport const TableTag = 'tag'\nexport enum FieldDoc { ownerId = 'owner_id' }\n",
    "backend/src/database/migrations/20240101_init.js": `const { TableName, TableTag, FieldDoc } = require('@x/shared');
const Local = { Share: 'share' };
exports.up = async function (knex) {
  await knex.schema.createTable(TableName.User, (table) => {
    table.increments('id').primary();
    table.string('name').notNullable().unique();
    table.timestamps(true, true);
  });
  await knex.schema.createTable(TableName.Doc, function (t) {
    t.uuid('id').primary();
    t.integer(FieldDoc.ownerId).unsigned().notNullable().references('id').inTable(TableName.User).onDelete('CASCADE');
    t.enu('kind', ['a', 'b'], { useNative: true, enumName: 'kind' }).notNullable().defaultTo('a');
    t.index([FieldDoc.ownerId], 'idx_doc_owner');
  });
  await knex.schema.createTable(TableTag, (table) => {
    table.uuid('doc_id').references('document.id').onDelete('cascade');
    table.string('label').notNullable();
    table.primary(['doc_id', 'label']);
  });
  await knex.schema.createTable(Local.Share, (table) => {
    table.uuid('doc_id');
    table.string('label');
    table.foreign(['doc_id', 'label']).references(['doc_id', 'label']).inTable(TableTag).onDelete('SET NULL');
    table.unique(['doc_id', 'label'], { indexName: 'uq_share', useConstraint: true });
  });
  await knex.schema.createTable(tableNameFor('x'), (table) => {
    table.string('v');
  });
};
exports.down = async function (knex) {
  await knex.schema.dropTable(TableName.Doc);
};
`,
    "backend/src/database/migrations/20240201_more.ts": `import { Knex } from 'knex';
export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable('document', (table) => {
    table.text('body').nullable();
  });
  await knex.raw('CREATE INDEX x ON document(body)');
}
export async function down(knex: Knex): Promise<void> {}
`,
    "backend/src/seed.ts": "export const s = (knex) => knex.schema.createTable('outside', (t) => t.string('a'));\n",
  };
  const m = model(files);
  const set = "backend/src/database/migrations";

  it("resolves table and column names through enums, consts and const objects of imported workspace modules", () => {
    expect(m.entities.map((e) => e.name)).toEqual(['?tableNameFor("x")', "document", "share", "tag", "users"]);
    expect(m.entities[0]).toMatchObject({ nameResolved: false });
    expect(m.unknowns.find((u) => u.reason === "Knex table name is not a string or a resolvable constant")).toMatchObject({ line: 26, text: 'tableNameFor("x")' });
    expect(fields(entity(m, set, "users"))).toEqual(["id:increments!*", "name:string!", "created_at:timestamp!=now", "updated_at:timestamp!=now"]);
    expect(entity(m, set, "users").uniques.map((u) => u.columns)).toEqual([["name"]]);
  });

  it("reads `references().inTable()`, `references('t.c')` and `table.foreign()` with their actions, and only the `up` of a migration", () => {
    expect(refs(m, set)).toEqual(["document(owner_id)->users(id) cascade/-", "share(doc_id,label)->tag(doc_id,label) set null/-", "tag(doc_id)->document(id) cascade/-"]);
    const doc = entity(m, set, "document");
    expect(fields(doc)).toEqual(["id:uuid*", "owner_id:integer!", "kind:enum!='a'", "body:text"]);
    expect(doc.fields.find((f) => f.name === "kind")!.enum).toEqual(["a", "b"]);
    expect(doc.indexes).toMatchObject([{ name: "idx_doc_owner", columns: ["owner_id"] }]);
    expect(entity(m, set, "tag").primaryKey?.columns).toEqual(["doc_id", "label"]);
    expect(entity(m, set, "share").uniques).toMatchObject([{ name: "uq_share", columns: ["doc_id", "label"] }]);
    expect(m.sources.filter((s) => s.kind === "knex").map((s) => [s.path, s.order])).toEqual([
      [`${set}/20240101_init.js`, 0],
      [`${set}/20240201_more.ts`, 1],
    ]);
  });

  it("leaves the applied schema and enforcement unknown, records raw SQL as unread, and code outside migrations as excluded", () => {
    for (const e of m.entities) expect(e.applied).toEqual({ status: "unknown", reason: "code-defined migrations are never run" });
    for (const r of m.references) expect([r.enforced, r.applied]).toEqual(["unknown", "unknown"]);
    expect(m.unknowns.map((u) => u.reason)).toContain("raw SQL in a Knex migration is not read");
    expect(m.excluded).toContainEqual({ path: "backend/src/seed.ts", reason: "Knex schema builder outside a migrations directory" });
  });
});

describe("foreign-key enforcement from connection sites", () => {
  const sql = { "db/migrations/sqlite/001.sql": "CREATE TABLE p (id INTEGER PRIMARY KEY);\nCREATE TABLE c (pid INTEGER REFERENCES p(id) ON DELETE CASCADE);\n" };

  it("a DSN with foreign_keys(0) at the application's connection makes every SQLite FK not enforced", () => {
    const m = model({
      ...sql,
      "store/sqlite.go": 'package store\n\nfunc Open(dsn string) {\n\tdb, err := sql.Open("sqlite", dsn+"?_pragma=foreign_keys(0)&_pragma=busy_timeout(10000)")\n\t_ = db\n}\n',
      "store/sqlite_test.go": 'package store\n\nfunc T() { sql.Open("sqlite", ":memory:") }\n',
      "store/pg.go": 'package store\n\nfunc P() { sql.Open("postgres", "x") }\n',
    });
    expect(m.connections.map((c) => [c.path, c.line, c.role, c.foreignKeys, c.setAt?.scope])).toEqual([
      ["store/sqlite.go", 4, "application", "off", "dsn"],
      ["store/sqlite_test.go", 3, "test", "not-set", undefined],
    ]);
    expect(m.references[0]).toMatchObject({ enforced: "not-enforced", enforcement: { basis: "every application SQLite connection sets foreign_keys off", sites: [{ path: "store/sqlite.go", line: 4 }] } });
  });

  it("a better-sqlite3 connection that sets foreign_keys = ON makes them enforced by the database; an in-memory one is not counted", () => {
    const m = model({
      ...sql,
      "src/sqlite.ts": 'import Database from "better-sqlite3";\nexport function open(f: string) {\n  const db = new Database(f);\n  db.pragma("journal_mode = WAL");\n  db.pragma("foreign_keys = ON");\n  return db;\n}\nexport const mem = () => new Database(":memory:");\n',
    });
    expect(m.connections.map((c) => [c.line, c.via, c.role, c.foreignKeys, c.setAt?.line])).toEqual([
      [3, "better-sqlite3", "application", "on", 5],
      [8, "better-sqlite3", "in-memory", "not-set", undefined],
    ]);
    expect(m.references[0]!.enforced).toBe("database");
  });

  it("a connection that sets nothing leaves enforcement unknown (the library default is not assumed)", () => {
    const m = model({ ...sql, "knexfile.ts": "export default { client: 'better-sqlite3', connection: { filename: './x.sqlite' }, useNullAsDefault: true };\n" });
    expect(m.connections).toMatchObject([{ path: "knexfile.ts", line: 1, via: "knex-config", foreignKeys: "not-set" }]);
    expect(m.references[0]).toMatchObject({ enforced: "unknown", enforcement: { basis: "an application SQLite connection does not set foreign_keys (the library default is not assumed)" } });
    expect(model(sql).references[0]).toMatchObject({ enforced: "unknown", enforcement: { basis: "no application SQLite connection site found", sites: [] } });
  });
});

describe("the artifact", () => {
  const files = {
    "store/migration/sqlite/LATEST.sql": SQLITE_LATEST,
    "store/migration/sqlite/0.2/01__changes.sql": SQLITE_MIGRATION,
    "packages/db/schema.ts": DRIZZLE_SCHEMA,
  };

  it("is deterministic and content-addressed: the same tree written in another order has the same digest", () => {
    const a = model(files);
    const b = model(files, "reversed");
    expect(a.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(b.digest).toBe(a.digest);
    expect(JSON.stringify(b)).toBe(JSON.stringify(a));
  });

  it("reads without writing, and can skip applying", () => {
    const root = writeTree(tempDir("data-model-"), files);
    const before = treeHash(root);
    const off = analyzeDataModel(root, { apply: false });
    expect(treeHash(root)).toBe(before);
    expect(off.schemas.find((s) => s.id === "store/migration/sqlite")!.applied).toEqual({ status: "not-applied", reason: "applying was turned off" });
    expect(off.entities.every((e) => e.applied.status === "unknown")).toBe(true);
  });
});
