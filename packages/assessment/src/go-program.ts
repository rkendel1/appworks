/**
 * The output of the Go behavior analyzer (`tools/go-program`, `appworks.go-program/1`): for each entry function, the
 * effects it can reach (SQL, network, filesystem, goroutines, channel sends) with the call path, where each argument's
 * value comes from, the executor (transaction or not), the branches that guard the effect, and the asynchronous context;
 * plus the module's async sites and unresolved calls. Read from the source with go/ssa, not run. This module only types
 * and checks the document and its binding to a checkout; it does not analyze Go.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const GO_PROGRAM_FORMAT = "appworks.go-program/1" as const;

export interface GoOrigin {
  /** principal | input | constant | generated | database | context | service | global | function | unresolved | derived */
  kind: string;
  detail: string;
  at?: string;
  through?: string[];
  /** One of several values the analysis found (it may be another on some paths). */
  conditional?: boolean;
  /** database: the arguments of the query that read it. */
  key?: GoOrigin[];
}
export interface GoStep { function: string; at?: string; dispatch?: string; candidates?: number; async?: boolean }
export interface GoExecutor { kind: "transaction" | "database" | "connection" | "unknown" | string; begin?: string[]; commit?: string[]; rollback?: string[]; deferredRollback?: boolean; detail?: string }
export interface GoClause { at: string; kind: "comparison" | "error-check" | "nil-check" | "call" | "other" | string; operands?: GoOrigin[][] }
export interface GoGuard { at: string; function: string; text: string; taken: boolean; other?: string; clauses: GoClause[] }
export interface GoEffect {
  kind: "sql" | "network" | "filesystem" | "goroutine" | "channel-send" | string;
  at: string;
  function: string;
  method: string;
  path: GoStep[];
  args?: GoOrigin[][];
  spread?: GoOrigin[];
  statement?: GoOrigin[];
  executor?: GoExecutor;
  guards: GoGuard[];
  async?: { via: string; at: string };
  target?: string;
  description?: string;
}
export interface GoCallEdge { from: string; at: string; callee: string; dispatch: string; candidates?: string[]; class?: string; async?: boolean }
export interface GoPruned { at: string; function: string; condition: string; always: boolean }
export interface GoEntry { function: string; at: string; effects: GoEffect[]; calls: GoCallEdge[]; truncated?: string[]; pruned?: GoPruned[] }
export interface GoAsyncSite { kind: "goroutine" | "channel" | string; at: string; function: string; target?: string; channel?: string; buffer?: string; senders?: string[]; receivers?: string[]; dropOnFull?: string[]; storage: string }
export interface GoProgram {
  format: typeof GO_PROGRAM_FORMAT;
  analyzer: string;
  module: string;
  /** The files read, path from the module root -> sha256. */
  sources: Record<string, string>;
  entries: GoEntry[];
  missing?: string[];
  principals: Array<{ key: string; setAt: string[]; readIn: string[]; basis: string }>;
  async: GoAsyncSite[];
  unresolved: { total: number; byClass: Record<string, number>; sites: GoCallEdge[] };
  loadErrors?: string[];
  budgetExhausted: number;
  limits: string[];
  digest: string;
}

/** Parses a go-program document; throws on a document of another format. */
export function readGoProgram(text: string): GoProgram {
  const d = JSON.parse(text) as GoProgram;
  if (d?.format !== GO_PROGRAM_FORMAT) throw new Error(`a Go program must be ${GO_PROGRAM_FORMAT}`);
  if (!d.sources || typeof d.sources !== "object") throw new Error("the Go program does not list the files it read");
  return d;
}

/**
 * The files of the Go program that differ from the checkout at `root` (the module root): changed or missing. Empty when
 * every file the analysis read is byte-identical in the checkout. Files the analysis did not read are not compared.
 */
export function goProgramSourceChanges(program: GoProgram, root: string): string[] {
  const out: string[] = [];
  for (const [path, digest] of Object.entries(program.sources).sort(([a], [b]) => (a < b ? -1 : 1))) {
    let now: string | undefined;
    try {
      now = "sha256:" + createHash("sha256").update(readFileSync(join(root, path))).digest("hex");
    } catch {
      now = undefined;
    }
    if (now !== digest) out.push(path);
  }
  return out;
}
