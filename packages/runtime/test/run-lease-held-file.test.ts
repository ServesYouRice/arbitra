import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RunLeases } from "../src/run-lease.js";

/** Files another program holds, as a virus scan on Windows does: deleting one is refused while `refusals` lasts. */
const held = vi.hoisted(() => ({ name: /^$/u, refusals: 0 }));
vi.mock("node:fs", async (original) => {
  const real = await original<typeof import("node:fs")>();
  return { ...real, unlinkSync: (path: string): void => {
    if (held.name.test(path) && held.refusals > 0) { held.refusals -= 1; throw Object.assign(new Error(`EBUSY: resource busy or locked, unlink '${path}'`), { code: "EBUSY" }); }
    real.unlinkSync(path);
  } };
});

const directories: string[] = [];
afterEach(() => { held.refusals = 0; for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });
const stateFolder = (): string => { const state = mkdtempSync(join(tmpdir(), "arbitra-lease-held-")); directories.push(state); return state; };

// Review of the merged run safety branch, December 22, 2026: one refused delete of a lease file locked the run until
// arbitra was started again, so the run helper could not resume it after a usage limit.
describe("a lease file another program holds for a moment", () => {
  it("does not keep a run this process gave up, and is deleted once it can be", async () => {
    const state = stateFolder();
    const leases = new RunLeases(state);
    leases.claim("run");
    held.name = /run\.json$/u; held.refusals = 2;
    expect(() => leases.release("run")).not.toThrow();
    expect(leases.holder("run")).toBeNull();
    await vi.waitFor(() => expect(existsSync(join(state, "run-owners", "run.json"))).toBe(false), 5_000);
  });

  it("lets this process take the run again while the file it gave up is still there, and leaves the new lease alone", async () => {
    const state = stateFolder();
    const leases = new RunLeases(state);
    leases.claim("run");
    held.name = /run\.json$/u; held.refusals = 1;
    leases.release("run");
    leases.claim("run");
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(new RunLeases(state).holder("run")).toMatchObject({ pid: process.pid });
  });

  it("takes a run whose temporary file cannot be deleted, and gives it up again", () => {
    const state = stateFolder();
    const leases = new RunLeases(state);
    held.name = /\.tmp$/u; held.refusals = 1;
    expect(() => leases.claim("run")).not.toThrow();
    leases.release("run");
    expect(() => leases.claim("run")).not.toThrow();
    leases.release("run");
    expect(readdirSync(join(state, "run-owners")).filter((name) => name.endsWith(".json"))).toEqual([]);
  });
});
