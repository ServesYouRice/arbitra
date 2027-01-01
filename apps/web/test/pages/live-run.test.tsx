// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RunProgress } from "../../src/api/runs.js";
import { App } from "../../src/app/App.js";
import { formatTime } from "../../src/app/format.js";
import { helperWords, limitWaits, limitWaitWords } from "../../src/app/words.js";
import { stageNotes, stageWaits } from "../../src/pages/run/facts.js";
import { json, stubBrowser, stubControlPlane, visit } from "../support.js";
import { artifactRoutes, BALANCED_WORKFLOW, discoveryProgress, EMPTY_TRACES, finishedProgress, MODEL_CONFIGURATION, modelOverview, resource } from "./fixtures.js";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); visit(""); });

/** The run's event stream, which the test feeds. */
function eventStream(): { readonly emit: (event: unknown) => void } {
  const sources: { onmessage: ((message: { data: string }) => void) | null }[] = [];
  class Source { onmessage: ((message: { data: string }) => void) | null = null; onerror: unknown = null; constructor(readonly url: string) { sources.push(this); } addEventListener(): void {} close(): void {} }
  vi.stubGlobal("EventSource", Source);
  return { emit: (event) => { act(() => { sources.at(-1)?.onmessage?.({ data: JSON.stringify(event) }); }); } };
}

const ahead = (minutes: number): string => new Date(Date.now() + minutes * 60_000).toISOString();
const ago = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString();
/** Opus through an API key with Claude Code as its fallback, beside GPT through Codex. */
const WITH_FALLBACK = {
  ...MODEL_CONFIGURATION,
  models: { ...MODEL_CONFIGURATION["models"] as object, "fallback-auditor-a": { provider: "anthropic", modelId: "claude-opus-5-5", family: "anthropic", transport: "claude-code-cli", capabilityTier: "frontier", independenceGroup: "anthropic" } },
  workflow: { modelExecution: { ...(MODEL_CONFIGURATION["workflow"] as { modelExecution: object }).modelExecution, fallbacks: { "auditor-a": "fallback-auditor-a" } } },
};
/** Twelve minutes into the check: the finders and the merge done, 142 of 691 issues answered. */
function verifyingProgress(verification: { readonly checked: number; readonly total: number } | null = { checked: 142, total: 691 }) {
  const finished = finishedProgress();
  return finishedProgress({ state: "VERIFYING", live: true, run: { elapsedMs: 0, runningSince: ago(110), startedAt: ago(110), endedAt: null }, verification,
    stages: finished.stages.map((stage) => stage.nodeId === "verification" ? { ...stage, status: "running" as const, elapsedMs: 0, runningSince: ago(12), endedAt: null }
      : stage.nodeId === "planner" || stage.nodeId === "critic" ? { ...stage, status: "waiting" as const, elapsedMs: 0, calls: 0, tokens: 0 } : stage) });
}
const routes = (progress: unknown, state = "VERIFYING") => ({ "GET /runs/run-1": resource({ state, resumable: true, workflow: BALANCED_WORKFLOW }), "GET /runs/run-1/overview": modelOverview({ state, gate: null, live: true }),
  "GET /runs/run-1/progress": progress, "GET /runs/run-1/traces*": EMPTY_TRACES, ...artifactRoutes("run-1", {}) });

