#!/usr/bin/env node
/**
 * appworks-graph build   --assessment <a.json> --repo <checkout> [--extraction <x.json>]... [--findings <f.json>]... [--previous <g.json>] --output <g.json>
 * appworks-graph summary <g.json>
 * appworks-graph explain <g.json> <node-id>
 * appworks-graph impact  <g.json> --repo <checkout>
 * appworks-graph diff    <before.json> <after.json> [--json]
 * appworks-graph data    <g.json> [<table>] [--json]
 * appworks-graph effects <g.json> <question> [<args>] [--json]
 * appworks-graph contract <g.json> [--json]
 *
 * Reads and writes only the files it is given. Executes nothing in the checkout.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { readGoProgram } from "@appport/assessment";
import { buildGraph, locateCallSites } from "./build.js";
import type { CapabilityGraph } from "./model.js";
import { EFFECTS_USAGE, effectsQuery } from "./effects.js";
import { dataContract, dataContractLines } from "./contract.js";
import { dataOverview, dataOverviewLines, dataTable, dataTableLines, diffGraphs, diffLines, explain, explainLines, impact, summarize } from "./query.js";

const USAGE = `usage:
  appworks-graph build --assessment <file> --repo <checkout> [--extraction <file>]... [--findings <file>]... [--data-model <file>] [--go-program <file>] [--runtime <file>]... [--previous <graph>] [--no-call-sites] --output <file> [--force]
  appworks-graph summary <graph>
  appworks-graph explain <graph> <node-id>
  appworks-graph impact <graph> --repo <checkout>
  appworks-graph diff <before> <after> [--json]
  appworks-graph data <graph> [<table>] [--json]
  appworks-graph effects <graph> <question> [<args>] [--json]
  appworks-graph contract <graph> [--json]
${EFFECTS_USAGE}`;

const json = (path: string) => JSON.parse(readFileSync(path, "utf8"));

function options(args: string[]) {
  const multi: Record<string, string[]> = {};
  const positional: string[] = [];
  const flags = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--force" || a === "--json" || a === "--no-call-sites") flags.add(a);
    else if (a.startsWith("--")) (multi[a.slice(2)] ??= []).push(args[++i] ?? "");
    else positional.push(a);
  }
  return { one: (k: string) => multi[k]?.[0], many: (k: string) => multi[k] ?? [], positional, flags };
}

export function main(argv: string[], out: (s: string) => void = (s) => process.stdout.write(s + "\n")): number {
  const [command, ...rest] = argv;
  const o = options(rest);
  try {
    if (command === "build") {
      const assessment = o.one("assessment"), repo = o.one("repo"), output = o.one("output");
      if (!assessment || !repo || !output) throw new Error(USAGE);
      if (existsSync(output) && !o.flags.has("--force")) throw new Error(`${output} exists; pass --force to replace it`);
      const read = json(assessment);
      const located = o.flags.has("--no-call-sites") ? { reason: "not requested" } : locateCallSites(read, repo);
      if (located.reason) out(`  unresolved call sites: ${located.reason}; an unreached citation is uncertain wherever calls are unresolved`);
      const graph = buildGraph({
        assessment: read,
        repo,
        ...(located.callSites ? { callSites: located.callSites } : {}),
        extractions: o.many("extraction").map(json),
        findings: o.many("findings").map(json),
        ...(o.one("data-model") ? { dataModel: json(o.one("data-model")!) } : {}),
        ...(o.one("go-program") ? { goProgram: readGoProgram(readFileSync(o.one("go-program")!, "utf8")) } : {}),
        // Approved test runs (appworks.runtime-evidence/1), as the workspace recorded them: checked by buildGraph.
        ...(o.many("runtime").length ? { runtime: o.many("runtime").map(json) } : {}),
        ...(o.one("previous") ? { previous: json(o.one("previous")!) as CapabilityGraph } : {})
      });
      writeFileSync(output, JSON.stringify(graph, null, 2) + "\n");
      const s = summarize(graph);
      out(`capability graph of ${s.application.name} at ${s.application.revision ?? "an unknown revision"}`);
      out(`  nodes: ${JSON.stringify(s.nodes)}`);
      out(`  edges: ${JSON.stringify(s.edges)}`);
      out(`  status of nodes and edges: ${JSON.stringify(s.statuses)}`);
      out(`  operations: ${s.operations.total} (${JSON.stringify(s.operations.byReadiness)}); capabilities: ${s.capabilities.length}; unknowns: ${s.unknowns}`);
      out(`  edges by layer: ${s.layers.capability} capability, ${s.layers["call-graph"]} call graph (implementation evidence), ${s.layers.data} data (schema structure)`);
      out(`  findings: ${s.findings.accepted} accepted (${s.findings.carried} carried, ${s.findings.contradictory} contradicted), ${s.findings.rejected} rejected, ${s.findings.uncertain} uncertain, ${s.findings.stale} stale`);
      for (const r of [...graph.findings.rejected, ...graph.findings.uncertain, ...graph.findings.stale]) out(`    not accepted ${r.id}: ${r.reasons.join("; ")}`);
      out(`  nothing was executed, verified or granted; digest: ${graph.digest}`);
      out(`  written: ${output}`);
      return 0;
    }
    const file = o.positional[0];
    if (!file) throw new Error(USAGE);
    const graph = json(file) as CapabilityGraph;
    if (command === "summary") {
      out(JSON.stringify(summarize(graph), null, 2));
      return 0;
    }
    if (command === "explain") {
      const id = o.positional[1];
      if (!id) throw new Error(USAGE);
      for (const line of explainLines(explain(graph, id))) out(line);
      return 0;
    }
    if (command === "diff") {
      const other = o.positional[1];
      if (!other) throw new Error(USAGE);
      const d = diffGraphs(graph, json(other) as CapabilityGraph);
      out(o.flags.has("--json") ? JSON.stringify(d, null, 2) : diffLines(d).join("\n"));
      return 0;
    }
    if (command === "data") {
      const table = o.positional[1];
      const value = table ? dataTable(graph, table) : dataOverview(graph);
      out(o.flags.has("--json") ? JSON.stringify(value, null, 2) : (table ? dataTableLines(value as ReturnType<typeof dataTable>) : dataOverviewLines(value as ReturnType<typeof dataOverview>)).join("\n"));
      return 0;
    }
    if (command === "contract") {
      const c = dataContract(graph);
      out(o.flags.has("--json") ? JSON.stringify(c, null, 2) : dataContractLines(c).join("\n"));
      return 0;
    }
    if (command === "effects") {
      const r = effectsQuery(graph, o.positional.slice(1));
      out(o.flags.has("--json") ? JSON.stringify(r.value, null, 2) : r.lines.join("\n"));
      return 0;
    }
    if (command === "impact") {
      const repo = o.one("repo");
      if (!repo) throw new Error(USAGE);
      out(JSON.stringify(impact(graph, repo), null, 2));
      return 0;
    }
    throw new Error(USAGE);
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`);
    return 1;
  }
}

const invoked = process.argv[1] ? realpathSync(process.argv[1]) : "";
if (invoked === realpathSync(fileURLToPath(import.meta.url))) process.exitCode = main(process.argv.slice(2));
