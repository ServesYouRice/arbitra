import { describe, expect, it } from "vitest";
import { missedEstimate, missedWords, roughly } from "../src/missed-estimate.js";

/** One entry an issue: `{ a: 45, b: 15, ab: 42 }` is 45 that a alone found, 15 that b alone found and 42 that both did. */
const issues = (counts: Readonly<Record<string, number>>): string[][] => Object.entries(counts).flatMap(([finders, count]) => Array.from({ length: count }, () => finders === "none" ? [] : [...finders]));

describe("how much a run's finders missed", () => {
  it("is Chapman's estimator for two finders: the desktop automation app's audit of October 24, 2026", () => {
    // 45 · 15 / (42 + 1) = 15.7, which is (87 + 1)(57 + 1) / (42 + 1) − 1 − 102.
    expect(missedEstimate(issues({ a: 45, b: 15, ab: 42 }))).toEqual({ status: "estimated", missed: 16, shared: 42 });
  });

  it("adds up the pairs of three finders, and takes what all three found for an issue seen, not for a pair", () => {
    // (20·10 + 20·5 + 10·5) / (12 + 4 + 3 + 1) = 17.5
    expect(missedEstimate(issues({ a: 20, b: 10, c: 5, ab: 12, ac: 4, bc: 3, abc: 30 }))).toEqual({ status: "estimated", missed: 18, shared: 49 });
    // A finder that found nothing of its own beside two that did changes nothing.
    expect(missedEstimate(issues({ a: 45, b: 15, ab: 41, abc: 1 }))).toEqual({ status: "estimated", missed: 16, shared: 42 });
  });

  it("comes to the truth where every issue is as easy to find, however unequal the finders", () => {
    // Of 1,000 issues a finds 60% and b 25%: 450 a alone, 100 b alone, 150 both, 300 neither.
    expect(missedEstimate(issues({ a: 450, b: 100, ab: 150 }))).toMatchObject({ status: "estimated", missed: 298 });
    // And stays under it where they are not: 500 easy ones as above, and 500 that a finds one time in ten and b one in twenty.
    expect(missedEstimate(issues({ a: 225 + 47, b: 50 + 22, ab: 75 + 3 }))).toMatchObject({ status: "estimated", missed: 248 });
  });

  it("takes off what a later step found that the finders had missed", () => {
    expect(missedEstimate(issues({ a: 45, b: 15, ab: 42, none: 6 }))).toEqual({ status: "estimated", missed: 10, shared: 42 });
    expect(missedEstimate(issues({ a: 45, b: 15, ab: 42, none: 40 }))).toEqual({ status: "estimated", missed: 0, shared: 42 });
  });

  it("gives no number where it cannot be trusted", () => {
    expect(missedEstimate([])).toEqual({ status: "one_finder" });
    expect(missedEstimate(issues({ a: 30 }))).toEqual({ status: "one_finder" });
    expect(missedEstimate(issues({ a: 30, b: 12, ab: 6 }))).toEqual({ status: "too_few_shared", shared: 6 });
    expect(missedEstimate(issues({ a: 30, b: 12, ab: 7 }))).toMatchObject({ status: "estimated" });
    // The property-management app's audit of November 21, 2026: about 1,500 by the count, on lists that hardly met.
    expect(missedEstimate(issues({ a: 142, b: 412, c: 31, ab: 49 }))).toEqual({ status: "mostly_missed", shared: 49 });
  });

  it("counts a finder once for an issue it reported twice", () => {
    expect(missedEstimate([...issues({ a: 44, b: 15, ab: 42 }), ["a", "a"]])).toEqual({ status: "estimated", missed: 16, shared: 42 });
  });

  it("says it in words, with no more digits than it can bear", () => {
    expect([0, 8, 16, 94, 98, 194, 1_513].map(roughly)).toEqual(["0", "8", "15", "95", "100", "190", "1,500"]);
    expect(missedWords({ status: "estimated", missed: 194, shared: 65 }, 292)).toEqual({ headline: "About 190 more were probably missed",
      note: "A rough count from how far the models' lists overlap: 65 of the 292 confirmed issues were found by more than one model. The true number may be much higher, because an issue every model overlooks leaves no trace." });
    expect(missedWords({ status: "estimated", missed: 1, shared: 9 }, 10).headline).toBe("About 1 more was probably missed");
    expect(missedWords({ status: "estimated", missed: 0, shared: 9 }, 10).headline).toBe("By this count, none was missed");
    expect(missedWords({ status: "mostly_missed", shared: 49 }, 634)).toEqual({ headline: "Perhaps more were missed than found",
      note: "Only 49 of the 634 confirmed issues were found by more than one model, too few to put a number on the rest. Either much is still hidden, or some issues are listed twice." });
    expect(missedWords({ status: "too_few_shared", shared: 1 }, 20).note).toBe("It compares what the models found, and 1 of the 20 confirmed issues was found by more than one model. It takes 7 to tell.");
    expect(missedWords({ status: "too_few_shared", shared: 0 }, 20).note).toBe("It compares what the models found, and none of the 20 confirmed issues were found by more than one model. It takes 7 to tell.");
    expect(missedWords({ status: "one_finder" }, 20)).toEqual({ headline: "No estimate for this run", note: "It compares the confirmed issues of at least two models, and this run has those of fewer." });
  });
});
