import { describe, expect, it } from "vitest";
import type { AuditorProgress } from "@arbitra/schemas/run-progress.js";
import type { Orchestrator } from "../src/orchestrator.js";
import type { DetectedEnvironment } from "../src/environment.js";
import { runReport, runSummaryReport } from "../src/run-report.js";

const yieldOf = (auditorId: string, modelId: string, findings: number) => ({ auditorId, modelId, findings, confirmed: 3, confirmedAlone: 1, discoveryTokens: 2_400_000 });
const progressOf = (auditorId: string, coverage: AuditorProgress["coverage"]): AuditorProgress => ({ auditorId, modelId: null, partsRead: 0, partsDeclined: 0, findings: 0, finished: true, coverage });

/** The parts of an orchestrator a run's report reads. */
function orchestrator(auditors: readonly AuditorProgress[], planResults: unknown = null, missed: unknown = null): Orchestrator {
  return {
    overview: async () => ({ mode: "audit", workflowId: "audit-balanced", state: "COMPLETED", reason: null, live: false, gate: null, createdAt: null, updatedAt: null, scope: {}, configuration: null }),
    modelTraces: async () => [],
    metrics: async () => ({ confirmedYield: { candidates: 9, confirmed: 6, confirmedBySeverity: {}, rejected: 1, unsettled: 1, acceptedUnchecked: 0, notChecked: 1, tokens: null, tokensPerConfirmed: null, missed,
      auditors: [yieldOf("auditor-a", "claude-opus-5-5", 40), yieldOf("auditor-b", "gemini-3.8-flash-medium", 7), yieldOf("auditor-c", "gpt-6.1-sol", 12)] }, planResults }),
    progress: async () => ({ auditors }),
    keepAwake: () => null,
    slept: async () => [],
  } as unknown as Orchestrator;
}

