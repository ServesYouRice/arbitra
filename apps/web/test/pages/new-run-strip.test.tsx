// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../../src/app/App.js";
import { getIn } from "../../src/pages/new-run/draft.js";
import { address, stubBrowser, stubControlPlane, visit } from "../support.js";

/**
 * New run's section strip, the Readiness words that link up to their section, and the folder table's filter and
 * read-all / leave-out-all, apart from the page's own suite (new-run.test.tsx).
 */
const scrolled: Element[] = [];
beforeEach(() => {
  // jsdom lays nothing out, so it has no scrollIntoView; the jump's scroll is recorded instead.
  Element.prototype.scrollIntoView = function scrollIntoView(this: Element) { scrolled.push(this); };
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); visit(""); localStorage.clear(); scrolled.length = 0; Reflect.deleteProperty(Element.prototype, "scrollIntoView"); });

const BASE_ROUTES = { "GET /configurations": [], "GET /repositories/selected": { repository: "/work/fixture" }, "GET /workflows": { graphs: [], templates: [] } };
const FILES = [
  { path: "mobile/lib/app.dart", lines: 400, test: false, leftOut: false }, { path: "mobile/lib/db.g.dart", lines: 200, test: false, leftOut: false },
  { path: "server/main.go", lines: 300, test: false, leftOut: false }, { path: "server/main_test.go", lines: 100, test: true, leftOut: false },
];
const ready = (files: readonly { readonly path: string; readonly lines: number; readonly test: boolean; readonly leftOut: boolean }[]) => ({
  valid: true, ready: true, mode: "audit", preset: "audit-two-finders", modelBacked: true, diagnostics: [], repository: "/work/fixture", estimateError: null,
  estimate: { estimate: { files: files.length, lines: files.reduce((total, { lines }) => total + lines, 0), nodes: 7, auditors: 2, providerCalls: null, costUsd: null, currency: null, basis: "configured_models_cost_unknown_without_pricing_and_outputs" },
    read: { complete: true, files }, suggestedLeaveOut: [], gate: "clear" } });
/** Ten folders of one file each: a table long enough for the filter. */
const PACKAGES = Array.from({ length: 10 }, (_, index) => ({ path: `pkg${index}/src/index.ts`, lines: 200 - index, test: false, leftOut: false }));
const AFTER_CHECK = { timeout: 3_000 };
/** The full form: New run itself opens on Just go, which leads here when a choice is changed. */
const FORM = "?page=new-run&from=template:subscription-audit";
type Body = { config: Record<string, unknown>; repository?: string };

const project = (path: string) => fireEvent.change(screen.getByRole("combobox", { name: "project folder" }), { target: { value: path } });
const strip = () => screen.getByRole("navigation", { name: "sections" });
const stripLinks = () => within(strip()).getAllByRole("link").map((link) => [link.textContent, link.getAttribute("href")]);
const leftOutPaths = () => (screen.getByRole("textbox", { name: "left out paths" }) as HTMLTextAreaElement).value;
const folderRows = () => within(screen.getByRole("table", { name: "folders" })).getAllByRole("row").slice(1).map((row) => row.querySelectorAll("td")[1]?.textContent);

