type Severity = "critical" | "high" | "medium" | "low" | "informational";
type ConsensusOutcome = "accepted" | "rejected" | "needs_verification" | "non_consensus" | "single_source";
/** `verified_single_source`: with one auditor, an issue its targeted verification CONFIRMED. It is planned,
 * but no second auditor checked it (observed live: single-auditor plans otherwise addressed nothing). */
export type CanonicalDisposition = ConsensusOutcome | "verified_single_source";
export const PLANNABLE_DISPOSITIONS: readonly CanonicalDisposition[] = Object.freeze(["accepted", "verified_single_source"]);
export const SINGLE_SOURCE_PLANNED_LIMITATION = "single_source_issues_planned_on_targeted_verification_without_second_auditor";
export function isPlannable(issue: { readonly disposition: string }): boolean { return (PLANNABLE_DISPOSITIONS as readonly string[]).includes(issue.disposition); }
type VerificationOutcome = "CONFIRMED" | "REJECTED" | "STILL_NEEDS_VERIFICATION";
interface Evidence { readonly id: string; readonly text: string; readonly locationIds: readonly string[] }
interface Vote { readonly authorId: string; readonly disposition: "accept" | "reject" | "needs_verification"; readonly citedEvidenceIds: readonly string[]; readonly reason: string }
interface BoardCandidate { readonly candidateId: string; readonly claim: { readonly title: string; readonly description: string }; readonly sourceFindingIds: readonly string[]; readonly severity: Severity; readonly blocker: boolean; readonly counterEvidence: readonly Evidence[]; readonly remediationSupplements?: readonly string[]; readonly verificationSupplements?: readonly string[]; readonly variantOf?: string }
interface CandidateConsensus { readonly candidateId: string; readonly outcome: ConsensusOutcome; readonly supportCount: number; readonly reviewDenominator: number; readonly dissent: readonly Vote[]; readonly coverage: { readonly reviewedBy: readonly string[]; readonly missingReviewers: readonly string[] }; readonly reason: string }
export interface CanonicalisationBoard { readonly candidates: Readonly<Record<string, BoardCandidate>>; readonly consensus: { readonly auditorCount: number; readonly candidates: readonly CandidateConsensus[] } }
/** `claim` and `sourceFindingIds`, when given, replace the candidate's: a rejected merge whose findings were then
 * checked one place at a time stands for the findings that were confirmed, under their own title. `reason` is the
 * verifier's sentence on its outcome; it becomes the issue's `verificationReason`. */
export interface CanonicalVerification { readonly candidateId: string; readonly outcome: VerificationOutcome; readonly reason?: string; readonly claim?: { readonly title: string; readonly description: string }; readonly sourceFindingIds?: readonly string[] }
export interface CanonicalCoverage {
  readonly securityCoverage: { readonly degraded: boolean; readonly reason: string | null; readonly requiredAction?: string };
  readonly suppressionCandidates: readonly unknown[];
  readonly unexaminedSurfaces: readonly unknown[];
  readonly limitations: readonly string[];
}
export interface CanonicalIssue {
  readonly candidateId: string; readonly claim: { readonly trust: "untrusted_data"; readonly title: string; readonly description: string };
  readonly severity: Severity; readonly blocker: boolean; readonly disposition: CanonicalDisposition; readonly consensusClaim: string | null;
  readonly supportCount: number; readonly reviewDenominator: number; readonly dissent: readonly Vote[]; readonly counterEvidence: readonly Evidence[];
  readonly remediationSupplements?: readonly string[]; readonly verificationSupplements?: readonly string[];
  readonly sourceFindingIds: readonly string[]; readonly verificationOutcome: VerificationOutcome | null;
  /** Why the verifier answered as it did. Absent when it gave no reason, and in issue sets written before it was asked for one. */
  readonly verificationReason?: string;
  readonly coverage: { readonly reviewedBy: readonly string[]; readonly missingReviewers: readonly string[] }; readonly singleSource: boolean;
  /** The confirmed issue this one repeats elsewhere in the repository, when the variant search proposed it. */
  readonly variantOf?: string;
}
export interface CanonicalIssueSet {
  readonly schemaVersion: 1; readonly issues: readonly CanonicalIssue[]; readonly minorityFindingIds: readonly string[];
  readonly coverage: { readonly complete: boolean; readonly securityCoverage: CanonicalCoverage["securityCoverage"]; readonly suppressionCandidates: readonly unknown[]; readonly unexaminedSurfaces: readonly unknown[] };
  readonly limitations: readonly string[];
  readonly summary: { readonly auditorCount: number; readonly sourceFindingCount: number; readonly acceptedCount: number; readonly rejectedCount: number; readonly unresolvedCount: number; readonly singleSourceCount: number };
}