describe("a run's report", () => {
  it("says how many of its units each finder answered, and why the rest were not examined", async () => {
    // Observed live (October 26, 2026, agy 1.4.7): Gemini answered 4 of the 32 units Claude audited, and no line of the report said so.
    const text = await runReport(orchestrator([progressOf("auditor-a", { units: 32, answered: 32, notExamined: {} }), progressOf("auditor-b", { units: 32, answered: 27, notExamined: { reply_rejected: 2, provider_failed: 3 } }),
      progressOf("auditor-c", null)]), "run-1", null, "test");
    const lines = text.split("\n");
    expect(lines).toContain("  auditor-a (claude-opus-5-5): 40 findings · 3 confirmed · 1 confirmed that no other auditor found · 32 of 32 units answered · discovery 2.4M tokens");
    expect(lines).toContain("  auditor-b (gemini-3.8-flash-medium): 7 findings · 3 confirmed · 1 confirmed that no other auditor found · 27 of 32 units answered (5 not examined: provider_failed 3, reply_rejected 2) · discovery 2.4M tokens");
    // A run that recorded no units says nothing of them, rather than a number it cannot know.
    expect(lines).toContain("  auditor-c (gpt-6.1-sol): 12 findings · 3 confirmed · 1 confirmed that no other auditor found · discovery 2.4M tokens");
  });

  it("says how much the finders probably missed, and nothing of it for scripted detectors", async () => {
    const lines = (await runReport(orchestrator([], null, { status: "too_few_shared", shared: 2 }), "run-1", null, "test")).split("\n");
    expect(lines).toContain("  missed: No estimate for this run. It compares what the models found, and 2 of the 6 confirmed issues were found by more than one model. It takes 7 to tell.");
    expect(await runReport(orchestrator([]), "run-1", null, "test")).not.toContain("missed:");
  });

  it("says what a verification question cost: its calls, tool calls, and what the first call and the later calls took from the cache", async () => {
    // A question's first call wrote 48,000 tokens to the cache and read none in a recorded run of 197 questions (October 31, 2026).
    const trace = (activityId: string, input: number, read: number, written: number, tools: number, errors = 0) => ({ activityId, nodeId: "verification", outcome: "success", durationMs: 1_000, modelId: "m", error: null, refusal: null,
      tokenUsage: { inputTokens: input, outputTokens: 100, cacheReadTokens: read, cacheWriteTokens: written }, toolCallCount: tools, toolCallErrors: errors });
    const traces = [trace("verification/C-1/question/turn-0", 40_000, 0, 40_000, 2), trace("verification/C-1/question/turn-1", 42_000, 40_000, 2_000, 1, 1), trace("verification/C-1/question/turn-2", 43_000, 42_000, 1_000, 0),
      trace("verification/C-2/question/turn-0", 20_000, 4_000, 16_000, 0), trace("planner/turn-0", 9_000, 0, 9_000, 0)];
    const lines = (await runReport({ ...orchestrator([]), modelTraces: async () => traces } as unknown as Orchestrator, "run-1", null, "test")).split("\n");
    const at = lines.indexOf("verification questions");
    expect(lines.slice(at, at + 4)).toEqual(["verification questions", "  2 questions · 4 calls (2.0 a question) · 3 tool calls (1 failed)",
      "  first call of a question: 30K tokens in, 2K read from the cache, 28K written to it", "  later calls: 43K tokens in, 41K read from the cache, 2K written to it"]);
    expect(lines.some((line) => line.startsWith("verification questions") && lines.indexOf(line) !== at)).toBe(false);
  });

  it("says how many calls reported no tokens beside each total, and never counts them as 0", async () => {
    const trace = (nodeId: string, turn: number, input: number | null) => ({ activityId: `${nodeId}/q-1/turn-${turn}`, nodeId, outcome: input === null ? "error" : "success", durationMs: 60_000, modelId: "m", error: null, refusal: null,
      tokenUsage: input === null ? null : { inputTokens: input, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 } });
    const traces = [trace("auditor-a", 0, 900), trace("auditor-a", 1, null), trace("critic", 0, null), trace("planner", 0, 900), trace("verification", 0, 40_000), trace("verification", 1, 50_000), trace("verification", 2, null)];
    const lines = (await runReport({ ...orchestrator([]), modelTraces: async () => traces } as unknown as Orchestrator, "run-1", null, "test")).split("\n");
    expect(lines).toContain("  auditor-a: 2 calls · 1 failed · 2 call-minutes · 1000 tokens (1 of 2 calls reported none)");
    expect(lines).toContain("  critic: 1 calls · 1 failed · 1 call-minutes · tokens not recorded");
    expect(lines).toContain("  planner: 1 calls · 0 failed · 1 call-minutes · 1000 tokens");
    expect(lines).toContain("  later calls: 50K tokens in, 0 read from the cache, 0 written to it (1 of 2 calls reported none)");
    expect(lines.some((line) => line.startsWith("  auditor-a (claude-opus-5-5)") && line.endsWith("discovery 2.4M tokens (1 of 2 calls reported none)"))).toBe(true);
  });

  it("says a saved plan has not been carried out yet, rather than counting zero results", async () => {
    // Observed (October 27, 2026, the MacBook run's report): a plan just saved read "0 of 111 issues reported · fixed 0 · ...".
    const saved = { issues: 111, reported: 0, provenByFailingTest: 0, notProvenByTest: 0, checkedEndToEnd: 0, results: { fixed: 0, not_reproducible: 0 }, foundWhileFixing: { reported: 0, provenByFailingTest: 0 } };
    const lines = (await runReport(orchestrator([], saved), "run-1", null, "test")).split("\n");
    expect(lines).toContain("  not yet: none of the plan's 111 issues has a result");
    expect(lines.some((line) => line.includes("0 of 111 issues reported"))).toBe(false);
  });

  it("says how many results entries break the plan's rules, and nothing when none does", async () => {
    const carried = { issues: 4, reported: 3, provenByFailingTest: 1, notProvenByTest: 1, checkedEndToEnd: 0, results: { fixed: 3 }, foundWhileFixing: { reported: 0, provenByFailingTest: 0 }, invalid: 2 };
    const lines = (await runReport(orchestrator([], carried), "run-1", null, "test")).split("\n");
    expect(lines).toContain("  2 entries break the rules of the plan's check-results.mjs; a field of the wrong type counts as not recorded");
    const clean = (await runReport(orchestrator([], { ...carried, invalid: 0 }), "run-1", null, "test")).split("\n");
    expect(clean.some((line) => line.includes("check-results.mjs"))).toBe(false);
  });
});

