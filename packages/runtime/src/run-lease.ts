import { linkSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir, hostname, uptime } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

/**
 * Who holds a run: the process, on which computer, since when. `machine` names the computer by an ID that outlasts a
 * change of its name, `boot` the computer's start, and `started` the process's own start, so a pid another process
 * took since (after a crash, or a reboot) is not read as the owner. A lease without them comes from the build before.
 */
interface LeaseOwner { readonly pid: number; readonly host: string; readonly since: string; readonly token: string; readonly machine?: string; readonly boot?: string; readonly started?: string | null }

/** The live process that owns a run, as the page names it: on this computer or on another (a shared state folder). */
export interface RunOwner { readonly pid: number; readonly host: string; readonly since: string; readonly computer: "this" | "another" }

/**
 * Exclusive ownership of a run across processes: a CLI run and the server, or two servers, over one state directory.
 * Each process that makes a run live, resumes it or changes its decisions holds `<state>/run-owners/<runId>.json`,
 * created with `wx` so only one can. A lease whose process is gone on this computer is taken over; age alone never
 * frees one, because a laptop that sleeps through a long run is normal. Review, December 12, 2026: two orchestrators
 * over one state directory both resumed the same discovery unit and each finder was called twice.
 *
 * Recovery: a lease names its process. When that process has ended on this computer the next claim takes it over. A
 * lease left by another computer (a state directory on a shared drive) is never taken; delete its file once that
 * computer no longer runs arbitra.
 */
export class RunLeases {
  readonly #directory: string;
  readonly #held = new Map<string, string>();

