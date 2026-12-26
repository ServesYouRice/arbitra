import { describe, expect, it } from "vitest";
import { citedFiles, groupedAnswers, MINIMUM_SHARED_SHARE, verificationGroups, type GroupableQuestion } from "../src/verification-groups.js";

const SIZES: Readonly<Record<string, number>> = { "lib/a.ex": 30_000, "lib/b.ex": 20_000, "lib/c.ex": 6_000, "lib/d.ex": 50_000, "lib/huge.ex": 90_000, "lib/small.ex": 1_000 };
const question = (candidateId: string, places: readonly (readonly [string, number, number])[], checker = "verifier"): GroupableQuestion => ({ candidateId, checker, locations: places.map(([path, startLine, endLine]) => ({ path, startLine, endLine })) });
const options = (perCall: number, more: Partial<Parameters<typeof verificationGroups<GroupableQuestion>>[1]> = {}) => ({ perCall, fileSize: (path: string) => SIZES[path] ?? 0, maximumSourceSize: 60_000, ...more });
const ids = (groups: readonly (readonly GroupableQuestion[])[]) => groups.map((group) => group.map(({ candidateId }) => candidateId));

describe("verification question groups", () => {
  it("names the file a question cites the most lines of as its primary file", () => {
    expect(citedFiles([{ path: "lib/b.ex", startLine: 1, endLine: 4 }, { path: "lib/a.ex", startLine: 10, endLine: 30 }, { path: "lib/b.ex", startLine: 9, endLine: 9 }])).toEqual({ paths: ["lib/a.ex", "lib/b.ex"], primary: "lib/a.ex" });
    // Equal lines: the first by path, so the choice does not follow the order the finder listed its places in.
    expect(citedFiles([{ path: "lib/b.ex", startLine: 1, endLine: 2 }, { path: "lib/a.ex", startLine: 5, endLine: 6 }]).primary).toBe("lib/a.ex");
    expect(citedFiles([])).toEqual({ paths: [], primary: undefined });
  });

  it("puts questions that cite the same file in one call, up to the number a call takes", async () => {
    const questions = [question("C-1", [["lib/a.ex", 1, 9]]), question("C-2", [["lib/b.ex", 1, 9]]), question("C-3", [["lib/a.ex", 40, 60]]), question("C-4", [["lib/a.ex", 70, 80]]), question("C-5", [["lib/a.ex", 90, 95]])];
    expect(ids(await verificationGroups(questions, options(3)))).toEqual([["C-1", "C-3", "C-4"], ["C-2"], ["C-5"]]);
    expect(ids(await verificationGroups(questions, options(2)))).toEqual([["C-1", "C-3"], ["C-2"], ["C-4", "C-5"]]);
    expect(ids(await verificationGroups(questions, options(1)))).toEqual([["C-1"], ["C-2"], ["C-3"], ["C-4"], ["C-5"]]);
  });

  it("keeps apart questions whose cited files overlap only weakly", async () => {
    // C-2 shares the small file with C-1 but would add 50,000 characters to read it: 1,000 of 81,000 shared.
    const weak = [question("C-1", [["lib/a.ex", 1, 9], ["lib/small.ex", 1, 3]]), question("C-2", [["lib/d.ex", 1, 9], ["lib/small.ex", 1, 3]])];
    expect(ids(await verificationGroups(weak, options(3)))).toEqual([["C-1"], ["C-2"]]);
    // Sharing the larger part is enough: 30,000 of 36,000.
    const strong = [question("C-1", [["lib/a.ex", 1, 9]]), question("C-2", [["lib/a.ex", 20, 29], ["lib/c.ex", 1, 3]])];
    expect(30_000 / 36_000).toBeGreaterThanOrEqual(MINIMUM_SHARED_SHARE);
    expect(ids(await verificationGroups(strong, options(3)))).toEqual([["C-1", "C-2"]]);
    // A question that cites no file shares none.
    expect(ids(await verificationGroups([question("C-1", []), question("C-2", [])], options(3)))).toEqual([["C-1"], ["C-2"]]);
  });

  it("takes a question with the same primary file before one that only shares more", async () => {
    const questions = [question("C-1", [["lib/a.ex", 1, 40], ["lib/b.ex", 1, 4]]),
      // Shares both files, but its claim is about lib/b.ex.
      question("C-2", [["lib/a.ex", 1, 2], ["lib/b.ex", 1, 30]]),
      // Shares only lib/a.ex, which is also what its claim is about.
      question("C-3", [["lib/a.ex", 50, 90]])];
    expect(ids(await verificationGroups(questions, options(2)))).toEqual([["C-1", "C-3"], ["C-2"]]);
    expect(ids(await verificationGroups(questions, options(3)))).toEqual([["C-1", "C-2", "C-3"]]);
  });

  it("groups only questions the same checker answers", async () => {
    const questions = [question("C-1", [["lib/a.ex", 1, 9]], "verifier"), question("C-2", [["lib/a.ex", 20, 29]], "medium-verifier"), question("C-3", [["lib/a.ex", 40, 49]], "verifier"), question("C-4", [["lib/a.ex", 60, 69]], "medium-verifier")];
    expect(ids(await verificationGroups(questions, options(3)))).toEqual([["C-1", "C-3"], ["C-2", "C-4"]]);
  });

  it("stays within the bound on a group's source, and lets a question over it take only what adds nothing", async () => {
    // lib/a.ex and lib/d.ex together are 80,000 characters: over the bound, though C-2 shares most of what it reads.
    const over = [question("C-1", [["lib/a.ex", 1, 9], ["lib/d.ex", 1, 9]]), question("C-2", [["lib/d.ex", 20, 29], ["lib/b.ex", 1, 9]]), question("C-3", [["lib/d.ex", 40, 49]])];
    expect(ids(await verificationGroups(over, options(3)))).toEqual([["C-1", "C-3"], ["C-2"]]);
    // A question alone over the bound is still asked, and a second claim about the same file joins it: nothing more is read.
    const huge = [question("C-1", [["lib/huge.ex", 1, 9]]), question("C-2", [["lib/huge.ex", 50, 59]]), question("C-3", [["lib/huge.ex", 70, 79], ["lib/c.ex", 1, 2]])];
    expect(ids(await verificationGroups(huge, options(3)))).toEqual([["C-1", "C-2"], ["C-3"]]);
  });

  it("leaves out a question whose joint call does not fit, and goes on to the next", async () => {
    const questions = [question("C-1", [["lib/a.ex", 1, 9]]), question("C-2", [["lib/a.ex", 20, 29]]), question("C-3", [["lib/a.ex", 40, 49]])];
    const tried: string[][] = [];
    const groups = await verificationGroups(questions, options(3, { fits: (group) => { tried.push(group.map(({ candidateId }) => candidateId)); return !group.some(({ candidateId }) => candidateId === "C-2") || group.length === 1; } }));
    expect(ids(groups)).toEqual([["C-1", "C-3"], ["C-2"]]);
    // A candidate refused for a group is not tried for it again.
    expect(tried).toEqual([["C-1", "C-2"], ["C-1", "C-3"]]);
  });

  it("sizes a group by what its call carries when the caller says so", async () => {
    // With windows, two claims about one large file carry less than the whole file each.
    const questions = [question("C-1", [["lib/huge.ex", 1, 9], ["lib/b.ex", 1, 2]]), question("C-2", [["lib/huge.ex", 50, 59], ["lib/c.ex", 1, 2]])];
    expect(ids(await verificationGroups(questions, options(3)))).toEqual([["C-1"], ["C-2"]]);
    expect(ids(await verificationGroups(questions, options(3, { sourceSize: (group) => 12_000 * group.length })))).toEqual([["C-1", "C-2"]]);
  });

  it("gives the same groups for the same questions, each question in exactly one, in the questions' order", async () => {
    const questions = Array.from({ length: 40 }, (_, index) => question(`C-${String(index).padStart(2, "0")}`, [[["lib/a.ex", "lib/b.ex", "lib/c.ex", "lib/d.ex"][(index * 7) % 4] as string, index + 1, index + 5], ...(index % 3 === 0 ? [["lib/small.ex", 1, 2] as const] : [])], index % 5 === 0 ? "medium-verifier" : "verifier"));
    const first = ids(await verificationGroups(questions, options(3)));
    expect(ids(await verificationGroups(questions, options(3)))).toEqual(first);
    expect(first.flat().sort()).toEqual(questions.map(({ candidateId }) => candidateId));
    expect(first.every((group) => group.length >= 1 && group.length <= 3 && [...group].sort().join() === group.join())).toBe(true);
    // Groups come in the order of their first question.
    expect(first.map(([head]) => head)).toEqual([...first.map(([head]) => head)].sort());
    await expect(verificationGroups([questions[0] as GroupableQuestion, questions[0] as GroupableQuestion], options(3))).rejects.toThrow("VERIFICATION_GROUPS_DUPLICATE_QUESTION");
  });
});

