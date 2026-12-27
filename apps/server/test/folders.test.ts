import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath, { delimiter, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FolderListing, FolderPlaces, FolderRequest } from "@arbitra/schemas/repository-folders.js";
import { controlPlaneCore } from "@arbitra/runtime/control-plane-core.js";
import { Orchestrator } from "@arbitra/runtime/orchestrator.js";
import { LocalFolders, windowsDrives, type FolderEntry, type FolderHost, type FolderLimits } from "../src/folders.js";
import { buildServer } from "../src/main.js";

const QUICK: FolderLimits = { most: 500, answerMs: 60, startMs: 40, turnMs: 30, linksMs: 60, marksMs: 200, drivesMs: 60 };
const never = (): Promise<never> => new Promise(() => undefined);
const failing = (code: string): Error => Object.assign(new Error(`${code}: refused`), { code });
const names = ({ folders }: FolderListing): readonly string[] => folders.map(({ name }) => name);
const placeNames = ({ places }: FolderPlaces): readonly string[] => places.map(({ name }) => name);
const temporary: string[] = [];
afterEach(async () => { vi.unstubAllEnvs(); await Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });
async function directory(): Promise<string> {
  const path = await realpath(await mkdtemp(join(tmpdir(), "arbitra-folders-")));
  temporary.push(path);
  return path;
}

/** What a folder holds, by name; a dead link is one that does not open. */
type Held = Readonly<Record<string, FolderEntry["kind"] | "dead link">>;
/**
 * A Windows PC from the outside: its folders by path, its drives, and every read asked of it. Nothing on an `asleep`
 * drive, or under a folder that is asleep, answers before `wake`; `most` is how many questions were ever left waiting at once.
 */
function windows(tree: Readonly<Record<string, Held | Error | "asleep">>, { home = "C:\\Users\\me", asleep = "" }: { readonly home?: string; readonly asleep?: string } = {}): FolderHost & { readonly reads: string[]; readonly disk: { waiting: number; most: number }; wake(): void } {
  const reads: string[] = [];
  const disk = { waiting: 0, most: 0 };
  let awake = false;
  const sleepers: (() => void)[] = [];
  const answers = async (path: string): Promise<void> => {
    disk.waiting += 1; disk.most = Math.max(disk.most, disk.waiting);
    const sleeps = asleep.includes(path.charAt(0)) || Object.entries(tree).some(([folder, held]) => held === "asleep" && `${path}\\`.startsWith(folder));
    if (sleeps && !awake) await new Promise<void>((resolve) => { sleepers.push(resolve); });
    disk.waiting -= 1;
  };
  return {
    windows: true, path: nodePath.win32, home, reads, disk, wake: () => { awake = true; for (const go of sleepers.splice(0)) go(); },
    read: async (folder) => {
      reads.push(folder);
      await answers(folder);
      const held = tree[folder];
      if (held === "asleep") return [];
      if (held === undefined) throw failing("ENOENT");
      if (held instanceof Error) throw held;
      return Object.entries(held).map(([name, kind]) => ({ name, kind: kind === "dead link" ? "link" : kind }));
    },
    opens: async (link) => { await answers(link); const at = nodePath.win32.parse(link); const held = tree[at.dir]; return typeof held === "object" && !(held instanceof Error) && held[at.base] === "link"; },
    exists: async (path) => { await answers(path); return path in tree; },
    drives: async () => [...new Set([...Object.keys(tree).map((path) => path.slice(0, 3)), ...[...asleep].map((letter) => `${letter}:\\`)])].sort(),
  };
}

