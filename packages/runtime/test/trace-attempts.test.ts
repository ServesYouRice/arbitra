import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import * as traces from "@arbitra/persistence/trace.js";
import { RunStore } from "../src/run-store.js";
import { syntheticTrace } from "./trace-fixture.js";

const roots: string[] = [];
async function directory(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "trace-attempts-"));
  roots.push(root);
  return root;
}
afterEach(async () => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

it("loads once per store and continues from the highest committed attempt without reserving numbers", async () => {
  const root = await directory();
  const store = new RunStore(root, "run");
  const load = vi.spyOn(traces, "loadActivityTraces");
  const trace = syntheticTrace("run", 2);
  const next = () => store.nextModelTraceAttempt(trace.activityId);
  expect(await Promise.all([next(), next()])).toEqual([1, 1]);
  for (let index = 0; index < 32; index++) {
    const row = syntheticTrace("run", index);
    expect(await store.nextModelTraceAttempt(row.activityId)).toBe(1);
    await store.recordModelTrace(row);
    expect(await store.nextModelTraceAttempt(row.activityId)).toBe(row.attempt + 1);
  }
  await store.recordModelTrace({ ...trace, attempt: 1 });
  expect(await next()).toBe(4);
  expect(load).toHaveBeenCalledTimes(1);
  expect(await new RunStore(root, "run").nextModelTraceAttempt(trace.activityId)).toBe(4);
  expect(load).toHaveBeenCalledTimes(2);
});

it("retries invalid logs and reloads after a write lands but reports failure", async () => {
  const root = await directory();
  const store = new RunStore(root, "run");
  const dir = join(store.directory, "metrics");
  await mkdir(dir, { recursive: true });
  const path = join(dir, "model-activity.jsonl");
  await writeFile(path, "broken\n");
  const trace = syntheticTrace("run", 0);
  const next = () => store.nextModelTraceAttempt(trace.activityId);
  await expect(next()).rejects.toThrow("Invalid model trace JSON");
  await writeFile(path, "");
  expect(await next()).toBe(1);
  const original = traces.TraceRecorder.prototype.record;
  vi.spyOn(traces.TraceRecorder.prototype, "record").mockImplementationOnce(async function (this: traces.TraceRecorder, row) {
    await original.call(this, row);
    throw new Error("sync failed");
  });
  await expect(store.recordModelTrace(trace)).rejects.toThrow("sync failed");
  expect(await next()).toBe(2);
});
