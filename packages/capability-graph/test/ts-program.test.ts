import { describe, expect, it } from "vitest";
import { analyzeTypeScript, assessRepository } from "@appport/assessment";
import { buildGraph, checkFinding, resolveCitation, type Finding } from "../src/index.js";
import { lineOf, notesApp } from "./notes-app.js";

/** A small NestJS app: a mounted controller, guards, a Knex service, an interface, a callback and an off-path writer. */
const FILES: Record<string, string> = {
  "package.json": `{ "name": "nest-notes", "dependencies": { "@nestjs/common": "11.0.0", "knex": "3.0.0" } }\n`,
  "src/tables.ts": `export const TableNote = 'note';\nexport const TableAudit = 'audit';\n`,
  "src/app.module.ts": `import { Module } from '@nestjs/common';
import { APP_GUARD, RouterModule } from '@nestjs/core';
import { ApiModule } from './api.module';
import { CsrfGuard } from './csrf.guard';
export const API_PREFIX = '/api';
const routes = [{ path: API_PREFIX, module: ApiModule }];
@Module({ imports: [RouterModule.register(routes)], providers: [{ provide: APP_GUARD, useClass: CsrfGuard }] })
export class AppModule {}
`,
  "src/api.module.ts": `import { Module } from '@nestjs/common';
import { NotesController } from './notes.controller';
@Module({ controllers: [NotesController] })
export class ApiModule {}
`,
  "src/csrf.guard.ts": `export class CsrfGuard {
  canActivate(context: unknown): boolean {
    return true;
  }
}
`,
  "src/session.guard.ts": `export class SessionGuard {
  canActivate(context: unknown): boolean {
    return Boolean(context);
  }
}
`,
  "src/cache.ts": `export interface Cache {
  remember(id: string): void;
}
export class MemoryCache implements Cache {
  remember(id: string): void {
    this.store(id);
  }
  private store(id: string): void {}
}
`,
  "src/notes.service.ts": `import { Knex } from 'knex';
import { createHash } from 'node:crypto';
import { TableNote, TableAudit } from './tables';
import { Cache } from './cache';
export class NotesService {
  constructor(private readonly knex: Knex, private cache: Cache) {}

  async getNote(id: string): Promise<unknown> {
    this.cache.remember(id);
    return this.knex(TableNote).select().where('id', id).first();
  }

  async deleteNote(id: string): Promise<void> {
    await this.knex.transaction(async (transaction) => {
      await transaction(TableNote).where('id', id).delete();
      this.audit(id);
    });
  }

  private audit(id: string): void {
    const digest = createHash('sha256').update(id).digest('hex');
    void digest;
  }

  async purgeAudit(): Promise<void> {
    await this.knex(TableAudit).delete();
  }
}
`,
  "src/notes.controller.ts": `import { Controller, Delete, Get, Param, UseGuards } from '@nestjs/common';
import { NotesService } from './notes.service';
import { SessionGuard } from './session.guard';
import { RequirePermission } from './permission';

@UseGuards(SessionGuard)
@Controller('notes')
export class NotesController {
  constructor(private notesService: NotesService) {}

  @Get(':id')
  async getNote(@Param('id') id: string): Promise<unknown> {
    return this.notesService.getNote(id);
  }

  @Delete(':id')
  @RequirePermission('owner')
  async deleteNote(@Param('id') id: string, callback: (x: string) => void): Promise<void> {
    await this.notesService.deleteNote(id);
    callback(id);
  }
}
`,
  "src/permission.ts": `export function RequirePermission(level: string) {
  return () => level;
}
`,
  "src/legacy.js": `const express = require('express');
const app = express();
app.get('/legacy', function legacy(req, res) {
  res.send('ok');
});
`,
  "test/notes.e2e-spec.ts": `import { API_PREFIX } from '../src/app.module';
describe('Notes', () => {
  it('reads a note', async () => {
    await agent.get(\`\${API_PREFIX}/notes/\${id}\`).expect(200);
  });
  it('reads a user', async () => {
    await agent.get(\`\${API_PREFIX}/users/\${id}\`).expect(200);
  });
  it('reads settings', async () => {
    settings.get('notes');
  });
});
`,
};

const svc = "src/notes.service.ts";
const ctl = "src/notes.controller.ts";

function setup() {
  const app = notesApp(FILES);
  const assessment = assessRepository(app.repo, { scanner: 2 });
  const program = analyzeTypeScript(app.repo);
  const graph = buildGraph({ assessment, repo: app.repo, program, createdAt: "2026-12-16T00:00:00Z" });
  return { app, assessment, program, graph };
}

