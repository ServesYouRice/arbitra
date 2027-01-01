// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PlanOutline, PlanResultRecord } from "../../src/api/runs.js";
import { App } from "../../src/app/App.js";
import { distinctRepositoryLabels, formatTime } from "../../src/app/format.js";
import { groupFindingLocationsAndEvidence } from "../../src/pages/run/issues.js";
import { firstIncompleteTaskId } from "../../src/pages/run/plan-progress.js";
import type { PersistedFinding } from "../../src/views/issue-board/model.js";
import { address, stubBrowser, stubControlPlane, visit } from "../support.js";
import { ARTIFACT_CONTENT } from "../views/fixtures.js";
import { artifactRoutes, BALANCED_WORKFLOW, discoveryProgress, EMPTY_TRACES, FEATURE_WORKFLOW, listItem, metrics, MODEL_CONFIGURATION, modelOverview, overview, resource } from "./fixtures.js";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  visit("");
  localStorage.clear();
  Object.defineProperty(window, "scrollY", { value: 0, configurable: true, writable: true });
  Reflect.deleteProperty(Element.prototype, "scrollIntoView");
});

const AFTER_CHECK = { timeout: 3_000 };

describe("Finding 12 · Empty Runs and repository-first history", () => {
  it("disambiguates similarly named repositories with minimal parent segments", () => {
    const labels = distinctRepositoryLabels(["/work/alpha/app", "/work/beta/app", "/work/team-1/web/service", "/work/team-2/web/service", "/work/solo"]);
    expect(labels.get("/work/alpha/app")).toBe("alpha/app");
    expect(labels.get("/work/beta/app")).toBe("beta/app");
    expect(labels.get("/work/team-1/web/service")).toBe("team-1/web/service");
    expect(labels.get("/work/team-2/web/service")).toBe("team-2/web/service");
    expect(labels.get("/work/solo")).toBe("solo");
  });

  it("shows repository name before short run ID and distinguishes colliding basenames in Runs history", async () => {
    stubBrowser();
    stubControlPlane({
      "GET /repositories/selected": { repository: "/work/alpha/app" },
      "GET /runs": [
        listItem({ runId: "run-11111111-a", repository: "/work/alpha/app" }),
        listItem({ runId: "run-22222222-b", repository: "/work/beta/app" }),
      ],
    });
    render(<App />);
    const table = await screen.findByRole("table", { name: "runs" });
    const rows = within(table).getAllByRole("row").slice(1);
    const firstCell = within(rows[0] as HTMLElement).getAllByRole("cell")[0]?.textContent ?? "";
    const secondCell = within(rows[1] as HTMLElement).getAllByRole("cell")[0]?.textContent ?? "";
    expect(firstCell.indexOf("alpha/app")).toBe(0);
    expect(firstCell.indexOf("11111111")).toBeGreaterThan(firstCell.indexOf("alpha/app"));
    expect(secondCell.indexOf("beta/app")).toBe(0);
    expect(secondCell.indexOf("22222222")).toBeGreaterThan(secondCell.indexOf("beta/app"));
  });
});

