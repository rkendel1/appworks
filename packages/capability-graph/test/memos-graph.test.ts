/**
 * The capability graph of the real Memos at the extraction's revision, with the verified extraction and the recorded
 * findings. Runs when APPWORKS_MEMOS_REPO names a checkout of rkendel1/memos at e0ce856, checked out detached (the
 * assessment's digest includes the checkout's ref, so a branch checkout gives another digest and the extraction is
 * refused as made from another assessment). CI's `memos` job sets it.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { assessRepository } from "@appport/assessment";
import type { CapabilityExtraction } from "@appport/extraction";
import { buildGraph, explain, locateCallSites, type FindingsDocument } from "../src/index.js";

const REPO = process.env.APPWORKS_MEMOS_REPO;
const read = (p: string) => JSON.parse(readFileSync(fileURLToPath(new URL(p, import.meta.url)), "utf8"));
const OP = "operation:memos.api.MemoService.ListMemoReactions";
const CAP = "capability:org.appworks.contracts.memos/memos.reactions.list@1";

describe.skipIf(!REPO)("capability graph of Memos e0ce856", () => {
  it("joins the assessment, the verified extraction and the cited findings", () => {
    const extraction = read("../../../extractions/memos-reactions/revisions/2/extraction.json") as CapabilityExtraction;
    const findings = read("../../../extractions/memos-reactions/findings/e0ce856.json") as FindingsDocument;
    const assessment = assessRepository(REPO!);
    expect(assessment.digest).toBe(extraction.assessment.digest);

    const { callSites } = locateCallSites(assessment, REPO!);
    const g = buildGraph({ assessment, repo: REPO!, extractions: [extraction], findings: [findings], callSites });
    expect([g.findings.rejected, g.findings.uncertain]).toEqual([[], []]);
    expect(g.findings.accepted.map((f) => f.id)).toHaveLength(5);
    // Exactly one capability: the extracted one. 98 operations are not 98 capabilities.
    expect(g.nodes.filter((n) => n.kind === "capability").map((n) => n.id)).toEqual([CAP]);

    const cap = explain(g, CAP);
    for (const kind of ["conforms-to", "published-as", "guarded-by", "adapted-by"]) expect(cap.outgoing.filter((o) => o.edge.kind === kind).every((o) => o.edge.status === "tested"), kind).toBe(true);
    expect(cap.incoming.find((i) => i.edge.kind === "realized-as")!.edge.status).toBe("tested");

    const op = explain(g, OP);
    expect(op.node.attributes.classification).toMatchObject({ value: "business-capability", status: "agent" });
    expect(op.outgoing.filter((o) => o.node.kind === "data").map((o) => [o.node.id, o.edge.status])).toEqual([
      ["data:table:memo", "agent"],
      ["data:table:reaction", "agent"]
    ]);
    expect(op.unknowns.some((u) => /pagination|page_size/.test(u.statement))).toBe(true);
    expect(op.sharesImplementationWith.length).toBeGreaterThan(0);
  });

  it("places each citation on the operation's path: the live investigator's user-table citation is refused, the corrected one accepted", () => {
    const live = read("../../../extractions/memos-reactions/investigations/e0ce856-list-memo-reactions-live-1.json").findings as FindingsDocument;
    const assessment = assessRepository(REPO!);
    const { callSites } = locateCallSites(assessment, REPO!);
    const user = live.findings.find((f) => f.id === "reads.user.table")!;
    const at = (path: string, line: number) => ({ path, line, quote: readFileSync(`${REPO}/${path}`, "utf8").split("\n")[line - 1]!.trim() });
    const corrected = { ...user, id: "reads.user.table.corrected", citations: [at("server/api/memo_service_converter.go", 186), at("store/db/sqlite/user.go", 223)] };
    const g = buildGraph({ assessment, repo: REPO!, callSites, findings: [live, { ...live, producer: { kind: "person", name: "regression" }, findings: [corrected] }] });

    // reaction_service.go:171 is in convertReactionFromStore: UpsertMemoReaction reaches it, ListMemoReactions does not,
    // and none of the 81 unresolved call sites on ListMemoReactions' path names it.
    const refused = g.findings.rejected.find((f) => f.id === "reads.user.table")!;
    expect(refused.reasons.join("\n")).toMatch(/reaction_service\.go:171 is in function:server\/api:APIService\.convertReactionFromStore, which this operation does not reach.*none of the 81 unresolved call sites.*UpsertMemoReaction/s);

    // memo_service_converter.go:186 is in convertReactionsFromStoreWithCreators, which the handler calls directly.
    expect(g.findings.accepted.map((f) => f.id)).toContain("reads.user.table.corrected");
    const [converter, sqlite] = g.findings.citations["reads.user.table.corrected"]!;
    expect(converter).toMatchObject({ relation: "direct", function: "function:server/api:APIService.convertReactionsFromStoreWithCreators", revision: "e0ce8569589b2eccafd13e262ea3e320251858f2" });
    expect(sqlite).toMatchObject({ relation: "dispatch", function: "function:store/db/sqlite:DB.ListUsers" });
    // The other seven live findings keep their verdicts.
    expect(g.findings.accepted.filter((f) => f.id !== "reads.user.table.corrected")).toHaveLength(7);
  });
});
