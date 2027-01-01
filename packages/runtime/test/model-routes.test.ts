import { ReplaySeed, type ReplayContract } from "../src/replay-contracts.js";
import { incrementalReport, IncrementalSeed, type IncrementalContract } from "../src/incremental-audit.js";
import { inputBytesPerToken } from "../src/context-budget.js";
import { providerExecutionSchema } from "@arbitra/schemas/provider-execution.js";
import { readFailure } from "../src/failure-kinds.js";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runConfigSchema } from "@arbitra/schemas/config.js";
import { TransportError, type HttpClient, type HttpRequest, type ProviderTransport, type TransportResponse } from "@arbitra/providers/transport-contract.js";
import { ProviderBudgetSuspendedError, ProviderInvocationFailure, ProviderUsageLimitError } from "@arbitra/providers/runtime.js";
import type { TransportFactory } from "@arbitra/providers/registry.js";
import { redactSecrets } from "@arbitra/security/redaction";
import { FINDER_LEFT_OUT, MAXIMUM_LIMIT_WAITS, ModelActivities, UsageLimitAfterWaitError } from "../src/model-activities.js";
import { LimitWaits, type WaitClock } from "../src/limit-waits.js";
import { committedUsd, leftUsd } from "../src/dollar-limit.js";
import { MODEL_ROUTES_KIND, ModelRoutes, type ModelRouteState } from "../src/model-routes.js";
import { RunStore } from "../src/run-store.js";
import { loadActivityTraces } from "@arbitra/persistence/trace.js";
import { FakeWaitClock } from "./wait-clock.js";

const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });

/** Usage worth $1.80 on Opus 5.5: 100K uncached input ($0.40), 200K cache writes ($1.00), 1M cache reads ($0.20), 10K output ($0.20). */
const PRICED_USAGE = { input_tokens: 100_000, cache_creation_input_tokens: 200_000, cache_read_input_tokens: 1_000_000, output_tokens: 10_000 };

/** An answer that broke off: its input is known, and what it had written is not. */
const CUT_STREAM = [{ type: "message_start", message: { id: "msg-0", usage: { input_tokens: 1_000, output_tokens: 1 } } }, { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }];

/** A reply of the stand-in CLI: an answer, or its usage limit resetting in `quotaInMs` (null: no reset given), with `detail` in its words. */
type CliReply = { readonly text: string } | { readonly quotaInMs: number | null; readonly gate?: Promise<void>; readonly detail?: string };

/**
 * Opus 5.5 two ways: through an API key (`opus-api`, the Anthropic Messages API answered by `send`) and through Claude
 * Code on a subscription (`opus-cc`, a stand-in transport that answers in order from `cli`).
 */
async function fixture(execution: Record<string, unknown> = {}, root?: string, extraSubscription = false, apiCeiling: number | null = null) {
  const directory = root ?? await mkdtemp(join(tmpdir(), "arbitra-model-routes-"));
  if (root === undefined) directories.push(directory);
  const example = JSON.parse(await readFile(new URL("../../../examples/audit-balanced.json", import.meta.url), "utf8")) as Record<string, unknown>;
  const original = runConfigSchema.parse(example);
  const template = original.models["auditor-a"];
  if (template === undefined) throw new Error("FIXTURE_MODEL_ABSENT");
  const opus = { ...template, provider: "anthropic", modelId: "claude-opus-5-5", family: "claude", independenceGroup: "anthropic", effort: { supported: ["low", "medium", "high", "xhigh", "max"], collapse: {}, params: {} } };
  const config = runConfigSchema.parse({ ...original, models: { ...(extraSubscription ? { "second-cc": { ...opus, transport: "claude-code-cli" } } : {}), "opus-api": { ...opus, transport: "anthropic-messages", limits: { ...opus.limits, maxOutputTokens: apiCeiling } }, "opus-cc": { ...opus, transport: "claude-code-cli" } }, workflow: {
    modelExecution: {
      endpoints: [{ id: "anthropic-api", providerId: "anthropic", transport: "anthropic-messages", endpoint: "https://api.anthropic.example/v1", apiKeyEnvVar: "FIXTURE_KEY" },
        { id: "claude-code", providerId: "anthropic", transport: "claude-code-cli", endpoint: "cli://claude-code", auth: "subscription_login" }],
      modelEndpoints: { ...(extraSubscription ? { "second-cc": "claude-code" } : {}), "opus-api": "anthropic-api", "opus-cc": "claude-code" }, maximumOutputTokens: 10, maximumTokens: 10_000_000,
      maximumRetries: 0, timeoutMs: 5_000, rateLimits: { anthropic: { rpm: 1000, tpm: 100_000_000, maxConcurrent: 8 } }, ...execution,
    },
  } });
  const store = new RunStore(directory, "run-1");
  let apiOut = false;
  // What the API's replies say they used (null: no usage), and a wait each reply takes first.
  let apiUsage: Record<string, number> | null = PRICED_USAGE;
  let apiDelayMs = 0;
  const send = vi.fn<HttpClient["send"]>(async (request: HttpRequest) => {
    if (apiDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, apiDelayMs));
    if (apiOut) return { status: 400, headers: {}, body: { type: "error", error: { type: "invalid_request_error", message: "Your credit balance is too low to access the Anthropic API." } } };
    const user = (request.body as { messages: { content: string }[] }).messages[0]?.content ?? "";
    return { status: 200, headers: {}, body: { id: "msg-1", content: [{ type: "text", text: JSON.stringify({ answer: `api:${user}` }) }], ...(apiUsage === null ? {} : { usage: apiUsage }) } };
  });
  const cli: CliReply[] = [];
  const cliCalls: string[] = [];
  const subscription: TransportFactory = () => ({ id: "claude-code-cli", async send(request): Promise<TransportResponse> {
    const user = request.messages.find(({ role }) => role === "user")?.content ?? "";
    cliCalls.push(user);
    const reply = cli.length > 1 ? cli.shift() : cli[0];
    if (reply !== undefined && "quotaInMs" in reply) {
      if (reply.gate !== undefined) await reply.gate;
      throw new TransportError("QUOTA", `CLI_USAGE_LIMIT_REACHED: the Claude Code subscription's usage allowance is exhausted${reply.quotaInMs === null ? "" : ` until ${new Date(Date.now() + reply.quotaInMs).toISOString()}`}${reply.detail === undefined ? "" : `: ${reply.detail}`}`, false, reply.quotaInMs);
    }
    return { text: JSON.stringify({ answer: `cc:${user}` }), structured: null, toolCalls: [], refusal: null, usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
      continuation: null, structuredOutputTier: "prompt_json", providerRequestId: null };
  } } satisfies ProviderTransport);
  const options = { client: { send }, credential: () => "fixture-credential", factories: { "claude-code-cli": subscription } };
  // A clock for the calls that wait in place for a usage limit; the computer's when none is given.
  const create = (waitClock?: WaitClock) => new ModelActivities(store, config, waitClock === undefined ? options : { ...options, waitClock });
  const routes = async (): Promise<ModelRouteState | null> => {
    const artifact = (await store.listArtifacts()).find(({ kind }) => kind === MODEL_ROUTES_KIND);
    return artifact === undefined ? null : JSON.parse((await store.readArtifact(artifact.artifactId)).content) as ModelRouteState;
  };
  const recorded = async (activityId: string, suffix = "") => {
    const kind = `model-activity-${createHash("sha256").update(JSON.stringify(activityId)).digest("hex")}${suffix}`;
    const artifact = (await store.listArtifacts()).find((item) => item.kind === kind);
    return artifact === undefined ? null : JSON.parse((await store.readArtifact(artifact.artifactId)).content) as Record<string, unknown>;
  };
  const answer = async (activityId: string) => await recorded(activityId) as { replayIdentity: string; answeredBy?: string; value: unknown } | null;
  const switches = async () => (await store.loadEvents()).filter((event) => event.t === "model_route_switched");
  const waits = async () => (await store.loadEvents()).filter((event) => event.t === "model_waiting" || event.t === "model_wait_ended");
  return { directory, store, config, options, send, cli, cliCalls, create, routes, answer, recorded, switches, waits, setApiOut: (value: boolean) => { apiOut = value; },
    setApiUsage: (value: Record<string, number> | null) => { apiUsage = value; }, setApiDelay: (ms: number) => { apiDelayMs = ms; } };
}

function request(activityId: string, modelProfileId = "opus-api") {
  return { activityId, modelProfileId, protocol: "targeted-verification@1", effort: "xhigh" as const, messages: [{ role: "user" as const, content: activityId }], signal: new AbortController().signal,
    schema: { parse(value: unknown) {
      if (typeof value !== "object" || value === null || !("answer" in value) || typeof value.answer !== "string") throw new Error("INVALID_ANSWER");
      return { answer: value.answer };
    } } };
}

