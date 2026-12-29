import { appendFile, mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";

import { rebuildIndex } from "../../src/index-db/rebuild.js";
import { IncomparableIdentityError, MetricStore } from "../../src/metrics/query.js";
import { loadActivityTraces, TraceRecorder, type ModelActivityTraceRecord, type TraceOutcome } from "../../src/trace.js";

const temporaryRoots: string[] = [];
afterEach(async () => {
  for (const path of temporaryRoots.splice(0)) {
    const resolvedPath = resolve(path); const resolvedTemp = resolve(tmpdir());
    if (!resolvedPath.startsWith(`${resolvedTemp}${sep}`)) throw new Error("UNSAFE_TEST_CLEANUP_PATH");
    await rm(resolvedPath, { recursive: true, force: true });
  }
});

describe("model activity traces and derived metrics", () => {
  it("rejects a committed record belonging to another run", async () => {
    const root = await temporaryRoot();
    await new TraceRecorder(root).record(trace("a", "success"));
    await appendFile(join(root, "run-1", "metrics", "model-activity.jsonl"), `${JSON.stringify({ ...trace("b", "success"), runId: "other-run" })}\n`);
    await expect(loadActivityTraces(root, "run-1")).rejects.toThrow("TRACE_RUN_ID_MISMATCH");
  });

  it("ignores an interrupted tail and repairs it before the next writer appends", async () => {
    const root = await temporaryRoot();
    await new TraceRecorder(root).record(trace("a", "success"));
    const path = join(root, "run-1", "metrics", "model-activity.jsonl");
    await appendFile(path, '{"schemaVersion":1,"activityId":"interrupted');
    expect(await loadActivityTraces(root, "run-1")).toHaveLength(1);
    const restarted = new TraceRecorder(root);
    await Promise.all([restarted.record(trace("b", "success")), restarted.record(trace("c", "success"))]);
    expect((await loadActivityTraces(root, "run-1")).map(({ activityId }) => activityId)).toEqual(["a", "b", "c"]);
    expect(await rebuildIndex(root)).toMatchObject({ traceCount: 3 });
  });

  it("retains unknown effort instead of inventing a resolved level", async () => {
    const root = await temporaryRoot();
    await new TraceRecorder(root).record({ ...trace("failed-preflight", "error"), effortRequested: null, effortResolved: null });
    expect((await loadActivityTraces(root, "run-1"))[0]).toMatchObject({ effortRequested: null, effortResolved: null });
  });
  it("records a call at max, the effort a cheap audit finds issues with on Luna", async () => {
    const root = await temporaryRoot();
    await new TraceRecorder(root).record({ ...trace("luna-discovery", "success"), effortRequested: "max", effortResolved: "max" });
    expect((await loadActivityTraces(root, "run-1"))[0]).toMatchObject({ effortRequested: "max", effortResolved: "max" });
    await expect(new TraceRecorder(root).record({ ...trace("ultra", "success"), effortRequested: "ultra" as "max" })).rejects.toThrow("INVALID_MODEL_ACTIVITY_TRACE:routing");
  });
  it("records one exhaustive terminal trace for each outcome and keeps refusals separate", async () => {
    const root = await temporaryRoot(); const recorder = new TraceRecorder(root);
    for (const [index, outcome] of (["success", "refusal", "error", "cancelled"] as const).entries()) {
      await recorder.recordEvent({ type: "model_activity_terminal", trace: trace(`activity-${index}`, outcome) });
    }
    const traces = await loadActivityTraces(root, "run-1");
    expect(traces).toHaveLength(4);
    expect(traces.map(({ outcome }) => outcome)).toEqual(["success", "refusal", "error", "cancelled"]);
    expect(traces.find(({ outcome }) => outcome === "refusal")).toMatchObject({ refusal: "policy refusal", error: null });
    expect(traces.find(({ outcome }) => outcome === "error")).toMatchObject({ refusal: null, error: { code: "HTTP" } });
    expect(Object.keys(traces[0] ?? {})).toHaveLength(34);
  });

  it("rebuilds an identical query index after index.db is deleted", async () => {
    const root = await temporaryRoot(); const recorder = new TraceRecorder(root);
    await recorder.record(trace("a", "success"));
    await recorder.record(trace("b", "refusal"));
    expect(await rebuildIndex(root)).toMatchObject({ traceCount: 2, runCount: 1 });
    const before = new MetricStore(root).query({ groupBy: [] });
    await rm(join(root, "index.db"), { force: true });
    expect(await loadActivityTraces(root, "run-1")).toHaveLength(2);
    await rebuildIndex(root);
    const after = new MetricStore(root).query({ groupBy: [] });
    expect(after).toEqual(before);
    expect(after[0]).toMatchObject({ activityCount: 2, successCount: 1, refusalCount: 1,
      errorCount: 0, repairCount: 2, toolCallCount: 4, toolCallErrors: 2, cacheHitRate: 0.25 });
  });

  it("refuses aggregation across protocol hashes unless protocol is a grouping key", async () => {
    const root = await temporaryRoot(); const recorder = new TraceRecorder(root);
    await recorder.record(trace("a", "success"));
    await recorder.record({ ...trace("b", "success"), protocolHash: "protocol-hash-b" });
    await rebuildIndex(root);
    expect(() => new MetricStore(root).query({ groupBy: [] })).toThrowError(IncomparableIdentityError);
    expect(() => new MetricStore(root).query({ groupBy: [] })).toThrow("INCOMPARABLE_IDENTITY_MIX:protocol");
    expect(new MetricStore(root).query({ groupBy: ["protocol"] })).toHaveLength(2);
  });

  it("queries refusals independently from errors", async () => {
    const root = await temporaryRoot(); const recorder = new TraceRecorder(root);
    await recorder.record(trace("refusal", "refusal"));
    await recorder.record(trace("error", "error"));
    await rebuildIndex(root);
    expect(new MetricStore(root).query({ outcomes: ["refusal"], groupBy: [] })[0]).toMatchObject({
      activityCount: 1, refusalCount: 1, errorCount: 0,
    });
  });
});

async function temporaryRoot(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "arbitra-traces-")); temporaryRoots.push(path); return path;
}