describe("a live run's progress, on its stages", () => {
  it("counts the issues the check has answered under its stage while it works", async () => {
    stubBrowser();
    stubControlPlane(routes(verifyingProgress()));
    visit("?run=run-1");
    render(<App />);
    const stages = await screen.findByRole("group", { name: "stages" });
    expect(await within(stages).findByRole("button", { name: "Check each issue · running · 0:12 · Opus 5.5 · high · 142 of 691 checked" })).toBeTruthy();
    // The finders keep what they read.
    expect(within(stages).getAllByRole("button", { name: /^Find issues · done/u }).map((button) => button.getAttribute("aria-label"))).toEqual(["Find issues · done · 0:53 · Opus 5.5 · xhigh · 22 parts read", "Find issues · done · 0:41 · GPT-6.1 Sol · xhigh · 14 parts read, 1 declined"]);
  });

  it("says no count the records do not hold: none before the check starts, none from a server without it, and 1,000s grouped", () => {
    const workflow = BALANCED_WORKFLOW;
    const note = (progress: ReturnType<typeof verifyingProgress>) => stageNotes({ workflow, progress, preflight: null, critique: null }).get("verification");
    expect(note(verifyingProgress({ checked: 1_042, total: 1_691 }))).toBe("1,042 of 1,691 checked");
    expect(note(verifyingProgress(null))).toBeUndefined();
    expect(note(Object.fromEntries(Object.entries(verifyingProgress()).filter(([key]) => key !== "verification")) as RunProgress)).toBeUndefined();
    // A run paused between the merge and the check has not started checking.
    const waiting = verifyingProgress({ checked: 0, total: 691 });
    expect(note({ ...waiting, stages: waiting.stages.map((stage) => stage.nodeId === "verification" ? { ...stage, status: "waiting" as const } : stage) })).toBeUndefined();
    // Stopped part way, it says how far it got.
    expect(note({ ...waiting, state: "SUSPENDED_RATE_LIMIT", stages: waiting.stages.map((stage) => stage.nodeId === "verification" ? { ...stage, status: "stopped" as const } : stage) })).toBe("0 of 691 checked");
  });

  it("shows a model waiting in place for its usage limit on its finder's box, and how long until the reset beside the wait", async () => {
    // Observed live (a real-project audit, November 21, 2026): Sol sat idle two hours under a box that said only "running".
    stubBrowser(); const stream = eventStream();
    stubControlPlane(routes(discoveryProgress(), "DISCOVERY_RUNNING"));
    visit("?run=run-1");
    render(<App />);
    const stages = await screen.findByRole("group", { name: "stages" });
    await within(stages).findByRole("button", { name: /^Find issues · running · 1:05 · GPT-6\.1 Sol/u });
    const resetsAt = new Date(Date.now() + 14 * 60_000 + 30_000).toISOString(); const until = ahead(16);
    stream.emit({ t: "model_waiting", runId: "run-1", profile: "auditor-b", resetsAt, until, detail: "CLI_USAGE_LIMIT_REACHED", at: ago(1) });
    expect(await within(stages).findByRole("button", { name: `Find issues · running · 1:05 · GPT-6.1 Sol · xhigh · 14 parts read, 1 declined · waiting for its limit until ${formatTime(until)}` })).toBeTruthy();
    // The other finder goes on, and the later stages GPT-6.1 Sol plays a part in are not running yet.
    expect(within(stages).getByRole("button", { name: "Find issues · running · 1:05 · Opus 5.5 · xhigh · 22 parts read" })).toBeTruthy();
    expect(stages.querySelectorAll("[data-wait]")).toHaveLength(1);
    const waiting = screen.getByRole("group", { name: "provider wait" });
    expect(within(waiting).getByText(`Codex's limit for GPT-6.1 Sol resets at ${formatTime(resetsAt)} (in 14 min); GPT-6.1 Sol waits and goes on at ${formatTime(until)}, while the rest of the run goes on.`)).toBeTruthy();
    stream.emit({ t: "model_wait_ended", runId: "run-1", profile: "auditor-b", outcome: "went_on", at: until });
    await waitFor(() => expect(stages.querySelectorAll("[data-wait]")).toHaveLength(0));
  });

  it("closes interrupted waits on resume and starts a fresh wait for the same profile", () => {
    const first = { t: "model_waiting", runId: "run-1", profile: "auditor-b", resetsAt: ahead(10), until: ahead(11), at: ago(8) };
    const extended = { ...first, resetsAt: ahead(15), until: ahead(16), at: ago(7) };
    const resumed = { t: "run_transition", runId: "run-1", state: "CREATED", reason: "resumed", at: ago(5) };
    const history = [first, extended, { ...first, profile: "auditor-a" }, resumed];
    expect(limitWaits(history)).toMatchObject([
      { since: first.at, until: extended.until, outcome: "stopped", endedAt: resumed.at },
      { profile: "auditor-a", outcome: "stopped", endedAt: resumed.at },
    ]);
    expect(stageWaits({ events: history, configuration: WITH_FALLBACK, live: true }).size).toBe(0);
    const later = { ...first, at: ago(2) };
    expect(limitWaits([...history, later])[2]).toMatchObject({ profile: "auditor-b", since: later.at, outcome: null });
    expect(stageWaits({ events: [...history, later], configuration: WITH_FALLBACK, live: true }).has("auditor-b")).toBe(true);
  });

  it("removes stale provider and stage waits from the live Summary on resume", async () => {
    stubBrowser();
    const stream = eventStream();
    stubControlPlane(routes(discoveryProgress(), "DISCOVERY_RUNNING"));
    visit("?run=run-1");
    render(<App />);
    const stages = await screen.findByRole("group", { name: "stages" });
    stream.emit({ t: "model_waiting", runId: "run-1", profile: "auditor-b", resetsAt: ahead(10), until: ahead(11), at: ago(5) });
    await screen.findByRole("group", { name: "provider wait" });
    expect(stages.querySelectorAll("[data-wait]")).toHaveLength(1);
    stream.emit({ t: "run_transition", runId: "run-1", state: "CREATED", reason: "resumed", at: ago(2) });
    stream.emit({ t: "run_transition", runId: "run-1", state: "RUNNING", at: ago(1) });
    await waitFor(() => expect(screen.queryByRole("group", { name: "provider wait" })).toBeNull(), { timeout: 1500 });
    expect(stages.querySelectorAll("[data-wait]")).toHaveLength(0);
  });

  it("names the model on a box whose work went to a fallback that now waits, and only on stages it holds", () => {
    const until = ahead(30);
    const waiting = { t: "model_waiting", runId: "run-1", profile: "fallback-auditor-a", resetsAt: ahead(29), until, at: ago(1) };
    const switched = { t: "model_route_switched", runId: "run-1", from: "auditor-a", to: "fallback-auditor-a", reason: "credit_out", at: ago(5) };
    // Auditor A's work went to Claude Code when its credit ran out: its box, the check and the plan it is given wait.
    expect(Object.fromEntries(stageWaits({ events: [switched, waiting], configuration: WITH_FALLBACK, live: true }))).toEqual({
      "auditor-a": `Opus 5.5 waiting for its limit until ${formatTime(until)}`, consensus: `Opus 5.5 waiting for its limit until ${formatTime(until)}`,
      verification: `Opus 5.5 waiting for its limit until ${formatTime(until)}`, planner: `Opus 5.5 waiting for its limit until ${formatTime(until)}` });
    // Until its work went there, and once Auditor A's own limit has reset, the fallback's wait holds none of its stages.
    expect(stageWaits({ events: [waiting], configuration: WITH_FALLBACK, live: true }).size).toBe(0);
    expect(stageWaits({ events: [switched, { t: "model_route_switched", runId: "run-1", from: "fallback-auditor-a", to: "auditor-a", reason: "reset", at: ago(1) }, waiting], configuration: WITH_FALLBACK, live: true }).size).toBe(0);
    // A run this arbitra is not running waits on nothing here, and a wait that ended holds nothing.
    expect(stageWaits({ events: [switched, waiting], configuration: WITH_FALLBACK, live: false }).size).toBe(0);
    expect(stageWaits({ events: [switched, waiting, { t: "model_wait_ended", runId: "run-1", profile: "fallback-auditor-a", outcome: "went_on", at: until }], configuration: WITH_FALLBACK, live: true }).size).toBe(0);
  });

  it("says how long until a reset only while it is ahead", () => {
    const now = Date.parse("2026-11-21T11:13:00.000Z");
    const [wait] = limitWaits([{ t: "model_waiting", profile: "auditor-b", resetsAt: "2026-11-21T11:27:00.000Z", until: "2026-11-21T11:28:00.000Z", at: "2026-11-21T11:13:00.000Z" }]);
    if (wait === undefined) throw new Error("WAIT_ABSENT");
    const line = (at: number | undefined) => limitWaitWords(wait, "GPT-6.1 Sol", "Codex", true, at);
    expect(line(now)).toBe(`Codex's limit for GPT-6.1 Sol resets at ${formatTime("2026-11-21T11:27:00.000Z")} (in 14 min); GPT-6.1 Sol waits and goes on at ${formatTime("2026-11-21T11:28:00.000Z")}, while the rest of the run goes on.`);
    expect(line(Date.parse("2026-11-21T11:26:30.000Z"))).toMatch(/ \(in under a minute\); /u);
    expect(line(Date.parse("2026-11-21T11:27:30.000Z"))).not.toMatch(/\(in /u);
    expect(line(undefined)).not.toMatch(/\(in /u);
    const helper = [{ t: "helper_action", action: "wait", reason: "ProviderUsageLimitError: usage limit", kind: "resume-now", result: "The helper resumes the run a minute after the limit resets.", until: "2026-11-21T13:28:00.000Z" }];
    expect(helperWords(helper, true, "audit", now)).toEqual([`The helper waits until ${formatTime("2026-11-21T13:28:00.000Z")} (in 2 h 15). The helper resumes the run a minute after the limit resets.`]);
  });
});

describe("what a live run has found so far", () => {
  it("shows each live finding's severity in words, including expanded items", async () => {
    stubBrowser();
    const items = (["critical", "high", "medium", "low", "informational"] as const).map((severity, index) =>
      ({ title: `Issue ${index}`, severity, path: null, line: null, auditorId: "auditor-a" }));
    const bySeverity = { critical: 1, high: 1, medium: 1, low: 1, informational: 1 };
    stubControlPlane(routes(discoveryProgress({ found: { total: items.length, bySeverity, items } }), "DISCOVERY_RUNNING"));
    visit("?run=run-1");
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "All 5, not checked yet" }));
    const rows = within(screen.getByRole("list", { name: "issues found so far" })).getAllByRole("listitem");
    expect(rows.map((row) => row.dataset.severity)).toEqual(items.map(({ severity }) => severity));
    rows.forEach((row, index) => {
      expect(within(row).getByText(["critical", "high", "medium", "low", "info"][index] ?? "")).toBeTruthy();
    });
  });

  it("opens a long list twenty at a time, or all at once, and closes it again", async () => {
    stubBrowser();
    const items = Array.from({ length: 50 }, (_, index) => ({ title: `Issue ${index + 1}`, severity: "medium" as const, path: "src/a.ts", line: index + 1, auditorId: "auditor-a" }));
    stubControlPlane(routes(discoveryProgress({ found: { total: 50, bySeverity: { critical: 0, high: 0, medium: 50, low: 0, informational: 0 }, items } }), "DISCOVERY_RUNNING"));
    visit("?run=run-1");
    render(<App />);
    const found = await screen.findByRole("region", { name: "Found so far · not checked yet" });
    const shown = () => within(found).getAllByRole("listitem").length;
    expect(shown()).toBe(4);
    expect(within(found).queryByRole("button", { name: "Show fewer" })).toBeNull();
    fireEvent.click(within(found).getByRole("button", { name: "Show 20 more" }));
    expect(shown()).toBe(24);
    fireEvent.click(within(found).getByRole("button", { name: "Show 20 more" }));
    expect(shown()).toBe(44);
    // Six left: all of them is the next step.
    expect(within(found).queryByRole("button", { name: "Show 20 more" })).toBeNull();
    fireEvent.click(within(found).getByRole("button", { name: "All 50, not checked yet" }));
    expect(shown()).toBe(50);
    fireEvent.click(within(found).getByRole("button", { name: "Show fewer" }));
    expect(shown()).toBe(4);
    expect(within(found).getByRole("button", { name: "Show 20 more" })).toBeTruthy();
  });
});