const GET = "operation:http.get-notes-id";
const DELETE = "operation:http.delete-notes-id";
const reads = (subject: string, table: string, citations: Finding["citations"]): Finding =>
  ({ id: `reads.${table}`, kind: "relationship", subject, relation: "reads", object: { kind: "data", key: `table:${table}`, label: table }, statement: `reads ${table}`, citations }) as Finding;
const writes = (subject: string, table: string, citations: Finding["citations"]): Finding => ({ ...reads(subject, table, citations), id: `writes.${table}`, relation: "writes" }) as Finding;

describe("TypeScript program analysis", () => {
  it("reads routes with their mount prefix, calls by declared type, tables, guards and tests", () => {
    const { program } = setup();
    expect(program.routes.map((r) => `${r.method} ${r.path}`).sort()).toEqual(["DELETE /api/notes/:id", "GET /api/notes/:id"]);
    const call = (caller: string, target: string) => program.resolved.find((s) => s.caller.endsWith(caller) && s.targets.some((t) => t.endsWith(target)));
    expect(call("NotesController.getNote", "NotesService.getNote")?.via).toBe("direct");
    // Through an interface: dispatch to the implementation.
    expect(call("NotesService.getNote", "MemoryCache.remember")?.via).toBe("interface");
    // Inside the transaction callback: nested.
    expect(call("NotesService.deleteNote", "NotesService.audit")?.nested).toBe(true);
    // Guards run by the framework: class decorator and APP_GUARD.
    expect(call("NotesController.getNote", "SessionGuard.canActivate")?.via).toBe("interface");
    expect(call("NotesController.getNote", "CsrfGuard.canActivate")).toBeDefined();
    expect(program.guards.filter((g) => g.symbol.endsWith("deleteNote")).map((g) => `${g.scope} ${g.decorator}(${g.argument})`).sort()).toEqual(["class UseGuards(SessionGuard)", "global APP_GUARD(CsrfGuard)", "method RequirePermission(owner)"]);
    // A parameter called as a function is not a program function: neither resolved nor counted.
    expect(program.resolved.some((s) => s.callee === "callback")).toBe(false);
    // Tables: read and write; a hash's .update() is not a table.
    expect(program.tables.map((t) => `${t.symbol.split(".").pop()} ${t.table} ${t.operation}`).sort()).toEqual(["deleteNote note write", "getNote note read", "purgeAudit audit write"]);
    expect(Object.keys(program.tableNames).sort()).toEqual(["TableAudit", "TableNote"]);
    // Tests: the request with a module-constant prefix matches the GET route; settings.get is not a request.
    const t = program.tests.find((x) => x.name === "Notes > reads a note")!;
    expect(t.requests).toHaveLength(1);
    expect(t.requests[0]!.symbols[0]).toMatch(/NotesController\.getNote$/);
    expect(program.tests.find((x) => x.name === "Notes > reads settings")!.requests).toEqual([]);
    expect(analyzeTypeScript(setup().app.repo).digest).toBe(program.digest);
  });

  it("quotes what each test asserts, and reads an overlay file as part of the program", () => {
    const { program, app } = setup();
    const t = program.tests.find((x) => x.name === "Notes > reads a note")!;
    expect(t.expects).toEqual([{ line: 4, text: "await agent.get(`${API_PREFIX}/notes/${id}`).expect(200);", status: 200 }]);
    expect(program.tests.find((x) => x.name === "Notes > reads settings")!.expects).toEqual([]);
    const probe = `import { API_PREFIX } from '../src/app.module';
describe('Probe', () => {
  it('deletes a note', async () => {
    const before = await snapshot();
    await agent.delete(\`\${API_PREFIX}/notes/\${id}\`).expect(204);
    expect(diff(before, await snapshot())).toEqual({ note: 1 });
  });
});
`;
    const withProbe = analyzeTypeScript(app.repo, { overlay: { "test/appworks-probe.e2e-spec.ts": probe } });
    const p = withProbe.tests.find((x) => x.path === "test/appworks-probe.e2e-spec.ts")!;
    expect(p.literal).toBe(true);
    expect(p.requests[0]!.symbols[0]).toMatch(/NotesController\.deleteNote$/);
    expect(p.expects.map((e) => e.status ?? e.line)).toEqual([204, 6]);
    expect(withProbe.digest).not.toBe(program.digest);
  });

  it("gives route operations a call graph, tables, guards and tests in the capability graph", () => {
    const { graph } = setup();
    const out = (op: string, kind: string) => graph.edges.filter((e) => e.from === op && e.kind === kind).map((e) => e.to).sort();
    expect(out(GET, "reads")).toEqual(["data:table:note"]);
    expect(out(DELETE, "writes")).toEqual(["data:table:note"]);
    expect(out(DELETE, "writes")).not.toContain("data:table:audit");
    expect(out(DELETE, "guarded-by")).toEqual(["authority:guard:CsrfGuard", "authority:guard:SessionGuard", "authority:requirement:RequirePermission(owner)"]);
    expect(out(GET, "covered-by")).toEqual(["test:test/notes.e2e-spec.ts#Notes > reads a note"]);
    // Reachability goes all the way down: the interface implementation's helper (depth 3), the nested audit (depth 2).
    expect(out(GET, "reaches").some((f) => f.endsWith("MemoryCache.store"))).toBe(true);
    expect(out(DELETE, "reaches").some((f) => f.endsWith("NotesService.audit"))).toBe(true);
    expect(out(DELETE, "reaches").some((f) => f.endsWith("NotesService.purgeAudit"))).toBe(false);
    expect(out(DELETE, "covered-by")).toEqual([]);
    expect(graph.nodes.find((n) => n.id === "data:table:note")!.attributes.names).toEqual(["TableNote"]);
    expect(graph.sources.map((s) => s.kind)).toContain("program");
  });

  it("places citations on the operation's path and refuses claims off it", () => {
    const { app, graph } = setup();
    const at = (path: string, text: string) => lineOf(path, text, FILES);
    const rel = (op: string, c: { path: string; line: number; quote: string }) => resolveCitation(graph, app.repo, c, op).relation;
    expect(rel(GET, at(ctl, "return this.notesService.getNote(id)"))).toBe("handler");
    expect(rel(GET, at(svc, "this.knex(TableNote).select()"))).toBe("direct");
    expect(rel(GET, at("src/cache.ts", "private store"))).toBe("dispatch");
    expect(rel(DELETE, at(svc, "const digest"))).toBe("conditional");
    expect(rel(DELETE, at(svc, "this.knex(TableAudit)"))).toBe("unreached");
    expect(rel(GET, at("test/notes.e2e-spec.ts", "agent.get"))).toBe("test");

    // The constant names the table: accepted on the path.
    expect(checkFinding(graph, app.repo, reads(GET, "note", [at(svc, "this.knex(TableNote).select()")])).reasons).toEqual([]);
    expect(checkFinding(graph, app.repo, writes(DELETE, "note", [at(svc, "transaction(TableNote).where")])).reasons).toEqual([]);
    // A real write, but by a function this operation does not reach.
    const offPath = checkFinding(graph, app.repo, writes(DELETE, "audit", [at(svc, "this.knex(TableAudit)")]));
    expect(offPath.reasons.join("; ")).toMatch(/does not reach/);
    // A read cited at the controller line, which names no table.
    expect(checkFinding(graph, app.repo, reads(GET, "note", [at(ctl, "return this.notesService.getNote(id)")])).reasons.join("; ")).toMatch(/no cited line names the table note/);
    // covered-by: the request line for the route, not another route's.
    const covered = (op: string): Finding => ({ id: "covered", kind: "relationship", subject: op, relation: "covered-by", object: "test:test/notes.e2e-spec.ts#Notes > reads a note", statement: "requests it", citations: [at("test/notes.e2e-spec.ts", "agent.get")] }) as Finding;
    expect(checkFinding(graph, app.repo, covered(GET)).reasons).toEqual([]);
    expect(checkFinding(graph, app.repo, covered(DELETE)).reasons.join("; ")).toMatch(/calls .* or requests its route/);
    // The right method, another route.
    expect(checkFinding(graph, app.repo, { ...covered(GET), citations: [at("test/notes.e2e-spec.ts", "/users/")] }).reasons.join("; ")).toMatch(/requests its route/);
    // A JavaScript route the program does not read has no call graph, even though the graph has calls.
    const legacy = graph.nodes.find((n) => n.kind === "operation" && n.id.includes("legacy"))!;
    expect(legacy).toBeDefined();
    expect(rel(legacy.id, at(svc, "this.knex(TableAudit)"))).toBe("no-call-graph");
  });

  it("without the program, a TypeScript operation has no call graph: nothing is called unreached", () => {
    const app = notesApp(FILES);
    const graph = buildGraph({ assessment: assessRepository(app.repo, { scanner: 2 }), repo: app.repo, createdAt: "2026-12-16T00:00:00Z" });
    const c = lineOf(svc, "this.knex(TableAudit)", FILES);
    expect(resolveCitation(graph, app.repo, c, DELETE).relation).not.toBe("unreached");
    const check = checkFinding(graph, app.repo, writes(DELETE, "audit", [c]));
    expect(check.reasons.join("; ")).not.toMatch(/does not reach/);
  });
});