describe("Finding 13 · Compact New audit first screen and Check again when blocked", () => {
  const BASE = {
    "GET /configurations": [],
    "GET /repositories/selected": { repository: "/work/fixture" },
    "GET /workflows": { graphs: [], templates: [] },
  };
  const FILES = [
    { path: "src/app.ts", lines: 400, test: false, leftOut: false },
    { path: "src/app.test.ts", lines: 100, test: true, leftOut: false },
  ];
  const READY = {
    valid: true, ready: true, mode: "audit", preset: "audit-two-finders", modelBacked: true, diagnostics: [], repository: "/work/fixture", estimateError: null,
    estimate: { estimate: { files: 2, lines: 500, nodes: 7, auditors: 2, providerCalls: null, costUsd: null, currency: null, basis: "configured" }, read: { complete: true, files: FILES }, suggestedLeaveOut: [], agentInstructions: { sent: true, paths: ["AGENTS.md"] }, gate: "clear" },
  };
  const CLAUDE_CLI = { transport: "claude-code-cli", name: "Claude Code", path: "/bin/claude", version: "2.1.0", state: "ready", note: "signed in", fix: null };
  const CODEX_CLI = { transport: "codex-cli", name: "Codex CLI", path: "/bin/codex", version: "0.162.1", state: "ready", note: "signed in", fix: null };
  const SIGNED_IN = { build: "test", checkedAt: "2026-12-12T10:00:00.000Z", apiKeys: {}, clis: [CLAUDE_CLI, CODEX_CLI] };
  const NOT_READ = { checkedAt: "2026-12-12T10:00:00.000Z", codex: { state: "not_read", reason: "unavailable" }, claude: { state: "not_read", reason: "unavailable" } };

  it("folds estimation assumptions behind 'How we estimated this' and shows payment and budget on the first screen", async () => {
    stubBrowser();
    stubControlPlane({ ...BASE, "GET /diagnostics/environment": SIGNED_IN, "GET /diagnostics/usage-windows": NOT_READ, "POST /preflight": READY });
    visit("?page=new-run");
    render(<App />);
    await screen.findByRole("heading", { level: 2, name: "Just go" });
    fireEvent.change(screen.getByRole("combobox", { name: "project folder" }), { target: { value: "/work/fixture" } });
    await screen.findByText("Ready to start.", {}, AFTER_CHECK);
    const how = screen.getByText("How we estimated this").closest("details");
    expect(how).not.toBeNull();
    expect(how?.open).toBe(false);
    expect(screen.getByText(/Subscriptions only · no paid fallback/u)).toBeTruthy();
  });

  it("switches the primary button to 'Check again' while visibly blocked and re-runs checks on click", async () => {
    stubBrowser();
    let blocked = true;
    const missingClaude = { ...SIGNED_IN, clis: [{ ...CLAUDE_CLI, state: "not_signed_in", note: "not signed in" }, CODEX_CLI] };
    const calls = stubControlPlane({
      ...BASE,
      "GET /diagnostics/environment*": () => (blocked ? missingClaude : SIGNED_IN),
      "GET /diagnostics/usage-windows*": NOT_READ,
      "POST /preflight": () => (blocked ? { ...READY, ready: false, diagnostics: [{ code: "SUBSCRIPTION_CLI_NOT_SIGNED_IN:claude-code", severity: "error", scope: "environment", path: "$environment", message: "Claude Code is not signed in." }] } : READY),
    });
    visit("?page=new-run");
    render(<App />);
    await screen.findByRole("heading", { level: 2, name: "Just go" });
    fireEvent.change(screen.getByRole("combobox", { name: "project folder" }), { target: { value: "/work/fixture" } });
    // Until the check has run, "Check again" is only the small button beside the subscriptions.
    const recheck = await waitFor(() => {
      const primary = screen.getAllByRole("button", { name: "Check again" }).find((button) => button.className.includes("button--primary"));
      if (primary === undefined) throw new Error("NOT_PRIMARY_YET");
      return primary;
    }, AFTER_CHECK);
    expect(screen.queryByRole("button", { name: "Start audit" })).toBeNull();
    blocked = false;
    fireEvent.click(recheck);
    expect(await screen.findByRole("button", { name: "Start audit" }, AFTER_CHECK)).toBeTruthy();
    expect(calls.some((call) => call.startsWith("GET /diagnostics/environment?refresh=1"))).toBe(true);
  });
});

