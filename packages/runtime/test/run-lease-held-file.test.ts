import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RunLeases } from "../src/run-lease.js";

/** Files another program holds, as a virus scan on Windows does: `refused` of one is refused while `refusals` lasts. */
const held = vi.hoisted(() => ({ name: /^$/u, refused: "unlink", refusals: 0 }));
vi.mock("node:fs", async (original) => {
  const real = await original<typeof import("node:fs")>();
  const refuse = (call: string, path: string): void => {
    if (held.refused === call && held.name.test(path) && held.refusals > 0) { held.refusals -= 1; throw Object.assign(new Error(`EBUSY: resource busy or locked, ${call} '${path}'`), { code: "EBUSY" }); }
  };
  return { ...real,
    unlinkSync: (path: string): void => { refuse("unlink", path); real.unlinkSync(path); },
    renameSync: (from: string, to: string): void => { refuse("rename", from); real.renameSync(from, to); },
    linkSync: (from: string, to: string): void => { refuse("link", to); real.linkSync(from, to); },
    readFileSync: (path: string, options: "utf8"): string => { refuse("read", path); return real.readFileSync(path, options); } };
});

const directories: string[] = [];
afterEach(() => { held.refused = "unlink"; held.refusals = 0; for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });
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

  it.each(["read", "rename", "link"])("still hands over a run whose process has ended when a %s is refused at first", (refused) => {
    const state = stateFolder();
    const file = join(state, "run-owners", "run.json");
    mkdirSync(join(state, "run-owners"));
    writeFileSync(file, JSON.stringify({ pid: 2 ** 30, host: hostname(), since: "2026-12-20T00:00:00.000Z", token: "ended" }));
    Object.assign(held, { name: /run\.json$/u, refused, refusals: 3 });
    const leases = new RunLeases(state);
    expect(() => leases.claim("run")).not.toThrow();
    expect(held.refusals).toBe(0);
    expect(readdirSync(join(state, "run-owners"))).toEqual(["run.json"]);
    leases.release("run");
    expect(existsSync(file)).toBe(false);
  });

  it("gives up on one that stays held, without leaving its takeover behind", () => {
    const state = stateFolder();
    mkdirSync(join(state, "run-owners"));
    writeFileSync(join(state, "run-owners", "run.json"), JSON.stringify({ pid: 2 ** 30, host: hostname(), since: "2026-12-20T00:00:00.000Z", token: "ended" }));
    Object.assign(held, { name: /run\.json$/u, refused: "rename", refusals: Number.POSITIVE_INFINITY });
    expect(() => new RunLeases(state).claim("run")).toThrow(/EBUSY/u);
    expect(readdirSync(join(state, "run-owners"))).toEqual(["run.json"]);
    held.refusals = 0;
    expect(() => new RunLeases(state).claim("run")).not.toThrow();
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
