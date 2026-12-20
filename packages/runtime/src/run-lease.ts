import { linkSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

/** Who holds a run: the process, on which computer, since when. */
interface LeaseOwner { readonly pid: number; readonly host: string; readonly since: string; readonly token: string }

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
    const owner: LeaseOwner = { pid: process.pid, host: hostname(), since: new Date().toISOString(), token: randomUUID() };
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
  holder(runId: string): { readonly pid: number; readonly host: string; readonly since: string } | null {
    if (this.#held.has(runId)) return null;
    const owner = readOwner(this.#path(runId));
    if (owner === null) return null;
    if (owner.host === hostname() && !processLives(owner.pid)) return null;
    return { pid: owner.pid, host: owner.host, since: owner.since };
  }

  #path(runId: string): string { return join(this.#directory, `${runId}.json`); }
}

function readOwner(path: string): LeaseOwner | null {
  let text: string;
  try { text = readFileSync(path, "utf8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
  try {
    const value = JSON.parse(text) as Partial<LeaseOwner>;
    if (typeof value.pid === "number" && typeof value.host === "string" && typeof value.token === "string") return { pid: value.pid, host: value.host, since: String(value.since ?? ""), token: value.token };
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

function ownedElsewhere(runId: string, holder: { readonly pid: number; readonly host: string } | null): Error {
  const who = holder === null || holder.pid <= 0 ? "another arbitra process" : holder.host === hostname() ? `another arbitra process (${holder.pid})` : `arbitra on ${holder.host} (${holder.pid})`;
  return Object.assign(new Error(`RUN_OWNED_ELSEWHERE:${runId}: the run is open in ${who}. It can be read here; resume or change it there, or once that process ends.`), { statusCode: 409 });
}
