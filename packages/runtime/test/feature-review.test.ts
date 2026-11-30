import { describe, expect, it } from "vitest";
import { featureReviewConsensus, validateFeatureReview, reviewFeatureRounds } from "../src/feature-review.js";
import type { FeatureReview } from "@arbitra/schemas/feature-review.js";
import type { RequirementsContract } from "@arbitra/workflow/nodes/requirements/index.js";

const requirements: RequirementsContract = { schemaVersion: 1, featureRequest: "Feature", assumptions: [{ id: "ASM", statement: "Keep compatibility", confidence: "high" }], ambiguities: [], acceptance: [{ id: "ACC", assertion: "Feature works" }], outOfScope: [], decision: { mode: "automatic", acceptedDefaults: [] } };
const snapshot = { root: "unused", files: [{ path: "a.ts", lines: ["const version = 1;"], byteLength: 18, lineStartBytes: [0] }] };
const review = (): FeatureReview => ({ summary: "Reviewed", decisions: ["ASM", "ACC"].map((requirementId) => ({ requirementId, disposition: "accept", reason: "Consistent with request", proposedChange: null, evidence: [{ path: "a.ts", startLine: 1, endLine: 1, text: "const version = 1;" }] })), limitations: [], documentedBehaviourConflicts: [] });
const reviewer = (id: string, result = review()) => ({ reviewerId: id, independenceGroup: id, review: result });

