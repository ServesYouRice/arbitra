import { describe, expect, it } from "vitest";
import type { ModelActivityTraceRecord } from "@arbitra/persistence/trace.js";
import { planEvidence } from "../src/plan-evidence.js";
import { issueVerdict } from "../src/short-summary.js";
import { canonicaliseIssues, type CanonicalIssueSet } from "@arbitra/workflow/nodes/canonical-issues.js";
import { confirmedYield } from "../src/confirmed-yield.js";

type Issue = CanonicalIssueSet["issues"][number];
const issue = (candidateId: string, sourceFindingIds: string[], disposition: Issue["disposition"], verificationOutcome: Issue["verificationOutcome"], severity: Issue["severity"] = "medium"): Issue => ({
  candidateId, claim: { trust: "untrusted_data", title: candidateId, description: candidateId }, severity, blocker: false, disposition, consensusClaim: null,
  supportCount: 1, reviewDenominator: 3, dissent: [], counterEvidence: [], sourceFindingIds, verificationOutcome, coverage: { reviewedBy: [], missingReviewers: [] }, singleSource: false,
});
const set = (issues: Issue[]) => ({ issues }) as unknown as CanonicalIssueSet;
const trace = (nodeId: string, inputTokens: number, outputTokens: number) => ({ nodeId, tokenUsage: { inputTokens, outputTokens } }) as unknown as ModelActivityTraceRecord;
const models = { "auditor-a": { modelId: "claude-opus-5-5" }, "auditor-b": { modelId: "gpt-6.1-sol" }, "auditor-c": { modelId: "gemini-3.8-flash-high" } };

describe("what a run confirmed against the source", () => {
  it("counts a single-auditor rejection exactly once in yield, evidence and verdict", () => {
    const candidateId = "C-1";
    const canonical = canonicaliseIssues({
      candidates: { [candidateId]: { candidateId, claim: { title: "Missing guard", description: "A guard may be missing." },
        sourceFindingIds: ["auditor-a/scope-1/x"], severity: "high", blocker: false, counterEvidence: [] } },
      consensus: { auditorCount: 1, candidates: [{ candidateId, outcome: "single_source", reviewDenominator: 1, supportCount: 1, dissent: [],
        coverage: { reviewedBy: ["auditor-a"], missingReviewers: [] }, reason: "One auditor" }] },
    }, [{ candidateId, outcome: "REJECTED", reason: "Guard present" }],
    { securityCoverage: { degraded: false, reason: null }, suppressionCandidates: [], unexaminedSurfaces: [], limitations: [] });
    const counts = { confirmed: 0, rejected: 1, unsettled: 0, notChecked: 0 };
    expect.soft(confirmedYield(canonical, models, [])).toMatchObject(counts);
    expect.soft(planEvidence({ executor: "models" }, canonical, 0).issues).toMatchObject(counts);
    expect(canonical.issues.map(issueVerdict)).toEqual(["rejected"]);
  });

  it("counts only verifier-confirmed issues as confirmed and prices them in recorded tokens", () => {
    const result = confirmedYield(set([
      issue("i1", ["auditor-a/scope-1/x", "auditor-b/scope-2/y"], "accepted", "CONFIRMED", "high"),
      issue("i2", ["auditor-a/scope-1/z"], "accepted", "CONFIRMED"),
      issue("i3", ["auditor-c/window-1/w"], "rejected", "REJECTED"),
      issue("i4", ["auditor-b/scope-2/v"], "needs_verification", "STILL_NEEDS_VERIFICATION"),
      issue("i5", ["auditor-c/window-1/u"], "accepted", null, "low"),
      issue("i6", ["auditor-c/window-1/t"], "needs_verification", null, "low"),
    ]), models, [trace("auditor-a", 900, 100), trace("verification", 2_000, 1_000)]);
    expect(result).toMatchObject({ candidates: 6, confirmed: 2, confirmedBySeverity: { high: 1, medium: 1 }, rejected: 1, unsettled: 1, acceptedUnchecked: 1, notChecked: 1, tokens: 4_000, tokensPerConfirmed: 2_000 });
  });

  it("credits each auditor with its discovery findings, not with what it added after reading the others", () => {
    const result = confirmedYield(set([
      issue("i1", ["auditor-a/scope-1/x", "auditor-b/review-1/scope-2/op-1/evidence"], "accepted", "CONFIRMED"),
      issue("i2", ["auditor-a/scope-1/y", "auditor-c/window-1/y"], "accepted", "CONFIRMED"),
      issue("i3", ["auditor-b/review-1/op-2/evidence"], "accepted", "CONFIRMED"),
      issue("i4", ["auditor-c/window-1/z"], "rejected", "REJECTED"),
    ]), models, [trace("auditor-c", 500, 500), { nodeId: "auditor-c", tokenUsage: null } as unknown as ModelActivityTraceRecord]);
    expect(result).toMatchObject({ tokens: 1_000, callsWithoutTokens: 1 });
    expect(result.auditors).toEqual([
      { auditorId: "auditor-a", modelId: "claude-opus-5-5", findings: 2, confirmed: 2, confirmedAlone: 1, discoveryTokens: null, discoveryCallsWithoutTokens: 0 },
      { auditorId: "auditor-b", modelId: "gpt-6.1-sol", findings: 0, confirmed: 0, confirmedAlone: 0, discoveryTokens: null, discoveryCallsWithoutTokens: 0 },
      { auditorId: "auditor-c", modelId: "gemini-3.8-flash-high", findings: 2, confirmed: 1, confirmedAlone: 0, discoveryTokens: 1_000, discoveryCallsWithoutTokens: 1 },
    ]);
  });

  it("estimates what the auditors missed from their own discovery of the confirmed issues, and nothing else", () => {
    const many = (count: number, name: string, sources: string[], outcome: Issue["verificationOutcome"] = "CONFIRMED", disposition: Issue["disposition"] = "accepted") => Array.from({ length: count }, (_, index) => issue(`${name}-${index}`, sources, disposition, outcome));
    const found = [...many(20, "a", ["auditor-a/scope-1/x"]), ...many(8, "b", ["auditor-b/scope-2/y"]), ...many(9, "ab", ["auditor-a/scope-1/x", "auditor-b/scope-2/y"])];
    expect(confirmedYield(set(found), models, []).missed).toEqual({ status: "estimated", missed: 16, shared: 9 });
    // A reviewer's own addition and a variant are issues the auditors missed; a rejected or unchecked issue is none.
    expect(confirmedYield(set([...found, ...many(2, "review", ["auditor-b/review-1/op-2/evidence"]), ...many(3, "variant", ["variant-search/batch-1/z"]),
      ...many(30, "rejected", ["auditor-b/scope-2/y"], "REJECTED", "rejected"), ...many(30, "low", ["auditor-b/scope-2/y"], null)]), models, []).missed).toEqual({ status: "estimated", missed: 11, shared: 9 });
    // Scripted detectors each look for other things, so how far they overlap says nothing.
    expect(confirmedYield(set(found), {}, []).missed).toBeNull();
  });

  it("reports no price when nothing was confirmed or no usage was recorded", () => {
    expect(confirmedYield(set([issue("i1", ["auditor-a/scope-1/x"], "rejected", "REJECTED")]), models, [trace("auditor-a", 10, 10)]).tokensPerConfirmed).toBeNull();
    expect(confirmedYield(set([issue("i1", ["auditor-a/scope-1/x"], "accepted", "CONFIRMED")]), models, []).tokens).toBeNull();
  });
});