describe("cancelling a working run from its header", () => {
  it("asks once more, keeps the run going on the safe choice, and asks afresh after the run stopped and went on", async () => {
    stubBrowser(); const stream = eventStream();
    let state = "DISCOVERY_RUNNING";
    const calls = stubControlPlane({ ...routes(discoveryProgress(), state), "GET /runs/run-1": () => json(resource({ state, resumable: true, workflow: BALANCED_WORKFLOW })) });
    visit("?run=run-1");
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    const keep = screen.getByRole("button", { name: "Keep running" });
    expect(screen.getByRole("button", { name: "Confirm cancel" })).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(keep));
    fireEvent.click(keep);
    expect(screen.queryByRole("button", { name: "Confirm cancel" })).toBeNull();
    expect(calls).not.toContain("POST /runs/run-1/cancel");
    // Asked, then the run paused on its own and went on: the next Cancel asks again.
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    state = "SUSPENDED_RATE_LIMIT";
    stream.emit({ t: "run_transition", runId: "run-1", state: "SUSPENDED_RATE_LIMIT", reason: "ProviderUsageLimitError: usage limit", at: ago(1) });
    await waitFor(() => expect(screen.queryByRole("button", { name: "Confirm cancel" })).toBeNull());
    state = "DISCOVERY_RUNNING";
    stream.emit({ t: "run_transition", runId: "run-1", state: "DISCOVERY_RUNNING", at: ago(0) });
    expect(await screen.findByRole("button", { name: "Cancel" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Confirm cancel" })).toBeNull();
    expect(calls).not.toContain("POST /runs/run-1/cancel");
  });
});

it.each(["event", "operator refresh"])("shares one artifact listing on Summary for each %s", async trigger => {
  stubBrowser();
  const stream = eventStream();
  const listing = "GET /runs/run-1/artifacts";
  const contents = artifactRoutes("run-1", { preflight: { fileCount: 5, lineCount: 100 } });
  let release = (): void => undefined;
  const pending = new Promise<void>(resolve => { release = resolve; });
  let hold = false;
  const calls = stubControlPlane({ ...routes(discoveryProgress(), "DISCOVERY_RUNNING"), ...contents,
    [listing]: async () => { if (hold) await pending; return contents[listing]; },
    "POST /runs/run-1/cancel": resource({ state: "CANCELLED" }),
  });
  visit("?run=run-1");
  render(<App />);
  await screen.findByRole("group", { name: "stages" });
  const reads = () => calls.filter(call => call === listing).length;
  const contentReads = () => calls.filter(call => call === listing + "/artifact%3Apreflight").length;
  await waitFor(() => expect(contentReads()).toBe(1));
  hold = true;
  const before = reads();
  if (trigger === "event") stream.emit({ t: "model_waiting", runId: "run-1", profile: "auditor-b", resetsAt: ahead(5), until: ahead(5), detail: "CLI_USAGE_LIMIT_REACHED", at: ago(1) });
  else {
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Confirm cancel" })); });
  }
  expect(reads() - before).toBe(1);
  await act(async () => { release(); await pending; });
  expect(contentReads()).toBe(1);
});
