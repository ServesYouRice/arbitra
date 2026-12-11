// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../../src/app/App.js";
import { DetailsPanel } from "../../src/pages/run/DetailsPanel.js";
import { ARTIFACT_CONTENT, issueSet, plan } from "../views/fixtures.js";
import { address, stubBrowser, stubControlPlane, visit } from "../support.js";
import { artifactRoutes, overview, resource } from "./fixtures.js";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); visit(""); });

/** Three confirmed issues, listed most severe first: issue-1 (critical), issue-3 (high), issue-4 (medium). */
const [first] = issueSet.issues;
if (first === undefined) throw new Error("FIXTURE_ISSUE_ABSENT");
const confirmed = (candidateId: string, title: string, severity: string) => ({ ...first, candidateId, severity, claim: { ...first.claim, title } });
const ISSUES = { ...issueSet, issues: [confirmed("issue-4", "Session token may leak in logs", "medium"), first, confirmed("issue-3", "Admin route lacks a role check", "high")] };
/** Three tasks in the order of work. */
const [task] = plan.tasks;
if (task === undefined) throw new Error("FIXTURE_TASK_ABSENT");
const TASKS = [task, { ...task, id: "TASK-002", title: "Bound the retry loop" }, { ...task, id: "TASK-003", title: "Rename the log field" }];
const OUTLINE = { questions: [], tasks: TASKS.map(({ id, title }) => ({ id, title, tier: "frontier", folder: "1-strong-model", after: [], sameFilesAs: [], issues: [] })), checks: [], checksFolder: "4-unsure", alsoFound: 0, unverified: 0 };

function routes(): Record<string, unknown> {
  return { "GET /runs/run-1": resource(), "GET /runs/run-1/overview": overview(), "GET /handoff/runs/run-1": { saved: [] }, "GET /handoff/runs/run-1/outline": OUTLINE,
    ...artifactRoutes("run-1", { ...ARTIFACT_CONTENT, "canonical-issues": ISSUES, "plan-ir": { ...plan, tasks: TASKS } }) };
}