describe("Feature requirements review consensus", () => {
  it("reconsiders disagreement using peer reviews without own votes or author metadata", async () => {
    const persisted: number[] = []; let calls = 0;
    const result = await reviewFeatureRounds(requirements, snapshot, [reviewer("a"), reviewer("b")], 3, {
      async review({ reviewerId, round, peerReviews }) {
        calls += 1;
        if (round === 1) expect(peerReviews).toEqual([]);
        else {
          expect(peerReviews).toHaveLength(1);
          expect(peerReviews[0]?.summary).toBe(reviewerId === "a" ? "from b" : "from a");
          expect(peerReviews[0]).not.toHaveProperty("reviewerId");
        }
        const value = review(); value.summary = `from ${reviewerId}`;
        if (round === 1 && reviewerId === "b") value.decisions = value.decisions.map((decision) => ({ ...decision, disposition: "uncertain" }));
        return value;
      },
      async persist(round) { persisted.push(round); },
    });
    expect(calls).toBe(4); expect(persisted).toEqual([1, 2]); expect(result.blockingRequirementIds).toEqual([]);
  });

  it("stops at the round bound without promoting unresolved requirements", async () => {
    let calls = 0;
    const result = await reviewFeatureRounds(requirements, snapshot, [reviewer("a"), reviewer("b")], 2, {
      async review() { calls += 1; const value = review(); value.decisions = value.decisions.map((decision) => ({ ...decision, disposition: "uncertain" })); return value; },
      async persist() {},
    });
    expect(calls).toBe(4); expect(result.blockingRequirementIds).toEqual(["ASM", "ACC"]);
    await expect(reviewFeatureRounds(requirements, snapshot, [reviewer("a"), reviewer("b")], 4, { async review() { throw new Error("UNEXPECTED_CALL"); }, async persist() {} })).rejects.toThrow("INVALID_FEATURE_REVIEW_ROUND_LIMIT");
  });
  it("accepts complete independent agreement and preserves vote provenance", () => {
    const result = featureReviewConsensus(requirements, snapshot, [reviewer("a"), reviewer("b")]);
    expect(result.blockingRequirementIds).toEqual([]);
    expect(result.decisions[0]?.votes.map(({ reviewerId }) => reviewerId)).toEqual(["a", "b"]);
  });
  it("keeps mixed opinions and differing revision proposals unresolved", () => {
    const revised = review(); revised.decisions = revised.decisions.map((decision) => ({ ...decision, disposition: "revise", proposedChange: "Add migration validation" }));
    expect(featureReviewConsensus(requirements, snapshot, [reviewer("a"), reviewer("b", revised)]).blockingRequirementIds).toEqual(["ASM", "ACC"]);
    expect(featureReviewConsensus(requirements, snapshot, [reviewer("a", revised), reviewer("b", revised)]).decisions.every(({ disposition }) => disposition === "revision_required")).toBe(true);
    const different = { ...revised, decisions: revised.decisions.map((decision) => ({ ...decision, proposedChange: "Remove migration" })) };
    expect(featureReviewConsensus(requirements, snapshot, [reviewer("a", revised), reviewer("b", different)]).decisions.every(({ disposition }) => disposition === "unresolved")).toBe(true);
    expect(requirements.decision.acceptedDefaults).toEqual([]);
  });
  it("rejects missing, duplicate or invented decisions and forged evidence", () => {
    for (const decisions of [review().decisions.slice(0, 1), [...review().decisions, ...review().decisions], review().decisions.map((decision) => ({ ...decision, requirementId: "invented" }))]) {
      expect(() => validateFeatureReview({ ...review(), decisions }, requirements, snapshot)).toThrow();
    }
    expect(() => validateFeatureReview({ ...review(), decisions: review().decisions.map((decision) => ({ ...decision, evidence: [{ path: "a.ts", startLine: 1, endLine: 1, text: "forged" }] })) }, requirements, snapshot)).toThrow("FEATURE_REVIEW_UNGROUNDED_EVIDENCE");
  });
  it("never accepts a requirement that a reviewer or the exploration names in a documented-behaviour conflict", () => {
    const conflict = { requirementIds: ["ACC"], contractPosition: "adopts_code" as const, documentation: { path: null, startLine: null, endLine: null, text: "Feature" }, code: { path: "a.ts", startLine: 1, endLine: 1, text: "const version = 1;" }, explanation: "The request contradicts the code." };
    const flagged = { ...review(), documentedBehaviourConflicts: [conflict] };
    const result = featureReviewConsensus(requirements, snapshot, [reviewer("a", flagged), reviewer("b")]);
    expect(result.blockingRequirementIds).toEqual(["ACC"]);
    expect(result.decisions.find(({ requirementId }) => requirementId === "ACC")).toMatchObject({ disposition: "unresolved", documentedBehaviourConflicts: [{ reportedBy: "a" }] });
    expect(featureReviewConsensus(requirements, snapshot, [reviewer("a"), reviewer("b")], [conflict]).blockingRequirementIds).toEqual(["ACC"]);
    expect(() => validateFeatureReview({ ...flagged, documentedBehaviourConflicts: [{ ...conflict, code: { ...conflict.code, text: "const version = 2;" } }] }, requirements, snapshot)).toThrow("DOCUMENTED_BEHAVIOUR_CONFLICT_UNGROUNDED");
    // A requirement that follows the documentation leaves the fix to the implementation (observed live).
    const follows = { ...conflict, contractPosition: "follows_documentation" as const };
    expect(featureReviewConsensus(requirements, snapshot, [reviewer("a", { ...review(), documentedBehaviourConflicts: [follows] }), reviewer("b")], [follows]).blockingRequirementIds).toEqual([]);
    expect(featureReviewConsensus(requirements, snapshot, [reviewer("a"), reviewer("b")], [{ ...conflict, contractPosition: "undecided" }]).blockingRequirementIds).toEqual(["ACC"]);
  });
  it("accepts evidence quoting the request with a null path and names repeated decisions for a repair", () => {
    // Observed live: reviewers quoted the request this way and a line-only schema refused every repair.
    const fromRequest = { path: null, startLine: null, endLine: null, text: "Feature" };
    expect(validateFeatureReview({ ...review(), decisions: review().decisions.map((decision) => ({ ...decision, evidence: [fromRequest] })) }, requirements, snapshot).decisions[0]?.evidence).toEqual([fromRequest]);
    expect(() => validateFeatureReview({ ...review(), decisions: review().decisions.map((decision) => ({ ...decision, evidence: [{ ...fromRequest, text: "Another feature" }] })) }, requirements, snapshot)).toThrow("FEATURE_REVIEW_UNGROUNDED_EVIDENCE: evidence for ASM has a null path");
    expect(() => validateFeatureReview({ ...review(), decisions: [...review().decisions, ...review().decisions.slice(1)] }, requirements, snapshot)).toThrow("decided more than once: ACC");
  });

  it("blocks on a limitation but not on an outside fact, which must name recorded requirements", () => {
    const facts = { ...review(), outsideFacts: [{ toVerify: "The provider's current price", requirementIds: ["ACC"] }] };
    expect(featureReviewConsensus(requirements, snapshot, [reviewer("a", facts), reviewer("b")])).toMatchObject({ blockingRequirementIds: [], limitations: [] });
    expect(featureReviewConsensus(requirements, snapshot, [reviewer("a", { ...facts, limitations: ["b.ts was not read"] }), reviewer("b")]).limitations).toEqual([{ reviewerId: "a", limitation: "b.ts was not read" }]);
    expect(() => validateFeatureReview({ ...facts, outsideFacts: [{ toVerify: "Price", requirementIds: ["invented"] }] }, requirements, snapshot)).toThrow("OUTSIDE_FACT_UNKNOWN_REQUIREMENT:invented");
  });

  it("rejects a single reviewer or duplicated independence groups", () => {
    expect(() => featureReviewConsensus(requirements, snapshot, [reviewer("a")])).toThrow("FEATURE_REVIEW_INDEPENDENCE_REQUIRED");
    expect(() => featureReviewConsensus(requirements, snapshot, [reviewer("a"), { ...reviewer("b"), independenceGroup: "a" }])).toThrow("FEATURE_REVIEW_INDEPENDENCE_REQUIRED");
  });
});
