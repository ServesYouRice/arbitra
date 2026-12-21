import { opendir, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import nodePath, { type PlatformPath } from "node:path";
import type { FolderListing, FolderPlace, FolderRequest } from "@arbitra/schemas/repository-folders.js";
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
}
export interface FolderEntry { readonly name: string; readonly kind: "folder" | "link" | "other" }

export interface FolderLimits {
  /** The most folders one answer lists. */
  readonly most: number;
  /** How long a folder asked for may take to answer; a sleeping disk needs seconds to start. */
  readonly answerMs: number;
  /** How long each folder the list may start in has to answer before the next is tried. */
  readonly startMs: number;
  /** How long the links and the Git marks of a folder that answered are looked at. */
  readonly marksMs: number;
  /** How long the drives are looked for. */
  readonly drivesMs: number;
}
const LIMITS: FolderLimits = Object.freeze({ most: 500, answerMs: 10_000, startMs: 2_000, marksMs: 3_000, drivesMs: 1_000 });

/** C first; the floppy letters last. */
const DRIVE_LETTERS = "CDEFGHIJKLMNOPQRSTUVWXYZAB";
const BY_NAME = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

/**
 * The folders of this computer, one folder at a time, for New run's folder chooser. The chooser is part of the page: the
 * operating system's own dialog, which it replaced in December 2026, stayed out of sight on the owner's PC, and nothing
 * could tell.
 *
 * A drive that does not answer must not stop the rest. Node reads files on four threads, and a read of a disconnected
 * network drive keeps its thread for as long as Windows waits, so every wait here ends by itself, a folder still being
 * read is not read a second time, and the smaller questions (is this a drive, a Git project) are asked two at a time.
 */
export class LocalFolders implements FolderCore {
  readonly #reading = new Map<string, Promise<readonly FolderEntry[]>>();
  readonly #drives = new Set<string>();
  readonly #unanswered = new Set<string>();
  #looking: Promise<unknown> | null = null;

  constructor(private readonly host: FolderHost = thisComputer(), private readonly limits: FolderLimits = LIMITS) {}