describe("fallbacks between an API profile and a subscription profile of one model", () => {
  it("sends the rest of a stage already running to the subscription when the API credit runs out, calls in flight included", async () => {
    const f = await fixture({ fallbacks: { "opus-api": "opus-cc", "opus-cc": "opus-api" } });
    const activities = f.create();
    expect(await activities.invoke(request("verification/1"))).toEqual({ answer: "api:verification/1" });
    f.setApiOut(true);
    // Two calls in flight when the credit runs out: both are answered through Claude Code, and the switch is made once.
    expect(await Promise.all([activities.invoke(request("verification/2")), activities.invoke(request("verification/3"))])).toEqual([{ answer: "cc:verification/2" }, { answer: "cc:verification/3" }]);
    const asked = f.send.mock.calls.length;
    expect(await activities.invoke(request("verification/4"))).toEqual({ answer: "cc:verification/4" });
    expect(f.send).toHaveBeenCalledTimes(asked);
    const events = await f.switches();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ t: "model_route_switched", from: "opus-api", to: "opus-cc", reason: "credit_out", spentUsd: 1.8, effort: "xhigh" });
    expect(typeof events[0]?.at).toBe("string");
    expect(await f.routes()).toMatchObject({ spentUsd: { "opus-api": 1.8 }, out: { "opus-api": { reason: "credit_out", until: null } }, switches: [{ from: "opus-api", to: "opus-cc", reason: "credit_out" }] });
    expect((await f.answer("verification/2"))?.answeredBy).toBe("opus-cc");
    expect((await f.answer("verification/1"))?.answeredBy).toBeUndefined();
    // The run's trace says which model and transport answered, and what the API call cost.
    const traces = await loadActivityTraces(f.directory, "run-1");
    expect(traces.find(({ activityId }) => activityId === "verification/1")).toMatchObject({ transportId: "anthropic-messages", modelId: "claude-opus-5-5", costUsd: 1.8 });
    expect(traces.find(({ activityId }) => activityId === "verification/4")).toMatchObject({ transportId: "claude-code-cli", modelId: "claude-opus-5-5", costUsd: null });
  });

  it("goes on through the API key when the subscription's limit resets later than the run waits, and back once it has reset", async () => {
    // The clock moves only when the test moves it, so a slow machine cannot let the window reset between the first two
    // calls (it did once under a full parallel suite).
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    try {
      const f = await fixture({ fallbacks: { "opus-api": "opus-cc", "opus-cc": "opus-api" }, fallbackWaitMs: 100 });
      f.cli.push({ quotaInMs: 300 }, { text: "unused" });
      const activities = f.create();
      expect(await activities.invoke(request("critic/1", "opus-cc"))).toEqual({ answer: "api:critic/1" });
      const [switched] = await f.switches();
      expect(switched).toMatchObject({ from: "opus-cc", to: "opus-api", reason: "usage_limit", spentUsd: null });
      expect(Date.parse(switched?.resetsAt ?? "")).toBeGreaterThan(Date.now());
      expect(await activities.invoke(request("critic/2", "opus-cc"))).toEqual({ answer: "api:critic/2" });
      // Once the window has reset, the subscription answers again, and the run says so.
      vi.setSystemTime(Date.now() + 400);
      expect(await activities.invoke(request("critic/3", "opus-cc"))).toEqual({ answer: "cc:critic/3" });
      expect((await f.switches()).map(({ from, to, reason }) => `${from}>${to}:${reason}`)).toEqual(["opus-cc>opus-api:usage_limit", "opus-api>opus-cc:reset"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits in place for a subscription's limit that resets soon rather than pay for the API", async () => {
    const f = await fixture({ fallbacks: { "opus-cc": "opus-api" } });
    f.cli.push({ quotaInMs: 10 * 60_000 }, { text: "unused" });
    const clock = new FakeWaitClock();
    const answered = f.create(clock).invoke(request("critic/1", "opus-cc"));
    // Until a minute after the reset, and then the subscription answers.
    await vi.waitFor(() => { expect(clock.pending).toEqual([11 * 60_000]); });
    clock.advance(11 * 60_000);
    expect(await answered).toEqual({ answer: "cc:critic/1" });
    expect(f.send).not.toHaveBeenCalled();
    expect(await f.switches()).toEqual([]);
    // A limit with no reset time given, like a weekly one hours away, switches.
    f.cli.splice(0, f.cli.length, { quotaInMs: null });
    expect(await f.create().invoke(request("critic/2", "opus-cc"))).toEqual({ answer: "api:critic/2" });
    expect(await f.switches()).toMatchObject([{ from: "opus-cc", to: "opus-api", reason: "usage_limit" }]);
  });

  it("tells an optional step to wait only for a subscription's limit that resets within the wait, its own or its fallback's", async () => {
    // An optional step goes on without its model unless the run would wait for that model anyway (optional-steps.ts).
    // A call waits for such a limit in place, so a step meets one only from a call that could not wait for it.
    const f = await fixture({ fallbacks: { "opus-api": "opus-cc" }, fallbackWaitMs: 60_000 });
    const clock = new FakeWaitClock();
    const activities = f.create(clock);
    let asked = 0;
    const refused = async (profile: string): Promise<ProviderUsageLimitError> => {
      asked += 1;
      const error: unknown = await activities.invoke(request(`second-opinion/${asked}`, profile)).then(() => null, (failure: unknown) => failure);
      if (!(error instanceof ProviderUsageLimitError)) throw new Error("FIXTURE_NOT_REFUSED");
      return error;
    };
    const limit = (retryAfterMs: number | null) => new ProviderUsageLimitError("Provider anthropic reached its usage limit (QUOTA: CLI_USAGE_LIMIT_REACHED)", 1, retryAfterMs);
    expect(activities.waitsFor("opus-cc", limit(30_000))).toBe(true);
    // Out for longer than the run waits, or with no reset given: the step goes on without it, and no call waited.
    f.cli.splice(0, f.cli.length, { quotaInMs: 120_000 });
    expect(activities.waitsFor("opus-cc", await refused("opus-cc"))).toBe(false);
    f.cli.splice(0, f.cli.length, { quotaInMs: null });
    expect(activities.waitsFor("opus-cc", await refused("opus-cc"))).toBe(false);
    expect(clock.pending).toEqual([]);
    // The API key's credit is out and its fallback, the subscription, resets within the wait: the run waits for that.
    expect(activities.waitsFor("opus-api", limit(30_000))).toBe(true);
    // Met again after the call had waited as long as the run waits: not waited for again.
    expect(activities.waitsFor("opus-cc", new UsageLimitAfterWaitError(limit(30_000), 60_000))).toBe(false);
    // An API key with no fallback gives no reset, and is never waited for.
    const alone = await fixture();
    alone.setApiOut(true);
    const credit: unknown = await alone.create().invoke(request("second-opinion/api")).then(() => null, (failure: unknown) => failure);
    expect(credit).toBeInstanceOf(ProviderUsageLimitError);
    expect(alone.create().waitsFor("opus-api", credit as ProviderUsageLimitError)).toBe(false);
  });

  it("switches off the API at its dollar cap, counting cache writes and reads at their own prices", async () => {
    const f = await fixture({ fallbacks: { "opus-api": "opus-cc" }, maximumCostUsd: { "opus-api": 1.5 } });
    const activities = f.create();
    expect(await activities.invoke(request("planner/1"))).toEqual({ answer: "api:planner/1" });
    // $1.80 by the price of each kind of token; the same tokens at the plain input price would be $5.40.
    expect(await f.switches()).toMatchObject([{ from: "opus-api", to: "opus-cc", reason: "cost_cap", spentUsd: 1.8 }]);
    expect(await activities.invoke(request("planner/2"))).toEqual({ answer: "cc:planner/2" });
    expect(f.send).toHaveBeenCalledTimes(1);
  });

  it("pauses the run with a clear reason at the cap when there is no fallback, and goes on when a resume raises it", async () => {
    const f = await fixture({ maximumCostUsd: { "opus-api": 1.5 } });
    expect(await f.create().invoke(request("planner/1"))).toEqual({ answer: "api:planner/1" });
    expect(await f.switches()).toMatchObject([{ from: "opus-api", to: null, reason: "cost_cap", spentUsd: 1.8 }]);
    const paused = f.create().invoke(request("planner/2"));
    await expect(paused).rejects.toBeInstanceOf(ProviderBudgetSuspendedError);
    await expect(paused).rejects.toThrow(/^MODEL_COST_CAP_REACHED:opus-api: opus-api has spent \$1\.80 of its \$1\.50 cap and has no fallback\. The run pauses with its work kept; resume it with a higher cap/u);
    expect(f.send).toHaveBeenCalledTimes(1);
    // A resume with a higher cap: the same store, the cap raised. The answer already made is kept.
    const raised = await fixture({ maximumCostUsd: { "opus-api": 10 } }, f.directory);
    expect(await raised.create().invoke(request("planner/1"))).toEqual({ answer: "api:planner/1" });
    expect(raised.send).not.toHaveBeenCalled();
    expect(await raised.create().invoke(request("planner/2"))).toEqual({ answer: "api:planner/2" });
    expect((await raised.switches()).map(({ reason, to }) => `${reason}>${to}`)).toEqual(["cost_cap>null", "reset>opus-api"]);
  });

  it("goes on through the fallback after a resume, with every answer recorded before and after the switch kept", async () => {
    const f = await fixture({ fallbacks: { "opus-api": "opus-cc", "opus-cc": "opus-api" } });
    expect(await f.create().invoke(request("verification/1"))).toEqual({ answer: "api:verification/1" });
    f.setApiOut(true);
    expect(await f.create().invoke(request("verification/2"))).toEqual({ answer: "cc:verification/2" });
    const sent = f.send.mock.calls.length; const asked = f.cliCalls.length;
    // A resume builds its activities afresh: the switch is read from the run, and the API is not asked again.
    const resumed = f.create();
    expect(await resumed.invoke(request("verification/1"))).toEqual({ answer: "api:verification/1" });
    expect(await resumed.invoke(request("verification/2"))).toEqual({ answer: "cc:verification/2" });
    expect(f.send).toHaveBeenCalledTimes(sent); expect(f.cliCalls).toHaveLength(asked);
    expect(await resumed.invoke(request("verification/3"))).toEqual({ answer: "cc:verification/3" });
    expect(f.send).toHaveBeenCalledTimes(sent);
    expect(await f.switches()).toHaveLength(1);
  });

  it("keeps each call's replay identity whichever route answered it", async () => {
    const switched = await fixture({ fallbacks: { "opus-api": "opus-cc" } });
    switched.setApiOut(true);
    expect(await switched.create().invoke(request("verification/1"))).toEqual({ answer: "cc:verification/1" });
    const direct = await fixture();
    expect(await direct.create().invoke(request("verification/1"))).toEqual({ answer: "api:verification/1" });
    const [through, plain] = [await switched.answer("verification/1"), await direct.answer("verification/1")];
    expect(through?.answeredBy).toBe("opus-cc");
    expect(through?.replayIdentity).toBe(plain?.replayIdentity);
  });

  // Review of December 12, 2026 (finding 6): the limit was checked only after a reply was charged, so calls sent side
  // by side passed it together ($4.80 against $1.50), and a reply with no usage counted nothing.
  it("holds what a call could cost against the limit before it is sent, so calls side by side stay within it", async () => {
    // 30,000 output tokens on Opus 5.5 at $20 a million: each call could cost a little over $0.60; each reply costs $0.404.
    const f = await fixture({ fallbacks: { "opus-api": "opus-cc" }, maximumCostUsd: { "opus-api": 1.5 }, maximumOutputTokens: 30_000 });
    f.setApiUsage({ input_tokens: 1_000, output_tokens: 20_000 });
    f.setApiDelay(50);
    const activities = f.create();
    const answers = await Promise.all(Array.from({ length: 8 }, (_, index) => activities.invoke(request(`planner/${index}`))));
    expect(answers.filter(({ answer }) => answer.startsWith("api:"))).toHaveLength(2);
    expect(answers.filter(({ answer }) => answer.startsWith("cc:"))).toHaveLength(6);
    const state = await f.routes();
    expect(state?.spentUsd["opus-api"]).toBeCloseTo(0.808, 3);
    expect(state?.reservedUsd?.["opus-api"] ?? 0).toBeCloseTo(0, 6);
  });

  it("counts a reply that gave no usage at the most it could have cost, and stops before the limit", async () => {
    const f = await fixture({ fallbacks: { "opus-api": "opus-cc" }, maximumCostUsd: { "opus-api": 1.5 }, maximumOutputTokens: 30_000 });
    f.setApiUsage(null);
    const activities = f.create();
    for (const index of [1, 2, 3]) await activities.invoke(request(`planner/${index}`));
    expect(f.send).toHaveBeenCalledTimes(2);
    const state = await f.routes();
    expect(state?.unpricedCalls["opus-api"]).toBe(2);
    expect(state?.spentUsd["opus-api"] ?? 0).toBe(0);
    expect(state?.uncertainUsd?.["opus-api"]).toBeGreaterThan(1.2);
    // What the run page says is left is what the third call, of a little over $0.60, did not fit in.
    const left = leftUsd(state ?? {}, "opus-api", 1.5);
    expect(left).toBeGreaterThan(0);
    expect(left).toBeLessThan(0.6);
    expect(await f.switches()).toMatchObject([{ from: "opus-api", to: "opus-cc", reason: "cost_cap" }]);
  });

  // Found by reading the code, December 21, 2026: a call's tries shared one hold, settled on the last answer alone.
  it("charges each try of a call that was sent again by what it said it used", async () => {
    const f = await fixture({ maximumCostUsd: { "opus-api": 5 }, maximumOutputTokens: 30_000, maximumRetries: 1 });
    f.setApiUsage({ input_tokens: 1_000, output_tokens: 20_000 });
    f.send.mockResolvedValueOnce({ status: 200, headers: {}, body: { id: "msg-0", stop_reason: "schema_enforcement_failed", content: [], usage: { input_tokens: 1_000, output_tokens: 10_000 } } });
    expect(await f.create().invoke(request("planner/1"))).toEqual({ answer: "api:planner/1" });
    expect(f.send).toHaveBeenCalledTimes(2);
    // $0.204 for the answer that was discarded, $0.404 for the one that was kept.
    const state = await f.routes();
    expect(state?.spentUsd["opus-api"]).toBeCloseTo(0.608, 6);
    expect(state?.uncertainUsd?.["opus-api"] ?? 0).toBe(0);
    expect(state?.reservedUsd?.["opus-api"] ?? 0).toBe(0);
    const [trace] = await loadActivityTraces(f.directory, "run-1");
    expect(trace?.costUsd).toBeCloseTo(0.608, 6);
    expect(trace?.tokenUsage).toMatchObject({ inputTokens: 2_000, outputTokens: 30_000 });
  });

  it("counts a try whose stream was cut at the most it could have cost, beside the answer that followed", async () => {
    const f = await fixture({ maximumCostUsd: { "opus-api": 5 }, maximumOutputTokens: 30_000, maximumRetries: 1 });
    f.setApiUsage({ input_tokens: 1_000, output_tokens: 20_000 });
    f.send.mockResolvedValueOnce({ status: 200, headers: {}, body: CUT_STREAM });
    expect(await f.create().invoke(request("planner/1"))).toEqual({ answer: "api:planner/1" });
    const state = await f.routes();
    expect(state?.spentUsd["opus-api"]).toBeCloseTo(0.404, 6);
    expect(state?.uncertainUsd?.["opus-api"]).toBeGreaterThan(0.6);
    expect(state?.unpricedCalls["opus-api"]).toBe(1);
    expect(state?.reservedUsd?.["opus-api"] ?? 0).toBe(0);
    // What the call cost in all is not known.
    expect((await loadActivityTraces(f.directory, "run-1"))[0]).toMatchObject({ costUsd: null, tokenUsage: null });
  });

  it("sends a try the dollar limit has no room for to the fallback, and pauses the run where there is none", async () => {
    const limits = { maximumCostUsd: { "opus-api": 1 }, maximumOutputTokens: 30_000, maximumRetries: 2 };
    const f = await fixture({ ...limits, fallbacks: { "opus-api": "opus-cc" } });
    f.send.mockResolvedValue({ status: 200, headers: {}, body: CUT_STREAM });
    expect(await f.create().invoke(request("planner/1"))).toEqual({ answer: "cc:planner/1" });
    expect(f.send).toHaveBeenCalledTimes(1);
    expect(await f.switches()).toMatchObject([{ from: "opus-api", to: "opus-cc", reason: "cost_cap" }]);
    expect((await f.answer("planner/1"))?.answeredBy).toBe("opus-cc");
    const alone = await fixture(limits);
    alone.send.mockResolvedValue({ status: 200, headers: {}, body: CUT_STREAM });
    await expect(alone.create().invoke(request("planner/1"))).rejects.toThrow("MODEL_COST_CAP_REACHED:opus-api");
    expect(alone.send).toHaveBeenCalledTimes(1);
    for (const each of [f, alone]) {
      const state = await each.routes();
      expect(state?.uncertainUsd?.["opus-api"]).toBeGreaterThan(0.6);
      expect(state?.reservedUsd?.["opus-api"] ?? 0).toBe(0);
    }
  });

  it("keeps a try counted when the run's token limit refuses the next one", async () => {
    const f = await fixture({ maximumCostUsd: { "opus-api": 5 }, maximumOutputTokens: 30_000, maximumRetries: 1, maximumTokens: 40_000 });
    f.send.mockResolvedValue({ status: 200, headers: {}, body: CUT_STREAM });
    await expect(f.create().invoke(request("planner/1"))).rejects.toBeInstanceOf(ProviderBudgetSuspendedError);
    expect(f.send).toHaveBeenCalledTimes(1);
    const state = await f.routes();
    expect(state?.uncertainUsd?.["opus-api"]).toBeGreaterThan(0.6);
    expect(state?.reservedUsd?.["opus-api"] ?? 0).toBe(0);
  });

  it("keeps what a call in flight held when the run stopped as spent that may have been charged", async () => {
    const f = await fixture({ fallbacks: { "opus-api": "opus-cc" }, maximumCostUsd: { "opus-api": 1.5 }, maximumOutputTokens: 30_000 });
    // A run stopped with $1.20 held for calls already sent.
    await f.store.publish(MODEL_ROUTES_KIND, { schemaVersion: 1, pricesAsOf: "2026-11-01", spentUsd: {}, unpricedCalls: {}, out: {}, switches: [], reservedUsd: { "opus-api": 1.2 } });
    expect(await f.create().invoke(request("planner/1"))).toEqual({ answer: "cc:planner/1" });
    expect(f.send).not.toHaveBeenCalled();
    const state = await f.routes();
    expect(state?.uncertainUsd?.["opus-api"]).toBeCloseTo(1.2, 6);
    expect(state?.reservedUsd?.["opus-api"] ?? 0).toBe(0);
  });

  it("holds nothing for a call refused before it is sent, because its recorded input changed", async () => {
    const f = await fixture({ fallbacks: { "opus-api": "opus-cc" }, maximumCostUsd: { "opus-api": 10 }, maximumOutputTokens: 30_000 });
    f.send.mockRejectedValue(new Error("connection reset"));
    await expect(f.create().invoke(request("planner/1"))).rejects.toThrow();
    const before = await f.routes();
    const sent = f.send.mock.calls.length;
    const changed = { ...request("planner/1"), protocol: "planner@2" };
    await expect(f.create().invoke(changed)).rejects.toThrow("MODEL_ACTIVITY_INPUT_CHANGED");
    expect(f.send).toHaveBeenCalledTimes(sent);
    const after = await f.routes();
    expect(after?.reservedUsd?.["opus-api"] ?? 0).toBe(0);
    expect(after?.uncertainUsd ?? {}).toEqual(before?.uncertainUsd ?? {});
  });

  it("refuses a dollar cap on a model it has no price for, and on a subscription", async () => {
    await expect(fixture({ maximumCostUsd: { "opus-cc": 5 } })).rejects.toThrow("only a model on an API endpoint takes a cost cap");
    const f = await fixture();
    const example = runConfigSchema.parse(JSON.parse(await readFile(new URL("../../../examples/audit-balanced.json", import.meta.url), "utf8")));
    const unpriced = runConfigSchema.parse({ ...example, models: { "opus-api": { ...example.models["auditor-a"], provider: "anthropic", transport: "anthropic-messages", modelId: "claude-unreleased" } }, workflow: { modelExecution: {
      endpoints: [{ id: "anthropic-api", providerId: "anthropic", transport: "anthropic-messages", endpoint: "https://api.anthropic.example/v1", apiKeyEnvVar: "FIXTURE_KEY" }],
      modelEndpoints: { "opus-api": "anthropic-api" }, maximumCostUsd: { "opus-api": 5 }, maximumOutputTokens: 10, maximumTokens: 1_000, maximumRetries: 0, timeoutMs: 1_000, rateLimits: { anthropic: { rpm: 1, tpm: 1_000, maxConcurrent: 1 } } } } });
    expect(() => new ModelActivities(f.store, unpriced, {})).toThrow(/^MODEL_COST_CAP_UNPRICED:opus-api/u);
  });
});

const MINUTE = 60_000;
const START = Date.parse("2026-11-21T11:20:00.000Z");
const iso = (time: number): string => new Date(time).toISOString();

// Observed live (a real-project audit, November 21, 2026): Sol met Codex's five-hour limit at 12:20 with its reset at 12:27.
// The limit failed Sol's discovery, and Sol sat idle for two hours, until Opus's discovery ended and the run could pause
// and be resumed. A call met by a subscription's limit that resets within `fallbackWaitMs` now waits for it in place.
describe("a call that waits in place for its subscription's usage limit to reset", () => {
  it("waits until a minute after the reset, then sends the same call again and answers, and the run says so", async () => {
    const f = await fixture();
    f.cli.push({ quotaInMs: 7 * MINUTE, detail: "OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstu" }, { text: "unused" });
    const clock = new FakeWaitClock();
    const answered = f.create(clock).invoke(request("auditor-b/discovery/1", "opus-cc"));
    await vi.waitFor(() => { expect(clock.pending).toEqual([8 * MINUTE]); });
    // Recorded once for the profile while it waits, in words with no secret in them; nothing was switched.
    const [waiting] = await f.waits();
    expect(waiting).toMatchObject({ t: "model_waiting", runId: "run-1", profile: "opus-cc", resetsAt: iso(START + 7 * MINUTE), until: iso(START + 8 * MINUTE) });
    expect(waiting?.t === "model_waiting" ? waiting.detail : "").toMatch(/^Provider anthropic reached its usage limit \(QUOTA: CLI_USAGE_LIMIT_REACHED: .*\[REDACTED:api_token\]/u);
    expect(redactSecrets(JSON.stringify(await f.waits())).redactions).toEqual([]);
    clock.advance(8 * MINUTE);
    expect(await answered).toEqual({ answer: "cc:auditor-b/discovery/1" });
    expect((await f.waits()).map((event) => event.t === "model_wait_ended" ? `${event.t}:${event.outcome}` : event.t)).toEqual(["model_waiting", "model_wait_ended:went_on"]);
    // The same call: one activity and one request, sent twice, traced once, its wait not counted as its own time.
    expect(f.cliCalls).toEqual(["auditor-b/discovery/1", "auditor-b/discovery/1"]);
    expect((await loadActivityTraces(f.directory, "run-1")).filter(({ activityId }) => activityId === "auditor-b/discovery/1")).toMatchObject([{ attempt: 1, outcome: "success" }]);
    expect(await f.recorded("auditor-b/discovery/1", "-trace")).toMatchObject({ waitedForLimit: { waits: 1, ms: 8 * MINUTE }, attempts: [{ outcome: "failed", errorCode: "QUOTA" }, { outcome: "completed" }] });
    expect(await f.switches()).toEqual([]);
    // Its answer is identified as one made without a wait, so a resume and a replay find it.
    const plain = await fixture();
    plain.cli.push({ text: "unused" });
    await plain.create().invoke(request("auditor-b/discovery/1", "opus-cc"));
    expect((await f.answer("auditor-b/discovery/1"))?.replayIdentity).toBe((await plain.answer("auditor-b/discovery/1"))?.replayIdentity);
  });

  it("lets the run's other calls go on during the wait, and holds a later call of the waiting profile with it, unsent", async () => {
    const f = await fixture();
    f.cli.push({ quotaInMs: 7 * MINUTE }, { text: "unused" });
    const clock = new FakeWaitClock();
    const activities = f.create(clock);
    const first = activities.invoke(request("auditor-b/discovery/1", "opus-cc"));
    await vi.waitFor(() => { expect(clock.pending).toHaveLength(1); });
    // Another finder's calls are sent and answered while Sol's waits.
    expect(await Promise.all([activities.invoke(request("auditor-a/discovery/1")), activities.invoke(request("auditor-a/discovery/2"))]))
      .toEqual([{ answer: "api:auditor-a/discovery/1" }, { answer: "api:auditor-a/discovery/2" }]);
    // A call of the waiting profile made meanwhile is not sent to be refused again: it waits for the same reset.
    const second = activities.invoke(request("auditor-b/discovery/2", "opus-cc"));
    await vi.waitFor(() => { expect(clock.pending).toEqual([8 * MINUTE, 8 * MINUTE]); });
    expect(f.cliCalls).toEqual(["auditor-b/discovery/1"]);
    clock.advance(8 * MINUTE);
    expect(await Promise.all([first, second])).toEqual([{ answer: "cc:auditor-b/discovery/1" }, { answer: "cc:auditor-b/discovery/2" }]);
    expect([...f.cliCalls].sort()).toEqual(["auditor-b/discovery/1", "auditor-b/discovery/1", "auditor-b/discovery/2"]);
    // One wait of the profile, from its first call to its last.
    expect((await f.waits()).map(({ t }) => t)).toEqual(["model_waiting", "model_wait_ended"]);
  });

  it("stops waiting at once when the run is cancelled, or when the finder is left out, without sending the call again", async () => {
    const f = await fixture();
    f.cli.push({ quotaInMs: 7 * MINUTE });
    const clock = new FakeWaitClock();
    const activities = f.create(clock);
    const cancel = new AbortController();
    const cancelled = activities.invoke({ ...request("auditor-b/discovery/1", "opus-cc"), signal: cancel.signal });
    await vi.waitFor(() => { expect(clock.pending).toHaveLength(1); });
    cancel.abort();
    // The clock has not moved: the wait ended because the run was cancelled, not because the reset came.
    await expect(cancelled).rejects.toMatchObject({ causeCode: "CANCELLED" });
    expect(clock.pending).toEqual([]);
    expect(f.cliCalls).toHaveLength(1);
    expect((await loadActivityTraces(f.directory, "run-1")).find(({ activityId }) => activityId === "auditor-b/discovery/1")?.outcome).toBe("cancelled");
    // A finder left out while its call waits: its answer is no longer needed, and the call fails as left out.
    const left = activities.invoke(request("auditor-b/discovery/2", "opus-cc"));
    await vi.waitFor(() => { expect(clock.pending).toHaveLength(1); });
    activities.leaveOut("opus-cc");
    const error: unknown = await left.then(() => null, (failure: unknown) => failure);
    expect(error).toBeInstanceOf(ProviderInvocationFailure);
    expect(error).toMatchObject({ transportCode: FINDER_LEFT_OUT });
    expect(clock.pending).toEqual([]);
    expect(f.cliCalls).toHaveLength(2);
    expect((await f.waits()).map((event) => event.t === "model_wait_ended" ? event.outcome : event.t)).toEqual(["model_waiting", "cancelled", "model_waiting", "left_out"]);
  });

  it("does not wait for a limit that resets later than the run waits: it fails as before, and the run pauses", async () => {
    const f = await fixture();
    f.cli.push({ quotaInMs: 31 * MINUTE });
    const clock = new FakeWaitClock();
    const activities = f.create(clock);
    const error: unknown = await activities.invoke(request("verification/1", "opus-cc")).then(() => null, (failure: unknown) => failure);
    expect(error).toBeInstanceOf(ProviderUsageLimitError);
    expect(error).not.toBeInstanceOf(UsageLimitAfterWaitError);
    expect(error).toMatchObject({ state: "SUSPENDED_RATE_LIMIT", retryAfterMs: 31 * MINUTE });
    expect(activities.waitsFor("opus-cc", error as ProviderUsageLimitError)).toBe(false);
    expect(clock.pending).toEqual([]);
    expect(await f.waits()).toEqual([]);
  });

  it("fails as before when the limit comes back after the reset past what the run waits, or with a fallback switches to it", async () => {
    const f = await fixture();
    // The reset moved: seven minutes, then twenty-five more, past the 30 minutes the run waits.
    f.cli.push({ quotaInMs: 7 * MINUTE }, { quotaInMs: 25 * MINUTE }, { text: "unused" });
    const clock = new FakeWaitClock();
    const activities = f.create(clock);
    const failed = activities.invoke(request("verification/1", "opus-cc")).then(() => null, (failure: unknown) => failure);
    await vi.waitFor(() => { expect(clock.pending).toHaveLength(1); });
    clock.advance(8 * MINUTE);
    const error = await failed;
    expect(error).toBeInstanceOf(UsageLimitAfterWaitError);
    // Still a usage limit, as the run pauses on it and the run helper reads it, saying how long the call had waited.
    expect(error).toMatchObject({ name: "ProviderUsageLimitError", state: "SUSPENDED_RATE_LIMIT", retryAfterMs: 25 * MINUTE, waitedMs: 8 * MINUTE });
    expect((error as Error).message).toMatch(/exhausted until \S+.*The call had already waited 8 minutes in place for its limit to reset\.$/u);
    // An optional step goes on without its model rather than hold the run again.
    expect(activities.waitsFor("opus-cc", error as ProviderUsageLimitError)).toBe(false);
    expect(clock.pending).toEqual([]);
    expect(f.cliCalls).toHaveLength(2);
    // With a fallback, the call that may not wait again goes to it, and the subscription is out until its reset.
    const fallback = await fixture({ fallbacks: { "opus-cc": "opus-api" } });
    fallback.cli.push({ quotaInMs: 7 * MINUTE }, { quotaInMs: 25 * MINUTE }, { text: "unused" });
    const routed = new FakeWaitClock();
    const answered = fallback.create(routed).invoke(request("verification/1", "opus-cc"));
    await vi.waitFor(() => { expect(routed.pending).toHaveLength(1); });
    routed.advance(8 * MINUTE);
    expect(await answered).toEqual({ answer: "api:verification/1" });
    expect(await fallback.switches()).toMatchObject([{ from: "opus-cc", to: "opus-api", reason: "usage_limit" }]);
  });

  it(`waits again for a reset that moved, at most ${MAXIMUM_LIMIT_WAITS} times`, async () => {
    const f = await fixture();
    // A window that resets every two minutes and is full again at once: it never answers.
    f.cli.push({ quotaInMs: 2 * MINUTE });
    const clock = new FakeWaitClock();
    const failed = f.create(clock).invoke(request("verification/1", "opus-cc")).then(() => null, (failure: unknown) => failure);
    for (let wait = 1; wait <= MAXIMUM_LIMIT_WAITS; wait += 1) {
      await vi.waitFor(() => { expect(clock.pending).toEqual([3 * MINUTE]); });
      clock.advance(3 * MINUTE);
    }
    expect(await failed).toBeInstanceOf(UsageLimitAfterWaitError);
    expect(f.cliCalls).toHaveLength(MAXIMUM_LIMIT_WAITS + 1);
    expect(clock.pending).toEqual([]);
  });
});

it.each([null, 300, 600])("preserves the earliest subscription reset with a capped final API (%s)", async (delay) => {
  vi.useFakeTimers({ toFake: ["Date"], now: START });
  try {
    const multiple = delay === 600;
    const fallbacks = multiple ? { "opus-cc": "second-cc", "second-cc": "opus-api" } : { "opus-cc": "opus-api" };
    const f = await fixture({ fallbacks, fallbackWaitMs: 100, maximumCostUsd: { "opus-api": 1.5 } }, undefined, multiple);
    f.cli.push({ quotaInMs: delay });
    if (multiple) f.cli.push({ quotaInMs: 300 });
    f.cli.push({ text: "available" });
    const activities = f.create();
    expect(await activities.invoke(request("critic/first", "opus-cc"))).toEqual({ answer: "api:critic/first" });
    const paused: unknown = await activities.invoke(request("critic/second", "opus-cc")).catch((error: unknown) => error);
    expect(f.send).toHaveBeenCalledTimes(1);
    if (delay === null) {
      expect(paused).toBeInstanceOf(ProviderBudgetSuspendedError);
      expect(String(paused)).toContain("has no fallback");
    } else {
      expect(paused).toBeInstanceOf(ProviderUsageLimitError);
      expect(paused).toMatchObject({ retryAfterMs: 300 });
      expect(String(paused)).toContain("dollar cap");
      expect(readFailure(String(paused))).toMatchObject({ rule: "usage-limit", resetsAt: iso(START + 300) });
      vi.setSystemTime(START + 301);
      expect(await activities.invoke(request("critic/third", "opus-cc"))).toEqual({ answer: "cc:critic/third" });
      expect(f.send).toHaveBeenCalledTimes(1);
    }
  } finally { vi.useRealTimers(); }
});

it.each([true, false])("honours two extensions of a shared reset and cancellation=%s", async (cancel) => {
  const clock = new FakeWaitClock(0);
  const events: string[] = [];
  const waits = new LimitWaits({ runId: "test", async appendEvent(event: { t: string }) { events.push(event.t); } } as unknown as RunStore, clock);
  const sent: number[] = [];
  const first = new AbortController();
  const start = async (until: number, controller = new AbortController(), profile = "shared") => {
    const ended = await waits.wait(profile, { until, resetsAt: until - 1000, detail: "" }, { cancelled: controller.signal, leftOut: new AbortController().signal });
    if (ended.outcome === "went_on") sent.push(clock.now());
    return ended.outcome;
  };
  const a = start(5000, first);
  await Promise.resolve();
  const b = start(10000);
  const independent = start(2000, undefined, "other");
  await Promise.resolve();
  clock.advance(2000);
  await independent;
  clock.advance(3000);
  await Promise.resolve();
  expect(clock.pending).toEqual([5000, 5000]);
  if (cancel) { first.abort(); expect(await a).toBe("cancelled"); }
  const c = start(10500);
  const d = start(7000);
  await Promise.resolve();
  clock.advance(5000);
  await Promise.resolve();
  expect(sent).toEqual([2000]);
  expect(waits.pending("shared")?.until).toBe(10500);
  clock.advance(500);
  await Promise.all([a, b, c, d]);
  expect(sent).toEqual(cancel ? [2000, 10500, 10500, 10500] : [2000, 10500, 10500, 10500, 10500]);
  expect(events.filter((event) => event === "model_wait_ended")).toHaveLength(2);
  expect(waits.pending("shared")).toBeUndefined();
});

it("routes an existing waiter to fallback when a concurrent reset exceeds its wait allowance", async () => {
  const f = await fixture({ fallbacks: { "opus-cc": "opus-api" }, fallbackWaitMs: 10 * 60_000 });
  const clock = new FakeWaitClock();
  const activities = f.create(clock);
  const gate = () => {
    let release!: () => void;
    const promise = new Promise<void>((resolve) => { release = resolve; });
    return { promise, release };
  };
  const first = gate();
  const second = gate();
  f.cli.push({ quotaInMs: 2 * 60_000, gate: first.promise }, { quotaInMs: 20 * 60_000, gate: second.promise }, { text: "unused" });
  const a = activities.invoke(request("a", "opus-cc"));
  await vi.waitFor(() => expect(f.cliCalls).toEqual(["a"]));
  const b = activities.invoke(request("b", "opus-cc"));
  await vi.waitFor(() => expect(f.cliCalls).toEqual(["a", "b"]));
  first.release();
  await vi.waitFor(() => expect(clock.pending).toEqual([3 * 60_000]));
  second.release();
  expect(await b).toEqual({ answer: "api:b" });
  clock.advance(3 * 60_000);
  expect(await a).toEqual({ answer: "api:a" });
  expect(f.cliCalls).toEqual(["a", "b"]);
});

describe("route publication failures", () => {
  const profile = "opus-api";
  const estimate = { inputTokens: 1000, outputTokens: 30000 };
  const setup = async () => {
    const f = await fixture({ maximumCostUsd: { [profile]: 1 } });
    const create = () => new ModelRoutes(f.store, f.config, providerExecutionSchema.parse(f.config.workflow["modelExecution"]));
    const failure = new Error("one failed publication");
    const fail = () => vi.spyOn(f.store, "publish").mockRejectedValueOnce(failure);
    return { ...f, create, failure, fail };
  };

  it.each(["admit", "readmit"])("drops only an unsaved %s hold across later saves and restart", async (operation) => {
    const f = await setup();
    const routes = f.create();
    const other = await routes.admit(profile, undefined, { inputTokens: 1, outputTokens: 1000 });
    f.fail();
    await expect(operation === "admit" ? routes.admit(profile, undefined, estimate) : routes.readmit(profile, estimate)).rejects.toBe(f.failure);
    expect.soft(committedUsd(await routes.state(), profile)).toBe(other.heldUsd);
    const next = await routes.admit(profile, undefined, estimate);
    await routes.release(profile, next.heldUsd);
    expect(committedUsd(await f.create().state(), profile)).toBeCloseTo(other.heldUsd);
    expect(await f.switches()).toEqual([]);
  });

  it.each(["release", "small charge", "large charge", "unknown charge"])("keeps counted spend after failed %s", async (operation) => {
    const f = await setup();
    const routes = f.create();
    const { heldUsd } = await routes.admit(profile, undefined, estimate);
    const usage = operation === "unknown charge" ? null : { inputTokens: 1000, outputTokens: operation === "large charge" ? 40000 : 100, cacheReadTokens: 0, cacheWriteTokens: 0 };
    f.fail();
    await expect(operation === "release" ? routes.release(profile, heldUsd) : routes.charge(profile, usage, undefined, heldUsd)).rejects.toBe(f.failure);
    const state = await routes.state();
    expect(committedUsd(state, profile)).toBeGreaterThanOrEqual(heldUsd);
    if (operation === "large charge") expect(state.spentUsd[profile]).toBeCloseTo(0.804);
    if (operation === "small charge") expect(state.spentUsd[profile]).toBeCloseTo(0.006);
    expect(committedUsd(await f.create().state(), profile)).toBeGreaterThanOrEqual(heldUsd);
  });
});

describe("cost switches with calls of different sizes", () => {
  const profile = "opus-api";
  const large = { inputTokens: 1000, outputTokens: 60000 };
  const small = { inputTokens: 1000, outputTokens: 100 };
  const setup = async (fallback = true) => {
    const f = await fixture({ maximumCostUsd: { [profile]: 1 }, ...(fallback ? { fallbacks: { [profile]: "opus-cc" } } : {}) });
    const create = (cap = 1) => new ModelRoutes(f.store, f.config, { ...providerExecutionSchema.parse(f.config.workflow["modelExecution"]), maximumCostUsd: { [profile]: cap } });
    return { ...f, create };
  };

  it.each(["same", "legacy", "raised"])("only resets a cost switch on actual admission (%s cap)", async (mode) => {
    const f = await setup();
    const routes = f.create();
    for (let attempt = 0; attempt < 3; attempt++) {
      await routes.route(profile);
      expect((await routes.admit(profile, undefined, large)).route).toBe("opus-cc");
    }
    expect.soft((await f.switches()).map(({ reason }) => reason)).toEqual(["cost_cap"]);
    expect.soft((await routes.state()).switches.map(({ reason }) => reason)).toEqual(["cost_cap"]);
    if (mode === "legacy") await f.store.publish(MODEL_ROUTES_KIND, { ...await routes.state(), out: { [profile]: { reason: "cost_cap", until: null } } });
    const resumed = f.create(mode === "raised" ? 2 : 1);
    const publish = vi.spyOn(f.store, "publish");
    expect(await resumed.route(profile)).toBe(profile);
    expect.soft(publish).not.toHaveBeenCalled();
    expect((await resumed.admit(profile, undefined, mode === "raised" ? large : small)).route).toBe(profile);
    const detail = mode === "raised" ? /raised/u : /fits/u;
    for (const events of [await f.switches(), (await resumed.state()).switches]) {
      expect(events).toMatchObject([{ reason: "cost_cap" }, { reason: "reset", detail: expect.stringMatching(detail) as unknown }]);
    }
  });

  it.each([true, false])("preserves an in-flight credit refusal over a cost switch (fallback=%s)", async (fallback) => {
    const f = await setup(fallback);
    const routes = f.create();
    const first = await routes.admit(profile, undefined, small);
    if (fallback) expect((await routes.admit(profile, undefined, large)).route).toBe("opus-cc");
    else await expect(routes.admit(profile, undefined, large)).rejects.toBeInstanceOf(ProviderBudgetSuspendedError);
    await routes.release(profile, first.heldUsd);
    const next = await routes.exhausted(profile, new ProviderUsageLimitError("out of credit", 1, null));
    expect.soft(next).toEqual(fallback ? { route: "opus-cc" } : null);
    expect((await routes.state()).out[profile]?.reason).toBe("credit_out");
    for (const events of [await f.switches(), (await routes.state()).switches]) expect(events.map(({ reason }) => reason)).toEqual(["cost_cap", "credit_out"]);
    if (fallback) expect(await f.create().route(profile)).toBe("opus-cc");
    else await expect(f.create().route(profile)).rejects.toBeInstanceOf(ProviderUsageLimitError);
  });
});

it.each([0.1, 0.01])("prices the fallback and its resend at the dispatched output ceiling under a %s cap", async (cap) => {
  const f = await fixture({ maximumCostUsd: { "opus-api": cap }, fallbacks: { "opus-cc": "opus-api" }, maximumOutputTokens: 30000, maximumRetries: 1 }, undefined, false, 2000);
  f.cli.push({ quotaInMs: null });
  f.setApiUsage({ input_tokens: 20, output_tokens: 100 });
  f.send.mockResolvedValueOnce({ status: 200, headers: {}, body: { id: "msg-0", stop_reason: "schema_enforcement_failed", content: [], usage: { input_tokens: 20, output_tokens: 100 } } });
  const publish = vi.spyOn(f.store, "publish");
  const input = request("planner/1", "opus-cc");
  const result = f.create().invoke(input);
  if (cap === 0.01) {
    await expect(result).rejects.toBeInstanceOf(ProviderBudgetSuspendedError);
    expect(f.send).not.toHaveBeenCalled();
    return;
  }
  expect(await result).toEqual({ answer: "api:planner/1" });
  expect(f.send.mock.calls.map(([sent]) => (sent.body as { max_tokens: number }).max_tokens)).toEqual([2000, 2000]);
  const tokens = Math.ceil(Buffer.byteLength(JSON.stringify({ messages: input.messages, tools: [] })) / inputBytesPerToken(f.config).usual);
  const held = publish.mock.calls.flatMap(([kind, value]) => kind === MODEL_ROUTES_KIND ? [(value as ModelRouteState).reservedUsd?.["opus-api"] ?? 0] : []).filter((usd) => usd > 0);
  expect(held).toEqual(Array(2).fill((tokens * 5 + 2000 * 20) / 1000000));
});

describe("fallback answer provenance", () => {
  const fallback = "opus-api";
  const asked = "opus-cc";
  const make = async () => {
    const f = await fixture({ fallbacks: { [asked]: fallback } });
    f.cli.push({ quotaInMs: null });
    return f;
  };

  it.each(["unchanged", "profile", "endpoint", "removed", "legacy", "incremental"])("checks the answering route across replay (%s)", async (scenario) => {
    const f = await make();
    const incremental = scenario === "incremental";
    const id = incremental ? "verification/1" : "feature/planner/1";
    const input = request(id, asked);
    const original = await f.create().invoke(input);
    const key = "model-activity-" + createHash("sha256").update(JSON.stringify(id)).digest("hex");
    const mapping = await f.recorded(id);
    if (scenario === "legacy") {
      const old = { ...mapping };
      delete old["answeringIdentity"];
      await f.store.publish(key, old);
    }
    const execution = providerExecutionSchema.parse(f.config.workflow["modelExecution"]);
    const config = runConfigSchema.parse({ ...f.config, models: { ...f.config.models, [fallback]: { ...f.config.models[fallback],
      ...(scenario === "profile" ? { modelId: "other-api" } : {}) } }, workflow: { ...f.config.workflow, modelExecution: { ...execution,
        ...(scenario === "removed" ? { fallbacks: {} } : {}),
        endpoints: execution.endpoints.map((endpoint) => scenario === "endpoint" && endpoint.id === "anthropic-api" ? { ...endpoint, endpoint: "https://changed.example/v1" } : endpoint) } } });
    f.cli.splice(0, 1, { text: "fresh" });
    let source = f.store;
    for (const runId of ["replay", "chained"]) {
      const target = new RunStore(f.directory, runId);
      const seed = incremental
        ? new IncrementalSeed(source, target, { baseRunId: source.runId, stages: [{ stage: "verification", decision: "reuse" }] } as unknown as IncrementalContract)
        : new ReplaySeed(source, target, { mode: "feature", sourceRunId: source.runId, stages: [{ stage: "planning", decision: "reuse" }] } as unknown as ReplayContract);
      const answer = await new ModelActivities(target, config, f.options, seed).invoke(input);
      const artifacts = await target.listArtifacts();
      if (scenario !== "unchanged" && !incremental) {
        expect(answer).toEqual({ answer: "cc:" + id });
        expect(f.cliCalls).toHaveLength(2);
        const record = artifacts.find(({ kind }) => kind === "replay-activity-" + key);
        expect(JSON.parse((await target.readArtifact(record?.artifactId ?? "")).content)).toMatchObject({ decision: "regenerated", reason: expect.stringMatching(/fallback/u) as unknown });
        break;
      }
      expect(answer).toEqual(original);
      expect(f.send).toHaveBeenCalledTimes(1);
      expect(f.cliCalls).toHaveLength(1);
      expect(artifacts.some(({ kind }) => kind === "model-token-budget")).toBe(false);
      const saved = artifacts.find(({ kind }) => kind === key);
      expect(JSON.parse((await target.readArtifact(saved?.artifactId ?? "")).content)).toMatchObject({ answeredBy: fallback, answeringIdentity: expect.any(String) as unknown });
      source = target;
    }
  });

  it("recovers fallback identity from the trace without another send", async () => {
    const f = await make();
    const publish = f.store.publish.bind(f.store);
    const failing = vi.spyOn(f.store, "publish").mockImplementation(async (kind, value, nodeId) => {
      if (/^model-activity-[0-9a-f]{64}$/u.test(kind)) throw new Error("MAPPING_WRITE_FAILED");
      return publish(kind, value, nodeId);
    });
    const input = request("verification/1", asked);
    await expect(f.create().invoke(input)).rejects.toThrow("MAPPING_WRITE_FAILED");
    failing.mockRestore();
    expect(await f.create().invoke(input)).toEqual({ answer: "api:verification/1" });
    expect(f.send).toHaveBeenCalledTimes(1);
    expect(await f.recorded(input.activityId)).toMatchObject({ answeredBy: fallback, answeringIdentity: expect.any(String) as unknown });
  });
});

it("counts incremental dispatches across a left-out finder, a cost pause and a resume", async () => {
  const f = await fixture({ maximumCostUsd: { "opus-api": 1.5 } });
  const base = new RunStore(f.directory, "base");
  const contract = { baseRunId: base.runId, stages: [] } as unknown as IncrementalContract;
  await f.store.publish("incremental-contract", contract);
  const seed = new IncrementalSeed(base, f.store, contract);
  await expect(new ModelActivities(f.store, f.config, f.options, seed, ["opus-api"]).invoke(request("planner/left"))).rejects.toMatchObject({ transportCode: FINDER_LEFT_OUT });
  expect((await incrementalReport(f.store))?.savedWork.modelCalls.made).toBe(f.send.mock.calls.length);
  const activities = new ModelActivities(f.store, f.config, f.options, seed);
  await activities.invoke(request("planner/1"));
  await expect(activities.invoke(request("planner/2"))).rejects.toBeInstanceOf(ProviderBudgetSuspendedError);
  expect((await incrementalReport(f.store))?.savedWork.modelCalls.made).toBe(1);
  const raised = await fixture({ maximumCostUsd: { "opus-api": 10 } }, f.directory);
  const resumed = new ModelActivities(raised.store, raised.config, raised.options, new IncrementalSeed(base, raised.store, contract));
  await resumed.invoke(request("planner/1"));
  await resumed.invoke(request("planner/2"));
  expect((await incrementalReport(raised.store))?.savedWork.modelCalls.made).toBe(2);
  expect(f.send.mock.calls.length + raised.send.mock.calls.length).toBe(2);
});

it.each([
  { count: 2, fits: false, cycle: true },
  { count: 3, fits: false, cycle: true },
  { count: 3, fits: true, cycle: true },
  { count: 3, fits: true, cycle: false },
])("settles capped fallback admission with $count profiles, fits=$fits, cycle=$cycle", async ({ count, fits, cycle }) => {
  const f = await fixture();
  const ids = ["opus-api", "second-api", "third-api"].slice(0, count);
  const target = fits ? ids.at(-1) : null;
  const execution = providerExecutionSchema.parse({
    ...providerExecutionSchema.parse(f.config.workflow["modelExecution"]),
    modelEndpoints: Object.fromEntries(ids.map((id) => [id, "anthropic-api"])),
    maximumCostUsd: Object.fromEntries(ids.map((id) => [id, id === target ? 10 : 0.000001])),
    fallbacks: Object.fromEntries(ids.slice(0, cycle ? count : count - 1).map((id, i) => [id, ids[(i + 1) % count]])),
  });
  const config = runConfigSchema.parse({ ...f.config, models: Object.fromEntries(ids.map((id) => [id, f.config.models["opus-api"]])),
    workflow: { ...f.config.workflow, modelExecution: execution } });
  // Bound the traversal itself: a promise loop can starve a timeout.
  let lookups = 0;
  const fallbacks = new Proxy(execution.fallbacks ?? {}, { get(map, key) {
    if (++lookups > 32) throw new Error("FALLBACK_TRAVERSAL_DID_NOT_SETTLE");
    return Reflect.get(map, key);
  } });
  const routes = new ModelRoutes(f.store, config, { ...execution, fallbacks });
  const admission = routes.admit("opus-api", undefined, { inputTokens: 1000, outputTokens: 10 });
  if (fits) expect((await admission).route).toBe(target);
  else await expect(admission).rejects.toBeInstanceOf(ProviderBudgetSuspendedError);
  expect((await routes.state()).switches.map(({ to }) => to)).toEqual(ids.filter((id) => id !== target).map(() => target));
  const call = new ModelActivities(f.store, config, f.options).invoke(request("planner/capped"));
  if (fits) await expect(call).resolves.toEqual({ answer: "api:planner/capped" });
  else await expect(call).rejects.toBeInstanceOf(ProviderBudgetSuspendedError);
  expect(f.send).toHaveBeenCalledTimes(fits ? 1 : 0);
});

describe("fallback request compatibility", () => {
  const tools = [{ name: "inspect", description: "Inspect", inputSchema: { type: "object" } }];
  async function setup(reason: "window" | "tools", later: boolean) {
    const f = await fixture({ fallbackWaitMs: 0, fallbacks: { "opus-cc": "opus-api", ...(later ? { "opus-api": "second-cc" } : {}) } }, undefined, later);
    const api = f.config.models["opus-api"];
    if (!api) throw new Error("FIXTURE_API_ABSENT");
    const config = runConfigSchema.parse({ ...f.config, models: { ...f.config.models, "opus-api": { ...api,
      limits: { ...api.limits, contextTokens: reason === "window" ? 100 : 100_000 },
      supports: { ...api.supports, tools: reason !== "tools" },
    } } });
    f.cli.push({ quotaInMs: 600_000 }, { text: "ok" });
    return { ...f, activities: new ModelActivities(f.store, config, f.options) };
  }
  it.each(["window", "tools"] as const)("preserves the original reset when the fallback lacks %s", async (reason) => {
    const f = await setup(reason, false);
    const input = { ...request("planner/large", "opus-cc"), messages: [{ role: "user" as const, content: "large ".repeat(500) }], tools };
    await expect(f.activities.invoke(input)).rejects.toMatchObject({ name: "ProviderUsageLimitError", retryAfterMs: 600_000 });
    expect(f.send).not.toHaveBeenCalled();
    expect((await f.routes())?.out["opus-api"]).toBeUndefined();
    await expect(f.activities.invoke(request("planner/small", "opus-api"))).resolves.toEqual({ answer: "api:planner/small" });
    expect(f.send).toHaveBeenCalledTimes(1);
  });
  it.each(["window", "tools"] as const)("skips the incompatible %s and preserves the prompt", async (reason) => {
    const f = await setup(reason, true);
    const content = "unchanged ".repeat(300);
    const input = { ...request("planner/chain", "opus-cc"), messages: [{ role: "user" as const, content }], tools };
    await expect(f.activities.invoke(input)).resolves.toEqual({ answer: "cc:" + content });
    expect(f.cliCalls).toEqual([content, content]);
    expect(f.send).not.toHaveBeenCalled();
    expect(await f.switches()).toMatchObject([{ from: "opus-cc", to: "second-cc" }]);
    await expect(f.activities.invoke({ ...input, activityId: "planner/direct", modelProfileId: "opus-api" })).rejects.toThrow(
      reason === "window" ? "MODEL_CONTEXT_LIMIT_EXCEEDED" : "MODEL_TOOLS_NOT_SUPPORTED");
  });
});

it("checks the actual fallback ceiling and keeps the requested cap pause for a larger call", async () => {
  const f = await fixture({ maximumCostUsd: { "opus-api": 0.000001 }, fallbacks: { "opus-api": "opus-cc" }, maximumOutputTokens: 2000 });
  const backup = f.config.models["opus-cc"];
  if (!backup) throw new Error("FIXTURE_PROFILE_ABSENT");
  const config = runConfigSchema.parse({ ...f.config, models: { ...f.config.models, "opus-cc": {
    ...backup, limits: { ...backup.limits, contextTokens: 200, maxOutputTokens: 10 },
  } } });
  const model = new ModelActivities(f.store, config, f.options);
  await expect(model.invoke({ ...request("planner/large"), messages: [{ role: "user", content: "large ".repeat(500) }] })).rejects.toThrow("MODEL_COST_CAP_REACHED:opus-api");
  expect(f.cliCalls).toHaveLength(0);
  await expect(model.invoke(request("planner/small"))).resolves.toEqual({ answer: "cc:planner/small" });
  expect(f.cliCalls).toEqual(["planner/small"]);
  expect(f.send).not.toHaveBeenCalled();
});

describe("live dollar holds", () => {
  const gate = () => {
    let resolve!: () => void;
    const promise = new Promise<void>(done => { resolve = done; });
    return { promise, resolve };
  };
  const profile = "opus-api";
  const estimate = { inputTokens: 1000, outputTokens: 30000 };
  const setup = async () => {
    const f = await fixture({ maximumCostUsd: { [profile]: 1 }, maximumOutputTokens: 30000 });
    const createRoutes = () => new ModelRoutes(f.store, f.config, providerExecutionSchema.parse(f.config.workflow["modelExecution"]));
    return { ...f, createRoutes };
  };

  it.each(["low", "high", "release", "cancel", "failed release", "failed charge"] as const)("rechecks a waiting admission after %s", async mode => {
    const f = await setup();
    const routes = f.createRoutes();
    const first = await routes.admit(profile, undefined, estimate);
    const controller = new AbortController();
    const waiting = routes.admit(profile, undefined, estimate, controller.signal).catch((error: unknown) => error);
    // state() is on the same serial queue, after the admission decision.
    const state = await routes.state();
    expect(state.switches).toEqual([]);
    expect(state.out).toEqual({});
    expect(committedUsd(state, profile)).toBeCloseTo(first.heldUsd);
    if (mode === "cancel") {
      controller.abort();
      expect(await waiting).toMatchObject({ message: expect.stringContaining("CANCELLED") });
      await routes.release(profile, first.heldUsd);
      return;
    }
    if (mode.startsWith("failed")) {
      vi.spyOn(f.store, "publish").mockRejectedValueOnce(new Error("not saved"));
      await expect(mode === "failed charge" ? routes.charge(profile, null, undefined, first.heldUsd) : routes.release(profile, first.heldUsd)).rejects.toThrow("not saved");
    } else if (mode === "release") await routes.release(profile, first.heldUsd);
    else await routes.charge(profile, { inputTokens: 1000, outputTokens: mode === "high" ? 24000 : 100, cacheReadTokens: 0, cacheWriteTokens: 0 }, undefined, first.heldUsd);
    if (mode === "high" || mode.startsWith("failed")) expect(await waiting).toBeInstanceOf(ProviderBudgetSuspendedError);
    else expect(await waiting).toEqual(first);
    expect(committedUsd(await routes.state(), profile)).toBeLessThanOrEqual(1);
  });

  it("rechecks competing waiters serially when a hold fills the entire cap", async () => {
    const routes = (await setup()).createRoutes();
    const full = await routes.admit(profile, undefined, { inputTokens: 0, outputTokens: 50000 });
    expect(full.heldUsd).toBe(1);
    expect(await routes.route(profile)).toBe(profile);
    const a = routes.admit(profile, undefined, estimate);
    const b = routes.admit(profile, undefined, estimate);
    expect((await routes.state()).out).toEqual({});
    await routes.release(profile, full.heldUsd);
    const next = await a;
    expect(committedUsd(await routes.state(), profile)).toBeCloseTo(next.heldUsd);
    await routes.release(profile, next.heldUsd);
    expect(await b).toEqual(next);
    expect((await routes.state()).switches).toEqual([]);
  });

  it("never waits for restored money and distinguishes uncertain, held and spent dollars", async () => {
    const f = await setup();
    const state = await f.createRoutes().state();
    await f.store.publish(MODEL_ROUTES_KIND, { ...state, spentUsd: { [profile]: 0.1 }, reservedUsd: { [profile]: 0.4 } });
    const routes = f.createRoutes();
    const small = await routes.admit(profile, undefined, { inputTokens: 0, outputTokens: 5000 });
    const paused = await routes.admit(profile, undefined, estimate).catch((error: unknown) => error);
    expect(paused).toBeInstanceOf(ProviderBudgetSuspendedError);
    expect(paused).toMatchObject({ spentUsd: 0.1, uncertainUsd: 0.4, heldUsd: 0.1, capUsd: 1 });
    expect(String(paused)).toContain("$0.40 uncertain");
    expect(String(paused)).toContain("$0.10 held");
    expect(readFailure(String(paused))).toMatchObject({ rule: "cost-cap", profile, spent: "$0.10", cap: "$1.00", uncertain: "$0.40", held: "$0.10" });
    await routes.release(profile, small.heldUsd);
    await expect(f.createRoutes().admit(profile, undefined, estimate)).rejects.toBeInstanceOf(ProviderBudgetSuspendedError);
  });

  it("finishes two activities when the first settles below its ceiling", async () => {
    const f = await setup();
    f.setApiUsage({ input_tokens: 1000, output_tokens: 100 });
    const activities = f.create();
    const sent = gate();
    const release = gate();
    const send = f.send.getMockImplementation();
    if (!send) throw new Error("missing transport");
    f.send.mockImplementationOnce(async (...args) => { sent.resolve(); await release.promise; return send(...args); });
    const first = activities.invoke(request("planner/one"));
    await sent.promise;
    const checked = gate();
    const admit = ModelRoutes.prototype.admit;
    const spy = vi.spyOn(ModelRoutes.prototype, "admit").mockImplementation(function (this: ModelRoutes, ...args) {
      const result = admit.apply(this, args);
      void this.state().then(() => checked.resolve());
      return result;
    });
    try {
      const second = activities.invoke(request("planner/two")).catch((error: unknown) => error);
      await checked.promise;
      expect(f.send).toHaveBeenCalledTimes(1);
      release.resolve();
      expect(await Promise.all([first, second])).toEqual([{ answer: "api:planner/one" }, { answer: "api:planner/two" }]);
      expect(await f.switches()).toEqual([]);
    } finally { spy.mockRestore(); release.resolve(); }
  });
});