describe("New run's section strip", () => {
  it("names the sections a model-backed Audit shows, each a jump to its own, and what the project reads once it is read", async () => {
    stubBrowser();
    stubControlPlane({ ...BASE_ROUTES, "POST /preflight": ready(FILES) });
    visit(FORM);
    render(<App />);
    await screen.findByRole("radio", { name: "Deep" });
    expect(stripLinks()).toEqual([["1 Project", "#project"], ["2 How thorough", "#thorough"], ["3 Steps", "#steps"], ["4 What to read", "#read"], ["5 Plan", "#plan-scope"], ["This computer", "#computer"], ["Start", "#start"]]);
    // Each jump has a section, numbered as the strip numbers it.
    expect(["project", "thorough", "steps", "read", "plan-scope"].map((id) => document.getElementById(id)?.querySelector("h2")?.textContent)).toEqual(["1 · Project", "2 · How thorough", "3 · Steps", "4 · What to read", "5 · What goes into the plan"]);
    expect(document.getElementById("computer")).not.toBeNull();
    expect(document.getElementById("start")?.getAttribute("aria-label")).toBe("start");
    // Nothing is said of the project before it is read.
    expect(strip().querySelector(".section-strip__summary")).toBeNull();
    project("/work/fixture");
    await screen.findByText("Ready to start.", {}, AFTER_CHECK);
    // As the project's own line counts it (the tests left out), with the tokens the chosen depth's card gives.
    expect(strip().querySelector(".section-strip__summary")?.textContent).toBe("3 source files · 900 lines · ≈ 1.1M–1.3M tokens");
    fireEvent.click(screen.getByRole("checkbox", { name: "read mobile" }));
    expect(strip().querySelector(".section-strip__summary")?.textContent).toBe("1 source file · 300 lines · ≈ 360K–420K tokens");
    // A depth no run has measured gives no tokens, as its card says.
    fireEvent.click(screen.getByRole("radio", { name: "Balanced" }));
    expect(strip().querySelector(".section-strip__summary")?.textContent).toBe("1 source file · 300 lines");
  });

  it("follows the sections each kind of run shows", async () => {
    stubBrowser();
    stubControlPlane(BASE_ROUTES);
    for (const [from, links, heading] of [
      ["template:scripted-audit", ["1 Project", "2 How thorough", "3 What to read", "This computer", "Start"], "3 · What to read"],
      ["template:subscription-feature-interactive", ["1 Project", "2 What to plan", "3 What to read", "This computer", "Start"], "2 · What to plan"],
      ["template:subscription-testing-plan", ["1 Project", "2 What to test", "3 What to read", "This computer", "Start"], "2 · What to test"],
    ] as const) {
      visit(`?page=new-run&from=${from}`);
      render(<App />);
      await waitFor(() => expect(within(strip()).getAllByRole("link").map(({ textContent }) => textContent)).toEqual(links));
      expect(screen.getByRole("heading", { level: 2, name: heading })).toBeTruthy();
      // Every jump lands on a section the page shows, and every numbered section is in the strip.
      for (const link of within(strip()).getAllByRole("link")) expect(document.getElementById(link.getAttribute("href")?.slice(1) ?? "")).not.toBeNull();
      expect(document.querySelectorAll(".form-section h2").length).toBe(links.length - 1);
      expect(document.getElementById("steps")).toBeNull();
      cleanup();
    }
  });

  it("jumps to a section and gives it the focus, without a step in the history that would ask to discard an edited lineup", async () => {
    stubBrowser();
    stubControlPlane(BASE_ROUTES);
    visit(FORM);
    render(<App />);
    // An edit makes the page guarded.
    fireEvent.click(await screen.findByRole("radio", { name: "Balanced" }));
    const before = window.location.href;
    const steps = within(strip()).getByRole("link", { name: "3 Steps" });
    expect(fireEvent.click(steps)).toBe(false);
    const target = document.getElementById("steps");
    expect(scrolled).toEqual([target]);
    expect(document.activeElement).toBe(target);
    expect(window.location.href).toBe(before);
    expect(address().get("page")).toBe("new-run");
    expect(screen.queryByRole("alertdialog")).toBeNull();
    fireEvent.click(within(strip()).getByRole("link", { name: "Start" }));
    expect(document.activeElement).toBe(screen.getByRole("region", { name: "start" }));
  });
});

describe("Readiness, linked up to the section that says why", () => {
  it("links everything left out to What to read, and the values to fill in to where they are listed", async () => {
    stubBrowser();
    stubControlPlane({ ...BASE_ROUTES, "POST /preflight": ready(FILES) });
    visit(FORM);
    render(<App />);
    await screen.findByRole("radio", { name: "Deep" });
    project("/work/fixture");
    await screen.findByText("Ready to start.", {}, AFTER_CHECK);
    fireEvent.click(screen.getByRole("button", { name: "Leave out all" }));
    const result = screen.getByRole("region", { name: "check result" });
    const link = within(result).getByRole("link", { name: "everything is left out" });
    expect([link.closest("p")?.textContent, link.getAttribute("href")]).toEqual(["Not ready: everything is left out.", "#read"]);
    fireEvent.click(link);
    expect(document.activeElement).toBe(document.getElementById("read"));

    cleanup();
    stubControlPlane({ ...BASE_ROUTES, "POST /preflight": { ...ready(FILES), ready: false } });
    visit("?page=new-run&from=template:audit-mixed-providers");
    render(<App />);
    await screen.findByRole("list", { name: "placeholders to fill in" });
    project("/work/fixture");
    const fill = await within(await screen.findByRole("region", { name: "check result" }, AFTER_CHECK)).findByRole("link", { name: "6 values still to fill in" }, AFTER_CHECK);
    expect([fill.closest("p")?.textContent, fill.getAttribute("href")]).toEqual(["Not ready: 6 values still to fill in.", "#thorough"]);
    expect(within(document.getElementById("thorough") as HTMLElement).getByRole("list", { name: "placeholders to fill in" })).toBeTruthy();
  });
});

