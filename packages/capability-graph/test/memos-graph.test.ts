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
import { buildGraph, explain, type FindingsDocument } from "../src/index.js";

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

    const g = buildGraph({ assessment, repo: REPO!, extractions: [extraction], findings: [findings] });
    expect(g.findings.rejected).toEqual([]);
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
});
