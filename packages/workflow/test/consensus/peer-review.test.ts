import { describe, expect, it } from "vitest";
import { computeConsensus, DEFAULT_CONSENSUS_POLICY, type ConsensusAuditor, type ConsensusBoard, type ConsensusCandidate, type ConsensusPolicy } from "../../src/consensus/engine.js";
import { peerReviewRound, runPeerReview, type PeerReviewRequest, type ReviewRng } from "../../src/nodes/peer-review/round.js";

const auditors: ConsensusAuditor[] = [{ auditorId: "auditor-a", independenceGroup: "group-a" }, { auditorId: "auditor-b", independenceGroup: "group-b" }, { auditorId: "auditor-c", independenceGroup: "group-c" }];
function candidate(changes: Partial<ConsensusCandidate> = {}): ConsensusCandidate { return { candidateId: "C-1", claim: { title: "Authorization bypass", description: "Guard missing" }, sourceFindingIds: ["auditor-a/SEC-1", "auditor-b/SEC-2", "auditor-c/SEC-3"], severity: "high", blocker: true, status: "open", votes: [], evidence: [], counterEvidence: [], firstSeenRound: 0, lastChangedRound: 0, category: "SECURITY", ...changes }; }
function board(...candidates: ConsensusCandidate[]): ConsensusBoard { return { candidates: Object.fromEntries(candidates.map((item) => [item.candidateId, item])) }; }
const vote = (authorId: string, disposition: "accept" | "reject" | "needs_verification") => ({ authorId, disposition, citedEvidenceIds: [`ev-${authorId}`], reason: disposition });
class FixtureRng implements ReviewRng { constructor(private readonly seed: string) {} forActivity(id: string) { return new FixtureRng(`${this.seed}:${id}`); } shuffle<T>(items: T[]): T[] { const offset = [...this.seed].reduce((sum, char) => sum + char.charCodeAt(0), 0) % Math.max(1, items.length); return [...items.slice(offset), ...items.slice(0, offset)].reverse(); } }

