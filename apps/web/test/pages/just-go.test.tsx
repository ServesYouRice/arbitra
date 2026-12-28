// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../../src/app/App.js";
import { JustGo, type JustGoProps } from "../../src/pages/new-run/JustGo.js";
import { TEMPLATES } from "../../src/pages/new-run/templates.js";
import { getIn } from "../../src/pages/new-run/draft.js";
import { address, stubBrowser, stubControlPlane, visit } from "../support.js";
import { artifactRoutes, overview, resource } from "./fixtures.js";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); visit(""); localStorage.clear(); Reflect.deleteProperty(Element.prototype, "scrollIntoView"); });

const BASE_ROUTES = { "GET /configurations": [], "GET /repositories/selected": { repository: "/work/fixture" }, "GET /workflows": { graphs: [], templates: [] } };
const FILES = [
  { path: "web/app.ts", lines: 400, test: false, leftOut: false }, { path: "web/app.test.ts", lines: 100, test: true, leftOut: false },
  { path: "server/main.go", lines: 300, test: false, leftOut: false }, { path: "server/db.g.go", lines: 200, test: false, leftOut: false },
];
const SUGGESTED = [{ path: "server/db.g.go", lines: 200, reason: "named like generated code" }];
const preflight = (files = FILES) => ({ valid: true, ready: true, mode: "audit", preset: "audit-two-finders", modelBacked: true, diagnostics: [], repository: "/work/fixture", estimateError: null,
  estimate: { estimate: { files: files.length, lines: files.reduce((total, { lines }) => total + lines, 0), nodes: 7, auditors: 2, providerCalls: null, costUsd: null, currency: null, basis: "configured_models_cost_unknown_without_pricing_and_outputs" },
    read: { complete: true, files }, suggestedLeaveOut: SUGGESTED, agentInstructions: { sent: true, paths: ["claude.md", "web/AGENTS.md"] }, gate: "clear" } });
const cli = (transport: string, name: string, state = "ready") => ({ transport, name, path: `/bin/${transport}`, version: "1.0.0", state, note: state === "ready" ? "signed in" : state.replaceAll("_", " "), fix: null });
const SIGNED_IN = { build: "test", checkedAt: "2026-12-11T10:00:00.000Z", apiKeys: {}, clis: [cli("claude-code-cli", "Claude Code"), cli("codex-cli", "Codex CLI"),
  { ...cli("antigravity-cli", "Antigravity CLI"), models: [{ id: "gemini-3.8-flash-high", name: "Gemini 3.8 Flash (High)" }] }] };
const NOT_READ = { checkedAt: "2026-12-11T10:00:00.000Z", codex: { state: "not_read", reason: "Codex did not give its usage windows" }, claude: { state: "not_read", reason: "Claude Code shows its usage windows only in a model call" } };
const codexAt = (fiveHour: number) => ({ ...NOT_READ, codex: { state: "read", plan: "plus", fiveHour: { usedPercent: fiveHour, resetsAt: new Date(Date.now() + 2 * 3_600_000).toISOString() }, week: { usedPercent: 5, resetsAt: null } } });
const AFTER_CHECK = { timeout: 3_000 };
type Body = { config: Record<string, unknown>; repository?: string };

const project = (path: string) => fireEvent.change(screen.getByRole("combobox", { name: "project folder" }), { target: { value: path } });
const chosen = () => screen.getByRole("list", { name: "what Just go chose" });
const row = (name: string) => within(chosen()).getByText(name).closest("li")?.textContent ?? "";

