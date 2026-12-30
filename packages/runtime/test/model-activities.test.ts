import { loadActivityTraces } from "@arbitra/persistence/trace.js";
import { ModelPool } from "@arbitra/providers/model-pool.js";
import { ProviderBudgetSuspendedError, ProviderInvocationFailure, ProviderTimeLimitError, ProviderUsageLimitError } from "@arbitra/providers/runtime.js";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runConfigSchema } from "@arbitra/schemas/config.js";
import type { HttpClient } from "@arbitra/providers/transport-contract.js";
import { incrementalReport, IncrementalSeed, type IncrementalContract } from "../src/incremental-audit.js";
import { ModelActivities, parsePromptJson } from "../src/model-activities.js";
import { RunStore } from "../src/run-store.js";

const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });

async function fixture(maximumTokens = 10_000, maximumRetries = 0) {
  const root = await mkdtemp(join(tmpdir(), "arbitra-model-activities-"));
  directories.push(root);
  const example = JSON.parse(await readFile(new URL("../../../examples/audit-balanced.json", import.meta.url), "utf8")) as Record<string, unknown>;
  const original = runConfigSchema.parse(example);
  const model = original.models["auditor-a"];
  if (model === undefined) throw new Error("FIXTURE_MODEL_ABSENT");
  const config = runConfigSchema.parse({ ...original, models: { "auditor-a": model }, workflow: {
    modelExecution: {
      endpoints: [{ id: "primary", providerId: model.provider, transport: model.transport, endpoint: "https://fixture.example/v1", apiKeyEnvVar: "FIXTURE_KEY" }],
      modelEndpoints: { "auditor-a": "primary" }, maximumOutputTokens: 10, maximumTokens,
      maximumRetries, timeoutMs: 1_000, rateLimits: { [model.provider]: { rpm: 100, tpm: 100_000, maxConcurrent: 4 } },
    },
  } });
  const store = new RunStore(root, "run-1");
  const send = vi.fn<HttpClient["send"]>(async () => ({ status: 200, headers: {}, body: {
    id: "response-1", output_text: '{"answer":"ok"}', usage: { input_tokens: 2, output_tokens: 3 },
  } }));
  const client = { client: { send }, credential: () => "fixture-credential" };
  const create = () => new ModelActivities(store, config, client);
  return { store, send, create, root, config, client };
}
function request(activityId = "auditor-a/discovery") {
  return { activityId, modelProfileId: "auditor-a", protocol: "discovery@1", messages: [{ role: "user" as const, content: "Return a JSON answer." }], signal: new AbortController().signal,
    schema: { parse(value: unknown) {
      if (typeof value !== "object" || value === null || !("answer" in value) || typeof value.answer !== "string") throw new Error("INVALID_ANSWER");
      return { answer: value.answer };
    } },
  };
}

