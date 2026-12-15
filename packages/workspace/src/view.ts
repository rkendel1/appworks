/**
 * The project view: everything the web workspace shows and `appworks project show --json` prints, read from FeltDB
 * through the workflow's own reads. The page and the CLI render this one object; neither derives state of its own.
 *
 * The advisor (`next`) explains and recommends from the same state. It is deterministic, needs no model, and decides
 * nothing: every action it lists is still checked by the workflow, the authority and, where required, an approval.
 */
import type { ApplicationAssessment } from "@appport/assessment";
import type { CapabilityExtraction } from "@appport/extraction";
import type { DiscoveryRecord } from "./discovery.js";
import type { IntegrationRecord } from "./inspect.js";
import { MODEL, STAGES, stageIndex, type ApprovalRecord, type ArtifactRecord, type Principal, type Project, type PromotionRecord, type Run, type StageEvent, type VerificationRecord } from "./model.js";
import { digestOf } from "@appport/protocol";
import type { ContractAdoption } from "./adoption.js";
import type { AppPortInstallation } from "./install.js";
import type { Promotion } from "./promotion.js";
import type { InventoryRecord } from "./reconcile.js";
import type { Workspace } from "./workflow.js";

export type Tone = "positive" | "progress" | "attention" | "critical" | "neutral" | "unknown";
export interface Status {
  tone: Tone;
  label: string;
  detail?: string;
}

export interface NextAction {
  action: string;
  label: string;
  reason: string;
  /** Inputs the action takes. */
  inputs?: Array<{ name: string; label: string; required: boolean; hint?: string; value?: string }>;
  /** The approval its boundary will require, if any. */
  approval?: string;
  /** For an `approve` action: the step the approval lets run. */
  step?: string;
}

export interface ProjectView {
  format: "appworks.project-view/1";
  flow: { app: string; workflow: string; stages: string[] };
  project: {
    id: string;
    createdAt: string;
    createdBy: string;
    updatedAt: string;
    repository: { provider: string; owner: string; name: string; url: string; defaultBranch?: string; readCredential?: string; writeCredential?: string };
    ref: string;
    revision?: Project["revision"];
    stage: string;
    stageIndex: number;
    condition: Project["condition"];
    failure?: Project["failure"];
    activeRun?: { id: string; step: string; owner: string; status: string; leaseExpiresAt: string; expired: boolean };
  };
  status: Status;
  stages: Array<{ stage: string; state: "done" | "current" | "pending" | "failed" }>;
  acquisition: Status & { sha?: string; checkout?: string; treeDigest?: string };
  revisionNotice?: string;
  integration?: { status: IntegrationRecord["status"]; integrations: IntegrationRecord["integrations"]; evidence: IntegrationRecord["evidence"]; note: string; artifact: string };
  /** Installing AppPort, for a revision without an integration: the proposal and, once approved and applied, the install. */
  installation?: { state: "proposed" | "installed"; artifact: string; digest: string; directory: string; application: { id: string; name: string; version: string }; packages: Record<string, string>; port: number; upstream?: string; capabilities: Array<{ name: string; method: string; path: string; description: string; source: string; evidence: Array<{ path: string; line: number; quote: string }> }>; files: Array<{ path: string; role: string; sha256: string }>; description: string; install?: { artifact: string; worktree: string; patch: string; verified: boolean; discovery?: { origin?: string; state?: string; capabilities: number } } };
  discovery?: { outcome: DiscoveryRecord["outcome"]; endpoint?: string; at: string; state?: string; reasons: string[]; application?: DiscoveryRecord["application"]; capabilities: DiscoveryRecord["capabilities"]; established: DiscoveryRecord["established"]; note: string; artifact: string };
  assessment?: { digest: string; artifact: string; fileDigest: string; partial: string[]; coverage: { filesSeen: number; filesAnalyzed: number }; candidates: number; recommendation?: string; questions: number; findings: Array<{ code: string; severity: string; message: string }>; /** How many candidates are RPCs and how many are HTTP routes. */ operations: { rpc: number; http: number }; /** The scanner this assessment was made with, from its own recorded configuration. */ scanner: 1 | 2; /** Languages the repository holds, and whether this scanner analyzed them. */ languages: Array<{ language: string; files: number; supported: boolean }> };
  inventory?: InventoryRecord & { artifact: string };
  /** The reviewed extractions this workspace has, and whether their candidate is in this project's assessment. */
  extractions: Array<{ name: string; candidate: string; identity: string; inThisAssessment: boolean }>;
  selection?: { candidate: string; name: string; rationale: string; by: string; at: string };
  plan?: { artifact: string; digest: string; extraction: string; identity: string; behaviors: number; planDirectory: string };
  approvals: Array<Pick<ApprovalRecord, "id" | "action" | "subject" | "subjectDescription" | "status" | "requestedAt" | "requestedBy" | "grantedAt" | "grantedBy" | "consumedAt" | "consumedBy">>;
  extraction?: { artifact: string; digest: string; format: string; identity: string; previous?: string; source: string; contract: string; fulfillment?: string; summary: CapabilityExtraction["verification"]["summary"]; questions: Array<{ id: string; question: string }>; log?: string };
  verification?: VerificationRecord & { fresh: boolean; staleReasons: string[] };
  promotion?: { status: string; deployed: boolean; note: string; at: string };
  adoption?: ContractAdoption & { artifact: string; adopted: boolean; decision?: { by: string; at: string; approval: string } };
  integrationChange?: {
    artifact: string;
    promotion: Promotion;
    state: PromotionRecord["state"];
    worktree: string;
    approval?: string;
    patch?: { artifact: string; digest: string; diff: string; files: number };
    verification?: { artifact: string; status: string; reasons: Array<{ code: string; message: string }>; behaviors: { required: number; passed: number; againstReal: number }; mutations: { caught: number; total: number } | null };
    commit?: string;
    branch?: string;
    reasons: Array<{ code: string; message: string }>;
  };
  runs: Array<Pick<Run, "id" | "step" | "attempt" | "status" | "owner" | "actor" | "startedAt" | "finishedAt" | "error">>;
  history: Array<Pick<StageEvent, "sequence" | "step" | "from" | "to" | "condition" | "at" | "actor" | "note" | "reasons">>;
  next: { summary: string; actions: NextAction[]; note: string };
}

