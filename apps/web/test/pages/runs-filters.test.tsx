// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../../src/app/App.js";
import { json, stubBrowser, stubControlPlane, visit } from "../support.js";
import { listItem } from "./fixtures.js";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); visit(""); });

const RUNS = [
  listItem({ runId: "run-aaaaaaaa-1", state: "BLOCKED", mode: "feature", workflowId: "feature-simple", executor: "models", gate: null, pendingDecisions: 1, repository: "/work/veritra" }),
  listItem({ runId: "run-bbbbbbbb-2", state: "FAILED", reason: "PROVIDER_TIMEOUT", gate: null, executor: "models", repository: "/work/veritra" }),
  listItem({ runId: "run-cccccccc-3", state: "COMPLETED", executor: "models", repository: "/work/ledger", confirmedIssues: 256, elapsedMs: 6_300_000 }),
  listItem({ runId: "run-dddddddd-4", state: "SUSPENDED_RATE_LIMIT", gate: null, executor: "models", repository: "/work/ledger" }),
  listItem({ runId: "run-eeeeeeee-5", state: "VERIFYING", gate: null, live: false, mode: "testing", workflowId: "testing-plan", executor: "models", repository: "/work/ledger" }),
  listItem({ runId: "run-ffffffff-6", repository: "/work/fixture" }),
];
const rowIds = (): readonly string[] => within(screen.getByRole("table", { name: "runs" })).getAllByRole("row").slice(1).map((row) => within(row).getAllByRole("cell")[0]?.textContent ?? "");
const matchCount = (): string | null => screen.queryByText(/^\d+ of \d+ match$/u)?.textContent ?? null;

describe("the run list's filters", () => {
  it("finds runs by project or run, and narrows them by mode, status and whether models ran them", async () => {
    stubBrowser();
    stubControlPlane({ "GET /repositories/selected": { repository: "/work/fixture" }, "GET /runs": RUNS });
    render(<App />);
    await screen.findByRole("table", { name: "runs" });
    const filters = screen.getByRole("search", { name: "filter runs" });
    expect(rowIds()).toHaveLength(6);
    expect(matchCount()).toBeNull();
    fireEvent.change(within(filters).getByRole("searchbox", { name: "Find" }), { target: { value: "LEDGER" } });
    expect(rowIds()).toEqual(["cccccccc", "dddddddd", "eeeeeeee"]);
    expect(matchCount()).toBe("3 of 6 match");
    fireEvent.change(within(filters).getByRole("searchbox", { name: "Find" }), { target: { value: "bbbbbbbb" } });
    expect(rowIds()).toEqual(["bbbbbbbb"]);
    fireEvent.click(within(filters).getByRole("button", { name: "Clear" }));
    expect(rowIds()).toHaveLength(6);
    expect((within(filters).getByRole("searchbox", { name: "Find" }) as HTMLInputElement).value).toBe("");

    const mode = within(filters).getByRole("combobox", { name: "Mode" });
    expect(within(mode).getAllByRole("option").map((option) => option.textContent)).toEqual(["all", "Audit", "Feature", "Testing"]);
    fireEvent.change(mode, { target: { value: "testing" } });
    expect(rowIds()).toEqual(["eeeeeeee"]);
    fireEvent.change(mode, { target: { value: "" } });

    // The status words are the state chips' words; a run paused for usage is paused, and any working state is running.
    const status = within(filters).getByRole("combobox", { name: "Status" });
    expect(within(status).getAllByRole("option").map((option) => option.textContent)).toEqual(["all", "running", "needs you", "paused", "done", "failed", "cancelled"]);
    for (const [value, ids] of [["paused", ["dddddddd"]], ["running", ["eeeeeeee"]], ["done", ["cccccccc", "ffffffff"]], ["failed", ["bbbbbbbb"]]] as const) {
      fireEvent.change(status, { target: { value } });
      expect(rowIds(), value).toEqual(ids);
    }
    fireEvent.change(status, { target: { value: "cancelled" } });
    expect(screen.queryByRole("table", { name: "runs" })).toBeNull();
    expect(screen.getByText("No run matches.").dataset.state).toBe("unexamined");
    fireEvent.change(status, { target: { value: "" } });

    fireEvent.click(within(filters).getByRole("checkbox", { name: "Hide scripted runs" }));
    expect(rowIds()).toEqual(["aaaaaaaa", "bbbbbbbb", "cccccccc", "dddddddd", "eeeeeeee"]);
    expect(matchCount()).toBe("5 of 6 match");
  });

  it("puts the way to a waiting run beside the count, which keeps its words", async () => {
    stubBrowser();
    stubControlPlane({ "GET /repositories/selected": { repository: "/work/fixture" }, "GET /runs": RUNS });
    render(<App />);
    await screen.findByRole("table", { name: "runs" });
    const count = screen.getByText("1 run is waiting for your decision.");
    expect(count.getAttribute("role")).toBe("status");
    const open = within(count.parentElement as HTMLElement).getByRole("link", { name: "Open it" });
    expect(count.contains(open)).toBe(false);
    expect(open.getAttribute("href")).toBe("/?run=run-aaaaaaaa-1");
  });

  it("shows several waiting runs with one click, through the status filter", async () => {
    stubBrowser();
    stubControlPlane({ "GET /repositories/selected": { repository: "/work/fixture" }, "GET /runs": [...RUNS, listItem({ runId: "run-gggggggg-7", state: "BLOCKED", gate: null, pendingDecisions: 2 })] });
    render(<App />);
    await screen.findByRole("table", { name: "runs" });
    const count = screen.getByText("2 runs are waiting for your decision.");
    fireEvent.click(within(count.parentElement as HTMLElement).getByRole("button", { name: "Show waiting runs" }));
    expect(rowIds()).toEqual(["aaaaaaaa", "gggggggg"]);
    expect((screen.getByRole("combobox", { name: "Status" }) as HTMLSelectElement).value).toBe("needs you");
    expect(screen.queryByRole("button", { name: "Show waiting runs" })).toBeNull();
  });

  it("has no filters for a single run", async () => {
    stubBrowser();
    stubControlPlane({ "GET /repositories/selected": { repository: "/work/fixture" }, "GET /runs": [listItem()] });
    render(<App />);
    await screen.findByRole("table", { name: "runs" });
    expect(screen.queryByRole("search", { name: "filter runs" })).toBeNull();
  });
});

