import { renameSync } from "node:fs";
import { appendFile, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { canonicalJson } from "../../src/canonical-json.js";
import { queryTraceIndex, readIndexedTrace, rebuildTraceIndex, traceIndexPath } from "../../src/trace-index.js";
import { loadActivityTraces, TraceRecorder, type ModelActivityTraceRecord } from "../../src/trace.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

describe("persistent trace query index", () => {
  it("indexes only committed lines, keeps journal positions and reads a page without rescanning the log", async () => {
    const root = await mkdtemp(join(tmpdir(), "arbitra-trace-index-")); roots.push(root);
    // The recorder creates the log; bulk history is appended directly to avoid 400 fsyncs.
    await new TraceRecorder(root).record(trace(0));
    const log = join(root, "run-1", "metrics", "model-activity.jsonl");
    await appendFile(log, Array.from({ length: 399 }, (_, index) => `${canonicalJson(trace(index + 1))}\n`).join(""));
    await appendFile(log, '{"schemaVersion":1,"torn');

    let bytes = 0; const observer = { logBytesRead: (count: number) => { bytes += count; } };
    const page = await queryTraceIndex(root, "run-1", { nodeId: "node-b" }, 10, 3, { observer });
    const journal = await loadActivityTraces(root, "run-1");
    const expected = journal.map((value, traceId) => ({ traceId, trace: value })).filter(({ trace: value }) => value.nodeId === "node-b");
    expect(page).toEqual({ entries: expected.slice(10, 13), total: expected.length, facets: { nodeIds: ["node-a", "node-b"], modelIds: ["model-a"], protocolIds: ["audit"] } });
    expect(await readIndexedTrace(root, "run-1", 400)).toBeUndefined();
    expect(await readIndexedTrace(root, "run-1", 399)).toEqual({ traceId: 399, trace: journal[399] });

    bytes = 0;
    await queryTraceIndex(root, "run-1", {}, 200, 3, { observer });
    // Only the three served lines, independent of history length.
    const lineBytes = (await stat(log)).size / 400;
    expect(bytes).toBeLessThan(lineBytes * 8);

    expect(await rebuildTraceIndex(root, "run-1")).toMatchObject({ traceCount: 400 });
    expect((await stat(traceIndexPath(root, "run-1"))).size).toBeGreaterThan(0);
  });
});

function trace(index: number): ModelActivityTraceRecord {
  return {
    schemaVersion: 1, runId: "run-1", nodeId: index % 2 === 0 ? "node-a" : "node-b", activityId: `activity-${index}`, attempt: 1,
    modelId: "model-a", modelProfileVersion: "1", transportId: "fake", transportVersion: "1",
    harnessId: "canonical", harnessVersion: "1", harnessPolicyHash: "harness-policy",
    protocolId: "audit", protocolVersion: "1.0.0", protocolHash: "protocol-hash-a",
    promptHash: "prompt-hash", resolvedProviderConfigHash: "provider-config-hash",
    capability: "balanced", effortRequested: "high", effortResolved: "high",
    inputArtifactRefs: ["artifacts/input.json"], outputArtifactRef: "artifacts/output.json",
    durationMs: 100, tokenUsage: null, costUsd: null, cacheHitRate: null, toolCallCount: 0, toolCallErrors: 0, repairCount: 0,
    refusal: null, error: null, continuationState: null, advisorTokens: null, outcome: "success",
  };
}

describe("trace index freshness", () => {
  async function indexed() {
    const root = await mkdtemp(join(tmpdir(), "arbitra-trace-index-")); roots.push(root);
    const recorder = new TraceRecorder(root);
    for (let id = 0; id < 4; id++) await recorder.record(trace(id));
    await queryTraceIndex(root, "run-1", {}, 0, 2);
    return { root, log: join(root, "run-1", "metrics", "model-activity.jsonl") };
  }

  it.each([true, false])("repairs a range crossing an interior newline (page %s)", async (page) => {
    const { root } = await indexed();
    const db = new DatabaseSync(traceIndexPath(root, "run-1"));
    try { db.exec("UPDATE traces SET byte_length = byte_length + (SELECT byte_length FROM traces WHERE trace_id = 2) WHERE trace_id = 1"); }
    finally { db.close(); }
    const resets: string[] = [];
    const options = { observer: { reset(reason: string) { resets.push(reason); } } };
    const result = page ? (await queryTraceIndex(root, "run-1", {}, 1, 1, options)).entries[0] : await readIndexedTrace(root, "run-1", 1, options);
    expect(result).toEqual({ traceId: 1, trace: trace(1) });
    expect(resets).toEqual(["TRACE_INDEX_CORRUPT:ROW_RANGE"]);
  });

  it.each(["byte_length = 0", "byte_length = 1", "byte_length = -5", "byte_offset = -1", "byte_length = 100000", "byte_offset = 9007199254740992"])("rejects %s before reading", async (change) => {
    const { root } = await indexed();
    const db = new DatabaseSync(traceIndexPath(root, "run-1"));
    try { db.exec("UPDATE traces SET " + change + " WHERE trace_id = 1"); } finally { db.close(); }
    const events: string[] = [];
    const observer = { reset(reason: string) { events.push(reason); }, logBytesRead() { events.push("read"); } };
    expect(await readIndexedTrace(root, "run-1", 1, { observer })).toEqual({ traceId: 1, trace: trace(1) });
    expect(events[0]).toBe("TRACE_INDEX_CORRUPT:ROW_RANGE");
    expect(events.filter((event) => event !== "read")).toHaveLength(1);
  });

  it("reports invalid committed JSON without resetting a healthy index", async () => {
    const { root, log } = await indexed();
    await appendFile(log, "{bad json}\n");
    const resets: string[] = [];
    await expect(queryTraceIndex(root, "run-1", {}, 0, 1, { observer: { reset(reason) { resets.push(reason); } } })).rejects.toBeInstanceOf(SyntaxError);
    expect(resets).toEqual([]);
  });

  it("keeps the active database and rollback journal on a busy timeout", async () => {
    const { root } = await indexed();
    const path = traceIndexPath(root, "run-1");
    const writer = new DatabaseSync(path);
    try {
      writer.exec("CREATE TABLE marker (n INTEGER); INSERT INTO marker VALUES (17); BEGIN EXCLUSIVE; UPDATE marker SET n = 18");
      try {
        const before = await stat(path + "-journal");
        await expect(queryTraceIndex(root, "run-1", {}, 0, 1)).rejects.toMatchObject({ errcode: 5 });
        expect((await stat(path + "-journal")).ino).toBe(before.ino);
      } finally { writer.exec("ROLLBACK"); }
    } finally { writer.close(); }
    expect((await queryTraceIndex(root, "run-1", {}, 0, 1)).total).toBe(4);
    const db = new DatabaseSync(path);
    try { expect(db.prepare("SELECT n FROM marker").get()).toEqual({ n: 17 }); } finally { db.close(); }
  }, 15_000);

  it.each([6, 8, 266, 13, 14, undefined])("propagates unrelated failures without resetting the index (%s)", async (errcode) => {
    const { root } = await indexed();
    const failure = Object.assign(new Error("read failed"), errcode === undefined ? { code: "EIO" } : { code: "ERR_SQLITE_ERROR", errcode });
    const resets: string[] = [];
    const observer = { logBytesRead() { throw failure; }, reset(reason: string) { resets.push(reason); } };
    await expect(queryTraceIndex(root, "run-1", {}, 0, 1, { observer })).rejects.toBe(failure);
    expect(resets).toEqual([]);
  });

  it.each(["DROP TABLE facets", "ALTER TABLE traces RENAME COLUMN record_hash TO obsolete", "UPDATE meta SET format = 'old'"])("rebuilds incompatible schema once: %s", async (change) => {
    const { root } = await indexed();
    const db = new DatabaseSync(traceIndexPath(root, "run-1"));
    try { db.exec(change); } finally { db.close(); }
    const resets: string[] = [];
    const page = await queryTraceIndex(root, "run-1", {}, 0, 1, { observer: { reset(reason) { resets.push(reason); } } });
    expect(page.total).toBe(4);
    expect(page.facets.modelIds).toEqual(["model-a"]);
    expect(resets).toHaveLength(1);
  });

  it("rebuilds a non-database file", async () => {
    const { root } = await indexed();
    await writeFile(traceIndexPath(root, "run-1"), "not SQLite");
    expect((await queryTraceIndex(root, "run-1", {}, 0, 1)).total).toBe(4);
  });

  it.each([false, true])("detects a same-length middle replacement (append %s)", async (append) => {
    const { root, log } = await indexed();
    const lines = [trace(0), { ...trace(1), modelId: "model-b" }, trace(2), trace(3)];
    const replacement = lines.map((line) => canonicalJson(line) + "\n").join("");
    expect(Buffer.byteLength(replacement)).toBe((await stat(log)).size);
    await writeFile(log, replacement);
    if (append) await appendFile(log, canonicalJson(trace(4)) + "\n");
    const page = await queryTraceIndex(root, "run-1", { modelId: "model-b" }, 0, 2);
    expect(page.total).toBe(1);
    expect(page.entries).toEqual([{ traceId: 1, trace: lines[1] }]);
    expect(page.facets.modelIds).toEqual(["model-a", "model-b"]);
    let bytes = 0;
    await queryTraceIndex(root, "run-1", { modelId: "absent" }, 0, 2, { observer: { logBytesRead(n) { bytes += n; } } });
    expect(bytes).toBe(0);
  });

  it("does not publish a page for a log replaced during the read", async () => {
    const { root, log } = await indexed();
    const replacement = [trace(0), { ...trace(1), modelId: "model-b" }, trace(2), trace(3)];
    await writeFile(log + ".next", replacement.map((line) => canonicalJson(line) + "\n").join(""));
    let changed = false;
    const page = await queryTraceIndex(root, "run-1", { modelId: "model-a" }, 0, 1, {
      observer: { logBytesRead() {
        if (changed) return;
        changed = true;
        renameSync(log + ".next", log);
      } },
    });
    expect(page.total).toBe(3);
    expect(page.facets.modelIds).toEqual(["model-a", "model-b"]);
  });

  it.each([true, false])("repairs an interior gap before answering (filtered first %s)", async (filtered) => {
    const { root } = await indexed();
    const db = new DatabaseSync(traceIndexPath(root, "run-1"));
    try { db.exec("DELETE FROM traces WHERE trace_id = 1"); } finally { db.close(); }
    const resets: string[] = [];
    const options = { observer: { reset(reason: string) { resets.push(reason); } } };
    if (filtered) expect((await queryTraceIndex(root, "run-1", { nodeId: "node-b" }, 0, 2, options)).total).toBe(2);
    for (const offset of [0, 2]) {
      const page = await queryTraceIndex(root, "run-1", {}, offset, 2, options);
      expect(page.entries.map(({ traceId }) => traceId)).toEqual([offset, offset + 1]);
    }
    expect(resets).toHaveLength(1);
  });
});
