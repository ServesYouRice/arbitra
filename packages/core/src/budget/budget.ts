import { estimateRun, type ResolvedEstimateConfig, type RunEstimate, type SnapshotSummary } from "./estimate.js";

export type BudgetVerdict =
  | { readonly status: "within_budget"; readonly estimate: RunEstimate }
  /** maximumCalls is feasible, but for mixed plans it may be below the true maximum. */
  | { readonly status: "downscale"; readonly estimate: RunEstimate; readonly maximumCalls: number; readonly reasons: readonly string[] }
  | { readonly status: "suspend"; readonly estimate: RunEstimate; readonly reasons: readonly string[] };

export class BudgetGate {
  preflight(config: ResolvedEstimateConfig, snapshot: SnapshotSummary): BudgetVerdict {
    const estimate = estimateRun(config, snapshot);
    const reasons: string[] = [];
    if (config.budget.maximumTokens !== null && estimate.tokens.maximum > config.budget.maximumTokens) reasons.push("maximum_token_budget_exceeded");
    const costCap = config.budget.maximumCostUsd === null ? null : config.budget.maximumCostUsd * 1_000_000;
    if (costCap !== null) {
      if (estimate.cost.maximum === null) {
        reasons.push("cost_unknown_under_hard_cost_budget");
        return Object.freeze({ status: "suspend", estimate, reasons: Object.freeze(reasons) });
      }
      const maximum = estimate.fanOut.reduce((sum, plan) => sum + plan.calls * (plan.maximumMicroUsdPerCall ?? 0), 0);
      if (maximum > costCap) reasons.push("maximum_cost_budget_exceeded");
    }
    if (reasons.length === 0) return Object.freeze({ status: "within_budget", estimate });
    if (config.allowDownscale) {
      const maximumCalls = feasibleCalls(estimate, config.budget.maximumTokens, costCap);
      if (maximumCalls > 0) return Object.freeze({ status: "downscale", estimate, maximumCalls, reasons: Object.freeze(reasons) });
    }
    return Object.freeze({ status: "suspend", estimate, reasons: Object.freeze(reasons) });
  }
}

function share(amount: number, cap: number | null): number {
  if (cap === null || amount === 0) return 0;
  return cap === 0 ? Infinity : amount / cap;
}

function capacity(remaining: number | null, amount: number): number {
  if (remaining === null || amount === 0) return Infinity;
  const count = Math.floor(remaining / amount);
  return count * amount > remaining ? count - 1 : count;
}

/** Prefer calls using the smallest share of their tighter cap. Take each group in bulk. */
function feasibleCalls(estimate: RunEstimate, tokens: number | null, microUsd: number | null): number {
  const groups = estimate.fanOut.map(({ calls, maximumTokensPerCall, maximumMicroUsdPerCall }) => {
    // Unknown prices have already suspended any cost-capped run.
    const cost = maximumMicroUsdPerCall ?? 0;
    const weight = Math.max(share(maximumTokensPerCall, tokens), share(cost, microUsd));
    return { calls, tokens: maximumTokensPerCall, cost, weight };
  });
  let total = 0;
  for (const group of groups.sort((a, b) => a.weight - b.weight)) {
    const count = Math.min(group.calls, capacity(tokens, group.tokens), capacity(microUsd, group.cost));
    if (count === 0) continue;
    total += count;
    if (tokens !== null) tokens -= count * group.tokens;
    if (microUsd !== null) microUsd -= count * group.cost;
  }
  return total;
}
