// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CheckpointResource, PlanQuestionsCheckpointResource } from "../../src/api/runs.js";
import { App } from "../../src/app/App.js";
import { address, json, stubBrowser, stubControlPlane, visit } from "../support.js";
import { artifactRoutes, BALANCED_WORKFLOW, EMPTY_TRACES, metrics, modelOverview, resource } from "./fixtures.js";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); visit(""); });

/**
 * A plan at the scale real runs reach (130 tasks): ten for the strongest model, ninety for a mid one, thirty for a light
 * one. Every tenth task builds on the one before it; TASK-002 edits TASK-001's files; TASK-003 alone is likely to change
 * src/auth/session.ts. TASK-010 also depends on a task the plan does not hold.
 */
const id = (number: number): string => `TASK-${String(number).padStart(3, "0")}`;
const tier = (number: number): "frontier" | "balanced" | "fast" => number <= 10 ? "frontier" : number <= 100 ? "balanced" : "fast";
const NUMBERS = Array.from({ length: 130 }, (_, index) => index + 1);
const after = (number: number): string[] => number % 10 === 0 ? [id(number - 1)] : [];
const PLAN = {
  id: "plan-1", title: "A long plan", mode: "audit", acceptedIssueIds: ["C-1"], validationContract: { validation: [] }, taskGraph: [], routingRecommendations: [],
  traceability: { issueToValidation: [], requirementLinks: { links: [] } }, premiseReport: { status: "null", interpretation: "smoke_test_only_not_proof", limitations: [] },
  unresolvedQuestions: [{ id: "section-abc/Q-001", question: "Which deployment decides which forwarded headers to trust?", blocking: true, blastRadius: "high" }],
  tasks: NUMBERS.map((number) => ({ id: id(number), title: `Change module ${number}`, goal: { objective: `Module ${number} does what it says.`, doneWhen: [] },
    addresses: { issues: number === 1 ? ["C-1"] : [], validation: [], requirements: [] }, routing: { capability: tier(number), effort: "medium", reason: [] },
    dependencies: { dependsOn: number === 10 ? [id(9), "TASK-999"] : after(number), blocks: [], conflictsWith: [] },
    scope: { likelyFiles: [number === 3 ? "src/auth/session.ts" : `src/module-${number}.ts`] }, acceptanceCriteria: [] })),
};
const FOLDERS = { frontier: "1-strong-model", balanced: "2-balanced-model", fast: "3-fast-model" } as const;
const OUTLINE = {
  questions: PLAN.unresolvedQuestions.map(({ id: questionId, question, blocking }) => ({ id: questionId, question, blocking })),
  tasks: NUMBERS.map((number) => ({ id: id(number), title: `Change module ${number}`, tier: tier(number), folder: FOLDERS[tier(number)], after: after(number), sameFilesAs: number === 2 ? [id(1)] : [], issues: number === 1 ? ["C-1"] : [] })),
  checks: [{ candidateId: "C-2", title: "Session token may leak in logs", severity: "high" }], checksFolder: "4-unsure", alsoFound: 0, unverified: 0,
};
const ISSUE_SET = { schemaVersion: 1, issues: [], minorityFindingIds: [], limitations: [], coverage: { complete: true, securityCoverage: { degraded: false, reason: null }, suppressionCandidates: [], unexaminedSurfaces: [] },
  summary: { auditorCount: 2, sourceFindingCount: 0, acceptedCount: 0, rejectedCount: 0, unresolvedCount: 0, singleSourceCount: 0 } };
const QUESTIONS: PlanQuestionsCheckpointResource = { kind: "plan-questions", checkpointId: "plan-questions", version: "c".repeat(64), status: "pending",
  questions: [{ id: "section-abc/Q-001", question: "Which deployment decides which forwarded headers to trust?", blastRadius: "high" }] };

