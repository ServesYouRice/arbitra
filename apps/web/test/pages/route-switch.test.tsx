// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../../src/app/App.js";
import { formatTime } from "../../src/app/format.js";
import { json, stubBrowser, stubControlPlane, visit } from "../support.js";
import { artifactRoutes, discoveryProgress, EMPTY_TRACES, finishedProgress, MODEL_CONFIGURATION, modelOverview, resource } from "./fixtures.js";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); visit(""); });

function eventStream(): { readonly emit: (event: unknown) => void } {
  const sources: { onmessage: ((message: { data: string }) => void) | null }[] = [];
  class Source { onmessage: ((message: { data: string }) => void) | null = null; onerror: unknown = null; constructor(readonly url: string) { sources.push(this); } addEventListener(): void {} close(): void {} }
  vi.stubGlobal("EventSource", Source);
  return { emit: (event) => { act(() => { sources.at(-1)?.onmessage?.({ data: JSON.stringify(event) }); }); } };
}

/** Opus through an API key with Claude Code as its fallback and a $150 cap, beside GPT through Codex. */
const CONFIGURATION = {
  ...MODEL_CONFIGURATION,
  models: { ...MODEL_CONFIGURATION["models"] as object,
    "auditor-a": { provider: "anthropic", modelId: "claude-opus-5-5", family: "anthropic", transport: "anthropic-messages", capabilityTier: "frontier", independenceGroup: "anthropic" },
    "fallback-auditor-a": { provider: "anthropic", modelId: "claude-opus-5-5", family: "anthropic", transport: "claude-code-cli", capabilityTier: "frontier", independenceGroup: "anthropic" } },
  workflow: { modelExecution: { ...(MODEL_CONFIGURATION["workflow"] as { modelExecution: object }).modelExecution, fallbacks: { "auditor-a": "fallback-auditor-a" }, maximumCostUsd: { "auditor-a": 150 } } },
};
const ROUTES = { schemaVersion: 1, pricesAsOf: "2026-11-11", spentUsd: { "auditor-a": 182.4 }, unpricedCalls: {}, out: {}, switches: [] };