describe("the folders of this computer", () => {
  it("lists a folder's folders by name, says which are Git projects, and names no file", async () => {
    const root = await directory();
    for (const path of ["app/.git", "app/src", "Beta", "alpha 10", "alpha 2", "node_modules/pkg", ".cache", "worktree", "elsewhere/linked project/.git"]) await mkdir(join(root, path), { recursive: true });
    // A worktree and a submodule hold a `.git` file, not a folder.
    await writeFile(join(root, "worktree", ".git"), "gitdir: elsewhere\n");
    await writeFile(join(root, "passwords.txt"), "secret notes\n");
    await symlink(join(root, "elsewhere", "linked project"), join(root, "linked"));
    await symlink(join(root, "passwords.txt"), join(root, "link to a file"));
    await symlink(join(root, "gone"), join(root, "link to nothing"));
    const listing = await new LocalFolders().list({ path: `${root}/` });
    expect(listing).toEqual({ path: root, parent: nodePath.dirname(root), omitted: 0, folders: [
      { name: "alpha 2", path: join(root, "alpha 2"), project: false }, { name: "alpha 10", path: join(root, "alpha 10"), project: false }, { name: "app", path: join(root, "app"), project: true },
      { name: "Beta", path: join(root, "Beta"), project: false }, { name: "elsewhere", path: join(root, "elsewhere"), project: false }, { name: "linked", path: join(root, "linked"), project: true },
      { name: "worktree", path: join(root, "worktree"), project: true }] });
    expect(JSON.stringify(listing)).not.toMatch(/passwords|link to|node_modules|\.cache/u);
    expect((await new LocalFolders().list({ path: "/" })).parent).toBeNull();
  });

  it("starts beside the folder typed so far, else at home, and offers both ways out", async () => {
    const root = await directory();
    await mkdir(join(root, "work", "app"), { recursive: true });
    const folders = new LocalFolders({ ...windows({}), windows: false, path: nodePath, home: root, read: async (folder) => folder === root ? [{ name: "work", kind: "folder" }] : folder === join(root, "work") ? [{ name: "app", kind: "folder" }] : await Promise.reject(failing("ENOENT")) }, QUICK);
    expect((await folders.list({ near: join(root, "work", "app") })).path).toBe(join(root, "work"));
    // Half a name typed is still beside what the person is after.
    expect((await folders.list({ near: join(root, "work", "ap") })).path).toBe(join(root, "work"));
    for (const near of ["", "app", join(root, "gone", "app")]) expect((await folders.list({ near })).path, near).toBe(root);
    const top = nodePath.parse(root).root;
    expect(await folders.places({})).toEqual({ places: [{ name: "Home", path: root }, { name: top, path: top }] });
  });

  it("says in words why a folder cannot be listed, and never fails as a server error", async () => {
    const pc = windows({ "C:\\": { Users: "folder" }, "C:\\Private": failing("EPERM"), "C:\\notes.txt": failing("ENOTDIR"), "E:\\": failing("EIO"), "Z:\\": "asleep" });
    const folders = new LocalFolders(pc, QUICK);
    for (const [path, statusCode, message] of [
      ["C:\\Gone", 404, "FOLDER_NOT_FOUND: There is no folder at this path."],
      ["C:\\notes.txt", 400, "FOLDER_IS_A_FILE: This is a file, not a folder."],
      ["C:\\Private", 403, "FOLDER_NOT_ALLOWED: This computer does not let arbitra open this folder."],
      ["E:", 409, "FOLDER_UNREADABLE: This folder could not be read."],
      ["my-project", 400, "FOLDER_PATH_NOT_WHOLE: Write the whole path, such as C:\\Users\\me\\my-project."],
      ["Z:", 504, "FOLDER_NO_ANSWER: The drive did not answer. It may be asleep or disconnected: try again in a moment."],
    ] as const) await expect(folders.list({ path }), path).rejects.toMatchObject({ statusCode, message });
  });

  it("goes round a Windows PC: its drives, a path as Windows copies it, and the folders that are Windows' own left out", async () => {
    const pc = windows({
      "C:\\": { Users: "folder", Windows: "folder", "$RECYCLE.BIN": "folder", "System Volume Information": "folder", "Documents and Settings": "dead link", "pagefile.sys": "other" },
      "C:\\Users": { me: "folder" },
      "C:\\Users\\me": { "Application Data": "dead link", Documents: "folder", OneDrive: "link", "Shortcut.lnk": "other" },
      "D:\\": { projects: "folder" },
      "D:\\projects": { "web app": "folder", notes: "folder" },
      "D:\\projects\\web app\\.git": {},
    });
    const folders = new LocalFolders(pc, QUICK);
    const opened = await folders.list({ near: "" });
    expect(opened).toMatchObject({ path: "C:\\Users\\me", parent: "C:\\Users", omitted: 0 });
    expect(await folders.places({ near: "" })).toEqual({ places: [{ name: "Home", path: "C:\\Users\\me" }, { name: "C:", path: "C:\\" }, { name: "D:", path: "D:\\" }] });
    // OneDrive's folder is a link to Windows, and opens; the old names Windows keeps for old programs do not.
    expect(names(opened)).toEqual(["Documents", "OneDrive"]);
    const root = await folders.list({ path: "C:" });
    expect(root).toMatchObject({ path: "C:\\", parent: null });
    expect(names(root)).toEqual(["Users", "Windows"]);
    expect(await folders.list({ path: " \"D:\\projects\" " })).toEqual({ path: "D:\\projects", parent: "D:\\", omitted: 0, folders: [
      { name: "notes", path: "D:\\projects\\notes", project: false }, { name: "web app", path: "D:\\projects\\web app", project: true }] });
  });

  it("is not held up by a drive that does not answer: it is offered beside the others, and read once however often it is asked for", async () => {
    const pc = windows({ "C:\\": { Users: "folder" }, "C:\\Users\\me": { code: "folder" }, "D:\\": { projects: "folder" }, "Y:\\": "asleep", "Z:\\": "asleep" }, { asleep: "YZ" });
    const folders = new LocalFolders(pc, QUICK);
    const opened = await folders.list({ near: "Z:\\app\\src" });
    expect(opened.path).toBe("C:\\Users\\me");
    expect(placeNames(await folders.places({ near: "Z:\\app\\src" }))).toEqual(["Home", "C:", "D:", "Y:", "Z:"]);
    for (let click = 0; click < 3; click += 1) await expect(folders.list({ path: "Z:\\" })).rejects.toMatchObject({ statusCode: 504 });
    expect(pc.reads.filter((path) => path.startsWith("Z:"))).toEqual(["Z:\\app"]);
    expect(names(await folders.list({ path: "D:\\" }))).toEqual(["projects"]);
  });

  it("leaves at most two questions without an answer, whatever is clicked, and says why it opens no more until one answers", async () => {
    const pc = windows({ "C:\\": { Users: "folder" }, "C:\\Users\\me": { code: "folder", nas: "link", "nas work": "link" }, "C:\\Users\\me\\nas": "asleep", "C:\\Users\\me\\nas work": "asleep", "D:\\": { projects: "folder" } }, { asleep: "XYZ" });
    const folders = new LocalFolders(pc, QUICK);
    // Two links in the home folder lead to a share that is off: they occupy one slot, count as omitted and hold up nothing else.
    const home = await folders.list({ near: "" });
    expect(home.folders.map(({ name, project }) => [name, project])).toEqual([["code", false]]);
    expect(home.omitted).toBe(2);
    expect(names(await folders.list({ path: "D:\\" }))).toEqual(["projects"]);
    await expect(folders.list({ path: "C:\\Users\\me\\nas" })).rejects.toMatchObject({ statusCode: 504 });
    expect(pc.disk.waiting).toBe(1);
    // A second dead drive takes the other thread; from then on the answer is at once, and in words.
    await expect(folders.list({ path: "Z:\\" })).rejects.toMatchObject({ statusCode: 504 });
    for (const path of ["Y:\\", "X:\\", "C:\\Users\\me", "D:\\"]) await expect(folders.list({ path }), path).rejects.toMatchObject({ statusCode: 503, message: "FOLDER_NO_TURN: Two folders asked for earlier have still not answered, so arbitra opens no other yet. Their drives may be disconnected: try again in a minute." });
    expect(pc.disk).toEqual({ waiting: 2, most: 2 });
    pc.wake();
    expect(names(await folders.list({ path: "D:\\" }))).toEqual(["projects"]);
  });

  it("opens another folder while the Git marks of big ones are still being looked at", async () => {
    const big = Object.fromEntries(Array.from({ length: 200 }, (_value, index) => [`repo ${index}`, "folder" as const]));
    const pc = windows({ "D:\\big": big, "E:\\big": big, "D:\\small": { code: "folder" }, "F:\\small": { code: "folder" } });
    // One beside it on the same drive, then one on each of two others, which between them have both turns.
    for (const [busy, asked] of [[["D:\\big"], "D:\\small"], [["D:\\big", "E:\\big"], "F:\\small"]] as const) {
      const folders = new LocalFolders({ ...pc, exists: async () => { await new Promise((resolve) => { setTimeout(resolve, 5); }); return true; } }, { ...QUICK, answerMs: 1_000, turnMs: 250, marksMs: 600 });
      const listings = busy.map((path) => folders.list({ path }));
      await new Promise((resolve) => { setTimeout(resolve, 50); });
      const from = Date.now();
      expect((await folders.list({ path: asked })).folders, asked).toEqual([{ name: "code", path: `${asked}\\code`, project: true }]);
      expect(Date.now() - from, asked).toBeLessThan(300);
      // What there was no time for is not known, which is not the same as no project.
      for (const listing of await Promise.all(listings)) {
        const marks = listing.folders.map(({ project }) => project);
        expect([marks.length, marks.includes(false), marks[0], marks.at(-1)]).toEqual([200, false, true, null]);
      }
    }
  });

  it("takes the drives from Windows without asking one, and home's and the typed folder's when Windows does not say", async () => {
    const pc = windows({ "C:\\Users\\me": { code: "folder" } }, { asleep: "DE" });
    const drives = async (): Promise<readonly string[]> => ["C:\\", "D:\\", "E:\\", "P:\\", "X:\\"];
    expect(placeNames(await new LocalFolders({ ...pc, drives }, QUICK).places({ near: "" }))).toEqual(["Home", "C:", "D:", "E:", "P:", "X:"]);
    expect(pc.disk.most).toBe(0);
    for (const silent of [never, async () => [], async () => await Promise.reject(failing("ENOENT"))]) {
      const folders = new LocalFolders({ ...pc, drives: silent }, QUICK);
      expect(placeNames(await folders.places({ near: "p:\\projects\\app" }))).toEqual(["Home", "C:", "P:"]);
      expect(placeNames(await folders.places({ near: "\\\\nas\\work\\app" }))).toEqual(["Home", "C:", "\\\\nas\\work"]);
      expect(placeNames(await folders.places({ near: "c:\\app" }))).toEqual(["Home", "C:"]);
      expect(names(await folders.list({ near: "" }))).toEqual(["code"]);
    }
  });

  it("reads the drives' names from PowerShell, and gives up when it is missing or slow", async () => {
    if (process.platform === "win32") { expect(await windowsDrives(20_000)).toContain("C:\\"); return; }
    const bin = await directory();
    // On POSIX the complete Windows path is a single filename in the test bin.
    vi.stubEnv("SystemRoot", "D:\\Windows");
    const powershell = async (script: string): Promise<void> => { await writeFile(join(bin, "D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"), `#!/bin/sh\n${script}\n`, { mode: 0o755 }); };
    vi.stubEnv("PATH", bin);
    await expect(windowsDrives(1_000)).rejects.toMatchObject({ code: "ENOENT" });
    vi.stubEnv("PATH", `${bin}${delimiter}/usr/bin${delimiter}/bin`);
    await powershell(`case "$*" in *GetDrives*) printf 'C:\\\\\\r\\nD:\\\\\\r\\n';; esac`);
    expect(await windowsDrives(5_000)).toEqual(["C:\\", "D:\\"]);
    await powershell("exec sleep 30");
    await expect(windowsDrives(200)).rejects.toMatchObject({ killed: true });
  });

  it("says why the first folder cannot be listed, and offers the ways out all the same", async () => {
    const pc = windows({ "C:\\": { Users: "folder" }, "D:\\": { projects: "folder" } }, { home: "H:\\me", asleep: "H" });
    const folders = new LocalFolders(pc, QUICK);
    await expect(folders.list({ near: "H:\\me\\code\\app" })).rejects.toMatchObject({ statusCode: 504 });
    expect(placeNames(await folders.places({ near: "H:\\me\\code\\app" }))).toEqual(["Home", "C:", "D:", "H:"]);
    expect(names(await folders.list({ path: "D:\\" }))).toEqual(["projects"]);
    // Nothing typed, and home itself does not answer: trying its drive again takes nothing from the drives that work.
    const again = new LocalFolders(pc, QUICK);
    await expect(again.list({ near: "" })).rejects.toMatchObject({ statusCode: 504 });
    await expect(again.list({ path: "H:\\" })).rejects.toMatchObject({ statusCode: 504 });
    expect(names(await again.list({ path: "D:\\" }))).toEqual(["projects"]);
  });

  it("stands on the folder typed however Windows lets it be written, and on the one just left", async () => {
    const folders = new LocalFolders(windows({ "C:\\": { dev: "folder" }, "C:\\dev": { Alpha: "folder", Arbitra: "folder" }, "C:\\users": { Me: "folder", me: "folder" } }), QUICK);
    const arbitra = "C:\\dev\\Arbitra";
    for (const near of [arbitra, "C:\\dev\\arbitra", "C:/dev/ARBITRA/", " C:\\dev\\\\arbitra\\ ", `"${arbitra}"`]) expect(await folders.list({ near }), near).toMatchObject({ path: "C:\\dev", near: arbitra });
    expect(await folders.list({ near: "C:\\dev\\arb" })).not.toHaveProperty("near");
    expect(await folders.list({ path: "C:\\", near: "c:\\DEV" })).toMatchObject({ path: "C:\\", near: "C:\\dev" });
    // The one written exactly so comes before one that differs only in case.
    expect(await folders.list({ path: "C:\\users", near: "C:\\users\\me" })).toMatchObject({ near: "C:\\users\\me" });
  });

  it.skipIf(process.platform === "win32")("opens a listed folder whose name ends in a space", async () => {
    const root = await directory();
    for (const name of ["plain ", "wide\u3000"]) await mkdir(join(root, name, "inner"), { recursive: true });
    const folders = new LocalFolders();
    for (const { path } of (await folders.list({ path: root })).folders) for (const asked of [path, `${path}/`]) expect(names(await folders.list({ path: asked })), JSON.stringify(asked)).toEqual(["inner"]);
  });

  it("lists at most five hundred folders and says how many more there are; counts a link that did not answer as omitted", async () => {
    const many = Object.fromEntries(Array.from({ length: 620 }, (_value, index) => [`folder ${index + 1}`, "folder" as const]));
    const listing = await new LocalFolders(windows({ "C:\\many": many })).list({ path: "C:\\many" });
    expect([listing.folders.length, listing.omitted, listing.folders.at(0)?.name, listing.folders.at(-1)?.name]).toEqual([500, 120, "folder 1", "folder 500"]);
    const pc = windows({ "C:\\linked": { code: "folder", share: "link" } });
    const slow = await new LocalFolders({ ...pc, opens: never }, QUICK).list({ path: "C:\\linked" });
    expect([slow.folders.map(({ name, project }) => [name, project]), slow.omitted]).toEqual([[["code", false]], 1]);
  });
});

