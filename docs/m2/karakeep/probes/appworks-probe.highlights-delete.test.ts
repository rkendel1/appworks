// AppWorks probe (not part of Karakeep). Written by AppWorks to observe what highlights.delete does to the
// application's own database: every table is read before and after each call, and the difference is asserted.
// It uses Karakeep's own test context (in-memory SQLite with the app's migrations, real tRPC callers).
import { beforeEach, describe, expect, test } from "vitest";
import { sql } from "drizzle-orm";

import { BookmarkTypes } from "@karakeep/shared/types/bookmarks";

import type { CustomTestContext, TestDB } from "../testUtils";
import { defaultBeforeEach, getApiKeyCallerForPlainKey } from "../testUtils";

beforeEach<CustomTestContext>(defaultBeforeEach(true));

type Snapshot = Record<string, string[]>;

async function snapshot(db: TestDB): Promise<Snapshot> {
  const tables = (await db.all(
    sql`select name from sqlite_master where type = 'table' and name not like 'sqlite_%' and name not like '__drizzle%' order by name`,
  )) as { name: string }[];
  const out: Snapshot = {};
  for (const { name } of tables) {
    const rows = (await db.all(sql.raw(`select * from "${name}" order by rowid`))) as unknown[];
    out[name] = rows.map((r) => JSON.stringify(r));
  }
  return out;
}

/** Per table: how many rows were removed and added (a changed row counts as one of each). Empty when nothing changed. */
function diff(before: Snapshot, after: Snapshot): Record<string, { removed: number; added: number }> {
  const out: Record<string, { removed: number; added: number }> = {};
  for (const name of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const b = new Set(before[name] ?? []);
    const a = new Set(after[name] ?? []);
    const removed = [...b].filter((r) => !a.has(r)).length;
    const added = [...a].filter((r) => !b.has(r)).length;
    if (removed || added) out[name] = { removed, added };
  }
  return out;
}

async function seed(callers: CustomTestContext["apiCallers"]) {
  const bookmark1 = await callers[0].bookmarks.createBookmark({ url: "https://appworks-probe.example/one", type: BookmarkTypes.LINK });
  const bookmark2 = await callers[1].bookmarks.createBookmark({ url: "https://appworks-probe.example/two", type: BookmarkTypes.LINK });
  const own = await callers[0].highlights.create({ bookmarkId: bookmark1.id, startOffset: 1, endOffset: 5, color: "yellow", text: "synthetic one", note: "" });
  const sibling = await callers[0].highlights.create({ bookmarkId: bookmark1.id, startOffset: 6, endOffset: 9, color: "blue", text: "synthetic sibling", note: "" });
  const other = await callers[1].highlights.create({ bookmarkId: bookmark2.id, startOffset: 1, endOffset: 5, color: "red", text: "synthetic other", note: "" });
  return { own, sibling, other };
}

describe("AppWorks probe: highlights.delete", () => {
  test<CustomTestContext>("owner deletes exactly one highlights row", async ({ apiCallers, unauthedAPICaller, db }) => {
    const { own } = await seed(apiCallers);
    const before = await snapshot(db);
    const deleted = await apiCallers[0].highlights.delete({ highlightId: own.id });
    expect(deleted.id).toBe(own.id);
    expect(diff(before, await snapshot(db))).toEqual({ highlights: { removed: 1, added: 0 } });
  });

  // Karakeep's test database (packages/db/drizzle.ts getInMemoryDB) does not set PRAGMA foreign_keys; production does
  // (packages/db/sqlite.ts). better-sqlite3's build defines SQLITE_DEFAULT_FOREIGN_KEYS=1 (deps/defines.gypi), so the
  // expectation is that the test database enforces foreign keys anyway. This case checks that, on the connection the
  // other cases use, after the same delete.
  test<CustomTestContext>("the test database enforces foreign keys while deleting", async ({ apiCallers, unauthedAPICaller, db }) => {
    const { own } = await seed(apiCallers);
    await apiCallers[0].highlights.delete({ highlightId: own.id });
    const foreignKeys = (await db.all(sql`pragma foreign_keys`)) as { foreign_keys: number }[];
    expect(foreignKeys[0]?.foreign_keys).toBe(1);
  });

  test<CustomTestContext>("another user cannot delete it and nothing changes", async ({ apiCallers, unauthedAPICaller, db }) => {
    const { own } = await seed(apiCallers);
    const before = await snapshot(db);
    await expect(apiCallers[1].highlights.delete({ highlightId: own.id })).rejects.toThrow(/User is not allowed to access resource/);
    expect(diff(before, await snapshot(db))).toEqual({});
  });

  test<CustomTestContext>("an unknown id is not found and nothing changes", async ({ apiCallers, unauthedAPICaller, db }) => {
    await seed(apiCallers);
    const before = await snapshot(db);
    await expect(apiCallers[0].highlights.delete({ highlightId: "appworks-probe-no-such-id" })).rejects.toThrow(/Highlight not found/);
    expect(diff(before, await snapshot(db))).toEqual({});
  });

  test<CustomTestContext>("an unauthenticated caller is refused and nothing changes", async ({ apiCallers, unauthedAPICaller, db }) => {
    const { own } = await seed(apiCallers);
    const before = await snapshot(db);
    await expect(unauthedAPICaller.highlights.delete({ highlightId: own.id })).rejects.toThrow(/UNAUTHORIZED/);
    expect(diff(before, await snapshot(db))).toEqual({});
  });

  test<CustomTestContext>("an API key with only highlights:read is refused and nothing changes", async ({ apiCallers, unauthedAPICaller, db }) => {
    const { own } = await seed(apiCallers);
    const key = await apiCallers[0].apiKeys.create({ name: "appworks probe read-only", scopes: ["highlights:read"] });
    const readOnlyCaller = await getApiKeyCallerForPlainKey(db, key.key);
    const before = await snapshot(db);
    await expect(readOnlyCaller.highlights.delete({ highlightId: own.id })).rejects.toThrow(/missing required scope: highlights:readwrite/);
    expect(diff(before, await snapshot(db))).toEqual({});
  });
});
