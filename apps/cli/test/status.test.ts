import { expect, it } from "vitest";
import type { Orchestrator, ReplayResource } from "@arbitra/runtime/orchestrator.js";
import { orchestratorCore } from "@arbitra/runtime/cli-core.js";
import { runCli } from "../src/main.js";

const exits = {
  CREATED: 3, SNAPSHOTTED: 3, PREFLIGHT_COMPLETE: 3, DISCOVERY_RUNNING: 3, DISCOVERY_COMPLETE: 3,
  CLUSTERED: 3, PEER_REVIEW_RUNNING: 3, CONSENSUS_PRELIMINARY: 3, VERIFYING: 3, CONSENSUS_COMPLETE: 3,
  PLANNING: 3, PLAN_REVIEW: 3, PLAN_REVISION: 3, COMPILED: 3, COMPLETED: 0, FAILED: 2,
  BLOCKED: 3, CANCELLED: 3, SUSPENDED_BUDGET: 3, SUSPENDED_RATE_LIMIT: 3,
} satisfies Record<ReplayResource["state"], number>;

it.each([...Object.entries(exits), ["FAILED", 1] as const])("status and resume agree for %s exiting %i", async (state, exit) => {
  const resource = { runId: "run-1", state, resumable: false, checkpoints: [] };
  let resumed = 0;
  const core = orchestratorCore({
    status: async () => resource, wait: async () => resource, resume: async () => { resumed++; },
    gate: async () => ({ gateStatus: state === "COMPLETED" ? "passed" : "failed", reasons: exit === 1 ? ["checkpoint_rejected:approval"] : [] }),
    summary: async () => ({}),
  } as unknown as Orchestrator);
  const io = { writeStdout: () => undefined, writeStderr: () => undefined };
  const status = await runCli(["status", resource.runId, "--json"], core, io);
  expect(resumed).toBe(0);
  expect(status.output.result).toEqual(resource);
  expect(status.exit).toBe(exit);
  const resume = await runCli(["resume", resource.runId, "--json"], core, io);
  expect(status.output.policy).toEqual(resume.output.policy);
  expect(status.output.policy.reasons).toEqual(exit === 0 ? [] : [exit === 1 ? "checkpoint_rejected:approval" : "run_" + state.toLowerCase()]);
});
