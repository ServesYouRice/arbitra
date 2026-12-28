// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../../src/app/App.js";
import { ISSUES_NEW } from "../../src/pages/run/SendReport.js";
import { pressable, stubBrowser, stubControlPlane, visit } from "../support.js";
import { artifactRoutes, finishedProgress, metrics, overview, resource } from "./fixtures.js";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); visit(""); localStorage.clear(); });

const REPORT = "arbitra problem report\nbuild 0.3.1, single-file app\nmachine win32 x64 · node v22.23.2\n\nrun: audit · deep depth · COMPLETED";
const reportRoute = { "GET /diagnostics/runs/run-1/summary": () => new Response(REPORT, { status: 200, headers: { "content-type": "text/plain" } }) };
const finished = { "GET /runs/run-1": resource(), "GET /runs/run-1/overview": overview(), "GET /runs/run-1/metrics": metrics(), ...artifactRoutes("run-1"), ...reportRoute };

/** Every way a page can leave: a new tab, and a link. */
function stubLeaving() {
  const open = vi.fn(() => null);
  vi.stubGlobal("open", open);
  return open;
}

describe("reporting a problem", () => {
  it("shows a short text to edit and copy beside a link to an empty issue, and puts none of it in an address", async () => {
    stubBrowser();
    const open = stubLeaving();
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal("navigator", Object.assign(Object.create(window.navigator) as Navigator, { clipboard: { writeText } }));
    stubControlPlane({ ...finished, "GET /handoff/runs/run-1": { saved: [] } });
    visit("?run=run-1");
    render(<App />);
    const ran = await screen.findByRole("region", { name: "How it ran" });
    const button = within(ran).getByRole("button", { name: "Report a problem" });
    expect(button.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(button);
    const panel = await within(ran).findByRole("group", { name: "problem report" });
    const text = await within(panel).findByRole("textbox", { name: "report text" }) as HTMLTextAreaElement;
    expect(text.value).toBe(REPORT);
    expect(within(panel).getByText(/^Nothing has left this computer\./u)).toBeTruthy();
    expect(within(panel).getByText(/^GitHub gets the text when you paste it there, before you submit\./u)).toBeTruthy();
    fireEvent.change(text, { target: { value: "only this" } });
    fireEvent.click(within(panel).getByRole("button", { name: "Copy the text" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("only this"));
    const link = within(panel).getByRole("link", { name: "Open an empty issue on GitHub" }) as HTMLAnchorElement;
    expect(link.getAttribute("href")).toBe(ISSUES_NEW);
    expect(new URL(link.href).search).toBe("");
    expect(link.rel).toContain("noopener");
    // Closed again: nothing was opened or kept.
    fireEvent.click(button);
    expect(within(ran).queryByRole("group", { name: "problem report" })).toBeNull();
    expect(open).not.toHaveBeenCalled();
    expect(localStorage.getItem("arbitra.send-reports")).toBeNull();
  });

  it("says so when the clipboard refuses, and keeps the text to copy by hand", async () => {
    stubBrowser();
    vi.stubGlobal("navigator", Object.assign(Object.create(window.navigator) as Navigator, { clipboard: { writeText: async () => { throw new Error("denied"); } } }));
    stubControlPlane({ ...finished, "GET /handoff/runs/run-1": { saved: [] } });
    visit("?run=run-1");
    render(<App />);
    const ran = await screen.findByRole("region", { name: "How it ran" });
    fireEvent.click(within(ran).getByRole("button", { name: "Report a problem" }));
    fireEvent.click(await within(ran).findByRole("button", { name: "Copy the text" }));
    expect(await within(ran).findByRole("button", { name: "Could not copy" })).toBeTruthy();
    expect((within(ran).getByRole("textbox", { name: "report text" }) as HTMLTextAreaElement).value).toBe(REPORT);
  });

  it("saves a plan without opening or reading anything to share, even where an earlier version's agreement is kept", async () => {
    localStorage.setItem("arbitra.send-reports", "on");
    stubBrowser();
    const open = stubLeaving();
    const saved: { directory: string; relative: string; savedAt: string }[] = [];
    const calls = stubControlPlane({ ...finished,
      "GET /handoff/runs/run-1": () => ({ saved }),
      "POST /handoff/runs/run-1": () => { saved.push({ directory: "/work/fixture/.arbitra/plans/2026-10-25-run1", relative: ".arbitra/plans/2026-10-25-run1", savedAt: "2026-10-25T09:30:00.000Z" }); return { directory: saved[0]?.directory, files: ["README.md"] }; } });
    visit("?run=run-1");
    render(<App />);
    const plan = await screen.findByRole("region", { name: "Draft plan · 1 task for 1 issue" });
    expect(within(plan).queryByRole("checkbox")).toBeNull();
    fireEvent.click(await pressable(plan, "Save the plan into the project"));
    expect(await within(plan).findByText("Saved in the project")).toBeTruthy();
    expect(open).not.toHaveBeenCalled();
    expect(calls.filter((call) => call.includes("/diagnostics/"))).toEqual([]);
    expect(localStorage.getItem("arbitra.send-reports")).toBeNull();
  });

  it("is offered on a failed run beside what failed", async () => {
    stubBrowser();
    stubControlPlane({ "GET /runs/run-1": resource({ state: "FAILED", resumable: true }), "GET /runs/run-1/overview": overview({ state: "FAILED", reason: "MODEL_OUTPUT_INVALID", gate: null }), "GET /runs/run-1/progress": finishedProgress({ state: "FAILED" }), ...artifactRoutes("run-1", {}) });
    visit("?run=run-1");
    render(<App />);
    const failed = await screen.findByRole("region", { name: "The run failed" });
    expect(within(failed).getByRole("button", { name: "Report a problem" })).toBeTruthy();
    expect(within(failed).getByRole("button", { name: "Copy a report to send" })).toBeTruthy();
  });
});

it.each([200, 503])("shares an outstanding problem report across openings (HTTP %i)", async (status) => {
  stubBrowser();
  let resolve: (response: Response) => void = () => { throw new Error("Missing request"); };
  const pending = new Promise<Response>((done) => { resolve = done; });
  let calls = 0;
  stubControlPlane({ ...finished, "GET /handoff/runs/run-1": { saved: [] },
    "GET /diagnostics/runs/run-1/summary": () => ++calls === 1 ? pending : new Response(REPORT) });
  visit("?run=run-1");
  render(<App />);
  const button = await screen.findByRole("button", { name: "Report a problem" });
  expect(calls).toBe(0);
  fireEvent.click(button);
  fireEvent.click(button);
  fireEvent.click(button);
  expect(calls).toBe(1);
  const copy = () => screen.queryByRole("button", { name: "Copy the text" });
  expect(copy()).toBeNull();
  resolve(new Response(REPORT, { status }));
  if (status === 503) {
    await screen.findByText(/The text could not be read/u);
    expect(copy()).toBeNull();
    fireEvent.click(button);
    fireEvent.click(button);
    expect(calls).toBe(2);
  }
  const input = await screen.findByRole("textbox", { name: "report text" });
  expect(copy()).toBeTruthy();
  expect(screen.queryByText(/The text could not be read/u)).toBeNull();
  fireEvent.change(input, { target: { value: "edited" } });
  fireEvent.click(button);
  fireEvent.click(button);
  expect(screen.getByRole("textbox", { name: "report text" })).toHaveProperty("value", "edited");
  expect(calls).toBe(status === 503 ? 2 : 1);
});
