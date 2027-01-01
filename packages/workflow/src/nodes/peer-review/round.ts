import { computeConsensus, DEFAULT_CONSENSUS_POLICY, isHighRisk, peerClaims, type ConsensusAuditor, type ConsensusBoard, type ConsensusCandidate, type ConsensusPolicy, type ConsensusState } from "../../consensus/engine.js";

export interface ReviewRng { forActivity(activityId: string): ReviewRng; shuffle<T>(items: T[]): T[] }
export interface PeerIssueOperation { readonly operationId: string; readonly candidateId: string; readonly authorId: string; readonly round: number; readonly type: string; readonly citedEvidenceIds: readonly string[]; readonly [key: string]: unknown }
export interface PresentedPeerSource { readonly label: string; readonly findingRef: string }
export interface ReviewCandidateView { readonly candidateId: string; readonly claim: ConsensusCandidate["claim"]; readonly severity: ConsensusCandidate["severity"]; readonly blocker: boolean; readonly peerSources: readonly PresentedPeerSource[] }
export interface PeerReviewRequest { readonly reviewerId: string; readonly round: number; readonly candidates: readonly ReviewCandidateView[]; readonly instruction: "return_typed_issue_operations_with_evidence_ids" }
export interface PeerReviewRuntime { review(request: PeerReviewRequest): Promise<readonly PeerIssueOperation[]> }
export interface RoundDispatchRecord { readonly round: number; readonly reviewerId: string; readonly candidateIds: readonly string[]; readonly reasons: Readonly<Record<string, string>>; readonly peerPresentation: Readonly<Record<string, readonly PresentedPeerSource[]>> }
export interface PeerReviewRoundResult { readonly operations: readonly PeerIssueOperation[]; readonly dispatches: readonly RoundDispatchRecord[] }

/** Keep assignments across rounds, including those of retired parents, independently of votes. */
export function recordReviewAssignments(assignments: Map<string, Set<string>>, dispatches: readonly RoundDispatchRecord[],
  candidates: Readonly<Record<string, { readonly parentCandidateIds?: readonly string[] }>>): void {
  for (const { reviewerId, candidateIds } of dispatches) for (const id of candidateIds) {
    const selected = assignments.get(id) ?? new Set<string>();
    selected.add(reviewerId);
    assignments.set(id, selected);
  }
  const visited = new Set<string>();
  const inherit = (id: string): void => {
    if (visited.has(id)) return;
    visited.add(id);
    for (const parent of candidates[id]?.parentCandidateIds ?? []) {
      inherit(parent);
      const selected = assignments.get(id) ?? new Set<string>();
      for (const reviewer of assignments.get(parent) ?? []) selected.add(reviewer);
      assignments.set(id, selected);
    }
  };
  for (const id of Object.keys(candidates)) inherit(id);
}