  constructor(stateDirectory: string) { this.#directory = join(stateDirectory, "run-owners"); }

  /** Takes the run for this process, or refuses (409) while another live process holds it. */
  claim(runId: string): void {
    if (this.#held.has(runId)) throw new Error(`RUN_LEASE_ALREADY_HELD:${runId}`);
    mkdirSync(this.#directory, { recursive: true });
    const { machine, boot } = thisComputer();
    const owner: LeaseOwner = { pid: process.pid, host: hostname(), since: new Date().toISOString(), token: randomUUID(), machine, boot, started: processStartedAt(process.pid) };
    // Written whole beside it, then linked into place: the link fails if a lease exists, so no reader sees half of one.
    const temporary = `${this.#path(runId)}.${owner.token}.tmp`;
    writeFileSync(temporary, JSON.stringify(owner), { encoding: "utf8", flag: "wx" });
    try {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          linkSync(temporary, this.#path(runId));
          this.#held.set(runId, owner.token);
          return;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        }
        const stale = readOwner(this.#path(runId));
        const holder = this.holder(runId);
        if (holder !== null) throw ownedElsewhere(runId, holder);
        // Its process ended. The lease is moved aside under a name of this process's own: a rename is atomic, so of two
        // processes that found it ended only one moves it (second reading, December 20, 2026: deleting it let a process
        // delete the lease another had just taken over, and both owned the run).
        const aside = `${this.#path(runId)}.${owner.token}.ended`;
        try { renameSync(this.#path(runId), aside); }
        catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
        const moved = readOwner(aside);
        if (moved?.token === stale?.token) { removeFile(aside); continue; }
        // What was moved is a lease another process took over meanwhile: it is put back, and that process owns the run.
        try { linkSync(aside, this.#path(runId)); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
        removeFile(aside);
        throw ownedElsewhere(runId, moved);
      }
    } finally { removeFile(temporary); }
    throw ownedElsewhere(runId, null);
  }

  /** Gives the run up, if this process holds it; a lease another process took over since is left alone. */
  release(runId: string): void {
    const token = this.#held.get(runId);
    if (token === undefined) return;
    this.#held.delete(runId);
    if (readOwner(this.#path(runId))?.token === token) removeFile(this.#path(runId));
  }

  /** Whether this process holds the run. */
  holds(runId: string): boolean { return this.#held.has(runId); }

  /** The live process that holds the run, other than this lease set; null when none does. */
  holder(runId: string): RunOwner | null {
    if (this.#held.has(runId)) return null;
    const owner = readOwner(this.#path(runId));
    if (owner === null) return null;
    const computer = ownerComputer(owner);
    if (computer === "this" && !ownerLives(owner)) return null;
    return { pid: owner.pid, host: owner.host, since: owner.since, computer };
  }

  #path(runId: string): string { return join(this.#directory, `${runId}.json`); }
}

function readOwner(path: string): LeaseOwner | null {
  let text: string;
  try { text = readFileSync(path, "utf8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
  try {
    const value = JSON.parse(text) as Partial<LeaseOwner>;
    if (typeof value.pid === "number" && typeof value.host === "string" && typeof value.token === "string") {
      return { pid: value.pid, host: value.host, since: String(value.since ?? ""), token: value.token,
        ...(typeof value.machine === "string" ? { machine: value.machine } : {}), ...(typeof value.boot === "string" ? { boot: value.boot } : {}), ...(typeof value.started === "string" ? { started: value.started } : {}) };
    }
  } catch { /* read as no lease, below */ }
  // A lease is linked into place whole, so one that cannot be read was not written by arbitra: it holds nothing.
  return null;
}

function removeFile(path: string): void {
  try { unlinkSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}

/** Whether a process lives on this computer; one another user runs counts as living. */
function processLives(pid: number): boolean {
  if (pid <= 0) return true;
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

/** Whether a lease was written on this computer: by its machine ID, or, from the build before, by its name. */
function ownerComputer(owner: LeaseOwner): "this" | "another" {
  return (owner.machine === undefined ? owner.host === hostname() : owner.machine === thisComputer().machine) ? "this" : "another";
}

/** Whether the process a lease of this computer names still runs: the computer has not started again since, and the pid is the same process. */
function ownerLives(owner: LeaseOwner): boolean {
  if (owner.boot !== undefined && !sameBoot(owner.boot, thisComputer().boot)) return false;
  if (!processLives(owner.pid)) return false;
  if (owner.started === undefined || owner.started === null) return true;
  const started = processStartedAt(owner.pid);
  return started === null || started === owner.started;
}

let computer: { readonly machine: string; readonly boot: string } | undefined;

/** This computer's ID, which outlasts a change of its name, and an ID of its current start. Read once per process. */
export function thisComputer(): { readonly machine: string; readonly boot: string } {
  computer ??= { machine: machineId(), boot: bootId() };
  return computer;
}

function machineId(): string {
  const read = (path: string): string | null => { try { return readFileSync(path, "utf8").trim() || null; } catch { return null; } };
  const run = (command: string, args: readonly string[]): string => { try { return execFileSync(command, args, { encoding: "utf8", windowsHide: true, timeout: 5_000 }); } catch { return ""; } };
  let id: string | null = null;
  if (process.platform === "linux") id = read("/etc/machine-id") ?? read("/var/lib/dbus/machine-id");
  else if (process.platform === "darwin") id = /"IOPlatformUUID" = "([^"]+)"/u.exec(run("ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"]))?.[1] ?? null;
  else if (process.platform === "win32") id = /MachineGuid\s+REG_SZ\s+(\S+)/u.exec(run("reg", ["query", "HKLM\\SOFTWARE\\Microsoft\\Cryptography", "/v", "MachineGuid"]))?.[1] ?? null;
  if (id !== null) return `${process.platform}:${id}`;
  // No ID the system keeps: one of arbitra's own, kept in the home folder.
  const path = join(homedir(), ".arbitra", "machine-id");
  const kept = read(path);
  if (kept !== null) return `arbitra:${kept}`;
  const made = randomUUID();
  try { mkdirSync(join(homedir(), ".arbitra"), { recursive: true }); writeFileSync(path, made, { encoding: "utf8", flag: "wx" }); }
  catch { return `arbitra:${read(path) ?? made}`; }
  return `arbitra:${made}`;
}

function bootId(): string {
  if (process.platform === "linux") { try { return `linux:${readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()}`; } catch { /* below */ } }
  if (process.platform === "darwin") {
    try { const seconds = /sec = (\d+)/u.exec(execFileSync("sysctl", ["-n", "kern.boottime"], { encoding: "utf8", timeout: 5_000 }))?.[1]; if (seconds !== undefined) return `darwin:${seconds}`; } catch { /* below */ }
  }
  // Elsewhere, when the computer started by its uptime, which drifts by a little: compared within a few minutes.
  return `uptime:${Date.now() - Math.round(uptime() * 1000)}`;
}

/** A clock's drift between two readings of when the computer started from its uptime. */
const UPTIME_DRIFT_MS = 5 * 60_000;
function sameBoot(left: string, right: string): boolean {
  if (left.startsWith("uptime:") && right.startsWith("uptime:")) return Math.abs(Number(left.slice(7)) - Number(right.slice(7))) < UPTIME_DRIFT_MS;
  return left === right;
}

/** When a process started, as the system says it; null where that cannot be read (Windows), and the pid alone decides. */
export function processStartedAt(pid: number): string | null {
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      // Field 22, after the command name in parentheses, which may itself hold spaces.
      return `ticks:${stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? ""}`;
    } catch { return null; }
  }
  if (process.platform === "darwin" || process.platform === "freebsd") {
    try { return execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 5_000 }).trim() || null; } catch { return null; }
  }
  return null;
}

function ownedElsewhere(runId: string, holder: { readonly pid: number; readonly host: string } | null): Error {
  const who = holder === null || holder.pid <= 0 ? "another arbitra process" : holder.host === hostname() ? `another arbitra process (${holder.pid})` : `arbitra on ${holder.host} (${holder.pid})`;
  return Object.assign(new Error(`RUN_OWNED_ELSEWHERE:${runId}: the run is open in ${who}. It can be read here; resume or change it there, or once that process ends.`), { statusCode: 409 });
}
