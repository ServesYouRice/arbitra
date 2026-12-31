import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runConfigSchema } from "@arbitra/schemas/config.js";
import type { RequirementsContract } from "@arbitra/workflow/nodes/requirements/index.js";
import { featureReviewSchema } from "@arbitra/schemas/feature-review.js";
import { outsideFactsOutputSchema } from "../src/outside-facts.js";
import { CARRY_REFINEMENTS_RULE, CHECK_REFINEMENTS_RULE, mergeRefinements, REFINEMENTS_RULE, reviewOutputSchema, scopedRefinements } from "../src/refinements.js";
import { featureReviewConsensus, validateFeatureReview } from "../src/feature-review.js";
import { featureFixture } from "./feature-fixture.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });
async function fixture(options: Parameters<typeof featureFixture>[1] = {}) {
  const root = await mkdtemp(join(tmpdir(), "refinements-")); roots.push(root);
  return await featureFixture(root, { highRisk: true, ...options });
}
const REFINEMENTS = ["A refused login leaves the old path open", "The check names its vantage point"];

describe("what reviewers add to requirements they accept", () => {
  it("is asked of a review from protocol 1.3.0, and an earlier pin is sent the schema it was sent", () => {
    const whole = featureReviewSchema.toJSONSchema() as { properties: Record<string, unknown>; required: string[] };
    const { refinements, ...properties } = whole.properties;
    for (const version of ["1.0.0", "1.1.0", "1.2.0"]) {
      const sent = reviewOutputSchema(whole, version) as typeof whole;
      expect(JSON.stringify(sent)).toBe(JSON.stringify(outsideFactsOutputSchema({ ...whole, properties }, version)));
      expect(sent.properties).not.toHaveProperty("refinements");
    }
    const asked = reviewOutputSchema(whole, "1.3.0") as typeof whole;
    expect(asked.required).toEqual([...whole.required, "outsideFacts", "refinements"]);
    expect(asked.properties["refinements"]).toEqual(refinements);
  });

  it("is one entry when recorded twice, and goes to a part of the plan with any of its requirements", () => {
    const merged = mergeRefinements([{ mustAlsoHold: "Both keys decrypt", requirementIds: ["A"] }], undefined, [{ mustAlsoHold: "Both keys decrypt", requirementIds: ["A", "B"] }, { mustAlsoHold: "The drill is isolated", requirementIds: ["C"] }]);
    expect(merged).toEqual([{ mustAlsoHold: "Both keys decrypt", requirementIds: ["A", "B"] }, { mustAlsoHold: "The drill is isolated", requirementIds: ["C"] }]);
    expect(scopedRefinements(merged, ["B"]).map(({ mustAlsoHold }) => mustAlsoHold)).toEqual(["Both keys decrypt"]);
    expect(scopedRefinements(merged, ["D"])).toEqual([]);
  });

  it("blocks nothing and must name recorded requirements, while a vote to revise still blocks", () => {
    const requirements: RequirementsContract = { schemaVersion: 1, featureRequest: "Feature", assumptions: [{ id: "ASM", statement: "Keep compatibility", confidence: "high" }], ambiguities: [], acceptance: [{ id: "ACC", assertion: "Feature works" }], outOfScope: [], decision: { mode: "automatic", acceptedDefaults: [] } };
    const snapshot = { root: "unused", files: [{ path: "a.ts", lines: ["const version = 1;"], byteLength: 18, lineStartBytes: [0] }] };
    const review = (decision: object, refinements: object[]) => ({ summary: "Reviewed", limitations: [], decisions: ["ASM", "ACC"].map((requirementId) => ({ requirementId, disposition: "accept", reason: "Right", proposedChange: null, evidence: [], ...(requirementId === "ACC" ? decision : {}) })), refinements });
    const reviewers = (decision: object) => ["a", "b"].map((reviewerId) => ({ reviewerId, independenceGroup: reviewerId, review: validateFeatureReview(review(reviewerId === "a" ? decision : {}, [{ mustAlsoHold: "It works twice", requirementIds: ["ACC"] }]), requirements, snapshot) }));
    expect(featureReviewConsensus(requirements, snapshot, reviewers({}))).toMatchObject({ blockingRequirementIds: [], limitations: [] });
    expect(featureReviewConsensus(requirements, snapshot, reviewers({ disposition: "revise", proposedChange: "Say how" })).blockingRequirementIds).toEqual(["ACC"]);
    expect(() => validateFeatureReview(review({}, [{ mustAlsoHold: "It works twice", requirementIds: ["invented"] }]), requirements, snapshot)).toThrow("REFINEMENT_UNKNOWN_REQUIREMENT:invented");
  });

  it("goes on, and reaches the planner and the critic from both reviewers", async () => {
    const f = await fixture({ refinements: true }); const core = f.orchestrator();
    const result = await core.run(f.config);
    expect(result.state).toBe("COMPLETED");
    expect(await core.gate(result.runId)).toEqual({ gateStatus: "passed", reasons: [] });
    const sent = (stage: string) => f.calls.filter((call) => call.stage === stage);
    expect(sent("review")).toHaveLength(2);
    expect(sent("review").every(({ system }) => system.includes(REFINEMENTS_RULE))).toBe(true);
    expect(sent("exploration").some(({ system }) => system.includes(REFINEMENTS_RULE))).toBe(false);
    for (const [stage, rule] of [["planner", CARRY_REFINEMENTS_RULE], ["critic", CHECK_REFINEMENTS_RULE]] as const) {
      expect(sent(stage).length).toBeGreaterThan(0);
      for (const { system, input } of sent(stage)) {
        expect(system).toContain(rule);
        for (const text of REFINEMENTS) expect(JSON.stringify(input)).toContain(text);
      }
    }
  });

  it("reaches the revision of a plan the critic blocked, and the critic that rechecks it", async () => {
    const f = await fixture({ refinements: true, criticBlocking: true }); const core = f.orchestrator();
    await core.run(f.config);
    const [revision] = f.calls.filter(({ stage }) => stage === "revision");
    expect(revision?.system).toContain(CARRY_REFINEMENTS_RULE);
    for (const text of REFINEMENTS) expect(JSON.stringify(revision?.input)).toContain(text);
    expect(f.calls.filter(({ stage }) => stage === "critic")).toHaveLength(2);
    expect(f.calls.filter(({ stage }) => stage === "critic").every(({ system, input }) => system.includes(CHECK_REFINEMENTS_RULE) && JSON.stringify(input).includes(REFINEMENTS[0] ?? ""))).toBe(true);
  });

  it("sends a review that left a requirement out back for a repair, and goes on", async () => {
    // Observed live (December 2, 2026): a reviewer decided 24 of 25 requirements, and the run failed after the review.
    const f = await fixture({ reviewMissesOne: true }); const core = f.orchestrator();
    const execution = f.config.workflow["modelExecution"] as Record<string, unknown>;
    const result = await core.run(runConfigSchema.parse({ ...f.config, workflow: { ...f.config.workflow, modelExecution: { ...execution, maximumOutputRepairs: 1 } } }));
    const events = []; for await (const event of core.events(result.runId)) events.push(event);
    expect(result.state, JSON.stringify(events.slice(-3))).toBe("COMPLETED");
    const reviews = f.calls.filter(({ stage, url }) => stage === "review" && url.includes("anthropic.fixture"));
    expect(reviews).toHaveLength(2);
    expect(reviews[1]?.system).toContain("FEATURE_REVIEW_REQUIREMENT_COVERAGE: decide each requirement asked about exactly once; not decided: ");
  });

  it("is not asked of a run that selects 1.2.0, whose prompts name none", async () => {
    const f = await fixture(); const core = f.orchestrator();
    const result = await core.run(runConfigSchema.parse({ ...f.config, protocols: { "feature-review": "1.2.0" } }));
    expect(result.state).toBe("COMPLETED");
    expect(f.calls.some(({ system }) => /refinement/iu.test(system))).toBe(false);
  });
});