describe("Finding 16 · Running view: retry time, remaining budget, and no empty panels", () => {
  it("shows remaining budget, provider wait retry time, active finder status, and hides empty Found so far panel", async () => {
    stubBrowser();
    const until = new Date(Date.now() + 20 * 60_000).toISOString();
    const resetsAt = new Date(Date.now() + 19 * 60_000).toISOString();
    const waitEvent = { t: "model_waiting", runId: "run-1", profile: "auditor-b", resetsAt, until, at: new Date().toISOString() };
    class StreamWithWait {
      onmessage: ((event: { readonly data: string }) => void) | null = null;
      onerror: unknown = null;
      constructor(readonly url: string) {
        setTimeout(() => { this.onmessage?.({ data: JSON.stringify(waitEvent) }); }, 0);
      }
      addEventListener(): void {}
      close(): void {}
    }
    vi.stubGlobal("ResizeObserver", class { observe(): void {} unobserve(): void {} disconnect(): void {} });
    vi.stubGlobal("EventSource", StreamWithWait);
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, addEventListener: () => undefined, removeEventListener: () => undefined }));

    const configWithCap = {
      ...MODEL_CONFIGURATION,
      workflow: {
        ...(MODEL_CONFIGURATION["workflow"] as Readonly<Record<string, unknown>>),
        modelExecution: {
          ...((MODEL_CONFIGURATION["workflow"] as Readonly<Record<string, unknown>>)["modelExecution"] as Readonly<Record<string, unknown>>),
          maximumCostUsd: { "auditor-a": 100 },
        },
      },
    };
    const zeroFound = discoveryProgress({
      found: { total: 0, bySeverity: { critical: 0, high: 0, medium: 0, low: 0, informational: 0 }, items: [] },
      tokens: { used: 5_000_000, callsWithoutUsage: 0, limit: 65_000_000 },
    });
    stubControlPlane({
      "GET /runs/run-1": resource({ state: "DISCOVERY_RUNNING", resumable: true, workflow: BALANCED_WORKFLOW }),
      "GET /runs/run-1/overview": modelOverview({ state: "DISCOVERY_RUNNING", gate: null, live: true, configuration: configWithCap }),
      "GET /runs/run-1/progress": zeroFound,
      ...artifactRoutes("run-1", { "model-routes": { spentUsd: { "auditor-a": 25 } } }),
    });
    visit("?run=run-1");
    render(<App />);
    const now = await screen.findByRole("region", { name: "now" });
    expect(await within(now).findByText(/60M tokens remaining/u)).toBeTruthy();
    expect(await within(now).findByText(/\$75\.00 of \$100 remaining \(Opus 5\.5\)/u)).toBeTruthy();
    const wait = await within(now).findByRole("group", { name: "provider wait" });
    expect(wait.textContent).toContain("Provider wait");
    expect(wait.textContent).toContain(`resets at ${formatTime(resetsAt)}`);
    expect(wait.textContent).toContain(`waits and goes on at ${formatTime(until)}`);
    // Said once: the open wait is not repeated among the model switches.
    expect(screen.queryByRole("list", { name: "model switches" })).toBeNull();
    expect(wait.textContent).toContain("Still working: Opus 5.5 · xhigh");
    // Empty Found so far panel stays hidden when zero issues have been found yet.
    expect(screen.queryByRole("region", { name: "Found so far · not checked yet" })).toBeNull();
  });

  it("hides empty Feature outcome panel while a Feature run is still running", async () => {
    stubBrowser();
    stubControlPlane({
      "GET /runs/run-f": resource({ runId: "run-f", state: "CREATED", resumable: true, workflow: FEATURE_WORKFLOW }),
      "GET /runs/run-f/overview": overview({ runId: "run-f", mode: "feature", workflowId: "feature-simple", state: "CREATED", gate: null, live: true }),
      "GET /runs/run-f/progress": discoveryProgress({ runId: "run-f", state: "CREATED", auditors: [] }),
      "GET /runs/run-f/requirements": null,
      ...artifactRoutes("run-f", {}),
    });
    visit("?run=run-f");
    render(<App />);
    await screen.findByRole("region", { name: "now" });
    expect(screen.queryByRole("region", { name: "Requirements and handoff" })).toBeNull();
    expect(screen.queryByText("No outcome was recorded.")).toBeNull();
  });
});

