/*
 * AppWorks probe (not part of HedgeDoc). What deleting a note does to the rows that refer to it, through
 * DELETE /api/private/notes/:noteAlias and HedgeDoc's own test setup, which migrates a fresh database.
 *
 * - NoteService.deleteNote removes one `note` row. The migrations declare ON DELETE CASCADE from alias, revision,
 *   note_user_permission, note_group_permission, user_pinned_note, visited_notes and media_upload_note to note, and from
 *   authorship_info and revision_tag to revision.
 * - Whether the database enforces those keys is unknown statically: nothing in the code sets the pragma.
 * - The probe derives the predicted removals from this fixture's actual rows, follows the declared keys, and prints the
 *   observed change, `PRAGMA foreign_keys` and any orphans as `APPWORKS-STATE` lines before asserting. So the evidence is
 *   recorded even when the prediction is wrong.
 */
import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import type { Knex } from 'knex';
import { getConnectionToken } from 'nest-knexjs';
import type request from 'supertest';
import { PRIVATE_API_PREFIX } from '../../src/app.module';
import type { TestSetup } from '../test-setup';
import { noteAlias1, TestSetupBuilder } from '../test-setup';
import { setupAgent } from './utils/setup-agent';

type Rows = Record<string, string[]>;
type Change = Record<string, { removed: number; added: number }>;

const NOTE_CHILDREN = ['alias', 'revision', 'note_user_permission', 'note_group_permission', 'user_pinned_note', 'visited_notes', 'media_upload_note'];
const REVISION_CHILDREN = ['authorship_info', 'revision_tag'];

async function snapshot(db: Knex): Promise<Rows> {
  const tables = (await db.raw("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")) as Array<{ name: string }>;
  const out: Rows = {};
  for (const { name } of tables) out[name] = ((await db(name).select('*')) as object[]).map((row) => JSON.stringify(row)).sort();
  return out;
}

function diff(before: Rows, after: Rows): Change {
  const out: Change = {};
  for (const table of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const b = new Set(before[table] ?? []);
    const a = new Set(after[table] ?? []);
    const removed = [...b].filter((row) => !a.has(row)).length;
    const added = [...a].filter((row) => !b.has(row)).length;
    if (removed || added) out[table] = { removed, added };
  }
  return out;
}

/** The rows the declared cascades would remove for this note, counted in the fixture's actual state. */
async function predicted(db: Knex, noteId: number): Promise<Change> {
  const out: Change = { note: { removed: 1, added: 0 } };
  for (const table of NOTE_CHILDREN) {
    const n = Number(((await db(table).where('note_id', noteId).count({ n: '*' })) as Array<{ n: number }>)[0]!.n);
    if (n) out[table] = { removed: n, added: 0 };
  }
  const revisions = (await db('revision').where('note_id', noteId).select('uuid')) as Array<{ uuid: string }>;
  for (const table of REVISION_CHILDREN) {
    const n = revisions.length ? Number(((await db(table).whereIn('revision_id', revisions.map((r) => r.uuid)).count({ n: '*' })) as Array<{ n: number }>)[0]!.n) : 0;
    if (n) out[table] = { removed: n, added: 0 };
  }
  return out;
}

/** Rows left referring to a note or revision that no longer exists. */
async function orphans(db: Knex): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const table of NOTE_CHILDREN) {
    const n = Number(((await db(table).whereNotIn('note_id', db('note').select('id')).count({ n: '*' })) as Array<{ n: number }>)[0]!.n);
    if (n) out[table] = n;
  }
  for (const table of REVISION_CHILDREN) {
    const n = Number(((await db(table).whereNotIn('revision_id', db('revision').select('uuid')).count({ n: '*' })) as Array<{ n: number }>)[0]!.n);
    if (n) out[table] = n;
  }
  return out;
}

function record(label: string, change: unknown) {
  console.log(`APPWORKS-STATE ${JSON.stringify({ label, change })}`);
}

describe('AppWorks probe: note delete cascade', () => {
  let testSetup: TestSetup;
  let db: Knex;
  let agentUser1: request.SuperAgentTest;
  let agentUser2: request.SuperAgentTest;
  let noteId: number;

  beforeEach(async () => {
    testSetup = await TestSetupBuilder.create().withUsers().withNotes().build();
    await testSetup.init();
    const agents = await setupAgent(testSetup);
    agentUser1 = agents[2];
    agentUser2 = agents[3];
    db = testSetup.moduleRef.get<Knex>(getConnectionToken(), { strict: false });
    noteId = await testSetup.notesService.getNoteIdByAlias(noteAlias1);
    // Synthetic dependents of user 1's note, each through HedgeDoc's own services.
    await testSetup.aliasService.addAlias(noteId, 'appworks-probe-second-alias');
    await testSetup.permissionsService.setUserPermission(noteId, testSetup.userIds[1], false);
    await testSetup.notesService.markNoteAsVisited(noteId, testSetup.userIds[1]);
    await testSetup.exploreService.setNotePinStatus(testSetup.userIds[0], noteId, true);
  });

  afterEach(async () => {
    await testSetup.cleanup();
  });

  it('the owner deleting a note removes exactly the rows its declared cascades reach', async () => {
    const pragma = (await db.raw('PRAGMA foreign_keys')) as unknown;
    const expected = await predicted(db, noteId);
    const before = await snapshot(db);
    const response = await agentUser1.delete(`${PRIVATE_API_PREFIX}/notes/${noteAlias1}`).set('Content-Type', 'application/json').send({ keepMedia: false });
    const change = diff(before, await snapshot(db));
    const left = await orphans(db);
    record('owner deletes note', { status: response.status, pragma, predicted: expected, change, orphans: left });
    expect(response.status).toBe(204);
    expect(change).toEqual(expected);
    expect(left).toEqual({});
  });

  it("a user with read permission deleting another's note is refused and nothing changes", async () => {
    const before = await snapshot(db);
    const response = await agentUser2.delete(`${PRIVATE_API_PREFIX}/notes/${noteAlias1}`).set('Content-Type', 'application/json').send({ keepMedia: false });
    const change = diff(before, await snapshot(db));
    record('non-owner deletes note', { status: response.status, change });
    expect(response.status).not.toBe(204);
    expect(change).toEqual({});
  });
});
