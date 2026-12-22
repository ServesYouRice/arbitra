import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { Orchestrator } from "../src/orchestrator.js";
import { featureFixture } from "./feature-fixture.js";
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

  // Owner's decision, December 22, 2026: a run left by another computer that crashed stayed locked, with no way on from the page.
  it("frees a run another computer left once a person says it has stopped, and only that owner's", async () => {
    const f = await incrementalFixture(tree); cleanups.push(f.cleanup);
    f.fail("src/alpha.ts");
    const failed = await f.orchestrator().run(f.config);
    f.recover();
    const owners = join(f.root, ".runs", "run-owners");
    await mkdir(owners, { recursive: true });
    const hold = (since: string): Promise<void> => writeFile(join(owners, `${failed.runId}.json`), JSON.stringify({ pid: 1, host: `${hostname()}-elsewhere`, since, token: since }));
    await hold("2026-12-20T09:00:00.000Z");
    const next = f.orchestrator();
    const seen = (await next.status(failed.runId)).owner;
    if (seen === undefined) throw new Error("the run names no owner");
    expect(seen.computer).toBe("another");
    // That computer came back and took the run again after the page was read.
    await hold("2026-12-20T10:00:00.000Z");
    await expect(next.takeOver(failed.runId, seen)).rejects.toMatchObject({ statusCode: 409 });
    expect((await next.status(failed.runId)).resumable).toBe(false);
    const now = (await next.status(failed.runId)).owner;
    if (now === undefined) throw new Error("the run names no owner");
    const calls = f.calls.length;
    const freed = await next.takeOver(failed.runId, now);
    expect(freed).toMatchObject({ state: "FAILED", resumable: true });
    expect(freed.owner).toBeUndefined();
    expect(await readdir(owners)).toEqual([]);
    // Freeing it starts nothing: the calls come with the resume.
    expect(f.calls.length).toBe(calls);
    await next.resume(failed.runId);
    expect((await next.wait(failed.runId)).state).toBe("COMPLETED");
  });

  it("never frees a run a living process of this computer holds", async () => {
    const f = await incrementalFixture(tree); cleanups.push(f.cleanup);
    const release = f.hold("src/alpha.ts");
    const first = f.orchestrator();
    const started = await first.start(f.config);
    const second = f.orchestrator();
    await expect.poll(async () => (await second.status(started.runId)).state, { timeout: 10_000 }).not.toBe("CREATED");
    const owner = (await second.status(started.runId)).owner;
    if (owner === undefined) throw new Error("the run names no owner");
    await expect(second.takeOver(started.runId, owner)).rejects.toMatchObject({ statusCode: 409 });
    expect((await second.status(started.runId)).resumable).toBe(false);
    release();
    expect((await first.wait(started.runId)).state).toBe("COMPLETED");
  });
});

// Second check, December 21, 2026: a new run was claimed only after it had begun. Where the claim failed (a full disk, no
// write access) Start gave an error and Cancel was refused, yet the run went on to its end and its calls were paid for.
describe("a new run that cannot be claimed", () => {
  const NEW_RUN = "run-new";
  /** A lease already at the new run's place, so its claim is refused whatever this test's user may write. */
  const taken = async (root: string): Promise<void> => {
    await mkdir(join(root, ".runs", "run-owners"), { recursive: true });
    await writeFile(join(root, ".runs", "run-owners", `${NEW_RUN}.json`), JSON.stringify({ pid: 1, host: `${hostname()}-elsewhere`, since: new Date().toISOString(), token: "elsewhere" }));
  };
  /** What a run that began anyway would have done by now: its calls, and its folder. */
  const begun = async (root: string, calls: readonly unknown[], before: number): Promise<{ readonly calls: number; readonly folder: boolean }> => {
    await new Promise((resolve) => setTimeout(resolve, 300));
    return { calls: calls.length - before, folder: (await readdir(join(root, ".runs", "runs")).catch((): string[] => [])).includes(NEW_RUN) };
  };

  it("does not begin where its lease cannot be written", async () => {
    const f = await incrementalFixture(tree); cleanups.push(f.cleanup);
    await mkdir(join(f.root, ".runs"));
    await writeFile(join(f.root, ".runs", "run-owners"), "a file where the folder should be");
    await expect(f.orchestrator({ newRunId: () => NEW_RUN }).start(f.config)).rejects.toThrow("EEXIST");
    expect(await begun(f.root, f.calls, 0)).toEqual({ calls: 0, folder: false });
  });

  it("does not begin as a replay of an audit", async () => {
    const f = await incrementalFixture(tree); cleanups.push(f.cleanup);
    const source = await f.orchestrator().run(f.config);
    expect(source.state).toBe("COMPLETED");
    const before = f.calls.length;
    await taken(f.root);
    await expect(f.orchestrator({ newRunId: () => NEW_RUN }).startReplay(source.runId, { mode: "audit", consensusPolicy: "risk_weighted", maximumRounds: 1 })).rejects.toThrow(`RUN_OWNED_ELSEWHERE:${NEW_RUN}`);
    expect(await begun(f.root, f.calls, before)).toEqual({ calls: 0, folder: false });
  });

  it("does not begin as a replay of a feature run", async () => {
    const root = await mkdtemp(join(tmpdir(), "arbitra-unclaimed-replay-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const f = await featureFixture(root);
    const source = await f.orchestrator().run(f.config);
    expect(source.state).toBe("COMPLETED");
    const before = f.calls.length;
    await taken(root);
    // Another way to plan, so the replay has a call to make.
    const configuration = { ...f.config, promptOverrides: { planner: { before: "Prefer the smallest coherent change." } } };
    await expect(new Orchestrator({ repository: root, providerOptions: f.providerOptions, newRunId: () => NEW_RUN }).startReplay(source.runId, { mode: "feature", configuration })).rejects.toThrow(`RUN_OWNED_ELSEWHERE:${NEW_RUN}`);
    expect(await begun(root, f.calls, before)).toEqual({ calls: 0, folder: false });
  });
});
