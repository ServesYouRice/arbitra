// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../../src/app/App.js";
import { byPlace, narrows, NO_FILTER, shownIssues, type IssueView } from "../../src/pages/run/issues.js";
import { address, stubBrowser, stubControlPlane, visit } from "../support.js";
import { artifactRoutes, BALANCED_WORKFLOW, EMPTY_TRACES, metrics, modelOverview, overview, resource } from "./fixtures.js";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); visit(""); });

/**
 * Triage at a real run's scale (256 to 634 confirmed issues): each verdict is an address the Summary links to, and a
 * verdict's issues narrow by severity, dispute, finder and words, order by file, and show fifty more at a time.
 */
const finding = (id: string, severity: string, path: string, line: number) => ({ sourceFindingId: id, category: "CORRECTNESS", title: id, severity, status: "confirmed", productionBlocker: false,
  locations: [{ id: `${id}/L1`, path, startLine: line, endLine: line + 4 }], evidence: [{ id: `${id}/E1`, text: "as quoted", locationIds: [`${id}/L1`] }] });
const FINDINGS = [
  finding("auditor-a/s1/role", "critical", "src/roles.ts", 40), finding("auditor-b/s2/role", "critical", "src/roles.ts", 41), finding("auditor-b/s3/retry", "medium", "src/retry.ts", 8),
  finding("auditor-a/s4/log", "high", "src/log.ts", 12), finding("auditor-a/s5/admin", "high", "src/admin.ts", 3), finding("auditor-a/s6/typo", "low", "src/util.ts", 1),
];
const issue = (candidateId: string, title: string, severity: string, disposition: string, verificationOutcome: string | null, sourceFindingIds: string[], extra: Record<string, unknown> = {}) => ({
  candidateId, claim: { trust: "untrusted_data", title, description: `${title}, in the finder's words.` }, severity, blocker: false, disposition, consensusClaim: null, supportCount: 0, reviewDenominator: 2,
  dissent: [], counterEvidence: [], sourceFindingIds, verificationOutcome, coverage: { reviewedBy: [], missingReviewers: [] }, singleSource: false, ...extra });
const ISSUES = [
  issue("C-crit", "Role check missing on update", "critical", "accepted", "CONFIRMED", ["auditor-a/s1/role", "auditor-b/s2/role"], { verificationReason: "updateRole runs before the guard registered at line 44." }),
  issue("C-log", "Session token may leak in logs", "high", "accepted", "CONFIRMED", ["auditor-a/s4/log"]),
  issue("C-med", "Retry loop never gives up", "medium", "accepted", "CONFIRMED", ["auditor-b/s3/retry"], { dissent: [{ authorId: "auditor-a", disposition: "reject", citedEvidenceIds: [], reason: "The caller stops it after a minute." }] }),
  issue("C-uns", "Admin token is read from the query", "high", "needs_verification", "STILL_NEEDS_VERIFICATION", ["auditor-a/s4/log"]),
  issue("C-rej", "Admin route lacks a role check", "high", "rejected", "REJECTED", ["auditor-a/s5/admin"], { verificationReason: "The admin router asserts the role first." }),
  issue("C-low", "A comment misspells receive", "low", "non_consensus", null, ["auditor-a/s6/typo"]),
];
const issueSet = (issues: readonly unknown[]) => ({ schemaVersion: 1, issues, minorityFindingIds: [], limitations: [],
  coverage: { complete: true, securityCoverage: { degraded: false, reason: null }, suppressionCandidates: [], unexaminedSurfaces: [] },
  summary: { auditorCount: 2, sourceFindingCount: 6, acceptedCount: 3, rejectedCount: 1, unresolvedCount: 2, singleSourceCount: 0 } });

function routes(issues: readonly unknown[] = ISSUES): Record<string, unknown> {
  return { "GET /runs/run-1": resource({ workflow: BALANCED_WORKFLOW }), "GET /runs/run-1/overview": modelOverview(), "GET /runs/run-1/metrics": metrics(), "GET /runs/run-1/traces*": EMPTY_TRACES,
    ...artifactRoutes("run-1", { "canonical-issues": issueSet(issues), "source-findings": FINDINGS }) };
}
const titles = (): readonly string[] => [...screen.getByRole("tabpanel").querySelectorAll(".issue-row__title")].map((title) => title.textContent ?? "");
const selectedVerdict = (): string | null => within(screen.getByRole("tablist", { name: "verdict" })).getByRole("tab", { selected: true }).textContent;

