/**
 * A data model (`appworks.data-model/1`) in the capability graph: tables become `data:table:<name>` nodes with their
 * declared structure, foreign keys and ORM relations become `references` edges (layer `data`), and the engines the schemas
 * and connection sites show become `data:system:<engine>` nodes with `stored-in` edges.
 *
 * One node per table name. An application with several schemas (Memos declares each table for SQLite, Postgres and MySQL;
 * Karakeep declares it in Drizzle and in the SQL migrations generated from it) gets one node per name, with each schema's
 * declaration kept apart in `attributes.schemas`. The name is what the operations' queries use and what the program's
 * `reads`/`writes` edges point at; which engine serves a query is configuration, which static reading cannot settle.
 * Merging the declarations would hide where they differ (Memos's CHECKs exist only on SQLite), so they are listed, not merged.
 *
 * Nothing here derives ownership: a foreign key is a structural reference. `references` carries how it is declared
 * (`sql`, `drizzle`, `knex`, `orm-relation`) and whether the database enforces it, cited; an ORM relation is never a
 * database constraint (`enforced: "application-or-orm"`).
 */
import { createHash } from "node:crypto";
import type { DataModel, DataModelEntity, DataModelReference } from "@appport/assessment";
import type { EdgeKind, GraphEdge, GraphEvidence, GraphNode, NodeKind, Status } from "./model.js";

/** What `addDataModel` needs from the graph builder. */
export interface DataBuilder {
  readonly nodes: Map<string, GraphNode>;
  readonly unknowns: Array<{ subject: string; evidence: string }>;
  addEvidence(record: GraphEvidence): string;
  node(kind: NodeKind, key: string, label: string, refs: string[], attributes?: Record<string, unknown>): GraphNode;
  edge(kind: EdgeKind, from: string, to: string, refs: string[], attributes?: Record<string, unknown>, status?: Status): GraphEdge;
}

export type ReferenceEnforcement = "database" | "not-enforced" | "unknown" | "application-or-orm" | "mixed";

/** One declaration of a foreign key, in one schema. */
export interface ForeignKeyDeclaration {
  schema: string;
  dialect: string;
  declaredBy: "sql" | "drizzle" | "knex";
  onDelete: string;
  onUpdate: string;
  /** The actions as written; absent when the declaration does not write one (then it is NO ACTION). */
  written: { onDelete?: string; onUpdate?: string };
  enforced: "database" | "not-enforced" | "unknown";
  enforcementBasis: string;
  enforcementSites: Array<{ path: string; line: number }>;
  applied: "present" | "absent" | "unknown";
  declaredAt: { path: string; line: number };
}

/** One foreign key (a column list referencing another), however many schemas declare it. */
export interface ForeignKeyConstraint {
  /** Stable identity: `fk:<table>(<columns>)-><table>(<columns>)`; it does not change when a declaration moves. */
  id: string;
  columns: string[];
  refColumns: string[];
  /** The action when every declaration agrees, else `differs` (see `declarations`). */
  onDelete: string;
  onUpdate: string;
  declaredBy: string[];
  enforced: "database" | "not-enforced" | "unknown" | "mixed";
  declarations: ForeignKeyDeclaration[];
}

export interface OrmReference {
  schema: string;
  name: string;
  fields: string[];
  references: string[];
  relationName?: string;
  /** Declared on the referenced side of a one-to-one (`one(T, { fields: [this.id], references: [T.id] })`). */
  inverse?: true;
  declaredBy: "orm-relation";
  enforced: "application-or-orm";
  declaredAt: { path: string; line: number };
}

export interface TableSchema {
  schema: string;
  kind: string;
  dialect: string;
  declaredBy: string[];
  declaredAt: Array<{ path: string; line: number }>;
  nameResolved?: false;
  fields: DataModelEntity["fields"];
  primaryKey: DataModelEntity["primaryKey"];
  uniques: DataModelEntity["uniques"];
  indexes: DataModelEntity["indexes"];
  checks: DataModelEntity["checks"];
  applied: DataModelEntity["applied"];
}

