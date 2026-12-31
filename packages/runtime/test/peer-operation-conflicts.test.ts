import { ModelPeerBoard } from "../src/model-peer-board.js";
import { computeConsensus, DEFAULT_CONSENSUS_POLICY } from "@arbitra/workflow/consensus/engine.js";
import { describe, expect, it } from "vitest";
import type { IssueOperation } from "@arbitra/core/issue-board/operations.js";
import { adjudicatePeerOperations, conflictOutline, conflictsInvolving, withConflictOutlines } from "../src/peer-operation-conflicts.js";

const seed = (candidateId: string) => ({ candidateId, title: "Claim", description: "Description", severity: "high" as const, blocker: true, sourceFindingIds: ["a/source"] });
const base = (operationId: string, candidateId: string) => ({ operationId, candidateId, authorId: operationId, round: 1, citedEvidenceIds: ["e1"] });
const merge = (id: string, sources: string[]): IssueOperation => ({ ...base(id, `new-${id}`), type: "merge", candidate: seed(`new-${id}`), sourceCandidateIds: sources });

describe("peer operation conflict adjudication", () => {
  it.each(["merge", "split"] as const)("holds a %s until same-batch and earlier attribute disputes settle", type => {
    for (const earlier of [true, false]) {
      const board = { candidates: {} };
      const model = new ModelPeerBoard({ board, candidateFindings: {}, rejectedCount: 0, consensus: computeConsensus(board, DEFAULT_CONSENSUS_POLICY, { auditors: [{ auditorId: "a", independenceGroup: "a" }], round: 0 }) });
      const apply = (operations: IssueOperation[]) => model.apply([{ operations, findings: [], locations: [] }]);
      apply(["C1", "C2"].map(id => ({ ...base("seed" + id, id), type: "add_candidate", candidate: seed(id) })));
      const disputes: IssueOperation[] = [
        { ...base("high", "C1"), type: "change_severity", severity: "high", reason: "Risk" },
        { ...base("low", "C1"), type: "change_severity", severity: "low", reason: "Local" },
        { ...base("yes", "C1"), type: "change_blocker", blocker: true, reason: "Blocks" },
        { ...base("no", "C1"), type: "change_blocker", blocker: false, reason: "Mitigated" },
      ];
      const edit: IssueOperation = type === "merge" ? merge("edit", ["C2", "C1"]) : { ...base("edit", "C1"), type: "split", candidates: [seed("L"), seed("R")], reason: "Separate" };
      if (earlier) apply(disputes);
      apply(earlier ? [{ ...edit, round: 2 }] : [edit, ...disputes]);
      expect(model.view().candidates["C1"]).toBeDefined();
      expect(model.conflicts).toHaveLength(3);
      const held = model.conflicts.find(item => item.operationIds.includes("edit"));
      if (!held) throw new Error("missing held proposal");
      expect(() => model.resolve(held, "edit", 3, [])).toThrow("UNRESOLVED_SOURCE_CONFLICT");
      for (const conflict of [...model.conflicts]) if (conflict !== held) model.resolve(conflict, "retain_original", 3, []);
      model.resolve(held, "edit", 3, []);
      expect(model.view().candidates["C1"]).toBeUndefined();
      expect(model.conflicts).toEqual([]);
    }
  });

  it("defers transitive structural conflicts without choosing by reviewer order", () => {
    const operations = [merge("a", ["C1", "C2"]), merge("b", ["C3", "C4"]), merge("c", ["C2", "C3"]), merge("d", ["C5", "C6"])];
    const first = adjudicatePeerOperations(operations);
    const reversed = adjudicatePeerOperations([...operations].reverse());
    expect(first.conflicts).toEqual(reversed.conflicts);
    expect(first.accepted.map(({ operationId }) => operationId)).toEqual(["d"]);
    expect(first.conflicts).toMatchObject([{ candidateIds: ["C1", "C2", "C3", "C4"], operationIds: ["a", "b", "c"], reason: "overlapping_structural_edits" }]);
  });

  it("preserves nonconflicting evidence and defers contradictory field changes", () => {
    const operations: IssueOperation[] = [
      { ...base("high", "C1"), type: "change_severity", severity: "high", reason: "Risk" },
      { ...base("low", "C1"), type: "change_severity", severity: "low", reason: "Mitigated" },
      { ...base("yes", "C1"), type: "change_blocker", blocker: true, reason: "Blocks" },
      { ...base("no", "C1"), type: "change_blocker", blocker: false, reason: "Does not block" },
      { ...base("ev", "C1"), type: "add_counter_evidence", evidence: { id: "e1", text: "source", locationIds: ["loc"] } },
    ];
    const result = adjudicatePeerOperations(operations);
    expect(result.accepted.map(({ operationId }) => operationId)).toEqual(["ev"]);
    expect(result.conflicts.map(({ reason }) => reason).sort()).toEqual(["contradictory_blocker", "contradictory_severity"]);
  });

  it("selects the conflicts that involve given candidates", () => {
    const { conflicts } = adjudicatePeerOperations([merge("a", ["C1", "C2"]), merge("b", ["C2", "C3"]), merge("c", ["C5", "C6"]), merge("d", ["C6", "C7"])]);
    expect(conflictsInvolving(conflicts, ["C3"]).map(({ operationIds }) => operationIds)).toEqual([["a", "b"]]);
    expect(conflictsInvolving(conflicts, ["C1", "C7"])).toHaveLength(2);
    expect(conflictsInvolving(conflicts, ["C4"])).toEqual([]);
  });

  it("reduces the conflicts a stage input carries to their outlines, wherever the stage keeps them", () => {
    const { conflicts } = adjudicatePeerOperations([merge("a", ["C1", "C2"]), merge("b", ["C2", "C3"])]);
    const outline = { candidateIds: ["C1", "C2", "C3"], operationIds: ["a", "b"], reason: "overlapping_structural_edits", proposalTypes: ["merge", "merge"] };
    expect(conflicts.map(conflictOutline)).toEqual([outline]);
    expect(withConflictOutlines({ request: "question", unresolvedPeerOperations: conflicts })).toEqual({ request: "question", unresolvedPeerOperations: [outline] });
    expect(withConflictOutlines({ canonicalIssues: [], projectContext: { fileCount: 2, unresolvedPeerOperations: conflicts } })).toEqual({ canonicalIssues: [], projectContext: { fileCount: 2, unresolvedPeerOperations: [outline] } });
    // Nothing to reduce: no conflicts, or outlines already.
    expect(withConflictOutlines({ projectContext: { unresolvedPeerOperations: [outline] } })).toBeUndefined();
    expect(withConflictOutlines({ unresolvedPeerOperations: [] })).toBeUndefined();
    expect(withConflictOutlines("text")).toBeUndefined();
  });
});
