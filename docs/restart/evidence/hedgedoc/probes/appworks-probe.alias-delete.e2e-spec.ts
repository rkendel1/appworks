/*
 * AppWorks probe (not part of HedgeDoc). It checks what the application's own DELETE alias tests do not assert: the
 * state of every table before and after the request. A denied request must leave every table unchanged; the owner's
 * successful delete must remove exactly the one alias row and change nothing else. It uses HedgeDoc's own test setup and
 * its in-memory SQLite database (the app's connection, taken from the Nest module).
 */
import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import type { Knex } from 'knex';
import { getConnectionToken } from 'nest-knexjs';
import request from 'supertest';
import { PRIVATE_API_PREFIX } from '../../src/app.module';
import type { TestSetup } from '../test-setup';
import { noteAlias1, TestSetupBuilder } from '../test-setup';
import { setupAgent } from './utils/setup-agent';
import { DefaultTestAlias } from '../utils';

type Rows = Record<string, string[]>;

async function snapshot(db: Knex): Promise<Rows> {
  const tables = (await db.raw(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
  )) as Array<{ name: string }>;
  const out: Rows = {};
  for (const { name } of tables) {
    const rows = (await db(name).select('*')) as object[];
    out[name] = rows.map((row) => JSON.stringify(row)).sort();
  }
  return out;
}

function diff(before: Rows, after: Rows): Record<string, { removed: string[]; added: string[] }> {
  const out: Record<string, { removed: string[]; added: string[] }> = {};
  for (const table of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const b = before[table] ?? [];
    const a = after[table] ?? [];
    const removed = b.filter((row) => !a.includes(row));
    const added = a.filter((row) => !b.includes(row));
    if (removed.length || added.length) out[table] = { removed, added };
  }
  return out;
}

describe('AppWorks probe', () => {
  let testSetup: TestSetup;
  let db: Knex;
  let agentNotLoggedIn: request.SuperAgentTest;
  let agentUser1: request.SuperAgentTest;
  let agentUser2: request.SuperAgentTest;
  let forbiddenAlias: string;
  let noteId: number;
  const newAlias = DefaultTestAlias;

  beforeEach(async () => {
    testSetup = await TestSetupBuilder.create().withUsers().withNotes().build();
    await testSetup.init();
    const agents = await setupAgent(testSetup);
    agentNotLoggedIn = agents[0];
    agentUser1 = agents[2];
    agentUser2 = agents[3];
    forbiddenAlias = testSetup.configService.get('noteConfig').forbiddenAliases[0];
    noteId = await testSetup.notesService.getNoteIdByAlias(noteAlias1);
    await testSetup.aliasService.addAlias(noteId, newAlias);
    db = testSetup.moduleRef.get<Knex>(getConnectionToken(), { strict: false });
  });

  afterEach(async () => {
    await testSetup.cleanup();
  });

  describe('DELETE alias state', () => {
    it('a denied unknown alias leaves every table unchanged', async () => {
      const before = await snapshot(db);
      await agentUser1.delete(`${PRIVATE_API_PREFIX}/alias/i_dont_exist`).expect(404);
      expect(diff(before, await snapshot(db))).toEqual({});
    });

    it('a denied forbidden alias leaves every table unchanged', async () => {
      const before = await snapshot(db);
      await agentUser1.delete(`${PRIVATE_API_PREFIX}/alias/${forbiddenAlias}`).expect(403);
      expect(diff(before, await snapshot(db))).toEqual({});
    });

    it('a denied non-owner leaves every table unchanged', async () => {
      const before = await snapshot(db);
      await agentUser2.delete(`${PRIVATE_API_PREFIX}/alias/${newAlias}`).expect(401);
      expect(diff(before, await snapshot(db))).toEqual({});
    });

    it('a denied primary alias leaves every table unchanged', async () => {
      const before = await snapshot(db);
      await agentUser1.delete(`${PRIVATE_API_PREFIX}/alias/${noteAlias1}`).expect(400);
      expect(diff(before, await snapshot(db))).toEqual({});
    });

    it('a denied anonymous request leaves every table unchanged', async () => {
      const before = await snapshot(db);
      await agentNotLoggedIn.delete(`${PRIVATE_API_PREFIX}/alias/${newAlias}`).expect(401);
      expect(diff(before, await snapshot(db))).toEqual({});
    });

    it('the owner deleting a non-primary alias removes exactly that alias row', async () => {
      const before = await snapshot(db);
      const target = (before['alias'] ?? []).filter((row) => (JSON.parse(row) as { alias: string }).alias === newAlias);
      expect(target).toHaveLength(1);
      await agentUser1.delete(`${PRIVATE_API_PREFIX}/alias/${newAlias}`).expect(204);
      expect(diff(before, await snapshot(db))).toEqual({ alias: { removed: target, added: [] } });
      await expect(testSetup.notesService.getNoteIdByAlias(noteAlias1)).resolves.toBe(noteId);
    });
  });
});
