import { describe, expect, it } from "vitest";
import { suppressionCandidates, SUPPRESSION_CANDIDATE_NOTE } from "../../src/suppression.js";

describe("suppression candidate join", () => {
  const scan = [{ path: "src/auth.ts", instructionRisk: { level: "high" as const, affectedRanges: [{ ruleId: "instruction_shaped_comment", byteStart: 10, byteEnd: 30 }] } }];
  const scope = { paths: ["src/auth.ts"] };
  const exposure = [{ auditorId: "auditor-a", ranges: [{ path: "src/auth.ts", start: 0, end: 40 }] }];
  it("emits an exposed, uncited risky surface with non-accusatory wording", () => {
    expect(suppressionCandidates(scan, scope, exposure, [])).toEqual([{ path: "src/auth.ts", scannerHits: ["instruction_shaped_comment"], instructionRisk: "high", affectedRanges: [{ start: 10, end: 30 }], readBy: ["auditor-a"], findingsCiting: [], note: SUPPRESSION_CANDIDATE_NOTE }]);
    expect(SUPPRESSION_CANDIDATE_NOTE).toContain("not proof of a defect or an attack"); expect(SUPPRESSION_CANDIDATE_NOTE).toContain("unresolved audit uncertainty");
  });
  it("does not emit outside-scope, unread, clean, or cited surfaces", () => {
    expect(suppressionCandidates(scan, { paths: [] }, exposure, [])).toEqual([]); expect(suppressionCandidates(scan, scope, [], [])).toEqual([]);
    expect(suppressionCandidates(scan, scope, exposure, [{ sourceFindingId: "auditor-b/SEC-1", citations: [{ path: "src/auth.ts", start: 15, end: 20 }] }])).toEqual([]);
    expect(suppressionCandidates([{ path: "src/auth.ts", instructionRisk: { level: null, affectedRanges: [] } }], scope, exposure, [])).toEqual([]);
  });
});

it("retains the uncited ranges and their rule IDs in a single candidate", () => {
  const path = "src/auth.ts";
  const first = { start: 1, end: 3 };
  const second = { start: 5, end: 7 };
  const scan = [{ path, instructionRisk: { level: "high" as const, affectedRanges: [first, second].map(({ start, end }, i) => ({ ruleId: String(i), byteStart: start, byteEnd: end })) } }];
  const candidates = (...ranges: typeof first[]) => suppressionCandidates(scan, { paths: [path] },
    [{ auditorId: "a", ranges: [{ path, start: 0, end: 8 }] }],
    ranges.map((range, i) => ({ sourceFindingId: String(i), citations: [{ path, ...range }] })));
  expect(candidates()).toMatchObject([{ scannerHits: ["0", "1"], affectedRanges: [first, second] }]);
  expect(candidates({ start: 2, end: 5 })).toMatchObject([{ scannerHits: ["1"], affectedRanges: [second], findingsCiting: [] }]);
  expect(candidates(second)).toMatchObject([{ scannerHits: ["0"], affectedRanges: [first] }]);
  expect(candidates(first, second)).toEqual([]);
  expect(candidates({ start: 1, end: 7 })).toEqual([]);
});