function trace(activityId: string, outcome: TraceOutcome): ModelActivityTraceRecord {
  return {
    schemaVersion: 1, runId: "run-1", nodeId: `node-${activityId}`, activityId, attempt: 1,
    modelId: "model-a", modelProfileVersion: "1", transportId: "fake", transportVersion: "1",
    harnessId: "canonical", harnessVersion: "1", harnessPolicyHash: "harness-policy",
    protocolId: "audit", protocolVersion: "1.0.0", protocolHash: "protocol-hash-a",
    promptHash: "prompt-hash", resolvedProviderConfigHash: "provider-config-hash",
    capability: "balanced", effortRequested: "high", effortResolved: "high",
    inputArtifactRefs: ["artifacts/input.json"], outputArtifactRef: outcome === "success" ? "artifacts/output.json" : null,
    durationMs: 100, tokenUsage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 25, cacheWriteTokens: 0 },
    costUsd: 0.01, cacheHitRate: 0.25, toolCallCount: 2, toolCallErrors: 1, repairCount: 1,
    refusal: outcome === "refusal" ? "policy refusal" : null,
    error: outcome === "error" || outcome === "cancelled" ? { code: outcome === "error" ? "HTTP" : "CANCELLED", message: outcome } : null,
    continuationState: { hash: "continuation-hash", byteLength: 16, scope: "session" },
    advisorTokens: null, outcome,
  };
}

describe("metrics index publication", () => {
  it.each(["invalid JSON", "wrong run"])("preserves the last complete projection on %s", async (damage) => {
    const root = await temporaryRoot();
    await new TraceRecorder(root).record(trace("a", "success"));
    const { indexPath } = await rebuildIndex(root);
    const before = await readFile(indexPath);
    const rows = new MetricStore(root).query({ groupBy: [] });
    const extra = damage === "invalid JSON" ? "{" : JSON.stringify({ ...trace("b", "success"), runId: "other" });
    await appendFile(join(root, "run-1", "metrics", "model-activity.jsonl"), extra + "\n");
    await expect(rebuildIndex(root)).rejects.toThrow(damage === "invalid JSON" ? "Invalid model trace JSON" : "TRACE_RUN_ID_MISMATCH");
    expect(new MetricStore(root).query({ groupBy: [] })).toEqual(rows);
    expect(await readFile(indexPath)).toEqual(before);
    expect((await readdir(root)).sort()).toEqual(["index.db", "run-1"]);
  });

  it("ignores unrelated directories and publishes a complete replacement", async () => {
    const root = await temporaryRoot();
    const recorder = new TraceRecorder(root);
    await recorder.record(trace("a", "success"));
    for (const name of [".cache", "backup copy"]) await mkdir(join(root, name));
    expect(await rebuildIndex(root)).toMatchObject({ traceCount: 1, runCount: 1 });
    await recorder.record(trace("b", "success"));
    expect(await rebuildIndex(root)).toMatchObject({ traceCount: 2, runCount: 1 });
    expect(new MetricStore(root).query({ groupBy: [] })[0]?.activityCount).toBe(2);
    expect((await readdir(root)).sort()).toEqual([".cache", "backup copy", "index.db", "run-1"]);
  });

  it("cleans up staging files if publication fails", async () => {
    const root = await temporaryRoot();
    await mkdir(join(root, "index.db"));
    await expect(rebuildIndex(root)).rejects.toThrow();
    expect(await readdir(root)).toEqual(["index.db"]);
  });
});

it("leaves active metrics sidecars with their original database until the writer closes", async () => {
  const root = await temporaryRoot();
  const recorder = new TraceRecorder(root);
  await recorder.record(trace("a", "success"));
  const { indexPath } = await rebuildIndex(root);
  await recorder.record(trace("b", "success"));
  const writer = new DatabaseSync(indexPath);
  try {
    writer.exec("BEGIN IMMEDIATE; DELETE FROM model_activity_traces");
    const journal = await readFile(indexPath + "-journal");
    await expect(rebuildIndex(root)).rejects.toThrow();
    expect(await readFile(indexPath + "-journal")).toEqual(journal);
  } finally { writer.close(); }
  expect(new MetricStore(root).query({ groupBy: [] })[0]?.activityCount).toBe(1);
  expect((await rebuildIndex(root)).traceCount).toBe(2);
  expect((await readdir(root)).sort()).toEqual(["index.db", "run-1"]);
});
