// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FolderListing, FolderRequest } from "../../src/api/runs.js";
import { App } from "../../src/app/App.js";
import { json, stubBrowser, stubControlPlane, visit } from "../support.js";

// jsdom scrolls nothing.
beforeEach(() => { Element.prototype.scrollIntoView = () => undefined; });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); visit(""); localStorage.clear(); });

const HOME = "C:\\Users\\me";
const PLACES = [{ name: "Home", path: HOME }, { name: "C:", path: "C:\\" }, { name: "D:", path: "D:\\" }];
/** A Windows PC's folders as the server lists them: `*` after a name marks a Git project. */
const TREE: Readonly<Record<string, readonly string[]>> = {
  "C:\\": ["Users"], "C:\\Users": ["me"], [HOME]: ["Documents", "Projects"], [`${HOME}\\Projects`]: ["notes", "web app*"], [`${HOME}\\Projects\\notes`]: [], [`${HOME}\\Projects\\web app`]: ["src"], "D:\\": ["Backups"],
};
/** The folder a path is in; a drive's root keeps its backslash. */
const above = (path: string): string => { const up = path.slice(0, path.lastIndexOf("\\")); return up.endsWith(":") ? `${up}\\` : up; };
function listing(path: string): FolderListing | Response {
  const held = TREE[path];
  if (held === undefined) return json({ statusCode: 404, error: "REQUEST_FAILED", message: "FOLDER_NOT_FOUND: There is no folder at this path." }, 404);
  const inside = path.endsWith("\\") ? path : `${path}\\`;
  return { path, parent: path.endsWith("\\") ? null : above(path), omitted: 0,
    folders: held.map((name) => ({ name: name.replace("*", ""), path: `${inside}${name.replace("*", "")}`, project: name.endsWith("*") })) };
}
/** The server says which listed folder is the one typed, or the one just left, whatever its case. */
function answer({ path, near = "" }: FolderRequest): FolderListing | Response {
  const listed = listing(path?.replaceAll("\"", "") ?? (near === "" ? HOME : above(near)));
  const on = listed instanceof Response ? undefined : listed.folders.find((folder) => folder.path.toLowerCase() === near.toLowerCase());
  return on === undefined ? listed : { ...listed as FolderListing, near: on.path };
}

const field = () => screen.getByRole("combobox", { name: "project folder" }) as HTMLInputElement;
const path = (dialog: HTMLElement) => within(dialog).getByRole("textbox", { name: "folder path" }) as HTMLInputElement;
const folders = (dialog: HTMLElement) => [...dialog.querySelectorAll(".chooser__name")].map(({ textContent }) => textContent);
async function browse(typed = "", reply: (request: FolderRequest) => unknown = answer, places: unknown = { places: PLACES }): Promise<{ readonly dialog: HTMLElement; readonly asked: FolderRequest[] }> {
  const asked: FolderRequest[] = [];
  stubBrowser();
  stubControlPlane({ "GET /configurations": [], "GET /workflows": { graphs: [], templates: [] }, "POST /repositories/folders": ({ body }: { body: FolderRequest }) => { asked.push(body); return reply(body); }, "POST /repositories/places": () => places });
  visit("?page=new-run");
  render(<App />);
  fireEvent.change(await screen.findByRole("combobox", { name: "project folder" }), { target: { value: typed } });
  fireEvent.click(screen.getByRole("button", { name: "Browse…" }));
  return { dialog: await screen.findByRole("dialog", { name: "Choose the project folder" }), asked };
}

