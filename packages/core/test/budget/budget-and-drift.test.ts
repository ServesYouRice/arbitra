import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { BudgetGate } from "../../src/budget/budget.js";
import { estimateRun, type ResolvedEstimateConfig, type SnapshotSummary } from "../../src/budget/estimate.js";
import { planResumeAfterSuspension, projectedState, resumeState, RunSuspendedError, suspendForBudget } from "../../src/runner/suspension.js";

const snapshot: SnapshotSummary = { selectedFiles: 120, selectedBytes: 400_000, languageCount: 2 };

describe("budget preflight, suspension and configuration drift", () => {
  it("uses the sole estimator for display and enforcement and suspends before dispatch", () => {
    const config = fixtureConfig({ maximumTokens: 5_000, maximumCostUsd: 1 });
    const displayed = estimateRun(config, snapshot);
    const verdict = new BudgetGate().preflight(config, snapshot);
    expect(verdict.estimate).toEqual(displayed);
    expect(verdict.status).toBe("suspend");
    let providerCalls = 0;
    try {
      if (verdict.status === "suspend") suspendForBudget(verdict, ["completed-a"]);
      providerCalls += 1;
    } catch (error) {
      expect(error).toBeInstanceOf(RunSuspendedError);
      expect(projectedState(error)).toBe("SUSPENDED_BUDGET");
      const suspension = (error as RunSuspendedError).suspension;
      expect(suspension.completedActivityIds).toEqual(["completed-a"]);
      expect(resumeState(suspension, false)).toBe("SUSPENDED_BUDGET");
      expect(resumeState(suspension, true)).toBe("CREATED");
      const resumePlan = planResumeAfterSuspension(suspension, ["completed-a", "pending-b"]);
      expect(resumePlan).toEqual([
        { activityId: "completed-a", action: "replay" },
        { activityId: "pending-b", action: "execute" },
      ]);
      expect(resumePlan.filter(({ action }) => action === "execute")).toHaveLength(1);
    }
    expect(providerCalls).toBe(0);
  });

  it("labels unknown prices unknown rather than zero under a hard cap", () => {
    const config = fixtureConfig({ maximumTokens: null, maximumCostUsd: 1 }, null);
    const verdict = new BudgetGate().preflight(config, snapshot);
    expect(verdict.estimate.cost).toEqual({ minimum: null, maximum: null, currency: "USD" });
    expect(verdict.estimate.uncertainty).toContain("unknown_price:provider-a");
    expect(verdict).toMatchObject({ status: "suspend", reasons: ["cost_unknown_under_hard_cost_budget"] });
  });

  it("rejects direct transport imports from workflow and harness production code", async () => {
    const root = resolve(import.meta.dirname, "../../../..");
    const files = [
      ...await sourceFiles(resolve(root, "packages/workflow/src")),
      ...await sourceFiles(resolve(root, "packages/harness/src")),
    ];
    const offenders: string[] = [];
    for (const path of files) {
      const content = await readFile(path, "utf8");
      if (/providers\/src\/transports|@arbitra\/providers\/transports|\.send\(.*Transport/iu.test(content)) offenders.push(path);
    }
    expect(offenders).toEqual([]);
  });
});

function fixtureConfig(budget: ResolvedEstimateConfig["budget"], price: number | null = 10): ResolvedEstimateConfig {
  return {
    calls: [{ stage: "discovery", providerId: "provider-a", calls: 3,
      inputTokensPerCall: { minimum: 1_000, maximum: 2_000 }, outputTokensPerCall: { minimum: 500, maximum: 1_000 },
      inputUsdPerMillionTokens: price, outputUsdPerMillionTokens: price }],
    budget, allowDownscale: false,
  };
}

async function sourceFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(entries.map((entry) => entry.isDirectory()
    ? sourceFiles(resolve(directory, entry.name)) : Promise.resolve(entry.name.endsWith(".ts") ? [resolve(directory, entry.name)] : [])));
  return nested.flat();
}

describe("feasible preflight recommendations", () => {
  const plan = (calls: number, tokens: number, price: number | null) => ({
    stage: "review", providerId: "reader", calls,
    inputTokensPerCall: { minimum: tokens, maximum: tokens }, outputTokensPerCall: { minimum: 0, maximum: 0 },
    inputUsdPerMillionTokens: price, outputUsdPerMillionTokens: 0,
  });
  const check = (calls: ResolvedEstimateConfig["calls"], maximumTokens: number | null, maximumCostUsd: number | null, allowDownscale = true) =>
    new BudgetGate().preflight({ calls, budget: { maximumTokens, maximumCostUsd }, allowDownscale }, snapshot);

  it.each([null, 5000, 1500])("suspends unknown cost even with downscaling and token cap %s", (cap) => {
    const verdict = check([plan(3, 1000, null)], cap, 1);
    expect(verdict).toMatchObject({ status: "suspend", reasons: expect.arrayContaining(["cost_unknown_under_hard_cost_budget"]) });
    expect(() => suspendForBudget(verdict)).toThrow(RunSuspendedError);
  });

  it("suspends when no individual call fits both caps", () => {
    const verdict = check([plan(1, 10000, 1), plan(1, 1000, 100)], 6000, 0.06);
    expect(verdict).toMatchObject({ status: "suspend", reasons: ["maximum_token_budget_exceeded", "maximum_cost_budget_exceeded"] });
    expect(() => suspendForBudget(verdict)).toThrow(RunSuspendedError);
  });

  it("counts fitting groups without expanding calls or ignoring zero caps", () => {
    const small = plan(4, 1000, 10);
    expect(check([plan(1, 10000, 1), small], 6000, 0.06)).toMatchObject({ status: "downscale", maximumCalls: 4 });
    expect(check([small], 6000, 0.06).status).toBe("within_budget");
    expect(check([small], 3000, 0.02)).toMatchObject({ status: "downscale", maximumCalls: 2 });
    expect(check([small], 3000, 0.02, false).status).toBe("suspend");
    expect(check([plan(4, 1000, null)], 3000, null)).toMatchObject({ status: "downscale", maximumCalls: 3 });
    expect(check([small, plan(1_000_000_000, 0, 0)], 0, 0)).toMatchObject({ status: "downscale", maximumCalls: 1_000_000_000 });
    expect(check([small, plan(3, 100, 0)], null, 0)).toMatchObject({ status: "downscale", maximumCalls: 3 });
  });

  it("enforces a zero cost cap before display rounding", () => {
    expect(check([plan(1, 1, 0.1)], null, 0).status).toBe("suspend");
  });
});
