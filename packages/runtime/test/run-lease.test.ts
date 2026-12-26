import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LeaseComputer, RunLeases, type LeaseSystem } from "../src/run-lease.js";

const leaseModule = new URL("../src/run-lease.ts", import.meta.url).href;
const directories: string[] = [];
afterEach(() => { vi.useRealTimers(); for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });

/** A pid no process holds now: a child that has ended. */
const endedPid = (): number => Number(execFileSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" }));

/**
 * A pid no process ever has: above the highest a system gives. The race below takes minutes on a busy computer, and
 * Windows gives an ended process's pid to another within that time. Its leases then read as a living process's, rightly:
 * 35 and 6 of the 20,000 runs were taken by nobody in two full checks (December 26, 2026).
 */
const NEVER_A_PID = 2 ** 30;

/**
 * Claims each run in turn from a process of its own, and prints the runs it took. It stays alive until `release` exists:
 * a lease whose process ended may rightly be taken over, so none ends before all have tried every run.
 *
 * A Mac and Windows tell of a process only through a program of the system, started for every claim and every living
 * owner: 60,000 of them, far more time than the race itself (GitHub's Windows, December 22, 2026). There the claimers are
 * told in its place that each process keeps one start; the files, links and pids they race over are the computer's own.
 */
const claimer = (state: string, runs: number, name: string): Promise<string> => promisify(execFile)(process.execPath, ["--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", `
  const { existsSync, writeFileSync } = await import("node:fs");
  const { homedir, hostname, uptime } = await import("node:os");
  const { LeaseComputer, RunLeases } = await import(${JSON.stringify(leaseModule)});
  const lives = (pid) => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; } };
  const read = (path) => path.endsWith("/stat") ? "1 (node) " + "0 ".repeat(30) : "one-for-all";
  const told = { platform: "linux", hostname, home: homedir, uptime, read, run: () => null, lives };
  const leases = process.platform === "linux" ? new RunLeases(${JSON.stringify(state)}) : new RunLeases(${JSON.stringify(state)}, new LeaseComputer(told));
  const taken = [];
  for (let index = 0; index < ${runs}; index += 1) { try { leases.claim("run-" + index); taken.push(index); } catch {} }
  writeFileSync(${JSON.stringify(join(state, `done-${name}`))}, "");
  while (!existsSync(${JSON.stringify(join(state, "release"))})) await new Promise((resolve) => setTimeout(resolve, 20));
  process.stdout.write(taken.join(","));
`], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).then(({ stdout }) => stdout);

describe("run leases across processes", () => {
  // Second reading, December 20, 2026: two processes that found the same ended owner could both take the run over, the
  // second deleting the lease the first had just written (2 double owners in 3,000 rounds). Second check, December 21,
  // 2026: a third process at once could still take a lease while it was moved aside to be looked at (387 in 20,000).
  it("lets one process only take over a lease whose process has ended", async () => {
    const state = mkdtempSync(join(tmpdir(), "arbitra-lease-race-"));
    directories.push(state);
    const runs = 20_000;
    mkdirSync(join(state, "run-owners"));
    for (let index = 0; index < runs; index += 1) writeFileSync(join(state, "run-owners", `run-${index}.json`), JSON.stringify({ pid: NEVER_A_PID, host: hostname(), since: "2026-12-20T00:00:00.000Z", token: `ended-${index}` }));
    const names = ["first", "second", "third"];
    const claimed = Promise.all(names.map((name) => claimer(state, runs, name)));
    while (!names.every((name) => existsSync(join(state, `done-${name}`)))) await new Promise((resolve) => setTimeout(resolve, 20));
    writeFileSync(join(state, "release"), "");
    const taken = (await claimed).flatMap((runs) => runs === "" ? [] : runs.split(","));
    // Each run is taken, and none twice.
    expect(taken.length - new Set(taken).size).toBe(0);
    expect(new Set(taken).size).toBe(runs);
    // Nothing of the takeovers is left beside the leases.
    expect(readdirSync(join(state, "run-owners")).filter((name) => !/^run-\d+\.json$/u.test(name))).toEqual([]);
  }, 600_000);

  it("goes on with a takeover whose process ended in the middle of it, and leaves one a living process is at", () => {
    const state = mkdtempSync(join(tmpdir(), "arbitra-lease-takeover-"));
    directories.push(state);
    const owners = join(state, "run-owners");
    mkdirSync(owners);
    const write = (name: string, pid: number, token: string): void => writeFileSync(join(owners, name), JSON.stringify({ pid, host: hostname(), since: "2026-12-20T00:00:00.000Z", token }));
    /** The takeover of the file `name` that holds `token`. */
    const takeover = (runId: string, name: string, token: string): string => `${runId}.json.${createHash("sha256").update(`${name}\n${token}`).digest("hex").slice(0, 32)}.takeover`;
    const ended = endedPid();
    const leases = new RunLeases(state);
    // The owner ended, then the process taking its run over, then the one taking that takeover over.
    write("dropped.json", ended, "owner");
    const first = takeover("dropped", "dropped.json", "owner");
    write(first, ended, "next");
    write(takeover("dropped", first, "next"), ended, "after");
    leases.claim("dropped");
    expect(readdirSync(owners)).toEqual(["dropped.json"]);
    leases.release("dropped");
    write("moving.json", ended, "owner");
    const moving = takeover("moving", "moving.json", "owner");
    write(moving, process.pid, "next");
    expect(() => leases.claim("moving")).toThrow(`RUN_OWNED_ELSEWHERE:moving: the run is open in another arbitra process (${process.pid})`);
    expect(readdirSync(owners).sort()).toEqual(["moving.json", moving].sort());
    // Files cut short by a power failure name nobody: they are taken over too.
    writeFileSync(join(owners, "cut.json"), "");
    writeFileSync(join(owners, takeover("cut", "cut.json", "")), "");
    leases.claim("cut");
    expect(JSON.parse(readFileSync(join(owners, "cut.json"), "utf8"))).toMatchObject({ pid: process.pid });
  });

  // Second reading, December 20, 2026: a lease was freed only when its host was today's computer name and its pid was
  // gone, so a renamed computer, or a pid another process took after a crash or a reboot, kept a run owned for ever.
  it("frees a lease whose process ended, though the computer's name changed or its pid is in use again", () => {
    const state = mkdtempSync(join(tmpdir(), "arbitra-lease-identity-"));
    directories.push(state);
    mkdirSync(join(state, "run-owners"));
    const here = new LeaseComputer();
    const { machine, boot } = here.identity();
    const write = (runId: string, owner: object) => writeFileSync(join(state, "run-owners", `${runId}.json`), JSON.stringify({ since: "2026-12-20T00:00:00.000Z", token: runId, ...owner }));
    const started = here.startedAt(process.pid);
    // The computer was renamed: the same machine, its process ended.
    write("renamed", { pid: endedPid(), host: `${hostname()}-before`, machine, boot, started });
    // Another reading of the same kind. Windows gives neither reading: what frees a lease there is tested below.
    const another = (reading: string): string => reading.replace(/:.*$/su, ":another");
    // The pid is this test's own, but the process that wrote it started at another time.
    if (started !== null) write("reused", { pid: process.pid, host: hostname(), machine, boot, started: another(started) });
    // Written before the computer last started.
    if (boot !== null) write("rebooted", { pid: process.pid, host: hostname(), machine, boot: another(boot), started });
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

/** A computer as a lease sees it, with what a test changes of it. */
interface StandIn extends LeaseSystem {
  /** The time zone its programs run in. */
  zone: string;
  /** How far its clock was set forward since it started, in milliseconds. */
  clock: number;
  /** An ID of its current start, null where it keeps none, and the seconds since. */
  session: string | null;
  up: number;
  /** When each of its processes started, by pid. */
  readonly processes: Map<number, number>;
  /** The program each of its processes runs, by pid, as a Windows PC lists them. */
  readonly programs: Map<number, string>;
  /** How many times the program that gives its ID runs out of time before it answers. */
  busy: number;
  /** The folders its programs are looked for in when they are named without one. */
  path: readonly string[];
}

const MORNING = Date.parse("2026-12-20T08:00:00.000Z");
const MAC_ID = "4C4C4544-0042-3610-8052-B7C04F4D3232";
const WINDOWS_ID = "2f1c7a52-6f0e-4d3e-9a55-0d6a4a1b7c11";

/** A Mac's or a Windows PC's answers, as its own programs give them. */
function standIn(platform: "darwin" | "win32"): StandIn {
  const programs: Readonly<Record<string, (args: readonly string[], zone: string) => string | null>> = platform === "win32"
    ? {
      "C:\\Windows\\System32\\reg.exe": () => (computer.busy -= 1) >= 0 ? null : `HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Cryptography\n    MachineGuid    REG_SZ    ${WINDOWS_ID}`,
      // As a German Windows answers: only the line that says there is none is in its language.
      "C:\\Windows\\System32\\tasklist.exe": (args) => {
        const pid = Number(/^PID eq (\d+)$/u.exec(args[args.indexOf("/FI") + 1] ?? "")?.[1]);
        const program = computer.programs.get(pid);
        return program === undefined ? "INFORMATION: Es werden keine Aufgaben mit den angegebenen Kriterien ausgeführt." : `"${program}","${pid}","Console","1","85.432 K"`;
      },
    }
    : {
      "/usr/sbin/ioreg": () => `  | {\n  |   "IOPlatformUUID" = "${MAC_ID}"\n  | }`,
      // The start time the kernel gives moves with the clock; the session's ID does not.
      "/usr/sbin/sysctl": (args) => args.at(-1) === "kern.boottime" ? `{ sec = ${(MORNING + computer.clock) / 1000}, usec = 0 }` : args.at(-1) === "kern.bootsessionuuid" ? computer.session : null,
      "/bin/ps": (args, zone) => {
        const started = computer.processes.get(Number(args.at(-1)));
        return started === undefined ? null : new Intl.DateTimeFormat("en-US", { timeZone: zone, dateStyle: "full", timeStyle: "medium" }).format(started);
      },
    };
  const home = mkdtempSync(join(tmpdir(), "arbitra-lease-home-"));
  directories.push(home);
  const computer: StandIn = {
    platform, zone: "Europe/Berlin", clock: 0, session: "11111111-1111-4111-8111-111111111111", up: 40_000,
    processes: new Map([[process.pid, MORNING + 60_000]]),
    programs: new Map([[process.pid, "arbitra-0.6.0-windows.exe"]]),
    busy: 0,
    path: platform === "win32" ? ["C:\\Windows\\System32\\"] : ["/usr/bin/", "/bin/", "/usr/sbin/", "/sbin/"],
    hostname: () => "studio",
    home: () => home,
    uptime: () => computer.up,
    read: (path) => path.startsWith(home) && existsSync(path) ? readFileSync(path, "utf8") : null,
    run: (command, args, env) => {
      const found = /[\\/]/u.test(command) ? command : computer.path.map((folder) => `${folder}${command}${platform === "win32" ? ".exe" : ""}`).find((path) => path in programs);
      return programs[found?.replace(/^C:\\[^\\]+/iu, "C:\\Windows") ?? ""]?.(args, env?.["TZ"] ?? computer.zone) ?? null;
    },
    lives: (pid) => computer.processes.has(pid),
  };
  return computer;
}

/** A state folder, one arbitra on the computer that holds `run` in it, and what a second one there says of that run. */
function ownedOn(computer: StandIn): { readonly state: string; readonly second: () => RunLeases } {
  const state = mkdtempSync(join(tmpdir(), "arbitra-lease-stand-in-"));
  directories.push(state);
  new RunLeases(state, new LeaseComputer(computer)).claim("run");
  return { state, second: () => new RunLeases(state, new LeaseComputer(computer)) };
}

// Second check, December 21, 2026: a run at work was read as ended when the computer's start or its process's start read
// differently. On a Mac the first moves with the clock and the second with the time zone, on Windows the first with the
// clock, so a second arbitra could take a live run over and pay for its calls again.
describe("a live run when the clock or the time zone changes", () => {
  const refused = (second: RunLeases): void => {
    expect(second.holder("run")).toMatchObject({ pid: process.pid, computer: "this" });
    expect(() => second.claim("run")).toThrow("RUN_OWNED_ELSEWHERE:run");
  };
  const freed = (second: RunLeases): void => { expect(second.holder("run")).toBeNull(); expect(() => second.claim("run")).not.toThrow(); };

  it("stays owned on a Mac taken to another time zone", () => {
    const mac = standIn("darwin");
    const { second } = ownedOn(mac);
    mac.zone = "America/New_York";
    refused(second());
  });

  it("stays owned on a Mac whose clock is corrected", () => {
    const mac = standIn("darwin");
    const { second } = ownedOn(mac);
    mac.clock = 2 * 3_600_000;
    refused(second());
  });

  it("goes by the process's start on a Mac that gives no ID of its own start", () => {
    const mac = standIn("darwin");
    mac.session = null;
    const { second } = ownedOn(mac);
    mac.clock = 2 * 3_600_000;
    mac.zone = "America/New_York";
    mac.up = 90;
    refused(second());
    mac.processes.set(process.pid, MORNING + 7_200_000);
    freed(second());
  });

  it("stays owned on Windows when the clock is set forward or back", () => {
    for (const change of [2 * 3_600_000, -2 * 3_600_000]) {
      vi.useFakeTimers({ toFake: ["Date"], now: MORNING });
      const { second } = ownedOn(standIn("win32"));
      vi.setSystemTime(MORNING + change);
      refused(second());
    }
  });

  it("is freed on a Mac once its process ended, its pid was used again or the Mac restarted", () => {
    for (const end of [
      (mac: StandIn) => { mac.processes.delete(process.pid); },
      (mac: StandIn) => { mac.processes.set(process.pid, MORNING + 7_200_000); },
      (mac: StandIn) => { mac.session = "22222222-2222-4222-8222-222222222222"; },
    ]) {
      const mac = standIn("darwin");
      const { second } = ownedOn(mac);
      end(mac);
      freed(second());
    }
  });

  it("is freed on Windows once its process ended, or Windows has been up for less time than when it was taken", () => {
    for (const end of [
      (windows: StandIn) => { windows.processes.delete(process.pid); },
      (windows: StandIn) => { windows.up = 90; },
    ]) {
      const windows = standIn("win32");
      const { second } = ownedOn(windows);
      end(windows);
      freed(second());
    }
  });

  // Review of the merged branch, December 22, 2026: closing the window leaves the lease, and once any program had the
  // ended arbitra's pid, the run stayed owned. A shut-down with Windows' fast start-up does not start its uptime again.
  it("is freed on Windows once another program has its process's number, and stays owned where the program cannot be read", () => {
    const windows = standIn("win32");
    const { second } = ownedOn(windows);
    windows.programs.delete(process.pid);
    refused(second());
    windows.programs.set(process.pid, "chrome.exe");
    freed(second());
  });

  // The same review: one query of the computer's ID that ran out of time made this computer's own leases another's for as
  // long as arbitra ran.
  it("asks for the computer's ID again when it was not given one, so a busy start does not lock this computer's own runs", () => {
    const windows = standIn("win32");
    const { second } = ownedOn(windows);
    windows.processes.delete(process.pid);
    windows.busy = 1;
    const leases = second();
    expect(leases.holder("run")).toMatchObject({ computer: "another" });
    windows.up += 61;
    freed(leases);
  });

  // Second check, December 21, 2026: the programs that give a computer's ID were looked for on PATH. A run started without
  // their folder on it was written down under another ID, and once it was killed no arbitra could take it over.
  it("is freed once its process ended, though it was started without the system's folders on PATH", () => {
    for (const platform of ["darwin", "win32"] as const) {
      const computer = standIn(platform);
      const whole = computer.path;
      computer.path = ["/usr/bin/", "/bin/"];
      const { second } = ownedOn(computer);
      computer.path = whole;
      refused(second());
      computer.processes.delete(process.pid);
      freed(second());
    }
  });

  it("frees such a run of the build before by arbitra's own ID and the computer's name, since a home folder can be shared", () => {
    const mac = standIn("darwin");
    const { state, second } = ownedOn(mac);
    mkdirSync(join(mac.home(), ".arbitra"));
    writeFileSync(join(mac.home(), ".arbitra", "machine-id"), "kept-id");
    mac.processes.delete(process.pid);
    const write = (host: string): void => writeFileSync(join(state, "run-owners", "run.json"), JSON.stringify({ pid: process.pid, host, since: "2026-12-20T09:00:00.000Z", token: "before", machine: "arbitra:kept-id", boot: `darwin:${MORNING / 1000}`, started: null }));
    write("laptop");
    expect(second().holder("run")).toMatchObject({ host: "laptop", computer: "another" });
    write("studio");
    freed(second());
  });

  // Second check, December 21, 2026: the lease held the computer's hardware ID as it is, in a folder that may be shared.
  it("names the computer without writing its hardware ID down", () => {
    for (const { platform, id } of [{ platform: "darwin", id: MAC_ID }, { platform: "win32", id: WINDOWS_ID }] as const) {
      const { state, second } = ownedOn(standIn(platform));
      const written = readFileSync(join(state, "run-owners", "run.json"), "utf8");
      expect(written.toLowerCase()).not.toContain(id.toLowerCase());
      expect((JSON.parse(written) as { machine: string }).machine).toMatch(/^sha256:[0-9a-f]{64}$/u);
      refused(second());
    }
  });

  it("reads a lease of the build before: a process that ended frees it, a live one keeps it whatever the clock says", () => {
    const before = {
      darwin: { machine: `darwin:${MAC_ID}`, boot: `darwin:${MORNING / 1000 - 3_600}`, started: "Sunday, December 20, 2026 at 9:01:00 AM" },
      win32: { machine: `win32:${WINDOWS_ID}`, boot: `uptime:${MORNING - 3_600_000}` },
    };
    for (const platform of ["darwin", "win32"] as const) {
      const computer = standIn(platform);
      const { state, second } = ownedOn(computer);
      computer.zone = "America/New_York";
      // The name it had then is another: the machine's ID says it is this computer.
      writeFileSync(join(state, "run-owners", "run.json"), JSON.stringify({ pid: process.pid, host: "studio-before", since: "2026-12-20T09:00:00.000Z", token: "before", ...before[platform] }));
      refused(second());
      computer.processes.delete(process.pid);
      freed(second());
    }
  });
});
