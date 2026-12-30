import { expect, it, vi } from "vitest";
import { controlPlaneCore } from "../src/control-plane-core.js";
import type { Orchestrator } from "../src/orchestrator.js";

it("validates resume bodies before a direct control plane call", async () => {
  const resume = vi.fn(async () => ({}));
  const core = controlPlaneCore({ resume } as unknown as Orchestrator);
  for (const body of [[], "text", 3, false, null, { maximumToken: 42 }]) {
    await expect(Promise.resolve().then(() => core.runs.resume("run", body))).rejects.toMatchObject({ statusCode: 400 });
  }
  expect(resume).not.toHaveBeenCalled();
  await core.runs.resume("run");
  await core.runs.resume("run", { maximumTokens: 42, skipBelowPlanScope: false });
  expect(resume.mock.calls).toEqual([["run", { by: "operator" }], ["run", { by: "operator", maximumTokens: 42, skipBelowPlanScope: false }]]);
});