describe("Finding 17 · Blocking decisions above Save, draft plans, and compact Plan tab", () => {
  it.each([
    ["pending", "Reading the completion check"],
    ["failed", "The completion check could not be read"],
    ["running", "Reading the completion check"],
    ["missing", "The completion check was not recorded"],
    ["blocking_critic_feedback", "Draft plan"],
    ["degraded_critic_coverage", "Draft plan"],
    ["question", "Draft plan"],
  ])("shows the audit plan with a %s completion check", async (scenario, title) => {
    stubBrowser();
    const clean = { ...(ARTIFACT_CONTENT["plan-ir"] as Readonly<Record<string, unknown>>), unresolvedQuestions: [] };
    stubControlPlane({
      "GET /runs/run-1": resource(),
      "GET /runs/run-1/overview": () => {
        if (scenario === "pending") return new Promise(() => {});
        if (scenario === "failed" || scenario === "question") return new Response("{}", { status: 503 });
        if (scenario === "running") return overview({ state: "RUNNING", gate: null });
        return overview({ gate: scenario === "missing" ? null : { status: "failed", reasons: [scenario] } });
      },
      "GET /runs/run-1/metrics": metrics(),
      "GET /handoff/runs/run-1": { saved: [] },
      ...artifactRoutes("run-1", { ...ARTIFACT_CONTENT, "plan-ir": scenario === "question" ? ARTIFACT_CONTENT["plan-ir"] : clean }),
    });
    visit("?run=run-1");
    render(<App />);
    if (scenario === "pending") {
      expect(await screen.findByText("loading the run")).toBeTruthy();
      expect(screen.queryByText(/The plan is ready/)).toBeNull();
      return;
    }
    const card = await screen.findByRole("region", { name: /1 task for 1 issue/ });
    await waitFor(() => expect(within(card).getByRole("heading").textContent).toContain(title));
    expect(within(card).getByRole("button", { name: "Save the plan into the project" })).toBeTruthy();
  });

  it("shows 'The plan is ready' above 'Needs you' when review is complete with no blockers or coverage gaps", async () => {
    stubBrowser();
    const cleanPlan = { ...(ARTIFACT_CONTENT["plan-ir"] as Readonly<Record<string, unknown>>), unresolvedQuestions: [] };
    stubControlPlane({
      "GET /runs/run-1": resource(),
      "GET /runs/run-1/overview": overview({ gate: { status: "passed", reasons: [] } }),
      "GET /runs/run-1/metrics": metrics({ confirmedYield: { ...(metrics()["confirmedYield"] as Readonly<Record<string, unknown>>), unsettled: 0 } }),
      "GET /handoff/runs/run-1": { saved: [] },
      ...artifactRoutes("run-1", { ...ARTIFACT_CONTENT, "plan-ir": cleanPlan }),
    });
    visit("?run=run-1");
    render(<App />);
    expect(await screen.findByRole("region", { name: "The plan is ready · 1 task for 1 issue" })).toBeTruthy();
    const sections = [...document.querySelectorAll("main .summary > section")].slice(0, 3).map((el) => el.getAttribute("aria-labelledby"));
    expect(sections).toEqual(["worry-title", "plan-card-title", "needs-title"]);
  });

  it("renders a compact action row on the Plan tab", async () => {
    stubBrowser();
    const outline: PlanOutline = {
      questions: [],
      tasks: [{ id: "TASK-001", title: "Enforce the role guard", tier: "frontier", folder: "1-strong-model", after: [], sameFilesAs: [], issues: ["issue-1"] }],
      checks: [], checksFolder: "4-unsure", alsoFound: 0, unverified: 0,
    };
    stubControlPlane({
      "GET /runs/run-1": resource(),
      "GET /runs/run-1/overview": overview(),
      "GET /handoff/runs/run-1": { saved: [] },
      "GET /handoff/runs/run-1/outline": outline,
      "GET /handoff/runs/run-1/results": { results: null },
      ...artifactRoutes("run-1"),
    });
    visit("?run=run-1&view=plan");
    render(<App />);
    const card = await screen.findByRole("region", { name: "Draft plan · 1 task for 1 issue" });
    expect(card.className).toContain("plan-card--compact");
    expect(within(card).getByRole("button", { name: "Save the plan into the project" })).toBeTruthy();
  });
});