describe("the short problem report", () => {
  it("holds only named fields: no paths, scope, key names, times, endpoint model names or provider messages", async () => {
    const trace = (nodeId: string, code: string, message: string) => ({ activityId: `${nodeId}/1`, nodeId, outcome: "error", durationMs: 1, modelId: "m", error: { code, message }, refusal: null, tokenUsage: null });
    const run = { ...orchestrator([]),
      overview: async () => ({ mode: "audit", workflowId: "audit-deep", state: "FAILED", reason: "Error: RUN_REPOSITORY_CHANGED: /Users/me/clinic-app/src/patients.ts changed", live: false, gate: null,
        createdAt: "2026-12-01T08:00:00.000Z", updatedAt: null, scope: { include: ["clinic-app/private"] }, repository: "/Users/me/clinic-app",
        configuration: { auditDepth: "deep", models: { "auditor-a": { modelId: "claude-opus-5-5", transport: "claude-code-cli" }, "our-clinic-model": { modelId: "clinic-llama", transport: "openai-chat" } } } }),
      modelTraces: async () => [trace("verification", "ProviderInvocationFailure", "Provider openai failed: patient Jane Roe, /srv/clinic"), trace("verification", "ProviderInvocationFailure", "Provider openai failed: another"), trace("clinic-custom-step", "Error", "CLI_MODEL_UNAVAILABLE: x")],
    } as unknown as Orchestrator;
    const environment = { checkedAt: "2026-12-01T08:00:00.000Z", platform: "win32 x64", node: "v22.13.0", apiKeys: { ANTHROPIC_API_KEY: true },
      clis: [{ transport: "codex-cli", name: "Codex CLI", path: "C:\\Users\\me\\codex.exe", version: "0.50.0", state: "not_signed_in", note: "not signed in as someone@example.com", fix: null }] } as unknown as DetectedEnvironment;
    expect((await runSummaryReport(run, "run-1", environment, "0.3.1")).split("\n")).toEqual([
      "arbitra problem report", "build 0.3.1", "machine win32 x64 · node v22.13.0", "  Codex CLI: not signed in 0.50.0", "",
      "run: audit · deep depth · FAILED · RUN_REPOSITORY_CHANGED", "  auditor-a: claude-opus-5-5 via claude-code-cli", "  model: a model on another endpoint",
      "model calls: 3 · 3 failed", "  verification error ProviderInvocationFailure × 2", "  another stage error Error CLI_MODEL_UNAVAILABLE × 1"]);
  });
});

it("counts missing input, output and cache measurements independently in printed totals and means", async () => {
  const trace = (id: string, inputTokens: number | null, outputTokens: number | null, cacheReadTokens: number | null) => ({
    activityId: `verification/${id}/turn-0`, nodeId: "verification", outcome: "success", durationMs: 60_000,
    tokenUsage: { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens: null },
  });
  const report = async (traces: ReturnType<typeof trace>[]) => (await runReport({
    ...orchestrator([]), modelTraces: async () => traces,
  } as unknown as Orchestrator, "run-1", null, "test")).split("\n");
  const mixed = await report([trace("a", 900, null, 0), trace("b", null, 100, 400), trace("c", 100, 0, null)]);
  expect(mixed).toContain("  verification: 3 calls · 0 failed · 3 call-minutes · 1100 tokens (1 of 3 missing input, 1 of 3 missing output)");
  expect(mixed).toContain("  first call of a question: 500 tokens in (1 of 3 missing), 200 read from the cache (1 of 3 missing), unknown written to it");
  const none = await report([trace("a", null, null, null)]);
  expect(none).toContain("  verification: 1 calls · 0 failed · 1 call-minutes · tokens not recorded");
  expect(none).toContain("  first call of a question: tokens not recorded");
  const zero = await report([trace("a", 0, 0, 0)]);
  expect(zero).toContain("  verification: 1 calls · 0 failed · 1 call-minutes · 0 tokens");
  expect(zero).toContain("  first call of a question: 0 tokens in, 0 read from the cache, unknown written to it");
});
