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
  /** From the Go analysis (inferred): how the statement executes on each call string (transaction, database handle, …). */
  executor?: string;
  /** From the Go analysis: the comparisons that guard the statement (`path:line operand kinds`); not authorization. */
  guards?: string[];
  /** From the Go analysis: started asynchronously (goroutine or a queue's consumer), not part of the request. */
  async?: string[];
  /** false: the Go analysis does not reach the statement on the operation's call strings. */
  reached?: boolean;
}

export interface ContractBehavior {
  /** The handler the Go analysis started from, and its digest. */
  entry: string;
  program: string;
  /** Effect sites by kind. */
  effects: Record<string, number>;
  /** Network and filesystem effects: what leaves the database. */
  external: Array<{ kind: string; at: string; async?: string[] }>;
  /** Work that runs outside the request: goroutines started, values sent to queues and what consumes them. */
  asynchronous: Array<{ kind: string; at: string; via?: string[]; description?: string }>;
  /** Nil comparisons decided on the way (their other branch not followed), calls not followed for a limit. */
  decidedBranches: number;
  notFollowed: number;
  /** External calls the analysis classed as possibly having an effect, by class. */
  externalCallsWithEffectClass: Record<string, number>;
  status: "inferred";
}

/** One state an approved probe run recorded, joined from runtime evidence: observed at that run, not inferred. */
export interface ContractObservation {
  runtime: string;
  plan: string;
  test: string;
  outcome: string;
  label: string;
  /** As the probe recorded it: per-table rows removed and added, and any error it saw. */
  change: unknown;
  evidence: string;
  status: "observed";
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
    /** From the Go analysis of the operation's handler, when the graph has one. */
    behavior?: ContractBehavior;
    /** What approved probe runs recorded for this operation (before/after state, errors), as recorded: observed. */
    observations?: ContractObservation[];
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
  ...(a.transaction ? { transaction: a.transaction.kind } : {}),
  ...(a.go?.executors ? { executor: [...new Set(a.go.executors.map((x) => x.kind))].sort().join(" | ") } : {}),
  ...(a.go?.guards ? { guards: a.go.guards.filter((g) => g.comparisons.length).map((g) => `${g.at} ${g.comparisons.join("; ")}${g.onEveryCallString ? "" : " (some call strings)"}`) } : {}),
  ...(a.go?.async ? { async: a.go.async.map((x) => `${x.via} at ${x.at}`) } : {}),
  ...(a.go?.reached === false ? { reached: false } : {})
});