const SRC = "data-model";
const short = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);
const norm = (action: string | undefined) => (action ? action.toLowerCase().replace(/\s+/g, " ") : "no action");
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const at = (c: { path: string; line: number }) => ({ path: c.path, startLine: c.line, endLine: c.line });

/** Every source location an entity's declaration cites, so a change to any of those files reaches the table. */
function citesOf(e: DataModelEntity): Array<{ path: string; line: number }> {
  const all = [...e.declaredAt, ...e.fields.map((f) => f.declaredAt), ...(e.primaryKey ? [e.primaryKey.declaredAt] : []), ...e.uniques.map((u) => u.declaredAt), ...e.indexes.map((i) => i.declaredAt), ...e.checks.map((c) => c.declaredAt)];
  const first = new Map<string, number>();
  for (const c of all) if (!first.has(c.path) || c.line < first.get(c.path)!) first.set(c.path, c.line);
  return [...first].map(([path, line]) => ({ path, line })).sort((x, y) => cmp(x.path, y.path));
}

export function addDataModel(b: DataBuilder, model: DataModel): void {
  const schemas = new Map(model.schemas.map((s) => [s.id, s]));
  const declared = new Map<string, string>(); // `${schema}\0${table}` -> declaration evidence
  const perTable = new Map<string, TableSchema[]>();
  const knownApplied = new Set<string>();
  const unknownApplied = new Map<string, string>();

  // Tables: one node per name, one declaration (and its own evidence) per schema.
  for (const e of [...model.entities].sort((x, y) => cmp(x.name, y.name) || cmp(x.schema, y.schema))) {
    const s = schemas.get(e.schema);
    const dialect = s?.dialect ?? "unknown";
    const [first, ...rest] = citesOf(e).sort((x, y) => (x.path === e.declaredAt[0]?.path ? -1 : y.path === e.declaredAt[0]?.path ? 1 : cmp(x.path, y.path)));
    const decl = b.addEvidence({
      id: `data-table:${short(`${e.schema}\0${e.name}`)}`,
      status: "observed",
      kind: "data.table-declared",
      statement: `${e.name} is declared in ${e.schema} (${e.declaredBy.join("+")}, ${dialect}) with ${e.fields.length} field(s)${e.nameResolved === false ? "; its name was not resolved" : ""}`,
      ...(e.declaredAt[0] ? { location: at(e.declaredAt[0]) } : first ? { location: at(first) } : {}),
      subject: e.name,
      source: SRC
    });
    declared.set(`${e.schema}\0${e.name}`, decl);
    const refs = [decl];
    // Later files that change the table (ALTER, a rebuilt table, an index): each cited, so `impact` reaches the table.
    for (const c of rest.filter((c) => c.path !== e.declaredAt[0]?.path))
      refs.push(b.addEvidence({ id: `data-table-change:${short(`${e.schema}\0${e.name}\0${c.path}`)}`, status: "observed", kind: "data.table-changed", statement: `${c.path} declares part of ${e.name} in ${e.schema}`, location: at(c), subject: e.name, source: SRC, basis: [decl] }));
    const list = perTable.get(e.name) ?? [];
    list.push({ schema: e.schema, kind: s?.kind ?? e.declaredBy[0] ?? "sql", dialect, declaredBy: [...e.declaredBy], declaredAt: e.declaredAt, ...(e.nameResolved === false ? { nameResolved: false as const } : {}), fields: e.fields, primaryKey: e.primaryKey, uniques: e.uniques, indexes: e.indexes, checks: e.checks, applied: e.applied });
    perTable.set(e.name, list);
    b.node("data", `table:${e.name}`, e.name, refs);
  }

  // Declared versus applied: agreement is observed; each difference is a contradiction with both sides cited.
  for (const e of model.entities) {
    const mine = declared.get(`${e.schema}\0${e.name}`)!;
    const against = e.applied.against;
    const theirs = against ? declared.get(`${against}\0${e.name}`) : undefined;
    const basis = [mine, ...(theirs && theirs !== mine ? [theirs] : [])].sort();
    if (e.applied.status === "matches") {
      knownApplied.add(e.name);
      b.node("data", `table:${e.name}`, e.name, [b.addEvidence({ id: `data-applied:${short(`${e.schema}\0${e.name}`)}`, status: "observed", kind: "data.applied-matches", statement: `${e.name} as declared in ${e.schema} matches the schema the SQLite migrations of ${against ?? e.schema} produce when applied to an empty in-memory database`, subject: e.name, source: SRC, basis })]);
    } else if (e.applied.status === "differs") {
      knownApplied.add(e.name);
      const theirEntity = against ? model.entities.find((x) => x.schema === against && x.name === e.name) : undefined;
      for (const d of e.applied.differences ?? []) {
        const column = /^column (\S+?):/.exec(d)?.[1];
        const declaredField = column ? e.fields.find((f) => f.name === column) : undefined;
        const appliedField = column ? theirEntity?.fields.find((f) => f.name === column) : undefined;
        const sides = `declared ${declaredField ? `at ${declaredField.declaredAt.path}:${declaredField.declaredAt.line}` : `in ${e.schema}`}; applied from ${appliedField ? `${appliedField.declaredAt.path}:${appliedField.declaredAt.line}` : against ?? "the applied schema"}`;
        b.node("data", `table:${e.name}`, e.name, [
          b.addEvidence({
            id: `data-drift:${short(`${e.schema}\0${e.name}\0${d}`)}`,
            status: "contradictory",
            kind: "data.applied-differs",
            statement: `${e.name}: ${e.schema} and the applied schema of ${against ?? "its migrations"} disagree: ${d} (${sides})`,
            ...(declaredField ? { location: at(declaredField.declaredAt) } : e.declaredAt[0] ? { location: at(e.declaredAt[0]) } : {}),
            subject: e.name,
            source: SRC,
            basis
          })
        ]);
      }
    } else unknownApplied.set(e.name, `${e.schema}: ${e.applied.reason ?? "not applied"}`);
  }
  for (const [name, reason] of [...unknownApplied].sort(([a], [c]) => cmp(a, c))) {
    if (knownApplied.has(name)) continue;
    const ref = b.addEvidence({ id: `data-applied-unknown:${short(name)}`, status: "unknown", kind: "data.applied-unknown", statement: `whether the database holds ${name} as declared is unknown: ${reason}`, subject: name, source: SRC });
    b.node("data", `table:${name}`, name, [ref]);
    b.unknowns.push({ subject: `data:table:${name}`, evidence: ref });
  }

  for (const [name, list] of perTable) {
    const node = b.nodes.get(`data:table:${name}`)!;
    const ordered = list.sort((x, y) => cmp(x.schema, y.schema));
    const fieldNames: string[] = [];
    for (const s of ordered) for (const f of s.fields) if (!fieldNames.includes(f.name)) fieldNames.push(f.name);
    const statuses = ordered.map((s) => s.applied.status);
    Object.assign(node.attributes, {
      declaredBy: [...new Set(ordered.flatMap((s) => s.declaredBy))].sort(),
      declaredAt: ordered.flatMap((s) => s.declaredAt),
      engines: [...new Set(ordered.map((s) => s.dialect))].sort(),
      fieldNames,
      appliedSchema: statuses.includes("differs") ? "differs" : statuses.includes("matches") ? "matches" : "unknown",
      schemas: ordered
    });
  }

  // References: one edge per pair of tables; each foreign key (by its columns) listed with every schema declaring it.
  const enforcementRef = (r: DataModelReference) => {
    const site = r.enforcement.sites[0];
    const key = `${r.enforced}\0${r.enforcement.basis}\0${r.enforcement.sites.map((x) => `${x.path}:${x.line}`).join(",")}`;
    return b.addEvidence({
      id: `data-enforcement:${short(key)}`,
      status: r.enforced === "unknown" ? "unknown" : "observed",
      kind: "data.fk-enforcement",
      statement: `foreign keys of this schema are ${r.enforced === "database" ? "enforced by the database" : r.enforced === "not-enforced" ? "not enforced by the database" : "of unknown enforcement"}: ${r.enforcement.basis}${r.enforcement.sites.length ? ` (${r.enforcement.sites.map((x) => `${x.path}:${x.line}`).join(", ")})` : ""}`,
      ...(site ? { location: at(site) } : {}),
      subject: r.enforced,
      source: SRC
    });
  };
  const edges = new Map<string, { from: string; to: string; refs: string[]; status?: Status; fks: Map<string, ForeignKeyConstraint>; orm: OrmReference[] }>();
  const edgeOf = (from: string, to: string) => {
    const key = `${from}\0${to}`;
    let e = edges.get(key);
    if (!e) edges.set(key, (e = { from, to, refs: [], fks: new Map(), orm: [] }));
    return e;
  };
  const unknownEnforcement = new Map<string, string[]>();
  // Identities are keyed by what is declared, not where, so moving a declaration keeps them; a second declaration of the
  // same thing in the same schema (none in Memos, HedgeDoc or Karakeep) gets its location added instead of replacing the first.
  const used = new Set<string>();
  const identity = (prefix: string, what: string, where: { path: string; line: number }) => {
    let id = `${prefix}:${short(what)}`;
    if (used.has(id)) id = `${prefix}:${short(`${what}\0${where.path}\0${where.line}`)}`;
    used.add(id);
    return id;
  };
  for (const r of model.references) {
    const s = schemas.get(r.schema);
    const onDelete = norm(r.onDelete);
    const onUpdate = norm(r.onUpdate);
    const fk = b.addEvidence({
      id: identity("data-fk", `${r.schema}\0${r.declaredBy}\0${r.from.table}\0${r.from.columns.join(",")}\0${r.to.table}\0${r.to.columns.join(",")}`, r.declaredAt),
      status: "observed",
      kind: "data.foreign-key",
      statement: `${r.from.table}(${r.from.columns.join(", ")}) references ${r.to.table}(${r.to.columns.join(", ")}) ON DELETE ${onDelete.toUpperCase()} ON UPDATE ${onUpdate.toUpperCase()}, declared by ${r.declaredBy} in ${r.schema}`,
      location: at(r.declaredAt),
      subject: `${r.from.table}->${r.to.table}`,
      source: SRC
    });
    const from = b.node("data", `table:${r.from.table}`, r.from.table, [fk]).id;
    const to = b.node("data", `table:${r.to.table}`, r.to.table, [fk]).id;
    const e = edgeOf(from, to);
    e.refs.push(fk, enforcementRef(r));
    if (r.applied === "absent") {
      e.status = "contradictory";
      e.refs.push(b.addEvidence({ id: `data-fk-absent:${short(`${r.schema}\0${fk}`)}`, status: "contradictory", kind: "data.fk-not-applied", statement: `${r.from.table}(${r.from.columns.join(", ")}) -> ${r.to.table} is declared in ${r.schema} but absent from the schema its SQL migrations produce`, location: at(r.declaredAt), subject: `${r.from.table}->${r.to.table}`, source: SRC, basis: [fk] }));
    }
    if (r.enforced === "unknown") unknownEnforcement.set(from, [...(unknownEnforcement.get(from) ?? []), `${r.from.table}(${r.from.columns.join(", ")}) -> ${r.to.table} in ${r.schema}: ${r.enforcement.basis}`]);
    const key = `${r.from.columns.join(",")}\0${r.to.columns.join(",")}`;
    const c = e.fks.get(key) ?? { id: `fk:${r.from.table}(${r.from.columns.join(",")})->${r.to.table}(${r.to.columns.join(",")})`, columns: r.from.columns, refColumns: r.to.columns, onDelete, onUpdate, declaredBy: [], enforced: r.enforced, declarations: [] };
    c.declarations.push({ schema: r.schema, dialect: s?.dialect ?? "unknown", declaredBy: r.declaredBy, onDelete, onUpdate, written: { ...(r.onDelete ? { onDelete: r.onDelete } : {}), ...(r.onUpdate ? { onUpdate: r.onUpdate } : {}) }, enforced: r.enforced, enforcementBasis: r.enforcement.basis, enforcementSites: r.enforcement.sites, applied: r.applied, declaredAt: r.declaredAt });
    e.fks.set(key, c);
  }
  // ORM relations: only `one(T, { fields, references })` names columns. It usually sits on the referencing side
  // (this.fields -> T.references); on a one-to-one it may sit on the referenced side, written the other way round: when a
  // foreign key goes exactly the reverse way, the relation is that key's inverse and is listed on its edge, not turned into
  // a reference the schema does not have. `many` and a `one` without fields name no columns and are not references.
  const same = (a: string[], c: string[]) => a.length === c.length && a.every((x, i) => x === c[i]);
  for (const o of model.ormRelations) {
    if (o.kind !== "one" || !o.fields?.length) continue;
    const refsTo = o.references ?? [];
    const inverse = model.references.some((r) => r.schema === o.schema && r.from.table === o.to && r.to.table === o.from && same(r.from.columns, refsTo) && same(r.to.columns, o.fields!)) && !model.references.some((r) => r.schema === o.schema && r.from.table === o.from && r.to.table === o.to && same(r.from.columns, o.fields!));
    const ref = b.addEvidence({ id: identity("data-orm", `${o.schema}\0${o.from}\0${o.name}`, o.declaredAt), status: "observed", kind: "data.orm-relation", statement: `${o.from}.${o.name}: an ORM relation (${o.fields.join(", ")}) -> ${o.to}(${refsTo.join(", ")})${inverse ? `, the inverse of ${o.to}'s foreign key to ${o.from}` : ""}; the ORM's, not a database constraint`, location: at(o.declaredAt), subject: `${o.from}->${o.to}`, source: SRC });
    const [fromTable, toTable] = inverse ? [o.to, o.from] : [o.from, o.to];
    const from = b.node("data", `table:${fromTable}`, fromTable, [ref]).id;
    const to = b.node("data", `table:${toTable}`, toTable, [ref]).id;
    const e = edgeOf(from, to);
    e.refs.push(ref);
    e.orm.push({ schema: o.schema, name: `${o.from}.${o.name}`, fields: inverse ? refsTo : o.fields, references: inverse ? o.fields : refsTo, ...(o.relationName ? { relationName: o.relationName } : {}), ...(inverse ? { inverse: true as const } : {}), declaredBy: "orm-relation", enforced: "application-or-orm", declaredAt: o.declaredAt });
  }
  for (const e of [...edges.values()].sort((x, y) => cmp(x.from, y.from) || cmp(x.to, y.to))) {
    const constraints = [...e.fks.values()]
      .map((c) => {
        const decls = c.declarations.sort((x, y) => cmp(x.schema, y.schema) || cmp(x.declaredAt.path, y.declaredAt.path) || x.declaredAt.line - y.declaredAt.line);
        const one = <T>(values: T[], differs: T) => (new Set(values).size === 1 ? values[0]! : differs);
        return { ...c, onDelete: one(decls.map((d) => d.onDelete), "differs"), onUpdate: one(decls.map((d) => d.onUpdate), "differs"), declaredBy: [...new Set(decls.map((d) => d.declaredBy))].sort(), enforced: one<ForeignKeyConstraint["enforced"]>(decls.map((d) => d.enforced), "mixed"), declarations: decls };
      })
      .sort((x, y) => cmp(x.columns.join(","), y.columns.join(",")));
    const orm = e.orm.sort((x, y) => cmp(x.schema, y.schema) || cmp(x.name, y.name));
    const declaredBy = [...new Set([...constraints.flatMap((c) => c.declaredBy), ...(orm.length ? ["orm-relation"] : [])])].sort();
    const enforcedValues = [...new Set(constraints.map((c) => c.enforced))];
    const enforced: ReferenceEnforcement = !constraints.length ? "application-or-orm" : enforcedValues.length === 1 ? enforcedValues[0]! : "mixed";
    const single = constraints.length === 1 ? constraints[0]! : undefined;
    const ormOnly = !constraints.length && orm.length === 1 ? orm[0]! : undefined;
    b.edge(
      "references",
      e.from,
      e.to,
      e.refs,
      {
        ...(single ? { columns: single.columns, refColumns: single.refColumns, onDelete: single.onDelete, onUpdate: single.onUpdate } : ormOnly ? { columns: ormOnly.fields, refColumns: ormOnly.references } : {}),
        declaredBy,
        enforced,
        foreignKeys: constraints,
        ...(orm.length ? { ormRelations: orm } : {})
      },
      e.status
    );
  }
  for (const [from, list] of [...unknownEnforcement].sort(([a], [c]) => cmp(a, c))) {
    const ref = b.addEvidence({ id: `data-enforcement-unknown:${short(from)}`, status: "unknown", kind: "data.fk-enforcement-unknown", statement: `whether the database enforces ${list.length} foreign key(s) of ${from.slice("data:table:".length)} is unknown: ${[...new Set(list)].sort().join("; ")}`, subject: from.slice("data:table:".length), source: SRC });
    b.unknowns.push({ subject: from, evidence: ref });
  }

  // Systems: an engine a schema is written for, or a connection site opens. `stored-in` only from a schema of that dialect.
  const systems = new Map<string, { refs: string[]; schemas: string[]; connections: Array<{ path: string; line: number; role: string; foreignKeys: string }> }>();
  const systemOf = (engine: string) => {
    let s = systems.get(engine);
    if (!s) systems.set(engine, (s = { refs: [], schemas: [], connections: [] }));
    return s;
  };
  for (const s of model.schemas) {
    if (s.dialect === "unknown") continue;
    const first = model.sources.find((x) => x.schema === s.id);
    const sys = systemOf(s.dialect);
    sys.schemas.push(s.id);
    sys.refs.push(b.addEvidence({ id: `data-schema:${short(s.id)}`, status: "observed", kind: "data.schema-dialect", statement: `${s.id} (${s.kind}, ${s.sources.length} source(s)) is written for ${s.dialect}: ${s.dialectBasis}`, ...(first ? { location: { path: first.path, startLine: 1, endLine: 1 } } : {}), subject: s.id, source: SRC }));
  }
  for (const c of model.connections) {
    const sys = systemOf(c.engine);
    sys.connections.push({ path: c.path, line: c.line, role: c.role, foreignKeys: c.foreignKeys });
    sys.refs.push(b.addEvidence({ id: `data-connection:${short(`${c.path}\0${c.line}`)}`, status: "observed", kind: "data.connection", statement: `${c.path}:${c.line} opens a ${c.engine} connection (${c.via}, ${c.role}); foreign_keys ${c.foreignKeys}${c.setAt ? ` at ${c.setAt.path}:${c.setAt.line}` : ""}`, location: { path: c.path, startLine: c.line, endLine: c.line }, subject: c.engine, source: SRC }));
  }
  for (const [engine, s] of [...systems].sort(([a], [c]) => cmp(a, c)))
    b.node("data", `system:${engine}`, engine, s.refs, { system: "relational-database", engine, schemas: s.schemas.sort(), connections: s.connections.sort((x, y) => cmp(x.path, y.path) || x.line - y.line) });
  for (const [name, list] of [...perTable].sort(([a], [c]) => cmp(a, c))) {
    const dialects = [...new Set(list.map((s) => s.dialect).filter((d) => d !== "unknown"))].sort();
    for (const dialect of dialects) {
      const inDialect = list.filter((s) => s.dialect === dialect);
      b.edge("stored-in", `data:table:${name}`, `data:system:${dialect}`, inDialect.map((s) => declared.get(`${s.schema}\0${name}`)!), {
        schemas: inDialect.map((s) => s.schema),
        basis: `declared in a ${dialect} schema`,
        ...(dialects.length > 1 ? { alternatives: dialects.filter((d) => d !== dialect), note: `the schemas declare this table for ${dialects.join(", ")}; which engine holds it is configuration` } : {})
      });
    }
  }
}
