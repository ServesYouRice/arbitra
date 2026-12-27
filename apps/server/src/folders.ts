import { execFile } from "node:child_process";
import { opendir, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import nodePath, { type PlatformPath } from "node:path";
import { setImmediate } from "node:timers/promises";
import type { FolderListing, FolderPlaces, FolderPlacesRequest, FolderRequest } from "@arbitra/schemas/repository-folders.js";
import { redactSecrets } from "@arbitra/security/redaction";
import type { FolderCore } from "./routes/folders.js";

/** What listing folders asks of the computer, so that a test on one system can stand in for another. */
export interface FolderHost {
  readonly windows: boolean;
  readonly path: PlatformPath;
  readonly home: string;
  /** What a folder holds, by name; rejects as `readdir` does. */
  read(folder: string): Promise<readonly FolderEntry[]>;
  /** Whether `link` leads to a folder this person can list. */
  opens(link: string): Promise<boolean>;
  exists(path: string): Promise<boolean>;
  /** The roots of a Windows PC's drives, such as `C:\`, without asking any drive; ends by itself after `ms`. */
  drives(ms: number): Promise<readonly string[]>;
}
export interface FolderEntry { readonly name: string; readonly kind: "folder" | "link" | "other" }

export interface FolderLimits {
  /** The most folders one answer lists. */
  readonly most: number;
  /** How long a folder asked for may take to answer; a sleeping disk needs seconds to start. */
  readonly answerMs: number;
  /** How long the folder beside the typed one has to answer before the list starts at home. */
  readonly startMs: number;
  /** How long a folder waits for its turn while two others are being read. */
  readonly turnMs: number;
  /** How long the links in a folder that answered are looked at, and then the Git marks. */
  readonly linksMs: number;
  readonly marksMs: number;
  /** How long Windows has to name the drives. */
  readonly drivesMs: number;
}
const LIMITS: FolderLimits = Object.freeze({ most: 500, answerMs: 10_000, startMs: 2_000, turnMs: 250, linksMs: 1_000, marksMs: 3_000, drivesMs: 5_000 });
/** The most questions to the disk that may be without an answer at once: Node has four file threads, for the whole server. */
const AT_ONCE = 2;

const BY_NAME = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

/** A question the disk has not answered yet: the folder it is about, and when it is over, however it ends. */
interface Unanswered { readonly path: string; readonly over: Promise<void> }

/**
 * The folders of this computer, one folder at a time, for New run's folder chooser. The chooser is part of the page: the
 * operating system's own dialog, which it replaced in December 2026, stayed out of sight on the owner's PC, and nothing
 * could tell.
 *
 * A read of a disconnected network drive keeps one of Node's file threads for as long as Windows waits, and nothing can
 * call it back. So every question to the disk goes through `#ask`, which leaves at most two without an answer.
 */
export class LocalFolders implements FolderCore {
  readonly #unanswered = new Set<Unanswered>();

  constructor(private readonly host: FolderHost = thisComputer(), private readonly limits: FolderLimits = LIMITS) {}

  async list({ path, near }: FolderRequest): Promise<FolderListing> {
    const typed = near === undefined ? null : this.#absolute(near);
    if (path !== undefined) return this.#list(this.#whole(path), typed, this.limits.answerMs);
    // Beside the folder typed so far, so it shows in the list; else the person's own folder. When both are on a drive that
    // does not answer, the page has the reason and the other drives at once: asking for home too would hold a second thread.
    if (typed !== null) {
      try { return await this.#list(this.host.path.dirname(typed), typed, this.limits.startMs); }
      catch (cause) { if (this.host.windows && this.#drive(typed) === this.#drive(this.host.home) && cause instanceof Error && cause.message.startsWith("FOLDER_NO_ANSWER")) throw cause; }
    }
    return this.#list(this.host.home, null, this.limits.answerMs);
  }

  /** Home, then each drive. Asked apart from the first list: Windows takes about a second to name its drives. */
  async places({ near }: FolderPlacesRequest): Promise<FolderPlaces> {
    const { path, home, windows } = this.host;
    const root = (of: string): string => path.parse(of).root.replace(/^[a-z]:/u, (letter) => letter.toUpperCase());
    let roots: readonly string[] = [root(home)];
    if (windows) {
      const named = await within(this.limits.drivesMs, this.host.drives(this.limits.drivesMs)).catch(() => []);
      const typed = near === undefined ? null : this.#absolute(near);
      // When Windows does not say, the drives known to be there: home's, and the typed folder's.
      roots = named.length > 0 ? named : [...new Set([...roots, ...typed === null ? [] : [root(typed)]])];
    }
    const places = [{ name: "Home", path: home }, ...roots.map((at) => ({ name: windows ? at.replace(/\\$/u, "") : at, path: at }))];
    return { places: places.filter((place) => !readsAsKey(place.path)) };
  }

  /** `near`: the folder to stand on, when the list has it. */
  async #list(path: string, near: string | null, waitMs: number): Promise<FolderListing> {
    if (readsAsKey(path)) throw refusal(409, "FOLDER_READS_AS_KEY", "A folder's name in this path reads like a key, which arbitra never shows, so it cannot read a project there. Rename that folder, or move the project out of it.");
    let entries: readonly FolderEntry[];
    try { entries = await this.#ask(path, waitMs, () => this.host.read(path)); } catch (cause) { throw folderError(cause); }
    const held = entries.filter(({ name, kind }) => kind !== "other" && !this.#hidden(name)).map(({ name, kind }) => ({ name, kind, path: this.host.path.join(path, name) }));
    // No answer of the server may hold what reads as a key, so such a folder is only counted.
    const shown = held.filter((folder) => !readsAsKey(folder.path));
    // OneDrive's folders on Windows, and a project linked from elsewhere, are links. One that does not open is left out:
    // a Windows home folder holds a dozen, such as "Application Data", kept for old programs only.
    const links = shown.filter(({ kind }) => kind === "link");
    const preferred = near === null ? undefined : links.find(({ path }) => path === near)
      ?? links.find(({ path }) => path.toLowerCase() === near.toLowerCase());
    const ordered = preferred === undefined ? links : [preferred, ...links.filter((link) => link !== preferred)];
    const opens = await this.#each(ordered, this.limits.linksMs, (link) => this.host.opens(link));
    const unchecked = links.length - opens.size;
    const there = shown.filter((folder) => folder.kind === "folder" || opens.get(folder.path) === true).sort((left, right) => BY_NAME.compare(left.name, right.name));
    const listed = there.slice(0, this.limits.most);
    const projects = await this.#each(listed, this.limits.marksMs, (folder) => this.host.exists(this.host.path.join(folder, ".git")));
    // Windows and macOS find a folder whatever the case it is typed in.
    const on = near === null ? undefined : listed.find((folder) => folder.path === near) ?? listed.find((folder) => folder.path.toLowerCase() === near.toLowerCase());
    const parent = this.host.path.dirname(path);
    return { path, parent: parent === path ? null : parent, folders: listed.map((folder) => ({ name: folder.name, path: folder.path, project: projects.get(folder.path) ?? null })),
      omitted: held.length - shown.length + unchecked + there.length - listed.length, ...on === undefined ? {} : { near: on.path } };
  }

  /**
   * What `ask` says of each folder; one that is not in the answer was not reached in `ms`. One at a time, so that a dead
   * link holds one thread and the next folder asked for can have the other.
   */
  async #each(folders: readonly { readonly path: string }[], ms: number, ask: (path: string) => Promise<boolean>): Promise<ReadonlyMap<string, boolean>> {
    const answers = new Map<string, boolean>();
    const until = Date.now() + ms;
    for (const { path } of folders) {
      // A folder asked for meanwhile goes first.
      await setImmediate();
      if (Date.now() >= until) break;
      try { answers.set(path, await this.#ask(path, until - Date.now(), () => ask(path))); } catch { break; }
    }
    return answers;
  }

  /**
   * The one way to the disk. A folder behind a question still unanswered waits for that answer and takes no second
   * thread, so one dead drive holds one thread however often it is clicked. Any other waits a moment for its turn, long
   * enough for a disk that works, and is then refused.
   */
  async #ask<T>(path: string, waitMs: number, ask: () => Promise<T>): Promise<T> {
    const until = Date.now() + waitMs;
    for (;;) {
      const before = [...this.#unanswered].find((question) => this.#behind(question.path, path));
      if (before !== undefined) await within(until - Date.now(), before.over);
      else if (this.#unanswered.size >= AT_ONCE) await within(Math.min(this.limits.turnMs, until - Date.now()), Promise.race([...this.#unanswered].map(({ over }) => over)), NO_TURN);
      else break;
    }
    if (Date.now() >= until) throw new Error(NO_ANSWER);
    const answer = ask();
    const over = (): void => { this.#unanswered.delete(question); };
    const question: Unanswered = { path, over: answer.then(over, over) };
    this.#unanswered.add(question);
    return within(until - Date.now(), answer);
  }

  /**
   * Inside the folder still being asked about, or on its drive (Windows). On home's own drive only a link can lead to a
   * dead one, so there the rest of the drive is held back only when home itself has not answered.
   */
  #behind(asked: string, path: string): boolean {
    const { path: { sep }, home, windows } = this.host;
    const identity = (value: string): string => windows ? value.toLowerCase() : value;
    const folder = identity(asked);
    const inside = (of: string): boolean => identity(of) === folder || identity(of).startsWith(folder.endsWith(sep) ? folder : folder + sep);
    return inside(path) || windows && this.#drive(path) === this.#drive(asked) && (this.#drive(asked) !== this.#drive(home) || inside(home));
  }
  #drive(path: string): string { return this.host.path.parse(path).root.toLowerCase(); }

  /** Not worth a person's eye, or not theirs. */
  #hidden(name: string): boolean {
    return name.startsWith(".") || name === "node_modules" || this.host.windows && (name.startsWith("$") || name === "System Volume Information");
  }

  #whole(written: string): string {
    const path = this.#absolute(written);
    if (path === null) throw refusal(400, "FOLDER_PATH_NOT_WHOLE", `Write the whole path, such as ${this.host.path.join(this.host.home, "my-project")}.`);
    return path;
  }

  /**
   * A path as a person writes or pastes it: "Copy as path" on Windows puts it in quotes, and `D:` alone is that drive. One
   * that is whole as it stands is taken as it is: a folder's name can end in a space.
   */
  #absolute(written: string): string | null {
    const text = this.host.path.isAbsolute(written) ? written : written.trim().replace(/^"(.*)"$/su, "$1");
    const path = this.host.windows && /^[a-z]:$/iu.test(text) ? `${text}\\` : text;
    return this.host.path.isAbsolute(path) ? this.host.path.resolve(path) : null;
  }
}

function thisComputer(): FolderHost {
  return {
    windows: process.platform === "win32",
    path: nodePath,
    home: homedir(),
    // Windows gives every reparse point (a junction, a folder OneDrive keeps) as a symbolic link.
    read: async (folder) => (await readdir(folder, { withFileTypes: true })).map((entry) => ({ name: entry.name, kind: entry.isDirectory() ? "folder" : entry.isSymbolicLink() ? "link" : "other" })),
    opens: (link) => opendir(link).then(async (folder) => { await folder.close(); return true; }).catch(() => false),
    exists: (path) => stat(path).then(() => true, () => false),
    drives: windowsDrives,
  };
}

/**
 * The drives as Windows lists them: `GetDrives` only names them, so one that sleeps or is disconnected holds up nothing,
 * where asking for each letter waits on every such drive in turn.
 */
export function windowsDrives(ms: number): Promise<readonly string[]> {
  return new Promise((resolve, reject) => {
    const root = process.env["SystemRoot"] ?? "";
    const system = nodePath.win32.isAbsolute(root) && /^[a-z]:[\\/]/iu.test(root) ? root : "C:\\Windows";
    const powershell = nodePath.win32.join(system, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    execFile(powershell, ["-NoProfile", "-NonInteractive", "-Command", "[IO.DriveInfo]::GetDrives() | ForEach-Object { $_.Name }"], { windowsHide: true, timeout: ms }, (error, stdout) => {
      if (error === null) resolve(stdout.split(/\r?\n/u).filter((line) => /^[A-Z]:\\$/u.test(line))); else reject(error);
    });
  });
}

const readsAsKey = (path: string): boolean => redactSecrets(path).redactions.length > 0;

const NO_ANSWER = "NO_ANSWER";
const NO_TURN = "NO_TURN";

async function within<T>(ms: number, work: Promise<T>, otherwise = NO_ANSWER): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error(otherwise)), ms); });
  try { return await Promise.race([work, late]); } finally { clearTimeout(timer); }
}

/** Why a folder could not be listed, in words the page shows as they are. The path is left out: the page has it. */
function folderError(cause: unknown): Error {
  const code = cause instanceof Error ? (cause as NodeJS.ErrnoException).code ?? cause.message : "";
  if (code === "ENOENT") return refusal(404, "FOLDER_NOT_FOUND", "There is no folder at this path.");
  if (code === "ENOTDIR") return refusal(400, "FOLDER_IS_A_FILE", "This is a file, not a folder.");
  if (code === "EACCES" || code === "EPERM") return refusal(403, "FOLDER_NOT_ALLOWED", "This computer does not let arbitra open this folder.");
  if (code === NO_ANSWER) return refusal(504, "FOLDER_NO_ANSWER", "The drive did not answer. It may be asleep or disconnected: try again in a moment.");
  if (code === NO_TURN) return refusal(503, "FOLDER_NO_TURN", "Two folders asked for earlier have still not answered, so arbitra opens no other yet. Their drives may be disconnected: try again in a minute.");
  return refusal(409, "FOLDER_UNREADABLE", "This folder could not be read.");
}
function refusal(statusCode: number, code: string, words: string): Error { return Object.assign(new Error(`${code}: ${words}`), { statusCode }); }