export async function peerReviewRound(board: ConsensusBoard, policy: ConsensusPolicy, round: number, dependencies: { readonly auditors: readonly ConsensusAuditor[]; readonly runAuditors?: readonly ConsensusAuditor[]; readonly rng: ReviewRng; readonly runtime: PeerReviewRuntime }): Promise<PeerReviewRoundResult> {
  if (!Number.isSafeInteger(round) || round < 1 || round > 3) throw new Error("PEER_REVIEW_ROUND_OUT_OF_RANGE");
  if (dependencies.auditors.length <= 1) return Object.freeze({ operations: Object.freeze([]), dispatches: Object.freeze([]) });
  const allCandidates = Object.values(board.candidates).filter(({ status }) => status !== "merged" && status !== "split").sort((a, b) => a.candidateId < b.candidateId ? -1 : a.candidateId > b.candidateId ? 1 : 0); const operations: PeerIssueOperation[] = []; const dispatches: RoundDispatchRecord[] = [];
  const createdIds = new Set<string>();
  const reviewerOrder = dependencies.rng.forActivity(`peer-review:${round}:reviewers`).shuffle([...dependencies.auditors]);
  const prepared = reviewerOrder.map((reviewer, reviewerIndex) => {
    const rng = dependencies.rng.forActivity(`peer-review:${round}:${reviewer.auditorId}`);
    const selected = allCandidates.flatMap(candidate => {
      if (round > 1 && !canStillSettle(candidate, dependencies.runAuditors ?? dependencies.auditors)) return [];
      const reason = selectionReason(candidate, policy, round, reviewerIndex, reviewerOrder);
      return reason === null ? [] : [{ candidate, reason }];
    });
    // Preserve existing presentation draws, including empty views filtered after shuffling.
    // A replacement for an ineligible reviewer uses its own stream.
    const extra = (item: typeof selected[number]) => item.reason === "risk_weighted_quorum" && reviewerIndex >= policy.quorum;
    const views = rng.shuffle(selected.filter(item => !extra(item)).map(({ candidate }) => view(candidate, reviewer.auditorId, rng))).filter(({ peerSources }) => peerSources.length > 0);
    const replacements = selected.filter(extra);
    if (replacements.length > 0) {
      const refill = dependencies.rng.forActivity(`peer-review:${round}:${reviewer.auditorId}:refill`);
      views.push(...refill.shuffle(replacements.map(({ candidate }) => view(candidate, reviewer.auditorId, refill))));
    }
    const reasons = Object.fromEntries(selected.filter(({ candidate }) => views.some(({ candidateId }) => candidateId === candidate.candidateId)).map(({ candidate, reason }) => [candidate.candidateId, reason]));
    const request = Object.freeze({ reviewerId: reviewer.auditorId, round, candidates: Object.freeze(views), instruction: "return_typed_issue_operations_with_evidence_ids" as const });
    const presented = new Map(selected.filter(({ candidate }) => views.some(({ candidateId }) => candidateId === candidate.candidateId)).map(({ candidate }) => [candidate.candidateId, candidate]));
    return { reviewer, views, reasons, request, presented };
  });
  // The reviews of one round are independent: every reviewer sees the same board and no other reviewer's reply.
  // They are dispatched together and each runs to its end; the replies are then checked and recorded in the
  // reviewer order, so the round does not depend on which reviewer answers first. Observed live (P20 pilot):
  // three reviewers on three providers took 17, 61 and 56 minutes one after another.
  for (const { reviewer, views, reasons } of prepared) dispatches.push(Object.freeze({ round, reviewerId: reviewer.auditorId, candidateIds: Object.freeze(views.map(({ candidateId }) => candidateId)), reasons: Object.freeze(reasons), peerPresentation: Object.freeze(Object.fromEntries(views.map(({ candidateId, peerSources }) => [candidateId, peerSources]))) }));
  const settled = await Promise.allSettled(prepared.map(({ views, request }) => views.length === 0 ? Promise.resolve<readonly PeerIssueOperation[]>([]) : dependencies.runtime.review(request)));
  for (const [index, { reviewer, presented }] of prepared.entries()) {
    const outcome = settled[index];
    if (outcome === undefined) throw new Error("PEER_REVIEW_OUTCOME_MISSING");
    if (outcome.status === "rejected") throw outcome.reason;
    const returned = outcome.value;
    const missing = new Set(returned.filter(op => op.type === "add_missing_finding").map(op => op.candidateId));
    for (const operation of returned) {
      validateReturnedOperation(operation, reviewer.auditorId, round, presented, missing);
      if (operations.some(({ operationId }) => operationId === operation.operationId) || returned.filter(({ operationId }) => operationId === operation.operationId).length > 1) throw new Error("DUPLICATE_PEER_REVIEW_OPERATION");
      const targetIds = operation.type === "merge" || operation.type === "add_missing_finding" ? [operation.candidateId] : operation.type === "split" ? seeds(operation["candidates"]).map(({ candidateId }) => candidateId) : [];
      if (targetIds.some((id) => Object.hasOwn(board.candidates, id) || createdIds.has(id))) throw new Error("PEER_REVIEW_TARGET_ALREADY_EXISTS");
      for (const id of targetIds) createdIds.add(id);
    }
    operations.push(...returned);
  }
  return Object.freeze({ operations: Object.freeze(operations), dispatches: Object.freeze(dispatches) });
}