describe("the details panel as a modal drawer below 1180px", () => {
  it("dims the page behind it, and a click there closes it and gives focus back", async () => {
    stubBrowser({ narrow: true });
    stubControlPlane(routes());
    visit("?run=run-1&view=issues");
    render(<App />);
    const row = await screen.findByRole("button", { name: "Role check missing on update" });
    row.focus();
    fireEvent.click(row);
    const dialog = await screen.findByRole("dialog", { name: "details · issue issue-1" });
    const backdrop = document.querySelector(".details-backdrop") as HTMLElement;
    expect(backdrop.getAttribute("aria-hidden")).toBe("true");
    // It sits beside the drawer, not inside it, so a click inside the drawer never reaches it.
    expect(dialog.contains(backdrop)).toBe(false);
    fireEvent.click(within(dialog).getByText("What was found"));
    expect(screen.getByRole("dialog")).toBeTruthy();
    fireEvent.click(backdrop);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.querySelector(".details-backdrop")).toBeNull();
    expect(address().get("item")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Role check missing on update" }));
  });

  it("keeps Tab and Shift+Tab going round its controls in order, skips what a closed fold hides, and brings focus back from the page", async () => {
    stubBrowser({ narrow: true });
    // A browser focuses a summary as it is; jsdom only one with a tab index.
    render(<><button type="button">on the page</button>
      <DetailsPanel title="issue issue-1" onClose={() => undefined}>
        <a href="#evidence">evidence</a>
        <p tabIndex={-1}>the finder's words</p>
        <details><summary tabIndex={0}>Recorded codes</summary><a href="#code">a code</a></details>
      </DetailsPanel></>);
    const dialog = await screen.findByRole("dialog", { name: "details · issue issue-1" });
    const close = within(dialog).getByRole("button", { name: "close details" });
    await waitFor(() => expect(document.activeElement).toBe(close));
    const evidence = within(dialog).getByRole("link", { name: "evidence" });
    const summary = within(dialog).getByText("Recorded codes");
    // In order, and round from the last, which is the closed fold's summary, not the link folded inside it.
    const tab = (shiftKey = false): Element | null => { fireEvent.keyDown(document.activeElement ?? document.body, { key: "Tab", shiftKey }); return document.activeElement; };
    expect(tab()).toBe(evidence);
    expect(tab()).toBe(summary);
    expect(tab()).toBe(close);
    expect(tab(true)).toBe(summary);
    expect(tab(true)).toBe(evidence);
    // From the drawer's text, the controls on either side of it.
    within(dialog).getByText("the finder's words").focus();
    expect(tab()).toBe(summary);
    within(dialog).getByText("the finder's words").focus();
    expect(tab(true)).toBe(evidence);
    // Opened, the fold's link is the last control.
    (summary.parentElement as HTMLDetailsElement).open = true;
    const code = within(dialog).getByRole("link", { name: "a code" });
    summary.focus();
    expect(tab()).toBe(code);
    expect(tab()).toBe(close);
    // Focus that reached the page behind comes back into the drawer.
    const behind = screen.getByRole("button", { name: "on the page" });
    behind.focus();
    fireEvent.keyDown(behind, { key: "Tab" });
    expect(document.activeElement).toBe(close);
    behind.focus();
    fireEvent.keyDown(behind, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(code);
  });

  it("is no dialog, traps nothing and draws no backdrop beside the page on a wide screen", async () => {
    stubBrowser();
    stubControlPlane(routes());
    visit("?run=run-1&view=issues&item=issue:issue-1");
    render(<App />);
    const details = await screen.findByRole("complementary", { name: "details · issue issue-1" });
    expect(details.getAttribute("aria-modal")).toBeNull();
    expect(document.querySelector(".details-backdrop")).toBeNull();
    // Tab is the browser's own: the key is not taken.
    const close = within(details).getByRole("button", { name: "close details" });
    close.focus();
    expect(fireEvent.keyDown(close, { key: "Tab" })).toBe(true);
    expect(document.activeElement).toBe(close);
  });
});

describe("stepping through a list in the details panel", () => {
  it("steps through the open verdict's issues in their order, with Previous and Next, and says where it is", async () => {
    stubBrowser();
    stubControlPlane(routes());
    visit("?run=run-1&view=issues");
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Role check missing on update" }));
    const details = await screen.findByRole("complementary", { name: "details · issue issue-1" });
    expect(within(details).getByText("1 of 3")).toBeTruthy();
    const previous = within(details).getByRole("button", { name: "← Previous" });
    const next = within(details).getByRole("button", { name: "Next →" });
    expect(previous.getAttribute("aria-disabled")).toBe("true");
    expect(next.getAttribute("aria-keyshortcuts")).toBe("j");
    fireEvent.click(previous);
    expect(address().get("item")).toBe("issue:issue-1");
    fireEvent.click(next);
    await waitFor(() => expect(address().get("item")).toBe("issue:issue-3"));
    // The same panel stays open, so focus stays on Next.
    expect(await screen.findByRole("complementary", { name: "details · issue issue-3" })).toBe(details);
    expect(within(details).getByText("2 of 3")).toBeTruthy();
    expect(await within(details).findByRole("heading", { name: "Admin route lacks a role check" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Admin route lacks a role check" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(next);
    await waitFor(() => expect(address().get("item")).toBe("issue:issue-4"));
    expect(within(details).getByText("3 of 3")).toBeTruthy();
    expect(next.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(next);
    expect(address().get("item")).toBe("issue:issue-4");
    // A step replaces the address, as a selection does: the back button walks tabs, not issues.
    expect(address().get("view")).toBe("issues");
  });

  it("steps with j and k, but not while typing in a field or with a modifier held", async () => {
    stubBrowser();
    stubControlPlane(routes());
    visit("?run=run-1&view=issues&item=issue:issue-1");
    render(<App />);
    const details = await screen.findByRole("complementary", { name: "details · issue issue-1" });
    await within(details).findByText("1 of 3");
    fireEvent.keyDown(document.body, { key: "j" });
    await waitFor(() => expect(address().get("item")).toBe("issue:issue-3"));
    fireEvent.keyDown(document.body, { key: "j", ctrlKey: true });
    fireEvent.keyDown(document.body, { key: "j", metaKey: true });
    fireEvent.keyDown(document.body, { key: "J", shiftKey: true });
    fireEvent.keyDown(screen.getByRole("searchbox", { name: "Find" }), { key: "j" });
    expect(address().get("item")).toBe("issue:issue-3");
    fireEvent.keyDown(document.body, { key: "k" });
    await waitFor(() => expect(address().get("item")).toBe("issue:issue-1"));
    // At the first issue, k has nowhere to go.
    fireEvent.keyDown(document.body, { key: "k" });
    expect(address().get("item")).toBe("issue:issue-1");
  });

  it("steps through only the issues Find leaves, and offers no step for an issue the list does not show", async () => {
    stubBrowser();
    stubControlPlane(routes());
    visit("?run=run-1&view=issues&item=issue:issue-1");
    render(<App />);
    const details = await screen.findByRole("complementary", { name: "details · issue issue-1" });
    await within(details).findByText("1 of 3");
    fireEvent.change(screen.getByRole("searchbox", { name: "Find" }), { target: { value: "role check" } });
    await within(details).findByText("1 of 2");
    fireEvent.change(screen.getByRole("searchbox", { name: "Find" }), { target: { value: "session token" } });
    await waitFor(() => expect(within(details).queryByRole("button", { name: "Next →" })).toBeNull());
    expect(within(details).queryByText(/ of \d/u)).toBeNull();
    fireEvent.keyDown(document.body, { key: "j" });
    expect(address().get("item")).toBe("issue:issue-1");
  });

  it("steps through the plan's tasks in the order of work", async () => {
    stubBrowser();
    stubControlPlane(routes());
    visit("?run=run-1&view=plan");
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Enforce the role guard" }));
    const details = await screen.findByRole("complementary", { name: "details · task TASK-001" });
    expect(await within(details).findByText("1 of 3")).toBeTruthy();
    fireEvent.click(within(details).getByRole("button", { name: "Next →" }));
    await waitFor(() => expect(address().get("item")).toBe("trace:task:TASK-002"));
    expect(within(details).getByText("2 of 3")).toBeTruthy();
    fireEvent.keyDown(document.body, { key: "j" });
    await waitFor(() => expect(address().get("item")).toBe("trace:task:TASK-003"));
    expect(address().get("view")).toBe("plan");
  });

  it("offers no step for an item opened from a tab that lists nothing to step through", async () => {
    stubBrowser();
    stubControlPlane(routes());
    visit("?run=run-1&view=how-it-ran&item=issue:issue-1");
    render(<App />);
    const details = await screen.findByRole("complementary", { name: "details · issue issue-1" });
    await within(details).findByRole("heading", { name: "Role check missing on update" });
    expect(within(details).queryByRole("button", { name: "Next →" })).toBeNull();
  });
});

describe("the issue's place in the details panel", () => {
  it("copies the first place as a path and line an editor opens", async () => {
    stubBrowser();
    const writeText = vi.fn<(text: string) => Promise<void>>(async () => undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    try {
      stubControlPlane(routes());
      visit("?run=run-1&view=issues&item=issue:issue-1");
      render(<App />);
      const details = await screen.findByRole("complementary", { name: "details · issue issue-1" });
      expect(await within(details).findByText("critical · confirmed · src/roles.ts:40–52")).toBeTruthy();
      fireEvent.click(within(details).getByRole("button", { name: "Copy the place" }));
      expect(await within(details).findByRole("button", { name: "Copied" })).toBeTruthy();
      expect(writeText).toHaveBeenCalledWith("src/roles.ts:40");
    } finally { delete (navigator as { clipboard?: unknown }).clipboard; }
  });
});