describe("Finding 18 · Group identical issue locations and evidence with provenance", () => {
  it("resolves duplicate local location IDs per finding first, groups identical path/range/text, and retains conflicting excerpts", () => {
    const linked: readonly PersistedFinding[] = [
      { sourceFindingId: "auditor-a/f1", category: "SECURITY", title: "Missing check", severity: "high", status: "confirmed", productionBlocker: false,
        locations: [{ id: "loc-1", path: "src/auth.ts", startLine: 10, endLine: 20 }],
        evidence: [{ id: "ev-1", text: "if (!user) return;", locationIds: ["loc-1"] }] },
      { sourceFindingId: "auditor-b/f2", category: "SECURITY", title: "Missing check", severity: "high", status: "confirmed", productionBlocker: false,
        locations: [{ id: "loc-1", path: "src/auth.ts", startLine: 10, endLine: 20 }],
        evidence: [{ id: "ev-1", text: "if (!user) return;", locationIds: ["loc-1"] }] },
      { sourceFindingId: "auditor-c/f3", category: "SECURITY", title: "Missing check", severity: "high", status: "confirmed", productionBlocker: false,
        locations: [{ id: "loc-1", path: "src/auth.ts", startLine: 10, endLine: 20 }],
        evidence: [
          { id: "ev-1", text: "if (!user) return;", locationIds: ["loc-1"] },
          { id: "ev-2", text: "different conflicting excerpt at same line", locationIds: ["loc-1"] },
        ] },
      { sourceFindingId: "auditor-a/f4", category: "SECURITY", title: "Missing check", severity: "high", status: "confirmed", productionBlocker: false,
        locations: [{ id: "loc-1", path: "src/other.ts", startLine: 5, endLine: 8 }],
        evidence: [{ id: "ev-1", text: "other file excerpt", locationIds: ["loc-1"] }] },
    ];
    const grouped = groupFindingLocationsAndEvidence(linked, (id) => id.split("/")[0] ?? id);
    expect(grouped.places).toHaveLength(2);
    expect(grouped.groupedPlaces[0]?.reports).toHaveLength(3);
    expect(grouped.groupedPlaces[1]?.location.path).toBe("src/other.ts");
    // 3 identical excerpts collapse into 1 entry with 3 reports; conflicting excerpt and other-file excerpt remain separate.
    expect(grouped.evidence).toHaveLength(3);
    expect(grouped.evidence[0]?.reports).toHaveLength(3);
    expect(grouped.evidence[0]?.places).toEqual(["src/auth.ts:10–20"]);
    expect(grouped.evidence[1]?.text).toBe("different conflicting excerpt at same line");
    expect(grouped.evidence[2]?.places).toEqual(["src/other.ts:5–8"]);
  });

  it("groups equal citation sets regardless of order without losing unresolved excerpts", () => {
    const common = { category: "SECURITY", title: "Missing check", severity: "high", status: "confirmed", productionBlocker: false } as const;
    const linked: PersistedFinding[] = [
      { ...common, sourceFindingId: "first", locations: [{ id: "a", path: "x.ts", startLine: 1, endLine: 2 }],
        evidence: [{ id: "1", text: "same", locationIds: ["a", "missing", "b", "a"] },
          { id: "2", text: "same", locationIds: ["a"] }, { id: "3", text: "unknown", locationIds: ["missing"] }] },
      { ...common, sourceFindingId: "second", locations: [{ id: "b", path: "y.ts", startLine: 4, endLine: 6 }],
        evidence: [{ id: "4", text: " same ", locationIds: ["b", "a"] }] },
    ];
    const { evidence } = groupFindingLocationsAndEvidence(linked, id => id);
    expect(evidence).toMatchObject([
      { text: "same", places: ["x.ts:1–2", "y.ts:4–6"], reports: [{ evidenceId: "1" }, { evidenceId: "4" }] },
      { text: "same", places: ["x.ts:1–2"], reports: [{ evidenceId: "2" }] },
      { text: "unknown", places: [] },
    ]);
  });

  it.each([1, 2])("shows %i cited locations and deduplicates evidence with expandable provenance in the drawer", async count => {
    stubBrowser();
    const identical = (id: string): PersistedFinding => ({
      sourceFindingId: id, category: "SECURITY", title: "Duplicate place issue", severity: "high", status: "confirmed", productionBlocker: false,
      locations: [{ id: "loc-1", path: "src/auth.ts", startLine: 10, endLine: 20 }, ...(count === 2 ? [{ id: "loc-2", path: "src/helper.ts", startLine: 2, endLine: 3 }] : [])],
      evidence: [{ id: "ev-1", text: "exact same excerpt", locationIds: count === 1 ? ["loc-1"] : ["loc-1", "loc-2"] }],
    });
    const findings = [identical("auditor-a/f1"), identical("auditor-b/f2"), identical("auditor-c/f3")];
    const issues = [{
      candidateId: "C-dup", claim: { trust: "untrusted_data", title: "Duplicate place issue", description: "Reported three times." },
      severity: "high", blocker: false, disposition: "accepted", consensusClaim: null, supportCount: 3, reviewDenominator: 3,
      dissent: [], counterEvidence: [], sourceFindingIds: ["auditor-a/f1", "auditor-b/f2", "auditor-c/f3"], verificationOutcome: "CONFIRMED",
      coverage: { reviewedBy: [], missingReviewers: [] }, singleSource: false,
    }];
    stubControlPlane({
      "GET /runs/run-1": resource({ workflow: BALANCED_WORKFLOW }),
      "GET /runs/run-1/overview": modelOverview(),
      "GET /runs/run-1/traces*": EMPTY_TRACES,
      ...artifactRoutes("run-1", {
        "canonical-issues": { schemaVersion: 1, issues, minorityFindingIds: [], limitations: [], coverage: { complete: true, securityCoverage: { degraded: false, reason: null }, suppressionCandidates: [], unexaminedSurfaces: [] }, summary: { auditorCount: 3, sourceFindingCount: 3, acceptedCount: 1, rejectedCount: 0, unresolvedCount: 0, singleSourceCount: 0 } },
        "source-findings": findings,
      }),
    });
    visit("?run=run-1&view=issues");
    render(<App />);
    const row = (await screen.findByText("Duplicate place issue")).closest("li") as HTMLElement;
    if (count === 1) {
      expect(row.textContent).toContain("src/auth.ts:10 · 1 location · 3 reports");
      expect(row.textContent).not.toContain("more places");
    }
    fireEvent.click(within(row).getByRole("button", { name: "Review evidence: Duplicate place issue" }));
    const drawer = await screen.findByRole("complementary", { name: "details · issue C-dup" });
    expect(drawer.querySelectorAll(".issue-panel__quote")).toHaveLength(1);
    const heading = drawer.querySelector(".issue-panel__evidence .data")?.textContent;
    expect(heading).toBe(count === 1 ? "src/auth.ts:10–20 · 1 location · 3 reports" : "Cited places · src/auth.ts:10–20, src/helper.ts:2–3 · 2 locations · 3 reports");
    expect(within(drawer).getByText("Provenance · 3 reports")).toBeTruthy();
  });
});