describe("the folders route", () => {
  async function app(list?: (request: FolderRequest) => Promise<FolderListing>) {
    const state = await directory();
    return { state, server: buildServer({ ...controlPlaneCore(new Orchestrator({ repository: state, stateDirectory: join(state, ".runs") })), folders: list === undefined ? new LocalFolders() : { list, places: async (request) => { await list(request); return { places: [] }; } } }) };
  }

  it("answers the page with a folder's folders, and with words when it cannot", async () => {
    const { state, server } = await app();
    await mkdir(join(state, "web app", ".git"), { recursive: true });
    try {
      const page = { host: "127.0.0.1:4178", origin: "http://127.0.0.1:4178" };
      const listed = await server.inject({ method: "POST", url: "/repositories/folders", headers: page, payload: { path: state } });
      expect(listed.statusCode).toBe(200);
      expect(listed.json<FolderListing>().folders).toEqual([{ name: "web app", path: join(state, "web app"), project: true }]);
      const missing = await server.inject({ method: "POST", url: "/repositories/folders", headers: page, payload: { path: join(state, "gone") } });
      expect(missing.statusCode).toBe(404);
      expect(missing.json()).toEqual({ statusCode: 404, error: "REQUEST_FAILED", message: "FOLDER_NOT_FOUND: There is no folder at this path." });
    } finally { await server.close(); }
  });

  it("refuses another website, a request that is not JSON, and one of another shape, before anything is read", async () => {
    const asked: FolderRequest[] = [];
    const { server } = await app(async (request) => { asked.push(request); return { path: "/", parent: null, folders: [], omitted: 0 }; });
    const payload = { path: "\\\\attacker.example\\share" };
    try {
      for (const url of ["/repositories/folders", "/repositories/places"]) {
        expect((await server.inject({ method: "POST", url, headers: { host: "attacker.example" }, payload })).statusCode).toBe(403);
        for (const origin of ["https://attacker.example", "null"]) {
          const refused = await server.inject({ method: "POST", url, headers: { origin }, payload });
          expect([refused.statusCode, refused.json()], origin).toEqual([403, { error: "NON_LOCAL_CONTROL_PLANE_REQUEST" }]);
        }
        // What a page can send elsewhere without asking first: a form's or plain text, and a GET.
        expect((await server.inject({ method: "POST", url, headers: { "content-type": "text/plain" }, payload: JSON.stringify(payload) })).statusCode).toBe(400);
        expect((await server.inject({ method: "POST", url, headers: { "content-type": "application/x-www-form-urlencoded" }, payload: "path=/" })).statusCode).toBe(415);
        expect((await server.inject({ method: "GET", url: `${url}?path=/` })).statusCode).toBe(404);
        for (const other of [{ path: 1 }, { path: "" }, { path: "/", depth: 3 }, []]) expect((await server.inject({ method: "POST", url, payload: other })).statusCode, JSON.stringify(other)).toBe(400);
        expect(asked).toEqual([]);
        expect((await server.inject({ method: "POST", url, payload: {} })).statusCode).toBe(200);
        expect(asked.splice(0)).toEqual([{}]);
      }
    } finally { await server.close(); }
  });

  it("leaves out a folder whose name reads as a key but counts it, so the others beside it still list, and never opens in one", async () => {
    const { state, server } = await app();
    await mkdir(join(state, "sk-abcdefghijklmnop", "app"), { recursive: true });
    await mkdir(join(state, "web app"));
    const ask = async (payload: FolderRequest) => await server.inject({ method: "POST", url: "/repositories/folders", payload });
    vi.stubEnv("HOME", state); vi.stubEnv("USERPROFILE", state);
    const own = buildServer({ ...controlPlaneCore(new Orchestrator({ repository: state, stateDirectory: join(state, ".runs") })), folders: new LocalFolders() });
    try {
      const listed = await ask({ path: state });
      expect(listed.statusCode).toBe(200);
      expect([names(listed.json<FolderListing>()), listed.json<FolderListing>().omitted]).toEqual([["web app"], 1]);
      // Typed so far: a project under such a folder. The chooser opens at home, not in an error.
      const near = await own.inject({ method: "POST", url: "/repositories/folders", payload: { near: join(state, "sk-abcdefghijklmnop", "app") } });
      expect([near.statusCode, near.json<FolderListing>().path]).toEqual([200, state]);
      const pasted = await ask({ path: join(state, "sk-abcdefghijklmnop") });
      expect([pasted.statusCode, pasted.json<{ message: string }>().message]).toEqual([409, "FOLDER_READS_AS_KEY: A folder's name in this path reads like a key, which arbitra never shows, so it cannot read a project there. Rename that folder, or move the project out of it."]);
      await own.close();
    } finally { await server.close(); }
  });
});