it("shows every critic batch the nonblocking question that records a refinement conflict", async () => {
  const f = await fixture({ refinements: true });
  const question = "TASK-001: keeping the old login path open conflicts with the approved default. Which should change?";
  f.plan.unresolvedQuestions.push({ id: "login", question, blocking: false, blastRadius: "low" });
  const critic = f.config.models["critic"];
  if (!critic) throw new Error("FIXTURE_PROFILE_ABSENT");
  const config = runConfigSchema.parse({ ...f.config, models: { ...f.config.models, critic: { ...critic, limits: { ...critic.limits, maxOutputTokens: 300 } } } });
  const core = f.orchestrator();
  const result = await core.run(config);
  expect(result.state).toBe("COMPLETED");
  const batches = f.calls.filter(call => call.stage === "critic");
  expect(batches.length).toBeGreaterThan(1);
  for (const { input } of batches) {
    expect(JSON.stringify(input)).toContain(REFINEMENTS[0]);
    expect(JSON.stringify(input)).toContain(question);
  }
  expect(await core.gate(result.runId)).toEqual({ gateStatus: "passed", reasons: [] });
});

it("asks the critic to distinguish documented conflicts from missing refinements", async () => {
  const f = await fixture({ refinements: true });
  await f.orchestrator().run(f.config);
  const prompt = f.calls.find(call => call.stage === "critic")?.system;
  expect(prompt).toContain("approved requirement, an approved default or another refinement");
  expect(prompt).toContain("nonblocking open question");
  expect(prompt).toContain("not a defect");
  expect(prompt).toContain("missing or does not name the conflict");
  expect(prompt).toContain("judge whether the omission blocks");
});