describe("Finding 19 · State-following actions and preserved filters, scroll and selection", () => {
  const COUNT = 250;
  const tid = (n: number): string => `TASK-${String(n).padStart(3, "0")}`;
  const cid = (n: number): string => `C-${String(n).padStart(3, "0")}`;
  const tasks = Array.from({ length: COUNT }, (_, index) => {
    const n = index + 1;
    const tier: "frontier" | "balanced" | "fast" = n <= 20 ? "frontier" : n <= 200 ? "balanced" : "fast";
    return {
      id: tid(n), title: `Fix defect ${n}`, tier, folder: "2-balanced-model",
      after: n > 1 && n % 25 === 0 ? [tid(n - 1)] : [],
      sameFilesAs: n === 151 ? [tid(150)] : [],
      issues: [cid(n)],
    };
  });
  const plan = {
    id: "plan-big", title: "Big plan", mode: "audit", acceptedIssueIds: tasks.map(({ issues }) => issues[0] ?? ""),
    validationContract: { validation: [] }, taskGraph: [], routingRecommendations: [],
    traceability: { issueToValidation: [], requirementLinks: { links: [] } },
    premiseReport: { status: "null", interpretation: "smoke_test_only_not_proof", limitations: [] },
    unresolvedQuestions: [],
    tasks: tasks.map((task) => ({
      id: task.id, title: task.title, goal: { objective: task.title, doneWhen: [] },
      addresses: { issues: task.issues, validation: [], requirements: [] },
      routing: { capability: task.tier, effort: "medium", reason: [] },
      dependencies: { dependsOn: task.after, blocks: [], conflictsWith: [] },
      scope: { likelyFiles: [`src/mod-${task.id}.ts`] }, acceptanceCriteria: [],
    })),
  };
  const outline: PlanOutline = { questions: [], tasks, checks: [], checksFolder: "4-unsure", alsoFound: 0, unverified: 0 };
  const partialResults: PlanResultRecord = {
    directory: "/work/app/.arbitra/plans/run-1", relative: ".arbitra/plans/run-1", modifiedAt: "2026-12-12T10:00:00.000Z",
    summary: { issues: COUNT, reported: 150, results: { fixed: 150 }, provenByFailingTest: 150, notProvenByTest: 0, checkedEndToEnd: 0, foundWhileFixing: { reported: 0, provenByFailingTest: 0 }, invalid: 1 },
    // Task 151 says fixed and names no test, as the server gives it: kept among the entries, not counted, and listed by its label.
    issues: tasks.slice(0, 151).map((task, index) => ({
      issue: task.issues[0] ?? "", title: task.title, severity: "medium", task: task.id, result: "fixed", failedBefore: true, test: index === 150 ? null : "test/a.test.ts", proof: "passed", checkedEndToEnd: null, counted: index !== 150,
    })),
    foundWhileFixing: [],
    invalid: [{ entry: `issues[150] ${cid(151)} (${tid(151)})`, problems: ["failedBefore is true, but test is empty: name the test's file and the test."] }],
  };
  const issueSet = {
    schemaVersion: 1,
    issues: tasks.slice(0, 10).map((task, idx) => ({
      candidateId: task.issues[0] ?? "",
      claim: { trust: "untrusted_data", title: `Issue ${idx + 1}`, description: `Description ${idx + 1}` },
      severity: idx === 0 ? "critical" : "medium", blocker: false, disposition: "accepted", consensusClaim: null, supportCount: 2, reviewDenominator: 2,
      dissent: [], counterEvidence: [], sourceFindingIds: [], verificationOutcome: "CONFIRMED",
      coverage: { reviewedBy: [], missingReviewers: [] }, singleSource: false,
    })),
    minorityFindingIds: [], limitations: [],
    coverage: { complete: true, securityCoverage: { degraded: false, reason: null }, suppressionCandidates: [], unexaminedSurfaces: [] },
    summary: { auditorCount: 2, sourceFindingCount: 10, acceptedCount: 10, rejectedCount: 0, unresolvedCount: 0, singleSourceCount: 0 },
  };

  it("identifies first incomplete task across 250 partially executed tasks and navigates directly to it", async () => {
    expect(firstIncompleteTaskId(outline, partialResults)).toBe("TASK-151");
    stubBrowser();
    stubControlPlane({
      "GET /runs/run-1": resource({ workflow: BALANCED_WORKFLOW }),
      "GET /runs/run-1/overview": modelOverview(),
      "GET /runs/run-1/traces*": EMPTY_TRACES,
      "GET /handoff/runs/run-1": { saved: [] },
      "GET /handoff/runs/run-1/outline": outline,
      "GET /handoff/runs/run-1/results": { results: partialResults },
      ...artifactRoutes("run-1", { "plan-ir": plan, "canonical-issues": issueSet, "source-findings": [] }),
    });
    visit("?run=run-1&view=plan");
    render(<App />);
    const next = await screen.findByRole("region", { name: "next step" });
    expect(within(next).getByRole("link", { name: "Review invalid result" }).getAttribute("href")).toBe("/?run=run-1&view=results");
    fireEvent.click(within(next).getByRole("button", { name: "Continue at first incomplete task" }));
    expect(await screen.findByRole("complementary", { name: "details · task TASK-151" })).toBeTruthy();
    expect(address().get("item")).toBe("trace:task:TASK-151");
  });

  it("preserves filters, selection and scroll position when navigating between tabs and returning", async () => {
    stubBrowser();
    const scrollTo = vi.fn();
    vi.stubGlobal("scrollTo", scrollTo);
    Object.defineProperty(window, "scrollY", { value: 420, configurable: true, writable: true });
    stubControlPlane({
      "GET /runs/run-1": resource({ workflow: BALANCED_WORKFLOW }),
      "GET /runs/run-1/overview": modelOverview(),
      "GET /runs/run-1/traces*": EMPTY_TRACES,
      "GET /handoff/runs/run-1": { saved: [] },
      "GET /handoff/runs/run-1/outline": outline,
      "GET /handoff/runs/run-1/results": { results: partialResults },
      ...artifactRoutes("run-1", { "plan-ir": plan, "canonical-issues": issueSet, "source-findings": [] }),
    });
    visit("?run=run-1&view=issues");
    render(<App />);
    await screen.findByRole("tabpanel", { name: "confirmed issues" });
    const find = screen.getByRole("searchbox", { name: "Find" }) as HTMLInputElement;
    fireEvent.change(find, { target: { value: "Issue 1" } });
    fireEvent.click(screen.getByRole("button", { name: "Issue 1" }));
    await screen.findByRole("complementary", { name: "details · issue C-001" });
    // Navigate away to Plan tab, apply a Plan filter, then return to Issues tab.
    fireEvent.click(within(screen.getByRole("navigation", { name: "run views" })).getByRole("link", { name: "Plan" }));
    const planFind = await screen.findByRole("searchbox", { name: "Find" }) as HTMLInputElement;
    // The short Plan view is at the top. Returning to Issues must actually move the window.
    Object.defineProperty(window, "scrollY", { value: 0, configurable: true, writable: true });
    fireEvent.scroll(window);
    fireEvent.change(planFind, { target: { value: "TASK-151" } });
    fireEvent.click(within(screen.getByRole("navigation", { name: "run views" })).getByRole("link", { name: "Issues" }));
    await waitFor(() => expect((screen.getByRole("searchbox", { name: "Find" }) as HTMLInputElement).value).toBe("Issue 1"));
    expect(await screen.findByRole("complementary", { name: "details · issue C-001" })).toBeTruthy();
    expect(scrollTo).toHaveBeenCalledWith(0, 420);
    // Return to Plan tab and confirm its filter survived too.
    fireEvent.click(within(screen.getByRole("navigation", { name: "run views" })).getByRole("link", { name: "Plan" }));
    await waitFor(() => expect((screen.getByRole("searchbox", { name: "Find" }) as HTMLInputElement).value).toBe("TASK-151"));
  });
});