describe("a grouped reply read claim by claim", () => {
  const known = (id: string) => new Set(id === "C-1" ? ["evidence-1", "evidence-2"] : id === "C-2" ? ["evidence-3"] : ["evidence-4"]);
  const answer = (candidateId: string, evidenceIds: readonly string[], outcome = "CONFIRMED") => ({ candidateId, outcome, evidenceIds, confidence: 0.8, reason: `about ${candidateId}` });

  it("keeps each claim's own answer when every claim has exactly one", () => {
    const answers = [answer("C-2", ["evidence-3"], "REJECTED"), answer("C-1", ["evidence-2"])];
    expect(groupedAnswers(["C-1", "C-2"], answers, known)).toEqual([{ answer: answers[1] }, { answer: answers[0] }]);
  });

  it("leaves a claim unanswered when its answer is missing, repeated or rests on another claim's evidence, and never fills it from a neighbour", () => {
    const answers = [answer("C-1", ["evidence-3"]), answer("C-2", ["evidence-3"]), answer("C-2", ["evidence-3"], "REJECTED"), answer("C-9", ["evidence-1"])];
    const read = groupedAnswers(["C-1", "C-2", "C-3"], answers, known);
    expect(read.map((entry) => "unanswered" in entry ? entry.unanswered.split(":")[0] : "answered")).toEqual(["INVALID_VERIFICATION_EVIDENCE", "VERIFICATION_GROUP_ANSWER_REPEATED", "VERIFICATION_GROUP_ANSWER_MISSING"]);
  });

  it("accepts an abstention without evidence and refuses a verdict without any", () => {
    const read = groupedAnswers(["C-1", "C-2"], [answer("C-1", [], "STILL_NEEDS_VERIFICATION"), answer("C-2", [], "REJECTED")], known);
    expect("answer" in (read[0] ?? {})).toBe(true);
    expect(read[1]).toEqual({ unanswered: "INVALID_VERIFICATION_EVIDENCE: the answer cites no evidence" });
  });
});
