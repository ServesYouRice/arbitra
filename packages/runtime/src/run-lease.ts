import { linkSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir, hostname, uptime } from "node:os";
import { basename, dirname, join } from "node:path";
import { createHash, createHmac, randomUUID } from "node:crypto";

/**
 * Who holds a run: the process, on which computer, since when. `machine` names the computer by the hash of an ID that
 * outlasts a change of its name, `boot` the computer's start, and `started` the process's own start, so a pid another
 * process took since (after a crash, or a reboot) is not read as the owner. `uptime` stands in for `boot` where the
 * computer keeps no ID of its start: the seconds it had been up when the lease was taken. A lease without them comes
 * from the build before.
 */
interface LeaseOwner {
  readonly pid: number; readonly host: string; readonly since: string; readonly token: string;
  readonly machine?: string; readonly boot?: string; readonly uptime?: number; readonly started?: string | null;
}

/** The live process that owns a run, as the page names it: on this computer or on another (a shared state folder). */
export interface RunOwner { readonly pid: number; readonly host: string; readonly since: string; readonly computer: "this" | "another" }

/** The owner a person was shown when they chose to free its run. */
export type SeenOwner = Pick<RunOwner, "pid" | "host" | "since">;

/**
 * Exclusive ownership of a run across processes: a CLI run and the server, or two servers, over one state directory.
 * Each process that makes a run live, resumes it or changes its decisions holds `<state>/run-owners/<runId>.json`,
 * created with `wx` so only one can. A lease whose process is gone on this computer is taken over; age alone never
 * frees one, because a laptop that sleeps through a long run is normal. Review, December 12, 2026: two orchestrators
 * over one state directory both resumed the same discovery unit and each finder was called twice.
 *
 * Recovery: a lease names its process. When that process has ended on this computer the next claim takes it over. A
 * lease left by another computer (a state directory on a shared drive) is never taken by itself: this computer cannot
 * tell whether that process still runs. A person who knows it has stopped frees the run from its page (`free`).
 */
export class RunLeases {
  readonly #directory: string;
  readonly #held = new Map<string, string>();
  /** The tokens of leases given up whose file is still there: they hold nothing, though their process lives. */
  readonly #givenUp = new Set<string>();
  readonly #computer: LeaseComputer;