const credentialName = (r?: { provider: string; secretId: string }) => (r ? `${r.provider}:${r.secretId}` : undefined);

export async function projectView(ws: Workspace, principal: Principal, id: string): Promise<ProjectView> {
  const p = await ws.project(principal, id);
  const [runs, events, approvals] = await Promise.all([ws.records<Run>(principal, "Run", id), ws.records<StageEvent>(principal, "StageEvent", id), ws.records<ApprovalRecord>(principal, "Approval", id)]);
  const now = new Date().toISOString();
  const active = p.activeRun ? runs.find((r) => r.id === p.activeRun) : undefined;
  const index = stageIndex(p.stage);
  const failed = p.condition.state === "failed";
  const view: ProjectView = {
    format: "appworks.project-view/1",
    flow: { app: MODEL.spec.app, workflow: "transformation", stages: [...STAGES] },
    project: {
      id: p.id,
      createdAt: p.createdAt,
      createdBy: p.createdBy,
      updatedAt: p.updatedAt,
      repository: {
        provider: p.repository.provider,
        owner: p.repository.owner,
        name: p.repository.name,
        url: p.repository.url,
        ...(p.repository.defaultBranch ? { defaultBranch: p.repository.defaultBranch } : {}),
        ...(credentialName(p.repository.credentials.read) ? { readCredential: credentialName(p.repository.credentials.read)! } : {}),
        ...(credentialName(p.repository.credentials.write) ? { writeCredential: credentialName(p.repository.credentials.write)! } : {})
      },
      ref: p.ref,
      ...(p.revision ? { revision: p.revision } : {}),
      stage: p.stage,
      stageIndex: index,
      condition: p.condition,
      ...(p.failure ? { failure: p.failure } : {}),
      ...(active ? { activeRun: { id: active.id, step: active.step, owner: active.owner, status: active.status, leaseExpiresAt: active.leaseExpiresAt, expired: active.status === "running" && active.leaseExpiresAt <= now } } : {})
    },
    status:
      p.condition.state === "cancelled"
        ? { tone: "neutral", label: "Cancelled" }
        : failed
          ? { tone: "critical", label: "Failed", detail: `${p.failure?.step}: ${p.failure?.code}` }
          : active
            ? { tone: "progress", label: `Running ${active.step}` }
            : p.condition.state === "partial"
              ? { tone: "attention", label: "Partial", detail: p.condition.reasons.map((r) => r.code).join(", ") }
              : { tone: p.stage === STAGES[STAGES.length - 1] ? "positive" : "neutral", label: p.stage === STAGES[STAGES.length - 1] ? "Ready for promotion" : "Active" },
    stages: STAGES.map((stage, i) => ({ stage, state: i < index ? "done" : i === index ? (failed ? "failed" : "current") : "pending" })),
    acquisition: p.revision?.treeDigest
      ? { tone: "positive", label: "Pinned", detail: p.revision.sha, sha: p.revision.sha, checkout: p.revision.checkout, treeDigest: p.revision.treeDigest }
      : p.revision
        ? { tone: "progress", label: "Acquired, not pinned", sha: p.revision.sha, checkout: p.revision.checkout }
        : { tone: "neutral", label: "Not acquired" },
    approvals: approvals.map(({ id: aid, action, subject, subjectDescription, status, requestedAt, requestedBy, grantedAt, grantedBy, consumedAt, consumedBy }) => ({ id: aid, action, subject, subjectDescription, status, requestedAt, requestedBy, ...(grantedAt ? { grantedAt } : {}), ...(grantedBy ? { grantedBy } : {}), ...(consumedAt ? { consumedAt } : {}), ...(consumedBy ? { consumedBy } : {}) })),
    runs: runs.sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1)).map(({ id: rid, step, attempt, status, owner, actor, startedAt, finishedAt, error }) => ({ id: rid, step, attempt, status, owner, actor, startedAt, ...(finishedAt ? { finishedAt } : {}), ...(error ? { error } : {}) })),
    history: events.sort((a, b) => a.sequence - b.sequence).map(({ sequence, step, from, to, condition, at, actor, note, reasons }) => ({ sequence, step, ...(from ? { from } : {}), to, condition, at, actor, ...(note ? { note } : {}), reasons })),
    extractions: [],
    next: { summary: "", actions: [], note: "" }
  };
  const notice = p.condition.reasons.find((r) => r.code === "REVISION_NOT_ON_DEFAULT_BRANCH");
  if (notice) view.revisionNotice = notice.message;

  const integration = await ws.artifact<IntegrationRecord>(principal, p.current.integration);
  if (integration) view.integration = { status: integration.body.status, integrations: integration.body.integrations, evidence: integration.body.evidence, note: integration.body.note, artifact: integration.record.id };
  const proposal = await ws.artifact<AppPortInstallation>(principal, p.current.integrationProposal);
  if (proposal) {
    const i = proposal.body;
    const install = await ws.artifact<{ worktree: string; patch: string; verified: boolean; discovery?: { origin?: string; state?: string; capabilities: number } }>(principal, p.current.integrationInstall);
    view.installation = { state: install ? "installed" : "proposed", artifact: proposal.record.id, digest: i.digest, directory: i.directory, application: i.application, packages: i.packages, port: i.port, ...(i.upstream ? { upstream: i.upstream } : {}), capabilities: i.capabilities ?? [], files: i.files.map((f) => ({ path: f.path, role: f.role, sha256: f.sha256 })), description: i.note, ...(install ? { install: { artifact: install.record.id, worktree: install.body.worktree, patch: install.body.patch, verified: install.body.verified, ...(install.body.discovery ? { discovery: install.body.discovery } : {}) } } : {}) };
  }
  const discovery = await ws.artifact<DiscoveryRecord>(principal, p.current.discovery);
  if (discovery) {
    const d = discovery.body;
    view.discovery = { outcome: d.outcome, ...(d.endpoint ? { endpoint: d.endpoint } : {}), at: d.at, ...(d.state ? { state: d.state } : {}), reasons: d.reasons, ...(d.application ? { application: d.application } : {}), capabilities: d.capabilities, established: d.established, note: d.note, artifact: discovery.record.id };
  }
  const assessment = await ws.artifact<ApplicationAssessment>(principal, p.current.assessment);
  if (assessment) {
    const a = assessment.body;
    view.assessment = { digest: a.digest, artifact: assessment.record.id, fileDigest: assessment.record.fileDigest, partial: a.coverage.partial ? a.coverage.partialReasons : [], coverage: { filesSeen: a.coverage.filesSeen, filesAnalyzed: a.coverage.filesAnalyzed }, candidates: a.candidates.length, ...(a.recommendation?.candidate ? { recommendation: a.recommendation.candidate } : {}), questions: a.questions.length, findings: a.findings.map((f) => ({ code: f.code, severity: f.severity, message: f.message })), operations: { rpc: a.candidates.filter((c) => c.operation.kind === "rpc").length, http: a.candidates.filter((c) => c.operation.kind === "http").length }, scanner: a.configuration.scanner === "appport.assessment-scanner/2" ? 2 : 1, languages: a.coverage.languages.map((l) => ({ language: l.language, files: l.files, supported: l.supported })) };
  }
  const inventory = await ws.artifact<InventoryRecord>(principal, p.current.inventory);
  if (inventory) view.inventory = { ...inventory.body, artifact: inventory.record.id };
  view.extractions = ws.extractions().map((e) => ({ name: e.name, candidate: e.candidate, identity: `${e.identity.name} revision ${e.identity.revision}`, inThisAssessment: Boolean(inventory?.body.candidates.some((c) => c.id === e.candidate)) }));
  const decisions = await ws.records<Record<string, unknown> & { id: string }>(principal, "Decision", id);
  const selection = decisions.find((d) => d.id === p.current.selection);
  if (selection) view.selection = { candidate: String(selection.candidate), name: String(selection.name), rationale: String(selection.rationale ?? ""), by: String(selection.by), at: String(selection.at) };
  const plan = await ws.artifact<CapabilityExtraction>(principal, p.current.plan);
  if (plan) view.plan = { artifact: plan.record.id, digest: plan.body.digest, extraction: String(plan.record.summary.extraction), identity: String(plan.record.summary.identity), behaviors: plan.body.verification.records.length, planDirectory: String(plan.record.summary.planDirectory) };
  const extraction = await ws.artifact<CapabilityExtraction>(principal, p.current.extraction);
  if (extraction) {
    const x = extraction.body;
    view.extraction = {
      artifact: extraction.record.id,
      digest: x.digest,
      format: x.format,
      identity: `${x.identity.name} revision ${x.identity.revision}`,
      ...(x.identity.previous ? { previous: x.identity.previous } : {}),
      source: `${x.source.name} ${x.source.operation.fullMethod} at ${x.source.revision}`,
      contract: `${x.contract.capability.contract} ${x.contract.capability.name}@${x.contract.capability.version}`,
      ...(x.fulfillment ? { fulfillment: `${x.fulfillment.provider.application} ${x.fulfillment.provider.capability}@${x.fulfillment.provider.version} (declaration ${x.fulfillment.digest})` } : {}),
      summary: x.verification.summary,
      questions: x.questions.map((q) => ({ id: q.id, question: q.question })),
      ...(extraction.record.summary.log ? { log: String(extraction.record.summary.log) } : {})
    };
  }
  const verification = p.current.verification ? (await ws.records<VerificationRecord>(principal, "Verification", id)).find((v) => v.id === p.current.verification) : undefined;
  if (verification) {
    const stale = await ws.verificationFreshness(principal, id);
    view.verification = { ...verification, fresh: stale.length === 0, staleReasons: stale };
  }
  const promotion = decisions.find((d) => d.id === p.current.promotion);
  if (promotion) view.promotion = { status: String(promotion.status), deployed: promotion.deployed === true, note: String(promotion.note ?? ""), at: String(promotion.at) };
  const adoption = await ws.artifact<ContractAdoption>(principal, p.current.adoption);
  if (adoption) {
    const decision = decisions.find((d) => d.id === p.current.adoptionDecision) as (Record<string, unknown> & { adoptionDigest?: string }) | undefined;
    const adopted = Boolean(decision && decision.adoptionDigest === adoption.body.digest);
    view.adoption = { ...adoption.body, artifact: adoption.record.id, adopted, ...(adopted ? { decision: { by: String(decision!.by), at: String(decision!.at), approval: String(decision!.approval) } } : {}) };
  }
  const promotionArtifact = await ws.artifact<Promotion>(principal, p.current.promotionArtifact);
  if (promotionArtifact) {
    const record = (await ws.records<PromotionRecord>(principal, "Promotion", id)).find((r) => r.digest === promotionArtifact.body.digest);
    const patch = record?.patch ? await ws.artifact<{ diff: string; files: unknown[]; patchDigest: string }>(principal, record.patch) : undefined;
    const pv = record?.verification ? await ws.artifact<{ status: string; reasons: Array<{ code: string; message: string }>; results: { behaviors: Record<string, { status: string; against?: string }> } | null; mutations: { caught: number; total: number } | null }>(principal, record.verification) : undefined;
    const behaviors = pv?.body.results ? Object.values(pv.body.results.behaviors) : [];
    view.integrationChange = {
      artifact: promotionArtifact.record.id,
      promotion: promotionArtifact.body,
      state: record?.state ?? "proposed",
      worktree: record?.worktree ?? "",
      ...(record?.approval ? { approval: record.approval } : {}),
      ...(patch ? { patch: { artifact: patch.record.id, digest: patch.body.patchDigest, diff: patch.body.diff, files: patch.body.files.length } } : {}),
      ...(pv ? { verification: { artifact: pv.record.id, status: pv.body.status, reasons: pv.body.reasons, behaviors: { required: promotionArtifact.body.verification.required.length, passed: behaviors.filter((b) => b.status === "passed").length, againstReal: behaviors.filter((b) => b.status === "passed" && b.against === "real-application").length }, mutations: pv.body.mutations } } : {}),
      ...(record?.commit ? { commit: record.commit } : {}),
      ...(record?.branch ? { branch: record.branch } : {}),
      reasons: record?.reasons ?? []
    };
  }
  const empty = noEntryPoints(view);
  if (empty && !failed && p.condition.state !== "cancelled" && !active) view.status = { tone: "attention", label: "No extractable entry points", detail: empty.reasons[0] ?? "nothing to extract" };
  view.next = advise(view);
  return view;
}

