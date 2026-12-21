import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath, { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { FolderListing, FolderRequest } from "@arbitra/schemas/repository-folders.js";
import { controlPlaneCore } from "@arbitra/runtime/control-plane-core.js";
import { Orchestrator } from "@arbitra/runtime/orchestrator.js";
import { LocalFolders, type FolderEntry, type FolderHost, type FolderLimits } from "../src/folders.js";
import { buildServer } from "../src/main.js";

const QUICK: FolderLimits = { most: 500, answerMs: 60, startMs: 40, marksMs: 200, drivesMs: 60 };
const never = (): Promise<never> => new Promise(() => undefined);
const failing = (code: string): Error => Object.assign(new Error(`${code}: refused`), { code });
const names = ({ folders }: FolderListing): readonly string[] => folders.map(({ name }) => name);
const temporary: string[] = [];
afterEach(async () => { await Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });
async function directory(): Promise<string> {
  const path = await realpath(await mkdtemp(join(tmpdir(), "arbitra-folders-")));
  temporary.push(path);
  return path;
}

/** What a folder holds, by name; a dead link is one that does not open. */
type Held = Readonly<Record<string, FolderEntry["kind"] | "dead link">>;
/** A Windows PC from the outside: its folders by path, what `D:` and the others answer, and every read asked of it. */
function windows(tree: Readonly<Record<string, Held | Error | "asleep">>, { home = "C:\\Users\\me", asleep = "" }: { readonly home?: string; readonly asleep?: string } = {}): FolderHost & { readonly reads: string[] } {
  const reads: string[] = [];
  return {
    windows: true, path: nodePath.win32, home, reads,
    read: async (folder) => {
      reads.push(folder);
      const held = tree[folder];
      if (held === "asleep") return await never();
      if (held === undefined) throw failing("ENOENT");
      if (held instanceof Error) throw held;
      return Object.entries(held).map(([name, kind]) => ({ name, kind: kind === "dead link" ? "link" : kind }));
    },
    opens: async (link) => { const at = nodePath.win32.parse(link); const held = tree[at.dir]; return typeof held === "object" && !(held instanceof Error) && held[at.base] === "link"; },
    exists: async (path) => asleep.includes(path.charAt(0)) ? await never() : path in tree,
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
    expect((await folders.list({})).places).toEqual([{ name: "Home", path: root }, { name: "/", path: "/" }]);
    // Only the opening asks for the places: they do not change from one folder to the next.
    expect((await folders.list({ path: root })).places).toBeUndefined();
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
    expect(opened).toMatchObject({ path: "C:\\Users\\me", parent: "C:\\Users", omitted: 0, places: [{ name: "Home", path: "C:\\Users\\me" }, { name: "C:", path: "C:\\" }, { name: "D:", path: "D:\\" }] });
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
    expect(opened.places?.map(({ name }) => name)).toEqual(["Home", "C:", "D:", "Y:", "Z:"]);
    // Again while both still keep the first look waiting: the same answer.
    expect((await folders.list({})).places?.map(({ name }) => name)).toEqual(["Home", "C:", "D:", "Y:", "Z:"]);
    for (let click = 0; click < 3; click += 1) await expect(folders.list({ path: "Z:\\" })).rejects.toMatchObject({ statusCode: 504 });
    expect(pc.reads.filter((path) => path === "Z:\\")).toEqual(["Z:\\"]);
    expect(names(await folders.list({ path: "D:\\" }))).toEqual(["projects"]);
  });

  it("lists at most five hundred folders and says how many more there are, a link that did not answer among them", async () => {
    const many = Object.fromEntries(Array.from({ length: 620 }, (_value, index) => [`folder ${index + 1}`, "folder" as const]));
    const listing = await new LocalFolders(windows({ "C:\\many": many })).list({ path: "C:\\many" });
    expect([listing.folders.length, listing.omitted, listing.folders.at(0)?.name, listing.folders.at(-1)?.name]).toEqual([500, 120, "folder 1", "folder 500"]);
    const pc = windows({ "C:\\linked": { code: "folder", share: "link" } });
    const slow = await new LocalFolders({ ...pc, opens: never }, QUICK).list({ path: "C:\\linked" });
    expect([names(slow), slow.omitted]).toEqual([["code"], 1]);
  });
});

describe("the folders route", () => {
  async function app(list?: (request: FolderRequest) => Promise<FolderListing>) {
    const state = await directory();
    return { state, server: buildServer({ ...controlPlaneCore(new Orchestrator({ repository: state, stateDirectory: join(state, ".runs") })), folders: list === undefined ? new LocalFolders() : { list } }) };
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
    const url = "/repositories/folders";
    const payload = { path: "\\\\attacker.example\\share" };
    try {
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
      expect(asked).toEqual([{}]);
    } finally { await server.close(); }
  });

  it("leaves out a folder whose name reads as a key, so the others beside it still list", async () => {
    const { state, server } = await app();
    await mkdir(join(state, "sk-abcdefghijklmnop"));
    await mkdir(join(state, "web app"));
    try {
      const listed = await server.inject({ method: "POST", url: "/repositories/folders", payload: { path: state } });
      expect(listed.statusCode).toBe(200);
      expect(names(listed.json<FolderListing>())).toEqual(["web app"]);
    } finally { await server.close(); }
  });
});
