// @vitest-environment jsdom
import { expect, it } from "vitest";
import type { RunEvent } from "../../src/api/sse.js";
import type { RunProgress } from "../../src/api/runs.js";
import { projectLiveState } from "../../src/graph/GraphView.js";
import { stageViews } from "../../src/pages/run/StageGraph.js";
import { BALANCED_WORKFLOW as workflow, discoveryProgress } from "./fixtures.js";

const at = (second: number) => new Date(second * 1000).toISOString();
const dispatch = { runId: "r", nodeId: "auditor-a", t: "node_dispatched", at: at(1) };
const completed = { ...dispatch, t: "node_completed", at: at(5) };
const transition = (state: string): RunEvent => ({ runId: "r", t: "run_transition", state, at: at(4) });
const views = (events: RunEvent[], progress: RunProgress | null = null) =>
  stageViews({ workflow, events, progress, mode: "audit", now: 10000, notes: new Map(), models: new Map() });
const stage = (events: RunEvent[], progress: RunProgress | null = null) => views(events, progress).find(({ id }) => id === dispatch.nodeId);
const snapshot = discoveryProgress({ readAt: at(2), stages: [{ nodeId: dispatch.nodeId, status: "running",
  startedAt: at(1), elapsedMs: 200, runningSince: at(1), endedAt: null, calls: 1, tokens: 10 }] });

it.each(["FAILED", "CANCELLED", "SUSPENDED_RATE_LIMIT", "SUSPENDED_BUDGET", "BLOCKED"])("ends active stages on %s", (state) => {
  const events = [dispatch, transition(state)];
  const status = state === "FAILED" ? "failed" : "stopped";
  expect(stage(events)?.status).toBe(status);
  expect(projectLiveState(workflow, events).get(dispatch.nodeId)?.runtimeStatus).toBe("stopped");
  expect(views(events).find(({ id }) => id === "auditor-b")?.status).toBe("waiting");
  expect(stage([transition(state)], snapshot)).toMatchObject({ status, elapsedMs: 3200 });
});

it("keeps a completion ahead of stale progress and freezes its time", () => {
  expect(stage([completed], snapshot)).toMatchObject({ status: "done", elapsedMs: 4200 });
  expect(stage([{ ...completed, replayed: true }], snapshot)?.status).toBe("reused");
  expect(stage([completed, { ...transition("FAILED"), at: at(6) }], snapshot)?.status).toBe("done");
});

it("counts only active time after redispatch and ignores historical dispatches", () => {
  const resumed = [transition("CANCELLED"), { ...transition("CREATED"), at: at(6) }, { ...dispatch, at: at(7) }];
  expect(stage(resumed, snapshot)).toMatchObject({ status: "running", elapsedMs: 6200 });
  const done = discoveryProgress({ readAt: at(6), stages: snapshot.stages.map((s) => ({ ...s, status: "done", runningSince: null, endedAt: at(5) })) });
  expect(stage([dispatch], done)?.status).toBe("done");
  expect(stage(resumed, done)?.status).toBe("running");
});