/** Scanner 1 was used and the repository holds JavaScript or TypeScript it did not analyze: what scanner 2 would read. From the recorded coverage, not from what was found. */
export function scannerTwoWouldRead(v: ProjectView): number {
  if (v.assessment?.scanner !== 1) return 0;
  return v.assessment.languages.filter((l) => (l.language === "javascript" || l.language === "typescript") && !l.supported).reduce((n, l) => n + l.files, 0);
}

/**
 * Whether the recorded evidence says there is nothing here to extract: the assessment found no candidates and discovery found no capabilities.
 * Derived from the records alone and decides nothing: the workflow still checks every action. It is a state to read, not a failure: nothing went wrong.
 */
export function noEntryPoints(v: ProjectView): { reasons: string[] } | undefined {
  if (v.project.stage !== "assessment-completed" || !v.assessment || v.assessment.candidates > 0) return undefined;
  if ((v.discovery?.capabilities.length ?? 0) > 0) return undefined;
  const reasons = v.assessment.findings.filter((f) => f.code === "NO_ENTRY_POINTS").map((f) => f.message);
  return { reasons: [...reasons, "discovery found no capabilities", `assessed ${v.assessment.coverage.filesAnalyzed} of ${v.assessment.coverage.filesSeen} files`] };
}

/** The inventory is reconciled, candidates exist, and none is one extraction can take. Derived from the records alone. */
export function nothingExtractable(v: ProjectView): boolean {
  return v.project.stage === "inventory-reconciled" && Boolean(v.assessment?.candidates) && !(v.inventory?.candidates.some((c) => c.readiness === "exposure-candidate") ?? false);
}