export async function runPeerReview(initialBoard: ConsensusBoard, dependencies: { readonly auditors: readonly ConsensusAuditor[]; readonly rng: ReviewRng; readonly runtime: PeerReviewRuntime; readonly apply: (board: ConsensusBoard, operations: readonly PeerIssueOperation[]) => Promise<ConsensusBoard>; readonly policy?: ConsensusPolicy; readonly maximumRounds?: number }): Promise<{ readonly board: ConsensusBoard; readonly consensus: ConsensusState; readonly operations: readonly PeerIssueOperation[]; readonly dispatches: readonly RoundDispatchRecord[]; readonly rounds: number }> {
  const policy = dependencies.policy ?? DEFAULT_CONSENSUS_POLICY; const maximumRounds = dependencies.maximumRounds ?? 3;
  if (!Number.isSafeInteger(maximumRounds) || maximumRounds < 1 || maximumRounds > 3) throw new Error("INVALID_PEER_REVIEW_MAXIMUM_ROUNDS");
  if (dependencies.auditors.length === 1) return Object.freeze({ board: initialBoard, consensus: computeConsensus(initialBoard, policy, { auditors: dependencies.auditors, round: 0, maximumRounds }), operations: Object.freeze([]), dispatches: Object.freeze([]), rounds: 0 });
  const assignments = new Map<string, Set<string>>();
  let board = initialBoard; const operations: PeerIssueOperation[] = []; const dispatches: RoundDispatchRecord[] = []; let consensus: ConsensusState | null = null;
  for (let round = 1; round <= maximumRounds; round += 1) {
    const result = await peerReviewRound(board, policy, round, dependencies); operations.push(...result.operations); dispatches.push(...result.dispatches); board = await dependencies.apply(board, result.operations);
    recordReviewAssignments(assignments, result.dispatches, board.candidates);
    consensus = computeConsensus(board, policy, { auditors: dependencies.auditors, round, maximumRounds, assignments });
    if (consensus.candidates.every(({ outcome, reason }) => outcome !== "needs_verification" || reason !== "Consensus requirements are not yet satisfied.")) return Object.freeze({ board, consensus, operations: Object.freeze(operations), dispatches: Object.freeze(dispatches), rounds: round });
  }
  if (consensus === null) throw new Error("PEER_REVIEW_CONSENSUS_MISSING");
  return Object.freeze({ board, consensus, operations: Object.freeze(operations), dispatches: Object.freeze(dispatches), rounds: maximumRounds });
}

export function canReview(candidate: ConsensusCandidate, reviewerId: string): boolean {
  return peerClaims(candidate, reviewerId).length > 0;
}

/** Two auditors must agree. Once the only eligible peer has voted, another vote by that
 * same peer cannot settle the claim. Recompute on the current board after structural edits. */
export function canStillSettle(candidate: ConsensusCandidate, auditors: readonly ConsensusAuditor[]): boolean {
  if (auditors.length !== 2) return true;
  const eligible = auditors.filter(({ auditorId }) => canReview(candidate, auditorId));
  return eligible.length === 2 || eligible.some(({ auditorId }) => !candidate.votes.some(vote => vote.authorId === auditorId));
}

function selectionReason(candidate: ConsensusCandidate, policy: ConsensusPolicy, round: number, reviewerIndex: number, reviewerOrder: readonly ConsensusAuditor[]): string | null {
  const dispositions = new Set(candidate.votes.map(({ disposition }) => disposition)); const disputed = dispositions.size > 1 || dispositions.has("needs_verification") || candidate.counterEvidence.length > 0 || (candidate.objections ?? []).some(({ resolvedBy }) => resolvedBy === null); const unresolved = candidate.status === "open" || candidate.status === "needs_verification";
  if (round === 2 && !(candidate.lastChangedRound >= 1 || disputed)) {
    if (candidate.votes.length > 0 || candidate.status === "accepted" || candidate.status === "rejected") return null;
    return initialSelection(candidate, policy, disputed, reviewerIndex, reviewerOrder) === null ? null : "unvoted";
  }
  if (round === 3 && !unresolved) return null;
  if (round > 1) return disputed ? "disputed" : "changed_or_unresolved";
  return initialSelection(candidate, policy, disputed, reviewerIndex, reviewerOrder);
}

function initialSelection(candidate: ConsensusCandidate, policy: ConsensusPolicy, disputed: boolean, reviewerIndex: number, reviewerOrder: readonly ConsensusAuditor[]): string | null {
  if (policy.name === "full") return "full_policy";
  if (policy.name === "minimal") return disputed || isHighRisk(candidate) || (candidate.claimFindingIds ?? candidate.sourceFindingIds).length === 1 || candidate.lowConfidence === true ? "minimal_risk_or_dispute" : null;
  if (isHighRisk(candidate)) return "risk_weighted_all_auditors";
  if (reviewerIndex < policy.quorum) return "risk_weighted_quorum";
  const reviewer = reviewerOrder[reviewerIndex];
  if (reviewer === undefined || !canReview(candidate, reviewer.auditorId)) return null;
  const eligibleBefore = reviewerOrder.slice(0, reviewerIndex).filter(peer => canReview(candidate, peer.auditorId)).length;
  return eligibleBefore < policy.quorum ? "risk_weighted_quorum" : null;
}
function view(candidate: ConsensusCandidate, reviewerId: string, rng: ReviewRng): ReviewCandidateView {
  const claims = peerClaims(candidate, reviewerId);
  const peerIds = [...new Set(claims.map(id => id.split("/", 1)[0] ?? ""))];
  const labelPool = "ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("").map((letter) => `Auditor ${letter}`);
  if (peerIds.length > labelPool.length) throw new Error("PEER_REVIEW_LABEL_CAPACITY_EXCEEDED");
  const labels = rng.shuffle(labelPool.slice(0, peerIds.length));
  const labelByPeer = new Map(rng.shuffle(peerIds).map((peer, index) => {
    const label = labels[index];
    if (label === undefined) throw new Error(`PEER_REVIEW_LABEL_MISSING:${index}`);
    return [peer, label] as const;
  }));
  const sources = claims.flatMap((id) => {
    const [author, ...rest] = id.split("/");
    if (author === undefined) return [];
    const label = labelByPeer.get(author);
    return label === undefined ? [] : [{ label, findingRef: `${label}/${rest.join("/")}` }];
  });
  return Object.freeze({ candidateId: candidate.candidateId, claim: candidate.claim, severity: candidate.severity, blocker: candidate.blocker, peerSources: Object.freeze(rng.shuffle(sources)) });
}
/** Only the creator's evidence and advice may accompany a new finding in this reply. */
export function mayExtendMissingFinding(type: string): boolean {
  return type === "add_evidence" || type === "add_counter_evidence" || type === "supplement_remediation" || type === "supplement_verification";
}