describe("each verdict as an address", () => {
  it("links each verdict's count on the Summary, and the issues the check could not settle, to that verdict on the Issues tab", async () => {
    stubBrowser();
    stubControlPlane({ "GET /runs/run-1": resource(), "GET /runs/run-1/overview": overview(), "GET /runs/run-1/metrics": metrics(), "GET /handoff/runs/run-1": { saved: [] }, ...artifactRoutes("run-1") });
    visit("?run=run-1");
    render(<App />);
    const issues = await screen.findByRole("region", { name: "Issues · 415 found" });
    // One word in the address: `not checked` is written `not-checked`.
    expect(within(issues).getAllByRole("link").map((link) => [link.textContent, link.getAttribute("href")])).toEqual([
      ["126confirmed · 1 critical, 21 high, 104 medium", "/?run=run-1&view=issues&verdict=confirmed"], ["20unsettled · the check could not settle them", "/?run=run-1&view=issues&verdict=unsettled"],
      ["46rejected · each with its reason", "/?run=run-1&view=issues&verdict=rejected"], ["223not checked · below the plan's bar, or left open", "/?run=run-1&view=issues&verdict=not-checked"],
      ["Open the issues", "/?run=run-1&view=issues"],
    ]);
    expect(within(screen.getByRole("region", { name: "Needs you" })).getByRole("link", { name: /could not settle/u }).getAttribute("href")).toBe("/?run=run-1&view=issues&verdict=unsettled");
    fireEvent.click(within(issues).getByRole("link", { name: /^223not checked/u }));
    await waitFor(() => expect(selectedVerdict()).toBe("Not checked · 1"));
    expect(address().get("view")).toBe("issues");
    expect(address().get("verdict")).toBe("not-checked");
  });

  it("keeps the verdict open in the address: a switch rewrites the entry in place, and an issue opened and closed keeps it", async () => {
    stubBrowser();
    stubControlPlane(routes());
    visit("?run=run-1&view=issues");
    render(<App />);
    await screen.findByRole("tabpanel", { name: "confirmed issues" });
    // Until a verdict is chosen, the address is as it always was.
    expect(address().has("verdict")).toBe(false);
    const entries = window.history.length;
    fireEvent.click(screen.getByRole("tab", { name: "Unsettled · 1" }));
    expect(address().get("verdict")).toBe("unsettled");
    expect(window.history.length).toBe(entries);
    fireEvent.click(screen.getByRole("button", { name: "Admin token is read from the query" }));
    await screen.findByRole("complementary", { name: "details · issue C-uns" });
    expect([address().get("verdict"), address().get("item")]).toEqual(["unsettled", "issue:C-uns"]);
    fireEvent.click(screen.getByRole("button", { name: "close details" }));
    await waitFor(() => expect(address().has("item")).toBe(false));
    expect(address().get("verdict")).toBe("unsettled");
    expect(selectedVerdict()).toBe("Unsettled · 1");
    // The arrow keys choose a verdict as a click does.
    fireEvent.keyDown(screen.getByRole("tab", { name: "Unsettled · 1" }), { key: "ArrowRight" });
    expect(address().get("verdict")).toBe("rejected");
    expect(window.history.length).toBe(entries);
  });

  it("opens the verdict an address names, before the selected issue's, and ignores one it does not know", async () => {
    stubBrowser();
    stubControlPlane(routes());
    visit("?run=run-1&view=issues&verdict=rejected");
    render(<App />);
    await waitFor(() => expect(selectedVerdict()).toBe("Rejected · 1"));
    cleanup();
    visit("?run=run-1&view=issues&verdict=confirmed&item=issue:C-uns");
    render(<App />);
    await screen.findByRole("complementary", { name: "details · issue C-uns" });
    await waitFor(() => expect(selectedVerdict()).toBe("Confirmed · 3"));
    cleanup();
    visit("?run=run-1&view=issues&verdict=everything");
    render(<App />);
    await waitFor(() => expect(selectedVerdict()).toBe("Confirmed · 3"));
  });
});

