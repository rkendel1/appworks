#!/usr/bin/env node
/**
 * appworks-graph build   --assessment <a.json> --repo <checkout> [--extraction <x.json>]... [--findings <f.json>]... [--previous <g.json>] --output <g.json>
 * appworks-graph summary <g.json>
 * appworks-graph explain <g.json> <node-id>
 * appworks-graph impact  <g.json> --repo <checkout>
 *
 * Reads and writes only the files it is given. Executes nothing in the checkout.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { buildGraph } from "./build.js";
import type { CapabilityGraph, GraphEvidence } from "./model.js";
import { explain, impact, summarize } from "./query.js";

const USAGE = `usage:
  appworks-graph build --assessment <file> --repo <checkout> [--extraction <file>]... [--findings <file>]... [--previous <graph>] --output <file> [--force]
  appworks-graph summary <graph>
  appworks-graph explain <graph> <node-id>
  appworks-graph impact <graph> --repo <checkout>`;

const json = (path: string) => JSON.parse(readFileSync(path, "utf8"));

function options(args: string[]) {
  const multi: Record<string, string[]> = {};
  const positional: string[] = [];
  const flags = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--force") flags.add(a);
    else if (a.startsWith("--")) (multi[a.slice(2)] ??= []).push(args[++i] ?? "");
    else positional.push(a);
  }
  return { one: (k: string) => multi[k]?.[0], many: (k: string) => multi[k] ?? [], positional, flags };
}

const where = (e: GraphEvidence) => (e.location ? ` @ ${e.location.path}:${e.location.startLine}` : "");

export function main(argv: string[], out: (s: string) => void = (s) => process.stdout.write(s + "\n")): number {
  const [command, ...rest] = argv;
  const o = options(rest);
  try {
    if (command === "build") {
      const assessment = o.one("assessment"), repo = o.one("repo"), output = o.one("output");
      if (!assessment || !repo || !output) throw new Error(USAGE);
      if (existsSync(output) && !o.flags.has("--force")) throw new Error(`${output} exists; pass --force to replace it`);
      const graph = buildGraph({
        assessment: json(assessment),
        repo,
        extractions: o.many("extraction").map(json),
        findings: o.many("findings").map(json),
        ...(o.one("previous") ? { previous: json(o.one("previous")!) as CapabilityGraph } : {})
      });
      writeFileSync(output, JSON.stringify(graph, null, 2) + "\n");
      const s = summarize(graph);
      out(`capability graph of ${s.application.name} at ${s.application.revision ?? "an unknown revision"}`);
      out(`  nodes: ${JSON.stringify(s.nodes)}`);
      out(`  edges: ${JSON.stringify(s.edges)}`);
      out(`  status of nodes and edges: ${JSON.stringify(s.statuses)}`);
      out(`  operations: ${s.operations.total} (${JSON.stringify(s.operations.byReadiness)}); capabilities: ${s.capabilities.length}; unknowns: ${s.unknowns}`);
      out(`  findings: ${s.findings.accepted} accepted (${s.findings.carried} carried), ${s.findings.rejected} rejected, ${s.findings.stale} stale`);
      for (const r of [...graph.findings.rejected, ...graph.findings.stale]) out(`    not accepted ${r.id}: ${r.reasons.join("; ")}`);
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
      const x = explain(graph, id);
      out(`${x.node.id}  [${x.node.status}]  ${x.node.label}`);
      for (const [k, v] of Object.entries(x.node.attributes)) out(`  ${k}: ${JSON.stringify(v)}`);
      out(`why it exists:`);
      for (const e of x.evidence) out(`  [${e.status}] ${e.statement}${where(e)}`);
      for (const [title, list] of [["relationships", x.outgoing], ["referenced by", x.incoming]] as const) {
        if (!list.length) continue;
        out(`${title}:`);
        for (const r of list) {
          out(`  ${r.edge.kind} ${title === "relationships" ? "->" : "<-"} ${r.node.id}  [${r.edge.status}]${Object.keys(r.edge.attributes).length ? " " + JSON.stringify(r.edge.attributes) : ""}`);
          for (const e of r.evidence.slice(0, 4)) out(`      [${e.status}] ${e.statement}${where(e)}`);
          if (r.evidence.length > 4) out(`      ... ${r.evidence.length - 4} more`);
        }
      }
      if (x.unknowns.length) {
        out(`unknown:`);
        for (const e of x.unknowns) out(`  ${e.statement}`);
      }
      if (x.sharesImplementationWith.length) out(`shares implementation with ${x.sharesImplementationWith.length} other operations (e.g. ${x.sharesImplementationWith.slice(0, 3).map((s) => `${s.operation} via ${s.functions.length} functions`).join("; ")})`);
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
