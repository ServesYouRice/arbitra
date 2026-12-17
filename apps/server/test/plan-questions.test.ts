import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { controlPlaneCore } from "@arbitra/runtime/control-plane-core.js";
import { buildServer } from "../src/main.js";
import { scriptedRuntime, type ScriptedRuntime } from "../fixtures/scripted-runs.js";

// Real orchestrator and model Audit pipeline; scripted provider replies. The browser's plan-questions scenario.
let root: string;
let runtime: ScriptedRuntime;
let app: ReturnType<typeof buildServer>;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "arbitra-plan-questions-routes-"));
  runtime = scriptedRuntime(root);
  app = buildServer(controlPlaneCore(runtime.orchestrator));
});
afterAll(async () => { await app.close(); await rm(root, { recursive: true, force: true }); });

interface Question { readonly id: string; readonly choices?: readonly string[]; readonly acceptable?: boolean; readonly check?: { readonly agrees: boolean } }
interface Run { readonly state: string; readonly checkpoints: readonly { readonly kind: string; readonly checkpointId: string; readonly status: string; readonly version: string; readonly questions?: readonly Question[]; readonly check?: { readonly status: string } }[] }
const run = async (runId: string): Promise<Run> => {
  const response = await app.inject({ method: "GET", url: `/runs/${runId}` });
  expect(response.statusCode, response.body).toBe(200);
  return response.json<Run>();
};

describe("the plan-questions scenario", { timeout: 60_000 }, () => {
  it("stops a model Audit at its plan's blocking questions, with another vendor's answers, and goes on once they are answered", async () => {
    const started = await runtime.start("plan-questions");
    expect(started.state).toBe("BLOCKED");
    const blocked = await run(started.runId);
    const questions = blocked.checkpoints.find(({ kind }) => kind === "plan-questions");
    expect(questions).toMatchObject({ checkpointId: "plan-questions", status: "pending", check: { status: "answered" } });
    // Accepted together: the one both models answered alike; one by one: the one they did not, and the one with no suggestion.
    expect(questions?.questions?.map(({ id, acceptable, check, choices }) => [id, acceptable, check?.agrees, choices?.length])).toEqual([
      ["Q-null", true, true, 2], ["Q-log", false, false, 3], ["Q-callers", undefined, undefined, undefined]]);
    expect(runtime.calls).toEqual(expect.arrayContaining(["discovery", "peer-review", "verification", "planner", "answer-check"]));
    expect(runtime.calls).not.toContain("unexpected");

    const answered = await app.inject({ method: "POST", url: `/runs/${started.runId}/checkpoints/plan-questions`,
      payload: { version: questions?.version, acceptSuggested: true, answers: [{ questionId: "Q-log", choice: 2 }, { questionId: "Q-callers", answer: "Only the import path." }] } });
    expect(answered.statusCode, answered.body).toBe(200);
    const resumed = await app.inject({ method: "POST", url: `/runs/${started.runId}/resume` });
    expect(resumed.statusCode, resumed.body).toBe(200);
    expect((await runtime.orchestrator.wait(started.runId)).state).toBe("COMPLETED");
    expect(runtime.calls.filter((stage) => stage === "plan-answers")).toHaveLength(1);
  });
});
