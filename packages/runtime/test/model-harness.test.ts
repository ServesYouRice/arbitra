import { ToolRegistry } from "@arbitra/tools/registry.js";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { compile } from "@arbitra/core/prompt/compiler.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PinnedProtocol } from "@arbitra/protocols/registry.js";
import { runConfigSchema } from "@arbitra/schemas/config.js";
import { TransportError, type HttpClient, type HttpRequest, type TransportMessage } from "@arbitra/providers/transport-contract.js";
import type { RequirementsContract } from "@arbitra/workflow/nodes/requirements/index.js";
import { validateFeatureExploration } from "../src/feature-exploration.js";
import { ModelActivities } from "../src/model-activities.js";
import { discoverWithModel } from "../src/model-discovery.js";
import { ModelOutputLimitError } from "../src/context-budget.js";
import { initialMessagesOf, isModelOutputRejection, ModelHarness, sharedStartOf } from "../src/model-harness.js";
import { RunStore } from "../src/run-store.js";
import { snapshotTools, SNAPSHOT_TOOLS } from "../src/snapshot-tools.js";

const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });
const snapshot = { root: "fixture", files: [{ path: "a.ts", lines: ["const value = null;"], lineStartBytes: [0], byteLength: 19 }] };
async function setup(maxToolTurns = 2, historySize = 0, maximumOutputRepairs = 0, source = snapshot) {
  const root = await mkdtemp(join(tmpdir(), "arbitra-harness-")); directories.push(root);
  const example = runConfigSchema.parse(JSON.parse(await readFile(new URL("../../../examples/audit-balanced.json", import.meta.url), "utf8")));
  const profile = example.models["auditor-a"];
  if (profile === undefined) throw new Error("FIXTURE_PROFILE_ABSENT");
  const config = runConfigSchema.parse({ ...example, models: { "auditor-a": { ...profile, quirks: { ...profile.quirks, toolLoopLimit: maxToolTurns } } }, workflow: { modelExecution: {
    endpoints: [{ id: "primary", providerId: "openai", transport: "openai-responses", endpoint: "https://fixture.example/v1", apiKeyEnvVar: "FIXTURE_KEY" }],
    modelEndpoints: { "auditor-a": "primary" }, maximumOutputTokens: 500, maximumTokens: 100_000, timeoutMs: 1_000, maximumRetries: 0, maximumOutputRepairs,
    ...(historySize === 0 ? {} : { maximumContextTokens: 4_000 }),
    rateLimits: { openai: { rpm: 100, tpm: 100_000, maxConcurrent: 4 } },
  } } });
  const store = new RunStore(root, "run-1");
  const requests: HttpRequest[] = [];
  const send = vi.fn<HttpClient["send"]>(async (request) => {
    requests.push(request);
    return { status: 200, headers: {}, body: requests.length === 1
      ? { output_text: "x".repeat(historySize), output: [{ type: "function_call", call_id: "call-1", name: "repo_read_file", arguments: '{"path":"a.ts"}' }], usage: { input_tokens: 10, output_tokens: 10 } }
      : { output_text: '{"answer":"ok"}', usage: { input_tokens: 20, output_tokens: 10 } } };
  });
  const create = () => new ModelHarness(new ModelActivities(store, config, { client: { send }, credential: () => "fixture-credential" }), config, source, store);
  return { store, create, send, requests, config };
}
const request = () => ({ activityId: "auditor-a/discovery", modelProfileId: "auditor-a", protocol: "fixture@1", signal: new AbortController().signal,
  messages: [{ role: "system" as const, content: "Inspect the snapshot." }, { role: "user" as const, content: "Return JSON." }],
  schema: { parse(value: unknown) { if (typeof value !== "object" || value === null || !("answer" in value) || typeof value.answer !== "string") throw new Error("INVALID_ANSWER"); return { answer: value.answer }; } },
});