describe("durable model activities", () => {
  it("reuses a completed call after restart, records usage, and deduplicates concurrent calls", async () => {
    const { create, send, store } = await fixture();
    const activities = create();
    expect(await Promise.all([activities.invoke(request()), activities.invoke(request())])).toEqual([{ answer: "ok" }, { answer: "ok" }]);
    expect(await create().invoke(request())).toEqual({ answer: "ok" });
    expect(send).toHaveBeenCalledTimes(1);
    const artifacts = await store.listArtifacts();
    const trace = artifacts.find(({ kind }) => kind.endsWith("-trace"));
    if (trace === undefined) throw new Error("TRACE_ABSENT");
    expect(JSON.parse((await store.readArtifact(trace.artifactId)).content)).toMatchObject({ provenance: { providerId: "openai", usage: { inputTokens: 2, outputTokens: 3 } } });
  });

  it("refuses changed prompts or protocol versions for the same activity", async () => {
    const { create, send } = await fixture();
    await create().invoke(request());
    await expect(create().invoke({ ...request(), protocol: "discovery@2" })).rejects.toThrow("MODEL_ACTIVITY_INPUT_CHANGED");
    await expect(create().invoke({ ...request(), messages: [{ role: "user", content: "Different" }] })).rejects.toThrow("MODEL_ACTIVITY_INPUT_CHANGED");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("leaves a shared start out of a call's identity and recorded request, so a call recorded before it was marked is reused", async () => {
    const { create, send, store } = await fixture();
    expect(await create().invoke(request())).toEqual({ answer: "ok" });
    const marked = { ...request(), messages: [{ role: "user" as const, content: "Return a JSON answer.", sharedStart: 6 }] };
    expect(await create().invoke(marked)).toEqual({ answer: "ok" });
    expect(send).toHaveBeenCalledTimes(1);
    expect(await create().invoke({ ...marked, activityId: "auditor-a/other" })).toEqual({ answer: "ok" });
    expect(send).toHaveBeenCalledTimes(2);
    const recorded = (await store.listArtifacts()).filter(({ kind }) => kind.endsWith("-input"));
    expect(recorded).toHaveLength(2);
    for (const { artifactId } of recorded) expect((await store.readArtifact(artifactId)).content).not.toContain("sharedStart");
  });

  it("sends the mark of a message that stands for archived exchanges, and leaves it out of the identity and the record too", async () => {
    const { store, config } = await fixture();
    const execution = config.workflow["modelExecution"] as { endpoints: Record<string, unknown>[] };
    const claude = runConfigSchema.parse({ ...config, models: { "auditor-a": { ...config.models["auditor-a"], transport: "anthropic-messages", modelId: "claude-opus-5-6" } },
      workflow: { modelExecution: { ...execution, endpoints: [{ ...execution.endpoints[0], transport: "anthropic-messages" }] } } });
    const send = vi.fn<HttpClient["send"]>(async () => ({ status: 200, headers: {}, body: { content: [{ type: "text", text: '{"answer":"ok"}' }], stop_reason: "end_turn", usage: { input_tokens: 2, output_tokens: 3 } } }));
    const create = () => new ModelActivities(store, claude, { client: { send }, credential: () => "fixture-credential" });
    const conversation = (activityId: string, mark: { standsForEarlier?: true }) => ({ ...request(activityId), messages: [{ role: "user" as const, content: "Return a JSON answer." }, { role: "user" as const, content: "Archived.", ...mark },
      { role: "assistant" as const, content: "", toolCalls: [{ id: "call-1", name: "lookup", arguments: {}, providerState: { anthropicThinking: [{ type: "thinking", thinking: "", signature: "sig-1" }] } }] }, { role: "tool" as const, content: "found", toolCallId: "call-1", toolName: "lookup" }] });
    await create().invoke(conversation("auditor-a/unmarked", {}));
    expect(JSON.stringify(send.mock.calls[0]?.[0].body)).toContain("sig-1");
    expect(await create().invoke(conversation("auditor-a/unmarked", { standsForEarlier: true }))).toEqual({ answer: "ok" });
    expect(send).toHaveBeenCalledTimes(1);
    await create().invoke(conversation("auditor-a/marked", { standsForEarlier: true }));
    expect(JSON.stringify(send.mock.calls[1]?.[0].body)).not.toContain("sig-1");
    for (const { kind, artifactId } of await store.listArtifacts()) if (kind.endsWith("-input")) expect((await store.readArtifact(artifactId)).content).not.toContain("standsForEarlier");
  });

  it("says which recorded activity no longer matches, and to resume with the version the run started on or start again", async () => {
    // Observed live (veritra, October 25): a code change altered one sentence every critic batch carries, and the resume
    // failed with the bare code MODEL_ACTIVITY_INPUT_CHANGED.
    const reworded = (activityId: string) => ({ ...request(activityId), messages: [{ role: "user" as const, content: "Return a JSON answer, reworded." }] });
    const unrecorded = await fixture();
    await unrecorded.create().invoke(request("critic/review/batch-1"));
    await expect(unrecorded.create().invoke(reworded("critic/review/batch-1"))).rejects.toThrow(/^MODEL_ACTIVITY_INPUT_CHANGED:critic\/review\/batch-1: the request this version of arbitra makes for critic\/review\/batch-1 differs from the one the run recorded, so the run cannot reuse that work\. Resume it with the arbitra version it started on, or start a new run\.$/u);
    // The run recorded the build it started on: the message names it, for a finished call and for one that failed.
    const { create, send, store } = await fixture();
    await store.publish("environment-versions", { arbitra: "45ed1d2", cli: {} });
    await create().invoke(request("critic/review/batch-1"));
    await expect(create().invoke(reworded("critic/review/batch-1"))).rejects.toThrow(/^MODEL_ACTIVITY_INPUT_CHANGED:critic\/review\/batch-1: .* Resume it with the arbitra version it started on, "45ed1d2", or start a new run\.$/u);
    send.mockResolvedValue({ status: 500, headers: {}, body: {} });
    await expect(create().invoke(request("critic/review/batch-2"))).rejects.toThrow("Provider openai failed");
    await expect(create().invoke(reworded("critic/review/batch-2"))).rejects.toThrow(/^MODEL_ACTIVITY_INPUT_CHANGED:critic\/review\/batch-2: .*"45ed1d2"/u);
  });

  it("keeps failed attempts charged across restart and binds their original input", async () => {
    const { create, send } = await fixture(100);
    send.mockResolvedValue({ status: 500, headers: {}, body: {} });
    await expect(create().invoke(request())).rejects.toThrow("Provider openai failed");
    await expect(create().invoke({ ...request(), protocol: "changed" })).rejects.toThrow("MODEL_ACTIVITY_INPUT_CHANGED");
    await expect(create().invoke(request())).rejects.toMatchObject({ state: "SUSPENDED_BUDGET" });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("releases a refused attempt so its retry completes within a budget the estimate alone would exhaust", async () => {
    const { create, send } = await fixture(100, 1);
    send.mockResolvedValueOnce({ status: 429, headers: { "retry-after": "0" }, body: {} });
    await expect(create().invoke(request())).resolves.toEqual({ answer: "ok" });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("keeps the estimate for a structured overload when the budget cannot cover a retry", async () => {
    const { create, send } = await fixture(100, 1);
    send.mockResolvedValueOnce({ status: 503, headers: {}, body: { error: { message: "The model is overloaded", type: "overloaded_error" } } });
    await expect(create().invoke(request())).rejects.toMatchObject({ state: "SUSPENDED_BUDGET" });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("takes a validated answer from its trace when the answer's mapping was never written, and never asks again", async () => {
    // The answer and its trace were saved, the mapping write failed, and the next call paid for the answer twice.
    const { create, send, store } = await fixture();
    const publish = store.publish.bind(store);
    const failing = vi.spyOn(store, "publish").mockImplementation(async (kind, value, nodeId) => {
      if (/^model-activity-[0-9a-f]{64}$/u.test(kind)) throw new Error("MAPPING_WRITE_FAILED");
      return publish(kind, value, nodeId);
    });
    await expect(create().invoke(request())).rejects.toThrow("MAPPING_WRITE_FAILED");
    failing.mockRestore();
    // Only the same request may take it.
    await expect(create().invoke({ ...request(), protocol: "discovery@2" })).rejects.toThrow("MODEL_ACTIVITY_INPUT_CHANGED");
    expect(await create().invoke(request())).toEqual({ answer: "ok" });
    expect(await create().invoke(request())).toEqual({ answer: "ok" });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("does not persist invalid JSON as a completed result and retains both attempts", async () => {
    const { create, send, store } = await fixture();
    send.mockResolvedValueOnce({ status: 200, headers: {}, body: { output_text: "not JSON" } });
    await expect(create().invoke(request())).rejects.toThrow("MODEL_ACTIVITY_INVALID_JSON");
    expect(await create().invoke(request())).toEqual({ answer: "ok" });
    const trace = (await store.listArtifacts()).find(({ kind }) => kind.endsWith("-trace"));
    if (trace === undefined) throw new Error("TRACE_ABSENT");
    expect(JSON.parse((await store.readArtifact(trace.artifactId)).content).attempts).toHaveLength(2);
  });

  it("replays a saved answer asked under a higher output ceiling when it fits the lower one, and keeps a resume strict", async () => {
    // Since October 25, 2026 a verification answer asks for at most 16,000 tokens where earlier runs asked for the
    // model's ceiling (128,000), and a replay of such a run asked every verification question again.
    const { create, send, store, root, config, client } = await fixture();
    const question = request("verification/C-1/turn-0");
    await create().invoke(question);
    const replay = async (runId: string, changed: Partial<ReturnType<typeof request>> & { maximumOutputTokens: number }) => {
      const target = new RunStore(root, runId);
      const seed = new IncrementalSeed(store, target, { baseRunId: store.runId, stages: [{ stage: "verification", decision: "reuse" }] } as unknown as IncrementalContract);
      await new ModelActivities(target, config, client, seed).invoke({ ...question, ...changed });
      const record = (await target.listArtifacts()).find(({ kind }) => kind.startsWith("incremental-activity-"));
      return record === undefined ? null : JSON.parse((await target.readArtifact(record.artifactId)).content) as { decision: string; reason?: string };
    };
    // The saved answer wrote 3 tokens under the run's ceiling of 10.
    expect(await replay("replay-fits", { maximumOutputTokens: 5 })).toMatchObject({ decision: "reused" });
    expect(send).toHaveBeenCalledTimes(1);
    expect(await replay("replay-above", { maximumOutputTokens: 2 })).toMatchObject({ decision: "regenerated", reason: "source_output_above_ceiling" });
    expect(await replay("replay-changed", { maximumOutputTokens: 5, messages: [{ role: "user", content: "Different" }] })).toMatchObject({ decision: "regenerated", reason: "activity_identity_changed" });
    expect(send).toHaveBeenCalledTimes(3);
    // The run itself, resumed, does not take its answer under another ceiling.
    await expect(create().invoke({ ...question, maximumOutputTokens: 5 })).rejects.toThrow("MODEL_ACTIVITY_INPUT_CHANGED");
    expect(send).toHaveBeenCalledTimes(3);
  });

  it("rejects cancelled calls before publishing or spending", async () => {
    const { create, send, store } = await fixture();
    const controller = new AbortController(); controller.abort();
    await expect(create().invoke({ ...request(), signal: controller.signal })).rejects.toThrow("MODEL_ACTIVITY_CANCELLED");
    expect(send).not.toHaveBeenCalled();
    expect(await store.listArtifacts()).toEqual([]);
  });
});

describe("prompt-JSON replies", () => {
  it("accepts the requested leading <quotes> block and a Markdown fence, and nothing looser", () => {
    expect(parsePromptJson('{"a":1}')).toEqual({ a: 1 });
    expect(parsePromptJson('<quotes>\n1. "x" (src/a.js:1-2: `a < b`)\n</quotes>\n\n{"a":1}')).toEqual({ a: 1 });
    expect(parsePromptJson('<quotes>q</quotes>\n```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(parsePromptJson('```\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(parsePromptJson('<quotes>\nexport const a = { b: 1 };\n</quotes>\n\nThe session logic is risky.\n\n```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(parsePromptJson('<quotes>q</quotes>\nReasoning mentions {"a":0} inline.\n{\n  "a": 1\n}\n')).toEqual({ a: 1 });
    expect(() => parsePromptJson('Here is the answer: {"a":1}')).toThrow("MODEL_ACTIVITY_INVALID_JSON");
    expect(() => parsePromptJson('{"a":1}\nThanks!')).toThrow("MODEL_ACTIVITY_INVALID_JSON");
    expect(() => parsePromptJson('{"a":1}\n<quotes>late</quotes>')).toThrow("MODEL_ACTIVITY_INVALID_JSON");
  });

  it("reads past closing brackets left over after a complete document, and past a fenced block the model abandoned", () => {
    // Observed live (P20 pilot): long task expansions ended "}}" where "}" closed the document.
    expect(parsePromptJson('{"task":{"id":"TASK-1","notes":["a } in text"]},"estimatedTurns":6}}')).toEqual({ task: { id: "TASK-1", notes: ["a } in text"] }, estimatedTurns: 6 });
    expect(parsePromptJson('[{"a":1}]]\n')).toEqual([{ a: 1 }]);
    expect(parsePromptJson('<quotes>q</quotes>\n```json\n{"a":{"b":1}}}\n```')).toEqual({ a: { b: 1 } });
    expect(parsePromptJson('```json\n{"a":0,\n```\n\nI need to correct that output.\n\n```json\n{"a":1}\n```')).toEqual({ a: 1 });
    // Anything but brackets after the document is still refused, and so is a document cut short.
    expect(() => parsePromptJson('{"a":1}},"b":2}')).toThrow("MODEL_ACTIVITY_INVALID_JSON");
    expect(() => parsePromptJson('{"a":1}} done')).toThrow("MODEL_ACTIVITY_INVALID_JSON");
    expect(() => parsePromptJson('{"a":{"b":1}')).toThrow("MODEL_ACTIVITY_INVALID_JSON");
    expect(() => parsePromptJson('{"a":1,}}')).toThrow("MODEL_ACTIVITY_INVALID_JSON");
  });
});

it("refuses filtered Chat before accepting partial JSON or dispatching tool calls", async () => {
  const { store, config, send, client } = await fixture();
  const execution = config.workflow["modelExecution"] as { endpoints: Record<string, unknown>[] };
  const chat = runConfigSchema.parse({ ...config, models: { "auditor-a": { ...config.models["auditor-a"], transport: "openai-chat" } },
    workflow: { modelExecution: { ...execution, endpoints: [{ ...execution.endpoints[0], transport: "openai-chat" }] } } });
  send.mockResolvedValue({ status: 200, headers: {}, body: { choices: [{ finish_reason: "content_filter", message: {
    content: '{"answer":"partial"}', tool_calls: [{ id: "a", function: { name: "lookup", arguments: "{}" } }],
  } }], usage: { prompt_tokens: 2, completion_tokens: 3 } } });
  const activities = new ModelActivities(store, chat, client);
  await expect(activities.invoke(request())).rejects.toThrow("MODEL_ACTIVITY_REFUSED");
  expect(send).toHaveBeenCalledTimes(1);
  expect(await store.tokenBudgetSnapshot()).toMatchObject({ reservations: [{ usage: { inputTokens: 2, outputTokens: 3 } }] });
});

it.each([408, 504])("retries upstream HTTP %i without splitting the discovery unit", async (status) => {
  const { create, send } = await fixture(10_000, 1);
  send.mockResolvedValue({ status, headers: {}, body: {} });
  await expect(create().invoke({ ...request(), splitOnTimeLimit: true })).rejects.toMatchObject({
    name: "ProviderInvocationFailure", causeCode: "TIMEOUT", timeoutOrigin: "upstream", attempts: 2,
  });
  expect(send).toHaveBeenCalledTimes(2);
});

it("splits a discovery unit when the local deadline expires", async () => {
  const { create, send } = await fixture(10_000, 1);
  send.mockImplementation(({ signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(new Error("stopped")), { once: true });
  }));
  await expect(create().invoke({ ...request(), splitOnTimeLimit: true })).rejects.toMatchObject({ name: "ModelTimeLimitError" });
  expect(send).toHaveBeenCalledTimes(1);
});

it("masks all words in quoted source before dispatching a JSON discovery request", async () => {
  const { create, send } = await fixture();
  const content = JSON.stringify({ source: 'passphrase = "blue meadow orange moon"; keep();', path: "fixture.ts" });
  await create().invoke({ ...request(), messages: [{ role: "user", content }] });
  const body = JSON.stringify(send.mock.calls[0]?.[0].body);
  expect(body).not.toMatch(/blue|meadow|orange|moon/u);
  expect(body).toContain("[REDACTED:assigned_secret]");
  expect(body).toContain("keep();");
});

it("publishes compact charges while preserving all settled activity IDs on restart", async () => {
  const { create, store, root } = await fixture();
  await create().invoke(request("one"));
  await create().invoke(request("two"));
  const latest = (await store.listArtifacts()).find(({ kind }) => kind === "model-token-budget");
  const raw = JSON.parse((await store.readArtifact(latest?.artifactId ?? "")).content) as unknown;
  expect(raw).toMatchObject({ schemaVersion: 2, attempts: 2, charged: 10, reservations: [] });
  const restarted = new RunStore(root, "run-1");
  expect((await restarted.tokenBudgetSnapshot()).reservations.map(({ activityId }) => activityId)).toEqual(["one", "two"]);
});

it("counts a retried incremental dispatch once", async () => {
  const { store, root, config, client, send } = await fixture(10_000, 1);
  const contract = { baseRunId: "base", stages: [] } as unknown as IncrementalContract;
  await store.publish("incremental-contract", contract);
  send.mockResolvedValueOnce({ status: 429, headers: { "retry-after": "0" }, body: {} });
  await new ModelActivities(store, config, client, new IncrementalSeed(new RunStore(root, "base"), store, contract)).invoke(request());
  expect(send).toHaveBeenCalledTimes(2);
  expect((await incrementalReport(store))?.savedWork.modelCalls.made).toBe(1);
});

it.each(["receipt", "lookup", "append", "trace", "mapping"])("recovers one charged answer after a failed %s", async (step) => {
  const { create, send, store, root, config, client } = await fixture();
  const publish = store.publish.bind(store);
  const error = new Error("trace storage unavailable");
  if (step === "lookup") vi.spyOn(store, "nextModelTraceAttempt").mockRejectedValueOnce(error);
  if (step === "append") vi.spyOn(store, "recordModelTrace").mockRejectedValueOnce(error);
  vi.spyOn(store, "publish").mockImplementation(async (kind, value, nodeId) => {
    if (step === "receipt" && kind.startsWith("recovery-")) throw error;
    if (step === "trace" && kind.endsWith("-trace") || step === "mapping" && /^model-activity-[0-9a-f]{64}$/u.test(kind)) throw error;
    return publish(kind, value, nodeId);
  });
  await expect(create().invoke(request())).rejects.toBe(error);
  const resume = () => new ModelActivities(new RunStore(root, store.runId), config, client);
  await expect(resume().invoke({ ...request(), protocol: "discovery@2" })).rejects.toThrow("MODEL_ACTIVITY_INPUT_CHANGED");
  expect(await resume().invoke(request())).toEqual({ answer: "ok" });
  expect(await resume().invoke(request())).toEqual({ answer: "ok" });
  expect(send).toHaveBeenCalledTimes(1);
  expect(await loadActivityTraces(root, store.runId)).toMatchObject([
    { attempt: 1, tokenUsage: { inputTokens: 2, outputTokens: 3 }, outcome: "success" },
  ]);
});

it.each([
  [new ProviderUsageLimitError("limit", 1), "ProviderUsageLimitError"],
  [new ProviderBudgetSuspendedError("budget"), "ProviderBudgetSuspendedError"],
  [new ProviderInvocationFailure("cut", 1, "OUTPUT_LIMIT"), "ModelOutputLimitError"],
  [new ProviderTimeLimitError("late", 1), "ModelTimeLimitError"],
] as const)("keeps the caller's typed failure for %s when trace storage fails", async (failure, name) => {
  const { create, store } = await fixture();
  const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
  const invoke = vi.spyOn(ModelPool.prototype, "invoke").mockRejectedValueOnce(failure);
  vi.spyOn(store, "recordModelTrace").mockRejectedValueOnce(new Error("private path"));
  try {
    const result = create().invoke(request());
    if (failure instanceof ProviderUsageLimitError || failure instanceof ProviderBudgetSuspendedError) await expect(result).rejects.toBe(failure);
    else await expect(result).rejects.toMatchObject({ name, activityId: request().activityId });
    expect(warning).toHaveBeenCalledWith(expect.stringContaining("trace"), { code: "MODEL_TRACE_WRITE_FAILED" });
    expect(JSON.stringify(warning.mock.calls)).not.toContain("private path");
    expect((await store.listArtifacts()).some(item => item.kind.startsWith("recovery-model-activity-"))).toBe(false);
  } finally { invoke.mockRestore(); warning.mockRestore(); }
});

it.each([8, 64])("does not copy the artifact map or enumerate descriptors for activity hits and misses with %i extra artifacts", async (size) => {
  const { create, store, send } = await fixture();
  await create().invoke(request());
  const activities = create();
  for (let i = 0; i < size; i++) await store.publish(`bulk-${i}`, { i });
  const listed = await store.listArtifacts();
  const descriptor = listed.at(-1);
  if (!descriptor) throw new Error("missing fixture");
  const iterator = vi.spyOn(Map.prototype, Symbol.iterator);
  const list = vi.spyOn(store, "listArtifacts");
  try {
    await store.publish("bulk-0", { size });
    await store.readArtifact(descriptor.artifactId);
    await expect(store.readArtifact("missing")).rejects.toThrow("ARTIFACT_ABSENT");
    expect(await activities.invoke(request())).toEqual({ answer: "ok" });
    await expect(activities.invoke({ ...request("missing"), replayOnly: true })).rejects.toThrow("MODEL_ACTIVITY_NOT_COMPLETED");
    expect(send).toHaveBeenCalledTimes(1);
    const copied = iterator.mock.contexts.filter((map): map is Map<unknown, unknown> => map instanceof Map && map.has("bulk-0")).reduce((sum, map) => sum + map.size, 0);
    expect({ copied, listings: list.mock.calls.length }).toEqual({ copied: 0, listings: 0 });
  } finally { iterator.mockRestore(); list.mockRestore(); }
  expect(listed.at(-1)).toBe(descriptor);
  expect((await store.listArtifacts()).at(-1)?.kind).toBe("bulk-0");
});

it("bounds JSON parsing and surplus-closer scans across unmatched opening lines", () => {
  const work = [256, 512].map(lines => {
    const text = "[\n".repeat(lines);
    const parse = vi.spyOn(JSON, "parse");
    const scan = vi.spyOn(String.prototype, "trimStart");
    try {
      expect(() => parsePromptJson(text)).toThrow("MODEL_ACTIVITY_INVALID_JSON");
      return parse.mock.calls.reduce((sum, [candidate]) => sum + candidate.length, 0)
        + scan.mock.contexts.reduce<number>((sum, candidate) => sum + String(candidate).length, 0);
    } finally { parse.mockRestore(); scan.mockRestore(); }
  });
  expect(work[0]).toBeLessThanOrEqual(64 * 512);
  expect(work[1]).toBeLessThanOrEqual(64 * 1024);
  expect(work[1]).toBeLessThanOrEqual(2.2 * (work[0] ?? 0));
});

it("keeps the first recoverable document after bracketed prose and unmatched quotes", () => {
  const prose = '[notes "unfinished\n'.repeat(12);
  expect(parsePromptJson(prose + '[\n{"answer":"ok"}\n]]')).toEqual([{ answer: "ok" }]);
});

it.each(["trace", "mapping"])("recovers an unmapped answer after adding an unrelated endpoint at %s failure", async step => {
  const { create, store, root, config, client, send } = await fixture();
  const publish = store.publish.bind(store);
  vi.spyOn(store, "publish").mockImplementation(async (kind, value, nodeId) => {
    if (step === "trace" ? kind.endsWith("-trace") : /^model-activity-[0-9a-f]{64}$/u.test(kind)) throw new Error("interrupted");
    return publish(kind, value, nodeId);
  });
  await expect(create().invoke(request())).rejects.toThrow("interrupted");
  const execution = config.workflow["modelExecution"] as { endpoints: Record<string, unknown>[] };
  const primary = execution.endpoints[0];
  const other = { ...primary, id: "extra", endpoint: "https://other.example/v1" };
  const resume = (endpoints: unknown[]) => new ModelActivities(new RunStore(root, store.runId), runConfigSchema.parse({
    ...config, workflow: { ...config.workflow, modelExecution: { ...execution, endpoints } },
  }), client);
  await expect(resume([{ ...primary, endpoint: other.endpoint }]).invoke({ ...request(), replayOnly: true })).rejects.toThrow("MODEL_ACTIVITY_NOT_COMPLETED");
  const restarted = resume([primary, other]);
  await expect(restarted.invoke({ ...request(), schema: { parse: () => { throw new Error("schema changed"); } }, replayOnly: true })).rejects.toThrow("schema changed");
  expect(await restarted.invoke(request())).toEqual({ answer: "ok" });
  expect(send).toHaveBeenCalledTimes(1);
  expect(await loadActivityTraces(root, store.runId)).toHaveLength(1);
});

it("keeps fingerprint-only recovery for legacy trace and output artifacts", async () => {
  const { create, store, root, config, client, send } = await fixture();
  await create().invoke(request());
  const trace = (await store.listArtifacts()).find(item => item.kind.endsWith("-trace"));
  if (!trace) throw new Error("TRACE_ABSENT");
  const { fingerprint } = await store.artifacts.get<{ fingerprint: string }>(trace.ref);
  const legacy = new RunStore(root, "legacy");
  const output = await legacy.artifacts.put({ fingerprint, value: { answer: "old" } }, "json", { durability: "expensive" });
  await legacy.publish(trace.kind, { fingerprint, outputValidated: true, terminal: { outputArtifactRef: output.relativePath } });
  const execution = config.workflow["modelExecution"] as Record<string, unknown>;
  const changed = runConfigSchema.parse({ ...config, workflow: { modelExecution: { ...execution, maximumRetries: 1 } } });
  await expect(new ModelActivities(legacy, changed, client).invoke({ ...request(), replayOnly: true })).rejects.toThrow("MODEL_ACTIVITY_NOT_COMPLETED");
  expect(await new ModelActivities(legacy, config, client).invoke(request())).toEqual({ answer: "old" });
  expect(send).toHaveBeenCalledTimes(1);
});

it.each(["effort", "maximumOutputTokens", "profile", "endpoint", "protocolIdentity", "responseMode", "harnessIdentity", "unchanged", "legacy"])(
  "records unanswered input settings on restart: %s", async field => {
    const { config, store, create, root, send, client } = await fixture();
    send.mockResolvedValueOnce({ status: 500, headers: {}, body: {} });
    await expect(create().invoke(request())).rejects.toThrow("Provider openai failed");
    const prior = (await store.listArtifacts()).find(item => item.kind.endsWith("-input"));
    if (!prior) throw new Error("INPUT_ABSENT");
    const old = JSON.parse((await store.readArtifact(prior.artifactId)).content) as Record<string, unknown>;
    if (field === "legacy") {
      delete old["settings"];
      await store.publish(prior.kind, old);
    }
    const changed = structuredClone(config);
    if (field === "profile") Object.assign(changed.models["auditor-a"] ?? {}, { modelId: "other-model" });
    if (field === "endpoint") {
      const execution = changed.workflow["modelExecution"] as { endpoints: { endpoint: string }[] };
      Object.assign(execution.endpoints[0] ?? {}, { endpoint: "https://other.example/v1" });
    }
    const resumed = new ModelActivities(new RunStore(root, store.runId), changed, client);
    await resumed.invoke({ ...request(), schema: { parse: (value: unknown) => value },
      ...(field === "effort" ? { effort: "high" as const } : {}),
      ...(field === "maximumOutputTokens" ? { maximumOutputTokens: 5 } : {}),
      ...(field === "responseMode" ? { responseMode: "harness_turn" as const } : {}),
      ...(field === "protocolIdentity" ? { protocolIdentity: { protocolId: "discovery", protocolVersion: "1", protocolHash: "0".repeat(64) } } : {}),
      ...(field === "harnessIdentity" ? { harnessIdentity: { id: "custom", version: "1", policyHash: "policy" } } : {}),
    });
    expect(send).toHaveBeenCalledTimes(2);
    expect((await loadActivityTraces(root, store.runId)).map(trace => trace.attempt)).toEqual([1, 2]);
    const current = await store.artifactByKind(prior.kind);
    const recorded = (await store.readArtifact(current?.artifactId ?? "")).content;
    const change = (JSON.parse(recorded) as { settingsChange?: { previousInput: string; changed: string[]; unknown: string[] } }).settingsChange;
    if (field === "unchanged") { expect(change).toBeUndefined(); return; }
    expect(change).toBeDefined();
    if (!change) throw new Error("CHANGE_ABSENT");
    expect(change.changed).toEqual(field === "legacy" ? [] : [field]);
    expect(change.unknown).toHaveLength(field === "legacy" ? 7 : 0);
    const previous = (await store.readArtifact(change.previousInput)).content;
    expect(JSON.parse(previous)).toEqual(old);
    expect(recorded + previous).not.toMatch(/fixture-credential|FIXTURE_KEY|https:\/\//u);
  });
