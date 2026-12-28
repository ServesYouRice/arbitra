import { DEFAULT_HELPER_MODEL } from "@arbitra/runtime/run-helper.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { controlPlaneCore } from "@arbitra/runtime/control-plane-core.js";
import { RunStore, runsDirectoryOf } from "@arbitra/runtime/run-store.js";
import type { ShortSummaryRecord } from "@arbitra/runtime/short-summary.js";
import { buildServer } from "../src/main.js";
import { registerShortSummaryRoutes } from "../src/short-summary.js";
import { scriptedRuntime, UNTRUSTED_TEXT, type ScriptedRuntime } from "../fixtures/scripted-runs.js";

/**
 * The short summary's route over the real orchestrator and a scripted run: asked for on a finished Audit, the scripted
 * helper model writes the sentences, and the run's records keep them beside its issues. No model is called.
 */
describe("the short summary's route", () => {
  let root: string;
  let runtime: ScriptedRuntime;
  let app: ReturnType<typeof buildServer>;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "arbitra-short-summary-route-"));
    runtime = scriptedRuntime(root);
    app = buildServer(controlPlaneCore(runtime.orchestrator));
    registerShortSummaryRoutes(app, runtime.summaries);
  });
  afterAll(async () => { await app.close(); await rm(root, { recursive: true, force: true }); });

  const summaryOf = async (runId: string): Promise<ShortSummaryRecord | null> => {
    const listed = (await app.inject({ method: "GET", url: `/runs/${runId}/artifacts` })).json<{ kind: string; artifactId: string }[]>();
    const found = listed.find(({ kind }) => kind === "short-summary");
    if (found === undefined) return null;
    const artifact = (await app.inject({ method: "GET", url: `/runs/${runId}/artifacts/${found.artifactId}` })).json<{ content: string }>();
    return JSON.parse(artifact.content) as ShortSummaryRecord;
  };

  it("writes the sentences of a finished scripted Audit when asked, on the scripted helper model, and records them as the run's", async () => {
    const run = await runtime.start("audit");
    expect(run.state).toBe("COMPLETED");
    // A scripted run sent the project to no vendor, so nothing was written by itself.
    expect(await summaryOf(run.runId)).toBeNull();
    const before = runtime.calls.filter((call) => call === "short-summary").length;
    const url = `/helper/runs/${run.runId}/short-summary`;
    expect((await app.inject({ method: "POST", url })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url, payload: { recipient: { modelId: 7 } } })).statusCode).toBe(400);
    const stale = await app.inject({ method: "POST", url, payload: { recipient: { ...DEFAULT_HELPER_MODEL, modelId: "changed" } } });
    expect(stale.statusCode).toBe(409);
    expect(runtime.calls.filter((call) => call === "short-summary")).toHaveLength(before);
    const asked = await app.inject({ method: "POST", payload: { recipient: DEFAULT_HELPER_MODEL }, url: `/helper/runs/${run.runId}/short-summary` });
    expect(asked.statusCode).toBe(202);
    expect(asked.json()).toEqual({ status: "writing" });
    await runtime.summaries.idle(run.runId);
    expect(runtime.calls.filter((call) => call === "short-summary").length).toBe(before + 1);
    const record = await summaryOf(run.runId);
    expect(record?.trigger).toBe("asked");
    expect(record?.places.length).toBeGreaterThan(0);
    expect(record?.places.length).toBeLessThanOrEqual(3);
    if (record?.outcome.status !== "written") throw new Error(`not written: ${JSON.stringify(record?.outcome)}`);
    // Every sentence is of a ranked issue, and the model's markup is kept as text.
    expect(record.outcome.sentences.map(({ issueId }) => issueId)).toEqual(record.places.map(({ candidateId }) => candidateId));
    expect(record.outcome.sentences[0]?.whoCanTrigger).toContain(UNTRUSTED_TEXT);
    // The events say it was written, so an open Summary reads it without a reload.
    const events = await new RunStore(runsDirectoryOf(runtime.orchestrator.stateDirectory), run.runId).loadEvents();
    expect(events.flatMap((event) => event.t === "short_summary" ? [event.status] : [])).toEqual(["writing", "written"]);
  });

  it("refuses a run that is not a finished Audit, and one it does not know", async () => {
    const feature = await runtime.start("feature-blocked");
    const refused = await app.inject({ method: "POST", payload: { recipient: DEFAULT_HELPER_MODEL }, url: `/helper/runs/${feature.runId}/short-summary` });
    expect(refused.statusCode).toBe(409);
    expect(refused.json<{ message: string }>().message).toMatch(/^SHORT_SUMMARY_RUN_NOT_DONE/u);
    const unknown = await app.inject({ method: "POST", payload: { recipient: DEFAULT_HELPER_MODEL }, url: "/helper/runs/run-nothing-here/short-summary" });
    expect(unknown.statusCode).toBe(404);
  });
});