/**
 * A selected candidate no reviewed extraction exists for. Extraction needs a contract, an adapter and a behavioral suite that people
 * reviewed; the workspace does not generate them, so `plan` would only fail. Derived from the records alone.
 */
export function noReviewedPlan(v: ProjectView): boolean {
  return v.project.stage === "candidate-selected" && Boolean(v.selection) && !v.extractions.some((e) => e.candidate === v.selection!.candidate);
}

/** Explains the project's state and lists what can be done next. Advisory only. */
export function advise(v: ProjectView): ProjectView["next"] {
  const actions: NextAction[] = [];
  const p = v.project;
  const note = "Advisory: computed from the recorded state by fixed rules. It decides nothing; every action is checked by the workflow, the authority and, where shown, an explicit approval.";
  if (p.condition.state === "cancelled") return { summary: "The project is cancelled. Its history and evidence are kept; nothing further runs.", actions, note };
  if (p.activeRun) {
    if (p.activeRun.expired) actions.push({ action: "resume", label: "Resume", reason: `${p.activeRun.step} stopped renewing its lease (its worker is gone); resuming runs it again as a new attempt` });
    return { summary: p.activeRun.expired ? `${p.activeRun.step} was interrupted.` : `${p.activeRun.step} is running (${p.activeRun.id}).`, actions, note };
  }
  if (p.condition.state === "failed") {
    actions.push({ action: "resume", label: `Retry ${p.failure?.step}`, reason: `${p.failure?.step} failed with ${p.failure?.code}: ${p.failure?.message}. Resuming re-runs that step only.` });
    actions.push({ action: "cancel", label: "Cancel project", reason: "stop here and keep the record", inputs: [{ name: "reason", label: "Reason", required: false }] });
    return { summary: `${p.failure?.step} failed: ${p.failure?.message}`, actions, note };
  }
  const add = (action: string, label: string, reason: string, extra: Partial<NextAction> = {}) => actions.push({ action, label, reason, ...extra });
  switch (p.stage) {
    case "project-selected":
      add("acquire", "Acquire revision", `resolve ${p.ref} to a commit and fetch exactly that commit into an isolated checkout`);
      break;
    case "repository-acquired":
      add("pin", "Pin revision", "confirm HEAD is the resolved commit and record the checkout's content hash");
      break;
    case "revision-pinned":
      add("inspect", "Inspect integration", "look for an existing AppPort integration in the pinned files (static: nothing runs)");
      break;
    case "integration-inspected":
      if (v.integration?.status === "present") {
        add("discover", "Discover capabilities", "find a running instance from the ports the pinned source names (loopback only) and ask it what it advertises, through AppPort's client. Nothing is invoked and no credential is sent");
        add("discover", "Discover at a given origin", "only if the application runs somewhere the source does not say", { inputs: [{ name: "endpoint", label: "Application origin", required: true, hint: "for example http://127.0.0.1:4000. No credential is sent." }] });
      } else {
        add("propose-integration", "Install AppPort", "the revision has no AppPort integration: propose adding one (an AppPort application of its own, in a new directory) so its capabilities can be published. Nothing is written until it is approved");
        add("discover", "Continue without AppPort", "record that there is no integration to discover");
      }
      break;
    case "integration-proposed": {
      const i = v.installation;
      const granted = i && v.approvals.find((x) => x.action === "modify-integration" && x.subject === i.digest && x.status === "granted");
      if (granted) add("install-integration", "Install AppPort", `add ${i!.files.length} files under ${i!.directory}/ to an isolated worktree, install its packages and check it serves discovery`, { approval: "modify-integration" });
      else add("approve", "Approve installing AppPort", i ? `add ${i.directory}/ (${i.files.length} files) as ${i.application.id} to an isolated worktree, install ${Object.entries(i.packages).map(([k, x]) => `${k}@${x}`).join(", ")} with lifecycle scripts disabled, and start it on loopback to check it.` : "install AppPort.", { approval: "modify-integration", step: "install-integration", inputs: [{ name: "action", label: "Action", required: true, value: "modify-integration" }, { name: "subject", label: "Subject", required: true, ...(i ? { value: i.digest } : {}) }] });
      add("propose-integration", "Propose again", "if the pinned revision's layout changed");
      break;
    }
    case "integration-installed":
      add("discover", "Discover capabilities", "start the installed AppPort integration from its worktree and discover it through AppPort's client");
      break;
    case "capabilities-discovered":
      add("assess", "Assess revision", "static assessment of the same pinned revision");
      add("discover", "Discover again", v.discovery?.outcome === "unavailable" ? "after starting the application: the origins the source names are probed again" : "probe the application again");
      if (v.integration?.status === "present") add("discover", "Discover at a given origin", "only if the application runs somewhere the source does not say", { inputs: [{ name: "endpoint", label: "Application origin", required: true }] });
      break;
    case "assessment-completed":
      // With no candidate and nothing discovered, reconciling would only join two empty sets and every later stage needs a candidate.
      if (!noEntryPoints(v)) add("reconcile", "Reconcile inventory", "match discovered capabilities with assessed candidates, with graded evidence");
      break;
    case "inventory-reconciled":
    case "candidate-selected": {
      const extractable = v.inventory?.candidates.filter((c) => c.readiness === "exposure-candidate") ?? [];
      const reviewed = v.extractions.find((e) => e.inThisAssessment)?.candidate;
      const suggested = reviewed ?? v.assessment?.recommendation;
      // Selecting is refused for a candidate extraction cannot take; offering it would only lead to the refusal.
      if (p.stage === "inventory-reconciled" && !extractable.length) break;
      add("select", p.stage === "candidate-selected" ? "Select another candidate" : "Select candidate", `${extractable.length} candidates are classified exposure-candidate`, { inputs: [{ name: "candidate", label: "Candidate id", required: true, ...(suggested ? { value: suggested } : {}), hint: reviewed ? "pre-filled: the candidate with a reviewed extraction" : "pre-filled: the assessment's recommendation" }, { name: "rationale", label: "Rationale", required: false }] });
      if (p.stage === "candidate-selected" && !noReviewedPlan(v)) add("plan", "Validate extraction plan", "validate the reviewed plan for the selected candidate with the extraction library (no code is generated)");
      break;
    }
    case "extraction-planned":
      add("request-approval", "Request approval", "ask for the generate-files approval of exactly this plan, revision and assessment");
      break;
    case "awaiting-approval": {
      const pending = v.approvals.find((a) => a.action === "generate-files" && a.status !== "consumed");
      if (pending?.status === "granted") add("execute", "Execute extraction", "the approval is granted for the current subject; this runs the reviewed extraction against the isolated checkout", { approval: "generate-files" });
      else add("approve", "Approve generating files", pending?.subjectDescription ?? "approve the extraction run", { approval: "generate-files", step: "execute", inputs: [{ name: "action", label: "Action", required: true, value: "generate-files" }, { name: "subject", label: "Subject", required: true, ...(pending ? { value: pending.subject } : {}) }] });
      add("plan", "Re-validate plan", "if the plan changed, validate it again (the approval request follows the new subject)");
      break;
    }
    case "extraction-executed":
      add("verify", "Verify extraction", "verify the artifact against the assessment, the pinned checkout and the adapter sources");
      break;
    case "verification-completed":
      if (v.verification?.status === "verified" && v.verification.fresh) add("ready", "Mark ready for promotion", "verified and still fresh. This deploys nothing and approves nothing for production");
      else add("verify", "Verify again", v.verification ? `not verified: ${[...v.verification.reasons.map((r) => r.code), ...v.verification.staleReasons].join(", ")}` : "verify");
      break;
    case "ready-for-promotion":
      add("propose-contract", "Propose contract adoption", "compare the verified contract with the source, the plan's decisions, its authority and existing declarations; nothing is adopted yet");
      add("verify", "Re-verify", "check the verification still holds");
      break;
    case "contract-proposed": {
      const a = v.adoption;
      if (a && a.blocking.length) add("propose-contract", "Propose again", `${a.blocking.length} blocking items must be resolved first: ${a.blocking.map((b) => b.code).join(", ")}`);
      else {
        const granted = v.approvals.find((x) => x.action === "adopt-contract" && x.subject === a?.digest && x.status === "granted");
        if (granted) add("adopt-contract", "Adopt contract", "the approval covers exactly this proposal", { approval: "adopt-contract" });
        else add("approve", "Approve contract adoption", `adopt ${a?.contract.application} ${a?.contract.capability}@${a?.contract.version} into the target's integration as proposed`, { approval: "adopt-contract", step: "adopt-contract", inputs: [{ name: "action", label: "Action", required: true, value: "adopt-contract" }, { name: "subject", label: "Subject", required: true, ...(a ? { value: a.digest } : {}) }] });
      }
      break;
    }
    case "contract-adopted":
      add("propose-promotion", "Propose promotion", "describe the integration change: which verified files are added where, and how the promoted copy is verified");
      break;
    case "promotion-proposed": {
      const c = v.integrationChange;
      if (c?.state === "approved") add("apply-promotion", "Apply to isolated worktree", "adds exactly the approved files to an isolated worktree of the pinned revision", { approval: "modify-integration" });
      else add("approve", "Approve integration change", `add ${c?.promotion.target.files.length ?? 0} files under ${c?.promotion.target.directory ?? ""} in an isolated worktree and verify them`, { approval: "modify-integration", step: "apply-promotion", inputs: [{ name: "action", label: "Action", required: true, value: "modify-integration" }, { name: "subject", label: "Subject", required: true, ...(c ? { value: c.promotion.digest } : {}) }] });
      add("propose-promotion", "Propose again", "if the promotion plan or a promoted file changed");
      break;
    }
    case "promotion-applied":
      add("verify-promotion", "Verify the promoted change", "run the extraction's behavioral suite and mutation check against the promoted copy in the worktree");
      break;
    case "promotion-verified":
      if (v.integrationChange?.state === "verified") add("prepare-review", "Prepare for review", "the promoted change verified; re-check every input and mark it ready for review");
      else add("verify-promotion", "Verify again", `not verified: ${(v.integrationChange?.verification?.reasons ?? []).map((r) => r.code).join(", ")}`);
      break;
    case "ready-for-review": {
      const c = v.integrationChange;
      if (!c?.commit) {
        const granted = v.approvals.find((x) => x.action === "commit" && x.status === "granted");
        if (granted) add("commit", "Commit locally", "commit the reviewed patch on a local branch of the isolated worktree; nothing is pushed", { approval: "commit" });
        else add("approve", "Approve local commit", `commit exactly the reviewed patch ${c?.patch?.digest ?? ""} on a local branch of the isolated worktree; nothing is pushed`, { approval: "commit", step: "commit", inputs: [{ name: "action", label: "Action", required: true, value: "commit" }, { name: "subject", label: "Subject", required: true, ...(c?.patch ? { value: digestOf({ action: "commit", promotion: c.promotion.digest, patch: c.patch.digest }) } : {}) }] });
      } else {
        const subject = digestOf({ action: "pull-request", promotion: c.promotion.digest, patch: c.patch?.digest, commit: c.commit, branch: c.branch ?? null, base: p.repository.defaultBranch ?? null });
        const granted = v.approvals.find((x) => x.action === "pull-request" && x.subject === subject && x.status === "granted");
        if (granted) add("submit-review", "Submit for review", "needs the branch pushed to GitHub: @appport/github has no push contract, so this is refused after its approval check", { approval: "pull-request" });
        else add("approve", "Approve submitting for review", "push the committed branch and open a pull request (not supported yet: the approval is recorded, the action is refused)", { approval: "pull-request", step: "submit-review", inputs: [{ name: "action", label: "Action", required: true, value: "pull-request" }, { name: "subject", label: "Subject", required: true, value: subject }] });
      }
      break;
    }
  }
  // Assessing again, with the other scanner, is offered wherever the flow allows it (before a plan exists). Never automatic: it replaces the current evidence.
  if (["assessment-completed", "inventory-reconciled", "candidate-selected"].includes(p.stage) && v.assessment) {
    const input = (value: string) => [{ name: "scanner", label: "Scanner", required: true, value, hint: "1 or 2" }];
    const consequence = "The new assessment becomes the current evidence; the inventory and selection made from this one are cleared; this assessment stays in the record.";
    if (v.assessment.scanner === 1 && scannerTwoWouldRead(v))
      add("assess", "Re-assess with scanner 2", `scanner 1 read only Go and Protocol Buffers and did not analyze ${scannerTwoWouldRead(v)} JavaScript/TypeScript files. Scanner 2 also reads HTTP routes registered in them (Express, Fastify, Koa router, Hono, NestJS). Routes can be assessed but not extracted yet, and an extraction reviewed against scanner 1 records that assessment's digest. ${consequence}`, { inputs: input("2") });
    else if (v.assessment.scanner === 2)
      add("assess", "Re-assess with scanner 1", `return to scanner 1 (Go and Protocol Buffers only), the scanner reviewed extractions were made against. ${consequence}`, { inputs: input("1") });
  }
  // Mapping is offered at every stage from the assessment on, where there are operations to map. It reads the pinned checkout and moves nothing.
  if (v.assessment && v.assessment.candidates > 0 && stageIndex(p.stage) >= stageIndex("assessment-completed"))
    add("map", "Map capabilities", "build the capability graph of this revision from the assessment, the extraction and the findings submitted, re-checking the findings of the repository's previous graph against this revision. Reads the pinned checkout; executes nothing; does not change the stage");
  if (!["ready-for-promotion", "ready-for-review", "submitted-for-review"].includes(p.stage)) add("cancel", "Cancel project", "stop and keep the record", { inputs: [{ name: "reason", label: "Reason", required: false }] });
  const summary =
    p.stage === "ready-for-review"
      ? `The integration change is applied to an isolated worktree and verified for exactly the extraction's subject${v.integrationChange?.commit ? `, and committed locally (${v.integrationChange.commit.slice(0, 12)})` : ""}. Review the patch; nothing has been pushed or deployed.`
      : p.stage === "ready-for-promotion"
      ? "Verified for exactly this revision, contract, adapter, declaration and runtime. Promotion needs its own approval; no deployment contract exists here."
      : nothingExtractable(v)
      ? `${v.assessment!.candidates} candidates were found${v.assessment!.operations.http ? ` (${v.assessment!.operations.http} HTTP routes, ${v.assessment!.operations.rpc} RPCs)` : ""} and none can be extracted yet. Extraction takes a Protocol Buffers RPC that the assessment classifies as an exposure candidate, and has no way to derive a contract, an adapter and a behavioral suite for ${v.assessment!.operations.http ? "an HTTP route" : "anything else"}. The candidates are the application's surface as the source shows it: read them in the assessment. Cancel to keep this record.`
      : noReviewedPlan(v)
      ? `${v.selection!.candidate} is selected, and no reviewed extraction exists for it. An extraction needs a contract, an adapter and a behavioral suite that people have reviewed, and the workspace does not generate them yet, so nothing past selection can run for this candidate. Select a candidate with a reviewed extraction, or cancel to keep this record.`
      : noEntryPoints(v)
      ? `Nothing to extract: ${noEntryPoints(v)!.reasons.join("; ")}. ${
          v.assessment!.scanner === 2
            ? "Scanner 2 reads Protocol Buffers services and HTTP routes registered in JavaScript or TypeScript (Express, Fastify, Koa router, Hono, NestJS)"
            : `Scanner 1 reads Protocol Buffers services and Go entry points${scannerTwoWouldRead(v) ? `; this repository has ${scannerTwoWouldRead(v)} JavaScript or TypeScript files it did not read, and re-assessing with scanner 2 (offered below) reads the HTTP routes registered in them` : ""}`
        }. A revision without any entry point (a proxy with one catch-all route, a library, an application in another language) cannot go further, and nothing went wrong. Choose a revision with entry points, or cancel to keep this record.`
      : `At ${p.stage}${p.condition.state === "partial" ? `, with gaps: ${p.condition.reasons.map((r) => r.code).join(", ")}` : ""}.`;
  return { summary, actions, note };
}