function routes(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { "GET /runs/run-1": resource({ workflow: BALANCED_WORKFLOW }), "GET /runs/run-1/overview": modelOverview(), "GET /runs/run-1/metrics": metrics(), "GET /runs/run-1/traces*": EMPTY_TRACES,
    "GET /handoff/runs/run-1": { saved: [] }, "GET /handoff/runs/run-1/outline": OUTLINE, "GET /handoff/runs/run-1/results": { results: null }, ...artifactRoutes("run-1", { "plan-ir": PLAN, "canonical-issues": ISSUE_SET }), ...extra };
}
const tasks = (): HTMLElement => screen.getByRole("region", { name: /Fix, in this order · 130 tasks$/u });
const rows = (): string[] => [...tasks().querySelectorAll(".plan-task")].map((row) => row.querySelector(".plan-task__id")?.textContent ?? "");
const tierButton = (name: string): HTMLButtonElement => within(tasks()).getByRole("button", { name: new RegExp(`^${name}`, "u") }) as HTMLButtonElement;

describe("the Plan tab at a real plan's scale", () => {
  it("narrows the tasks to the models pressed, and by Find over each task's ID, title and likely files", async () => {
    stubBrowser();
    stubControlPlane(routes());
    visit("?run=run-1&view=plan");
    render(<App />);
    await screen.findByRole("region", { name: "2 · Fix, in this order · 130 tasks" });
    expect(rows()).toHaveLength(20);
    // Each strength is a toggle; none pressed lists every task.
    expect(["Strongest model · 10", "Mid model · 90", "Light model · 30"].map((name) => tierButton(name).getAttribute("aria-pressed"))).toEqual(["false", "false", "false"]);
    fireEvent.click(tierButton("Light model · 30"));
    expect(tierButton("Light model · 30").getAttribute("aria-pressed")).toBe("true");
    expect(within(tasks()).getByRole("status").textContent).toBe("30 of 130 match");
    // Each task keeps its number in the order of work.
    expect([...tasks().querySelectorAll(".plan-task")][0]?.textContent).toBe("101TASK-101Change module 101light");
    expect(rows()).toHaveLength(20);
    fireEvent.click(tierButton("Strongest model · 10"));
    expect(within(tasks()).getByRole("status").textContent).toBe("40 of 130 match");
    expect(rows().slice(0, 11)).toEqual([...NUMBERS.slice(0, 10).map(id), id(101)]);
    fireEvent.click(tierButton("Strongest model · 10"));
    fireEvent.click(tierButton("Light model · 30"));
    expect(within(tasks()).queryByRole("status")).toBeNull();
    // Find reads a task's likely files, its ID and its title, every word in any case.
    const find = within(tasks()).getByRole("searchbox", { name: "Find" });
    fireEvent.change(find, { target: { value: "auth/SESSION" } });
    expect(rows()).toEqual([id(3)]);
    expect(within(tasks()).getByRole("status").textContent).toBe("1 of 130 match");
    fireEvent.change(find, { target: { value: "task-12" } });
    expect(rows()).toEqual(NUMBERS.slice(119, 129).map(id));
    fireEvent.change(find, { target: { value: "module-7" } });
    expect(rows()).toEqual([id(7), ...NUMBERS.slice(69, 79).map(id)]);
    fireEvent.change(find, { target: { value: "CHANGE 130" } });
    expect(rows()).toEqual([id(130)]);
    fireEvent.change(find, { target: { value: "no such task" } });
    expect(within(tasks()).getByText("No task matches.")).toBeTruthy();
    expect(within(tasks()).getByRole("status").textContent).toBe("0 of 130 match");
  });

  it("shows a long plan fifty more tasks at a time, or all at once, and keeps a selected task in view", async () => {
    stubBrowser();
    stubControlPlane(routes());
    visit("?run=run-1&view=plan");
    const { unmount } = render(<App />);
    await screen.findByRole("region", { name: "2 · Fix, in this order · 130 tasks" });
    expect(within(tasks()).getByRole("button", { name: "Show all 130 tasks" })).toBeTruthy();
    fireEvent.click(within(tasks()).getByRole("button", { name: "Show 50 more" }));
    expect(rows()).toHaveLength(70);
    fireEvent.click(within(tasks()).getByRole("button", { name: "Show 50 more" }));
    expect(rows()).toHaveLength(120);
    // Fewer than fifty left: one button, which says how many.
    expect(within(tasks()).queryByRole("button", { name: /^Show all/u })).toBeNull();
    fireEvent.click(within(tasks()).getByRole("button", { name: "Show 10 more" }));
    expect(rows()).toHaveLength(130);
    expect(within(tasks()).queryByRole("button", { name: /^Show /u })).toBeNull();
    unmount();

    visit("?run=run-1&view=plan");
    render(<App />);
    await screen.findByRole("region", { name: "2 · Fix, in this order · 130 tasks" });
    fireEvent.click(within(tasks()).getByRole("button", { name: "Show all 130 tasks" }));
    expect(rows()).toHaveLength(130);
    cleanup();

    // A task selected from a link is listed even when it is past the first page.
    visit(`?run=run-1&view=plan&item=trace:task:${id(90)}`);
    render(<App />);
    await screen.findByRole("region", { name: "2 · Fix, in this order · 130 tasks" });
    expect(rows()).toHaveLength(90);
    expect(tasks().querySelector(".plan-task[data-selected='true'] .plan-task__id")?.textContent).toBe(id(90));
    expect(within(tasks()).getByRole("button", { name: "Show 40 more" })).toBeTruthy();
  });

  it("opens the task a row waits for, or edits the same files as, one click down, and each task a task depends on", async () => {
    stubBrowser();
    stubControlPlane(routes());
    visit("?run=run-1&view=plan");
    render(<App />);
    await screen.findByRole("region", { name: "2 · Fix, in this order · 130 tasks" });
    const row = (taskId: string): HTMLElement => tasks().querySelector(`.plan-task:nth-child(${Number(taskId.slice(5))})`) as HTMLElement;
    // The words stay as they read; only the task IDs are links.
    expect(row(id(2)).querySelector(".plan-task__facts")?.textContent).toBe("strongest · same files as TASK-001");
    expect(row(id(10)).querySelector(".plan-task__facts")?.textContent).toBe("strongest · after TASK-009");
    const link = within(row(id(10))).getByRole("link", { name: id(9) });
    expect(link.getAttribute("href")).toBe("/?run=run-1&view=plan&item=trace%3Atask%3ATASK-009");
    fireEvent.click(within(row(id(2))).getByRole("link", { name: id(1) }));
    expect(await screen.findByRole("complementary", { name: "details · task TASK-001" })).toBeTruthy();
    fireEvent.click(link);
    expect(await screen.findByRole("complementary", { name: "details · task TASK-009" })).toBeTruthy();
    expect(address().get("item")).toBe("trace:task:TASK-009");
    expect(row(id(9)).dataset["selected"]).toBe("true");

    // In the details, the recorded "depends on" links each task the plan holds; one it does not hold stays text.
    fireEvent.click(within(row(id(10))).getByRole("button", { name: "Change module 10" }));
    const details = await screen.findByRole("complementary", { name: "details · task TASK-010" });
    const depends = within(details).getByText("depends on", { selector: "dt" }).nextElementSibling as HTMLElement;
    expect(depends.textContent).toBe("TASK-009, TASK-999");
    expect(within(depends).getAllByRole("link").map((dependency) => dependency.textContent)).toEqual([id(9)]);
    fireEvent.click(within(depends).getByRole("link", { name: id(9) }));
    expect(await screen.findByRole("complementary", { name: "details · task TASK-009" })).toBeTruthy();
    expect(address().get("view")).toBe("plan");
  });

  it("links Answer first to the decision banner only while the run is blocked on the plan's questions", async () => {
    stubBrowser();
    let checkpoints: readonly CheckpointResource[] = [QUESTIONS];
    const calls = stubControlPlane(routes({ "GET /runs/run-1": () => resource({ workflow: BALANCED_WORKFLOW, state: "BLOCKED", resumable: true, checkpoints }),
      "GET /runs/run-1/overview": modelOverview({ state: "BLOCKED", gate: null, pendingDecisions: 1 }) }));
    visit("?run=run-1&view=plan");
    const { unmount } = render(<App />);
    await screen.findByRole("form", { name: "plan questions" });
    const questions = await screen.findByRole("region", { name: "1 · Answer first · 1 question" });
    const answer = await within(questions).findByRole("link", { name: "Answer first" });
    expect(answer.getAttribute("href")).toBe("#decision-title");
    fireEvent.click(answer);
    // It moves to the banner and takes focus there, without a step in the address.
    expect(document.activeElement?.id).toBe("decision-title");
    expect(window.location.hash).toBe("");
    expect(address().get("view")).toBe("plan");
    unmount();

    // Blocked on something else, the banner does not ask the questions: no link to it.
    checkpoints = [{ kind: "human", checkpointId: "approval", version: "a".repeat(64), mode: "interactive", status: "pending", prompt: "Release the plan?", decisions: ["approve", "reject"] }];
    calls.length = 0;
    visit("?run=run-1&view=plan");
    render(<App />);
    await screen.findByRole("region", { name: /This run is waiting for your decision/u });
    const other = await screen.findByRole("region", { name: "1 · Answer first · 1 question" });
    // The tab reads the run's record for its checkpoints too, and finds none that asks the questions.
    await waitFor(() => expect(calls.filter((call) => call === "GET /runs/run-1").length).toBeGreaterThanOrEqual(2));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(within(other).queryByRole("link")).toBeNull();
  });

  it("does not link Answer first once the run is no longer blocked", async () => {
    stubBrowser();
    const calls = stubControlPlane(routes());
    visit("?run=run-1&view=plan");
    render(<App />);
    const questions = await screen.findByRole("region", { name: "1 · Answer first · 1 question" });
    expect(within(questions).queryByRole("link")).toBeNull();
    // A run that is not blocked is not read again for its checkpoints.
    expect(calls.filter((call) => call === "GET /runs/run-1")).toHaveLength(1);
  });
});

