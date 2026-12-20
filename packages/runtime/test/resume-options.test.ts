import { afterEach, describe, expect, it } from "vitest";
import { incrementalFixture, moduleSource } from "./incremental-fixture.js";
import { runDigest } from "./replay-fixture.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { await Promise.all(cleanups.splice(0).map((cleanup) => cleanup())); });

const tree = {
  "package.json": '{"name":"fixture"}\n',
  "src/alpha.ts": moduleSource("alpha", ["alpha"]),
  "pkg/package.json": '{"name":"pkg"}\n',
  "pkg/gamma.ts": moduleSource("gamma", ["gamma"]),
};

// Observed in review (December 12, 2026): a resume refused for a changed repository had already saved the raised token
// limit, so the next resume ran with a spending authority nobody granted.
describe("a refused resume", () => {
  it("leaves the run's stored configuration as it was, whichever check refuses it", async () => {
    const f = await incrementalFixture(tree); cleanups.push(f.cleanup);
    const orchestrator = f.orchestrator();
    f.fail("src/alpha.ts");
    const failed = await orchestrator.run(f.config);
    expect(failed.state).toBe("FAILED");
    f.recover();
    const before = await runDigest(f.root, failed.runId);
    // An option refused after another was taken.
    await expect(orchestrator.resume(failed.runId, { maximumTokens: 50_012_345, leaveOut: ["no-such-finder"] })).rejects.toThrow("LEAVE_OUT_UNKNOWN_FINDER");
    expect(await runDigest(f.root, failed.runId)).toBe(before);
    // Every option valid, but the repository changed.
    await f.write({ "pkg/gamma.ts": tree["pkg/gamma.ts"].replace("gamma context line 5 ", "gamma context line five ") });
    await expect(orchestrator.resume(failed.runId, { maximumTokens: 50_012_345, maximumCostUsd: { "auditor-a": 5 } })).rejects.toThrow("RUN_REPOSITORY_CHANGED");
    expect(await runDigest(f.root, failed.runId)).toBe(before);
    // Put back, the same resume is taken and saved.
    await f.write({ "pkg/gamma.ts": tree["pkg/gamma.ts"] });
    await orchestrator.resume(failed.runId, { maximumTokens: 50_012_345 });
    await orchestrator.wait(failed.runId);
    expect(((await orchestrator.overview(failed.runId)).configuration as unknown as { workflow: { modelExecution: { maximumTokens: number } } }).workflow.modelExecution.maximumTokens).toBe(50_012_345);
  });
});