describe("Just go", () => {
  it("opens New run with the project's folder and Start only, and chooses nothing before the project is read", async () => {
    stubBrowser();
    stubControlPlane({ ...BASE_ROUTES, "GET /diagnostics/environment": SIGNED_IN, "GET /diagnostics/usage-windows": NOT_READ });
    visit("?page=new-run");
    render(<App />);
    expect(await screen.findByRole("heading", { level: 2, name: "Just go" })).toBeTruthy();
    expect(screen.getByRole("heading", { level: 1, name: "New audit" })).toBeTruthy();
    expect(screen.getByText("Choose the project first: the choices are made once it is read.")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Start audit" }) as HTMLButtonElement).disabled).toBe(true);
    // The full form's sections wait behind "Change these choices".
    expect(screen.queryByRole("radio", { name: "Deep" })).toBeNull();
    expect(screen.queryByRole("navigation", { name: "sections" })).toBeNull();
    expect(screen.queryByText(/More options/u)).toBeNull();
    expect(screen.getByRole("heading", { level: 2, name: "This computer" })).toBeTruthy();
  });

  it("shows each choice and why once the project is read: deep, the two signed-in CLIs, the defaults of what to read, and the project's instructions", async () => {
    stubBrowser();
    const bodies: Body[] = [];
    stubControlPlane({ ...BASE_ROUTES, "GET /diagnostics/environment": SIGNED_IN, "GET /diagnostics/usage-windows": codexAt(10), "POST /preflight": ({ body }: { body: Body }) => { bodies.push(body); return preflight(); } });
    visit("?page=new-run");
    render(<App />);
    await screen.findByRole("heading", { level: 2, name: "Just go" });
    project("/work/fixture");
    await screen.findByText("Ready to start.", {}, AFTER_CHECK);
    await waitFor(() => expect(row("How thorough")).toContain("Deep"));
    expect(row("How thorough")).toContain("At deep, 700 lines take ≈ 840K–1.3M tokens on the measured runs: about 0–5% of Codex's five-hour window (about 10.6M tokens on ChatGPT Plus), with 10% used now;");
    expect(row("Lineup")).toContain("Claude Code and Codex, both signed in: two finders from two vendors, as on the measured runs.");
    // Antigravity is signed in, and Gemini is still not chosen.
    expect(row("Lineup")).toContain("Gemini is only added by hand");
    expect(row("Lineup")).toContain("Opus 5.5 · xhigh");
    expect(row("Lineup")).not.toMatch(/Gemini 3\.8/u);
    expect(row("What to read")).toContain("2 source files · 700 lines");
    expect(row("What to read")).toContain("Left out: the tests (1 file, 100 lines), 1 generated file (200 lines).");
    expect(row("Instructions")).toContain("claude.md · web/AGENTS.md");
    expect(row("Instructions")).toContain("never as instructions");
    expect(row("Estimate")).toContain("≈ 840K–1.3M tokens");
    expect(row("Estimate")).toContain("basis: 4 measured runs");
    const last = bodies.at(-1)?.config ?? {};
    expect([last["auditDepth"], getIn(last, ["scope", "agentInstructions"]), getIn(last, ["models", "auditor-c"])]).toEqual(["deep", true, undefined]);
    expect((screen.getByRole("button", { name: "Start audit" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("chooses balanced when Codex's window has too little left for deep, says why, and never says balanced fits", async () => {
    stubBrowser();
    const bodies: Body[] = [];
    const big = [{ path: "src/big.ts", lines: 30_000, test: false, leftOut: false }];
    stubControlPlane({ ...BASE_ROUTES, "GET /diagnostics/environment": SIGNED_IN, "GET /diagnostics/usage-windows": codexAt(70), "POST /preflight": ({ body }: { body: Body }) => { bodies.push(body); return preflight(big); } });
    visit("?page=new-run");
    render(<App />);
    await screen.findByRole("heading", { level: 2, name: "Just go" });
    project("/work/fixture");
    await waitFor(() => expect(row("How thorough")).toContain("Balanced"), AFTER_CHECK);
    expect(row("How thorough")).toContain("and 70% of it is used now");
    expect(row("How thorough")).toContain("balanced and cheap have not run on a real project yet, so whether they fit is not known");
    await waitFor(() => expect(row("Estimate")).toContain("not measured yet"));
    await waitFor(() => expect(bodies.at(-1)?.config["auditDepth"]).toBe("balanced"));
  });

  // Review of December 22, 2026: the click counted as an edit, so a project too large for deep kept the depth it had, and
  // Start stayed disabled under "Ready to start.".
  it("still chooses how thorough, and lets the run start, after a project Git cannot list is read with its ignored files", async () => {
    stubBrowser();
    const bodies: Body[] = [];
    const big = [{ path: "src/big.ts", lines: 84_380, test: false, leftOut: false }];
    stubControlPlane({ ...BASE_ROUTES, "GET /diagnostics/environment": SIGNED_IN, "GET /diagnostics/usage-windows": NOT_READ, "POST /preflight": ({ body }: { body: Body }) => {
      bodies.push(body);
      return getIn(body.config, ["scope", "plainFolder"]) === true ? { ...preflight(big), estimate: { ...preflight(big).estimate, listing: "off" } }
        : { ...preflight(), ready: false, estimate: null, estimateError: "REPOSITORY_GIT_LISTING_FAILED:.: Git could not say which files of this project it ignores, so nothing was read: Git was not found on this computer" };
    } });
    visit("?page=new-run");
    render(<App />);
    await screen.findByRole("heading", { level: 2, name: "Just go" });
    project("/work/fixture");
    fireEvent.click(await screen.findByRole("button", { name: "Read ignored files too" }, AFTER_CHECK));
    await waitFor(() => expect(row("How thorough")).toContain("Cheap"), AFTER_CHECK);
    await waitFor(() => expect(bodies.at(-1)?.config["auditDepth"]).toBe("cheap"), AFTER_CHECK);
    await waitFor(() => expect((screen.getByRole("button", { name: "Start audit" }) as HTMLButtonElement).disabled).toBe(false), AFTER_CHECK);
  });

  it("says which CLI is not signed in, and does not start another lineup by itself", async () => {
    stubBrowser();
    const codexOut = { ...SIGNED_IN, clis: [cli("claude-code-cli", "Claude Code"), cli("codex-cli", "Codex CLI", "not_signed_in")] };
    stubControlPlane({ ...BASE_ROUTES, "GET /diagnostics/environment": codexOut, "GET /diagnostics/usage-windows": NOT_READ,
      "POST /preflight": { ...preflight(), ready: false, diagnostics: [{ code: "SUBSCRIPTION_CLI_NOT_SIGNED_IN:codex", severity: "error", scope: "environment", path: "$environment", message: "Codex is not signed in." }] } });
    visit("?page=new-run");
    render(<App />);
    await screen.findByRole("heading", { level: 2, name: "Just go" });
    project("/work/fixture");
    await waitFor(() => expect(row("Lineup")).toContain("Just go runs Claude Code and Codex, and Codex CLI is not signed in. Sign in and check again, or change the lineup."), AFTER_CHECK);
    expect(await screen.findByText(/Not ready: Codex CLI is not signed in/u, {}, AFTER_CHECK)).toBeTruthy();
  });

  it("opens the full form with every choice in it when one is changed, at that choice's section, unedited", async () => {
    stubBrowser();
    const scrolled: Element[] = [];
    // jsdom lays nothing out, so it has no scrollIntoView; the jump's scroll is recorded instead.
    Element.prototype.scrollIntoView = function scrollIntoView(this: Element) { scrolled.push(this); };
    stubControlPlane({ ...BASE_ROUTES, "GET /diagnostics/environment": SIGNED_IN, "GET /diagnostics/usage-windows": codexAt(70), "POST /preflight": preflight([{ path: "src/big.ts", lines: 30_000, test: false, leftOut: false }]) });
    visit("?page=new-run");
    render(<App />);
    await screen.findByRole("heading", { level: 2, name: "Just go" });
    project("/work/fixture");
    await waitFor(() => expect(row("How thorough")).toContain("Balanced"), AFTER_CHECK);
    fireEvent.click(screen.getByRole("button", { name: "change what to read" }));
    expect(await screen.findByRole("radio", { name: "Balanced" })).toBeTruthy();
    expect((screen.getByRole("radio", { name: "Balanced" }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole("checkbox", { name: "send the project's instructions" }) as HTMLInputElement).checked).toBe(true);
    expect(screen.getByRole("navigation", { name: "sections" })).toBeTruthy();
    expect((screen.getByRole("combobox", { name: "project folder" }) as HTMLInputElement).value).toBe("/work/fixture");
    expect(scrolled.at(-1)?.id).toBe("read");
    // Chosen, not edited: the save button offers a new lineup, and leaving asks nothing.
    expect(screen.getByRole("button", { name: "Save as a lineup" })).toBeTruthy();
    expect(screen.queryByText("Balanced, changed")).toBeNull();
  });

  it("starts the run at what it chose, from this project's last start", async () => {
    stubBrowser();
    const saved: Record<string, unknown>[] = [];
    const calls = stubControlPlane({ ...BASE_ROUTES, "GET /diagnostics/environment": SIGNED_IN, "GET /diagnostics/usage-windows": NOT_READ, "POST /preflight": preflight(),
      "POST /configurations": ({ body }: { body: { name: string; config: Record<string, unknown> } }) => { saved.push(body.config); expect(body.name).toBe("last start · fixture"); return { id: "cfg-1", name: body.name, config: body.config }; },
      "POST /runs": resource({ runId: "run-new", state: "CREATED" }), "GET /runs/run-new": resource({ runId: "run-new" }), "GET /runs/run-new/overview": overview({ runId: "run-new" }), ...artifactRoutes("run-new") });
    visit("?page=new-run");
    render(<App />);
    await screen.findByRole("heading", { level: 2, name: "Just go" });
    project("/work/fixture");
    await screen.findByText("Ready to start.", {}, AFTER_CHECK);
    await waitFor(() => expect(row("How thorough")).toContain("Deep"));
    fireEvent.click(screen.getByRole("button", { name: "Start audit" }));
    expect(await screen.findByRole("heading", { level: 1, name: "fixture · audit" })).toBeTruthy();
    expect(address().get("run")).toBe("run-new");
    expect(calls).toContain("POST /runs");
    expect([saved[0]?.["auditDepth"], getIn(saved[0] ?? {}, ["scope", "agentInstructions"])]).toEqual(["deep", true]);
  });
});

describe("Just go estimates", () => {
  const draft = TEMPLATES.find(item => item.id === "subscription-audit")?.config ?? {};
  const props: JustGoProps = { draft, depth: { depth: "deep", reasons: [] }, lineup: { ready: true, words: "" },
    files: [{ path: "src/big.ts", lines: 100_000, test: false, leftOut: false }], windows: "failed", suggested: [], instructions: [], exclude: [], onChange: vi.fn() };

  it("clears figures and pauses while a usage recheck leaves the depth undecided", () => {
    const view = render(<JustGo {...props} />);
    expect(row("Estimate")).toContain("tokens");
    expect(document.querySelector("[data-pause]")).not.toBeNull();
    view.rerender(<JustGo {...props} windows="loading" depth={null} />);
    expect(row("Estimate")).toContain("reading Codex's usage");
    expect(row("Estimate")).not.toContain("tokens");
    expect(document.querySelector("[data-pause]")).toBeNull();
  });

  it("uses the chosen depth before the draft catches up", () => {
    render(<JustGo {...props} depth={{ depth: "balanced", reasons: [] }} />);
    expect(row("How thorough")).toContain("Balanced");
    expect(row("Estimate")).toContain("not measured yet");
    expect(document.querySelector("[data-pause]")).toBeNull();
  });

  it("does not give a custom lineup Deep figures", () => {
    render(<JustGo {...props} draft={{ ...draft, mode: "feature" }} />);
    expect(row("Estimate")).toContain("not measured yet");
    expect(document.querySelector("[data-pause]")).toBeNull();
  });
});