describe("what a run's row adds from its records", () => {
  it("says how many issues a completed Audit confirmed and how long a stopped run worked, only where they are recorded", async () => {
    stubBrowser();
    stubControlPlane({ "GET /repositories/selected": { repository: "/work/fixture" }, "GET /runs": [
      listItem({ runId: "run-cccccccc-3", executor: "models", confirmedIssues: 256, elapsedMs: 6_300_000 }),
      listItem({ runId: "run-dddddddd-4", confirmedIssues: 1, elapsedMs: 20_000 }),
      listItem({ runId: "run-bbbbbbbb-2", state: "FAILED", reason: "PROVIDER_TIMEOUT", gate: null, confirmedIssues: null, elapsedMs: 1_260_000 }),
      // A run that works, and an older server's entry, have neither.
      listItem({ runId: "run-eeeeeeee-5", state: "VERIFYING", gate: null, live: true, confirmedIssues: null, elapsedMs: null }),
      listItem({ runId: "run-ffffffff-6" }),
    ] });
    render(<App />);
    const rows = within(await screen.findByRole("table", { name: "runs" })).getAllByRole("row").slice(1);
    expect(rows[0]?.textContent).toContain("256 confirmed issues");
    expect(rows[0]?.textContent).toContain("worked 1 h 45");
    expect(rows[1]?.textContent).toContain("1 confirmed issue");
    expect(rows[1]?.textContent).toContain("worked under a minute");
    expect(rows[2]?.textContent).toContain("worked 21 min");
    expect(rows[2]?.textContent).not.toContain("confirmed");
    for (const row of rows.slice(3)) { expect(row.textContent).not.toContain("confirmed"); expect(row.textContent).not.toContain("worked"); }
  });

  it("says how to start arbitra however it was installed when the control plane does not answer", async () => {
    stubBrowser();
    stubControlPlane({ "GET /runs": () => json({ statusCode: 500, error: "REQUEST_FAILED", message: "ECONNREFUSED" }, 500) });
    render(<App />);
    const alert = await screen.findByRole("alert");
    for (const way of ["the arbitra app", "arbitra.cmd", "arbitra.command", "node apps/server/dist/src/serve.js", "pnpm build"]) expect(alert.textContent).toContain(way);
  });
});