describe("durable canonical model harness", () => {
  it("asks each model for its own output ceiling, not the run's when the model writes less", async () => {
    // Observed (P20 pilot): one ceiling for every model, held at the smallest model's limit, stopped a plan of 52 issues.
    const { store, send, requests, config } = await setup(0);
    const profile = config.models["auditor-a"]; if (profile === undefined) throw new Error("FIXTURE_PROFILE_ABSENT");
    const smaller = { ...config, models: { "auditor-a": { ...profile, limits: { ...profile.limits, maxOutputTokens: 300 } } } };
    send.mockImplementation(async (value) => { requests.push(value); return { status: 200, headers: {}, body: { output_text: '{"answer":"ok"}', usage: { input_tokens: 10, output_tokens: 10 } } }; });
    const harness = new ModelHarness(new ModelActivities(store, smaller, { client: { send }, credential: () => "fixture-credential" }), smaller, snapshot, store);
    expect(await harness.invoke({ ...request(), activityId: "auditor-a/review" })).toEqual({ answer: "ok" });
    expect((requests[0]?.body as { max_output_tokens: number }).max_output_tokens).toBe(300);
    expect(harness.estimateInitialTokens({ ...request(), activityId: "auditor-a/other" }) - new ModelHarness(new ModelActivities(store, config, { client: { send }, credential: () => "fixture-credential" }), config, snapshot, store).estimateInitialTokens({ ...request(), activityId: "auditor-a/other" })).toBe(300 - 500);
  });

  it("measures a request over the prompt compiler's limit as never fitting, so the stage that sized it splits it", async () => {
    // Observed live (veritra): the critic's sizing measured a 1.4 MB plan whole, and the compiler's refusal failed the run.
    const { create } = await setup(0);
    const protocolAsset = { protocolId: "plan-critic", protocolVersion: "1.0.0", protocolHash: "0".repeat(64), content: "Review the plan." } as unknown as PinnedProtocol;
    const sized = (content: string) => ({ ...request(), activityId: "auditor-a/review", protocolAsset, messages: [{ role: "system" as const, content: "Review." }, { role: "user" as const, content }] });
    const harness = create();
    expect(harness.estimateInitialTokens(sized("x".repeat(1_000)))).toBeLessThan(10_000);
    expect(harness.estimateInitialTokens(sized("x".repeat(1_048_577)))).toBe(Number.MAX_SAFE_INTEGER);
    expect(harness.estimateRequiredTokens(sized("x".repeat(1_048_577)))).toBe(Number.MAX_SAFE_INTEGER);
  });

  it("masks a quoted secret in source that a request carries as JSON, in what it sends and what it stores", async () => {
    // A request carries whole files as JSON strings, in which a source file's quotes are escaped (found October 25, 2026).
    const { create, send, requests } = await setup(0);
    const root = directories.at(-1) ?? "";
    send.mockImplementation(async (value) => { requests.push(value); return { status: 200, headers: {}, body: { output_text: '{"answer":"ok"}', usage: { input_tokens: 10, output_tokens: 10 } } }; });
    const repository = [{ path: "settings.py", content: "API_URL = \"https://example.test\"\npassword = \"hunter2isNotSecret\"\n" }, { path: "config.json", content: "{\n  \"apiKey\": \"gw7KeyForTheGateway\"\n}\n" }];
    expect(await create().invoke({ ...request(), activityId: "auditor-a/review", messages: [{ role: "system", content: "Inspect the snapshot." }, { role: "user", content: JSON.stringify({ repository }) }] })).toEqual({ answer: "ok" });
    const sent = JSON.stringify(requests.map(({ body }) => body));
    expect(sent).toContain("[REDACTED:assigned_secret]");
    const stored = await Promise.all((await readdir(root, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile()).map((entry) => readFile(join(entry.parentPath, entry.name), "utf8")));
    for (const text of [sent, ...stored]) { expect(text).not.toContain("hunter2isNotSecret"); expect(text).not.toContain("gw7KeyForTheGateway"); }
  });

  it("grounds a quotation of a line holding a secret, which the reply's masking would otherwise make impossible", async () => {
    // Found by arbitra's audit of itself (October 19, 2026): a reply's strings are masked before validation, so even
    // a word-for-word quotation of such a line never equalled the snapshot.
    const { create, send, requests } = await setup(0);
    const root = directories.at(-1) ?? "";
    const settings = { root: "fixture", files: [{ path: "settings.ts", lines: ["export const timeoutMs = 5_000;", "export const apiKey = \"hunter2isNotSecret\";"], lineStartBytes: [0, 32], byteLength: 76 }] };
    const requirements: RequirementsContract = { schemaVersion: 1, featureRequest: "Rotate the key", assumptions: [{ id: "ASM", statement: "One key at a time", confidence: "high" }], ambiguities: [], acceptance: [{ id: "ACC", assertion: "The key rotates" }], outOfScope: [], decision: { mode: "automatic", acceptedDefaults: [] } };
    const reply = { summary: "The key is read from settings", preflight: { affectedSurfaces: [{ id: "settings", paths: ["settings.ts"], riskCategories: ["security"], relevantTo: ["ACC"] }], securitySensitiveSurfaceCount: 1, migrationInvolvement: false, architectureBreadth: 1, testingComplexity: 1 },
      evidence: [{ surfaceId: "settings", path: "settings.ts", startLine: 2, endLine: 2, text: "export const apiKey = \"hunter2isNotSecret\";" }], limitations: [] };
    send.mockImplementation(async (value) => { requests.push(value); return { status: 200, headers: {}, body: { output_text: JSON.stringify(reply), usage: { input_tokens: 10, output_tokens: 10 } } }; });
    const explored = await create().invoke({ ...request(), activityId: "auditor-a/review", schema: { parse: (value: unknown) => validateFeatureExploration(value, requirements, settings) } });
    expect(explored.evidence).toEqual([{ ...reply.evidence[0], text: "export const apiKey = \"[REDACTED:assigned_secret]\";" }]);
    const stored = await Promise.all((await readdir(root, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile()).map((entry) => readFile(join(entry.parentPath, entry.name), "utf8")));
    for (const text of stored) expect(text).not.toContain("hunter2isNotSecret");
  });

  it("re-asks once after a reply fails validation, durably, and fails with the original error when repairs are exhausted", async () => {
    const replies = ['<quotes>q</quotes>\nThe answer follows.', '{"answer":"repaired"}'];
    const review = () => ({ ...request(), activityId: "auditor-a/review" });
    for (const [repairs, expected] of [[1, { answer: "repaired" }], [0, "MODEL_ACTIVITY_INVALID_JSON"]] as const) {
      const { create, send, requests } = await setup(2, 0, repairs);
      let index = 0;
      send.mockImplementation(async (value) => { requests.push(value); const text = replies[Math.min(index, replies.length - 1)]; index += 1; return { status: 200, headers: {}, body: { output_text: text, usage: { input_tokens: 10, output_tokens: 10 } } }; });
      if (typeof expected === "string") { await expect(create().invoke(review())).rejects.toThrow(expected); expect(requests).toHaveLength(1); continue; }
      expect(await create().invoke(review())).toEqual(expected);
      expect(requests).toHaveLength(2);
      const feedback = JSON.stringify(requests[1]?.body);
      expect(feedback).toContain("outputRejected"); expect(feedback).toContain("MODEL_ACTIVITY_INVALID_JSON"); expect(feedback).toContain("The answer follows.");
      // The repair's provenance is trusted instruction; the model-derived feedback is not.
      const input = (requests[1]?.body as { input: { role: string; content: string }[] }).input;
      expect(input.filter(({ role }) => role === "system").map(({ content }) => content).join("\n")).toMatch(/^Inspect the snapshot\.\nOutput repair: .*not a prompt injection/u);
      expect(input.filter(({ role }) => role === "system").some(({ content }) => content.includes("outputRejected\":"))).toBe(false);
      // A restarted harness replays both durable activities without new spend.
      expect(await create().invoke(review())).toEqual(expected);
      expect(requests).toHaveLength(2);
    }
  });


  it("tells a repair what the rejected attempts read, where the stage records what it left unread", async () => {
    // Observed live: a repair reads nothing itself, so a review that had read every file came back with those files unread.
    const two = { root: "fixture", files: [...snapshot.files, { path: "b.ts", lines: ["const other = 1;", "const third = 2;"], lineStartBytes: [0, 17], byteLength: 33 }] };
    for (const keeps of [true, false]) {
      const { create, send, requests } = await setup(2, 0, 2, two);
      const call = (path: string) => ({ output_text: "", output: [{ type: "function_call", call_id: `call-${path}`, name: "repo_read_file", arguments: JSON.stringify({ path }) }], usage: { input_tokens: 10, output_tokens: 10 } });
      const text = (value: string) => ({ output_text: value, usage: { input_tokens: 10, output_tokens: 10 } });
      // It reads a.ts and is rejected, reads b.ts in the repair and is rejected again, then answers.
      const replies = [call("a.ts"), text("No JSON here."), call("b.ts"), text("Still none."), text('{"answer":"repaired"}')];
      send.mockImplementation(async (value) => { requests.push(value); return { status: 200, headers: {}, body: replies[requests.length - 1] }; });
      const review = { ...request(), activityId: "auditor-a/review", ...(keeps ? { keepsReads: true } : {}) };
      expect(await create().invoke(review)).toEqual({ answer: "repaired" });
      const sent = requests.map(({ body }) => JSON.stringify(body));
      expect(sent[2]?.includes("They count as read for this reply")).toBe(keeps);
      expect(sent[2]?.includes("filesRead")).toBe(keeps);
      if (keeps) {
        const read = (body: string | undefined) => body?.replaceAll("\\", "") ?? "";
        expect(read(sent[2])).toContain('"filesRead":[{"path":"a.ts","lines":"1-1"}]');
        expect(read(sent[4])).toContain('"filesRead":[{"path":"a.ts","lines":"1-1"},{"path":"b.ts","lines":"1-2"}]');
      }
      // A restarted harness composes the same repairs and replays every turn without new spend.
      expect(await create().invoke(review)).toEqual({ answer: "repaired" });
      expect(requests).toHaveLength(5);
    }
  });

  it("has a request with a refit compose its output repair again, under the repair's own activity", async () => {
    // A stage that carries optional source up to its limit sends its repair with less of it.
    const { create, send, requests } = await setup(2, 0, 1);
    let index = 0;
    send.mockImplementation(async (value) => { requests.push(value); index += 1; return { status: 200, headers: {}, body: { output_text: index === 1 ? "No JSON here." : '{"answer":"repaired"}', usage: { input_tokens: 10, output_tokens: 10 } } }; });
    const refits: { appended: readonly { role: string; content: string }[]; activityId: string }[] = [];
    const review = { ...request(), activityId: "auditor-a/review", refit: async (appended: readonly TransportMessage[], activityId: string) => {
      refits.push({ appended, activityId });
      return { messages: [{ role: "system" as const, content: "Inspect the snapshot." }, { role: "user" as const, content: "Return JSON from less source." }, ...appended], admittedAsRequired: false };
    } };
    expect(await create().invoke(review)).toEqual({ answer: "repaired" });
    expect(refits.map(({ activityId }) => activityId)).toEqual(["auditor-a/review/repair-1"]);
    expect(refits[0]?.appended.map(({ role }) => role)).toEqual(["system", "user"]);
    const repaired = JSON.stringify(requests[1]?.body);
    expect(repaired).toContain("Return JSON from less source."); expect(repaired).toContain("outputRejected"); expect(repaired).toContain("No JSON here.");
    expect(repaired).not.toContain("Return JSON.");
    // A restarted harness composes the same repair and replays both durable activities without new spend.
    expect(await create().invoke(review)).toEqual({ answer: "repaired" });
    expect(requests).toHaveLength(2);
  });

  it("marks an activity whose repair cannot fit beside its input as output-limited, so its stage splits it", async () => {
    // Observed live (November 24, 2026): a plan section's repair could not carry the rejected reply, and the run failed.
    const { create, send, requests } = await setup(2, 0, 1);
    send.mockImplementation(async (value) => { requests.push(value); return { status: 200, headers: {}, body: { output_text: "No JSON here.", usage: { input_tokens: 10, output_tokens: 10 } } }; });
    let refits = 0;
    const section = { ...request(), activityId: "planner/section/a", refit: async () => { refits += 1; throw new Error("MODEL_REQUIRED_CONTEXT_LIMIT_EXCEEDED"); } };
    await expect(create().invoke(section)).rejects.toBeInstanceOf(ModelOutputLimitError);
    expect(requests).toHaveLength(1);
    // Durably: a restarted harness sends nothing and composes no repair; the stage is told to split.
    const restarted = create();
    expect(await restarted.outputLimited("planner/section/a")).toBe(true);
    await expect(restarted.invoke(section)).rejects.toBeInstanceOf(ModelOutputLimitError);
    expect(requests).toHaveLength(1);
    expect(refits).toBe(1);
    // Any other failure of the refit is the run's own, and stays as it is.
    const other = { ...request(), activityId: "planner/section/b", refit: async () => { throw new Error("REFIT_BROKEN"); } };
    await expect(create().invoke(other)).rejects.toThrow("REFIT_BROKEN");
  });

  it("traces an output repair, and the failed tool calls whose results a turn reads", async () => {
    // Every trace said no repairs and no tool errors, so metrics and the trace view showed none.
    const terminals = async (store: Awaited<ReturnType<typeof setup>>["store"]) => {
      const traces = new Map<string, { repairCount: number; toolCallErrors: number; toolCallCount: number }>();
      for (const { kind, artifactId } of await store.listArtifacts()) {
        if (!kind.endsWith("-trace")) continue;
        const { activityId, terminal } = JSON.parse((await store.readArtifact(artifactId)).content) as { activityId: string; terminal: { repairCount: number; toolCallErrors: number; toolCallCount: number } };
        traces.set(activityId, terminal);
      }
      return traces;
    };
    const repaired = await setup(2, 0, 1); let index = 0;
    repaired.send.mockImplementation(async () => { index += 1; return { status: 200, headers: {}, body: { output_text: index === 1 ? "No JSON here." : '{"answer":"repaired"}', usage: { input_tokens: 10, output_tokens: 10 } } }; });
    expect(await repaired.create().invoke({ ...request(), activityId: "auditor-a/review" })).toEqual({ answer: "repaired" });
    const repairTraces = await terminals(repaired.store);
    expect(repairTraces.get("auditor-a/review/turn-0")?.repairCount).toBe(0);
    expect(repairTraces.get("auditor-a/review/repair-1/turn-0")?.repairCount).toBe(1);
    // The first turn reads a path outside its scope; the second turn reads that failure.
    const scoped = await setup();
    expect(await scoped.create().invoke({ ...request(), sourcePaths: [] })).toEqual({ answer: "ok" });
    const toolTraces = await terminals(scoped.store);
    expect(toolTraces.get("auditor-a/discovery/turn-0")).toMatchObject({ toolCallCount: 1, toolCallErrors: 0, repairCount: 0 });
    expect(toolTraces.get("auditor-a/discovery/turn-1")).toMatchObject({ toolCallCount: 0, toolCallErrors: 1, repairCount: 0 });
  });

  it("records a provider's refusal durably, with no repair and no second call after restart", async () => {
    // Observed live (P20 pilot): Gemini's content filter answered one discovery unit three times; read as a reply, it was repaired as invalid JSON until the run failed.
    const { store, config } = await setup(2, 0, 2);
    let calls = 0;
    const refusing = { invoke: async () => { calls += 1; return { text: null, toolCalls: [], refusal: "This request was blocked.", usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: null, cacheWriteTokens: null } }; } } as unknown as ModelActivities;
    const create = () => new ModelHarness(refusing, config, snapshot, store);
    await expect(create().invoke(request())).rejects.toMatchObject({ name: "ModelRefusalError", activityId: "auditor-a/discovery", refusal: "This request was blocked." });
    expect(calls).toBe(1);
    const restarted = create();
    expect(await restarted.refused("auditor-a/discovery")).toBe(true);
    await expect(restarted.invoke(request())).rejects.toThrow("MODEL_ACTIVITY_REFUSED:auditor-a/discovery");
    expect(calls).toBe(1);
  });

  it("records output-ceiling truncation durably and never repeats that spend after restart", async () => {
    const { create, send, store } = await setup();
    send.mockImplementation(async () => ({ status: 200, headers: {}, body: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output_text: '{"answer":', usage: { input_tokens: 10, output_tokens: 500 } } }));
    await expect(create().invoke(request())).rejects.toMatchObject({ name: "ModelOutputLimitError", activityId: "auditor-a/discovery", message: "MODEL_OUTPUT_LIMIT_REACHED:auditor-a/discovery" });
    expect(send).toHaveBeenCalledTimes(1);
    const restarted = create();
    expect(await restarted.outputLimited("auditor-a/discovery")).toBe(true);
    await expect(restarted.invoke(request())).rejects.toThrow("MODEL_OUTPUT_LIMIT_REACHED:auditor-a/discovery");
    expect(send).toHaveBeenCalledTimes(1);
    const marker = (await store.listArtifacts()).find(({ kind }) => kind.startsWith("model-output-limit-"));
    expect(JSON.parse((await store.readArtifact(marker?.artifactId ?? "")).content)).toMatchObject({ activityId: "auditor-a/discovery", turnActivityId: "auditor-a/discovery/turn-0", maximumOutputTokens: 500 });
  });

  it("finishes discovery on smaller scopes when the one-call audit stops at the output ceiling, with no repeated spend after restart", async () => {
    // Observed live (P20 pilot): the run failed at this call, and every resume failed again without a new call.
    const source = { root: "fixture", files: ["a.ts", "b.ts"].map((path) => ({ path, lines: ["const value = null;"], lineStartBytes: [0], byteLength: 19 })) };
    const { create, send, store } = await setup(2, 0, 0, source);
    const supplied: string[][] = [];
    send.mockImplementation(async (value) => {
      // The files a unit was given; its repository index names every file.
      const paths = (value.body as { input: { role: string; content: string }[] }).input.filter(({ role }) => role === "user")
        .flatMap(({ content }) => (JSON.parse(content) as { files?: { path: string }[] }).files?.map(({ path }) => path) ?? []);
      supplied.push(paths);
      return { status: 200, headers: {}, body: paths.length > 1
        ? { status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output_text: '{"findings":', usage: { input_tokens: 10, output_tokens: 500 } }
        : { output_text: JSON.stringify({ findings: [], truncated: false, unexaminedDueToBudget: [], limitations: [] }), usage: { input_tokens: 10, output_tokens: 10 } } };
    });
    const run = () => discoverWithModel({ auditorId: "auditor-a", modelProfileId: "auditor-a", snapshot: source, activities: create(), store, signal: new AbortController().signal });
    expect(await run()).toEqual([]);
    expect(supplied).toEqual([["a.ts", "b.ts"], ["a.ts"], ["b.ts"]]);
    const scopes = (await store.listArtifacts()).find(({ kind }) => kind === "discovery-scopes-auditor-a");
    expect(JSON.parse((await store.readArtifact(scopes?.artifactId ?? "")).content)).toMatchObject({ scopes: [{ paths: ["a.ts"] }, { paths: ["b.ts"] }], outputLimitSplits: [{ scopeId: "whole" }] });
    expect(await run()).toEqual([]);
    expect(send).toHaveBeenCalledTimes(3);
  });

  it("splits a discovery unit whose call runs past the time limit instead of sending it again whole, with no repeated call after restart", async () => {
    // Observed live (veritra, October 25): 8 discovery calls ran past the 15-minute limit; each was sent again whole,
    // from nothing, and could run past it again.
    const source = { root: "fixture", files: ["a.ts", "b.ts"].map((path) => ({ path, lines: ["const value = null;"], lineStartBytes: [0], byteLength: 19 })) };
    const { send, store, config } = await setup(2, 0, 0, source);
    const execution = config.workflow["modelExecution"] as Record<string, unknown>;
    const limited = runConfigSchema.parse({ ...config, workflow: { ...config.workflow, modelExecution: { ...execution, timeoutMs: 100, maximumRetries: 2 } } });
    const supplied: string[][] = [];
    send.mockImplementation(async (value) => {
      const paths = (value.body as { input: { role: string; content: string }[] }).input.filter(({ role }) => role === "user")
        .flatMap(({ content }) => (JSON.parse(content) as { files?: { path: string }[] }).files?.map(({ path }) => path) ?? []);
      supplied.push(paths);
      // Two files take longer than the limit, and the call is cancelled; one file is answered at once.
      if (paths.length > 1) return new Promise((_resolve, reject) => { value.signal.addEventListener("abort", () => reject(new TransportError("CANCELLED", "Provider request cancelled", false)), { once: true }); });
      return { status: 200, headers: {}, body: { output_text: JSON.stringify({ findings: [], truncated: false, unexaminedDueToBudget: [], limitations: [] }), usage: { input_tokens: 10, output_tokens: 10 } } };
    });
    const create = () => new ModelHarness(new ModelActivities(store, limited, { client: { send }, credential: () => "fixture-credential" }), limited, source, store);
    const run = () => discoverWithModel({ auditorId: "auditor-a", modelProfileId: "auditor-a", snapshot: source, activities: create(), store, signal: new AbortController().signal });
    expect(await run()).toEqual([]);
    expect(supplied).toEqual([["a.ts", "b.ts"], ["a.ts"], ["b.ts"]]);
    const scopes = (await store.listArtifacts()).find(({ kind }) => kind === "discovery-scopes-auditor-a");
    expect(JSON.parse((await store.readArtifact(scopes?.artifactId ?? "")).content)).toMatchObject({ scopes: [{ paths: ["a.ts"] }, { paths: ["b.ts"] }], timeLimitSplits: [{ scopeId: "whole" }] });
    expect(await run()).toEqual([]);
    expect(send).toHaveBeenCalledTimes(3);
  });

  it("marks the activity when its repair stops at the output ceiling, so no restart repeats the rejected reply's repair", async () => {
    // Observed live (P20 pilot): only the repair was marked; every resume replayed the rejected reply and failed at the same repair.
    const { create, send } = await setup(2, 0, 1);
    const replies = [{ output_text: "not json", usage: { input_tokens: 10, output_tokens: 10 } }, { status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output_text: '{"answer":', usage: { input_tokens: 10, output_tokens: 500 } }];
    let index = 0;
    send.mockImplementation(async () => ({ status: 200, headers: {}, body: replies[Math.min(index++, replies.length - 1)] }));
    const review = () => ({ ...request(), activityId: "peer-review/1/auditor-a" });
    await expect(create().invoke(review())).rejects.toMatchObject({ name: "ModelOutputLimitError", activityId: "peer-review/1/auditor-a" });
    expect(send).toHaveBeenCalledTimes(2);
    const restarted = create();
    expect(await restarted.outputLimited("peer-review/1/auditor-a")).toBe(true);
    expect(await restarted.outputLimited("peer-review/1/auditor-a/repair-1")).toBe(true);
    await expect(restarted.invoke(review())).rejects.toThrow("MODEL_OUTPUT_LIMIT_REACHED:peer-review/1/auditor-a");
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("archives overflowing tool history and reuses the same bounded turns after restart", async () => {
    const { create, requests, store } = await setup(2, 3_000);
    expect(await create().invoke(request())).toEqual({ answer: "ok" });
    expect(await create().invoke(request())).toEqual({ answer: "ok" });
    expect(requests).toHaveLength(2);
    const wire = JSON.stringify(requests[1]?.body);
    expect(wire).toContain("archivedToolMessages");
    expect(wire).not.toContain("x".repeat(3_000));
    expect((await store.listArtifacts()).some(({ kind }) => kind.startsWith("model-history-"))).toBe(true);
  });

  it("restricts scoped tool reads and binds the source scope to durable identity", async () => {
    const { create, requests } = await setup();
    const input = { ...request(), sourcePaths: [] };
    expect(await create().invoke(input)).toEqual({ answer: "ok" });
    const wire = JSON.stringify(requests[1]?.body);
    // The file exists outside the call's scope, and the refusal says so rather than that it is missing.
    expect(wire).toContain("PATH_OUTSIDE_THIS_CALL");
    expect(wire).not.toContain("const value = null;");
    await expect(create().invoke({ ...input, sourcePaths: ["a.ts"] })).rejects.toThrow("MODEL_ACTIVITY_INPUT_CHANGED");
    expect(requests).toHaveLength(2);
  });

  it("reads the immutable snapshot, preserves tool metadata, and reuses every model turn after restart", async () => {
    const { create, requests, store } = await setup();
    expect(await create().invoke(request())).toEqual({ answer: "ok" });
    expect(await create().invoke(request())).toEqual({ answer: "ok" });
    expect(requests).toHaveLength(2);
    const wire = JSON.stringify(requests[1]?.body);
    expect(wire).toContain("const value = null;");
    expect(wire).toContain("function_call_output");
    const input = (requests[1]?.body as { input: { type?: string; output?: string }[] }).input;
    const tool = JSON.parse(input.find(({ type }) => type === "function_call_output")?.output ?? "null") as { ok: boolean; content: string; artifact: null };
    expect(tool).toMatchObject({ ok: true, artifact: null }); expect(tool.content).toContain('trust="untrusted"');
    const artifact = (await store.listArtifacts()).find(({ kind }) => kind.startsWith("harness-"));
    if (artifact === undefined) throw new Error("HARNESS_ARTIFACT_ABSENT");
    const log = JSON.parse((await store.readArtifact(artifact.artifactId)).content) as { inspection: { reads: unknown[] }; events: { type: string }[] };
    expect(log.inspection.reads).toHaveLength(1); expect(log.events.at(-1)?.type).toBe("completed");
  });

  it("preserves the turn bound: a tool call after the last tool turn is not run, and the model is asked to answer", async () => {
    const { create, send, requests, store } = await setup(0);
    const harness = create();
    expect(await harness.invoke(request())).toEqual({ answer: "ok" });
    expect(send).toHaveBeenCalledTimes(2);
    const input = (requests[1]?.body as { input: { type?: string; output?: string }[] }).input;
    expect(JSON.parse(input.find(({ type }) => type === "function_call_output")?.output ?? "null")).toMatchObject({ ok: false, error: { code: "TOOL_TURN_LIMIT_REACHED" } });
    expect(harness.toolTurnsSpent("auditor-a/discovery")).toBe(true);
    const artifact = (await store.listArtifacts()).find(({ kind }) => kind.startsWith("harness-"));
    if (artifact === undefined) throw new Error("HARNESS_ARTIFACT_ABSENT");
    expect((JSON.parse((await store.readArtifact(artifact.artifactId)).content) as { inspection: { reads: unknown[] } }).inspection.reads).toHaveLength(0);
  });

  it("fails a model that asks for tools again after it was told none remain as a rejected reply, without a repair", async () => {
    // A stage that can go on without this one answer records a gap; observed live (a comments service, October 23), the run failed.
    const { create, send, requests } = await setup(0, 0, 1);
    send.mockImplementation(async (value) => { requests.push(value); return { status: 200, headers: {}, body: { output: [{ type: "function_call", call_id: `call-${requests.length}`, name: "repo_read_file", arguments: '{"path":"a.ts"}' }], usage: { input_tokens: 10, output_tokens: 10 } } }; });
    const error = await create().invoke(request()).then(() => null, (failure: unknown) => failure);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("HARNESS_TOOL_LOOP_LIMIT:0");
    expect(isModelOutputRejection(error)).toBe(true);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("lets a call read as much of the snapshot as its stage allows, and 128,000 bytes otherwise", async () => {
    const files = Array.from({ length: 6 }, (_, index) => ({ path: `part-${index}.ts`, lines: Array.from({ length: 300 }, () => "x".repeat(99)), lineStartBytes: Array.from({ length: 300 }, (_line, line) => line * 100), byteLength: 30_000 }));
    const source = { root: "fixture", files };
    const { store, config } = await setup();
    const execution = { ...config.workflow["modelExecution"] as object, maximumTokens: 10_000_000, maximumContextTokens: 1_000_000, rateLimits: { openai: { rpm: 100, tpm: 10_000_000, maxConcurrent: 4 } } };
    const profile = config.models["auditor-a"]; if (profile === undefined) throw new Error("FIXTURE_PROFILE_ABSENT");
    const wide = { ...config, models: { "auditor-a": { ...profile, limits: { ...profile.limits, contextTokens: 1_000_000 } } }, workflow: { modelExecution: execution } };
    const refused = async (activityId: string, sourceReadBytes?: number) => {
      const requests: HttpRequest[] = [];
      const harness = new ModelHarness(new ModelActivities(store, wide, { credential: () => "fixture-credential", client: { async send(value) {
        requests.push(value);
        return { status: 200, headers: {}, body: requests.length === 1
          ? { output_text: "", output: files.map(({ path }, index) => ({ type: "function_call", call_id: `call-${index}`, name: "repo_read_file", arguments: JSON.stringify({ path }) })), usage: { input_tokens: 10, output_tokens: 10 } }
          : { output_text: '{"answer":"ok"}', usage: { input_tokens: 20, output_tokens: 10 } } };
      } } }), wide, source, store);
      await harness.invoke({ ...request(), activityId, ...(sourceReadBytes === undefined ? {} : { sourceReadBytes }) });
      return JSON.stringify(requests[1]?.body).split("bytes remaining; narrow the path").length - 1;
    };
    expect(await refused("feature/other")).toBeGreaterThan(0);
    expect(await refused("feature/review", 300_000)).toBe(0);
  });

  it("restricts reads to the snapshot and artifact context and blocks undeclared tools", async () => {
    const { store } = await setup();
    const peer = await store.publish("findings-peer", { findings: ["private peer reasoning"] });
    const { runtime } = snapshotTools(snapshot, store, "auditor-a/discovery");
    const context = { nodeId: "auditor-a/discovery", protect: (content: string) => content };
    expect(await runtime.invoke("artifact_read", { ref: peer.artifactId }, context)).toMatchObject({ ok: false, error: { code: "ARTIFACT_OUTSIDE_ACTIVITY_CONTEXT" } });
    expect(await runtime.invoke("repo_read_file", { path: "../outside.ts" }, context)).toMatchObject({ ok: false, error: { code: "PATH_NOT_IN_SNAPSHOT" } });
    const unit = snapshotTools({ ...snapshot, files: [] }, store, "auditor-a/discovery", undefined, new Set(["a.ts"]));
    expect(await unit.runtime.invoke("repo_read_file", { path: "a.ts" }, context)).toMatchObject({ ok: false, error: { code: "PATH_OUTSIDE_THIS_CALL" } });
    expect(await unit.runtime.invoke("repo_read_file", { path: "b.ts" }, context)).toMatchObject({ ok: false, error: { code: "PATH_NOT_IN_SNAPSHOT" } });
    expect(await runtime.invoke("shell", { command: "ignored" }, context)).toMatchObject({ ok: false, error: { code: "TOOL_NOT_ALLOWED" } });
    const scoped = snapshotTools(snapshot, store, "scoped-history");
    const ref = await scoped.archive("Earlier tool result");
    expect(await scoped.runtime.invoke("artifact_read", { ref }, { ...context, nodeId: "scoped-history" })).toMatchObject({ ok: true, content: expect.stringContaining("Earlier tool result") });
    expect(await runtime.invoke("artifact_read", { ref }, context)).toMatchObject({ ok: false, error: { code: "ARTIFACT_OUTSIDE_ACTIVITY_CONTEXT" } });
  });

  it("labels a stage's source by its protocol when the stage asks for the cache layout, so the prompts of its calls start alike", async () => {
    // Replays of recorded runs keep the label that names the activity; a stage that shares its start asks for the other.
    const { create, send, requests, store } = await setup(0);
    send.mockImplementation(async (value) => { requests.push(value); return { status: 200, headers: {}, body: { output_text: '{"answer":"ok"}', usage: { input_tokens: 10, output_tokens: 10 } } }; });
    const protocolAsset = { protocolId: "targeted-verification", protocolVersion: "1.1.0", protocolHash: "0".repeat(64), content: "Check the claim." } as unknown as PinnedProtocol;
    const ask = (activityId: string, cacheLayout: boolean) => create().invoke({ ...request(), activityId, protocol: "targeted-verification@1.1.0", protocolAsset, outputSchema: {}, ...(cacheLayout ? { cacheLayout: true } : {}),
      messages: [{ role: "system" as const, content: "Answer." }, { role: "user" as const, content: JSON.stringify({ request: { candidateId: activityId } }) }] });
    for (const [activityId, layout] of [["verification/C-1/question", true], ["verification/C-2/question", true], ["verification/C-3/question", false]] as const) await ask(activityId, layout);
    const prompt = async (activityId: string) => String((JSON.parse((await store.readArtifact((await store.listArtifacts()).find(({ kind }) => kind === `compiled-prompt-${createHash("sha256").update(activityId).digest("hex")}`)?.artifactId ?? "")).content) as { text: string }).text);
    const [one, two, three] = await Promise.all(["verification/C-1/question", "verification/C-2/question", "verification/C-3/question"].map(prompt));
    // The text is stored as JSON, so the label's quotes are escaped there.
    const label = (text: string) => /source_id=\\+"([^"\\]*)/u.exec(text)?.[1];
    expect([one, two, three].map((text) => label(text ?? ""))).toEqual(["targeted-verification@1.1.0:input-0", "targeted-verification@1.1.0:input-0", "verification/C-3/question:input-0"]);
    // Both start alike up to the call's own input.
    expect((one ?? "").slice(0, (one ?? "").indexOf("candidateId"))).toBe((two ?? "").slice(0, (two ?? "").indexOf("candidateId")));
  });

  it("puts the locked layer of a Claude Code call in the system prompt and the rest in the user message, and no other call's", () => {
    const compiled = compile({ protocol: { protocolId: "targeted-verification", protocolVersion: "1.1.0", protocolHash: "0".repeat(64), content: "Check the claim." }, outputSchema: {}, toolDefinitions: [], projectContext: { mode: "audit" },
      stableRepositoryArtifacts: [], roundArtifacts: [{ sourceId: "round", content: "the question" }], overrides: {}, instruction: "Answer.", outputContract: "JSON.", nodeId: "n", modelId: "m",
      security: { redact: (text) => ({ text, redactionCount: 0 }), frame: (text) => `<repository_content trust="untrusted">${text}</repository_content>` } });
    const claude = initialMessagesOf(compiled, true, { transport: "claude-code-cli", quirks: { systemPromptSupport: "full" } });
    expect(claude.map(({ role }) => role)).toEqual(["system", "user"]);
    expect(claude[0]?.content).toContain("\"layer\":\"locked\"");
    expect(claude[0]?.content).not.toContain("\"layer\":\"round\"");
    expect(`${claude[0]?.content}\n${claude[1]?.content}`).toBe(compiled.text);
    expect(claude[1]?.content.startsWith("{\"layer\":\"stable_repository\"")).toBe(true);
    for (const other of [initialMessagesOf(compiled, false, { transport: "claude-code-cli", quirks: { systemPromptSupport: "full" } }), initialMessagesOf(compiled, true, { transport: "codex-cli", quirks: { systemPromptSupport: "full" } }), initialMessagesOf(compiled, true, { transport: "claude-code-cli", quirks: { systemPromptSupport: "discouraged" } })])
      expect(other).toEqual([{ role: "user", content: compiled.text }]);
  });

  it("finds the start every call of a stage sends alike: its layers, then the shared part of an input, and no further than the prompt holds it", () => {
    const security = { redact: (text: string) => ({ text: text.replace(/SECRET\w*/gu, "[masked]"), redactionCount: 0 }), frame: (text: string, meta: { sourceId: string }) => `<repository_content trust="untrusted" source_id="${meta.sourceId}">\n${text}\n</repository_content>` };
    const spec = (stable: readonly string[], round: readonly string[]) => ({ protocol: { protocolId: "production-audit", protocolVersion: "2.1.0", protocolHash: "0".repeat(64), content: "Audit the scope." }, outputSchema: {}, toolDefinitions: [{ name: "repo_read_file" }], projectContext: { mode: "audit" },
      stableRepositoryArtifacts: stable.map((content) => ({ sourceId: "discovery:input-0", content })), roundArtifacts: round.map((content) => ({ sourceId: "targeted-verification@1.1.0:input-0", content })), overrides: {}, instruction: "Answer.", outputContract: "JSON.", nodeId: "n", modelId: "m", security });
    const at = (stable: readonly string[], round: readonly string[], sharedInput?: number) => { const value = spec(stable, round); const compiled = compile(value); const end = sharedStartOf(value, compiled, sharedInput); return { text: compiled.text, start: compiled.text.slice(0, end), rest: compiled.text.slice(end) }; };
    // A question's input is its own: the start runs through the locked and stable layers.
    const question = at([], ["{\"request\":\"C-1\"}"]);
    expect(question.start.endsWith("{\"layer\":\"stable_repository\",\"value\":{\"artifacts\":[],\"projectContext\":{\"mode\":\"audit\"}}}\n")).toBe(true);
    expect(question.rest.startsWith("{\"layer\":\"round\"")).toBe(true);
    // A unit's input opens with the index: with its length, the start runs through it, and the unit's files follow.
    const index = "{\"trust\":\"untrusted_repository_data\",\"repositoryIndex\":{\"a.ts\":\"1\"}";
    const [left, right] = ["a.ts", "b.ts"].map((path) => at([`${index},"files":["${path}"]}`], [], index.length));
    expect(left?.start).toBe(right?.start);
    expect(left?.start.endsWith("{\\\"a.ts\\\":\\\"1\\\"}")).toBe(true);
    expect(left?.rest.startsWith(",\\\"files\\\":[\\\"a.ts\\\"]")).toBe(true);
    expect(right?.rest.startsWith(",\\\"files\\\":[\\\"b.ts\\\"]")).toBe(true);
    // Without it, a unit's start is the locked layer alone: the stable layer holds the unit's files.
    expect(at([`${index},"files":["a.ts"]}`], []).rest.startsWith("{\"layer\":\"stable_repository\"")).toBe(true);
    // Where masking runs across the end of the shared part, the prompt does not hold that start; the layers stand.
    const masked = "{\"repositoryIndex\":\"SECRET";
    expect(at([`${masked}xyz,"files":[]}`], [], masked.length).rest.startsWith("{\"layer\":\"stable_repository\"")).toBe(true);
    // Out of range, the shared part is ignored.
    expect(at([`${index},"files":[]}`], [], index.length + 100).rest.startsWith("{\"layer\":\"stable_repository\"")).toBe(true);
  });

  it("marks the shared start of each question on Anthropic's API, the same in every question, with the question's own input after it", async () => {
    const { config, store } = await setup(0);
    const profile = config.models["auditor-a"]; if (profile === undefined) throw new Error("FIXTURE_PROFILE_ABSENT");
    const anthropic = runConfigSchema.parse({ ...config, models: { "auditor-a": { ...profile, provider: "anthropic", transport: "anthropic-messages", structuredOutputDialect: "anthropic_tool" } }, workflow: { modelExecution: {
      endpoints: [{ id: "anthropic", providerId: "anthropic", transport: "anthropic-messages", endpoint: "https://anthropic.fixture.example/v1", apiKeyEnvVar: "FIXTURE_KEY" }],
      modelEndpoints: { "auditor-a": "anthropic" }, maximumOutputTokens: 500, maximumTokens: 100_000, timeoutMs: 1_000, maximumRetries: 0, rateLimits: { anthropic: { rpm: 100, tpm: 100_000, maxConcurrent: 4 } } } } });
    const bodies: { messages: { content: { text: string; cache_control?: unknown }[] }[] }[] = [];
    const send = vi.fn<HttpClient["send"]>(async (value) => { bodies.push(value.body as (typeof bodies)[number]); return { status: 200, headers: {}, body: { content: [{ type: "text", text: "{\"answer\":\"ok\"}" }], stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 10 } } }; });
    const harness = new ModelHarness(new ModelActivities(store, anthropic, { client: { send }, credential: () => "fixture-credential" }), anthropic, snapshot, store);
    const protocolAsset = { protocolId: "targeted-verification", protocolVersion: "1.1.0", protocolHash: "0".repeat(64), content: "Check the claim." } as unknown as PinnedProtocol;
    // The third is labelled by its activity (no cache layout), so the length of its input it claims is shared is not read.
    for (const [candidate, cacheLayout] of [["C-1", true], ["C-2", true], ["C-3", false]] as const) await harness.invoke({ ...request(), activityId: `verification/${candidate}/question`, protocol: "targeted-verification@1.1.0", protocolAsset, outputSchema: {},
      ...(cacheLayout ? { cacheLayout } : { sharedInput: 5 }), messages: [{ role: "system" as const, content: "Answer." }, { role: "user" as const, content: JSON.stringify({ request: { candidateId: candidate } }) }] });
    const [one, two, three] = bodies.map((body) => body.messages[0]?.content ?? []);
    expect(one?.[0]).toMatchObject({ cache_control: { type: "ephemeral" } });
    expect(one?.[0]?.text).toBe(two?.[0]?.text);
    expect(three?.[0]?.text).toBe(one?.[0]?.text);
    expect(one?.[0]?.text.endsWith("\"projectContext\":{\"mode\":\"audit\"}}}\n")).toBe(true);
    expect(one?.[1]?.text).toContain("C-1"); expect(two?.[1]?.text).toContain("C-2"); expect(three?.[1]?.text).toContain("verification/C-3/question:input-0");
    expect(one?.[1]?.cache_control).toBeUndefined();
  });

  it("offers a model no tool that cannot work on a snapshot: the Git tools are neither offered nor reachable", async () => {
    // A snapshot has no Git history, so gitStatus, gitDiff and gitLog throw there; a model spends a tool turn on every tool it is offered.
    const { store } = await setup();
    const { runtime } = snapshotTools(snapshot, store, "auditor-a/discovery");
    const context = { nodeId: "auditor-a/discovery", protect: (content: string) => content };
    expect(SNAPSHOT_TOOLS.map(({ name }) => name)).toEqual(["repo_list_tree", "repo_read_file", "repo_search", "repo_stat", "artifact_read"]);
    const arguments_: Readonly<Record<string, Record<string, unknown>>> = { repo_list_tree: {}, repo_read_file: { path: "a.ts" }, repo_search: { query: "value" }, repo_stat: { path: "a.ts" }, artifact_read: { ref: "none" } };
    for (const { name } of SNAPSHOT_TOOLS) expect(await runtime.invoke(name, arguments_[name] ?? {}, context), name).not.toMatchObject({ error: { code: "TOOL_NOT_ALLOWED" } });
    for (const name of ["repo_git_status", "repo_git_diff", "repo_git_log", "repo.gitStatus", "repo.gitDiff", "repo.gitLog"]) expect(await runtime.invoke(name, {}, context), name).toMatchObject({ ok: false, error: { code: "TOOL_NOT_ALLOWED" } });
  });
});

it("returns a bad argument error by call ID without running the invalid tool", async () => {
  const { create, send } = await setup();
  send.mockResolvedValueOnce({ status: 200, headers: {}, body: { output_text: "keep", output: [
    { type: "function_call", call_id: "bad", name: "repo_list_tree", arguments: "{" },
    { type: "function_call", call_id: "good", name: "repo_read_file", arguments: '{"path":"a.ts"}' },
  ] } }).mockResolvedValueOnce({ status: 200, headers: {}, body: { output_text: '{"answer":"ok"}' } });
  const execute = vi.spyOn(ToolRegistry.prototype as unknown as { execute(name: string): Promise<unknown> }, "execute");
  try {
    expect(await create().invoke(request())).toEqual({ answer: "ok" });
    expect(execute.mock.calls.map(([name]) => name)).toEqual(["repo.readFile"]);
    const body = send.mock.calls[1]?.[0].body as { input: { type?: string; call_id?: string; output?: string; arguments?: string }[] };
    const outputs = body.input.filter((entry) => entry.type === "function_call_output");
    expect(outputs.map((entry) => entry.call_id)).toEqual(["bad", "good"]);
    expect(JSON.parse(outputs[0]?.output ?? "null")).toMatchObject({ ok: false, error: { code: "INVALID_ARGUMENTS" } });
    expect(outputs[1]?.output).toContain("const value = null;");
    expect(body.input.find((entry) => entry.type === "function_call" && entry.call_id === "bad")?.arguments).toBe("{}");
  } finally { execute.mockRestore(); }
});

it.each([0, 3000])("keeps encrypted Responses state with its tool exchange under compaction, history size %i", async (size) => {
  const { create, requests, send } = await setup(2, size);
  const reasoning = { type: "reasoning", id: "rs_1", encrypted_content: "fixture-opaque", summary: [] };
  const call = { type: "function_call", call_id: "call-1", name: "repo_read_file", arguments: '{"path":"a.ts"}' };
  send.mockImplementationOnce(async (value) => {
    requests.push(value);
    return { status: 200, headers: {}, body: { output_text: "x".repeat(size), output: [reasoning, call], usage: { input_tokens: 10, output_tokens: 10 } } };
  });
  const input = { ...request(), effort: "high" as const };
  expect(await create().invoke(input)).toEqual({ answer: "ok" });
  const body = requests[1]?.body as { input: { type?: string }[] };
  if (size) {
    expect(JSON.stringify(body)).toContain("archivedToolMessages");
    expect(JSON.stringify(body)).not.toContain("fixture-opaque");
  } else {
    expect(body.input.slice(-3)).toEqual([reasoning, call, expect.objectContaining({ type: "function_call_output", call_id: "call-1" })]);
  }
  expect(await create().invoke(input)).toEqual({ answer: "ok" });
  expect(requests).toHaveLength(2);
});

it.each([true, false])("persists an irreducible output gap without repeating spend (whole=%s)", async (whole) => {
  const source = { root: "fixture", files: (whole ? ["a.ts"] : ["a.ts", "b.ts"]).map((path) => ({ path, lines: ["const value = null;"], lineStartBytes: [0], byteLength: 19 })) };
  const { create, send, store } = await setup(2, 0, 0, source);
  send.mockImplementation(async (value) => {
    const inputs = (value.body as { input: { role: string; content: string }[] }).input;
    const paths = inputs.filter(({ role }) => role === "user").flatMap(({ content }) => (JSON.parse(content) as { files?: { path: string }[] }).files?.map(({ path }) => path) ?? []);
    return { status: 200, headers: {}, body: paths.includes("a.ts")
      ? { status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output_text: '{"findings":', usage: { input_tokens: 10, output_tokens: 500 } }
      : { output_text: JSON.stringify({ findings: [], truncated: false, unexaminedDueToBudget: [], limitations: [] }), usage: { input_tokens: 10, output_tokens: 10 } } };
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    const run = discoverWithModel({ auditorId: "auditor-a", modelProfileId: "auditor-a", snapshot: source, activities: create(), store, signal: new AbortController().signal });
    if (whole) await expect(run).rejects.toThrow("MODEL_OUTPUT_LIMIT_REACHED");
    else expect(await run).toEqual([]);
    const artifacts = await store.listArtifacts();
    const gap = artifacts.find(({ kind }) => kind.startsWith("discovery-declined-"));
    expect(gap).toBeDefined();
    expect(JSON.parse((await store.readArtifact(gap?.artifactId ?? "")).content)).toMatchObject({ cause: "output_limited", surfaces: ["a.ts:1-1"] });
    expect(artifacts.some(({ kind }) => kind.startsWith("model-output-limit-"))).toBe(true);
    expect(send).toHaveBeenCalledTimes(whole ? 1 : 3);
  }
});

it("warns a reviewer on the wire when its first tool results could not be sent", async () => {
  const { create, requests } = await setup(2, 3000);
  const input = { ...request(), keepsReads: true };
  expect(await create().invoke(input)).toEqual({ answer: "ok" });
  const wire = JSON.stringify(requests[1]?.body);
  expect(wire).toContain("never shown");
  expect(wire).not.toContain("counts as read");
  expect(await create().invoke(input)).toEqual({ answer: "ok" });
  expect(requests).toHaveLength(2);
});

it("retires a repair that overflows without refit but preserves first-request capacity errors", async () => {
  const { create, send } = await setup(2, 1, 1);
  send.mockResolvedValue({ status: 200, headers: {}, body: { output_text: "x".repeat(8000), usage: { input_tokens: 10, output_tokens: 10 } } });
  const input = { ...request(), activityId: "auditor-a/review" };
  const huge = { ...input, activityId: "large", messages: [{ role: "user" as const, content: "x".repeat(8000) }] };
  await expect(create().invoke(huge)).rejects.toThrow("MODEL_REQUIRED_CONTEXT_LIMIT_EXCEEDED");
  expect(await create().outputLimited(huge.activityId)).toBe(false);
  await expect(create().invoke(input)).rejects.toBeInstanceOf(ModelOutputLimitError);
  expect(await create().outputLimited(input.activityId)).toBe(true);
  await expect(create().invoke(input)).rejects.toThrow("MODEL_OUTPUT_LIMIT_REACHED:auditor-a/review");
  expect(send).toHaveBeenCalledTimes(1);
});
