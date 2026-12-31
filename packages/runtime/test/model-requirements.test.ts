import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { runConfigSchema } from "@arbitra/schemas/config.js";
import { planIRSchema } from "@arbitra/schemas/plan.js";
import { modelRequirements } from "../src/model-requirements.js";
import { modelFeaturePlan } from "../src/model-feature-plan.js";
import { modelFeatureExploration } from "../src/model-feature-exploration.js";
import { modelFeatureReview } from "../src/model-feature-review.js";
import type { ModelHarness } from "../src/model-harness.js";
import { modelFeatureCritic } from "../src/model-feature-critic.js";
import { modelFeaturePlanning } from "../src/model-feature-planning.js";
import type { FeatureReviewerResult } from "../src/feature-review.js";
import type { FeatureReview } from "@arbitra/schemas/feature-review.js";
import { RunStore } from "../src/run-store.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

it.each(["repair-full", "repair-split", "clean", "resolved", "persistent", "missing", "unknown", "duplicate", "traceability", "premise", "question", "degraded", "restart", "unchanged"])("generates and replays Feature planning: %s", async (scenario) => {
  const followup = scenario !== "clean";
  const root = await mkdtemp(join(tmpdir(), "model-requirements-test-")); roots.push(root);
  const example = runConfigSchema.parse(JSON.parse(await readFile(new URL("../../../examples/audit-balanced.json", import.meta.url), "utf8")));
  const profile = example.models["auditor-a"];
  if (profile === undefined) throw new Error("MODEL_ABSENT");
  const config = runConfigSchema.parse({ ...example, mode: "feature", models: { requirements: profile, "reviewer-a": { ...profile, independenceGroup: "reviewer-a" }, "reviewer-b": { ...profile, independenceGroup: "reviewer-b" } }, workflow: { modelExecution: {
    endpoints: [{ id: "primary", providerId: profile.provider, transport: profile.transport, endpoint: "https://fixture.example/v1", apiKeyEnvVar: "FIXTURE_KEY" }],
    modelEndpoints: { requirements: "primary", "reviewer-a": "primary", "reviewer-b": "primary" }, maximumOutputTokens: 2000, maximumTokens: 1000000, maximumRetries: 0, timeoutMs: 30_000,
    rateLimits: { [profile.provider]: { rpm: 100, tpm: 1000000, maxConcurrent: 4 } },
  } } });
  let calls = 0;
  const draft = { assumptions: [{ id: "assumption", statement: "Preserve existing sessions", confidence: "high" }], ambiguities: [{ id: "migration", question: "Migrate sessions?", proposedDefault: "Keep current sessions", blastRadius: "high" }], acceptance: [{ id: "acceptance", assertion: "New sessions work" }], outOfScope: [] };
  let output: unknown = draft;
  const responses: unknown[] = [];
  const requests: string[] = [];
  let reviewing = false; let reviewCalls = 0;
  const options = { modelProfileId: "requirements", mode: "interactive" as const, signal: new AbortController().signal, transport: {
    credential: () => "fixture-credential", client: { async send(request: { body?: unknown }) {
      calls += 1;
      requests.push(JSON.stringify(request.body));
      if (responses.length > 0) {
        const response = responses.shift();
        if (response instanceof Error) throw response;
        return { status: 200, headers: {}, body: { output_text: JSON.stringify(response), usage: { input_tokens: 20, output_tokens: 30 } } };
      }
      if (reviewing) reviewCalls += 1;
      const response = reviewing && followup && reviewCalls <= 2 ? { ...output as FeatureReview, decisions: (output as FeatureReview).decisions.map((decision) => ({ ...decision, disposition: "uncertain" })) } : output;
      return { status: 200, headers: {}, body: { output_text: JSON.stringify(response), usage: { input_tokens: 20, output_tokens: 30 } } };
    } },
  } };
  const snapshot = { root, files: [{ path: "session.ts", lines: ["export const version = 1;"], byteLength: 25, lineStartBytes: [0] }] };
  const store = new RunStore(root, "run");
  const initial = await modelRequirements(store, config, snapshot, options);
  const contract = await initial.open("Add session preferences");
  expect(contract.pendingAmbiguityIds).toEqual(["migration"]);
  await expect(initial.checkpoint.requireResolved()).rejects.toMatchObject({ state: "BLOCKED" });
  const plannerOptions = { ...options, exploration: { summary: "Session preferences", preflight: { affectedSurfaces: [{ id: "sessions", paths: ["session.ts"], riskCategories: [], relevantTo: ["acceptance"] }], securitySensitiveSurfaceCount: 0, migrationInvolvement: false, architectureBreadth: 1, testingComplexity: 1 }, evidence: [{ surfaceId: "sessions", path: "session.ts", startLine: 1, endLine: 1, text: "export const version = 1;" }], limitations: [] } };
  await expect(modelFeaturePlan(store, config, snapshot, initial.checkpoint, plannerOptions)).rejects.toMatchObject({ state: "BLOCKED" });
  const restarted = await modelRequirements(new RunStore(root, "run"), config, snapshot, options);
  expect(await restarted.open("Add session preferences")).toEqual(contract);
  await restarted.checkpoint.approve(contract.artifactId, ["migration"]);
  expect((await restarted.checkpoint.requireResolved()).decision.acceptedDefaults).toEqual([{ ambiguityId: "migration", value: "Keep current sessions", acceptedBy: "operator" }]);
  expect(calls).toBe(1);
  const kinds = (await store.listArtifacts()).map(({ kind }) => kind);
  expect(kinds).toEqual(expect.arrayContaining(["model-protocol-feature-requirements", "feature-requirements-context", "model-token-budget"]));
  expect(kinds.some((kind) => kind.startsWith("compiled-prompt-"))).toBe(true);
  expect(kinds.some((kind) => kind.startsWith("harness-"))).toBe(true);
  output = plannerOptions.exploration;
  const explored = await modelFeatureExploration(store, config, snapshot, restarted.checkpoint, options);
  expect(explored.exploration).toEqual({ ...plannerOptions.exploration, documentedBehaviourConflicts: [] });
  expect(explored.routing.targetedSurfaceIds).toEqual(["sessions"]);
  expect(await modelFeatureExploration(new RunStore(root, "run"), config, snapshot, restarted.checkpoint, options)).toEqual(explored);
  await expect(modelFeaturePlan(store, config, snapshot, restarted.checkpoint, plannerOptions)).rejects.toThrow("FEATURE_PLAN_REVIEW_REQUIRED");
  output = { summary: "Reviewed", decisions: ["assumption", "migration", "acceptance"].map((requirementId) => ({ requirementId, disposition: "accept", reason: "Consistent with request and source", proposedChange: null, evidence: [] })), limitations: [] };
  reviewing = true;
  const reviewOptions = { ...options, maximumRounds: 2, reviewerIds: ["reviewer-a", "reviewer-b"], exploration: explored.exploration };
  await expect(modelFeatureReview(store, config, snapshot, restarted.checkpoint, { ...reviewOptions, reviewerIds: ["reviewer-a", "reviewer-a"] })).rejects.toThrow("FEATURE_REVIEW_INDEPENDENCE_REQUIRED");
  if (scenario.startsWith("repair-")) {
    const large = { root, files: [{ path: "session.ts", lines: ["export const version = 1;", "// " + "x".repeat(13000)], byteLength: 13029, lineStartBytes: [0, 26] }] };
    const bounded = runConfigSchema.parse({ ...config, workflow: { ...config.workflow, modelExecution: {
      ...config.workflow["modelExecution"] as object, maximumOutputRepairs: 1, maximumContextTokens: 40000,
    } } });
    const sent: { batch: boolean; repair: boolean; records: string[]; fullSource: boolean }[] = [];
    const transport = { credential: () => "fixture-credential", client: { async send(request: { body?: unknown }) {
      const wire = JSON.stringify(request.body);
      const batch = wire.includes("reviewScope");
      const repair = wire.includes("outputRejected");
      const all = (output as FeatureReview).decisions;
      const scope = wire.slice(wire.indexOf("reviewScope")).split("requirementIds")[1]?.split("]")[0] ?? "";
      const decisions = all.filter(({ requirementId }) => !batch || scope.includes(requirementId));
      sent.push({ batch, repair, records: decisions.map(({ requirementId }) => requirementId), fullSource: wire.includes("x".repeat(13000)) });
      const text = repair ? JSON.stringify({ summary: "Reviewed", decisions, limitations: [] })
        : "z".repeat(!batch && scenario === "repair-split" ? 32000 : 22000);
      return { status: 200, headers: {}, body: { output_text: text, usage: { input_tokens: 20, output_tokens: 30 } } };
    } } };
    const run = () => modelFeatureReview(store, bounded, large, restarted.checkpoint, { ...reviewOptions, transport });
    const result = await run();
    expect(result.blockingRequirementIds).toEqual([]);
    const split = scenario === "repair-split";
    const first = sent.filter(item => item.batch === split && !item.repair);
    const repairs = sent.filter(item => item.repair);
    expect(first).toHaveLength(split ? 4 : 2);
    expect(first.every(item => item.fullSource)).toBe(true);
    expect(repairs.every(item => !item.fullSource && item.batch === split)).toBe(true);
    expect(repairs.map(item => item.records.join(",")).sort()).toEqual(first.map(item => item.records.join(",")).sort());
    expect(sent.filter(item => !item.batch && !item.repair)).toHaveLength(2);
    const count = sent.length;
    expect(await run()).toEqual(result);
    expect(sent).toHaveLength(count);
    return;
  }
  if (scenario === "clean") {
    const ids = ["assumption", "migration", "acceptance"];
    const decisions = ids.map(requirementId => ({ requirementId, disposition: "accept" as const, reason: "x".repeat(8000), proposedChange: null, evidence: [] }));
    const history = { originalRequirements: await restarted.checkpoint.requireResolved(),
      originalReviews: [{ summary: "Original", decisions, limitations: [], documentedBehaviourConflicts: [] }],
      proposedResolutions: [], addedRequirementIds: [], lineage: ids.map(id => ({ previousRequirementId: id, nextRequirementIds: [id], rationale: "same" })) };
    const sent: string[][] = [];
    const harness = {
      outputLimited: async () => false, withinInputBudget: (payload: unknown) => JSON.stringify(payload).length <= 15_000,
      estimateInitialTokens: () => 1,
      invoke: async (request: { messages: { content: string }[] }) => {
        const input = JSON.parse(request.messages[1]?.content ?? "") as { reviewScope: { requirementIds: string[] }; revisionContext: typeof history };
        const scoped = input.revisionContext.originalReviews.flatMap(review => review.decisions);
        expect(scoped.map(item => item.requirementId)).toEqual(input.reviewScope.requirementIds);
        sent.push(input.reviewScope.requirementIds);
        return { summary: "Reviewed", decisions: scoped.map(item => ({ ...item, reason: "Consistent" })), limitations: [] };
      },
    } as unknown as ModelHarness;
    await modelFeatureReview(store, config, snapshot, restarted.checkpoint, { ...reviewOptions, harness, revisionContext: history });
    expect(sent).toHaveLength(6);
    expect(sent.every(batch => batch.length === 1)).toBe(true);
  }
  const reviewed = await modelFeatureReview(store, config, snapshot, restarted.checkpoint, reviewOptions);
  expect(reviewed.blockingRequirementIds).toEqual([]);
  expect(await modelFeatureReview(new RunStore(root, "run"), config, snapshot, restarted.checkpoint, reviewOptions)).toEqual(reviewed);
  expect(reviewCalls).toBe(followup ? 4 : 2);
  reviewing = false;
  const reviewArtifact = (await store.listArtifacts()).find(({ kind }) => kind === "feature-review-consensus");
  if (reviewArtifact === undefined) throw new Error("REVIEW_ABSENT");
  const savedReview = await store.artifacts.get<{ inputFingerprint: string; reviewers: FeatureReviewerResult[] }>(reviewArtifact.ref);
  await store.publish("feature-review-consensus", { ...savedReview, inputFingerprint: "stale" });
  await expect(modelFeaturePlan(store, config, snapshot, restarted.checkpoint, plannerOptions)).rejects.toThrow("FEATURE_PLAN_REVIEW_STALE");
  await store.publish("feature-review-consensus", { ...savedReview, reviewers: savedReview.reviewers.map((reviewer) => ({ ...reviewer, review: { ...reviewer.review, decisions: reviewer.review.decisions.map((decision) => ({ ...decision, disposition: "uncertain" })) } })) });
  await expect(modelFeaturePlan(store, config, snapshot, restarted.checkpoint, plannerOptions)).rejects.toThrow("FEATURE_PLAN_REVIEW_UNRESOLVED");
  await store.publish("feature-review-consensus", savedReview);
  const plan = planIRSchema.parse(JSON.parse(await readFile(new URL("../../schemas/test/golden/plan-ir.valid.json", import.meta.url), "utf8")));
  plan.mode = "feature"; plan.acceptedIssueIds = []; plan.traceability.issueToValidation = [];
  plan.premiseReport = { status: "unavailable", interpretation: "smoke_test_only_not_proof", limitations: ["real_model_premise_requires_ground_truth_evaluation"] };
  for (const task of plan.tasks) { task.addresses.issues = []; task.addresses.requirements = ["acceptance"]; }
  plan.traceability.requirementLinks.links = [{ requirementId: "acceptance", taskIds: ["TASK-001"], validationIds: ["VAL-001"] }];
  if (scenario === "question") plan.unresolvedQuestions.push({ id: "open", question: "Operator decision needed", blocking: true, blastRadius: "high" });
  output = plan;
  expect(await modelFeaturePlan(store, config, snapshot, restarted.checkpoint, plannerOptions)).toEqual(plan);
  expect(await modelFeaturePlan(new RunStore(root, "run"), config, snapshot, restarted.checkpoint, plannerOptions)).toEqual(plan);
  expect(calls).toBe(followup ? 7 : 5);
  expect((await store.listArtifacts()).some(({ kind }) => kind === "plan-ir")).toBe(true);
  const approved = await restarted.checkpoint.current();
  if (approved === null) throw new Error("CHECKPOINT_ABSENT");
  const revised = await restarted.checkpoint.revise(approved.artifactId, { ...draft, ambiguities: draft.ambiguities.map((ambiguity) => ({ ...ambiguity, proposedDefault: "Expire current sessions" })) });
  await expect(modelFeaturePlan(store, config, snapshot, restarted.checkpoint, plannerOptions)).rejects.toMatchObject({ state: "BLOCKED" });
  await restarted.checkpoint.approve(revised.artifactId, ["migration"]);
  await expect(modelFeaturePlan(store, config, snapshot, restarted.checkpoint, plannerOptions)).rejects.toThrow("FEATURE_PLAN_REVIEW_STALE");
  output = plannerOptions.exploration;
  await modelFeatureExploration(store, config, snapshot, restarted.checkpoint, options);
  output = { summary: "Reviewed revised default", decisions: ["assumption", "migration", "acceptance"].map((requirementId) => ({ requirementId, disposition: "accept", reason: "Revised contract is consistent", proposedChange: null, evidence: [] })), limitations: [] };
  reviewing = true;
  await modelFeatureReview(store, config, snapshot, restarted.checkpoint, reviewOptions);
  reviewing = false; output = plan;
  expect(await modelFeaturePlan(store, config, snapshot, restarted.checkpoint, plannerOptions)).toEqual(plan);
  expect(calls).toBe(followup ? 11 : 9);
  const criticOptions = { ...options, plannerProfileId: "requirements", criticProfileId: "reviewer-a", exploration: explored.exploration };
  await expect(modelFeatureCritic(store, config, snapshot, restarted.checkpoint, { ...plan, title: "Changed plan" }, criticOptions)).rejects.toThrow("FEATURE_CRITIC_PLAN_STALE");
  await expect(modelFeatureCritic(store, config, snapshot, restarted.checkpoint, plan, { ...criticOptions, criticProfileId: "requirements" })).rejects.toThrow("FEATURE_CRITIC_INDEPENDENCE_REQUIRED");
  output = { summary: "Feature plan critique", items: followup ? [{ id: "critique", category: "weak_verification", blocking: true, summary: "Add migration validation", taskIds: [scenario === "degraded" ? "unknown" : "TASK-001"], issueIds: [] }] : [] };
  if (scenario === "clean") {
    const planner = (await store.listArtifacts()).find(({ kind }) => kind === "feature-planner-result");
    if (!planner) throw new Error("MISSING_PLANNER_RESULT");
    const provenance = await store.artifacts.get<Record<string, unknown>>(planner.ref);
    const base = plan.tasks.length + plan.validationContract.validation.length + 3 + explored.exploration.preflight.affectedSurfaces.length;
    const bounded = runConfigSchema.parse({ ...config, workflow: { ...config.workflow, modelExecution: {
      ...config.workflow["modelExecution"] as object, maximumOutputTokens: (base + 2) * 60,
    } } });
    const critiqueCalls = async (count: number | null) => {
      const sent: string[][] = [];
      if (count !== null) {
        const items = Array.from({ length: count }, (_, index) => ({ id: "prior-" + index, category: "weak_verification", blocking: false,
          summary: "Improve validation", taskIds: ["TASK-001"], issueIds: [] }));
        await store.publish("feature-plan-revision", { ...provenance, revisionContext: { priorCritique: { summary: "Review", items }, proposedResolutions: [] } });
      }
      const harness = { outputLimited: async () => false, withinInputBudget: () => true, estimateInitialTokens: () => 1, estimateSourceTokens: () => 1,
        invoke: async (request: { messages: { content: string }[] }) => {
          const payload = JSON.parse(request.messages[1]?.content ?? "") as { reviewScope?: { recordIds: string[] } };
          sent.push(payload.reviewScope?.recordIds ?? []);
          return { summary: "Reviewed", items: [] };
        } } as unknown as ModelHarness;
      await modelFeatureCritic(store, bounded, snapshot, restarted.checkpoint, plan, { ...criticOptions, harness, revised: count !== null });
      return sent;
    };
    expect(await critiqueCalls(null)).toEqual([[]]);
    expect(await critiqueCalls(1)).toEqual([[]]);
    const partitioned = await critiqueCalls(2);
    expect(partitioned.length).toBeGreaterThan(1);
    expect(partitioned.flat()).toEqual(expect.arrayContaining(["revision-summary", "revision:prior-0", "revision:prior-1"]));
    let withSource = 0; let batches = 0; let packing = 0; let reviews = 0;
    const probeHarness = {
      outputLimited: async () => false,
      withinInputBudget: (payload: { repository: unknown[]; reviewScope?: { recordIds: string[]; kind: string } }) => {
        if (payload.repository.length) withSource++;
        const scope = payload.reviewScope;
        if (!scope) return false;
        if (scope.kind === "review") reviews++;
        else if (scope.recordIds.length > 2) packing++;
        return scope.recordIds.length <= (scope.kind === "review" ? 2 : 3);
      },
      estimateInitialTokens: () => 1, estimateSourceTokens: () => 1,
      invoke: async () => { batches++; return { summary: "Batch reviewed", items: [] }; },
    } as unknown as ModelHarness;
    await modelFeatureCritic(store, config, snapshot, restarted.checkpoint, plan, { ...criticOptions, harness: probeHarness });
    expect(reviews).toBeGreaterThan(0);
    expect(packing).toBeGreaterThan(0);
    expect(batches).toBeGreaterThan(1);
    // Only final allocations and the initial whole-plan attempt may inspect optional source.
    expect(withSource).toBeLessThanOrEqual(batches + 1);
  }
  const critique = await modelFeatureCritic(store, config, snapshot, restarted.checkpoint, plan, criticOptions);
  expect(critique.passed).toBe(!followup);
  expect(await modelFeatureCritic(new RunStore(root, "run"), config, snapshot, restarted.checkpoint, plan, criticOptions)).toEqual(critique);
  expect(calls).toBe(followup ? 12 : 10);
  const before = calls;
  const revisedPlan = structuredClone(plan);
  if (scenario !== "unchanged") revisedPlan.title = "Revised Feature plan";
  if (scenario === "traceability") revisedPlan.traceability.requirementLinks.links = [];
  if (scenario === "premise") revisedPlan.premiseReport.status = "positive";
  if (scenario === "question") revisedPlan.unresolvedQuestions = [];
  const resolution = { critiqueItemId: scenario === "unknown" ? "unknown" : "critique", resolution: "Added migration validation" };
  const revision = { plan: revisedPlan, resolutions: scenario === "missing" ? [] : scenario === "duplicate" ? [resolution, resolution] : [resolution] };
  const finalCritique = scenario === "persistent" ? output : { summary: "Checked revision and original feedback", items: [] };
  if (followup && scenario !== "degraded") responses.push(revision, scenario === "restart" ? new Error("fixture final review interrupted") : finalCritique);
  const runPlanning = () => modelFeaturePlanning(new RunStore(root, "run"), config, snapshot, restarted.checkpoint, criticOptions);
  const error = ({ missing: "REVISION_DID_NOT_RESOLVE_EVERY_BLOCKING_CRITIQUE_ITEM", unknown: "REVISION_DID_NOT_RESOLVE_EVERY_BLOCKING_CRITIQUE_ITEM", duplicate: "REVISION_DID_NOT_RESOLVE_EVERY_BLOCKING_CRITIQUE_ITEM", traceability: "FEATURE_REQUIREMENT_LINK_INVALID", premise: "FEATURE_PLAN_PREMISE_CHANGED", question: "FEATURE_REVISION_QUESTION_DROPPED" } as Record<string, string>)[scenario];
  if (error !== undefined) {
    await expect(runPlanning()).rejects.toThrow(error);
    expect(calls).toBe(before + 1);
    expect((await store.listArtifacts()).some(({ kind }) => kind === "feature-plan-revision")).toBe(false);
    return;
  }
  if (scenario === "restart") {
    await expect(runPlanning()).rejects.toThrow();
    expect(calls).toBe(before + 2);
    responses.push(finalCritique);
  }
  const planned = await runPlanning();
  const revises = followup && scenario !== "degraded";
  expect(planned.revisionCalls).toBe(revises ? 1 : 0);
  expect(planned.review.passed).toBe(scenario !== "persistent" && scenario !== "degraded");
  expect(planned.plan).toEqual(revises ? revisedPlan : plan);
  expect(calls).toBe(before + (scenario === "restart" ? 3 : revises ? 2 : 0));
  if (revises) {
    expect(requests.at(-1)).toContain("proposedResolutions");
    expect(requests.at(-1)).toContain("Add migration validation");
  }
  const completedCalls = calls;
  expect(await runPlanning()).toEqual(planned);
  expect(calls).toBe(completedCalls);
});