const entry = (issue: string, title: string, severity: string, task: string, result: string | null, failedBefore: boolean | null, proof = `${title}: the proof.`) =>
  ({ issue, title, severity, task, result, failedBefore, test: failedBefore === true ? "test/a.test.ts" : null, proof, checkedEndToEnd: null });
const RESULTS = { directory: "/work/app/.arbitra/plans/2026-12-10-run1", relative: ".arbitra/plans/2026-12-10-run1", modifiedAt: "2026-12-10T12:00:00.000Z",
  summary: { directory: "", issues: 5, reported: 4, results: { fixed: 3, not_reproducible: 0, no_change_needed: 1, blocked: 0 }, provenByFailingTest: 2, notProvenByTest: 2, checkedEndToEnd: 0, foundWhileFixing: { reported: 2, provenByFailingTest: 1 } },
  issues: [entry("C-1", "Role check missing on update", "critical", id(1), "fixed", true), entry("C-3", "Retry loop never gives up", "medium", id(5), "fixed", false),
    entry("C-9", "A clock the plan never named", "low", "TASK-777", "fixed", true), entry("C-2", "Session token may leak in logs", "high", "check 01", "no_change_needed", false, "The logger strips the token header."),
    entry("C-4", "A port that cannot be freed", "medium", id(7), null, null)],
  foundWhileFixing: [{ title: "The port search runs past 65535", severity: "low", where: "src/ports.ts findPort", result: "fixed", failedBefore: true, test: "test/ports.test.ts", proof: "RangeError" },
    { title: "A stale cache key", severity: "low", where: "src/cache.ts", result: "fixed", failedBefore: false, test: null, proof: "No test can reach the cache from outside." }] };
