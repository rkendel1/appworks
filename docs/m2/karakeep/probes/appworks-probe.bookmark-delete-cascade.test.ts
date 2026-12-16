// AppWorks probe (not part of Karakeep): what deleting a bookmark does to related records, through the real tRPC path
// and Karakeep's migrated in-memory SQLite. Every table is read before and after; the change per table is printed as an
// `APPWORKS-STATE` line (so it is recorded even if an expectation fails) and compared with the prediction AppWorks made
// from the applied migrations: foreign keys ON DELETE CASCADE from bookmarkLinks, highlights, tagsOnBookmarks,
// bookmarksInLists and userReadingProgress to bookmarks; tags and lists themselves are not referenced by the bookmark.
import { beforeEach, describe, expect, test } from "vitest";
import { sql } from "drizzle-orm";

import { BookmarkTypes } from "@karakeep/shared/types/bookmarks";

import type { CustomTestContext, TestDB } from "../testUtils";
import { defaultBeforeEach, getTestQueueMocks } from "../testUtils";

beforeEach<CustomTestContext>(defaultBeforeEach(true));

type Snapshot = Record<string, string[]>;

async function snapshot(db: TestDB): Promise<Snapshot> {
  const tables = (await db.all(
    sql`select name from sqlite_master where type = 'table' and name not like 'sqlite_%' and name not like '__drizzle%' order by name`,
  )) as { name: string }[];
  const out: Snapshot = {};
  for (const { name } of tables) out[name] = ((await db.all(sql.raw(`select * from "${name}" order by rowid`))) as unknown[]).map((r) => JSON.stringify(r));
  return out;
}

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

function record(label: string, change: unknown) {
  console.log(`APPWORKS-STATE ${JSON.stringify({ label, change })}`);
}

async function seed(callers: CustomTestContext["apiCallers"]) {
  const target = await callers[0].bookmarks.createBookmark({ url: "https://appworks-probe.example/target", type: BookmarkTypes.LINK });
  const sibling = await callers[0].bookmarks.createBookmark({ url: "https://appworks-probe.example/sibling", type: BookmarkTypes.LINK });
  const foreign = await callers[1].bookmarks.createBookmark({ url: "https://appworks-probe.example/foreign", type: BookmarkTypes.LINK });
  await callers[0].bookmarks.updateTags({ bookmarkId: target.id, attach: [{ tagName: "probe-shared" }, { tagName: "probe-only" }], detach: [] });
  await callers[0].bookmarks.updateTags({ bookmarkId: sibling.id, attach: [{ tagName: "probe-shared" }], detach: [] });
  await callers[0].highlights.create({ bookmarkId: target.id, startOffset: 1, endOffset: 4, color: "yellow", text: "synthetic", note: "" });
  const list = await callers[0].lists.create({ name: "probe list", type: "manual", icon: "x" });
  await callers[0].lists.addToList({ listId: list.id, bookmarkId: target.id });
  await callers[0].lists.addToList({ listId: list.id, bookmarkId: sibling.id });
  await callers[0].bookmarks.updateReadingProgress({ bookmarkId: target.id, readingProgressOffset: 10 });
  return { target, sibling, foreign };
}

describe("AppWorks probe: bookmarks.deleteBookmark cascade", () => {
  test<CustomTestContext>("the owner's delete removes the bookmark and exactly its dependent rows", async ({ apiCallers, db }) => {
    const { target, sibling } = await seed(apiCallers);
    const queues = getTestQueueMocks();
    queues.searchIndexingEnqueue.mockClear();
    queues.embeddingsEnqueue.mockClear();
    const before = await snapshot(db);
    await apiCallers[0].bookmarks.deleteBookmark({ bookmarkId: target.id });
    const change = diff(before, await snapshot(db));
    record("owner deletes target", change);
    expect(change).toEqual({
      bookmarks: { removed: 1, added: 0 },
      bookmarkLinks: { removed: 1, added: 0 },
      highlights: { removed: 1, added: 0 },
      tagsOnBookmarks: { removed: 2, added: 0 },
      bookmarksInLists: { removed: 1, added: 0 },
      userReadingProgress: { removed: 1, added: 0 },
    });
    // The sibling keeps its tag and list membership: shared tags and the list are not deleted.
    expect((await apiCallers[0].bookmarks.getBookmark({ bookmarkId: sibling.id })).tags.map((t) => t.name)).toEqual(["probe-shared"]);
    // Search index and embeddings are maintained asynchronously: the delete only enqueues their removal.
    expect(queues.searchIndexingEnqueue).toHaveBeenCalledWith(expect.objectContaining({ bookmarkId: target.id, type: "delete" }), expect.anything());
    expect(queues.embeddingsEnqueue).toHaveBeenCalledWith(expect.objectContaining({ bookmarkId: target.id, type: "delete" }), expect.anything());
  });

  test<CustomTestContext>("another user's delete is refused and nothing changes", async ({ apiCallers, db }) => {
    const { target } = await seed(apiCallers);
    const before = await snapshot(db);
    await expect(apiCallers[1].bookmarks.deleteBookmark({ bookmarkId: target.id })).rejects.toThrow();
    const change = diff(before, await snapshot(db));
    record("other user deletes target", change);
    expect(change).toEqual({});
  });
});