  constructor(stateDirectory: string, computer: LeaseComputer = HERE) { this.#directory = join(stateDirectory, "run-owners"); this.#computer = computer; }

  /** Takes the run for this process, or refuses (409) while another live process holds it. */
  claim(runId: string): void {
    if (this.#held.has(runId)) throw new Error(`RUN_LEASE_ALREADY_HELD:${runId}`);
    mkdirSync(this.#directory, { recursive: true });
    const owner: LeaseOwner = { ...this.#computer.owner(process.pid), since: new Date().toISOString(), token: randomUUID() };
    // Written whole beside it, then linked into place: the link fails if a lease exists, so no reader sees half of one.
    const temporary = `${this.#path(runId)}.${owner.token}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify(owner), { encoding: "utf8", flag: "wx" });
      this.#take(runId, this.#path(runId), temporary);
      this.#held.set(runId, owner.token);
    } finally { removeLeftover(temporary); }
  }

  /**
   * Links this claim's file to `path`, or refuses (409) while a living process has one there.
   *
   * A file whose process ended is moved out of the way first, only by the process that holds that file's takeover: a
   * second file, named by the first, which one process at a time can link. It looks at the first again once it holds the
   * takeover, so what it moves is that ended file and never one another process has linked since (second check,
   * December 21, 2026: of three processes at once, one could take the run while a second had moved a third's new lease
   * aside to look at it). A takeover is a claim like any other: one its own process ended in is taken over the same way.
   */
  #take(runId: string, path: string, temporary: string): void {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try { onceLetGo(() => linkSync(temporary, path)); return; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      const found = readOwner(path);
      if (found === undefined) continue;
      const holder = this.#living(found);
      if (holder !== null) throw ownedElsewhere(runId, holder);
      this.#moveAway(runId, path, found, temporary);
    }
    throw ownedElsewhere(runId, null);
  }

  /** Moves `found` out of `path` under its takeover, unless another process has moved or replaced it since. */
  #moveAway(runId: string, path: string, found: LeaseOwner | null, temporary: string): void {
    // Named by the file and by what it holds, so a takeover's own takeover is another file even where both were cut short.
    const takeover = `${this.#path(runId)}.${createHash("sha256").update(`${basename(path)}\n${found?.token ?? ""}`).digest("hex").slice(0, 32)}.takeover`;
    this.#take(runId, takeover, temporary);
    try {
      const now = readOwner(path);
      if (now === undefined || now?.token !== found?.token) return;
      // Renamed before it is deleted: on Windows a file another process is reading keeps its name until it is closed.
      onceLetGo(() => renameSync(path, `${temporary}.ended`));
      removeLeftover(`${temporary}.ended`);
    } finally { removeLeftover(takeover); }
  }

  /**
   * Frees a run another computer holds, on the word of a person that its arbitra has stopped (owner's decision,
   * December 22, 2026). Nothing here can check that word: a process still at work there is not stopped, and a resume here
   * would pay for its calls again. Only the owner the person was shown (`seen`) is freed; a run some other process has
   * taken since is refused (409), and so is one a living process of this computer holds. One nobody holds is left as it is.
   */
  free(runId: string, seen: SeenOwner): void {
    const path = this.#path(runId);
    const found = readOwner(path);
    const holder = this.#held.has(runId) ? null : this.#living(found);
    if (found === undefined || found === null || holder === null) return;
    if (holder.computer === "this" || holder.pid !== seen.pid || holder.host !== seen.host || holder.since !== seen.since) throw ownedElsewhere(runId, holder);
    const token = randomUUID();
    const temporary = `${path}.${token}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify({ ...this.#computer.owner(process.pid), since: new Date().toISOString(), token }), { encoding: "utf8", flag: "wx" });
      this.#moveAway(runId, path, found, temporary);
    } finally { removeLeftover(temporary); }
  }

  /** Gives the run up, if this process holds it; a lease another process took over since is left alone. */
  release(runId: string): void {
    const token = this.#held.get(runId);
    if (token === undefined) return;
    this.#held.delete(runId);
    this.#givenUp.add(token);
    this.#drop(this.#path(runId), token, 1);
  }

  /**
   * Deletes the file of a lease given up, unless another one is there by now. On Windows a virus scan or a backup can hold
   * a file for a moment, and deleting it is refused: it is tried again for about half a minute, without keeping the
   * process from ending.
   */
  #drop(path: string, token: string, attempt: number): void {
    try {
      if (readOwner(path)?.token === token) removeFile(path);
      this.#givenUp.delete(token);
    } catch { if (attempt < DROP_ATTEMPTS) setTimeout(() => this.#drop(path, token, attempt + 1), Math.min(1_000, 50 * attempt)).unref(); }
  }

  /** The live process that holds the run, other than this lease set; null when none does. */
  holder(runId: string): RunOwner | null {
    if (this.#held.has(runId)) return null;
    return this.#living(readOwner(this.#path(runId)));
  }

  /** The process a lease names, unless it has ended on this computer or is this one and gave the run up. */
  #living(owner: LeaseOwner | null | undefined): RunOwner | null {
    if (owner === null || owner === undefined || this.#givenUp.has(owner.token)) return null;
    const computer = this.#computer.wrote(owner) ? "this" : "another";
    if (computer === "this" && !this.#computer.lives(owner)) return null;
    return { pid: owner.pid, host: owner.host, since: owner.since, computer };
  }

  #path(runId: string): string { return join(this.#directory, `${runId}.json`); }
}

/** Whose lease is at `path`: undefined where there is none, null where what is there cannot be read as one. */
function readOwner(path: string): LeaseOwner | null | undefined {
  let text: string;
  try { text = onceLetGo(() => readFileSync(path, "utf8")); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
  try {
    const value = JSON.parse(text) as Partial<LeaseOwner>;
    if (typeof value.pid === "number" && typeof value.host === "string" && typeof value.token === "string") {
      return { pid: value.pid, host: value.host, since: String(value.since ?? ""), token: value.token,
        ...(typeof value.machine === "string" ? { machine: value.machine } : {}), ...(typeof value.boot === "string" ? { boot: value.boot } : {}),
        ...(typeof value.uptime === "number" ? { uptime: value.uptime } : {}), ...(typeof value.started === "string" ? { started: value.started } : {}) };
    }
  } catch { /* read as no lease, below */ }
  // A lease is linked into place whole, so one that cannot be read was not written by arbitra: it holds nothing.
  return null;
}

function removeFile(path: string): void {
  try { unlinkSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}

/** How often a file another program holds is tried again, and the longest wait between two tries: under a second in all. */
const HELD_ATTEMPTS = 20;
const HELD_WAIT_CAP_MS = 50;

/**
 * Does `action` on a lease's file, again while another program holds that file: on Windows a virus scan or a backup can
 * refuse it for a moment. Seen on December 26, 2026, with a program that held lease files for 15 ms at a time: a refused
 * rename ended a takeover in EBUSY, though the run was free.
 */
function onceLetGo<T>(action: () => T): T {
  for (let attempt = 1; ; attempt += 1) {
    try { return action(); }
    catch (error) {
      if (attempt >= HELD_ATTEMPTS || !["EPERM", "EACCES", "EBUSY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(HELD_WAIT_CAP_MS, 10 * attempt));
    }
  }
}

const DROP_ATTEMPTS = 40;
/** Deletes a file no other process goes by; one that cannot be deleted now is left there and does no harm. */
function removeLeftover(path: string): void { try { removeFile(path); } catch { /* left there */ } }

/** What a lease asks of the system it runs on; tests answer as a Mac or Windows does. */
export interface LeaseSystem {
  readonly platform: NodeJS.Platform;
  readonly hostname: () => string;
  /** The home folder, where arbitra keeps an ID of its own for a computer that has none. */
  readonly home: () => string;
  /** Seconds since the computer started, whatever its clock says. */
  readonly uptime: () => number;
  /** A file's text; null when it cannot be read or holds nothing. */
  readonly read: (path: string) => string | null;
  /**
   * What a system command prints, with `env` set for it; null when it cannot be run or prints nothing. The command is
   * named by its whole path: arbitra can be started without the system's folders on PATH.
   */
  readonly run: (command: string, args: readonly string[], env?: Readonly<Record<string, string>>) => string | null;
  /** Whether a process has this pid; one another user runs counts. */
  readonly lives: (pid: number) => boolean;
}

const SYSTEM: LeaseSystem = {
  platform: process.platform,
  hostname,
  home: homedir,
  uptime,
  read: (path) => { try { return readFileSync(path, "utf8").trim() || null; } catch { return null; } },
  run: (command, args, env) => {
    try { return execFileSync(command, args, { env: { ...process.env, ...env }, encoding: "utf8", windowsHide: true, timeout: 5_000, stdio: ["ignore", "pipe", "ignore"] }).trim() || null; }
    catch { return null; }
  },
  lives: (pid) => {
    if (pid <= 0) return true;
    try { process.kill(pid, 0); return true; }
    catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
  },
};

/** The computer leases are read on: which one it is, and which of its processes still run. */
export class LeaseComputer {
  readonly #system: LeaseSystem;
  #identity: { readonly machine: string; readonly boot: string | null } | undefined;
  /** The uptime at which the system was asked for its ID and gave none; null once it gave one. */
  #unanswered: number | null = null;

  constructor(system: LeaseSystem = SYSTEM) { this.#system = system; }

  /** What a lease says of the process that takes it. */
  owner(pid: number): Omit<LeaseOwner, "since" | "token"> {
    const { machine, boot } = this.identity();
    // A Mac's uptime is worked out from its clock, so there the process's start decides alone.
    const start = boot !== null ? { boot } : this.#system.platform === "darwin" ? {} : { uptime: Math.floor(this.#system.uptime()) };
    return { pid, host: this.#system.hostname(), machine, ...start, started: this.startedAt(pid) };
  }

  /**
   * This computer's ID, hashed, which outlasts a change of its name, and an ID of its current start, null where it keeps
   * none. Read once, and again after a while where the system gave none: on a busy computer its program can run out of
   * time, and by arbitra's own ID this computer's leases read as another's.
   */
  identity(): { readonly machine: string; readonly boot: string | null } {
    if (this.#identity === undefined || this.#unanswered !== null && this.#system.uptime() - this.#unanswered >= ASK_AGAIN_SECONDS) {
      const own = this.#systemId();
      this.#unanswered = own === null ? this.#system.uptime() : null;
      this.#identity = { machine: hashed(own ?? this.#keptId()), boot: this.#boot() };
    }
    return this.#identity;
  }

  /** Whether a lease was written on this computer: by its machine ID, or, from the build before, by its name. */
  wrote(owner: LeaseOwner): boolean {
    if (owner.machine === undefined) return owner.host === this.#system.hostname();
    // The build before wrote the ID itself down.
    const machine = owner.machine.startsWith(HASHED) ? owner.machine : hashed(owner.machine);
    if (machine === this.identity().machine) return true;
    // The build before took arbitra's own ID where it did not find the system's on PATH. A home folder can be shared by
    // two computers, so the name must be this one's too.
    const kept = this.#system.read(this.#keptPath());
    return kept !== null && machine === hashed(`arbitra:${kept}`) && owner.host === this.#system.hostname();
  }

  /**
   * Whether the process a lease of this computer names still runs. A living pid is another process's only on a proof
   * that no change of the clock or the time zone can make (second check, December 21, 2026: a Mac taken to another time
   * zone, or a clock set right, read as an ended process, and a second arbitra took the live run over and paid for its
   * calls again).
   */
  lives(owner: LeaseOwner): boolean {
    if (changed(owner.boot, this.identity().boot)) return false;
    if (owner.uptime !== undefined && this.#system.uptime() < owner.uptime) return false;
    return this.#system.lives(owner.pid) && !(typeof owner.started === "string" && changed(owner.started, this.startedAt(owner.pid)));
  }

  /**
   * What tells a process from another that has its pid later. When it started: on Linux in ticks since the computer's
   * start, on a Mac as the system wrote it down then, read in UTC and English. On Windows, which gives a start only to
   * slower programs, the name of the program it runs, which a process never changes. Null where neither is known, and the
   * pid decides.
   */
  startedAt(pid: number): string | null {
    const { platform, read, run } = this.#system;
    if (platform === "linux") {
      // Field 22, after the command name in parentheses, which may itself hold spaces.
      const stat = read(`/proc/${pid}/stat`);
      return stat === null ? null : `ticks:${stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? ""}`;
    }
    if (platform === "darwin") { const started = run("/bin/ps", ["-o", "lstart=", "-p", String(pid)], { TZ: "UTC", LC_ALL: "C" }); if (started !== null) return `utc:${started}`; }
    if (platform === "win32") {
      // Only a name in plain letters: how another one is written depends on the window arbitra was started from.
      const [, program, listed] = /^"([\w .()+-]+)","(\d+)"/u.exec(run(windowsProgram("tasklist.exe"), ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"]) ?? "") ?? [];
      if (program !== undefined && Number(listed) === pid) return `program:${program.toLowerCase()}`;
    }
    return null;
  }

  #keptPath(): string { return join(this.#system.home(), ".arbitra", "machine-id"); }

  /** The ID the system keeps of this computer; null where it keeps none or did not answer. */
  #systemId(): string | null {
    const { platform, read, run } = this.#system;
    let id: string | null = null;
    if (platform === "linux") id = read("/etc/machine-id") ?? read("/var/lib/dbus/machine-id");
    else if (platform === "darwin") id = /"IOPlatformUUID" = "([^"]+)"/u.exec(run("/usr/sbin/ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"]) ?? "")?.[1] ?? null;
    else if (platform === "win32") id = /MachineGuid\s+REG_SZ\s+(\S+)/u.exec(run(windowsProgram("reg.exe"), ["query", "HKLM\\SOFTWARE\\Microsoft\\Cryptography", "/v", "MachineGuid"]) ?? "")?.[1] ?? null;
    return id === null ? null : `${platform}:${id}`;
  }

  /** An ID of arbitra's own, kept in the home folder, for a computer whose system gives none. */
  #keptId(): string {
    const { read } = this.#system;
    const path = this.#keptPath();
    const kept = read(path);
    if (kept !== null) return `arbitra:${kept}`;
    const made = randomUUID();
    try { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, made, { encoding: "utf8", flag: "wx" }); }
    catch { return `arbitra:${read(path) ?? made}`; }
    return `arbitra:${made}`;
  }

  /** An ID the system draws at each start. The start's time is no such ID: it moves when the clock is corrected. */
  #boot(): string | null {
    const { platform, read, run } = this.#system;
    const id = platform === "linux" ? read("/proc/sys/kernel/random/boot_id") : platform === "darwin" ? run("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"]) : null;
    return id === null ? null : platform === "linux" ? `linux:${id}` : `session:${id}`;
  }
}

/**
 * A computer's ID as a lease holds it: a hash made for this use alone, so a state folder that is shared or backed up does
 * not give the hardware's own ID away, and the hash matches nothing another program made of that ID.
 */
const HASHED = "sha256:";
function hashed(machine: string): string { return `${HASHED}${createHmac("sha256", machine).update("arbitra run lease").digest("hex")}`; }

const ASK_AGAIN_SECONDS = 60;
const windowsProgram = (name: string): string => `${process.env["SystemRoot"] ?? "C:\\Windows"}\\System32\\${name}`;

/** The computer this process runs on. */
const HERE = new LeaseComputer();

/**
 * Whether two readings of the same kind (`kind:value`) differ. Readings of two kinds say nothing of each other: the build
 * before wrote a Mac's or a Windows PC's start by its clock, and a process's start in the time zone of the moment.
 */
function changed(before: string | null | undefined, now: string | null): boolean {
  if (before === undefined || before === null || now === null) return false;
  return before.split(":", 1)[0] === now.split(":", 1)[0] && before !== now;
}

function ownedElsewhere(runId: string, holder: { readonly pid: number; readonly host: string } | null): Error {
  const who = holder === null || holder.pid <= 0 ? "another arbitra process" : holder.host === hostname() ? `another arbitra process (${holder.pid})` : `arbitra on ${holder.host} (${holder.pid})`;
  return Object.assign(new Error(`RUN_OWNED_ELSEWHERE:${runId}: the run is open in ${who}. It can be read here; resume or change it there, or once that process ends.`), { statusCode: 409 });
}
