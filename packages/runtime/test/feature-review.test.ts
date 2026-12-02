import { describe, expect, it } from "vitest";
import { checkReviewCoverage, featureReviewConsensus, groundFeatureReview, validateFeatureReview, reviewFeatureRounds } from "../src/feature-review.js";
import type { FeatureReview } from "@arbitra/schemas/feature-review.js";
import type { RequirementsContract } from "@arbitra/workflow/nodes/requirements/index.js";

const requirements: RequirementsContract = { schemaVersion: 1, featureRequest: "Feature", assumptions: [{ id: "ASM", statement: "Keep compatibility", confidence: "high" }], ambiguities: [], acceptance: [{ id: "ACC", assertion: "Feature works" }], outOfScope: [], decision: { mode: "automatic", acceptedDefaults: [] } };
const snapshot = { root: "unused", files: [{ path: "a.ts", lines: ["const version = 1;"], byteLength: 18, lineStartBytes: [0] }] };
const review = (): FeatureReview => ({ summary: "Reviewed", decisions: ["ASM", "ACC"].map((requirementId) => ({ requirementId, disposition: "accept", reason: "Consistent with request", proposedChange: null, evidence: [{ path: "a.ts", startLine: 1, endLine: 1, text: "const version = 1;" }] })), limitations: [], documentedBehaviourConflicts: [] });
const validateFeatureReviewShape = (value: unknown) => groundFeatureReview(value, requirements, snapshot);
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

  it("takes an exact excerpt of lines as the whole lines it is on, wherever its file holds it", () => {
    // Observed live: a quotation that stopped inside its last line refused a whole review, and its repair sent it all again.
    const lines = ["# Holds the public certificate and nothing else.", "# NEVER put a private key here. The key stays in the", "# manager and the offline copy, next to the age key. The cluster never needs it.", ...Array.from({ length: 20 }, (_, index) => `value-${index}: repeated text`), "repeated text of one line", "    indented: statement"];
    const long = { root: "unused", files: [...snapshot.files, { path: "b.yaml", lines, byteLength: 1, lineStartBytes: [0] }] };
    const evidence = (startLine: number, endLine: number, text: string) => ({ ...review(), decisions: review().decisions.map((decision) => ({ ...decision, evidence: [{ path: "b.yaml", startLine, endLine, text }] })) });
    const quoted = (startLine: number, endLine: number, text: string) => validateFeatureReview(evidence(startLine, endLine, text), requirements, long).decisions[0]?.evidence[0];
    const whole = { path: "b.yaml", startLine: 2, endLine: 3, text: lines.slice(1, 3).join("\n") };
    const cut = "# NEVER put a private key here. The key stays in the\n# manager and the offline copy, next to the age key.";
    expect(quoted(2, 3, cut)).toEqual(whole);
    expect(quoted(40, 41, cut)).toEqual(whole);
    // What it grounds is whole lines, so it grounds again unchanged.
    expect(quoted(whole.startLine, whole.endLine, whole.text)).toEqual(whole);
    expect(quoted(1, 1, "indented: statement")).toEqual({ path: "b.yaml", startLine: 25, endLine: 25, text: "    indented: statement" });
    // Invented, reworded, too short to say which line, or in several places with none or several near: refused as before.
    for (const [start, text] of [[2, "# NEVER put a secret key here. The key stays in the"], [1, "Holds  the public certificate"], [1, "# Holds"], [1, ": repeated text\nvalue-"], [60, ": repeated text\nvalue-"], [12, ": repeated text\nvalue-"]] as const)
      expect(() => quoted(start, start, text)).toThrow("FEATURE_REVIEW_UNGROUNDED_EVIDENCE");
  });

  it("finds a quotation that names its file and no lines, when the file holds it once", () => {
    // Observed live: a reviewer told not to search for line numbers left them null, and the schema refused its whole review.
    const lines = ["short", ...Array.from({ length: 20 }, (_, index) => `value-${index}: repeated text`), "only line of its kind", "    indented: statement", "  key: \"[REDACTED:assigned_secret]\""];
    const long = { root: "unused", files: [...snapshot.files, { path: "b.yaml", lines, byteLength: 1, lineStartBytes: [0] }] };
    const quoted = (evidence: object) => validateFeatureReview({ ...review(), decisions: review().decisions.map((decision) => ({ ...decision, evidence: [{ path: "b.yaml", startLine: null, endLine: null, text: "only line of its kind", ...evidence }] })) }, requirements, long).decisions[0]?.evidence[0];
    const found = { path: "b.yaml", startLine: 22, endLine: 22, text: "only line of its kind" };
    expect(quoted({})).toEqual(found);
    // What it grounds has its lines, so it grounds again unchanged.
    expect(quoted(found)).toEqual(found);
    expect(quoted({ text: "indented: statement" })).toEqual({ path: "b.yaml", startLine: 23, endLine: 23, text: "    indented: statement" });
    expect(quoted({ text: "only line of its kind\n    indented: statement" })).toMatchObject({ startLine: 22, endLine: 23 });
    // In several places, too short to say which, invented, or of a file not in the snapshot: refused, and the repair is told.
    for (const evidence of [{ text: ": repeated text" }, { text: "short" }, { text: "an invented line of text" }, { path: "c.yaml" }]) expect(() => quoted(evidence)).toThrow("text that is in the file once when its lines are null");
    // Half a location is none, with a file or without.
    for (const evidence of [{ startLine: 22 }, { endLine: 22 }, { path: null, startLine: 22, endLine: 22 }]) expect(() => quoted(evidence)).toThrow("with startLine and endLine or both null");
  });

  it("finds the quotations of a conflict in a review as it finds evidence", () => {
    const lines = ["// Sessions end at their expiry.", ...Array.from({ length: 20 }, (_, index) => `const value${index} = ${index};`), "return now > session.expiresAt;"];
    const long = { root: "unused", files: [...snapshot.files, { path: "b.ts", lines, byteLength: 1, lineStartBytes: [0] }] };
    const conflict = { requirementIds: ["ACC"], contractPosition: "follows_documentation" as const, documentation: { path: "b.ts", startLine: null, endLine: null, text: "Sessions end at their expiry." }, code: { path: "b.ts", startLine: 3, endLine: 3, text: "return now > session.expiresAt;" }, explanation: "The code ends them later." };
    const [grounded] = validateFeatureReview({ ...review(), documentedBehaviourConflicts: [conflict] }, requirements, long).documentedBehaviourConflicts;
    expect(grounded).toMatchObject({ documentation: { startLine: 1, endLine: 1 }, code: { startLine: 22, endLine: 22, text: "return now > session.expiresAt;" } });
    expect(() => validateFeatureReview({ ...review(), documentedBehaviourConflicts: [{ ...conflict, code: { ...conflict.code, text: "return now >= session.expiresAt;" } }] }, requirements, long)).toThrow("DOCUMENTED_BEHAVIOUR_CONFLICT_UNGROUNDED");
  });

  it("names what a review left out or invented, for its repair", () => {
    const decided = (ids: string[]) => ({ ...review(), decisions: review().decisions.filter(({ requirementId }) => ids.includes(requirementId)) });
    expect(() => checkReviewCoverage(validateFeatureReviewShape(decided(["ASM"])), ["ASM", "ACC"])).toThrow("FEATURE_REVIEW_REQUIREMENT_COVERAGE: decide each requirement asked about exactly once; not decided: ACC");
    expect(() => checkReviewCoverage(validateFeatureReviewShape(review()), ["ASM"])).toThrow("not asked about: ACC");
    expect(() => checkReviewCoverage(validateFeatureReviewShape(review()), ["ASM", "ACC"])).not.toThrow();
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