describe("consensus semantics", () => {
  it("does not count a candidate's sole author as a missing reviewer", () => {
    const sole = candidate({ sourceFindingIds: ["auditor-a/SEC-1"], votes: [vote("auditor-b", "accept"), vote("auditor-c", "accept")] });
    expect(requiredAt(computeConsensus(board(sole), DEFAULT_CONSENSUS_POLICY, { auditors, round: 1 }).candidates, 0).coverage).toEqual({ reviewedBy: ["auditor-b", "auditor-c"], missingReviewers: [] });
    const shared = candidate({ sourceFindingIds: ["auditor-a/SEC-1", "auditor-b/SEC-2"], votes: [vote("auditor-b", "accept"), vote("auditor-c", "accept")] });
    expect(requiredAt(computeConsensus(board(shared), DEFAULT_CONSENSUS_POLICY, { auditors, round: 1 }).candidates, 0).coverage.missingReviewers).toEqual(["auditor-a"]);
  });
  it("says no review ran, not that review rounds were exhausted, when no round was allowed", () => {
    expect(computeConsensus(board(candidate()), DEFAULT_CONSENSUS_POLICY, { auditors, round: 0, maximumRounds: 0 }).candidates[0]).toMatchObject({ outcome: "non_consensus", reason: "No peer-review round was run; only verification checks this issue.", coverage: { reviewedBy: [], missingReviewers: [] } });
    expect(computeConsensus(board(candidate()), DEFAULT_CONSENSUS_POLICY, { auditors, round: 3 }).candidates[0]).toMatchObject({ outcome: "non_consensus", reason: "Review rounds exhausted without policy convergence." });
  });
  it("distinguishes disabled two-auditor review from an empty round or opposing votes", () => {
    const pair = auditors.slice(0, 2);
    const decide = (issue: ConsensusCandidate, round: number) => computeConsensus(board(issue), DEFAULT_CONSENSUS_POLICY, { auditors: pair, round, maximumRounds: round }).candidates[0];
    expect(decide(candidate(), 0)).toMatchObject({ outcome: "non_consensus", reason: "No peer-review round was run; only verification checks this issue." });
    expect(decide(candidate({ unresolvedOperationIds: ["conflict"] }), 0)).toMatchObject({ outcome: "needs_verification", escalateToVerification: true });
    for (const votes of [[], [vote("auditor-a", "accept"), vote("auditor-b", "reject")]]) {
      expect(decide(candidate({ votes }), 1)).toMatchObject({ outcome: "needs_verification", reason: "Two-auditor material disagreement has no majority semantics.", escalateToVerification: true });
    }
  });
  it("skips consensus for one auditor and labels findings single-source", () => { const state = computeConsensus(board(candidate()), DEFAULT_CONSENSUS_POLICY, { auditors: auditors.slice(0, 1), round: 0 }); expect(requiredAt(state.candidates, 0).outcome).toBe("single_source"); });
  it("routes two-auditor material disagreement to verification without inventing a majority", () => { const state = computeConsensus(board(candidate({ votes: [vote("auditor-a", "accept"), vote("auditor-b", "reject")] })), DEFAULT_CONSENSUS_POLICY, { auditors: auditors.slice(0, 2), round: 1 }); expect(state.candidates[0]).toMatchObject({ outcome: "needs_verification", supportCount: 1, reviewDenominator: 2 }); });
  it("requires high-risk support across independence groups and preserves dissent", () => {
    const sameGroup = [{ auditorId: "auditor-a", independenceGroup: "same" }, { auditorId: "auditor-b", independenceGroup: "same" }, requiredAt(auditors, 2)] as const;
    const issue = candidate({ votes: [vote("auditor-a", "accept"), vote("auditor-b", "accept"), vote("auditor-c", "reject")] });
    expect(computeConsensus(board(issue), DEFAULT_CONSENSUS_POLICY, { auditors: sameGroup, round: 1 }).candidates[0]).toMatchObject({ outcome: "needs_verification", supportCount: 2, independentGroupsRepresented: 1 });
    const accepted = requiredAt(computeConsensus(board(issue), DEFAULT_CONSENSUS_POLICY, { auditors, round: 1 }).candidates, 0); expect(accepted.outcome).toBe("accepted"); expect(accepted.dissent).toMatchObject([{ authorId: "auditor-c", disposition: "reject" }]);
  });
  it("escalates a qualifying high-risk minority objection rather than outvoting it", () => { const issue = candidate({ votes: [vote("auditor-a", "accept"), vote("auditor-b", "accept"), vote("auditor-c", "reject")], objections: [{ authorId: "auditor-c", reason: "reachable path", citesLocation: true, evidenceType: "repository", resolvedBy: null }] }); expect(computeConsensus(board(issue), DEFAULT_CONSENSUS_POLICY, { auditors, round: 1 }).candidates[0]).toMatchObject({ outcome: "needs_verification", escalateToVerification: true }); });
});

function requiredAt<T>(values: readonly T[], index: number): T { const value = values[index]; if (value === undefined) throw new RangeError(`Missing test value at index ${index}`); return value; }

