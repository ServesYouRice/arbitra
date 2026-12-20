import { describe, expect, it } from "vitest";
import { isDraftPlan } from "../../src/pages/run/PlanCard.js";

const DONE = { state: "COMPLETED", questions: 0, reasons: [] as readonly string[] };

describe("when a plan is called a draft", () => {
  it("is ready for a finished run with nothing left open", () => {
    expect(isDraftPlan(DONE)).toBe(false);
    // Not read yet: nothing says it is a draft.
    expect(isDraftPlan({ ...DONE, state: null })).toBe(false);
  });

  it("is a draft while a question blocks it or its run did not complete", () => {
    expect(isDraftPlan({ ...DONE, questions: 1 })).toBe(true);
    for (const state of ["BLOCKED", "FAILED", "CANCELLED", "SUSPENDED_BUDGET"]) expect(isDraftPlan({ ...DONE, state })).toBe(true);
  });

  it.each(["blocking_plan_questions", "blocking_critic_feedback", "degraded_critic_coverage"])("is a draft for %s alone", (reason) => {
    expect(isDraftPlan({ ...DONE, reasons: [reason] })).toBe(true);
  });

  // Nearly every audit reads less than everything and leaves some issues unsettled: "Needs you" says so.
  it.each(["degraded_coverage", "unresolved_issues"])("is not a draft for %s alone", (reason) => {
    expect(isDraftPlan({ ...DONE, reasons: [reason] })).toBe(false);
  });
});