describe("the folder table's filter, and read all or leave out all", () => {
  it("reads or leaves out every folder at once, and offers no filter for a short table", async () => {
    stubBrowser();
    stubControlPlane({ ...BASE_ROUTES, "POST /preflight": ready(FILES) });
    visit(FORM);
    render(<App />);
    await screen.findByRole("radio", { name: "Deep" });
    project("/work/fixture");
    await screen.findByRole("table", { name: "folders" }, AFTER_CHECK);
    expect(screen.queryByRole("searchbox", { name: "Find folder" })).toBeNull();
    const readAll = screen.getByRole("button", { name: "Read all" }) as HTMLButtonElement;
    const leaveAll = screen.getByRole("button", { name: "Leave out all" }) as HTMLButtonElement;
    // Every folder is read already; the test left out inside one is the tests' own tick, not the folder's.
    expect([readAll.disabled, leaveAll.disabled]).toEqual([true, false]);
    fireEvent.click(leaveAll);
    expect(leftOutPaths()).toBe("server/main_test.go\nmobile\nserver");
    expect([readAll.disabled, leaveAll.disabled]).toEqual([false, true]);
    fireEvent.click(readAll);
    expect(leftOutPaths()).toBe("server/main_test.go");
    expect((screen.getByRole("checkbox", { name: "audit the tests" }) as HTMLInputElement).checked).toBe(false);
  });

  it("finds folders in a long table, and acts on the rows it shows, saying so", async () => {
    stubBrowser();
    const calls = stubControlPlane({ ...BASE_ROUTES, "POST /preflight": ready(PACKAGES) });
    visit(FORM);
    render(<App />);
    await screen.findByRole("radio", { name: "Deep" });
    project("/work/fixture");
    await screen.findByRole("table", { name: "folders" }, AFTER_CHECK);
    expect(folderRows()).toHaveLength(10);
    const find = screen.getByRole("searchbox", { name: "Find folder" });
    fireEvent.change(find, { target: { value: " PKG1 " } });
    expect(folderRows()).toEqual(["pkg1"]);
    fireEvent.click(screen.getByRole("button", { name: "Leave out the 1 shown" }));
    expect(leftOutPaths()).toBe("pkg1");
    expect((screen.getByRole("button", { name: "Leave out the 1 shown" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(find, { target: { value: "nothing like it" } });
    expect(screen.getByText(/^No folder holds/u).textContent).toBe("No folder holds “nothing like it”.");
    expect(folderRows()).toEqual([]);
    fireEvent.change(find, { target: { value: "" } });
    expect(folderRows()).toHaveLength(10);
    fireEvent.click(screen.getByRole("button", { name: "Read all" }));
    expect(leftOutPaths()).toBe("");
    // Counted on the page: the project is not read again for it.
    await new Promise((resolve) => { setTimeout(resolve, 900); });
    expect(calls.filter((call) => call === "POST /preflight")).toHaveLength(1);
  });

  it("finds folders of a project over the file limit, leaves out those shown, and reads the project again", async () => {
    stubBrowser();
    const bodies: Body[] = [];
    const folders = [...["app", "lib", "docs", "tools", "web", "api", "vendor-a", "vendor-b", "scripts"].map((path, index) => ({ path, files: 300 - index })), { path: "", files: 4 }];
    const over = { ...ready(FILES), ready: false, estimate: null, estimateError: "REPOSITORY_FILE_LIMIT_EXCEEDED:1000", folders: { complete: true, folders } };
    stubControlPlane({ ...BASE_ROUTES, "POST /preflight": ({ body }: { body: Body }) => { bodies.push(body); return over; } });
    visit(FORM);
    render(<App />);
    await screen.findByRole("radio", { name: "Deep" });
    project("/work/fixture");
    await screen.findByRole("table", { name: "folders" }, AFTER_CHECK);
    expect(folderRows()).toHaveLength(10);
    fireEvent.change(screen.getByRole("searchbox", { name: "Find folder" }), { target: { value: "vendor" } });
    expect(folderRows()).toEqual(["vendor-a", "vendor-b"]);
    fireEvent.click(screen.getByRole("button", { name: "Leave out the 2 shown" }));
    await waitFor(() => expect(getIn(bodies.at(-1)?.config ?? {}, ["scope", "exclude"])).toEqual(["vendor-a", "vendor-b"]), AFTER_CHECK);
    // The files at the top have no tick: shown, they are not among those the buttons change.
    fireEvent.change(screen.getByRole("searchbox", { name: "Find folder" }), { target: { value: "top" } });
    expect(folderRows()).toEqual(["files at the top"]);
    expect(["Read the 0 shown", "Leave out the 0 shown"].map((name) => (screen.getByRole("button", { name }) as HTMLButtonElement).disabled)).toEqual([true, true]);
  });
});