export function canonicaliseIssues(board: CanonicalisationBoard, verification: readonly CanonicalVerification[], coverage: CanonicalCoverage): CanonicalIssueSet {
  if (!Number.isSafeInteger(board.consensus.auditorCount) || board.consensus.auditorCount < 1) throw new Error("INVALID_CANONICAL_AUDITOR_COUNT");
  const consensusById = uniqueById(board.consensus.candidates, "DUPLICATE_CANONICAL_CONSENSUS");
  const verificationById = uniqueById(verification, "DUPLICATE_CANONICAL_VERIFICATION");
  for (const [id, candidate] of Object.entries(board.candidates)) if (id !== candidate.candidateId) throw new Error(`CANONICAL_CANDIDATE_ID_MISMATCH:${id}`);
  for (const id of consensusById.keys()) if (!Object.hasOwn(board.candidates, id)) throw new Error(`ORPHAN_CANONICAL_CONSENSUS:${id}`);
  const singleSource = board.consensus.auditorCount === 1;
  const issues = Object.values(board.candidates).sort((a, b) => a.candidateId < b.candidateId ? -1 : a.candidateId > b.candidateId ? 1 : 0).map((candidate): CanonicalIssue => {
    if (candidate.sourceFindingIds.length === 0) throw new Error(`CANONICAL_ISSUE_REQUIRES_SOURCE_FINDING:${candidate.candidateId}`);
    const consensus = consensusById.get(candidate.candidateId); if (consensus === undefined) throw new Error(`MISSING_CANONICAL_CONSENSUS:${candidate.candidateId}`);
    if (consensus.reviewDenominator !== board.consensus.auditorCount) throw new Error(`CANONICAL_REVIEW_DENOMINATOR_MISMATCH:${candidate.candidateId}`);
    const verification = verificationById.get(candidate.candidateId);
    const verified = verification?.outcome ?? null;
    const claim = verification?.claim ?? candidate.claim;
    if (verification?.sourceFindingIds !== undefined && (verification.sourceFindingIds.length === 0 || verification.sourceFindingIds.some((id) => !candidate.sourceFindingIds.includes(id)))) throw new Error(`CANONICAL_VERIFIED_FINDINGS_OUTSIDE_CANDIDATE:${candidate.candidateId}`);
    const disposition: CanonicalDisposition = verified === "REJECTED" ? "rejected"
      : singleSource ? (verified === "CONFIRMED" ? "verified_single_source" : "single_source")
      : verified === "CONFIRMED" ? "accepted" : verified === "STILL_NEEDS_VERIFICATION" ? "needs_verification" : consensus.outcome;
    return Object.freeze({
      candidateId: candidate.candidateId,
      claim: Object.freeze({ trust: "untrusted_data" as const, title: claim.title, description: claim.description }),
      severity: candidate.severity,
      blocker: candidate.blocker,
      disposition,
      consensusClaim: singleSource ? null : consensus.reason,
      supportCount: consensus.supportCount,
      reviewDenominator: consensus.reviewDenominator,
      dissent: Object.freeze(consensus.dissent.map((vote) => Object.freeze({ ...vote, citedEvidenceIds: Object.freeze([...vote.citedEvidenceIds]) }))),
      counterEvidence: Object.freeze(candidate.counterEvidence.map((evidence) => Object.freeze({ ...evidence, locationIds: Object.freeze([...evidence.locationIds]) }))),
      ...(candidate.remediationSupplements === undefined ? {} : { remediationSupplements: Object.freeze([...candidate.remediationSupplements]) }),
      ...(candidate.verificationSupplements === undefined ? {} : { verificationSupplements: Object.freeze([...candidate.verificationSupplements]) }),
      sourceFindingIds: Object.freeze([...new Set(verification?.sourceFindingIds ?? candidate.sourceFindingIds)].sort()),
      verificationOutcome: verified,
      ...(verification?.reason === undefined ? {} : { verificationReason: verification.reason }),
      coverage: Object.freeze({ reviewedBy: Object.freeze([...consensus.coverage.reviewedBy].sort()), missingReviewers: Object.freeze([...consensus.coverage.missingReviewers].sort()) }),
      singleSource,
      ...(candidate.variantOf === undefined ? {} : { variantOf: candidate.variantOf }),
    });
  });
  for (const id of verificationById.keys()) if (!Object.hasOwn(board.candidates, id)) throw new Error(`ORPHAN_CANONICAL_VERIFICATION:${id}`);
  const incompleteReview = issues.some((issue) => issue.coverage.missingReviewers.length > 0);
  const complete = !coverage.securityCoverage.degraded && coverage.suppressionCandidates.length === 0 && coverage.unexaminedSurfaces.length === 0 && !incompleteReview;
  const limitations = [...new Set([
    ...coverage.limitations,
    ...(coverage.securityCoverage.degraded ? [`security_coverage_degraded:${coverage.securityCoverage.reason ?? "unspecified"}`] : []),
    ...(coverage.suppressionCandidates.length > 0 ? [`suppression_candidates:${coverage.suppressionCandidates.length}`] : []),
    ...(coverage.unexaminedSurfaces.length > 0 ? [`unexamined_surfaces:${coverage.unexaminedSurfaces.length}`] : []),
    ...(incompleteReview ? ["incomplete_peer_review_coverage"] : []),
    ...singleSourcePlanned(issues),
  ])].sort();
  return Object.freeze({
    schemaVersion: 1,
    issues: Object.freeze(issues),
    minorityFindingIds: Object.freeze(minorityOf(issues)),
    coverage: Object.freeze({ complete, securityCoverage: Object.freeze({ ...coverage.securityCoverage }), suppressionCandidates: Object.freeze([...coverage.suppressionCandidates]), unexaminedSurfaces: Object.freeze([...coverage.unexaminedSurfaces]) }),
    limitations: Object.freeze(limitations),
    summary: summaryOf(issues, board.consensus.auditorCount),
  });
}