// Observed live (memoria, November 10–11, 2026): the API credit ran out before the plan, and nothing on the run page said
// so; the switch to the subscription was made by hand.
describe("a run whose model switched route", () => {
  it("says each switch in a line, and what the API keys cost in the run's facts", async () => {
    stubBrowser(); const stream = eventStream();
    stubControlPlane({ "GET /runs/run-1": resource(), "GET /runs/run-1/overview": modelOverview({ configuration: CONFIGURATION }), "GET /runs/run-1/progress": finishedProgress(),
      ...artifactRoutes("run-1", { "model-routes": ROUTES }) });
    visit("?run=run-1");
    render(<App />);
    await waitFor(() => { expect(screen.getByText(/^\$182 · \$182 Opus 5\.5 \(auditor-a\) · priced as of 2026-11-11$/u)).toBeTruthy(); });
    stream.emit({ t: "model_route_switched", runId: "run-1", from: "auditor-a", to: "fallback-auditor-a", reason: "credit_out", spentUsd: 182.4, effort: "xhigh", at: "2026-11-11T08:14:00.000Z" });
    const switches = await screen.findByRole("list", { name: "model switches" });
    expect(within(switches).getByText(`Switched Opus 5.5 · xhigh from API key to Claude Code at ${formatTime("2026-11-11T08:14:00.000Z")}, credit out ($182 spent).`)).toBeTruthy();
  });

  it("counts dollars that may have been charged apart from those spent", async () => {
    // Review of December 12, 2026 (finding 6): replies with no usage counted nothing.
    stubBrowser();
    stubControlPlane({ "GET /runs/run-1": resource(), "GET /runs/run-1/overview": modelOverview({ configuration: CONFIGURATION }), "GET /runs/run-1/progress": finishedProgress(),
      ...artifactRoutes("run-1", { "model-routes": { ...ROUTES, spentUsd: {}, unpricedCalls: { "auditor-a": 2 }, uncertainUsd: { "auditor-a": 1.2 } } }) });
    visit("?run=run-1");
    render(<App />);
    await waitFor(() => { expect(screen.getByText(/^\$0\.00 · 2 calls reported no usage · up to \$1\.20 more may have been charged · priced as of 2026-11-11$/u)).toBeTruthy(); });
  });

  // Found by reading the code (December 23, 2026): only settled costs were taken off the limit, so a run could stop at
  // its limit while its page still showed money left.
  it("takes calls in progress and calls of unknown cost off a dollar limit, as the run does", async () => {
    stubBrowser(); eventStream();
    const running = (routes: object) => stubControlPlane({ "GET /runs/run-1": resource({ state: "DISCOVERY_RUNNING", resumable: true }), "GET /runs/run-1/overview": modelOverview({ state: "DISCOVERY_RUNNING", gate: null, live: true, configuration: CONFIGURATION }),
      "GET /runs/run-1/progress": discoveryProgress(), "GET /runs/run-1/traces*": EMPTY_TRACES, ...artifactRoutes("run-1", { "model-routes": routes }) });
    running({ ...ROUTES, spentUsd: { "auditor-a": 100 }, uncertainUsd: { "auditor-a": 12 }, reservedUsd: { "auditor-a": 8 } });
    visit("?run=run-1");
    render(<App />);
    expect(await within(await screen.findByRole("region", { name: "now" })).findByText(/\$30\.00 of \$150 remaining \(Opus 5\.5\), with up to \$20\.00 held for calls in progress or of unknown cost/u)).toBeTruthy();
    cleanup();
    // Before any call is settled, what the first ones hold counts too.
    running({ ...ROUTES, spentUsd: {}, reservedUsd: { "auditor-a": 8 } });
    render(<App />);
    expect(await within(await screen.findByRole("region", { name: "now" })).findByText(/\$142 of \$150 remaining \(Opus 5\.5\), with up to \$8\.00 held/u)).toBeTruthy();
  });

  it.each([
    ["legacy", { spentUsd: { "auditor-a": 2 } }, "8.00", "2.00"],
    ["uncertain", { uncertainUsd: { "auditor-a": 1 } }, "9.00", "0.00"],
    ["reserved", { reservedUsd: { "auditor-a": 3 } }, "7.00", null],
    ["combined", { spentUsd: { "auditor-a": 2 }, uncertainUsd: { "auditor-a": 1 }, reservedUsd: { "auditor-a": 3, other: 7 } }, "4.00", "2.00"],
    ["over", { spentUsd: { "auditor-a": 11 } }, "0.00", "11.00"],
    ["malformed", { spentUsd: { "auditor-a": "2" }, uncertainUsd: { "auditor-a": false }, reservedUsd: { "auditor-a": 3 } }, "7.00", null],
  ] as const)("shows remaining dollars separately from spend for %s records", async (_, amounts, left, spent) => {
    stubBrowser(); eventStream();
    const configuration = { ...CONFIGURATION, workflow: { modelExecution: { ...CONFIGURATION.workflow.modelExecution, maximumCostUsd: { "auditor-a": 10 } } } };
    stubControlPlane({ "GET /runs/run-1": resource({ state: "DISCOVERY_RUNNING", resumable: true }),
      "GET /runs/run-1/overview": modelOverview({ state: "DISCOVERY_RUNNING", gate: null, live: true, configuration }),
      "GET /runs/run-1/progress": discoveryProgress(), "GET /runs/run-1/traces*": EMPTY_TRACES,
      ...artifactRoutes("run-1", { "model-routes": { ...ROUTES, spentUsd: {}, ...amounts } }) });
    visit("?run=run-1");
    render(<App />);
    const now = within(await screen.findByRole("region", { name: "now" }));
    await now.findByText(text => text.includes(`$${left} of $10.00 remaining (Opus 5.5)`));
    if (spent === null) expect(now.queryByText(/through API keys/u)).toBeNull();
    else expect(now.getByText(text => text.includes(`$${spent} through API keys`))).toBeTruthy();
  });

  it("says each optional step that did not wait for a model out of its allowance, beside the switches", async () => {
    // Observed live (November 11, 2026): one second opinion waited 3 h 04 on Codex's five-hour window.
    stubBrowser(); const stream = eventStream();
    stubControlPlane({ "GET /runs/run-1": resource(), "GET /runs/run-1/overview": modelOverview({ configuration: CONFIGURATION }), "GET /runs/run-1/progress": finishedProgress(),
      ...artifactRoutes("run-1", { "model-routes": ROUTES }) });
    visit("?run=run-1");
    render(<App />);
    await waitFor(() => { expect(screen.getByText(/^\$182 · /u)).toBeTruthy(); });
    const at = "2026-11-11T09:13:00.000Z"; const resetsAt = "2026-11-11T12:17:00.000Z";
    stream.emit({ t: "optional_step_limited", runId: "run-1", step: "secondOpinion", from: "auditor-b", to: "auditor-a", resetsAt, at });
    stream.emit({ t: "optional_step_limited", runId: "run-1", step: "critic", from: "auditor-b", to: null, resetsAt, at });
    const lines = await screen.findByRole("list", { name: "model switches" });
    const when = `at ${formatTime(at)}: usage limit reached, until ${formatTime(resetsAt)}.`;
    expect(within(lines).getByText(`The second opinion went from GPT-6.1 Sol to Opus 5.5 ${when}`)).toBeTruthy();
    expect(within(lines).getByText(`The plan review on GPT-6.1 Sol was left out ${when} The plan went on unreviewed.`)).toBeTruthy();
  });

  it("says a model waiting in place for its subscription's limit to reset while the run goes on, and how its wait ended", async () => {
    // Observed live (a real-project audit, November 21, 2026): Sol met Codex's limit at 12:20, seven minutes before its
    // reset, and sat idle two hours with nothing on the page saying why.
    stubBrowser(); const stream = eventStream();
    let state = "DISCOVERY_RUNNING";
    stubControlPlane({ "GET /runs/run-1": () => json(resource({ state, resumable: true })), "GET /runs/run-1/overview": modelOverview({ state: "DISCOVERY_RUNNING", gate: null, live: true }),
      "GET /runs/run-1/progress": discoveryProgress(), "GET /runs/run-1/traces*": EMPTY_TRACES, ...artifactRoutes("run-1", {}) });
    visit("?run=run-1");
    render(<App />);
    await screen.findByRole("region", { name: "now" });
    const since = "2026-11-21T11:20:00.000Z"; const resetsAt = "2026-11-21T11:27:00.000Z"; const until = "2026-11-21T11:28:00.000Z";
    stream.emit({ t: "model_waiting", runId: "run-1", profile: "auditor-b", resetsAt, until, detail: "CLI_USAGE_LIMIT_REACHED", at: since });
    const waiting = await screen.findByRole("group", { name: "provider wait" });
    expect(within(waiting).getByText(`Codex's limit for GPT-6.1 Sol resets at ${formatTime(resetsAt)}; GPT-6.1 Sol waits and goes on at ${formatTime(until)}, while the rest of the run goes on.`)).toBeTruthy();
    stream.emit({ t: "model_wait_ended", runId: "run-1", profile: "auditor-b", outcome: "went_on", at: until });
    const lines = await screen.findByRole("list", { name: "model switches" });
    expect(await within(lines).findByText(`GPT-6.1 Sol waited for Codex's limit to reset from ${formatTime(since)} to ${formatTime(until)}, then went on.`)).toBeTruthy();
    // A wait the run stopped during, as when arbitra itself was stopped: what a resume does.
    stream.emit({ t: "model_waiting", runId: "run-1", profile: "auditor-b", resetsAt: "2026-11-21T16:27:00.000Z", until: "2026-11-21T16:28:00.000Z", at: "2026-11-21T16:20:00.000Z" });
    state = "FAILED";
    stream.emit({ t: "run_transition", runId: "run-1", state: "FAILED", reason: "Error: stopped", at: "2026-11-21T16:21:00.000Z" });
    expect(await screen.findByText(`GPT-6.1 Sol was waiting for Codex's limit to reset, until ${formatTime("2026-11-21T16:28:00.000Z")}, when the run stopped. A resume sends its calls again.`)).toBeTruthy();
  });

  it("says a pause at the dollar cap as the cap, with what to do next", async () => {
    stubBrowser(); eventStream();
    const reason = "ProviderBudgetSuspendedError: MODEL_COST_CAP_REACHED:auditor-a: auditor-a has spent $150.20 of its $150.00 cap and has no fallback. The run pauses with its work kept; resume it with a higher cap, or start it again with a fallback.";
    stubControlPlane({ "GET /runs/run-1": resource({ state: "SUSPENDED_BUDGET", resumable: true }), "GET /runs/run-1/overview": modelOverview({ state: "SUSPENDED_BUDGET", reason, configuration: CONFIGURATION }),
      "GET /runs/run-1/progress": finishedProgress({ state: "SUSPENDED_BUDGET" }), ...artifactRoutes("run-1", { "model-routes": ROUTES }) });
    visit("?run=run-1");
    render(<App />);
    expect(await screen.findByText("Paused at its dollar cap")).toBeTruthy();
    expect(screen.getByText("auditor-a reached its dollar cap: $150.20 of $150.00, with no fallback to go on with.")).toBeTruthy();
    expect(screen.getByText(/^Resume the run with a higher cap to go on through the API, or start it again with a fallback\./u)).toBeTruthy();
  });
  it("explains uncertain charges and holds when a call cannot fit", async () => {
    stubBrowser(); eventStream();
    const reason = "ProviderBudgetSuspendedError: MODEL_COST_CAP_REACHED:auditor-a: auditor-a has spent $10.00 of its $150.00 cap with $90.00 uncertain and $30.00 held for other attempts and has no fallback. The run pauses with its work kept; resume it with a higher cap, or start it again with a fallback.";
    stubControlPlane({ "GET /runs/run-1": resource({ state: "SUSPENDED_BUDGET", resumable: true }), "GET /runs/run-1/overview": modelOverview({ state: "SUSPENDED_BUDGET", reason, configuration: CONFIGURATION }),
      "GET /runs/run-1/progress": finishedProgress({ state: "SUSPENDED_BUDGET" }), ...artifactRoutes("run-1", { "model-routes": ROUTES }) });
    visit("?run=run-1");
    render(<App />);
    expect(await screen.findByText("Paused at its dollar cap")).toBeTruthy();
    expect(screen.getByText("The next call on auditor-a would exceed its $150.00 cap. It has spent $10.00, with $90.00 uncertain and $30.00 held for other attempts.")).toBeTruthy();
    expect(screen.getByText(/^Resume the run with a higher cap to go on through the API, or start it again with a fallback\./u)).toBeTruthy();
  });
});