describe("peer review rounds", () => {
  it("allows structural operations on presented candidates and rejects hidden sources or existing targets", async () => {
    const current = board(candidate(), candidate({ candidateId: "C-2" }), candidate({ candidateId: "C-retired", status: "merged" }));
    const merge = { operationId: "merge", candidateId: "C-new", authorId: "auditor-a", round: 1, type: "merge", citedEvidenceIds: ["ev-1"], sourceCandidateIds: ["C-1", "C-2"], candidate: { candidateId: "C-new", sourceFindingIds: ["auditor-b/SEC-2"] } };
    const run = (operation = merge) => peerReviewRound(current, { ...DEFAULT_CONSENSUS_POLICY, name: "full" }, 1, { auditors, rng: new FixtureRng("structural"), runtime: { async review({ reviewerId }) { return reviewerId === "auditor-a" ? [operation] : []; } } });
    expect((await run()).operations).toEqual([merge]);
    await expect(run({ ...merge, sourceCandidateIds: ["C-1", "C-retired"] })).rejects.toThrow("INVALID_PEER_REVIEW_MERGE_SOURCES");
    await expect(run({ ...merge, candidateId: "C-2", candidate: { ...merge.candidate, candidateId: "C-2" } })).rejects.toThrow("PEER_REVIEW_TARGET_ALREADY_EXISTS");
  });

  it("accepts split and missing findings with reviewer provenance and unique new targets", async () => {
    const split = { operationId: "split", candidateId: "C-1", authorId: "auditor-a", round: 1, type: "split", citedEvidenceIds: ["ev-1"], candidates: [{ candidateId: "C-new-1", sourceFindingIds: ["auditor-b/SEC-2"] }, { candidateId: "C-new-2", sourceFindingIds: ["auditor-b/SEC-2"] }] };
    const missing = { operationId: "missing", candidateId: "C-new-3", authorId: "auditor-a", round: 1, type: "add_missing_finding", citedEvidenceIds: ["ev-2"], candidate: { candidateId: "C-new-3", sourceFindingIds: ["auditor-a/new"] } };
    const run = (operation = missing) => peerReviewRound(board(candidate()), { ...DEFAULT_CONSENSUS_POLICY, name: "full" }, 1, { auditors, rng: new FixtureRng("structural"), runtime: { async review({ reviewerId }) { return reviewerId === "auditor-a" ? [split, operation] : []; } } });
    const dependent = (type: string, candidateId = missing.candidateId) => peerReviewRound(board(candidate()), DEFAULT_CONSENSUS_POLICY, 1, { auditors, rng: new FixtureRng("dependent"), runtime: { async review({ reviewerId }) {
      return reviewerId === "auditor-a" ? [{ operationId: "dependent", candidateId, authorId: reviewerId, round: 1, type, citedEvidenceIds: ["ev-2"] }, missing] : [];
    } } });
    for (const type of ["add_evidence", "add_counter_evidence", "supplement_remediation", "supplement_verification"]) expect((await dependent(type)).operations).toHaveLength(2);
    for (const type of ["accept", "reject", "needs_verification", "change_severity", "change_blocker"]) await expect(dependent(type)).rejects.toThrow("INVALID_PEER_REVIEW_OPERATION_PROVENANCE");
    await expect(dependent("add_evidence", "unknown")).rejects.toThrow("INVALID_PEER_REVIEW_OPERATION_PROVENANCE");
    expect((await run()).operations).toHaveLength(2);
    await expect(run({ ...missing, candidate: { ...missing.candidate, sourceFindingIds: ["auditor-b/forged"] } })).rejects.toThrow("INVALID_PEER_REVIEW_MISSING_FINDING");
    await expect(run({ ...missing, candidateId: "C-new-1", candidate: { ...missing.candidate, candidateId: "C-new-1" } })).rejects.toThrow("PEER_REVIEW_TARGET_ALREADY_EXISTS");
  });

  it("does not dispatch a candidate supported only by the reviewer's hidden own source", async () => {
    const requests: PeerReviewRequest[] = [];
    const result = await peerReviewRound(board(candidate({ sourceFindingIds: ["auditor-a/own"] })), { ...DEFAULT_CONSENSUS_POLICY, name: "full" }, 1,
      { auditors, rng: new FixtureRng("own"), runtime: { async review(request) { requests.push(request); return []; } } });
    expect(requests.map(({ reviewerId }) => reviewerId).sort()).toEqual(["auditor-b", "auditor-c"]);
    expect(result.dispatches.find(({ reviewerId }) => reviewerId === "auditor-a")).toMatchObject({ candidateIds: [], reasons: {}, peerPresentation: {} });
  });

  it("rejects a disposition flip that cites no new evidence", async () => {
    await expect(peerReviewRound(board(candidate({ lastChangedRound: 1, votes: [vote("auditor-a", "accept")] })), DEFAULT_CONSENSUS_POLICY, 2,
      { auditors, rng: new FixtureRng("flip"), runtime: { async review({ reviewerId, round }) { return [{ operationId: `op-${reviewerId}`, candidateId: "C-1", authorId: reviewerId, round, type: "reject", citedEvidenceIds: [`ev-${reviewerId}`] }]; } } })).rejects.toThrow("CONFORMITY_VOTE_FLIP_WITHOUT_NEW_EVIDENCE");
  });

  it("replays identical randomized labels/order and hides each reviewer's own sources", async () => {
    const requestsA: PeerReviewRequest[] = []; const requestsB: PeerReviewRequest[] = [];
    const run = (requests: PeerReviewRequest[]) => peerReviewRound(board(candidate()), DEFAULT_CONSENSUS_POLICY, 1, { auditors, rng: new FixtureRng("run-1"), runtime: { async review(request) { requests.push(request); return []; } } });
    const first = await run(requestsA); const second = await run(requestsB); expect(first.dispatches).toEqual(second.dispatches); expect(requestsA).toEqual(requestsB);
    for (const request of requestsA) { const sources = request.candidates.flatMap(({ peerSources }) => peerSources.map(({ findingRef }) => findingRef)); expect(sources.some((source) => source.startsWith(request.reviewerId))).toBe(false); expect(sources.every((source) => /^Auditor [A-Z]\//u.test(source))).toBe(true); }
  });

  it("dispatches the reviewers of a round together and records their replies in the reviewer order", async () => {
    // Observed live (P20 pilot): three reviewers on three providers took 17, 61 and 56 minutes one after another.
    const accept = (reviewerId: string) => ({ operationId: `op-${reviewerId}`, candidateId: "C-1", authorId: reviewerId, round: 1, type: "accept", citedEvidenceIds: ["ev-1"], reason: "Grounded" });
    const sequential = await peerReviewRound(board(candidate()), DEFAULT_CONSENSUS_POLICY, 1, { auditors, rng: new FixtureRng("together"), runtime: { async review({ reviewerId }) { return [accept(reviewerId)]; } } });
    let active = 0; let most = 0; const release: (() => void)[] = []; const answered: string[] = [];
    const together = await peerReviewRound(board(candidate()), DEFAULT_CONSENSUS_POLICY, 1, { auditors, rng: new FixtureRng("together"), runtime: { async review({ reviewerId }) {
      active += 1; most = Math.max(most, active);
      // Every review stays open until all three have started; the last one dispatched then answers first.
      await new Promise<void>((resolve) => { release.push(resolve); if (release.length === auditors.length) for (const next of [...release].reverse()) next(); });
      active -= 1; answered.push(reviewerId);
      return [accept(reviewerId)];
    } } });
    expect(most).toBe(3);
    // The replies came back in another order than the reviewers were dispatched in; the round is the same.
    expect(answered).not.toEqual(sequential.dispatches.map(({ reviewerId }) => reviewerId));
    expect(together).toEqual(sequential);
    // One reviewer failing does not cut the others short: each runs to its end, then the failure is reported.
    const finished: string[] = [];
    await expect(peerReviewRound(board(candidate()), DEFAULT_CONSENSUS_POLICY, 1, { auditors, rng: new FixtureRng("together"), runtime: { async review({ reviewerId }) {
      if (reviewerId === sequential.dispatches[0]?.reviewerId) throw new Error("FIXTURE_REVIEW_FAILED");
      await new Promise((resolve) => setTimeout(resolve, 5)); finished.push(reviewerId); return [accept(reviewerId)];
    } } })).rejects.toThrow("FIXTURE_REVIEW_FAILED");
    expect(finished).toHaveLength(2);
  });

  it.each(["risk_weighted", "minimal", "full"] as const)("retries unvoted candidates in round two under %s only where eligible", async name => {
    const low = { severity: "low", blocker: false, category: "DOCUMENTATION", status: "needs_verification" } as const;
    const current = board(candidate(low), candidate({ ...low, candidateId: "sole", sourceFindingIds: ["auditor-a/1"] }),
      candidate({ ...low, candidateId: "voted", votes: [vote("auditor-a", "accept")] }),
      candidate({ ...low, candidateId: "done", status: "rejected" }));
    const rng = new FixtureRng("retry");
    const policy = { ...DEFAULT_CONSENSUS_POLICY, name };
    const { dispatches } = await peerReviewRound(current, policy, 2, { auditors, rng, runtime: { async review() { return []; } } });
    const order = rng.forActivity("peer-review:2:reviewers").shuffle(auditors).map(peer => peer.auditorId);
    const recipients = (id: string) => dispatches.filter(entry => entry.candidateIds.includes(id)).map(entry => entry.reviewerId);
    expect(recipients("C-1")).toEqual(name === "minimal" ? [] : name === "full" ? order : order.slice(0, policy.quorum));
    expect(recipients("sole")).toEqual(order.filter(id => id !== "auditor-a"));
    expect(recipients("done")).toEqual([]);
    expect(recipients("voted")).toEqual([]);
    expect(dispatches.flatMap(entry => Object.values(entry.reasons)).every(reason => reason === "unvoted")).toBe(true);
  });

  it("uses assignments only for coverage and preserves legacy consensus without them", () => {
    const current = board(candidate({ votes: [vote("auditor-a", "accept"), vote("auditor-b", "accept")] }));
    const context = { auditors, round: 1 };
    const legacy = requiredAt(computeConsensus(current, DEFAULT_CONSENSUS_POLICY, context).candidates, 0);
    expect(legacy.coverage.missingReviewers).toEqual(["auditor-c"]);
    const chosen = new Map([["C-1", new Set(["auditor-a", "auditor-b"])]]);
    for (const assignments of [chosen, new Map<string, Set<string>>()]) {
      expect(computeConsensus(current, DEFAULT_CONSENSUS_POLICY, { ...context, assignments }).candidates)
        .toEqual([{ ...legacy, coverage: { ...legacy.coverage, missingReviewers: [] } }]);
    }
  });

  it("inherits missing reviewers through a merge and split without inventing reviewers", async () => {
    const low = { severity: "low", blocker: false, category: "DOCUMENTATION" } as const;
    const current = board(candidate({ ...low, candidateId: "left", sourceFindingIds: ["auditor-a/1"] }),
      candidate({ ...low, candidateId: "right", sourceFindingIds: ["auditor-b/1"] }));
    const result = await runPeerReview(current, { auditors, policy: { ...DEFAULT_CONSENSUS_POLICY, quorum: 1 }, maximumRounds: 1,
      rng: new FixtureRng("lineage"), runtime: { async review() { return []; } },
      async apply() { return board(candidate({ ...low, candidateId: "merged", parentCandidateIds: ["left", "right"] }),
        candidate({ ...low, candidateId: "child", parentCandidateIds: ["merged"] })); } });
    const selected = [...new Set(result.dispatches.filter(row => row.candidateIds.length > 0).map(row => row.reviewerId))].sort();
    expect(selected.length).toBeLessThan(3);
    expect(result.consensus.candidates.map(entry => entry.coverage.missingReviewers)).toEqual([selected, selected]);
  });

  it("round two sends only changed or disputed delta candidates", async () => {
    const changed = candidate({ candidateId: "C-changed", lastChangedRound: 1 }); const stable = candidate({ candidateId: "C-stable", status: "accepted", lastChangedRound: 0 }); const requests: PeerReviewRequest[] = [];
    await peerReviewRound(board(changed, stable), DEFAULT_CONSENSUS_POLICY, 2, { auditors, rng: new FixtureRng("delta"), runtime: { async review(request) { requests.push(request); return []; } } });
    expect(requests.flatMap(({ candidates }) => candidates.map(({ candidateId }) => candidateId))).not.toContain("C-stable"); expect(requests.every(({ candidates }) => candidates.map(({ candidateId }) => candidateId).includes("C-changed"))).toBe(true);
  });

  it.each([2, 3])("fills the quorum from eligible peers for every sole author position among %i reviewers", async count => {
    const pool = auditors.slice(0, count);
    const low = { severity: "low", blocker: false, category: "DOCUMENTATION" } as const;
    const sole = pool.map(({ auditorId }) => candidate({ ...low, candidateId: auditorId,
      claimFindingIds: [`${auditorId}/1`], sourceFindingIds: pool.map(peer => `${peer.auditorId}/1`) }));
    const current = board(...sole, candidate({ ...low, candidateId: "shared" }), candidate({ candidateId: "high" }));
    const requests: PeerReviewRequest[] = [];
    const rng = new FixtureRng("every position");
    const order = rng.forActivity("peer-review:1:reviewers").shuffle(pool).map(peer => peer.auditorId);
    const { dispatches } = await peerReviewRound(current, DEFAULT_CONSENSUS_POLICY, 1, { auditors: pool, rng, runtime: {
      async review(request) { requests.push(request); return []; },
    } });
    const reviewers = (id: string) => dispatches.filter(entry => entry.candidateIds.includes(id)).map(entry => entry.reviewerId);
    for (const author of order) expect(reviewers(author)).toEqual(order.filter(id => id !== author));
    expect(reviewers("shared")).toEqual(order.slice(0, 2));
    expect(reviewers("high")).toEqual(order);
    expect(requests.every(request => request.candidates.every(entry => entry.candidateId !== request.reviewerId && entry.peerSources.length > 0))).toBe(true);
  });

  it("admits the new peer after a second claim joins, and keeps the original run size when a finder leaves", async () => {
    const peers = auditors.slice(0, 2);
    const dispatch = async (current: ConsensusCandidate, round: number, runAuditors = peers) => {
      const requests: string[] = [];
      await peerReviewRound(board(current), DEFAULT_CONSENSUS_POLICY, round, {
        auditors: peers, runAuditors, rng: new FixtureRng("changed"),
        runtime: { async review({ reviewerId }) { requests.push(reviewerId); return []; } },
      });
      return requests.sort();
    };
    const original = candidate({ sourceFindingIds: ["auditor-a/1"] });
    expect(await dispatch(original, 1)).toEqual(["auditor-b"]);
    const voted = { ...original, votes: [vote("auditor-b", "accept")], lastChangedRound: 1 };
    expect(await dispatch(voted, 2)).toEqual([]);
    expect(await dispatch(voted, 2, auditors)).toEqual(["auditor-b"]);
    expect(await dispatch({ ...voted, sourceFindingIds: ["auditor-a/1", "auditor-b/2"] }, 2)).toEqual(["auditor-a", "auditor-b"]);
  });

  it.each([2, 3])("rechecks claim eligibility on the current board in round %i", async round => {
    const only = candidate({ sourceFindingIds: ["auditor-a/1"], lastChangedRound: 1, votes: [vote("auditor-b", "accept")] });
    const current = board(only, { ...only, candidateId: "extra", sourceFindingIds: ["auditor-a/1", "auditor-b/evidence"], claimFindingIds: ["auditor-a/1"] },
      { ...only, candidateId: "merged-claim", sourceFindingIds: ["auditor-a/1", "auditor-b/2"] },
      { ...only, candidateId: "still-missing", votes: [] });
    const run = async (count: number) => (await peerReviewRound(current, DEFAULT_CONSENSUS_POLICY, round, {
      auditors: auditors.slice(0, count), rng: new FixtureRng("current"), runtime: { async review() { return []; } },
    })).dispatches.flatMap(entry => entry.candidateIds).sort();
    expect(await run(2)).toEqual(["merged-claim", "merged-claim", "still-missing"]);
    expect(await run(3)).toContain("C-1");
  });

  it("implements full, risk-weighted, and minimal selection", async () => {
    const low = candidate({ candidateId: "C-low", severity: "low", blocker: false, category: "DOCUMENTATION", sourceFindingIds: ["auditor-a/LOW", "auditor-b/LOW"], lowConfidence: false });
    const counts = async (policy: ConsensusPolicy) => (await peerReviewRound(board(low), policy, 1, { auditors, rng: new FixtureRng(policy.name), runtime: { async review() { return []; } } })).dispatches.filter(({ candidateIds }) => candidateIds.length > 0).length;
    expect(await counts({ ...DEFAULT_CONSENSUS_POLICY, name: "full" })).toBe(3); expect(await counts(DEFAULT_CONSENSUS_POLICY)).toBe(2); expect(await counts({ ...DEFAULT_CONSENSUS_POLICY, name: "minimal" })).toBe(0);
  });

  it("stops at three rounds with explicit non-consensus", async () => {
    const result = await runPeerReview(board(candidate()), { auditors, rng: new FixtureRng("cap"), runtime: { async review() { return []; } }, async apply(current) { return current; }, maximumRounds: 3 });
    expect(result.rounds).toBe(3); expect(result.consensus).toMatchObject({ exhausted: true, candidates: [{ candidateId: "C-1", outcome: "non_consensus" }] });
  });
});
