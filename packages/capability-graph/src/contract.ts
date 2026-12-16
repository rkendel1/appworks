/**
 * An application's data dependency contract: what it stores, how its tables relate (declared, and enforced or not), what
 * each operation reads and changes and by which filter, how deletion propagates (by the database or by the application),
 * and what is not verified. A projection of one graph, nothing else: no state of its own, no second registry. The graph is
 * reproducible from the pinned revision, so the contract is too: same graph, same contract, same digest.
 */
import { digestOf } from "@appport/protocol";
import { accesses, cleanupReport, filterText, ownershipOf, ownershipReport, unverifiedAccess, type Access } from "./effects.js";
import type { CapabilityGraph } from "./model.js";
import { dataOverview, dataTable, type CascadeStep } from "./query.js";

export const DATA_CONTRACT_FORMAT = "appworks.data-contract/1" as const;

export interface ContractEffect {
  table: string;
  effect: string;
  /** Where the query is: `path:line (function)`. */
  at: string;
  filter: string;
  principal: string;
  transaction?: string;
}

export interface DataContract {
  format: typeof DATA_CONTRACT_FORMAT;
  application: { name: string; revision?: string };
  /** The graph this contract is read from, and what that graph was built from (assessment, data model, runtime evidence). */
  graph: string;
  sources: CapabilityGraph["sources"];
  resources: Array<{ table: string; systems: string[]; schemas: Array<{ schema: string; dialect: string; fields: number; primaryKey: string[]; applied: string }>; drift: string[] }>;
  relationships: Array<{ from: string; to: string; columns: string[]; refColumns: string[]; onDelete: string; declaredBy: string[]; enforced: string }>;
  operations: Array<{
    operation: string;
    reads: string[];
    creates: ContractEffect[];
    changes: ContractEffect[];
    deletes: ContractEffect[];
    principal: string;
    guards: number;
    /** Runtime evidence joined to the graph for this operation (`dynamic` coverage), else none: the effects are static. */
    observed: boolean;
    notEstablished: string[];
  }>;
  lifecycle: Array<{
    table: string;
    deletedBy: string[];
    /** Declared ON DELETE steps from this table (a prediction from declarations), each with its enforcement. */
    onDelete: Array<{ table: string; action: string; enforcement: string }>;
    /** Per deleting operation: the related tables it deletes itself (application-managed unless the cascade is enforced). */
    applicationCleanup: Array<{ operation: string; tables: Array<{ table: string; relation: string; declaredCascade: string }>; ifCleanupFails: string }>;
  }>;
  unverified: {
    operationsWithoutPrincipalFilter: string[];
    operationsNotEstablished: string[];
    unresolvedCalls: number;
    filtersNotFullyRead: number;
    drift: number;
    note: string;
  };
  scope: { provesAuthorization: false; provesRuntimeBehavior: false; describes: "the source at the graph's revision, read statically, with any runtime evidence the graph holds" };
  digest: string;
}

const effectOf = (a: Access): ContractEffect => ({
  table: a.table,
  effect: a.effect,
  at: `${a.path}:${a.line} (${a.function.split(":").pop()})`,
  filter: filterText(a.filter, a.effect),
  principal: a.effect === "insert" ? "n/a (insert)" : ownershipOf(a).kind,
  ...(a.transaction ? { transaction: a.transaction.kind } : {})
});

const flatten = (steps: CascadeStep[], into: Array<{ table: string; action: string; enforcement: string }> = []) => {
  for (const c of steps) {
    into.push({ table: c.table, action: c.action, enforcement: c.enforcement });
    if (c.then) flatten(c.then, into);
  }
  return into;
};