it("never starts a folder read after its deadline, even when a slot opens late", async () => {
  vi.useFakeTimers();
  try {
    const pc = windows({ "D:\\": "asleep", "E:\\": "asleep", "F:\\": {} });
    const folders = new LocalFolders(pc, { ...QUICK, answerMs: 10, turnMs: 100 });
    const held = ["D:", "E:"].map((path) => folders.list({ path }).catch(() => undefined));
    const waiting = folders.list({ path: "F:" }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(11);
    pc.wake();
    await Promise.all(held);
    expect(await waiting).toMatchObject({ statusCode: 503 });
    expect(pc.reads).toHaveLength(2);
    const expired = new LocalFolders(pc, { ...QUICK, answerMs: 0 });
    await expect(expired.list({ path: "F:" })).rejects.toMatchObject({ statusCode: 504 });
    expect(pc.reads).toHaveLength(2);
  } finally { vi.useRealTimers(); }
});

it("deduplicates differently cased stalled paths only on Windows", async () => {
  const pc = windows({ "C:\\Users\\me\\Link": "asleep", "C:\\other": {} });
  const folders = new LocalFolders(pc, QUICK);
  const held = folders.list({ path: "C:\\Users\\me\\Link" });
  const alias = folders.list({ path: "c:\\users\\ME\\link" }).catch((error: unknown) => error);
  await folders.list({ path: "C:\\other" });
  expect(pc.reads).toEqual(["C:\\Users\\me\\Link", "C:\\other"]);
  pc.wake();
  await Promise.all([held, alias]);
  const read = vi.fn(async () => []);
  const posix = new LocalFolders({ ...pc, read, windows: false, path: nodePath.posix, home: "/home/me" }, QUICK);
  const both = ["Link", "link"].map((name) => posix.list({ path: "/home/me/" + name }));
  expect(read).toHaveBeenCalledTimes(2);
  await Promise.all(both);
});

it("checks a typed link before a stalled sibling and counts only unknown links", async () => {
  const pc = windows({ "C:\\work": { stalled: "link", chosen: "link", ordinary: "folder" },
    "C:\\work\\stalled": "asleep", "C:\\work\\chosen\\.git": {} });
  try {
    const result = await new LocalFolders(pc, QUICK).list({ near: "C:\\work\\chosen" });
    expect(names(result)).toEqual(["chosen", "ordinary"]);
    expect(result.folders[0]?.project).toBe(true);
    expect(result.omitted).toBe(1);
  } finally { pc.wake(); }
});