/** The plan as the outline reads it for these results: TASK-001, TASK-005 and TASK-007 fix C-1, C-3 and C-4; C-2 is checked after them. */
const RESULT_OUTLINE = { ...OUTLINE, tasks: OUTLINE.tasks.map((task) => ({ ...task, issues: task.id === id(1) ? ["C-1"] : task.id === id(5) ? ["C-3"] : task.id === id(7) ? ["C-4"] : [] })) };

describe("the Results tab at a real plan's scale", () => {
  it("links each issue to its record and each task to the plan's, and leaves a check, and what the plan does not hold, as text", async () => {
    stubBrowser();
    stubControlPlane(routes({ "GET /handoff/runs/run-1/outline": RESULT_OUTLINE, "GET /handoff/runs/run-1/results": { results: RESULTS } }));
    visit("?run=run-1&view=results");
    render(<App />);
    const fixed = await screen.findByRole("region", { name: "Fixed · 3" });
    const issue = await within(fixed).findByRole("link", { name: "Role check missing on update" });
    expect(issue.getAttribute("href")).toBe("/?run=run-1&view=issues&item=issue%3AC-1");
    const item = issue.closest("li") as HTMLElement;
    expect(within(item).getByRole("link", { name: id(1) }).getAttribute("href")).toBe("/?run=run-1&view=plan&item=trace%3Atask%3ATASK-001");
    expect(item.querySelector(".result-list__facts")?.textContent).toBe("critical · TASK-001 · a test failed first");
    // An issue and a task the plan does not hold are named, not linked.
    const stray = within(fixed).getByText("A clock the plan never named").closest("li") as HTMLElement;
    expect(within(stray).queryAllByRole("link")).toEqual([]);
    expect(stray.textContent).toContain("TASK-777");
    // An issue checked after the tasks links to its record; its "check 01" names no task, so it leads nowhere.
    const check = screen.getByRole("region", { name: "No change needed · 1" });
    expect(within(check).getByRole("link", { name: "Session token may leak in logs" }).getAttribute("href")).toBe("/?run=run-1&view=issues&item=issue%3AC-2");
    expect(within(check).queryByRole("link", { name: "check 01" })).toBeNull();
    expect(within(check).getByText(/check 01/u)).toBeTruthy();
    fireEvent.click(within(item).getByRole("link", { name: id(1) }));
    expect(await screen.findByRole("complementary", { name: "details · task TASK-001" })).toBeTruthy();
    expect(address().get("view")).toBe("plan");
  });

  it("finds entries by their words and narrows them to those no failing test proved", async () => {
    stubBrowser();
    stubControlPlane(routes({ "GET /handoff/runs/run-1/outline": RESULT_OUTLINE, "GET /handoff/runs/run-1/results": { results: RESULTS } }));
    visit("?run=run-1&view=results");
    render(<App />);
    await screen.findByRole("region", { name: "Fixed · 3" });
    const results = screen.getByRole("region", { name: "results" });
    const find = within(results).getByRole("searchbox", { name: "Find" });
    // The proof is read too: the token header is named only there.
    fireEvent.change(find, { target: { value: "token HEADER" } });
    expect(within(results).getByRole("status").textContent).toBe("1 of 7 match");
    expect(screen.getByRole("region", { name: "No change needed · 1 of 1" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: /^Fixed/u })).toBeNull();
    fireEvent.change(find, { target: { value: "port" } });
    expect(within(results).getByRole("status").textContent).toBe("2 of 7 match");
    expect(screen.getByRole("region", { name: "Not reported yet · 1 of 1" })).toBeTruthy();
    expect(screen.getByRole("region", { name: "Found while fixing · 1 of 2" })).toBeTruthy();
    fireEvent.change(find, { target: { value: "" } });
    expect(within(results).queryByRole("status")).toBeNull();
    // Not proven by test: every entry no test failed first for, whether none could or none is recorded.
    const unproven = within(results).getByRole("button", { name: "Not proven by test" });
    expect(unproven.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(unproven);
    expect(unproven.getAttribute("aria-pressed")).toBe("true");
    expect(within(results).getByRole("status").textContent).toBe("4 of 7 match");
    const fixed = screen.getByRole("region", { name: "Fixed · 1 of 3" });
    expect(within(fixed).queryByText("Role check missing on update")).toBeNull();
    expect(within(fixed).getByText("Retry loop never gives up")).toBeTruthy();
    expect(screen.getByRole("region", { name: "Found while fixing · 1 of 2" }).textContent).toContain("A stale cache key");
    fireEvent.change(find, { target: { value: "no such words" } });
    expect(within(results).getByText("No entry matches.")).toBeTruthy();
    // The counts at the top are the file's, whatever is found.
    expect([...document.querySelectorAll(".verdict")].map((cell) => cell.textContent)).toEqual(["3fixed, of 5", "2failed first, as the agent reports", "1no change needed", "2more defects found while fixing"]);
  });
});

describe.each(["plan", "results"])("%s results read failures", (view) => {
  it("reports unknown progress on a first failure", async () => {
    stubBrowser();
    stubControlPlane(routes({ "GET /handoff/runs/run-1/results": () => json({ message: "read failed" }, 503) }));
    visit(`?run=run-1&view=${view}`);
    render(<App />);
    expect((await screen.findByRole("alert")).textContent).toContain("Progress is unknown");
    expect(screen.queryByText("Not carried out yet")).toBeNull();
    expect(screen.queryByText("Continue at first incomplete task")).toBeNull();
  });

  it.each([true, false])("marks the last read as stale until recovery (record present %s)", async (present) => {
    stubBrowser();
    let fail = false;
    stubControlPlane(routes({ "GET /handoff/runs/run-1/outline": RESULT_OUTLINE,
      "GET /handoff/runs/run-1/results": () => fail ? json({ message: "read failed" }, 503) : { results: present ? RESULTS : null } }));
    visit(`?run=run-1&view=${view}`);
    render(<App />);
    const retained = view === "results" ? present ? "Fixed · 3" : "Not carried out yet" : present ? "Continue at first incomplete task" : "Change module 1";
    await screen.findByText(retained);
    fail = true;
    fireEvent.click(await screen.findByText("Read results again"));
    expect((await screen.findByRole("alert")).textContent).toContain("last successful read");
    expect(screen.getByText(retained)).toBeTruthy();
    fail = false;
    fireEvent.click(screen.getByText("Read results again"));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });
});

it.each([true, false])("excludes rejected duplicates and off-plan fixes while preserving reasons (accepted entry %s)", async (accepted) => {
  stubBrowser();
  const valid = entry("C-1", "Accepted fix", "critical", id(1), "fixed", true);
  const issues = [...accepted ? [valid] : [], { ...valid, title: "Repeated fix", counted: false },
    { ...valid, issue: "C-99", title: "Unknown fix", counted: false, task: "check 01" }];
  const count = Number(accepted);
  const results = { ...RESULTS, issues, foundWhileFixing: [], summary: { ...RESULTS.summary, issues: 1, reported: count, results: { fixed: count } },
    invalid: [{ entry: `issues[${count}] C-1 (TASK-001)`, problems: ["Duplicate entry"] }] };
  stubControlPlane(routes({ "GET /handoff/runs/run-1/results": { results } }));
  visit("?run=run-1&view=results");
  render(<App />);
  await screen.findByText("Review invalid result");
  expect(screen.queryAllByRole("region", { name: /^Fixed ·/u }).map((group) => group.querySelectorAll("li").length)).toEqual(accepted ? [1] : []);
  expect(screen.queryByText(/checked after the tasks/u)).toBeNull();
  expect(screen.queryAllByText(/The tasks' 1 issue: 1 fixed/u)).toHaveLength(count);
  fireEvent.click(screen.getByText("Review invalid result"));
  const rejected = screen.getByText("Duplicate entry").closest("ul");
  expect(rejected?.querySelectorAll("li")).toHaveLength(2);
  expect(rejected?.textContent).toContain("C-99");
  expect(rejected?.textContent).toContain("Not counted");
});
