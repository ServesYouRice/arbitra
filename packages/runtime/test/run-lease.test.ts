import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { processStartedAt, RunLeases, thisComputer } from "../src/run-lease.js";

const leaseModule = new URL("../src/run-lease.ts", import.meta.url).href;
const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });

/** A pid no process holds now: a child that has ended. */
const endedPid = (): number => Number(execFileSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" }));

/**
 * Claims each run in turn from a process of its own, and prints the runs it took. It stays alive until `release` exists:
 * a lease whose process ended may rightly be taken over, so neither ends before both have tried every run.
 */
const claimer = (state: string, runs: number, name: string): Promise<string> => promisify(execFile)(process.execPath, ["--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", `
  const { existsSync, writeFileSync } = await import("node:fs");
  const { RunLeases } = await import(${JSON.stringify(leaseModule)});
  const leases = new RunLeases(${JSON.stringify(state)});
  const taken = [];
  for (let index = 0; index < ${runs}; index += 1) { try { leases.claim("run-" + index); taken.push(index); } catch {} }
  writeFileSync(${JSON.stringify(join(state, `done-${name}`))}, "");
  while (!existsSync(${JSON.stringify(join(state, "release"))})) await new Promise((resolve) => setTimeout(resolve, 20));
  process.stdout.write(taken.join(","));
`], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).then(({ stdout }) => stdout);

describe("run leases across processes", () => {
  // Second reading, December 20, 2026: two processes that found the same ended owner could both take the run over, the
  // second deleting the lease the first had just written (2 double owners in 3,000 rounds).
  it("lets one process only take over a lease whose process has ended", async () => {
    const state = mkdtempSync(join(tmpdir(), "arbitra-lease-race-"));
    directories.push(state);
    const runs = 20_000;
    mkdirSync(join(state, "run-owners"));
    const ended = endedPid();
    for (let index = 0; index < runs; index += 1) writeFileSync(join(state, "run-owners", `run-${index}.json`), JSON.stringify({ pid: ended, host: hostname(), since: "2026-12-20T00:00:00.000Z", token: `ended-${index}` }));
    const claimed = Promise.all([claimer(state, runs, "first"), claimer(state, runs, "second")]);
    while (!existsSync(join(state, "done-first")) || !existsSync(join(state, "done-second"))) await new Promise((resolve) => setTimeout(resolve, 20));
    writeFileSync(join(state, "release"), "");
    const [first, second] = (await claimed).map((taken) => new Set(taken === "" ? [] : taken.split(",")));
    const both = [...first ?? []].filter((run) => second?.has(run));
    expect(both).toEqual([]);
    expect((first?.size ?? 0) + (second?.size ?? 0)).toBe(runs);
  }, 120_000);

  // Second reading, December 20, 2026: a lease was freed only when its host was today's computer name and its pid was
  // gone, so a renamed computer, or a pid another process took after a crash or a reboot, kept a run owned for ever.
  it("frees a lease whose process ended, though the computer's name changed or its pid is in use again", () => {
    const state = mkdtempSync(join(tmpdir(), "arbitra-lease-identity-"));
    directories.push(state);
    mkdirSync(join(state, "run-owners"));
    const { machine, boot } = thisComputer();
    const write = (runId: string, owner: object) => writeFileSync(join(state, "run-owners", `${runId}.json`), JSON.stringify({ since: "2026-12-20T00:00:00.000Z", token: runId, ...owner }));
    const started = processStartedAt(process.pid);
    // The computer was renamed: the same machine, its process ended.
    write("renamed", { pid: endedPid(), host: `${hostname()}-before`, machine, boot, started });
    // The pid is this test's own, but the process that wrote it started at another time.
    write("reused", { pid: process.pid, host: hostname(), machine, boot, started: "another start" });
    // Written before the computer last started.
    write("rebooted", { pid: process.pid, host: hostname(), machine, boot: "an earlier boot", started });
    // Another computer, on a shared folder: its process cannot be looked at from here.
    write("elsewhere", { pid: endedPid(), host: "laptop", machine: "another machine", boot: "its boot", started: "its start" });
    // A live process of this computer, as it is now.
    write("live", { pid: process.pid, host: hostname(), machine, boot, started });
    const leases = new RunLeases(state);
    for (const runId of ["renamed", "reused", "rebooted"]) { expect(leases.holder(runId)).toBeNull(); leases.claim(runId); }
    expect(leases.holder("elsewhere")).toMatchObject({ host: "laptop", computer: "another" });
    expect(() => leases.claim("elsewhere")).toThrow("RUN_OWNED_ELSEWHERE:elsewhere: the run is open in arbitra on laptop");
    expect(leases.holder("live")).toMatchObject({ pid: process.pid, computer: "this" });
    expect(() => leases.claim("live")).toThrow("RUN_OWNED_ELSEWHERE:live");
  });
});