describe("Finding 21 · Active run tab scrolled into view with overflow cues", () => {
  it("scrolls the active tab into view and reveals overflow cue buttons when tabs overflow horizontally", async () => {
    stubBrowser();
    stubControlPlane({
      "GET /runs/run-1": resource(),
      "GET /runs/run-1/overview": overview(),
      "GET /runs/run-1/metrics": metrics(),
      ...artifactRoutes("run-1"),
    });
    visit("?run=run-1&view=how-it-ran");
    render(<App />);
    const nav = await screen.findByRole("navigation", { name: "run views" });
    Object.defineProperty(nav, "clientWidth", { value: 260, configurable: true });
    Object.defineProperty(nav, "scrollWidth", { value: 500, configurable: true });
    const howItRan = within(nav).getByRole("link", { name: "How it ran" });
    Object.defineProperty(howItRan, "offsetLeft", { value: 400, configurable: true });
    Object.defineProperty(howItRan, "offsetWidth", { value: 100, configurable: true });
    fireEvent(window, new Event("resize"));
    await waitFor(() => expect(nav.scrollLeft).toBe(240));
    expect(screen.getByRole("button", { name: "more tabs to the left" })).toBeTruthy();
    // Keyboard focus on the first tab scrolls it back into view.
    const summary = within(nav).getByRole("link", { name: "Summary" });
    Object.defineProperty(summary, "offsetLeft", { value: 0, configurable: true });
    Object.defineProperty(summary, "offsetWidth", { value: 80, configurable: true });
    fireEvent.focus(summary);
    await waitFor(() => expect(nav.scrollLeft).toBe(0));
    expect(screen.getByRole("button", { name: "more tabs to the right" })).toBeTruthy();
  });
});