export function dataContract(graph: CapabilityGraph): DataContract {
  const overview = dataOverview(graph);
  const all = accesses(graph);
  const ownership = new Map(ownershipReport(graph).operations.map((o) => [o.operation, o]));
  const resources: DataContract["resources"] = [];
  const relationships: DataContract["relationships"] = [];
  const lifecycle: DataContract["lifecycle"] = [];
  for (const t of overview.tables) {
    const r = dataTable(graph, t.table);
    resources.push({
      table: t.table,
      systems: r.storedIn.map((s) => s.system).sort(),
      schemas: r.schemas.map((s) => ({ schema: s.schema, dialect: s.dialect, fields: s.fields.length, primaryKey: s.primaryKey, applied: s.applied })),
      drift: [...new Set(r.schemas.flatMap((s) => s.differences))].sort()
    });
    for (const ref of r.references) relationships.push({ from: t.table, to: ref.to.replace(/^data:table:/, ""), columns: ref.columns, refColumns: ref.refColumns, onDelete: ref.onDelete, declaredBy: ref.declaredBy, enforced: ref.enforcement });
    const deletedBy = [...new Set([...r.deleters.direct.map((d) => d.operation), ...r.deleters.byCascade.map((d) => d.operation)])].sort();
    const cleanup = cleanupReport(graph, t.table).operations.filter((o) => o.cleanup.length);
    if (deletedBy.length || r.cascade.length || cleanup.length)
      lifecycle.push({
        table: t.table,
        deletedBy,
        onDelete: flatten(r.cascade),
        applicationCleanup: cleanup.map((o) => ({ operation: o.operation, tables: o.cleanup.map((c) => ({ table: c.table, relation: c.relation, declaredCascade: c.declaredCascade })), ifCleanupFails: o.ifCleanupFails }))
      });
  }
  const operations: DataContract["operations"] = graph.nodes
    .filter((n) => n.kind === "operation")
    .map((op) => {
      const mine = all.filter((a) => a.operation === op.id);
      const o = ownership.get(op.id);
      const unresolved = Number(op.attributes.unresolvedCalls ?? 0);
      const notRead = mine.filter((a) => a.filter && a.filter.status !== "none" && (a.filter.status === "not-read" || a.filter.unresolved.length)).length;
      return {
        operation: op.id,
        reads: [...new Set(mine.filter((a) => a.relation === "reads").map((a) => a.table))].sort(),
        creates: mine.filter((a) => a.relation === "writes" && a.effect === "insert").map(effectOf),
        changes: mine.filter((a) => a.relation === "writes" && a.effect === "update").map(effectOf),
        deletes: mine.filter((a) => a.relation === "writes" && a.effect === "delete").map(effectOf),
        principal: o?.verdict ?? "no update or delete",
        guards: o?.guards.length ?? graph.edges.filter((e) => e.kind === "guarded-by" && e.from === op.id).length,
        observed: graph.edges.some((e) => e.kind === "covered-by" && e.from === op.id && e.attributes.exercised === true),
        notEstablished: [...(unresolved ? [`${unresolved} unresolved call(s)`] : []), ...(notRead ? [`${notRead} filter(s) not fully read`] : [])]
      };
    })
    .sort((a, b) => (a.operation < b.operation ? -1 : 1));
  const unverified = unverifiedAccess(graph).operations;
  const body: Omit<DataContract, "digest"> = {
    format: DATA_CONTRACT_FORMAT,
    application: { name: graph.application.name, ...(graph.application.revision ? { revision: graph.application.revision } : {}) },
    graph: graph.digest,
    sources: graph.sources,
    resources,
    relationships: relationships.sort((a, b) => (`${a.from}>${a.to}` < `${b.from}>${b.to}` ? -1 : 1)),
    operations,
    lifecycle,
    unverified: {
      operationsWithoutPrincipalFilter: unverified.filter((u) => ownership.get(u.operation)?.verdict === "no write filtered by the principal").map((u) => u.operation),
      operationsNotEstablished: unverified.filter((u) => ownership.get(u.operation)?.verdict !== "no write filtered by the principal").map((u) => u.operation),
      unresolvedCalls: graph.nodes.filter((n) => n.kind === "operation").reduce((s, n) => s + Number(n.attributes.unresolvedCalls ?? 0), 0),
      filtersNotFullyRead: new Set(all.filter((a) => a.filter && a.filter.status !== "none" && (a.filter.status === "not-read" || a.filter.unresolved.length)).map((a) => `${a.path}:${a.line}`)).size,
      drift: overview.totals.drift,
      note: "A principal filter is a filter, not an authorization guarantee; its absence is not a vulnerability (access may be decided by a guard or middleware). Unresolved calls may have effects not listed."
    },
    scope: { provesAuthorization: false, provesRuntimeBehavior: false, describes: "the source at the graph's revision, read statically, with any runtime evidence the graph holds" }
  };
  return { ...body, digest: digestOf(body) };
}

export function dataContractLines(c: DataContract): string[] {
  const eff = (label: string, list: ContractEffect[]) => list.map((e) => `    ${label} ${e.table} [${e.principal}${e.transaction ? `, tx ${e.transaction}` : ""}] ${e.filter}  @ ${e.at}`);
  return [
    `data contract of ${c.application.name} at ${c.application.revision ?? "?"} (${c.digest}), from graph ${c.graph}`,
    `resources (${c.resources.length}):`,
    ...c.resources.map((r) => `  ${r.table}: ${r.schemas.map((s) => `${s.schema} (${s.dialect}, ${s.fields} fields, ${s.applied})`).join("; ") || "no schema read"}${r.drift.length ? `  DRIFT: ${r.drift.join("; ")}` : ""}`),
    `relationships (${c.relationships.length}):`,
    ...c.relationships.map((r) => `  ${r.from}(${r.columns.join(",")}) -> ${r.to}(${r.refColumns.join(",")}) ON DELETE ${r.onDelete}, ${r.enforced}`),
    `operations (${c.operations.length}):`,
    ...c.operations
      .filter((o) => o.creates.length || o.changes.length || o.deletes.length)
      .flatMap((o) => [`  ${o.operation}: ${o.principal}; ${o.guards} guard site(s)${o.observed ? "; runtime evidence" : ""}${o.notEstablished.length ? `; not established: ${o.notEstablished.join(", ")}` : ""}`, ...eff("creates", o.creates), ...eff("changes", o.changes), ...eff("deletes", o.deletes)]),
    `  (${c.operations.filter((o) => !(o.creates.length || o.changes.length || o.deletes.length)).length} operations only read or touch no table)`,
    `lifecycle (${c.lifecycle.length}):`,
    ...c.lifecycle.flatMap((l) => [
      `  ${l.table}: deleted by ${l.deletedBy.length} operation(s)${l.onDelete.length ? `; on delete: ${l.onDelete.map((s) => `${s.table} ${s.action} (${s.enforcement})`).join(", ")}` : ""}`,
      ...l.applicationCleanup.map((a) => `    ${a.operation} also deletes ${a.tables.map((t) => `${t.table} [${t.relation}, cascade ${t.declaredCascade}]`).join(", ")}; if cleanup fails: ${a.ifCleanupFails}`)
    ]),
    "unverified:",
    `  operations with writes and no principal filter: ${c.unverified.operationsWithoutPrincipalFilter.length}; not established: ${c.unverified.operationsNotEstablished.length}`,
    `  unresolved calls: ${c.unverified.unresolvedCalls}; filters not fully read: ${c.unverified.filtersNotFullyRead}; drift: ${c.unverified.drift}`,
    `  ${c.unverified.note}`
  ];
}