describe("narrowing a verdict's issues", () => {
  it("narrows by the severity counts, disputed only, who found them and words, keeps the choices across verdicts, and orders by file", async () => {
    stubBrowser();
    stubControlPlane(routes());
    visit("?run=run-1&view=issues");
    render(<App />);
    const confirmed = await screen.findByRole("tabpanel", { name: "confirmed issues" });
    expect(titles()).toEqual(["Role check missing on update", "Session token may leak in logs", "Retry loop never gives up"]);
    const severity = (name: string): HTMLElement => within(screen.getByRole("group", { name: "severity" })).getByRole("button", { name });
    fireEvent.click(severity("1 high"));
    expect(severity("1 high").getAttribute("aria-pressed")).toBe("true");
    expect(titles()).toEqual(["Session token may leak in logs"]);
    expect(within(confirmed).getByText("1 of 3 match")).toBeTruthy();
    fireEvent.click(severity("1 critical"));
    expect(titles()).toEqual(["Role check missing on update", "Session token may leak in logs"]);
    // The choice holds under another verdict: a chosen severity it has none of stays, pressed, at 0.
    fireEvent.click(screen.getByRole("tab", { name: "Unsettled · 1" }));
    expect(within(screen.getByRole("group", { name: "severity" })).getAllByRole("button").map((count) => [count.textContent, count.getAttribute("aria-pressed")])).toEqual([["0 critical", "true"], ["1 high", "true"]]);
    expect(titles()).toEqual(["Admin token is read from the query"]);
    fireEvent.click(severity("0 critical"));
    fireEvent.click(severity("1 high"));
    expect(screen.queryByText(/^\d+ of \d+ match$/u)).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "Confirmed · 3" }));

    // Disputed only: where models disagreed (R5).
    fireEvent.click(screen.getByRole("button", { name: "Disputed only" }));
    expect(titles()).toEqual(["Retry loop never gives up"]);
    fireEvent.click(screen.getByRole("button", { name: "Disputed only" }));
    const finder = screen.getByRole("combobox", { name: "Found by" }) as HTMLSelectElement;
    expect([...finder.options].map((option) => option.textContent)).toEqual(["any model", "Opus 5.5 · xhigh", "GPT-6.1 Sol · xhigh", "one model only"]);
    fireEvent.change(finder, { target: { value: "model:GPT-6.1 Sol · xhigh" } });
    expect(titles()).toEqual(["Role check missing on update", "Retry loop never gives up"]);
    fireEvent.change(finder, { target: { value: "alone" } });
    expect(titles()).toEqual(["Session token may leak in logs", "Retry loop never gives up"]);
    fireEvent.change(finder, { target: { value: "" } });

    // Find reads the ID, the check's reason and who found and checked it, besides the title, words and places.
    const find = screen.getByRole("searchbox", { name: "Find" });
    fireEvent.change(find, { target: { value: "c-med" } });
    expect(titles()).toEqual(["Retry loop never gives up"]);
    fireEvent.change(find, { target: { value: "guard registered" } });
    expect(titles()).toEqual(["Role check missing on update"]);
    fireEvent.change(find, { target: { value: "sol" } });
    expect(titles()).toEqual(["Role check missing on update", "Retry loop never gives up"]);
    fireEvent.change(find, { target: { value: "" } });

    // By file: the first place's file, then its line.
    fireEvent.click(screen.getByRole("button", { name: "By file" }));
    expect(screen.getByRole("list", { name: "confirmed issues, by file" })).toBeTruthy();
    expect(titles()).toEqual(["Session token may leak in logs", "Retry loop never gives up", "Role check missing on update"]);
    fireEvent.click(screen.getByRole("button", { name: "By file" }));
    expect(screen.getByRole("list", { name: "confirmed issues, most severe first" })).toBeTruthy();
  });

  it("offers no choice of finder when one finder found them all, and no Disputed only where nothing is disputed", async () => {
    stubBrowser();
    stubControlPlane(routes(ISSUES.filter(({ candidateId }) => candidateId !== "C-med" && candidateId !== "C-crit")));
    visit("?run=run-1&view=issues");
    render(<App />);
    await screen.findByRole("tabpanel", { name: "confirmed issues" });
    expect(screen.queryByRole("combobox", { name: "Found by" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Disputed only" })).toBeNull();
  });

  it("shows a long verdict fifty more at a time, or all at once, and keeps a selected issue in view", async () => {
    stubBrowser();
    const many = Array.from({ length: 130 }, (_, index) => issue(`C-l${index}`, `Low issue number ${index}`, "low", "accepted", "CONFIRMED", ["auditor-a/s6/typo"]));
    stubControlPlane(routes([...ISSUES, ...many]));
    visit("?run=run-1&view=issues");
    render(<App />);
    const confirmed = await screen.findByRole("tabpanel", { name: "confirmed issues" });
    const rows = (): number => confirmed.querySelectorAll(".issue-row").length;
    expect(rows()).toBe(25);
    expect(within(confirmed).getAllByRole("button", { name: /^Show/u }).map((button) => button.textContent)).toEqual(["Show 50 more", "Show all"]);
    fireEvent.click(within(confirmed).getByRole("button", { name: "Show 50 more" }));
    expect(rows()).toBe(75);
    fireEvent.click(within(confirmed).getByRole("button", { name: "Show 50 more" }));
    expect(rows()).toBe(125);
    // Never more promised than there are.
    expect(within(confirmed).queryByRole("button", { name: "Show all" })).toBeNull();
    fireEvent.click(within(confirmed).getByRole("button", { name: "Show 8 more" }));
    expect(rows()).toBe(133);
    expect(within(confirmed).queryByRole("button", { name: /^Show/u })).toBeNull();
    cleanup();

    visit("?run=run-1&view=issues");
    render(<App />);
    const all = await screen.findByRole("tabpanel", { name: "confirmed issues" });
    fireEvent.click(within(all).getByRole("button", { name: "Show all" }));
    expect(all.querySelectorAll(".issue-row")).toHaveLength(133);
    cleanup();

    // An issue opened past the issues shown brings the list down to it.
    visit("?run=run-1&view=issues&item=issue:C-l100");
    render(<App />);
    const selected = await screen.findByRole("tabpanel", { name: "confirmed issues" });
    await waitFor(() => expect(selected.querySelector("[data-candidate-id='C-l100']")?.getAttribute("data-selected")).toBe("true"));
    expect(selected.querySelectorAll(".issue-row")).toHaveLength(104);
    expect(within(selected).getAllByRole("button", { name: /^Show/u }).map((button) => button.textContent)).toEqual(["Show 29 more"]);
  });
});

describe("the list as the Issues tab shows it", () => {
  const view = (candidateId: string, severity: string, path: string | null, line: number, foundBy: readonly string[], disputed = false): IssueView => ({
    issue: { candidateId, severity, claim: { title: candidateId, description: "" }, dissent: disputed ? [{ authorId: "auditor-a", disposition: "reject", reason: "no" }] : [] },
    places: path === null ? [] : [{ id: `${candidateId}/L`, path, startLine: line, endLine: line }], foundBy, checkedBy: null,
  } as unknown as IssueView);
  const views = [view("A", "critical", "src/z.ts", 9, ["Opus"]), view("B", "high", "src/a.ts", 30, ["Opus", "Sol"], true), view("C", "high", null, 0, ["Sol"]), view("D", "low", "src/a.ts", 4, ["Opus"])];
  const ids = (list: readonly IssueView[]): readonly string[] => list.map(({ issue }) => issue.candidateId);

  it("keeps every issue, most severe first, until a choice narrows them; every choice narrows further", () => {
    expect(shownIssues(views, NO_FILTER)).toBe(views);
    expect(narrows(NO_FILTER)).toBe(false);
    expect(narrows({ ...NO_FILTER, query: "   " })).toBe(false);
    expect(narrows({ ...NO_FILTER, order: "file" })).toBe(false);
    expect(ids(shownIssues(views, { ...NO_FILTER, severities: ["high", "low"] }))).toEqual(["B", "C", "D"]);
    expect(ids(shownIssues(views, { ...NO_FILTER, severities: ["high"], disputed: true }))).toEqual(["B"]);
    expect(ids(shownIssues(views, { ...NO_FILTER, finder: { model: "Sol" } }))).toEqual(["B", "C"]);
    expect(ids(shownIssues(views, { ...NO_FILTER, finder: "alone", severities: ["high"] }))).toEqual(["C"]);
    expect(ids(shownIssues(views, { ...NO_FILTER, query: "src/a.ts", finder: "alone" }))).toEqual(["D"]);
  });

  it("orders by the first place's file, then its line, keeping one place's issues most severe first and the unplaced last", () => {
    expect(ids(byPlace(views))).toEqual(["D", "B", "A", "C"]);
    expect(ids(shownIssues(views, { ...NO_FILTER, order: "file", severities: ["critical", "high"] }))).toEqual(["B", "A", "C"]);
    const same = [view("E", "high", "src/a.ts", 4, []), view("F", "low", "src/a.ts", 4, [])];
    expect(ids(byPlace(same))).toEqual(["E", "F"]);
  });
});