function validateReturnedOperation(operation: PeerIssueOperation, reviewerId: string, round: number, candidates: ReadonlyMap<string, ConsensusCandidate>, missing: ReadonlySet<string>): void {
  const candidate = candidates.get(operation.candidateId);
  if (operation.authorId !== reviewerId || operation.round !== round || operation.operationId.trim() === "" || operation.candidateId.trim() === "") throw new Error("INVALID_PEER_REVIEW_OPERATION_PROVENANCE");
  if (!["accept", "reject", "needs_verification", "merge", "split", "add_evidence", "add_counter_evidence", "change_severity", "change_blocker", "supplement_remediation", "supplement_verification", "add_missing_finding"].includes(operation.type)) throw new Error("UNKNOWN_PEER_REVIEW_OPERATION");
  if (operation.type === "merge") {
    const sourceIds = operation["sourceCandidateIds"];
    if (!Array.isArray(sourceIds) || sourceIds.length < 2 || new Set(sourceIds).size !== sourceIds.length || sourceIds.some((id: unknown) => typeof id !== "string" || !candidates.has(id))) throw new Error("INVALID_PEER_REVIEW_MERGE_SOURCES");
    const target = seeds([operation["candidate"]]);
    if (target[0]?.candidateId !== operation.candidateId) throw new Error("INVALID_PEER_REVIEW_TARGET");
  } else if (operation.type === "add_missing_finding") {
    const target = seeds([operation["candidate"]]);
    if (target[0]?.candidateId !== operation.candidateId || target[0].sourceFindingIds.some((id) => !id.startsWith(`${reviewerId}/`))) throw new Error("INVALID_PEER_REVIEW_MISSING_FINDING");
  } else if (candidate === undefined && !(missing.has(operation.candidateId) && mayExtendMissingFinding(operation.type))) throw new Error("INVALID_PEER_REVIEW_OPERATION_PROVENANCE");
  if (operation.type === "split") {
    const targets = seeds(operation["candidates"]);
    if (targets.length < 2 || new Set(targets.map(({ candidateId }) => candidateId)).size !== targets.length) throw new Error("INVALID_PEER_REVIEW_SPLIT_TARGETS");
  }
  if (["accept", "reject", "needs_verification", "change_severity", "change_blocker", "add_evidence", "add_counter_evidence", "merge", "split", "add_missing_finding"].includes(operation.type) && operation.citedEvidenceIds.length === 0) throw new Error(`PEER_OPERATION_REQUIRES_EVIDENCE:${operation.type}`);
  if (operation.type === "accept" || operation.type === "reject" || operation.type === "needs_verification") {
    const prior = [...(candidate?.votes ?? [])].reverse().find(({ authorId }) => authorId === reviewerId);
    const addsEvidence = operation.citedEvidenceIds.some((id) => !prior?.citedEvidenceIds.includes(id));
    if (prior !== undefined && prior.disposition !== operation.type && !addsEvidence) throw new Error("CONFORMITY_VOTE_FLIP_WITHOUT_NEW_EVIDENCE");
  }
}

function seeds(value: unknown): readonly { candidateId: string; sourceFindingIds: string[] }[] {
  if (!Array.isArray(value) || value.some((entry: unknown) => typeof entry !== "object" || entry === null || !("candidateId" in entry) || typeof entry.candidateId !== "string" || entry.candidateId.trim() === "" || !("sourceFindingIds" in entry) || !Array.isArray(entry.sourceFindingIds) || entry.sourceFindingIds.length === 0 || entry.sourceFindingIds.some((id: unknown) => typeof id !== "string" || id.trim() === ""))) throw new Error("INVALID_PEER_REVIEW_TARGET");
  return value as { candidateId: string; sourceFindingIds: string[] }[];
}