describe("the folder chooser", () => {
  it("opens at home, goes into a folder, and puts the one chosen in the project's field", async () => {
    const { dialog, asked } = await browse();
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    fireEvent.click(await within(dialog).findByRole("button", { name: "Projects" }));
    // A Git project says so, in words.
    const project = await within(dialog).findByRole("button", { name: "web app Git project" });
    expect(within(dialog).getByRole("status").textContent).toBe("In “Projects”: 2 folders · 1 Git project");
    fireEvent.click(project);
    fireEvent.click(await within(dialog).findByRole("button", { name: "Choose “web app”" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(field().value).toBe(`${HOME}\\Projects\\web app`);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Browse…" }));
    expect(asked).toEqual([{ near: "" }, { path: `${HOME}\\Projects` }, { path: `${HOME}\\Projects\\web app` }]);
  });

  // Seen once under load, December 22, 2026: the focus moved into the folder just opened a moment after it showed, so a
  // folder chosen in that moment took the focus with it as the chooser closed, and the page had none.
  it("gives the focus back to Browse when a folder is chosen the moment it shows", async () => {
    const { dialog } = await browse(`${HOME}\\Projects\\web app`);
    const listed = await within(dialog).findByRole("button", { name: "web app Git project" });
    await waitFor(() => expect(document.activeElement).toBe(listed));
    // Told of a change before the browser does anything else, so nothing the page still had to do has been done.
    const chosen = new Promise<void>((resolve) => {
      const observer = new MutationObserver(() => {
        const choose = within(dialog).queryByRole("button", { name: "Choose “web app”" });
        if (choose === null) return;
        observer.disconnect(); choose.click(); resolve();
      });
      observer.observe(dialog, { subtree: true, childList: true, characterData: true });
    });
    listed.click();
    await chosen;
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Browse…" }));
  });

  it("opens beside the folder already in the field, standing on it, and goes up and to another drive", async () => {
    const { dialog, asked } = await browse(`${HOME}\\Projects\\WEB app`);
    const own = await within(dialog).findByRole("button", { name: "web app Git project" });
    await waitFor(() => expect(document.activeElement).toBe(own));
    const up = within(dialog).getByRole("button", { name: "Up one folder" });
    // Up stays under the finger, or the key, until there is no folder above.
    up.focus();
    for (const [name, inside] of [["Projects", HOME], ["me", "C:\\Users"], ["Users", "C:\\"]] as const) {
      fireEvent.click(up);
      await waitFor(() => expect(path(dialog).value).toBe(inside));
      // The folder just left is the one Tab goes back to.
      expect(within(dialog).getByRole("button", { name }).tabIndex).toBe(0);
      expect(document.activeElement).toBe(up);
    }
    expect(up.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(up);
    expect(within(dialog).getByRole("button", { name: "Choose “C:”" })).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "D:" }));
    await waitFor(() => expect(folders(dialog)).toEqual(["Backups"]));
    expect(path(dialog).value).toBe("D:\\");
    expect(asked.slice(0, 2)).toEqual([{ near: `${HOME}\\Projects\\WEB app` }, { path: HOME, near: `${HOME}\\Projects` }]);
  });

  it("acts once on a double click and on a held Enter, wherever the second click or the repeat lands", async () => {
    const { dialog, asked } = await browse();
    fireEvent.click(await within(dialog).findByRole("button", { name: "Projects" }), { detail: 1 });
    const project = await within(dialog).findByRole("button", { name: "web app Git project" });
    fireEvent.click(project, { detail: 2 });
    fireEvent.click(within(dialog).getByRole("button", { name: "Choose “Projects”" }), { detail: 2 });
    // A key's repeat is stopped before the browser makes a click of it; the first press is not.
    for (const button of [project, within(dialog).getByRole("button", { name: "Choose “Projects”" }), screen.getByText("Browse…")]) {
      expect(fireEvent.keyDown(button, { key: "Enter", repeat: true }), button.textContent ?? "").toBe(false);
      expect(fireEvent.keyDown(button, { key: "Enter" }), button.textContent ?? "").toBe(true);
    }
    expect(asked).toEqual([{ near: "" }, { path: `${HOME}\\Projects` }]);
    expect(path(dialog).value).toBe(`${HOME}\\Projects`);
    fireEvent.click(project, { detail: 1 });
    await within(dialog).findByRole("button", { name: "Choose “web app”" });
  });

  it("says why the first folder did not open, and goes on from Home or a drive", async () => {
    const { dialog } = await browse("H:\\me\\app", (request) => request.path === undefined ? json({ statusCode: 504, error: "REQUEST_FAILED", message: "FOLDER_NO_ANSWER: The drive did not answer." }, 504) : answer(request));
    expect((await within(dialog).findByRole("alert")).textContent).toBe("The drive did not answer.");
    fireEvent.click(await within(dialog).findByRole("button", { name: "D:" }));
    await waitFor(() => expect(folders(dialog)).toEqual(["Backups"]));
    expect(within(dialog).queryByRole("alert")).toBeNull();
    expect(path(dialog).value).toBe("D:\\");
  });

  it("shows the folders while the drives are still being named", async () => {
    let name: (value: unknown) => void = () => undefined;
    const { dialog } = await browse("", answer, new Promise((resolve) => { name = resolve; }));
    await within(dialog).findByRole("button", { name: "Projects" });
    expect(within(dialog).queryByRole("button", { name: "D:" })).toBeNull();
    name({ places: PLACES });
    await within(dialog).findByRole("button", { name: "D:" });
  });

  it("does not pass off a folder it had no time to check as no Git project", async () => {
    const { dialog } = await browse("", () => ({ path: "N:\\repos", parent: "N:\\", omitted: 0, folders: ([["a", true], ["b", false], ["c", null], ["d", null]] as const).map(([name, project]) => ({ name, path: `N:\\repos\\${name}`, project })) }));
    await within(dialog).findByRole("button", { name: "a Git project" });
    expect(within(dialog).getByRole("button", { name: "b" })).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "c Git not checked" })).toBeTruthy();
    expect(within(dialog).getByRole("status").textContent).toBe("In “repos”: 4 folders · 1 Git project · 2 not checked for Git");
  });

  it("keeps the space a listed folder's name ends in, and trims only what is typed", async () => {
    const own = "/home/me/plain ";
    const { dialog, asked } = await browse("", (request) => request.path === undefined || request.path === "/home/me" ? { path: "/home/me", parent: "/home", omitted: 0, folders: [{ name: "plain ", path: own, project: true }] } : { path: own, parent: "/home/me", omitted: 0, folders: [] });
    fireEvent.click(await within(dialog).findByRole("button", { name: /^plain/u }));
    await waitFor(() => expect(within(dialog).getByRole("status").textContent).toContain("no folders"));
    expect(asked.at(-1)).toEqual({ path: own });
    fireEvent.click(within(dialog).getByRole("button", { name: /^Choose “plain/u }));
    // The separator keeps the space through the trims of the field it goes to.
    expect(field().value).toBe(`${own}/`);
    fireEvent.click(screen.getByRole("button", { name: "Browse…" }));
    const again = await screen.findByRole("dialog", { name: "Choose the project folder" });
    fireEvent.change(path(again), { target: { value: "  /home/me  " } });
    fireEvent.submit(path(again));
    await waitFor(() => expect(asked.at(-1)).toEqual({ path: "/home/me" }));
  });

  it("takes a pasted path: Enter opens it, and Choose takes it once it is known to be there", async () => {
    const { dialog } = await browse();
    await within(dialog).findByRole("button", { name: "Projects" });
    fireEvent.change(path(dialog), { target: { value: `${HOME}\\Projcts` } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Choose “Projcts”" }));
    expect((await within(dialog).findByRole("alert")).textContent).toBe("There is no folder at this path.");
    // The list, and its line, still say which folder they are of.
    expect(folders(dialog)).toEqual(["Documents", "Projects"]);
    expect(within(dialog).getByRole("status").textContent).toBe("In “me”: 2 folders");
    expect(field().value).toBe("");
    fireEvent.change(path(dialog), { target: { value: `${HOME}\\Projects` } });
    fireEvent.submit(path(dialog));
    await waitFor(() => expect(folders(dialog)).toEqual(["notes", "web app"]));
    expect(within(dialog).queryByRole("alert")).toBeNull();
    // As Windows' "Copy as path" gives it, in quotes.
    fireEvent.change(path(dialog), { target: { value: `"${HOME}\\Projects\\notes"` } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Choose “notes”" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(field().value).toBe(`${HOME}\\Projects\\notes`);
  });

  it("works from the keyboard: arrows in the list, the focus follows into a folder, Tab stays inside, Escape gives it back to Browse", async () => {
    const { dialog } = await browse("D:\\old project");
    fireEvent.click(await within(dialog).findByRole("button", { name: "Home" }));
    const documents = await within(dialog).findByRole("button", { name: "Documents" });
    documents.focus();
    const press = (key: string, shiftKey = false): Element | null => { fireEvent.keyDown(document.activeElement ?? document.body, { key, shiftKey }); return document.activeElement; };
    const projects = within(dialog).getByRole("button", { name: "Projects" });
    expect([press("ArrowDown"), press("ArrowDown"), press("Home"), press("ArrowUp"), press("End")]).toEqual([projects, projects, documents, documents, projects]);
    // The folders are one stop: past them is Choose, and round from Cancel the field.
    expect(press("Tab")).toBe(within(dialog).getByRole("button", { name: "Choose “me”" }));
    expect(press("Tab")).toBe(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(press("Tab")).toBe(path(dialog));
    expect(press("Tab", true)).toBe(within(dialog).getByRole("button", { name: "Cancel" }));
    fireEvent.click(projects);
    const notes = await within(dialog).findByRole("button", { name: "notes" });
    await waitFor(() => expect(document.activeElement).toBe(notes));
    // A folder with none inside: the next step is to choose it.
    fireEvent.click(notes);
    await waitFor(() => expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "Choose “notes”" })));
    expect(within(dialog).getByRole("status").textContent).toBe("In “notes”: no folders");
    press("Escape");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Browse…" }));
    expect(field().value).toBe("D:\\old project");
  });

  it("says a folder is opening while a drive wakes, and shows only the last one asked for", async () => {
    let wake: (value: unknown) => void = () => undefined;
    const { dialog } = await browse("", (request) => request.path === "D:\\" ? new Promise((resolve) => { wake = resolve; }) : request.path === "C:\\" ? { ...listing("C:\\"), omitted: 120 } : answer(request));
    fireEvent.click(await within(dialog).findByRole("button", { name: "D:" }));
    await waitFor(() => expect(within(dialog).getByRole("status").textContent).toBe("Opening…"));
    fireEvent.click(within(dialog).getByRole("button", { name: "C:" }));
    await waitFor(() => expect(within(dialog).getByRole("status").textContent).toBe("In “C:”: 1 folder · 120 more not listed: paste the path to open one"));
    wake(listing("D:\\"));
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    expect(folders(dialog)).toEqual(["Users"]);
    expect(path(dialog).value).toBe("C:\\");
  });

  it("says what to do when the server cannot list folders at all, with what it said", async () => {
    const { dialog } = await browse("", () => json({ message: "HTTP_SECRET_EGRESS_BLOCKED" }, 500));
    expect((await within(dialog).findByRole("alert")).textContent).toBe("The folders could not be read; close this and paste the path under Project instead · HTTP_SECRET_EGRESS_BLOCKED (RUN_API_500)");
    expect((within(dialog).getByRole("button", { name: "Choose this folder" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

it.each([true, false])("chooses a checked folder only while its path is current (edited: %s)", async edited => {
  let release: (value: unknown) => void = () => undefined;
  const held = new Promise(resolve => { release = resolve; });
  const { dialog, asked } = await browse("", request => request.path === "/typed" ? held : answer(request));
  await within(dialog).findByRole("button", { name: "Projects" });
  fireEvent.change(path(dialog), { target: { value: "/typed" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "Choose “typed”" }));
  await waitFor(() => expect(asked.at(-1)).toEqual({ path: "/typed" }));
  const projects = HOME + "\\Projects";
  const editedPath = projects + "\\notes";
  if (edited) fireEvent.change(path(dialog), { target: { value: editedPath } });
  release(listing(projects));
  if (edited) {
    await waitFor(() => expect(folders(dialog)).toEqual(["notes", "web app"]));
    expect(screen.getByRole("dialog")).toBe(dialog);
    expect(field().value).toBe("");
    expect(path(dialog).value).toBe(editedPath);
    fireEvent.click(within(dialog).getByRole("button", { name: "Choose “notes”" }));
  }
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(field().value).toBe(edited ? editedPath : projects);
  expect(asked.filter(request => request.path === "/typed")).toHaveLength(1);
});