  async list({ path, near }: FolderRequest): Promise<FolderListing> {
    if (path !== undefined) return this.#list(this.#whole(path), this.limits.answerMs);
    const [listing, places] = await Promise.all([this.#start(near), this.#places()]);
    return { ...listing, places };
  }

  /** Beside the folder typed so far, so it shows in the list; else the person's own folder, else the root it is on. */
  async #start(near: string | undefined): Promise<FolderListing> {
    const { path, home } = this.host;
    const typed = near === undefined ? null : this.#absolute(near);
    for (const folder of [...typed === null ? [] : [path.dirname(typed)], home]) {
      try { return await this.#list(folder, this.limits.startMs); } catch { /* the next one */ }
    }
    return this.#list(path.parse(home).root, this.limits.answerMs);
  }

  async #list(path: string, waitMs: number): Promise<FolderListing> {
    let entries: readonly FolderEntry[];
    try { entries = await within(waitMs, this.#read(path)); } catch (cause) { throw folderError(cause); }
    const inside = (name: string): string => this.host.path.join(path, name);
    const until = Date.now() + this.limits.marksMs;
    const shown = entries.filter(({ name, kind }) => kind !== "other" && !this.#hidden(name));
    // OneDrive's folders on Windows, and a project linked from elsewhere, are links. One that does not open is left out:
    // a Windows home folder holds a dozen, such as "Application Data", kept for old programs only.
    const links = shown.filter(({ kind }) => kind === "link").map(({ name }) => name);
    const opened = await twoAtATime(links, until, (name) => this.host.opens(inside(name)));
    const names = [...shown.filter(({ kind }) => kind === "folder").map(({ name }) => name), ...links.filter((_name, index) => opened[index] === true)].sort(BY_NAME.compare);
    const listed = names.slice(0, this.limits.most);
    const projects = await twoAtATime(listed, until, (name) => this.host.exists(this.host.path.join(inside(name), ".git")));
    const parent = this.host.path.dirname(path);
    return { path, parent: parent === path ? null : parent, folders: listed.map((name, index) => ({ name, path: inside(name), project: projects[index] === true })),
      omitted: names.length - listed.length + opened.filter((answer) => answer === null).length };
  }

  #read(path: string): Promise<readonly FolderEntry[]> {
    const before = this.#reading.get(path);
    if (before !== undefined) return before;
    const read = this.host.read(path).finally(() => { this.#reading.delete(path); });
    this.#reading.set(path, read);
    return read;
  }

  /** Not worth a person's eye, or not theirs. A name that reads as a key goes too: no answer of the server may hold one. */
  #hidden(name: string): boolean {
    return name.startsWith(".") || name === "node_modules" || this.host.windows && (name.startsWith("$") || name === "System Volume Information") || redactSecrets(name).redactions.length > 0;
  }

  async #places(): Promise<readonly FolderPlace[]> {
    const { path, home, windows } = this.host;
    const roots = windows ? await this.#driveRoots() : [path.parse(home).root];
    return [{ name: "Home", path: home }, ...roots.map((root) => ({ name: windows ? root.slice(0, 2) : root, path: root }))];
  }

  /**
   * The drives there are. A letter without a drive answers at once, so one that has not answered in time is a drive that
   * sleeps or is disconnected: it is offered like the others, and opening it says so if it still does not answer.
   */
  async #driveRoots(): Promise<readonly string[]> {
    const roots = [...DRIVE_LETTERS].map((letter) => `${letter}:\\`);
    // A look that a drive still holds up is not started again beside it.
    this.#looking ??= twoAtATime(roots, Infinity, async (root) => {
      this.#unanswered.add(root);
      const found = await this.host.exists(root);
      this.#unanswered.delete(root);
      if (found) this.#drives.add(root); else this.#drives.delete(root);
      return found;
    }).finally(() => { this.#looking = null; });
    await within(this.limits.drivesMs, this.#looking).catch(() => undefined);
    return roots.filter((root) => this.#drives.has(root) || this.#unanswered.has(root)).sort();
  }

  #whole(written: string): string {
    const path = this.#absolute(written);
    if (path === null) throw refusal(400, "FOLDER_PATH_NOT_WHOLE", `Write the whole path, such as ${this.host.path.join(this.host.home, "my-project")}.`);
    return path;
  }

  /** A path as a person writes or pastes it: "Copy as path" on Windows puts it in quotes, and `D:` alone is that drive. */
  #absolute(written: string): string | null {
    const text = written.trim().replace(/^"(.*)"$/su, "$1");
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
  };
}

/** What `ask` says of each item, asked two at a time; null for one that has not answered by `until`. */
async function twoAtATime<T>(items: readonly T[], until: number, ask: (item: T) => Promise<boolean>): Promise<readonly (boolean | null)[]> {
  const answers: (boolean | null)[] = items.map(() => null);
  const waiting = items.entries();
  const lane = async (): Promise<void> => {
    for (const [index, item] of waiting) {
      if (Date.now() >= until) return;
      answers[index] = await within(until - Date.now(), ask(item)).catch(() => null);
    }
  };
  await Promise.all([lane(), lane()]);
  return answers;
}

const NO_ANSWER = "NO_ANSWER";

async function within<T>(ms: number, work: Promise<T>): Promise<T> {
  if (ms === Infinity) return work;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error(NO_ANSWER)), ms); });
  try { return await Promise.race([work, late]); } finally { clearTimeout(timer); }
}

/** Why a folder could not be listed, in words the page shows as they are. The path is left out: the page has it. */
function folderError(cause: unknown): Error {
  const code = cause instanceof Error ? (cause as NodeJS.ErrnoException).code ?? cause.message : "";
  if (code === "ENOENT") return refusal(404, "FOLDER_NOT_FOUND", "There is no folder at this path.");
  if (code === "ENOTDIR") return refusal(400, "FOLDER_IS_A_FILE", "This is a file, not a folder.");
  if (code === "EACCES" || code === "EPERM") return refusal(403, "FOLDER_NOT_ALLOWED", "This computer does not let arbitra open this folder.");
  if (code === NO_ANSWER) return refusal(504, "FOLDER_NO_ANSWER", "The drive did not answer. It may be asleep or disconnected: try again in a moment.");
  return refusal(409, "FOLDER_UNREADABLE", "This folder could not be read.");
}
function refusal(statusCode: number, code: string, words: string): Error { return Object.assign(new Error(`${code}: ${words}`), { statusCode }); }
