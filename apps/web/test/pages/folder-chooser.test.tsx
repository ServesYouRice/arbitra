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
function answer({ path, near }: FolderRequest): FolderListing | Response {
  if (path !== undefined) return listing(path.replaceAll("\"", ""));
  return { ...listing(near === undefined || near === "" ? HOME : above(near)) as FolderListing, places: PLACES };
}

const field = () => screen.getByRole("combobox", { name: "project folder" }) as HTMLInputElement;
const path = (dialog: HTMLElement) => within(dialog).getByRole("textbox", { name: "folder path" }) as HTMLInputElement;
const folders = (dialog: HTMLElement) => [...dialog.querySelectorAll(".chooser__name")].map(({ textContent }) => textContent);
async function browse(typed = "", reply: (request: FolderRequest) => unknown = answer): Promise<{ readonly dialog: HTMLElement; readonly asked: FolderRequest[] }> {
  const asked: FolderRequest[] = [];
  stubBrowser();
  stubControlPlane({ "GET /configurations": [], "GET /workflows": { graphs: [], templates: [] }, "POST /repositories/folders": ({ body }: { body: FolderRequest }) => { asked.push(body); return reply(body); } });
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

  it("opens beside the folder already in the field, standing on it, and goes up and to another drive", async () => {
    const { dialog } = await browse(`${HOME}\\Projects\\web app`);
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
