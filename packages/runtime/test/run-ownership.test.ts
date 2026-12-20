import { execFile } from "node:child_process";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { incrementalFixture, moduleSource } from "./incremental-fixture.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { await Promise.all(cleanups.splice(0).map((cleanup) => cleanup())); });

const tree = {
  "package.json": '{"name":"fixture"}\n',
  "src/alpha.ts": moduleSource("alpha", ["alpha"]),
  "pkg/package.json": '{"name":"pkg"}\n',
  "pkg/gamma.ts": moduleSource("gamma", ["gamma"]),
};

const discoveryCalls = (calls: readonly { readonly stage: string; readonly activity: string; readonly user: string }[]) =>
  calls.filter(({ stage, user }) => stage === "discovery" && user.includes("src/alpha.ts")).map(({ activity }) => activity).sort();

// Review, December 12, 2026: two orchestrators over one state directory (as the CLI and the server are) both resumed a
// run whose discovery unit was still open, and each finder was asked the same unit twice.
describe("one owner per run across orchestrators", () => {
  it("refuses a resume while another orchestrator works on the run, and lets it be read", async () => {
    const f = await incrementalFixture(tree); cleanups.push(f.cleanup);
    const first = f.orchestrator();
    const second = f.orchestrator();
    const release = f.hold("src/alpha.ts");
    const started = await first.start(f.config);
    await expect.poll(async () => (await second.status(started.runId)).state, { timeout: 10_000 }).not.toBe("CREATED");
    const seen = await second.status(started.runId);
    expect(seen.resumable).toBe(false);
    // The page names who owns it, and the orchestrator working on it names none.
    expect(seen.owner).toMatchObject({ pid: process.pid, computer: "this" });
    expect((await first.status(started.runId)).owner).toBeUndefined();
    await expect(second.resume(started.runId)).rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining(`RUN_OWNED_ELSEWHERE:${started.runId}`) as unknown });
    release();
    expect((await first.wait(started.runId)).state).toBe("COMPLETED");
    expect(discoveryCalls(f.calls)).toEqual(["auditor-a:src/alpha.ts", "auditor-b:src/alpha.ts"]);
    // Once its owner let go, the run is owned by nobody.
    expect(await readdir(join(f.root, ".runs", "run-owners"))).toEqual([]);
  });

  it("takes over a run whose owning process has ended", async () => {
    const f = await incrementalFixture(tree); cleanups.push(f.cleanup);
    f.fail("src/alpha.ts");
    const failed = await f.orchestrator().run(f.config);
    expect(failed.state).toBe("FAILED");
    f.recover();
    // A process that held the run and ended without letting go of it.
    const ended = await promisify(execFile)(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
    await mkdir(join(f.root, ".runs", "run-owners"), { recursive: true });
    await writeFile(join(f.root, ".runs", "run-owners", `${failed.runId}.json`), JSON.stringify({ pid: Number(ended.stdout), host: hostname(), since: new Date().toISOString(), token: "ended" }));
    const next = f.orchestrator();
    expect((await next.status(failed.runId)).resumable).toBe(true);
    await next.resume(failed.runId);
    expect((await next.wait(failed.runId)).state).toBe("COMPLETED");
  });

  it("does not take over a run another computer holds", async () => {
    const f = await incrementalFixture(tree); cleanups.push(f.cleanup);
    f.fail("src/alpha.ts");
    const failed = await f.orchestrator().run(f.config);
    f.recover();
    await mkdir(join(f.root, ".runs", "run-owners"), { recursive: true });
    await writeFile(join(f.root, ".runs", "run-owners", `${failed.runId}.json`), JSON.stringify({ pid: 1, host: `${hostname()}-elsewhere`, since: new Date().toISOString(), token: "elsewhere" }));
    await expect(f.orchestrator().resume(failed.runId)).rejects.toThrow(`RUN_OWNED_ELSEWHERE:${failed.runId}: the run is open in arbitra on ${hostname()}-elsewhere (1)`);
  });
});