function behaviorOf(b: Record<string, unknown> | undefined): ContractBehavior | undefined {
  if (!b) return undefined;
  const effects = (b.effects as Array<{ kind: string; at: string; async?: string[]; description?: string; target?: string }>) ?? [];
  const count: Record<string, number> = {};
  for (const e of effects) count[e.kind] = (count[e.kind] ?? 0) + 1;
  return {
    entry: String(b.entry),
    program: String(b.program),
    effects: count,
    external: effects.filter((e) => e.kind === "network" || e.kind === "filesystem").map((e) => ({ kind: e.kind, at: e.at, ...(e.async ? { async: e.async } : {}) })),
    asynchronous: effects.filter((e) => e.kind === "goroutine" || e.kind === "channel-send" || (e.async && e.kind !== "sql")).map((e) => ({ kind: e.kind, at: e.at, ...(e.async ? { via: e.async } : {}), ...(e.description ? { description: e.description } : {}) })),
    decidedBranches: ((b.decided as unknown[]) ?? []).length,
    notFollowed: ((b.notFollowed as unknown[]) ?? []).length,
    externalCallsWithEffectClass: (b.externalCallsWithEffectClass as Record<string, number>) ?? {},
    status: "inferred"
  };
}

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
      const behavior = behaviorOf(op.attributes.behavior as Record<string, unknown> | undefined);
      const unreached = mine.filter((a) => a.go?.reached === false).length;
      const observations: ContractObservation[] = ((op.attributes.runtime as Array<{ runtime: string; plan: string; runs: Array<{ test: string; outcome: string; states?: Array<{ evidence: string; label: string; change: unknown }> }> }> | undefined) ?? [])
        .flatMap((rt) => rt.runs.flatMap((r) => (r.states ?? []).map((st) => ({ runtime: rt.runtime, plan: rt.plan, test: r.test, outcome: r.outcome, label: st.label, change: st.change, evidence: st.evidence, status: "observed" as const }))))
        .sort((x, y) => (x.runtime + x.test + x.label < y.runtime + y.test + y.label ? -1 : x.runtime + x.test + x.label > y.runtime + y.test + y.label ? 1 : 0));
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
        ...(behavior ? { behavior } : {}),
        ...(observations.length ? { observations } : {}),
        notEstablished: [
          ...(unresolved ? [`${unresolved} unresolved call(s)`] : []),
          ...(notRead ? [`${notRead} filter(s) not fully read`] : []),
          ...(behavior?.notFollowed ? [`${behavior.notFollowed} function(s) not followed by the Go analysis (limits)`] : []),
          ...(unreached ? [`${unreached} statement(s) the Go analysis does not reach on this operation`] : [])
        ]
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
  const eff = (label: string, list: ContractEffect[]) =>
    list.flatMap((e) => [
      `    ${label} ${e.table} [${e.principal}${e.transaction ? `, tx ${e.transaction}` : ""}${e.executor ? `, executes on ${e.executor}` : ""}${e.reached === false ? ", NOT REACHED by the Go analysis" : ""}${e.async ? `, async ${e.async.join(", ")}` : ""}] ${e.filter}  @ ${e.at}`,
      ...(e.guards ?? []).map((g) => `      guard ${g}`)
    ]);
  const beh = (b: ContractBehavior) => [
    `    behavior (Go analysis, inferred): ${Object.entries(b.effects).map(([k, n]) => `${n} ${k}`).join(", ")}; ${b.decidedBranches} decided branch(es); ${b.notFollowed} not followed`,
    ...b.external.map((x) => `      external ${x.kind} @ ${x.at}${x.async ? ` (async: ${x.async.join(", ")})` : ""}`),
    ...b.asynchronous.map((x) => `      async ${x.kind} @ ${x.at}${x.via ? ` via ${x.via.join(", ")}` : ""}`)
  ];
  return [
    `data contract of ${c.application.name} at ${c.application.revision ?? "?"} (${c.digest}), from graph ${c.graph}`,
    `resources (${c.resources.length}):`,
    ...c.resources.map((r) => `  ${r.table}: ${r.schemas.map((s) => `${s.schema} (${s.dialect}, ${s.fields} fields, ${s.applied})`).join("; ") || "no schema read"}${r.drift.length ? `  DRIFT: ${r.drift.join("; ")}` : ""}`),
    `relationships (${c.relationships.length}):`,
    ...c.relationships.map((r) => `  ${r.from}(${r.columns.join(",")}) -> ${r.to}(${r.refColumns.join(",")}) ON DELETE ${r.onDelete}, ${r.enforced}`),
    `operations (${c.operations.length}):`,
    ...c.operations
      .filter((o) => o.creates.length || o.changes.length || o.deletes.length)
      .flatMap((o) => [`  ${o.operation}: ${o.principal}; ${o.guards} guard site(s)${o.observed ? "; runtime evidence" : ""}${o.notEstablished.length ? `; not established: ${o.notEstablished.join(", ")}` : ""}`, ...eff("creates", o.creates), ...eff("changes", o.changes), ...eff("deletes", o.deletes), ...(o.behavior ? beh(o.behavior) : []), ...(o.observations ?? []).map((x) => `    observed (${x.test} ${x.outcome}, runtime ${x.runtime.slice(0, 19)}): ${x.label}: ${JSON.stringify(x.change)}`)]),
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
