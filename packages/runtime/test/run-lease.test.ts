import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

const leaseModule = new URL("../src/run-lease.ts", import.meta.url).href;
const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });

/** A pid no process holds now: a child that has ended. */
const endedPid = (): number => Number(execFileSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" }));

/** Claims each run in turn from a process of its own, and prints the runs it took. */
const claimer = (state: string, runs: number): Promise<string> => promisify(execFile)(process.execPath, ["--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", `
  const { RunLeases } = await import(${JSON.stringify(leaseModule)});
  const leases = new RunLeases(${JSON.stringify(state)});
  const taken = [];
  for (let index = 0; index < ${runs}; index += 1) { try { leases.claim("run-" + index); taken.push(index); } catch {} }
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
    const [first, second] = (await Promise.all([claimer(state, runs), claimer(state, runs)])).map((taken) => new Set(taken === "" ? [] : taken.split(",")));
    const both = [...first ?? []].filter((run) => second?.has(run));
    expect(both).toEqual([]);
    expect((first?.size ?? 0) + (second?.size ?? 0)).toBe(runs);
  }, 120_000);
});