/**
 * The set with more issues after it, such as the variants the search proposed and verification confirmed. The set's
 * coverage retains existing gaps and includes any new ones. Its counts, its retained minority and the limitation that counts planned single-source
 * issues are taken again over every issue, and `limitations` are added to its own.
 */
export function withAddedIssues(set: CanonicalIssueSet, added: readonly CanonicalIssue[], limitations: readonly string[], addedSurfaces: readonly unknown[] = []): CanonicalIssueSet {
  const known = new Set(set.issues.map(({ candidateId }) => candidateId));
  for (const { candidateId } of added) { if (known.has(candidateId)) throw new Error(`DUPLICATE_CANONICAL_ISSUE:${candidateId}`); known.add(candidateId); }
  const issues = [...set.issues, ...added];
  const coverage = addedSurfaces.length === 0 ? set.coverage : Object.freeze({ ...set.coverage, complete: false,
    unexaminedSurfaces: Object.freeze([...set.coverage.unexaminedSurfaces, ...addedSurfaces]) });
  return Object.freeze({ ...set, coverage, issues: Object.freeze(issues), minorityFindingIds: Object.freeze(minorityOf(issues)),
    limitations: Object.freeze([...new Set([...set.limitations.filter((limitation) => !limitation.startsWith(`${SINGLE_SOURCE_PLANNED_COUNT}:`)), ...limitations, ...singleSourcePlanned(issues)])].sort()),
    summary: summaryOf(issues, set.summary.auditorCount) });
}

const SINGLE_SOURCE_PLANNED_COUNT = "single_source_issues_planned_without_second_auditor";
function singleSourcePlanned(issues: readonly CanonicalIssue[]): readonly string[] {
  const count = issues.filter(({ disposition }) => disposition === "verified_single_source").length;
  return count === 0 ? [] : [`${SINGLE_SOURCE_PLANNED_COUNT}:${count}`];
}
function minorityOf(issues: readonly CanonicalIssue[]): readonly string[] { return issues.filter((issue) => (issue.severity === "critical" || issue.severity === "high") && !isPlannable(issue) && issue.supportCount > 0).map(({ candidateId }) => candidateId); }
function summaryOf(issues: readonly CanonicalIssue[], auditorCount: number): CanonicalIssueSet["summary"] {
  const sourceFindingCount = new Set(issues.flatMap(({ sourceFindingIds }) => sourceFindingIds)).size;
  return Object.freeze({ auditorCount, sourceFindingCount, acceptedCount: issues.filter(({ disposition }) => disposition === "accepted").length, rejectedCount: issues.filter(({ disposition }) => disposition === "rejected").length, unresolvedCount: issues.filter(({ disposition }) => disposition === "needs_verification" || disposition === "non_consensus").length, singleSourceCount: issues.filter(({ singleSource: value }) => value).length });
}

function uniqueById<T extends { readonly candidateId: string }>(values: readonly T[], error: string): Map<string, T> { const result = new Map<string, T>(); for (const value of values) { if (result.has(value.candidateId)) throw new Error(`${error}:${value.candidateId}`); result.set(value.candidateId, value); } return result; }
