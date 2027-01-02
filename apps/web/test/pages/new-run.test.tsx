// @vitest-environment jsdom
import { useState } from "react";
import { ChangeModels } from "../../src/pages/new-run/ChangeModels.js";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FeatureFields } from "../../src/pages/new-run/ModeFields.js";
import { WhenRunOut } from "../../src/pages/new-run/WhenRunOut.js";
import { App } from "../../src/app/App.js";
import { getIn, lines, placeholders, roleSlots, setIn, withAlsoRead, withGraph, withPreset, withScopeKind } from "../../src/pages/new-run/draft.js";
import { SCRIPTED_AUDIT, TEMPLATES } from "../../src/pages/new-run/templates.js";
import { offeredCatalog, withStrongestOffered } from "../../src/pages/new-run/model-catalog.js";
import { address, json, stubBrowser, stubControlPlane, visit } from "../support.js";
import { artifactRoutes, overview, resource } from "./fixtures.js";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); visit(""); localStorage.clear(); });
const template = (id: string) => { const found = TEMPLATES.find((item) => item.id === id); if (found === undefined) throw new Error(`no template ${id}`); return found; };
const AUDIT_THREE_FINDERS = { schemaVersion: 1, id: "audit-three-finders", goal: { objective: "Audit", doneWhen: [], stopWhen: [], blockedWhen: [] }, entryNodeId: "preflight",
  nodes: ["preflight", "auditor-a", "auditor-b", "consensus"].map((id) => ({ id, kind: id.startsWith("auditor") ? "model" : id === "consensus" ? "loop" : "deterministic", label: id === "preflight" ? "Preflight" : id === "consensus" ? "Consensus" : `Auditor ${id.slice(-1).toUpperCase()}`, goal: { objective: id, doneWhen: [], stopWhen: [], blockedWhen: [] } })),
  edges: [["preflight", "auditor-a"], ["preflight", "auditor-b"], ["auditor-a", "consensus"], ["auditor-b", "consensus"]].map(([from, to]) => ({ id: `${from}-${to}`, from, to })) };
const BASE_ROUTES = { "GET /configurations": [], "GET /repositories/selected": { repository: "/work/fixture" }, "GET /workflows": { graphs: [], templates: [AUDIT_THREE_FINDERS] } };
/** A project of four files: a folder of each, one test and one generated file. */
const FILES = [
  { path: "mobile/lib/app.dart", lines: 400, test: false, leftOut: false }, { path: "mobile/lib/db.g.dart", lines: 200, test: false, leftOut: false },
  { path: "server/main.go", lines: 300, test: false, leftOut: false }, { path: "server/main_test.go", lines: 100, test: true, leftOut: false },
];
/** This computer as the October 25 probe saw it, with Claude Code missing and Argon offered. */
const ENVIRONMENT = { build: "test", checkedAt: "2026-10-25T10:21:00.000Z", apiKeys: {}, clis: [
  { transport: "claude-code-cli", name: "Claude Code", path: null, version: "2.1.310", state: "not_installed", note: "not found", fix: "Install Claude Code." },
  { transport: "codex-cli", name: "Codex CLI", path: "C:/bin/codex.cmd", version: "0.162.1", state: "ready", note: "signed in", fix: null, others: [{ path: "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex", version: "0.158.0" }] },
  { transport: "antigravity-cli", name: "Antigravity CLI", path: "C:/bin/agy.exe", version: "1.4.7", state: "ready", note: "ready", fix: null,
    models: [{ id: "gemini-3.8-flash-high", name: "Gemini 3.8 Flash (High)" }, { id: "gemini-4-argon", name: "Gemini 4 Argon" }, { id: "claude-opus-4-6-thinking", name: "Claude Opus 4.6" }] },
] };
/** Codex's meters were not read (an old Codex, none installed, or no answer in time); Claude Code's never are. */
const NOT_READ = { checkedAt: "2026-11-01T12:00:00.000Z", codex: { state: "not_read", reason: "Codex did not give its usage windows" }, claude: { state: "not_read", reason: "Claude Code shows its usage windows only in a model call" } };
/** Codex's meters as the server reads them: the five-hour window used `fiveHour`%, resetting in two hours. */
const codexRead = (fiveHour: number) => ({ ...NOT_READ, codex: { state: "read", plan: "plus", fiveHour: { usedPercent: fiveHour, resetsAt: new Date(Date.now() + 2 * 3_600_000).toISOString() }, week: { usedPercent: 5, resetsAt: new Date(Date.now() + 4 * 86_400_000).toISOString() } } });
const SUGGESTED = [{ path: "mobile/lib/db.g.dart", lines: 200, reason: "its first lines say: // GENERATED CODE - DO NOT MODIFY BY HAND" }];
const READY = { valid: true, ready: true, mode: "audit", preset: "audit-two-finders", modelBacked: true, diagnostics: [], repository: "/work/fixture", estimateError: null,
  estimate: { estimate: { files: 4, lines: 1000, nodes: 7, auditors: 2, providerCalls: null, costUsd: null, currency: null, basis: "configured_models_cost_unknown_without_pricing_and_outputs" },
    read: { complete: true, files: FILES }, suggestedLeaveOut: [], gate: "clear" } };

/** A project of the size of the one that paused Codex's five-hour window (a social web app, November 1, 2026). */
const sized = (lines: number) => ({ ...READY, estimate: { ...READY.estimate, estimate: { ...READY.estimate.estimate, files: 1, lines }, read: { complete: true, files: [{ path: "src/big.ts", lines, test: false, leftOut: false }] } } });
const BIG = sized(84_380);

describe("configuration drafts", () => {
  it("edits nested values without mutating the draft, and removes a key set to undefined", () => {
    const edited = setIn(SCRIPTED_AUDIT, ["workflow", "modelExecution", "maximumTokens"], 1000);
    expect(getIn(edited, ["workflow", "modelExecution", "maximumTokens"])).toBe(1000);
    expect(getIn(SCRIPTED_AUDIT, ["workflow", "modelExecution"])).toBeUndefined();
    expect(getIn(setIn(edited, ["workflow", "modelExecution"], undefined), ["workflow"])).toEqual({ preset: "audit-three-finders" });
    expect(lines(" src/a \n\n src/b ")).toEqual(["src/a", "src/b"]);
    expect(lines("  \n")).toBeUndefined();
  });

  it("keeps a preset and a saved graph exclusive, and a new scope kind keeps only its exclusions", () => {
    const graph = withGraph(SCRIPTED_AUDIT, { id: "reviewed", version: "abc" });
    expect(getIn(graph, ["workflow"])).toEqual({ graph: { id: "reviewed", version: "abc" } });
    expect(getIn(withPreset(graph, "diff-fast"), ["workflow"])).toEqual({ preset: "diff-fast" });
    const scoped = setIn(setIn(SCRIPTED_AUDIT, ["scope", "modules"], ["src"]), ["scope", "exclude"], ["vendor"]);
    expect(getIn(withScopeKind(scoped, "diff"), ["scope"])).toEqual({ kind: "diff", diffMode: "range", head: "HEAD", exclude: ["vendor"] });
    // The other kinds of file read hold whatever the scope's kind, in one order whatever order they were ticked in.
    const also = withAlsoRead(withAlsoRead(scoped, "documentation", true), "configuration", true);
    expect(getIn(withScopeKind(also, "module"), ["scope"])).toEqual({ kind: "module", exclude: ["vendor"], alsoRead: ["configuration", "documentation"] });
    expect(getIn(withAlsoRead(withAlsoRead(also, "configuration", false), "documentation", false), ["scope", "alsoRead"])).toBeUndefined();
  });

  it("names each mode's model roles where the runtime reads them", () => {
    expect(roleSlots(SCRIPTED_AUDIT)).toEqual([]);
    expect(roleSlots(template("subscription-audit").config).map(({ path }) => path.join("."))).toEqual(["workflow.modelExecution.roles.planner", "workflow.modelExecution.roles.verifier", "workflow.modelExecution.roles.mediumVerifier", "workflow.modelExecution.roles.critic", "workflow.modelExecution.roles.variantSearcher"]);
    expect(roleSlots(template("subscription-feature-interactive").config).map(({ label, multiple }) => `${label}${multiple ? "[]" : ""}`)).toEqual(["requirements", "exploration", "planner", "reviewers[]", "critic"]);
    expect(roleSlots(template("testing-execute").config).map(({ label }) => label)).toEqual(["analyst", "planner", "fast writer", "balanced writer", "frontier writer"]);
    expect(roleSlots(template("testing-plan").config).map(({ label }) => label)).toEqual(["analyst", "planner"]);
  });

  it("lists every value a template leaves to fill in, by path", () => {
    expect(placeholders(SCRIPTED_AUDIT)).toEqual([]);
    // The subscription templates come with the recommended models chosen; the API-key ones leave them open.
    expect(placeholders(template("subscription-audit").config)).toEqual([]);
    expect(placeholders(template("audit-mixed-providers").config)).toEqual(["models.auditor-a.modelId", "models.auditor-a.family", "models.auditor-b.modelId", "models.auditor-b.family", "models.auditor-c.modelId", "models.auditor-c.family"]);
    expect(placeholders(template("testing-execute").config)).toEqual(expect.arrayContaining(["workflow.testing.goal", "workflow.testing.execution.verification.execution.image"]));
  });

  it("adds the Gemini models this machine's CLI offers, the strongest family first, and moves an untouched template to it", () => {
    const offered = { "antigravity-cli": [{ id: "gemini-3.8-flash-high", name: "Gemini 3.8 Flash (High)" }, { id: "gemini-4-argon", name: "Gemini 4 Argon" }, { id: "claude-opus-4-6-thinking", name: "Claude Opus 4.6" }] };
    expect(offeredCatalog("antigravity-cli", offered)?.map(({ modelId }) => modelId)).toEqual(["gemini-4-argon", "gemini-3.8-flash-high", "gemini-3.8-flash-medium", "gemini-3.8-flash-low"]);
    const audit = template("subscription-audit-gemini").config;
    expect(getIn(withStrongestOffered(audit, offered), ["models", "auditor-c", "modelId"])).toBe("gemini-4-argon");
    expect(withStrongestOffered(audit, { "antigravity-cli": [] })).toBe(audit);
  });

  it("offers Neon first, Google's recommended, then Argon, Hydrogen and Flash, each at its highest thinking first, and no orchestrator", () => {
    // Antigravity 1.5.14's list on November 21, 2026, in its own order (shortened).
    const offered = { "antigravity-cli": [{ id: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" }, { id: "gemini-4-argon-medium", name: "Gemini 4 Argon (Medium)" },
      { id: "gemini-4-argon-high", name: "Gemini 4 Argon (High)" }, { id: "gemini-4-argon-low", name: "Gemini 4 Argon (Low)" }, { id: "gemini-pro-orchestrator-g1-pro", name: "Orchestrator (Argon)" },
      { id: "gemini-3.8-flash-high", name: "Gemini 3.8 Flash (High)" }, { id: "gemini-4-hydrogen-low", name: "Gemini 4 Hydrogen (Low)" }, { id: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
      { id: "claude-opus-4-6-thinking", name: "Claude Opus 4.6" }] };
    const catalog = offeredCatalog("antigravity-cli", offered) ?? [];
    expect(catalog.map(({ modelId }) => modelId)).toEqual(["gemini-4-neon-xhigh", "gemini-4-neon-high", "gemini-4-argon-high", "gemini-4-argon-medium", "gemini-4-argon-low",
      "gemini-4-hydrogen-low", "gemini-3.8-flash-high", "gemini-3.8-flash-medium", "gemini-3.8-flash-low"]);
    expect(catalog.slice(0, 3).map(({ note }) => note)).toEqual(["frontier, Google's recommended", "frontier, Google's recommended", "earlier frontier, its own weekly limit"]);
    expect(catalog.find(({ modelId }) => modelId === "gemini-4-hydrogen-low")?.note).toBe("fast");
    expect(getIn(withStrongestOffered(template("subscription-audit-gemini").config, offered), ["models", "auditor-c", "modelId"])).toBe("gemini-4-neon-xhigh");
  });

  it("offers every model-backed template, each in the mode it says", () => {
    expect(TEMPLATES.map(({ id }) => id)).toEqual(["subscription-audit", "subscription-audit-gemini", "scripted-audit", "audit-mixed-providers", "audit-compatible-chat", "subscription-feature-interactive", "subscription-feature-automatic", "feature-interactive", "feature-automatic", "subscription-testing-plan", "subscription-testing-execute", "testing-plan", "testing-execute"]);
    for (const { mode, config } of TEMPLATES) expect(config["mode"]).toBe(mode);
  });
});


const project = (path: string) => fireEvent.change(screen.getByRole("combobox", { name: "project folder" }), { target: { value: path } });
const checked = (name: string) => (screen.getByRole("checkbox", { name }) as HTMLInputElement).checked;
const leftOutPaths = () => (screen.getByRole("textbox", { name: "left out paths" }) as HTMLTextAreaElement).value;
/** The check reads the project a moment after the last change. */
const AFTER_CHECK = { timeout: 3_000 };
/** The full form: New run itself opens on Just go, which leads here when a choice is changed. */
const FORM = "?page=new-run&from=template:subscription-audit";
type Body = { config: Record<string, unknown>; repository?: string };

describe("the new-run page", () => {
  it("opens on Claude Code and Codex at deep, with no project chosen and Gemini left out", async () => {
    stubBrowser();
    stubControlPlane(BASE_ROUTES);
    visit(FORM);
    render(<App />);
    expect(await screen.findByRole("heading", { level: 1, name: "New audit" })).toBeTruthy();
    await screen.findByRole("radio", { name: "Deep" });
    // The server's own folder is not a project (inventory, October 25, 2026): the field starts empty.
    expect((screen.getByRole("combobox", { name: "project folder" }) as HTMLInputElement).value).toBe("");
    expect((screen.getByRole("button", { name: "Start audit" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("Choose the project first.")).toBeTruthy();
    expect((screen.getByRole("radio", { name: "Deep" }) as HTMLInputElement).checked).toBe(true);
    const deep = screen.getByRole("radio", { name: "Deep" }).closest(".lineup-card");
    expect(deep?.textContent).toContain("Opus 5.5 · xhigh");
    expect(deep?.textContent).toContain("second opinion GPT-6.1 Sol · high");
    expect(screen.getByRole("radio", { name: "Balanced" }).closest(".lineup-card")?.textContent).toContain("medium Sonnet 5.5 · high");
    expect((screen.getByRole("combobox", { name: "model for auditor-a" }) as HTMLSelectElement).value).toBe("claude-opus-5-5");
    expect(screen.queryByRole("combobox", { name: "model for auditor-c" })).toBeNull();
    expect(checked("add a third finder")).toBe(false);
    expect(screen.queryByRole("list", { name: "placeholders to fill in" })).toBeNull();
  });

  it("reads the project once it is chosen, and says what each depth will use and on what basis", async () => {
    stubBrowser();
    const bodies: Body[] = [];
    stubControlPlane({ ...BASE_ROUTES, "POST /preflight": ({ body }: { body: Body }) => { bodies.push(body); return READY; } });
    visit(FORM);
    render(<App />);
    await screen.findByRole("radio", { name: "Deep" });
    project("/work/fixture");
    expect(await screen.findByText("Ready to start.", {}, AFTER_CHECK)).toBeTruthy();
    expect(bodies).toEqual([{ config: template("subscription-audit").config, repository: "/work/fixture" }]);
    // An audit leaves the tests out until they are ticked in.
    expect(screen.getByText("3 source files · 900 lines")).toBeTruthy();
    const deep = screen.getByRole("radio", { name: "Deep" }).closest(".lineup-card")?.textContent ?? "";
    expect(deep).toContain("≈ 1.1M–1.7M tokens");
    expect(deep).toContain("Claude Code ≈ 990K–1.5M · Codex ≈ 135K–171K");
    expect(deep).toContain("time not measured at this size: the smallest measured, a comments service, 11,719 lines, took 40 min");
    expect(deep).toContain("basis: 4 measured runs, 1,290–1,892 tokens a line");
    // The whole basis is one click down, below the cards.
    expect(screen.getByText("How the estimates are made").closest("details")?.textContent).toContain("basis: 4 runs at deep since finders read beyond their unit for the tokens, 6 runs for the time, 11,719 to 138,051 lines");
    expect(screen.getByText("How the estimates are made").closest("details")?.textContent).toContain("Each vendor's tokens are what it used a line on the runs that recorded them");
    expect(screen.getByRole("radio", { name: "Cheap" }).closest(".lineup-card")?.textContent).toContain("not measured yet");
  });

  it("leaves a folder out with one tick and the tests with another, and counts them without reading the project again", async () => {
    stubBrowser();
    const calls = stubControlPlane({ ...BASE_ROUTES, "POST /preflight": READY });
    visit(FORM);
    render(<App />);
    await screen.findByRole("radio", { name: "Deep" });
    project("/work/fixture");
    const folders = await screen.findByRole("table", { name: "folders" }, AFTER_CHECK);
    expect(within(folders).getAllByRole("row").slice(1).map(({ textContent }) => textContent)).toEqual(["mobile260067%", "server240033%"]);
    expect(checked("audit the tests")).toBe(false);
    expect(leftOutPaths()).toBe("server/main_test.go");
    fireEvent.click(screen.getByRole("checkbox", { name: "read mobile" }));
    expect(within(folders).getAllByRole("row").slice(1).map(({ textContent }) => textContent)).toEqual(["mobile2600left out", "server2400100%"]);
    expect(screen.getByText("1 source file · 300 lines")).toBeTruthy();
    fireEvent.click(screen.getByRole("checkbox", { name: "audit the tests" }));
    expect(leftOutPaths()).toBe("mobile");
    expect(screen.getByText("2 source files · 400 lines, 100 of them tests")).toBeTruthy();
    fireEvent.click(screen.getByRole("checkbox", { name: "read mobile" }));
    expect(leftOutPaths()).toBe("");
    await new Promise((resolve) => { setTimeout(resolve, 900); });
    expect(calls.filter((call) => call === "POST /preflight")).toHaveLength(1);
  });

  it("reads configuration and documentation once each is ticked, and counts files rather than source files", async () => {
    stubBrowser();
    const bodies: Body[] = [];
    stubControlPlane({ ...BASE_ROUTES, "POST /preflight": ({ body }: { body: Body }) => { bodies.push(body); return READY; } });
    visit(FORM);
    render(<App />);
    await screen.findByRole("radio", { name: "Deep" });
    project("/work/fixture");
    await screen.findByRole("table", { name: "folders" }, AFTER_CHECK);
    expect(checked("also read configuration")).toBe(false);
    expect(getIn(bodies.at(-1)?.config ?? {}, ["scope", "alsoRead"])).toBeUndefined();
    expect(screen.getByText("3 source files · 900 lines")).toBeTruthy();
    fireEvent.click(screen.getByRole("checkbox", { name: "also read documentation" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "also read configuration" }));
    await waitFor(() => { expect(getIn(bodies.at(-1)?.config ?? {}, ["scope", "alsoRead"])).toEqual(["configuration", "documentation"]); }, AFTER_CHECK);
    expect(await screen.findByText("3 files · 900 lines", {}, AFTER_CHECK)).toBeTruthy();
    expect(screen.getByText(/whole project with its configuration and documentation/u)).toBeTruthy();
  });

  it("leaves the files that look generated out, each with its reason, and reads one anyway when it is unticked", async () => {
    stubBrowser();
    const bodies: Body[] = [];
    stubControlPlane({ ...BASE_ROUTES, "POST /preflight": ({ body }: { body: Body }) => { bodies.push(body); return { ...READY, estimate: { ...READY.estimate, suggestedLeaveOut: SUGGESTED } }; } });
    visit(FORM);
    render(<App />);
    await screen.findByRole("radio", { name: "Deep" });
    project("/work/fixture");
    const generated = await screen.findByRole("list", { name: "generated files" }, AFTER_CHECK);
    // Closed by default: one line per file, its reason and its lines.
    expect(generated.closest("details")?.open).toBe(false);
    expect(generated.closest("details")?.querySelector("summary")?.textContent).toBe("Left out · 1 generated file · 200 lines");
    expect(generated.textContent).toBe("mobile/lib/db.g.dartits first lines say: // GENERATED CODE - DO NOT MODIFY BY HAND200");
    expect(checked("leave out mobile/lib/db.g.dart")).toBe(true);
    expect(leftOutPaths()).toBe("mobile/lib/db.g.dart\nserver/main_test.go");
    // Leaving it out is the check's own setting: the page is not edited by it.
    expect(screen.getByText("2 source files · 700 lines")).toBeTruthy();
    fireEvent.click(screen.getByRole("checkbox", { name: "leave out mobile/lib/db.g.dart" }));
    expect(leftOutPaths()).toBe("server/main_test.go");
    // A later check does not leave it out again.
    fireEvent.click(screen.getByRole("radio", { name: "Balanced" }));
    await waitFor(() => expect(bodies).toHaveLength(2), AFTER_CHECK);
    expect(getIn(bodies[1]?.config ?? {}, ["scope", "exclude"])).toEqual(["server/main_test.go"]);
    expect(leftOutPaths()).toBe("server/main_test.go");
  });

  it("sets the depth, the third finder and each step as a choice of its own, with the plan review recommended off and why", async () => {
    stubBrowser();
    const bodies: Body[] = [];
    stubControlPlane({ ...BASE_ROUTES, "POST /preflight": ({ body }: { body: Body }) => { bodies.push(body); return READY; } });
    visit("?page=new-run&from=template:subscription-audit");
    render(<App />);
    fireEvent.click(await screen.findByRole("radio", { name: "Cheap" }));
    expect((screen.getByRole("radio", { name: "Cheap" }) as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByRole("checkbox", { name: "add a third finder" }));
    expect(screen.getByRole("radio", { name: "Cheap" }).closest(".lineup-card")?.textContent).toContain("Gemini 3.8 Flash · high");
    const steps = screen.getByRole("list", { name: "steps" });
    expect(within(steps).getAllByRole("listitem").map((item) => item.querySelector(".step__name")?.textContent)).toEqual(["Find issuesalways", "Merge duplicates", "Review roundrecommended off", "Check each issuealways", "Second opinion", "Search for variants", "Write the planalways", "Review the planrecommended off"]);
    expect(steps.textContent).toContain("it caught 1 of the 21 plan errors met when the plan was carried out");
    expect(checked("Review the plan")).toBe(false);
    fireEvent.click(screen.getByRole("checkbox", { name: "Review the plan" }));
    fireEvent.click(screen.getByRole("radio", { name: "Critical and high issues only" }));
    project("/work/fixture");
    await waitFor(() => expect(bodies).toHaveLength(1), AFTER_CHECK);
    const sent = bodies[0]?.config ?? {};
    expect([sent["auditDepth"], getIn(sent, ["workflow", "preset"]), getIn(sent, ["workflow", "critic"]), getIn(sent, ["models", "auditor-c", "modelId"]), getIn(sent, ["models", "auditor-a", "modelId"]), getIn(sent, ["workflow", "modelExecution", "planScope", "minimumSeverity"])])
      .toEqual(["cheap", "audit-three-finders", true, "gemini-3.8-flash-high", "claude-sonnet-5-5", "high"]);
  });

  it("offers the variant search as a step, off by default, with Sonnet searching or Gemini when it is a finder", async () => {
    stubBrowser();
    const bodies: Body[] = [];
    stubControlPlane({ ...BASE_ROUTES, "POST /preflight": ({ body }: { body: Body }) => { bodies.push(body); return READY; } });
    visit("?page=new-run&from=template:subscription-audit");
    render(<App />);
    await screen.findByRole("radio", { name: "Deep" });
    expect(checked("Search for variants")).toBe(false);
    fireEvent.click(screen.getByRole("checkbox", { name: "Search for variants" }));
    project("/work/fixture");
    await waitFor(() => expect(bodies).toHaveLength(1), AFTER_CHECK);
    const sent = bodies[0]?.config ?? {};
    expect([getIn(sent, ["workflow", "variantSearch"]), getIn(sent, ["workflow", "modelExecution", "roles", "variantSearcher"]), getIn(sent, ["models", "variant-searcher", "modelId"]), getIn(sent, ["workflow", "modelExecution", "stageEffort", "variantSearch"])])
      .toEqual([true, "variant-searcher", "claude-sonnet-5-5", "high"]);
    fireEvent.click(screen.getByRole("checkbox", { name: "add a third finder" }));
    await waitFor(() => expect(getIn(bodies.at(-1)?.config ?? {}, ["workflow", "modelExecution", "roles", "variantSearcher"])).toBe("auditor-c"), AFTER_CHECK);
    expect(getIn(bodies.at(-1)?.config ?? {}, ["models", "variant-searcher"])).toBeUndefined();
  });

  it("says in words why the project cannot be read, keeps the code one click down, and does not call it ready", async () => {
    stubBrowser();
    let answer: unknown = { ...READY, ready: false, estimate: null, estimateError: "REPOSITORY_FILE_LIMIT_EXCEEDED:1000" };
    stubControlPlane({ ...BASE_ROUTES, "POST /preflight": () => answer });
    visit(FORM);
    render(<App />);
    await screen.findByRole("radio", { name: "Deep" });
    project("/work/fixture");
    expect(await screen.findByText(/^The project has more than 1,000 source files, more than one run reads\./u, {}, AFTER_CHECK)).toBeTruthy();
    expect(screen.getByText("REPOSITORY_FILE_LIMIT_EXCEEDED:1000").closest("details")).toBeTruthy();
    expect(screen.queryByText("Ready to start.")).toBeNull();
    // The words link up to the section that says why.
    const unread = within(screen.getByRole("region", { name: "check result" })).getByRole("link", { name: "the project could not be read" });
    expect([unread.closest("p")?.textContent, unread.getAttribute("href")]).toEqual(["Not ready: the project could not be read (above).", "#project"]);
    answer = json({ statusCode: 404, error: "Not Found", message: "REPOSITORY_NOT_FOUND:/work/absent" }, 404);
    project("/work/absent");
    expect(await screen.findByText("There is no folder at /work/absent.", {}, AFTER_CHECK)).toBeTruthy();
    // A leave-out the snapshot cannot read as a path inside the project stops the check, rather than being read one
    // way by the count and another by the run.
    answer = { ...READY, ready: false, estimate: null, estimateError: "SCOPE_EXCLUSION_NOT_IN_REPOSITORY:/work/fixture/docs" };
    project("/work/fixture");
    expect(await screen.findByText("The leave-out \"/work/fixture/docs\" is not a path inside the project. Write it from the project's folder, such as docs or src/generated, under More options.", {}, AFTER_CHECK)).toBeTruthy();
  });

  it("lists the folders of a project over the file limit, and reads it again once folders are left out", async () => {
    stubBrowser();
    const bodies: Body[] = [];
    const over = { ...READY, ready: false, estimate: null, estimateError: "REPOSITORY_FILE_LIMIT_EXCEEDED:1000",
      folders: { complete: true, folders: [{ path: "app", files: 700 }, { path: "vendor", files: 301 }, { path: "", files: 1 }] } };
    // Once it fits, the folders it leaves out are not listed: the whole project is still more than a run reads.
    const fits = { ...READY, estimate: { ...READY.estimate, read: { complete: false, files: FILES } } };
    stubControlPlane({ ...BASE_ROUTES, "POST /preflight": ({ body }: { body: Body }) => { bodies.push(body); return bodies.length === 2 ? fits : over; } });
    visit(FORM);
    render(<App />);
    await screen.findByRole("radio", { name: "Deep" });
    project("/work/fixture");
    const folders = await screen.findByRole("table", { name: "folders" }, AFTER_CHECK);
    expect(within(folders).getAllByRole("row").slice(1).map(({ textContent }) => textContent)).toEqual(["app700", "vendor301", "files at the top1"]);
    expect(screen.getByText("1,002 source files: a run reads at most 1,000. Leave out folders until it fits.")).toBeTruthy();
    fireEvent.click(screen.getByRole("checkbox", { name: "read vendor" }));
    expect(screen.getByText("701 source files with these folders left out: that fits.")).toBeTruthy();
    expect(await screen.findByText("Ready to start.", {}, AFTER_CHECK)).toBeTruthy();
    expect(getIn(bodies[1]?.config ?? {}, ["scope", "exclude"])).toEqual(["vendor"]);
    // The folder left out stays a row, ticked back in to read the project again.
    expect(within(screen.getByRole("table", { name: "folders" })).getAllByRole("row").at(-1)?.textContent).toBe("vendornot countedleft out");
    fireEvent.click(screen.getByRole("checkbox", { name: "read vendor" }));
    await waitFor(() => expect(bodies).toHaveLength(3), AFTER_CHECK);
    expect(getIn(bodies[2]?.config ?? {}, ["scope", "exclude"])).toEqual(["server/main_test.go"]);
  });

  it("keeps the tests' tick and one row per folder when an over-limit project's next read no longer lists the tests", async () => {
    stubBrowser();
    const bodies: Body[] = [];
    // The whole project is over the limit, so each read lists only what its leave-outs let through.
    const answer = ({ body }: { body: Body }) => {
      bodies.push(body);
      const files = getIn(body.config, ["scope", "exclude"]) === undefined ? FILES : FILES.filter(({ test }) => !test);
      return { ...READY, estimate: { ...READY.estimate, read: { complete: false, files } } };
    };
    stubControlPlane({ ...BASE_ROUTES, "POST /preflight": answer });
    visit(FORM);
    render(<App />);
    await screen.findByRole("radio", { name: "Deep" });
    project("/work/fixture");
    await screen.findByRole("checkbox", { name: "audit the tests" }, AFTER_CHECK);
    expect(checked("audit the tests")).toBe(false);
    fireEvent.click(screen.getByRole("checkbox", { name: "audit the tests" }));
    await waitFor(() => expect(bodies).toHaveLength(2), AFTER_CHECK);
    expect(getIn(bodies[1]?.config ?? {}, ["scope", "exclude"])).toBeUndefined();
    await screen.findByText("Ready to start.", {}, AFTER_CHECK);
    fireEvent.click(screen.getByRole("checkbox", { name: "audit the tests" }));
    await waitFor(() => expect(bodies).toHaveLength(3), AFTER_CHECK);
    expect(await screen.findByText("Ready to start.", {}, AFTER_CHECK)).toBeTruthy();
    expect(screen.queryByText("No tests found by their names or folders.")).toBeNull();
    expect(checked("audit the tests")).toBe(false);
    expect(screen.getByText(/100 lines left out/u)).toBeTruthy();
    expect(within(screen.getByRole("table", { name: "folders" })).queryByText("server/main_test.go")).toBeNull();
  });

  it("leaves out a file over the read limit with one click, and reads the project again", async () => {
    stubBrowser();
    const bodies: Body[] = [];
    const large = { ...READY, ready: false, estimate: null, estimateError: "REPOSITORY_FILE_TOO_LARGE:packages/api/generated.ts" };
    stubControlPlane({ ...BASE_ROUTES, "POST /preflight": ({ body }: { body: Body }) => { bodies.push(body); return bodies.length === 1 ? large : READY; } });
    visit(FORM);
    render(<App />);
    await screen.findByRole("radio", { name: "Deep" });
    project("/work/fixture");
    expect(await screen.findByText("packages/api/generated.ts is larger than 512 KB, more than a run reads in one file.", {}, AFTER_CHECK)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Leave it out" }));
    expect(await screen.findByText("Ready to start.", {}, AFTER_CHECK)).toBeTruthy();
    expect(getIn(bodies[1]?.config ?? {}, ["scope", "exclude"])).toEqual(["packages/api/generated.ts"]);
  });

  it("leaves out a file over the read limit whose path holds a space, by its whole path", async () => {
    stubBrowser();
    const bodies: Body[] = [];
    const path = "packages/my api/generated file.ts";
    const large = { ...READY, ready: false, estimate: null, estimateError: `REPOSITORY_FILE_TOO_LARGE:${path}` };
    stubControlPlane({ ...BASE_ROUTES, "POST /preflight": ({ body }: { body: Body }) => { bodies.push(body); return bodies.length === 1 ? large : READY; } });
    visit(FORM);
    render(<App />);
    await screen.findByRole("radio", { name: "Deep" });
    project("/work/fixture");
    expect(await screen.findByText(`${path} is larger than 512 KB, more than a run reads in one file.`, {}, AFTER_CHECK)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Leave it out" }));
    expect(await screen.findByText("Ready to start.", {}, AFTER_CHECK)).toBeTruthy();
    expect(getIn(bodies[1]?.config ?? {}, ["scope", "exclude"])).toEqual([path]);
  });

  it("leaves the tests of a diff out of nothing, so the whole project is not left without a folder when the scope goes back", async () => {
    stubBrowser();
    // A diff lists only the files it changes: here one test of a folder that holds source too.
    const answer = ({ body }: { body: Body }) => {
      const diff = getIn(body.config, ["scope", "kind"]) === "diff";
      const files = diff ? [{ path: "src/a.test.ts", lines: 50, test: true, leftOut: false }] : [{ path: "src/a.ts", lines: 100, test: false, leftOut: false }, { path: "src/a.test.ts", lines: 50, test: true, leftOut: false }];
      return { ...READY, estimate: { ...READY.estimate, read: { complete: true, files } } };
    };
    stubControlPlane({ ...BASE_ROUTES, "POST /preflight": answer });
    visit(FORM);
    render(<App />);
    fireEvent.change(await screen.findByRole("combobox", { name: "scope" }), { target: { value: "diff" } });
    project("/work/fixture");
    expect(await screen.findByText("Ready to start.", {}, AFTER_CHECK)).toBeTruthy();
    expect(leftOutPaths()).toBe("");
    fireEvent.change(screen.getByRole("combobox", { name: "scope" }), { target: { value: "repository" } });
    await waitFor(() => expect(leftOutPaths()).toBe("src/a.test.ts"), AFTER_CHECK);
  });

  it("starts the next project's leave-outs afresh: the folders and the tests of the first are not carried over", async () => {
    stubBrowser();
    const here = [{ path: "spec/x.test.ts", lines: 50, test: true, leftOut: false }, { path: "src/app.ts", lines: 100, test: false, leftOut: false }];
    const there = [{ path: "spec/prod.ts", lines: 80, test: false, leftOut: false }, { path: "app/b.ts", lines: 60, test: false, leftOut: false }, { path: "app/b.test.ts", lines: 40, test: true, leftOut: false }];
    stubControlPlane({ ...BASE_ROUTES, "POST /preflight": ({ body }: { body: Body }) => ({ ...READY, repository: body.repository, estimate: { ...READY.estimate, read: { complete: true, files: body.repository === "/work/here" ? here : there } } }) });
    visit(FORM);
    render(<App />);
    await screen.findByRole("radio", { name: "Deep" });
    project("/work/here");
    await waitFor(() => expect(leftOutPaths()).toBe("spec"), AFTER_CHECK);
    project("/work/there");
    await waitFor(() => expect(leftOutPaths()).toBe("app/b.test.ts"), AFTER_CHECK);
    // The tests ticked in for one project do not stay ticked in for the next.
    fireEvent.click(screen.getByRole("checkbox", { name: "audit the tests" }));
    expect(leftOutPaths()).toBe("");
    project("/work/here");
    await waitFor(() => expect(leftOutPaths()).toBe("spec"), AFTER_CHECK);
  });

  it("keeps the leave-outs of an imported lineup as they are written, tests and all", async () => {
    stubBrowser();
    stubControlPlane({ ...BASE_ROUTES, "POST /preflight": READY });
    visit("?page=new-run&from=template:subscription-audit");
    render(<App />);
    await screen.findByRole("radio", { name: "Deep" });
    const lineup = JSON.stringify(setIn(template("subscription-audit").config, ["scope", "exclude"], ["vendor"]));
    fireEvent.change(screen.getByLabelText("import a lineup file"), { target: { files: [{ name: "lineup.json", text: async () => lineup }] } });
    await screen.findByText("imported lineup.json");
    project("/work/fixture");
    expect(await screen.findByText("Ready to start.", {}, AFTER_CHECK)).toBeTruthy();
    expect(leftOutPaths()).toBe("vendor");
    expect(checked("audit the tests")).toBe(true);
  });

  it("keeps the tests of a project that holds nothing else, ticked, and reads it", async () => {
    stubBrowser();
    const only = { ...READY, estimate: { ...READY.estimate, estimate: { ...READY.estimate.estimate, files: 1, lines: 50 }, read: { complete: true, files: [{ path: "test/a.test.ts", lines: 50, test: true, leftOut: false }] } } };
    stubControlPlane({ ...BASE_ROUTES, "POST /preflight": only });
    visit(FORM);
    render(<App />);
    await screen.findByRole("radio", { name: "Deep" });
    project("/work/fixture");
    expect(await screen.findByText("Ready to start.", {}, AFTER_CHECK)).toBeTruthy();
    expect(leftOutPaths()).toBe("");
    expect(checked("audit the tests")).toBe(true);
  });

  it("leaves no tests out of some folders that hold nothing else", async () => {
    stubBrowser();
    const only = { ...READY, estimate: { ...READY.estimate, estimate: { ...READY.estimate.estimate, files: 1, lines: 50 }, read: { complete: true, files: [{ path: "src/a.test.ts", lines: 50, test: true, leftOut: false }] } } };
    stubControlPlane({ ...BASE_ROUTES, "POST /preflight": only });
    visit(FORM);
    render(<App />);
    fireEvent.change(await screen.findByRole("combobox", { name: "scope" }), { target: { value: "module" } });
    fireEvent.change(screen.getByRole("textbox", { name: "modules" }), { target: { value: "src" } });
    project("/work/fixture");
    expect(await screen.findByText("Ready to start.", {}, AFTER_CHECK)).toBeTruthy();
    expect(leftOutPaths()).toBe("");
  });

  it("names what this computer lacks in one line beside Start, pointing up, with the recorded codes one click down", async () => {
    stubBrowser();
    stubControlPlane({ ...BASE_ROUTES, "GET /diagnostics/environment": ENVIRONMENT, "GET /diagnostics/usage-windows": NOT_READ,
      "POST /preflight": { ...READY, ready: false, diagnostics: [{ code: "SUBSCRIPTION_CLI_NOT_INSTALLED:claude-code", severity: "error", scope: "environment", path: "$environment", message: "Claude Code is not available." },
        { code: "SUBSCRIPTION_CLI_UNVERIFIED:antigravity-cli", severity: "warning", scope: "configuration", path: "workflow", message: "Antigravity support is declared but not yet verified." }] } });
    visit(FORM);
    render(<App />);
    await screen.findByRole("radio", { name: "Deep" });
    const computer = await screen.findByRole("table", { name: "CLIs on this computer" });
    await waitFor(() => expect(within(computer).getAllByRole("row").map(({ textContent }) => textContent)).toEqual([
      "Claude Code 2.1.310not installedhow to fixInstall Claude Code.in this lineup", "Codex CLI 0.162.1signed inin this lineup", "Antigravity CLI 1.4.7readyoffers Gemini 3.8 Flash (High), Gemini 4 Argonnot in this lineup", "Codex usagenot read"]));
    // Every copy found is named, and which one is used (observed October 26, 2026: the ChatGPT app's older Codex CLI).
    expect(document.querySelector(".computer-paths")?.textContent).toContain("Codex CLI · C:/bin/codex.cmd; also 0.158.0 at /Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex, not used");
    project("/work/fixture");
    const result = await screen.findByRole("region", { name: "check result" }, AFTER_CHECK);
    const up = within(result).getByRole("link", { name: "This computer" });
    expect([up.closest("p")?.textContent, up.getAttribute("href")]).toEqual(["Not ready: Claude Code is not installed; see This computer above.", "#computer"]);
    // This computer's problem is not repeated; its code, and the check's note, are one click down.
    expect(result.textContent).not.toContain("Claude Code is not available.");
    expect(within(result).getByText("SUBSCRIPTION_CLI_NOT_INSTALLED:claude-code").closest("details")?.querySelector("summary")?.textContent).toBe("recorded codes, and 1 note from the check");
  });

  it("shows what Codex's meters say once they are read, apart from the CLIs, and says Claude Code's are not read", async () => {
    stubBrowser();
    const claudeReady = { ...ENVIRONMENT, clis: ENVIRONMENT.clis.map((cli) => cli.transport === "claude-code-cli" ? { ...cli, path: "C:/bin/claude.exe", state: "ready", note: "signed in", fix: null } : cli) };
    const calls = stubControlPlane({ ...BASE_ROUTES, "GET /diagnostics/environment": claudeReady, "GET /diagnostics/usage-windows": codexRead(31) });
    visit(FORM);
    render(<App />);
    const computer = await screen.findByRole("table", { name: "CLIs on this computer" });
    // The CLIs are listed whether or not the meters have come back. The five-hour reset, two hours on, names its day
    // when it falls after midnight: the test failed when run after 22:00 (November 22, 2026).
    await waitFor(() => expect(within(computer).getByText(/^5-hour window 31% used, resets (?:\w{3} )?\d\d:\d\d; week 5%, resets \w{3} \d\d:\d\d · plus plan$/u)).toBeTruthy());
    expect(within(computer).getByText("not read: Claude Code shows its windows only in a model call")).toBeTruthy();
    expect(calls.filter((call) => call === "GET /diagnostics/usage-windows")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    await waitFor(() => expect(calls).toContain("GET /diagnostics/usage-windows?refresh=1"));
  });

  it("says a run of the size that paused Codex's five-hour window is likely to pause on it, with its basis, and still lets it start", async () => {
    stubBrowser();
    stubControlPlane({ ...BASE_ROUTES, "GET /diagnostics/environment": ENVIRONMENT, "GET /diagnostics/usage-windows": codexRead(31), "POST /preflight": BIG });
    visit(FORM);
    render(<App />);
    await screen.findByRole("radio", { name: "Deep" });
    // Before a project is read there is no size to warn of.
    expect(document.querySelector("[data-pause]")).toBeNull();
    project("/work/big");
    expect(await screen.findByText("Ready to start.", {}, AFTER_CHECK)).toBeTruthy();
    const codex = await screen.findByText(/^A run this size is likely to pause on Codex's five-hour window/u);
    expect(codex.textContent).toBe("A run this size is likely to pause on Codex's five-hour window: about 115–155% of it, from 1.4–1.8% of a window per 1,000 lines on the measured runs. A window held about 10.6M tokens on ChatGPT Plus; on your plan it may hold more or less. A run that pauses carries on by itself after the reset.");
    expect(screen.queryByText(/on Claude Code's five-hour window/u)).toBeNull();
    expect((screen.getByRole("button", { name: "Start audit" }) as HTMLButtonElement).disabled).toBe(false);
    // Where each window was measured is one click down.
    expect(screen.getByText(/Codex's five-hour window, about 10\.6M tokens on ChatGPT Plus: November 1, 2026, a social web app/u)).toBeTruthy();
  });

  it("says nothing alarming when the meters cannot be read, and warns of a window already used when a smaller run would not fit what is left", async () => {
    stubBrowser();
    stubControlPlane({ ...BASE_ROUTES, "GET /diagnostics/environment": ENVIRONMENT, "POST /preflight": READY });
    visit(FORM);
    render(<App />);
    await screen.findByRole("radio", { name: "Deep" });
    project("/work/fixture");
    expect(await screen.findByText("Ready to start.", {}, AFTER_CHECK)).toBeTruthy();
    // The route is not there at all (a server that predates it): the row says "not read", and no pause is claimed of a run that fits.
    const computer = await screen.findByRole("table", { name: "CLIs on this computer" });
    await waitFor(() => expect(within(computer).getByText("not read")).toBeTruthy());
    expect(document.querySelector("[data-pause]")).toBeNull();
    cleanup();
    stubControlPlane({ ...BASE_ROUTES, "GET /diagnostics/environment": ENVIRONMENT, "GET /diagnostics/usage-windows": codexRead(90), "POST /preflight": sized(10_000) });
    render(<App />);
    await screen.findByRole("radio", { name: "Deep" });
    project("/work/fixture");
    expect(await screen.findByText(/^Codex's five-hour window is 90% used now, and a run this size takes about 10–20% of it/u, {}, AFTER_CHECK)).toBeTruthy();
  });

  it("changes a step's model and effort in place, marks the depth changed, and resets it from the card", async () => {
    stubBrowser();
    const bodies: Body[] = [];
    stubControlPlane({ ...BASE_ROUTES, "POST /preflight": ({ body }: { body: Body }) => { bodies.push(body); return READY; } });
    visit(FORM);
    render(<App />);
    await screen.findByRole("radio", { name: "Deep" });
    const planner = screen.getByRole("combobox", { name: "model: write the plan" }) as HTMLSelectElement;
    expect(planner.value).toBe("t:claude-code-cli|claude-opus-5-5");
    // Gemini is never offered for a core step.
    expect([...planner.options].map(({ value }) => value).some((value) => value.includes("antigravity"))).toBe(false);
    fireEvent.change(planner, { target: { value: "t:claude-code-cli|claude-sonnet-5-5" } });
    fireEvent.change(screen.getByRole("combobox", { name: "effort: write the plan" }), { target: { value: "max" } });
    expect(screen.getByRole("radio", { name: "Deep" }).closest(".lineup-card")?.textContent).toContain("Deep, changed");
    expect(screen.getByRole("radio", { name: "Deep" }).closest(".lineup-card")?.textContent).toContain("Sonnet 5.5 · max");
    project("/work/fixture");
    await waitFor(() => expect(bodies).toHaveLength(1), AFTER_CHECK);
    const sent = bodies[0]?.config ?? {};
    const plans = String(getIn(sent, ["workflow", "modelExecution", "roles", "planner"]));
    expect([getIn(sent, ["models", plans, "modelId"]), getIn(sent, ["models", "auditor-a", "modelId"]), getIn(sent, ["workflow", "modelExecution", "stageEffort", "planner", plans])]).toEqual(["claude-sonnet-5-5", "claude-opus-5-5", "max"]);
    fireEvent.click(screen.getByRole("button", { name: "reset to deep" }));
    expect(screen.getByRole("radio", { name: "Deep" }).closest(".lineup-card")?.textContent).not.toContain("changed");
    expect((screen.getByRole("combobox", { name: "model: write the plan" }) as HTMLSelectElement).value).toBe("t:claude-code-cli|claude-opus-5-5");
  });

  it("takes any model the lineup reaches as the third finder, Argon first when Antigravity offers it and no Neon, and says it is not measured", async () => {
    stubBrowser();
    const bodies: Body[] = [];
    stubControlPlane({ ...BASE_ROUTES, "GET /diagnostics/environment": ENVIRONMENT, "POST /preflight": ({ body }: { body: Body }) => { bodies.push(body); return READY; } });
    visit(FORM);
    render(<App />);
    await screen.findByRole("table", { name: "CLIs on this computer" });
    fireEvent.click(screen.getByRole("checkbox", { name: "add a third finder" }));
    const third = screen.getByRole("combobox", { name: "model: third finder" }) as HTMLSelectElement;
    expect(third.value).toBe("t:antigravity-cli|gemini-3.8-flash");
    expect([...third.options].map(({ textContent }) => textContent).slice(0, 3)).toEqual(["Gemini 4 Argon (earlier frontier, its own weekly limit, not measured)", "Gemini 3.8 Flash", "Opus 5.5 (used by the measured runs)"]);
    expect([...third.options].at(-1)?.textContent).toBe("another model: an OpenAI-compatible endpoint…");
    fireEvent.change(third, { target: { value: "t:antigravity-cli|gemini-4-argon" } });
    expect(screen.getByText(/this model as a third finder is not measured/u)).toBeTruthy();
    expect(screen.getByText(/Through Antigravity: Google's terms/u)).toBeTruthy();
    project("/work/fixture");
    await waitFor(() => expect(bodies).toHaveLength(1), AFTER_CHECK);
    expect([getIn(bodies[0]?.config ?? {}, ["models", "auditor-c", "modelId"]), getIn(bodies[0]?.config ?? {}, ["workflow", "preset"])]).toEqual(["gemini-4-argon", "audit-three-finders"]);
  });

  // The owner could not choose GPT-6.3 Astra or Opus 5.6 (December 21, 2026): arbitra knew only its own list.
  it("offers what Claude Code and Codex list here, and keeps a model Codex does not list where the lineup has it", async () => {
    stubBrowser();
    const bodies: Body[] = [];
    const [claude, codex, agy] = ENVIRONMENT.clis;
    const efforts = ["low", "high"];
    const clis = [{ ...claude, state: "ready", models: [{ id: "claude-opus-5-6", name: "Opus 5.6", description: "For complex work", efforts }, { id: "claude-opus-6", name: "Opus 6", description: "Newest and largest", efforts }] },
      { ...codex, state: "ready", models: [{ id: "gpt-6.3-astra", name: "GPT-6.3-Astra", efforts }, { id: "gpt-6-astra", name: "GPT-6-Astra", efforts }, { id: "gpt-6-luna", name: "GPT-6-Luna", efforts }] }, agy];
    stubControlPlane({ ...BASE_ROUTES, "GET /diagnostics/environment": { ...ENVIRONMENT, clis }, "POST /preflight": ({ body }: { body: Body }) => { bodies.push(body); return READY; } });
    visit(FORM);
    render(<App />);
    const table = await screen.findByRole("table", { name: "CLIs on this computer" });
    expect(within(table).getByRole("cell", { name: "offers Opus 6" })).toBeTruthy();
    expect(within(table).getByRole("cell", { name: "offers GPT-6.3 Astra, GPT-6 Luna" })).toBeTruthy();
    const names = (select: HTMLElement) => [...(select as HTMLSelectElement).options].map(({ textContent }) => textContent);
    const second = screen.getByRole("combobox", { name: "model: finder 2" }) as HTMLSelectElement;
    expect([second.selectedOptions[0]?.textContent, ...names(second).slice(1)]).toEqual(["GPT-6.1 Sol (Codex does not offer it)", "GPT-6.3 Astra (most capable, heaviest on usage)", "GPT-6 Luna (faster, lighter on usage)"]);
    expect(names(screen.getByRole("combobox", { name: "model: finder 1" }))).toEqual(expect.arrayContaining(["Opus 5.5 (used by the measured runs)", "Opus 5.6 (newest Opus)", "Opus 6 (Newest and largest, not measured)"]));
    const change = screen.getByRole("combobox", { name: "model for auditor-b" }) as HTMLSelectElement;
    expect([change.selectedOptions[0]?.textContent, screen.queryByRole("textbox", { name: "model ID for auditor-b" })]).toEqual(["GPT-6.1 Sol · Codex does not offer it", null]);
    // The list does not touch the lineup: it is still the template's, unchanged.
    expect(screen.getByRole("radio", { name: "Deep" }).closest(".lineup-card")?.textContent).not.toContain("changed");
    fireEvent.change(screen.getByRole("combobox", { name: "model: finder 1" }), { target: { value: "t:claude-code-cli|claude-opus-6" } });
    fireEvent.change(change, { target: { value: "gpt-6.3-astra" } });
    expect(names(change)).not.toContain("GPT-6.1 Sol · Codex does not offer it");
    // Deep asks finder 1 for xhigh, which this model does not take: the page names the effort it will run at.
    expect((screen.getByRole("combobox", { name: "effort: finder 1" }) as HTMLSelectElement).value).toBe("high");
    expect(screen.getByRole("radio", { name: "Deep" }).closest(".lineup-card")?.textContent).toContain("Opus 6 · high");
    project("/work/fixture");
    await waitFor(() => expect(bodies).toHaveLength(1), AFTER_CHECK);
    expect(getIn(bodies[0]?.config ?? {}, ["models", "auditor-a"])).toMatchObject({ transport: "claude-code-cli", modelId: "claude-opus-6", limits: { contextTokens: 180_000 }, effort: { supported: efforts } });
    expect(getIn(bodies[0]?.config ?? {}, ["models", "auditor-b"])).toMatchObject({ transport: "codex-cli", modelId: "gpt-6.3-astra", limits: { contextTokens: 240_000 } });
  });

  it("takes a model the person names as the third finder: Kimi through Moonshot's OpenAI-compatible endpoint", async () => {
    stubBrowser();
    const bodies: Body[] = [];
    stubControlPlane({ ...BASE_ROUTES, "POST /preflight": ({ body }: { body: Body }) => { bodies.push(body); return READY; } });
    visit(FORM);
    render(<App />);
    await screen.findByRole("radio", { name: "Deep" });
    fireEvent.click(screen.getByRole("checkbox", { name: "add a third finder" }));
    fireEvent.change(screen.getByRole("combobox", { name: "model: third finder" }), { target: { value: "add another model" } });
    const form = screen.getByRole("group", { name: "another model: third finder" });
    expect([(within(form).getByRole("textbox", { name: "base URL: third finder" }) as HTMLInputElement).value, (within(form).getByRole("textbox", { name: "key variable: third finder" }) as HTMLInputElement).value])
      .toEqual(["https://api.moonshot.ai/v1", "ARBITRA_MOONSHOT_API_KEY"]);
    expect((within(form).getByRole("button", { name: "use it" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(within(form).getByRole("textbox", { name: "model ID: third finder" }), { target: { value: "kimi-3.1" } });
    const base = within(form).getByRole("textbox", { name: "base URL: third finder" });
    fireEvent.change(base, { target: { value: "http://localhost.example.com" } });
    expect(within(form).getByText(/this computer.*https/iu)).toBeTruthy();
    expect((within(form).getByRole("button", { name: "use it" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(base, { target: { value: "https://api.moonshot.ai/v1" } });
    fireEvent.click(within(form).getByRole("button", { name: "use it" }));
    const third = screen.getByRole("combobox", { name: "model: third finder" }) as HTMLSelectElement;
    const route = screen.getByRole("radiogroup", { name: "models run through" });
    expect(route.textContent).not.toContain("no API key is used");
    expect(route.textContent).toContain("ARBITRA_MOONSHOT_API_KEY");
    expect([third.value, third.selectedOptions[0]?.textContent]).toEqual(["e:moonshot|kimi-3.1", "kimi-3.1 (not measured)"]);
    expect(screen.getByText(/this model as a third finder is not measured/u)).toBeTruthy();
    expect(screen.getByRole("radio", { name: "Deep" }).closest(".lineup-card")?.textContent).toContain("kimi-3.1 · high");
    project("/work/fixture");
    await waitFor(() => expect(bodies).toHaveLength(1), AFTER_CHECK);
    const sent = bodies[0]?.config ?? {};
    expect([getIn(sent, ["models", "auditor-c", "transport"]), getIn(sent, ["models", "auditor-c", "modelId"]), getIn(sent, ["workflow", "modelExecution", "modelEndpoints", "auditor-c"])]).toEqual(["openai-chat", "kimi-3.1", "moonshot"]);
    expect(getIn(sent, ["workflow", "modelExecution", "endpoints"])).toContainEqual({ id: "moonshot", providerId: "moonshot", transport: "openai-chat", endpoint: "https://api.moonshot.ai/v1", apiKeyEnvVar: "ARBITRA_MOONSHOT_API_KEY" });
  });

  it("reaches the same depths through API keys, and says a model with no API equivalent on its card", async () => {
    stubBrowser();
    const bodies: Body[] = [];
    stubControlPlane({ ...BASE_ROUTES, "GET /diagnostics/environment": ENVIRONMENT, "POST /preflight": ({ body }: { body: Body }) => { bodies.push(body); return READY; } });
    visit(FORM);
    render(<App />);
    await screen.findByRole("table", { name: "CLIs on this computer" });
    fireEvent.click(screen.getByRole("checkbox", { name: "add a third finder" }));
    fireEvent.change(screen.getByRole("combobox", { name: "model: third finder" }), { target: { value: "t:antigravity-cli|gemini-4-argon" } });
    fireEvent.click(screen.getByRole("radio", { name: "API keys" }));
    expect(within(screen.getByRole("radiogroup", { name: "models run through" })).getByText(/ARBITRA_ANTHROPIC_API_KEY, ARBITRA_OPENAI_API_KEY, ARBITRA_GEMINI_API_KEY/u)).toBeTruthy();
    expect(within(screen.getByRole("table", { name: "CLIs on this computer" })).getByText(/read from ARBITRA_ANTHROPIC_API_KEY/u)).toBeTruthy();
    const deep = screen.getByRole("radio", { name: "Deep" }).closest(".lineup-card")?.textContent ?? "";
    expect(deep).toContain("Opus 5.5 · xhigh");
    expect(deep).toContain("Gemini 4 Argon · not offered through an API key");
    fireEvent.click(screen.getByRole("radio", { name: "Cheap" }));
    project("/work/fixture");
    await waitFor(() => expect(bodies).toHaveLength(1), AFTER_CHECK);
    const sent = bodies[0]?.config ?? {};
    expect([getIn(sent, ["models", "auditor-a", "transport"]), getIn(sent, ["models", "auditor-a", "modelId"]), getIn(sent, ["models", "auditor-b", "transport"])]).toEqual(["anthropic-messages", "claude-sonnet-5-5", "openai-responses"]);
  });

  it("says beside the other checks whether each API key is accepted and its models known, before Start", async () => {
    // Observed live (memoria, November 2026): only starting the run showed the Anthropic API route refused every call.
    stubBrowser();
    const unknown = { code: "PROVIDER_MODEL_UNKNOWN:auditor-b", severity: "error", scope: "environment", path: "models.auditor-b.modelId", message: "openai has no model \"gpt-9\" for the key in ARBITRA_OPENAI_API_KEY (profile auditor-b). Check the model's name, or whether this key's account may use it." };
    stubControlPlane({ ...BASE_ROUTES, "GET /diagnostics/environment": ENVIRONMENT, "POST /preflight": { ...READY, ready: false, diagnostics: [unknown], apiKeys: [
      { endpointId: "anthropic", providerId: "anthropic", variable: "ARBITRA_ANTHROPIC_API_KEY", state: "accepted", models: [{ profiles: ["auditor-a"], modelId: "claude-sonnet-5-5", known: true }], detail: null, cost: "models_route" },
      { endpointId: "openai", providerId: "openai", variable: "ARBITRA_OPENAI_API_KEY", state: "accepted", models: [{ profiles: ["auditor-b"], modelId: "gpt-9", known: false }], detail: null, cost: "models_route" },
      { endpointId: "gemini", providerId: "google", variable: "ARBITRA_GEMINI_API_KEY", state: "refused", models: [], detail: "INVALID_ARGUMENT API key not valid.", cost: "models_route" }] } });
    visit(FORM);
    render(<App />);
    await screen.findByRole("table", { name: "CLIs on this computer" });
    fireEvent.click(screen.getByRole("radio", { name: "API keys" }));
    project("/work/fixture");
    const table = screen.getByRole("table", { name: "CLIs on this computer" });
    expect((await within(table).findByText(/accepted by anthropic/u, {}, AFTER_CHECK)).textContent).toBe("accepted by anthropic, which knows claude-sonnet-5-5");
    expect(within(table).getByText(/accepted by openai/u).textContent).toBe("accepted by openai, which has no model gpt-9");
    expect(within(table).getByText(/refused by google/u).textContent).toBe("refused by google: INVALID_ARGUMENT API key not valid.");
    expect(within(table).getAllByText("asked without a model call")).toHaveLength(3);
    expect(within(table).getByRole("rowheader", { name: "API key ARBITRA_GEMINI_API_KEY" })).toBeTruthy();
    // Start is held until the lineup names a model the key can use.
    const problem = within(screen.getByRole("region", { name: "check result" })).getByRole("link", { name: "1 problem on this computer" });
    expect([problem.closest("p")?.textContent, problem.getAttribute("href")]).toEqual(["Not ready: 1 problem on this computer.", "#computer"]);
  });

  // Observed live (memoria, November 10–11, 2026): Opus through an API key spent its $200 credit before the plan, and
  // the plan went on through Claude Code only by a resume made by hand.
  it("lets a model through an API key go on through its CLI when it runs out, with a dollar cap, and keeps it at the depth chosen", async () => {
    stubBrowser();
    const bodies: Body[] = [];
    stubControlPlane({ ...BASE_ROUTES, "GET /diagnostics/environment": ENVIRONMENT, "POST /preflight": ({ body }: { body: Body }) => { bodies.push(body); return READY; } });
    visit(FORM);
    render(<App />);
    await screen.findByRole("table", { name: "CLIs on this computer" });
    fireEvent.click(screen.getByRole("radio", { name: "API keys" }));
    fireEvent.change(screen.getByRole("combobox", { name: "when auditor-a runs out" }), { target: { value: "route" } });
    fireEvent.change(screen.getByRole("spinbutton", { name: "dollar limit for auditor-a" }), { target: { value: "150" } });
    // The fallback does not make the lineup a mixed one: the depths stay, and a depth chosen holds for the fallback too.
    fireEvent.click(screen.getByRole("radio", { name: "Cheap" }));
    expect(screen.queryByRole("spinbutton", { name: "dollar limit for auditor-b" })).toBeNull();
    project("/work/fixture");
    await waitFor(() => expect(bodies).toHaveLength(1), AFTER_CHECK);
    const sent = bodies[0]?.config ?? {};
    expect(getIn(sent, ["workflow", "modelExecution", "fallbacks"])).toEqual({ "auditor-a": "fallback-auditor-a" });
    expect(getIn(sent, ["workflow", "modelExecution", "maximumCostUsd"])).toEqual({ "auditor-a": 150 });
    expect([getIn(sent, ["models", "fallback-auditor-a", "transport"]), getIn(sent, ["models", "fallback-auditor-a", "modelId"])]).toEqual(["claude-code-cli", "claude-sonnet-5-5"]);
  });

  it("says which dollar limits a change removed, until they are set again, and nothing when a person clears one", async () => {
    stubBrowser();
    stubControlPlane({ ...BASE_ROUTES, "GET /diagnostics/environment": ENVIRONMENT, "POST /preflight": READY });
    visit(FORM);
    render(<App />);
    await screen.findByRole("table", { name: "CLIs on this computer" });
    const limit = (): HTMLElement => screen.getByRole("spinbutton", { name: "dollar limit for auditor-a" });
    const removed = (): string | null => screen.queryByRole("status", { name: "dollar limits removed" })?.textContent ?? null;
    fireEvent.click(screen.getByRole("radio", { name: "API keys" }));
    fireEvent.change(limit(), { target: { value: "150" } });
    fireEvent.change(limit(), { target: { value: "" } });
    expect(removed()).toBeNull();
    fireEvent.change(limit(), { target: { value: "150" } });
    fireEvent.click(screen.getByRole("radio", { name: "the CLIs on this computer" }));
    expect(removed()).toMatch(/^The \$150 limit on Opus 5\.5 \(auditor-a\) was removed/u);
    // Going back to API keys starts without a limit, and still says so.
    fireEvent.click(screen.getByRole("radio", { name: "API keys" }));
    expect((limit() as HTMLInputElement).value).toBe("");
    expect(removed()).toMatch(/\$150 limit on Opus 5\.5/u);
    fireEvent.change(limit(), { target: { value: "80" } });
    expect(removed()).toBeNull();
  });

  // Observed live (November 21, 2026, agy 1.5.14): Gemini 4 Argon High met a weekly limit of its own after 34 minutes and
  // the finder was left out, while the other Gemini models had all of theirs.
  it("starts the Gemini finder on Neon with Argon, Antigravity's other usage limit, to go on with, and lets the person take it away", async () => {
    stubBrowser();
    const bodies: Body[] = [];
    const [claude, codex, agy] = ENVIRONMENT.clis;
    const antigravity = { ...agy, models: [{ id: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" }, { id: "gemini-4-argon-high", name: "Gemini 4 Argon (High)" }, { id: "gemini-3.8-flash-high", name: "Gemini 3.8 Flash (High)" }] };
    stubControlPlane({ ...BASE_ROUTES, "GET /diagnostics/environment": { ...ENVIRONMENT, clis: [claude, codex, antigravity] }, "POST /preflight": ({ body }: { body: Body }) => { bodies.push(body); return READY; } });
    visit("?page=new-run&from=template:subscription-audit-gemini");
    render(<App />);
    const when = await screen.findByRole("combobox", { name: "when auditor-c runs out" }) as HTMLSelectElement;
    await waitFor(() => expect(when.value).toBe("model"));
    expect([...when.options].map(({ textContent }) => textContent)).toEqual(["go on without it", "go on with Gemini 4 Argon high"]);
    expect(screen.getByText(/Antigravity's limits are per model/u)).toBeTruthy();
    // The template is not changed by it: nothing to save before leaving.
    expect(screen.getByRole("radio", { name: "Deep" }).closest(".lineup-card")?.textContent).not.toContain("changed");
    project("/work/fixture");
    await waitFor(() => expect(bodies).toHaveLength(1), AFTER_CHECK);
    const sent = bodies[0]?.config ?? {};
    const bindings = ["workflow", "modelExecution", "modelEndpoints"];
    expect([getIn(sent, ["models", "auditor-c", "modelId"]), getIn(sent, ["workflow", "modelExecution", "fallbacks"]), getIn(sent, ["models", "fallback-auditor-c", "modelId"]), getIn(sent, [...bindings, "fallback-auditor-c"])])
      .toEqual(["gemini-4-neon-high", { "auditor-c": "fallback-auditor-c" }, "gemini-4-argon-high", getIn(sent, [...bindings, "auditor-c"])]);
    fireEvent.change(when, { target: { value: "pause" } });
    await waitFor(() => expect(bodies).toHaveLength(2), AFTER_CHECK);
    expect([getIn(bodies[1]?.config ?? {}, ["workflow", "modelExecution", "fallbacks"]), getIn(bodies[1]?.config ?? {}, ["models", "fallback-auditor-c"])]).toEqual([undefined, undefined]);
    expect(when.value).toBe("pause");
  });

  it("starts the run from this project's last start, saved, and opens it", async () => {
    stubBrowser();
    let checked: unknown;
    const calls = stubControlPlane({ ...BASE_ROUTES, "POST /preflight": ({ body }: { body: Body }) => { checked = body.config; return READY; },
      "POST /configurations": ({ body }: { body: { name: string; config: unknown } }) => { expect(body.name).toBe("last start · fixture"); return { id: "cfg-1", name: body.name, config: body.config }; },
      "POST /runs": ({ body }: { body: unknown }) => { expect(body).toEqual({ configurationId: "cfg-1", checkedConfig: checked, repository: "/work/fixture", selection: { files: ["mobile/lib/app.dart", "mobile/lib/db.g.dart", "server/main.go"] } }); return resource({ runId: "run-new", state: "CREATED" }); },
      "GET /runs/run-new": resource({ runId: "run-new" }), "GET /runs/run-new/overview": overview({ runId: "run-new" }), ...artifactRoutes("run-new") });
    visit(FORM);
    render(<App />);
    await screen.findByRole("radio", { name: "Deep" });
    project("/work/fixture");
    await screen.findByText("Ready to start.", {}, AFTER_CHECK);
    fireEvent.click(screen.getByRole("button", { name: "Start audit" }));
    expect(await screen.findByRole("heading", { level: 1, name: "fixture · audit" })).toBeTruthy();
    expect(address().get("run")).toBe("run-new");
    expect(calls.filter((call) => call.startsWith("POST"))).toEqual(["POST /preflight", "POST /preflight", "POST /configurations", "POST /runs"]);
  });

  it("shows files that appeared since the page read the project before it starts a run that would send them", async () => {
    stubBrowser();
    let answer: unknown = READY;
    const calls = stubControlPlane({ ...BASE_ROUTES, "POST /preflight": () => answer, "POST /configurations": ({ body }: { body: { name: string; config: unknown } }) => ({ id: "cfg-1", name: body.name, config: body.config }),
      "POST /runs": ({ body }: { body: { selection?: { files: string[] } } }) => { expect(body.selection?.files).toContain("server/scratch.go"); return resource({ runId: "run-new", state: "CREATED" }); },
      "GET /runs/run-new": resource({ runId: "run-new" }), "GET /runs/run-new/overview": overview({ runId: "run-new" }), ...artifactRoutes("run-new") });
    visit(FORM);
    render(<App />);
    await screen.findByRole("radio", { name: "Deep" });
    project("/work/fixture");
    await screen.findByText("Ready to start.", {}, AFTER_CHECK);
    answer = { ...READY, estimate: { ...READY.estimate, read: { complete: true, files: [...FILES, { path: "server/scratch.go", lines: 5, test: false, leftOut: false }] } } };
    fireEvent.click(screen.getByRole("button", { name: "Start audit" }));
    expect((await screen.findByRole("alert")).textContent).toBe("The files this run reads changed since the page last read the project: server/scratch.go is new. The page now shows them. Press Start audit again to go on.");
    expect(calls).not.toContain("POST /runs");
    fireEvent.click(screen.getByRole("button", { name: "Start audit" }));
    expect(await screen.findByRole("heading", { level: 1, name: "fixture · audit" })).toBeTruthy();
  });

  it("reads nothing of a project whose files Git cannot list until the person asks for the ignored files too", async () => {
    stubBrowser();
    const bodies: Body[] = [];
    const refused = { ...READY, ready: false, estimate: null, estimateError: "REPOSITORY_GIT_LISTING_FAILED:.: Git could not say which files of this project it ignores, so nothing was read: Git was not found on this computer" };
    stubControlPlane({ ...BASE_ROUTES, "POST /preflight": ({ body }: { body: Body }) => { bodies.push(body); return getIn(body.config, ["scope", "plainFolder"]) === true ? { ...READY, estimate: { ...READY.estimate, listing: "off" } } : refused; } });
    visit(FORM);
    render(<App />);
    await screen.findByRole("radio", { name: "Deep" });
    project("/work/fixture");
    expect(await screen.findByText(/^Git could not say which files this project ignores, so nothing was read\. Install Git, then check again\./u, {}, AFTER_CHECK)).toBeTruthy();
    expect(screen.queryByText("Ready to start.")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Read ignored files too" }));
    expect(await screen.findByText("Files that Git ignores are read too, because Git is not asked.", {}, AFTER_CHECK)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Leave ignored files out" }));
    await waitFor(() => expect(getIn(bodies.at(-1)?.config ?? {}, ["scope", "plainFolder"])).toBeUndefined(), AFTER_CHECK);
  });

  // Second reading, December 20, 2026: "Read ignored files too", chosen for a project Git could not list, stayed on for the
  // next project, and a Start pressed at once started it reading that project's ignored files with nothing shown.
  it("asks Git again for the next project, and shows what a run reads before it starts one nothing was shown for", async () => {
    stubBrowser();
    const bodies: Body[] = [];
    const runs: Body[] = [];
    const refused = { ...READY, ready: false, estimate: null, estimateError: "REPOSITORY_GIT_LISTING_FAILED:.: Git could not say which files of this project it ignores, so nothing was read: Git was not found on this computer" };
    stubControlPlane({ ...BASE_ROUTES,
      "POST /preflight": ({ body }: { body: Body }) => { bodies.push(body); return getIn(body.config, ["scope", "plainFolder"]) === true ? { ...READY, estimate: { ...READY.estimate, listing: "off" } } : body.repository === "/work/broken" ? refused : READY; },
      "POST /configurations": ({ body }: { body: { name: string; config: Record<string, unknown> } }) => { runs.push({ config: body.config }); return { id: "cfg-1", name: body.name, config: body.config }; },
      "POST /runs": resource({ runId: "run-new", state: "CREATED" }), "GET /runs/run-new": resource({ runId: "run-new" }), "GET /runs/run-new/overview": overview({ runId: "run-new" }), ...artifactRoutes("run-new") });
    visit(FORM);
    render(<App />);
    await screen.findByRole("radio", { name: "Deep" });
    project("/work/broken");
    fireEvent.click(await screen.findByRole("button", { name: "Read ignored files too" }, AFTER_CHECK));
    expect(await screen.findByText("Files that Git ignores are read too, because Git is not asked.", {}, AFTER_CHECK)).toBeTruthy();
    project("/work/fixture");
    fireEvent.click(screen.getByRole("button", { name: "Start audit" }));
    await waitFor(() => expect(bodies.some((body) => body.repository === "/work/fixture")).toBe(true), AFTER_CHECK);
    expect(bodies.filter((body) => body.repository === "/work/fixture").map((body) => getIn(body.config, ["scope", "plainFolder"]))).toEqual(bodies.filter((body) => body.repository === "/work/fixture").map(() => undefined));
    expect(await screen.findByRole("alert", {}, AFTER_CHECK)).toBeTruthy();
    expect(runs).toEqual([]);
  });

  // Second check, December 21, 2026: a saved lineup that reads the ignored files too was still started by its ID after the
  // project changed, so the page showed that reading off while the lineup it started had it on, and the server refused it.
  it("sends the checked configuration and reloads a changed saved lineup without replacing the draft", async () => {
    stubBrowser();
    let checked: unknown;
    let sent: unknown;
    let reads = 0;
    const calls = stubControlPlane({ ...BASE_ROUTES,
      "GET /configurations": [{ id: "cfg-7", name: "Nightly" }],
      "GET /configurations/cfg-7": () => ({ id: "cfg-7", name: "Nightly", config: ++reads === 1 ? SCRIPTED_AUDIT : { ...SCRIPTED_AUDIT, maxConsensusRounds: 2 } }),
      "POST /preflight": ({ body }: { body: Body }) => { checked = body.config; return READY; },
      "POST /runs": ({ body }: { body: unknown }) => { sent = body; return json({ message: "CONFIGURATION_CHANGED: The saved configuration changed since the check." }, 409); },
      "POST /configurations": { id: "cfg-9" },
    });
    visit("?page=new-run&from=config:cfg-7");
    render(<App />);
    await screen.findByText("Scripted detectors");
    project("/work/fixture");
    await screen.findByText(/^Ready to start/u, {}, AFTER_CHECK);
    fireEvent.click(screen.getByRole("button", { name: "Start audit" }));
    await screen.findByText(/saved configuration changed since the check/u);
    expect(sent).toMatchObject({ configurationId: "cfg-7", checkedConfig: checked });
    expect(address().get("run")).toBeNull();
    await waitFor(() => expect(reads).toBe(2));
    fireEvent.click(screen.getByRole("button", { name: "Start audit" }));
    await waitFor(() => expect(calls).toContain("POST /configurations"));
    expect(sent).toMatchObject({ configurationId: "cfg-9", checkedConfig: SCRIPTED_AUDIT });
  });

  it("starts a saved lineup by its ID while the page shows what it holds, and else what the page shows", async () => {
    stubBrowser();
    const plain = { ...SCRIPTED_AUDIT, scope: { kind: "repository", plainFolder: true } };
    for (const { config, starts } of [{ config: SCRIPTED_AUDIT, starts: "cfg-7" }, { config: plain, starts: "cfg-9" }]) {
      const saved: Body[] = [];
      const started: unknown[] = [];
      stubControlPlane({ ...BASE_ROUTES, "GET /configurations": [{ id: "cfg-7", name: "Nightly" }], "GET /configurations/cfg-7": { id: "cfg-7", name: "Nightly", config }, "POST /preflight": READY,
        "POST /configurations": ({ body }: { body: { name: string; config: Record<string, unknown> } }) => { saved.push(body); return { id: "cfg-9", name: body.name, config: body.config }; },
        "POST /runs": ({ body }: { body: { configurationId: string } }) => { started.push(body.configurationId); return resource({ runId: "run-new", state: "CREATED" }); },
        "GET /runs/run-new": resource({ runId: "run-new" }), "GET /runs/run-new/overview": overview({ runId: "run-new" }), ...artifactRoutes("run-new") });
      visit("?page=new-run&from=config:cfg-7");
      render(<App />);
      await screen.findByText("Scripted detectors");
      project("/work/plain");
      await screen.findByText(/^Ready to start\./u, {}, AFTER_CHECK);
      project("/work/fixture");
      await waitFor(() => expect(screen.queryByText(/^Ready to start\./u)).toBeNull());
      await screen.findByText(/^Ready to start\./u, {}, AFTER_CHECK);
      fireEvent.click(screen.getByRole("button", { name: "Start audit" }));
      await screen.findByRole("heading", { level: 1, name: "fixture · audit" });
      expect(started).toEqual([starts]);
      expect(saved.map((lineup) => lineup.config["scope"])).toEqual(starts === "cfg-7" ? [] : [{ kind: "repository" }]);
      cleanup();
    }
  });

  it("updates this project's last start rather than saving another", async () => {
    stubBrowser();
    localStorage.setItem("arbitra.lastStarts", JSON.stringify({ "/work/fixture": { id: "cfg-9", index: 0 } }));
    const calls = stubControlPlane({ ...BASE_ROUTES, "GET /configurations": [{ id: "cfg-9", name: "last start · fixture" }], "POST /preflight": READY,
      "PUT /configurations/cfg-9": ({ body }: { body: { name: string; config: unknown } }) => ({ id: "cfg-9", name: body.name, config: body.config }),
      "POST /runs": resource({ runId: "run-new", state: "CREATED" }), "GET /runs/run-new": resource({ runId: "run-new" }), "GET /runs/run-new/overview": overview({ runId: "run-new" }), ...artifactRoutes("run-new") });
    visit(FORM);
    render(<App />);
    await screen.findByRole("radio", { name: "Deep" });
    project("/work/fixture");
    await screen.findByText("Ready to start.", {}, AFTER_CHECK);
    fireEvent.click(screen.getByRole("button", { name: "Start audit" }));
    await screen.findByRole("heading", { level: 1, name: "fixture · audit" });
    expect(calls).toContain("PUT /configurations/cfg-9");
    expect(calls).not.toContain("POST /configurations");
  });

  it("neither saves nor starts a lineup that fails the check", async () => {
    stubBrowser();
    const calls = stubControlPlane({ ...BASE_ROUTES, "POST /preflight": { ...READY, valid: false, ready: false, estimate: null, diagnostics: [{ code: "MODEL_IDENTITY_PLACEHOLDER", severity: "error", scope: "configuration", path: "models.auditor-a.modelId", message: "Replace the placeholder." }] } });
    visit(FORM);
    render(<App />);
    await screen.findByRole("radio", { name: "Deep" });
    project("/work/fixture");
    fireEvent.click(screen.getByRole("button", { name: "Start audit" }));
    expect(await screen.findByText("Not ready: 1 problem in the lineup.")).toBeTruthy();
    expect(calls.filter((call) => call.startsWith("POST") && call !== "POST /preflight")).toEqual([]);
  });

  it("saves the lineup under a name, and saves changes to the saved lineup it started from", async () => {
    stubBrowser();
    const calls = stubControlPlane({ ...BASE_ROUTES, "GET /configurations": [{ id: "cfg-7", name: "Nightly" }], "GET /configurations/cfg-7": { id: "cfg-7", name: "Nightly", config: SCRIPTED_AUDIT },
      "PUT /configurations/cfg-7": ({ body }: { body: { name: string; config: unknown } }) => ({ id: "cfg-7", name: body.name, config: body.config }),
      "POST /configurations": ({ body }: { body: { name: string; config: unknown } }) => ({ id: "cfg-8", name: body.name, config: body.config }) });
    visit("?page=new-run&from=config:cfg-7");
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Save changes to “Nightly”" }));
    expect((screen.getByRole("textbox", { name: "lineup name" }) as HTMLInputElement).value).toBe("Nightly");
    fireEvent.click(screen.getByRole("button", { name: "save" }));
    expect(await screen.findByText("saved as the lineup “Nightly”")).toBeTruthy();
    expect(calls).toContain("PUT /configurations/cfg-7");
    fireEvent.click(screen.getByRole("button", { name: "Save changes to “Nightly”" }));
    fireEvent.change(screen.getByRole("textbox", { name: "lineup name" }), { target: { value: "Nightly copy" } });
    fireEvent.click(screen.getByRole("button", { name: "save" }));
    expect(await screen.findByText("saved as the lineup “Nightly copy”")).toBeTruthy();
    expect(calls).toContain("POST /configurations");
  });

  it("runs the scripted smoke test without models, and says so", async () => {
    stubBrowser();
    stubControlPlane({ ...BASE_ROUTES, "POST /preflight": { ...READY, modelBacked: false } });
    visit("?page=new-run&from=template:scripted-audit");
    render(<App />);
    expect(await screen.findByText("Scripted detectors")).toBeTruthy();
    expect((screen.getByRole("combobox", { name: "lineup" }) as HTMLSelectElement).value).toBe("template:scripted-audit");
    expect(screen.queryByRole("list", { name: "steps" })).toBeNull();
    expect(screen.getByRole("combobox", { name: "graph" }).parentElement?.textContent).toContain("Steps: Read the project → Find issues ×2 → Merge duplicates.");
    project("/work/fixture");
    expect(await screen.findByText("Ready to start. It calls no model: scripted detectors.", {}, AFTER_CHECK)).toBeTruthy();
  });

  it("lists what a template leaves open, and the list shrinks as values are filled in", async () => {
    stubBrowser();
    stubControlPlane(BASE_ROUTES);
    visit("?page=new-run&from=template:audit-mixed-providers");
    render(<App />);
    const list = await screen.findByRole("list", { name: "placeholders to fill in" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(6);
    fireEvent.change(screen.getByRole("combobox", { name: "model for auditor-a" }), { target: { value: "gpt-6-luna" } });
    await waitFor(() => expect(within(screen.getByRole("list", { name: "placeholders to fill in" })).getAllByRole("listitem")).toHaveLength(4));
    expect(screen.queryByRole("textbox", { name: "model ID for auditor-a" })).toBeNull();
    fireEvent.change(screen.getByRole("combobox", { name: "model for auditor-b" }), { target: { value: "other" } });
    fireEvent.change(screen.getByRole("textbox", { name: "model ID for auditor-b" }), { target: { value: "claude-next-preview" } });
    fireEvent.change(screen.getByRole("textbox", { name: "family for auditor-b" }), { target: { value: "claude" } });
    await waitFor(() => expect(within(screen.getByRole("list", { name: "placeholders to fill in" })).getAllByRole("listitem")).toHaveLength(2));
    expect((screen.getByRole("combobox", { name: "writes the plan" }) as HTMLSelectElement).value).toBe("auditor-a");
  });

  it("takes a typed model ID in place of a listed model, and reads it only once the field is left", async () => {
    stubBrowser();
    const bodies: Body[] = [];
    stubControlPlane({ ...BASE_ROUTES, "POST /preflight": ({ body }: { body: Body }) => { bodies.push(body); return READY; } });
    visit(FORM);
    render(<App />);
    const model = await screen.findByRole("combobox", { name: "model for auditor-a" }) as HTMLSelectElement;
    const field = () => screen.queryByRole("textbox", { name: "model ID for auditor-a" }) as HTMLInputElement | null;
    const type = (value: string) => fireEvent.change(field() as HTMLInputElement, { target: { value } });
    expect([model.value, field()]).toEqual(["claude-opus-5-5", null]);
    fireEvent.change(model, { target: { value: "other" } });
    expect([model.value, field()?.value]).toEqual(["other", "claude-opus-5-5"]);
    // Sonnet 5's ID is on the way to a longer one: the field stays open on it, and the lineup keeps what is typed.
    type("claude-sonnet-5");
    type("claude-sonnet-5-7");
    fireEvent.blur(field() as HTMLInputElement);
    expect(field()?.value).toBe("claude-sonnet-5-7");
    // Its window is not known, so it does not keep Opus 5.5's.
    project("/work/fixture");
    await waitFor(() => expect((bodies.at(-1)?.config["models"] as Record<string, unknown> | undefined)?.["auditor-a"]).toMatchObject({ modelId: "claude-sonnet-5-7", limits: { contextTokens: 180_000, maxOutputTokens: 64_000 } }));
    expect(screen.getByText("Sonnet 5.7 (auditor-a): arbitra knows no other way to reach it, so when it runs out the run pauses.")).toBeTruthy();
    // An ID arbitra knows is that model once the field is left, and a depth's model closes the field too.
    type("claude-opus-5-6");
    fireEvent.blur(field() as HTMLInputElement);
    expect([model.value, field()]).toEqual(["claude-opus-5-6", null]);
    expect(screen.queryByText(/arbitra knows no other way to reach it/u)).toBeNull();
    fireEvent.change(model, { target: { value: "other" } });
    fireEvent.click(screen.getByRole("radio", { name: "Cheap" }));
    await waitFor(() => expect([model.value, field()]).toEqual(["claude-sonnet-5-5", null]));
  });

  it("asks before leaving with unsaved edits, and leaves only when told to discard them", async () => {
    stubBrowser();
    stubControlPlane({ ...BASE_ROUTES, "GET /runs": [] });
    visit(FORM);
    render(<App />);
    fireEvent.click(await screen.findByRole("radio", { name: "Balanced" }));
    fireEvent.click(screen.getByRole("link", { name: "Runs" }));
    const guard = await screen.findByRole("alertdialog", { name: "unsaved lineup" });
    await waitFor(() => expect(document.activeElement).toBe(within(guard).getByRole("button", { name: "keep editing" })));
    fireEvent.click(within(guard).getByRole("button", { name: "keep editing" }));
    expect(address().get("page")).toBe("new-run");
    fireEvent.click(screen.getByRole("link", { name: "Runs" }));
    fireEvent.click(within(await screen.findByRole("alertdialog", { name: "unsaved lineup" })).getByRole("button", { name: "discard changes" }));
    expect(await screen.findByText("no runs yet")).toBeTruthy();
  });

  it("guards a browser back step and a reload the same way, and discarding completes the step", async () => {
    stubBrowser();
    stubControlPlane({ ...BASE_ROUTES, "GET /runs": [] });
    render(<App />);
    fireEvent.click(within(await screen.findByRole("navigation", { name: "main" })).getByRole("link", { name: "New run" }));
    // New run opens on Just go; its choices are changed in the full form.
    fireEvent.click(await screen.findByRole("button", { name: "Change these choices" }));
    fireEvent.click(await screen.findByRole("radio", { name: "Balanced" }));
    const unload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(true);
    act(() => window.history.back());
    const guard = await screen.findByRole("alertdialog", { name: "unsaved lineup" });
    expect(address().get("page")).toBe("new-run");
    fireEvent.click(within(guard).getByRole("button", { name: "discard changes" }));
    expect(await screen.findByText("no runs yet")).toBeTruthy();
    expect(window.location.search).toBe("");
    const after = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(after);
    expect(after.defaultPrevented).toBe(false);
  });

  it("clears and retypes requirement revisions without losing an explicit zero", async () => {
    stubBrowser();
    stubControlPlane(BASE_ROUTES);
    visit("?page=new-run&from=template:subscription-feature-interactive");
    render(<App />);
    const revisions = await screen.findByLabelText<HTMLInputElement>("requirement revisions");
    const json = screen.getByLabelText<HTMLTextAreaElement>("lineup JSON");
    const feature = () => getIn(JSON.parse(json.value), ["workflow", "feature"]);
    expect(revisions.value).toBe("1");
    fireEvent.change(revisions, { target: { value: "" } });
    expect(revisions.value).toBe("");
    expect(revisions.placeholder).toBe("1");
    expect(feature()).not.toHaveProperty("maximumRequirementsRevisions");
    for (const value of [2, 0]) {
      fireEvent.change(revisions, { target: { value: String(value) } });
      expect(revisions.value).toBe(String(value));
      expect(feature()).toHaveProperty("maximumRequirementsRevisions", value);
    }
  });

  it.each(["abc", {}, null])("shows a stored revision error without rewriting %j", (value) => {
    const draft = setIn({}, ["workflow", "feature", "maximumRequirementsRevisions"], value);
    const edit = vi.fn();
    const errors = vi.spyOn(console, "error");
    try {
      render(<FeatureFields draft={draft} edit={edit} />);
      const field = screen.getByLabelText<HTMLInputElement>("requirement revisions");
      expect(field.value).toBe("");
      expect(field.getAttribute("aria-invalid")).toBe("true");
      expect(screen.getByText("Stored requirement revisions must be a number.")).toBeTruthy();
      expect(edit).not.toHaveBeenCalled();
      expect(errors.mock.calls.flat().join(" ")).not.toContain("NaN");
    } finally { errors.mockRestore(); }
  });

  it("clears and retypes a diff head revision in the lineup", async () => {
    stubBrowser();
    stubControlPlane(BASE_ROUTES);
    visit(FORM);
    render(<App />);
    fireEvent.change(await screen.findByRole("combobox", { name: "scope" }), { target: { value: "diff" } });
    const head = screen.getByLabelText<HTMLInputElement>("head revision");
    const json = screen.getByLabelText<HTMLTextAreaElement>("lineup JSON");
    expect(head.value).toBe("HEAD");
    fireEvent.change(head, { target: { value: "" } });
    expect(head.value).toBe("");
    expect(head.placeholder).toBe("");
    expect(JSON.parse(json.value).scope).not.toHaveProperty("head");
    fireEvent.change(head, { target: { value: "main" } });
    expect(head.value).toBe("main");
    expect(JSON.parse(json.value).scope.head).toBe("main");
  });

  it("keeps what is typed into a path list, and records only the parsed paths", async () => {
    stubBrowser();
    stubControlPlane(BASE_ROUTES);
    visit(FORM);
    render(<App />);
    fireEvent.change(await screen.findByRole("combobox", { name: "scope" }), { target: { value: "module" } });
    const modules = screen.getByRole("textbox", { name: "modules" }) as HTMLTextAreaElement;
    fireEvent.change(modules, { target: { value: "src\n" } });
    expect(modules.value).toBe("src\n");
    fireEvent.change(modules, { target: { value: "src\n  packages/api  \n" } });
    expect(modules.value).toBe("src\n  packages/api  \n");
    expect((screen.getByRole("textbox", { name: "lineup JSON" }) as HTMLTextAreaElement).value).toContain('"modules": [\n      "src",\n      "packages/api"\n    ]');
  });

  it("refuses to apply JSON edits made over a lineup the page has since changed", async () => {
    stubBrowser();
    stubControlPlane(BASE_ROUTES);
    visit(FORM);
    render(<App />);
    const json = await screen.findByRole("textbox", { name: "lineup JSON" }) as HTMLTextAreaElement;
    fireEvent.change(json, { target: { value: json.value.replace('"maxConsensusRounds": 0', '"maxConsensusRounds": 2') } });
    fireEvent.click(screen.getByRole("checkbox", { name: "Review round" }));
    expect(await screen.findByText("the page changed after these JSON edits began · applying them is refused")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "apply JSON" }));
    expect(screen.getByRole("alert").textContent).toContain("discard them and edit again");
    expect((screen.getByRole("spinbutton", { name: "review rounds" }) as HTMLInputElement).value).toBe("1");
    fireEvent.click(screen.getByRole("button", { name: "discard JSON edits" }));
    expect(json.value).toContain('"maxConsensusRounds": 1');
  });

  it("checks every place of a rejected merged issue only when asked", async () => {
    // Observed (P20 pilot): checking every place took 10 to 16% of a panel's tokens and confirmed 7 of 50, none a planted defect.
    stubBrowser();
    const bodies: Body[] = [];
    stubControlPlane({ ...BASE_ROUTES, "POST /preflight": ({ body }: { body: Body }) => { bodies.push(body); return READY; } });
    visit("?page=new-run&from=template:subscription-audit");
    render(<App />);
    expect((await screen.findByRole("checkbox", { name: "check every place of a rejected merged issue" }) as HTMLInputElement).checked).toBe(false);
    expect(template("subscription-audit").config["verification"]).not.toHaveProperty("reaskMergedPlaces");
    fireEvent.click(screen.getByRole("checkbox", { name: "check every place of a rejected merged issue" }));
    project("/work/fixture");
    await waitFor(() => expect(bodies).toHaveLength(1), AFTER_CHECK);
    expect(getIn(bodies[0]?.config ?? {}, ["verification", "reaskMergedPlaces"])).toBe("always");
  });

  it("reruns a finished run against the project it read", async () => {
    stubBrowser();
    stubControlPlane({ ...BASE_ROUTES, "GET /runs/run-1/overview": overview({ repository: "/work/other" }) });
    visit("?page=new-run&from=run:run-1");
    render(<App />);
    await waitFor(() => expect((screen.getByRole("combobox", { name: "project folder" }) as HTMLInputElement).value).toBe("/work/other"));
    expect((screen.getByRole("combobox", { name: "lineup" }) as HTMLSelectElement).value).toBe("run:run-1");
    expect(screen.getByText("Starting from the settings run run-1 was created with.")).toBeTruthy();
  });

  it("starts from a saved workflow graph that asks before going on", async () => {
    stubBrowser();
    stubControlPlane({ ...BASE_ROUTES, "GET /workflows": { graphs: [{ graphId: "reviewed", versions: [{ graphId: "reviewed", version: "abc123", parentVersion: null, savedAt: "2026-09-29T09:00:00.000Z", authorizations: [] }] }], templates: [AUDIT_THREE_FINDERS] } });
    visit("?page=new-run&graph=reviewed@abc123");
    render(<App />);
    await waitFor(() => expect((screen.getByRole("combobox", { name: "graph" }) as HTMLSelectElement).value).toBe("graph:reviewed:abc123"));
    expect((screen.getByRole("combobox", { name: "ask me before" }) as HTMLSelectElement).value).toBe("interactive");
    expect(screen.getByText("Starting from the saved graph reviewed @ abc123.")).toBeTruthy();
  });

  it("loads a saved lineup that names a preset by its earlier name, and says what it runs", async () => {
    stubBrowser();
    stubControlPlane({ ...BASE_ROUTES, "GET /configurations": [{ id: "cfg-8", name: "Old" }], "GET /configurations/cfg-8": { id: "cfg-8", name: "Old", config: { ...SCRIPTED_AUDIT, workflow: { preset: "audit-deep" } } } });
    visit("?page=new-run&from=config:cfg-8");
    render(<App />);
    await waitFor(() => expect((screen.getByRole("combobox", { name: "graph" }) as HTMLSelectElement).value).toBe("preset:audit-deep"));
    expect(screen.getByRole("option", { name: "audit-deep (the earlier name of audit-three-finders)" })).toBeTruthy();
    expect(await screen.findByText(/Steps: Read the project → Find issues ×2 → Merge duplicates\./u)).toBeTruthy();
  });
});

it.each(["manual", "saved", "template", "automatic save"])("uses the chosen token limit at Start · %s", async (scenario) => {
  stubBrowser();
  const path = ["workflow", "modelExecution", "maximumTokens"];
  const chosen = 12_345_678;
  const config = setIn(template("subscription-audit").config, path, chosen);
  const limits = new Map<string, unknown>([["cfg-7", chosen]]);
  const started: unknown[] = [];
  stubControlPlane({ ...BASE_ROUTES,
    "GET /configurations/cfg-7": { id: "cfg-7", name: "Nightly", config },
    "POST /preflight": READY,
    "POST /configurations": ({ body }: { body: { name: string; config: Record<string, unknown> } }) => {
      const id = "cfg-" + limits.size;
      limits.set(id, getIn(body.config, path));
      return { ...body, id };
    },
    "POST /runs": ({ body }: { body: { configurationId: string } }) => {
      started.push(limits.get(body.configurationId));
      return resource({ runId: "run-new", state: "CREATED" });
    },
    "GET /runs/run-new": resource({ runId: "run-new" }), "GET /runs/run-new/overview": overview({ runId: "run-new" }), ...artifactRoutes("run-new"),
  });
  visit(scenario === "saved" ? "?page=new-run&from=config:cfg-7" : FORM);
  render(<App />);
  const field = await screen.findByLabelText("stop at (tokens)");
  if (scenario === "manual") fireEvent.change(field, { target: { value: String(chosen) } });
  if (scenario === "manual" || scenario === "automatic save") {
    fireEvent.click(screen.getByRole("button", { name: "Save as a lineup" }));
    fireEvent.click(screen.getByRole("button", { name: "save" }));
    await screen.findByText(/^saved as the lineup/u);
    if (scenario === "manual") expect(limits.get("cfg-1")).toBe(chosen);
  }
  project("/work/fixture");
  await screen.findByText("Ready to start.", {}, AFTER_CHECK);
  fireEvent.click(screen.getByRole("button", { name: "Start audit" }));
  await screen.findByRole("heading", { level: 1, name: "fixture · audit" });
  expect(started).toEqual([scenario === "manual" || scenario === "saved" ? chosen : 20_000_000]);
}, 20_000);

it.each(["auditor-a", "fallback-auditor-a"])("warns before removing a dollar limit for %s", async (alias) => {
  stubBrowser();
  stubControlPlane({ ...BASE_ROUTES, "GET /diagnostics/environment": ENVIRONMENT });
  visit(FORM);
  render(<App />);
  await screen.findByRole("table", { name: "CLIs on this computer" });
  if (alias === "auditor-a") fireEvent.click(screen.getByRole("radio", { name: "API keys" }));
  else fireEvent.change(screen.getByRole("combobox", { name: "when auditor-a runs out" }), { target: { value: "route" } });
  const input = screen.getByRole("spinbutton", { name: "dollar limit for " + alias });
  for (const value of ["25", "0", "-5", ""]) {
    fireEvent.change(input, { target: { value } });
    expect(input).toHaveProperty("value", value);
    expect(screen.queryByText(/Dollar limit must be greater than zero/u) !== null).toBe(value === "0" || value === "-5");
  }
});

it("keeps a paid fallback out of the planner menu when changing depth", async () => {
  stubBrowser();
  stubControlPlane({ ...BASE_ROUTES, "GET /diagnostics/environment": ENVIRONMENT });
  visit(FORM);
  render(<App />);
  await screen.findByRole("table", { name: "CLIs on this computer" });
  fireEvent.change(screen.getByRole("combobox", { name: "when auditor-a runs out" }), { target: { value: "route" } });
  expect(screen.getByRole("spinbutton", { name: "dollar limit for fallback-auditor-a" })).toBeTruthy();
  const planner = screen.getByRole("combobox", { name: "model: write the plan" }) as HTMLSelectElement;
  expect([...planner.options].some(option => option.value.includes("anthropic-messages"))).toBe(false);
  fireEvent.change(planner, { target: { value: "t:claude-code-cli|claude-sonnet-5-5" } });
  fireEvent.click(screen.getByRole("radio", { name: "Deep" }));
  expect(screen.getByRole("combobox", { name: "model: write the plan" })).toHaveProperty("value", "t:claude-code-cli|claude-opus-5-5");
});

it("keeps the planner effort when finder 1 changes model", async () => {
  stubBrowser();
  stubControlPlane(BASE_ROUTES);
  visit(FORM);
  render(<App />);
  const effort = { name: "effort: write the plan" };
  fireEvent.change(await screen.findByRole("combobox", effort), { target: { value: "max" } });
  fireEvent.change(screen.getByRole("combobox", { name: "model: finder 1" }), { target: { value: "t:claude-code-cli|claude-sonnet-5-5" } });
  expect(screen.getByRole("combobox", { name: "model: finder 1" })).toHaveProperty("value", "t:claude-code-cli|claude-sonnet-5-5");
  expect(screen.getByRole("combobox", effort)).toHaveProperty("value", "max");
});

it("omits a changed variant searcher from preflight when switched off", async () => {
  stubBrowser();
  const bodies: Body[] = [];
  stubControlPlane({ ...BASE_ROUTES, "POST /preflight": ({ body }: { body: Body }) => { bodies.push(body); return READY; } });
  visit(FORM);
  render(<App />);
  const toggle = await screen.findByRole("checkbox", { name: "Search for variants" });
  fireEvent.click(toggle);
  const model = screen.getByRole("combobox", { name: /model: search for variants/i });
  const choice = "t:claude-code-cli|claude-opus-5-6";
  fireEvent.change(model, { target: { value: choice } });
  expect(model).toHaveProperty("value", choice);
  fireEvent.click(toggle);
  project("/work/fixture");
  await waitFor(() => expect(bodies).toHaveLength(1), AFTER_CHECK);
  expect(getIn(bodies[0]?.config ?? {}, ["workflow", "variantSearch"])).toBe(false);
  expect(JSON.stringify(bodies[0]?.config)).not.toContain("variant-searcher");
});

it("names an API fallback key only while it is needed on the CLI route", async () => {
  stubBrowser();
  stubControlPlane({ ...BASE_ROUTES, "GET /diagnostics/environment": ENVIRONMENT });
  visit(FORM);
  render(<App />);
  const route = await screen.findByRole("radiogroup", { name: "models run through" });
  const fallback = screen.getByRole("combobox", { name: "when auditor-a runs out" }) as HTMLSelectElement;
  const initial = fallback.value;
  expect(route.textContent).toContain("no API key is used");
  fireEvent.change(fallback, { target: { value: "route" } });
  expect(route.textContent).not.toContain("no API key is used");
  expect(route.textContent).toContain("ARBITRA_ANTHROPIC_API_KEY");
  expect(screen.getByRole("radio", { name: "the CLIs on this computer" })).toHaveProperty("checked", true);
  fireEvent.change(fallback, { target: { value: initial } });
  expect(route.textContent).toContain("no API key is used");
});

it("warns when two Codex finders together exceed the window", async () => {
  stubBrowser();
  stubControlPlane({ ...BASE_ROUTES, "GET /diagnostics/usage-windows": NOT_READ, "POST /preflight": sized(40_000) });
  visit(FORM);
  render(<App />);
  fireEvent.click(await screen.findByRole("checkbox", { name: "add a third finder" }));
  const finder = screen.getByRole("combobox", { name: "model: third finder" });
  fireEvent.change(finder, { target: { value: "t:codex-cli|gpt-6.1-sol" } });
  expect(finder).toHaveProperty("value", "t:codex-cli|gpt-6.1-sol");
  project("/work/big");
  await screen.findByText("Ready to start.", {}, AFTER_CHECK);
  expect(screen.getByRole("radio", { name: "Deep" }).closest(".lineup-card")?.textContent).toContain("Codex ≈ 7.2M–14M");
  expect(screen.getByText(/^A run this size may pause on Codex's five-hour window/u)).toBeTruthy();
});

it.each(["api", "cli"])("edits only API dollar limits without a fallback route (%s)", async (route) => {
  stubBrowser();
  stubControlPlane({ ...BASE_ROUTES, "GET /diagnostics/environment": ENVIRONMENT });
  visit(FORM);
  render(<App />);
  await screen.findByRole("table", { name: "CLIs on this computer" });
  if (route === "api") fireEvent.click(screen.getByRole("radio", { name: "API keys" }));
  const json = screen.getByLabelText<HTMLTextAreaElement>("lineup JSON");
  const path = ["workflow", "modelExecution", "maximumCostUsd", "auditor-a"];
  const draft = setIn(JSON.parse(json.value), ["models", "auditor-a", "modelId"], "claude-opus-4-6");
  fireEvent.change(json, { target: { value: JSON.stringify(route === "api" ? setIn(draft, path, 25) : draft) } });
  fireEvent.click(screen.getByRole("button", { name: "apply JSON" }));
  expect(screen.queryByLabelText("when auditor-a runs out")).toBeNull();
  expect(screen.getByText(/auditor-a.*knows no other way/u)).toBeTruthy();
  const limit = screen.queryByLabelText<HTMLInputElement>("dollar limit for auditor-a");
  if (route === "cli") { expect(limit).toBeNull(); return; }
  expect(limit?.value).toBe("25");
  for (const value of ["40", "", "15"]) {
    fireEvent.change(screen.getByLabelText("dollar limit for auditor-a"), { target: { value } });
    expect(getIn(JSON.parse(json.value), path)).toBe(value === "" ? undefined : Number(value));
  }
});

it("does not turn a free fallback into an API key when the third finder changes", async () => {
  stubBrowser();
  stubControlPlane({ ...BASE_ROUTES, "GET /diagnostics/environment": ENVIRONMENT });
  visit(FORM);
  render(<App />);
  await screen.findByRole("table", { name: "CLIs on this computer" });
  fireEvent.click(screen.getByRole("checkbox", { name: "add a third finder" }));
  expect(screen.getByLabelText("when auditor-c runs out")).toHaveProperty("value", "model");
  fireEvent.change(screen.getByLabelText("model: third finder"), { target: { value: "t:claude-code-cli|claude-opus-5-5" } });
  expect(screen.getByLabelText("when auditor-c runs out")).toHaveProperty("value", "pause");
  expect(screen.getByLabelText<HTMLTextAreaElement>("lineup JSON").value).not.toContain("anthropic-messages");
});

it("drops an unavailable Codex fallback from the preflight request after a primary change", async () => {
  stubBrowser();
  const bodies: Body[] = [];
  const clis = ENVIRONMENT.clis.map(cli => cli.transport === "codex-cli"
    ? { ...cli, models: [{ id: "gpt-6.1-sol", name: "GPT-6.1 Sol" }] } : cli);
  stubControlPlane({ ...BASE_ROUTES, "GET /diagnostics/environment": { ...ENVIRONMENT, clis },
    "POST /preflight": ({ body }: { body: Body }) => { bodies.push(body); return READY; } });
  visit(FORM);
  render(<App />);
  await screen.findByRole("table", { name: "CLIs on this computer" });
  fireEvent.click(screen.getByRole("radio", { name: "API keys" }));
  fireEvent.change(screen.getByLabelText("when auditor-b runs out"), { target: { value: "route" } });
  expect(screen.getByLabelText("when auditor-b runs out")).toHaveProperty("value", "route");
  fireEvent.change(screen.getByRole("combobox", { name: "model: finder 2" }), { target: { value: "t:openai-responses|gpt-6.2-sol" } });
  project("/work/fixture");
  await waitFor(() => expect(bodies).toHaveLength(1), AFTER_CHECK);
  const sent = bodies[0]?.config ?? {};
  expect(getIn(sent, ["models", "auditor-b", "modelId"])).toBe("gpt-6.2-sol");
  expect(getIn(sent, ["models", "fallback-auditor-b"])).toBeUndefined();
  expect(getIn(sent, ["workflow", "modelExecution", "fallbacks", "auditor-b"])).toBeUndefined();
});

it.each([
  ["gemini-4-neon-high", []],
  ["gemini-3.8-flash-high", []],
  ["gemini-4-neon-high", [{ id: "gemini-4-argon-medium", name: "Argon Medium" }]],
] as const)("shows the configured fallback for %s when Antigravity lists %j", (modelId, models) => {
  const draft = { models: { finder: { transport: "antigravity-cli", modelId },
    "fallback-finder": { transport: "antigravity-cli", modelId: "gemini-4-argon-high" } },
    workflow: { modelExecution: { fallbacks: { finder: "fallback-finder" } } } };
  const setDraft = vi.fn();
  render(<WhenRunOut draft={draft} offered={{ "antigravity-cli": models }} setDraft={setDraft} />);
  expect(screen.queryByText(/knows no other way/u)).toBeNull();
  const select = screen.getByLabelText<HTMLSelectElement>("when finder runs out");
  expect(select.value).toBe("model");
  expect(select.selectedOptions[0]?.textContent).toContain("Gemini 4 Argon high");
  expect(select.selectedOptions[0]?.textContent).toContain("Antigravity does not offer it");
  expect(setDraft).not.toHaveBeenCalled();
  fireEvent.change(select, { target: { value: "pause" } });
  expect(setDraft).toHaveBeenCalledOnce();
  expect(getIn(setDraft.mock.calls[0]?.[0], ["workflow", "modelExecution", "fallbacks"])).toBeUndefined();
});

it("shows a named configured fallback with no matching catalog route and lets the operator remove it", async () => {
  stubBrowser();
  stubControlPlane(BASE_ROUTES);
  visit(FORM);
  render(<App />);
  const json = await screen.findByLabelText<HTMLTextAreaElement>("lineup JSON");
  const path = ["workflow", "modelExecution", "fallbacks", "auditor-a"];
  const custom = setIn(JSON.parse(json.value), ["models", "auditor-a", "modelId"], "claude-sonnet-5-7");
  fireEvent.change(json, { target: { value: JSON.stringify(setIn(custom, path, "auditor-b")) } });
  fireEvent.click(screen.getByRole("button", { name: "apply JSON" }));
  const select = screen.getByLabelText<HTMLSelectElement>("when auditor-a runs out");
  expect(select.value).toBe("configured");
  const selected = select.options[select.selectedIndex];
  expect(selected?.value).toBe(select.value);
  expect(selected?.textContent).toContain("GPT-6.1 Sol");
  expect(selected?.textContent).toContain("Codex");
  fireEvent.change(select, { target: { value: "pause" } });
  expect(getIn(JSON.parse(json.value), path)).toBeUndefined();
});

it("places a planner independently of a generated fallback shared with an existing role", async () => {
  stubBrowser();
  stubControlPlane(BASE_ROUTES);
  visit(FORM);
  render(<App />);
  fireEvent.change(await screen.findByLabelText("when auditor-a runs out"), { target: { value: "route" } });
  const json = screen.getByLabelText<HTMLTextAreaElement>("lineup JSON");
  const roles = ["workflow", "modelExecution", "roles"];
  const draft = setIn(JSON.parse(json.value), [...roles, "critic"], "fallback-auditor-a");
  fireEvent.change(json, { target: { value: JSON.stringify(draft) } });
  fireEvent.click(screen.getByRole("button", { name: "apply JSON" }));
  fireEvent.change(screen.getByRole("combobox", { name: "model: write the plan" }), { target: { value: "t:anthropic-messages|claude-opus-5-5" } });
  const planner = String(getIn(JSON.parse(json.value), [...roles, "planner"]));
  expect(planner).not.toBe("fallback-auditor-a");
  fireEvent.change(screen.getByLabelText("when auditor-a runs out"), { target: { value: "pause" } });
  expect(getIn(JSON.parse(json.value), ["models", planner, "transport"])).toBe("anthropic-messages");
});

it.each([
  ["model: write the plan", "t:claude-code-cli|claude-sonnet-5-5"],
  ["effort: write the plan", "medium"],
])("hides preset estimates after changing %s and restores them on reset", async (control, value) => {
  stubBrowser();
  stubControlPlane({ ...BASE_ROUTES, "GET /diagnostics/usage-windows": codexRead(31), "POST /preflight": BIG });
  visit(FORM);
  render(<App />);
  const card = (await screen.findByRole("radio", { name: "Deep" })).closest(".lineup-card");
  project("/work/big");
  await screen.findByText("Ready to start.", {}, AFTER_CHECK);
  const usage = () => card?.querySelector(".lineup-card__usage")?.textContent;
  const strip = screen.getByRole("navigation", { name: "sections" });
  const original = usage();
  expect(original).toContain("Codex ≈");
  expect(strip.textContent).toContain("tokens");
  expect(document.querySelector("[data-pause]")).not.toBeNull();
  fireEvent.change(screen.getByRole("combobox", { name: control }), { target: { value } });
  expect(card?.textContent).toContain("Deep, changed");
  expect(card?.querySelector(".lineup-card__tag")).toBeNull();
  expect(usage()).toBe("not measured yetthe first run of it measures it");
  expect(strip.textContent).not.toContain("tokens");
  expect(document.querySelector("[data-pause]")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "reset to deep" }));
  expect(usage()).toBe(original);
  expect(strip.textContent).toContain("tokens");
  expect(document.querySelector("[data-pause]")).not.toBeNull();
  fireEvent.change(screen.getByLabelText("when auditor-a runs out"), { target: { value: "route" } });
  expect(usage()).toBe(original);
});

it.each(["failure", "late success"])("hides the earlier draft while another lineup loads · %s", async outcome => {
  stubBrowser();
  let finish: (response: unknown) => void = () => undefined;
  const held = new Promise(resolve => { finish = resolve; });
  const first = { id: "a", name: "First", config: SCRIPTED_AUDIT };
  const second = { id: "b", name: "Second", config: template("subscription-audit").config };
  const calls = stubControlPlane({ ...BASE_ROUTES, "GET /configurations": [first, second],
    "GET /configurations/a": first, "GET /configurations/b": () => held, "POST /preflight": READY,
    "POST /runs": resource({ runId: "run-new", state: "CREATED" }),
    "GET /runs/run-new": resource({ runId: "run-new" }), "GET /runs/run-new/overview": overview({ runId: "run-new" }), ...artifactRoutes("run-new"),
  });
  visit("?page=new-run&from=config:a");
  render(<App />);
  await screen.findByText("Scripted detectors");
  project("/work/fixture");
  await screen.findByText("Ready to start.", {}, AFTER_CHECK);
  const select = (id: string) => fireEvent.change(screen.getByLabelText("lineup"), { target: { value: "config:" + id } });
  select("b");
  await waitFor(() => expect(calls).toContain("GET /configurations/b"));
  const unavailable = () => {
    expect(screen.getByLabelText("lineup")).toHaveProperty("value", "config:b");
    expect(screen.queryByText("Scripted detectors")).toBeNull();
    expect(screen.queryByRole("button", { name: "Start audit" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Save changes/u })).toBeNull();
    expect(calls.filter(call => /^(POST|PUT) \/(runs|configurations)/u.test(call))).toEqual([]);
  };
  if (outcome === "failure") {
    finish(json({ message: "missing lineup" }, 404));
    await screen.findByText(/The lineup could not be loaded/u);
  }
  unavailable();
  select("a");
  await screen.findByText("Scripted detectors");
  expect(screen.getByLabelText("project folder")).toHaveProperty("value", "/work/fixture");
  if (outcome === "late success") await act(async () => { finish(second); await held; });
  expect(screen.getByText("Scripted detectors")).toBeTruthy();
  expect(calls.filter(call => call === "GET /configurations/a")).toHaveLength(2);
  await screen.findByText("Ready to start.", {}, AFTER_CHECK);
  fireEvent.click(screen.getByRole("button", { name: "Start audit" }));
  await screen.findByRole("heading", { level: 1, name: "fixture · audit" });
  expect(calls.filter(call => call === "POST /runs")).toHaveLength(1);
});

it.each(["save", "run", "project", "leave during save", "leave during run"])("keeps later work safe during a pending Start: %s", async (scenario) => {
  stubBrowser();
  let release = (): void => undefined;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const saving = scenario.endsWith("save") || scenario === "project";
  const leaving = scenario.startsWith("leave");
  const calls = stubControlPlane({ ...BASE_ROUTES, "POST /preflight": READY,
    "POST /configurations": async () => { if (saving) await held; return { id: "cfg-9" }; },
    "POST /runs": async () => { if (!saving) await held; return resource({ runId: "run-new", state: "CREATED" }); },
    "GET /runs/run-new": resource({ runId: "run-new" }), "GET /runs/run-new/overview": overview({ runId: "run-new" }), ...artifactRoutes("run-new"),
  });
  visit(FORM);
  render(<App />);
  await screen.findByRole("radio", { name: "Deep" });
  project("/work/fixture");
  await screen.findByText(/^Ready to start\./u, {}, AFTER_CHECK);
  fireEvent.click(screen.getByRole("button", { name: "Start audit" }));
  await waitFor(() => expect(calls).toContain(saving ? "POST /configurations" : "POST /runs"));
  if (leaving) {
    fireEvent.click(screen.getByRole("link", { name: "Workflows" }));
    fireEvent.change(await screen.findByLabelText("graph id", {}, { timeout: 5000 }), { target: { value: "edited" } });
  } else if (scenario === "project") project("/work/other");
  else fireEvent.click(screen.getByRole("radio", { name: "Balanced" }));
  await act(async () => { release(); await held; });
  expect(calls.filter(call => call === "POST /runs")).toHaveLength(saving && !leaving ? 0 : 1);
  expect(address().get("page")).toBe(leaving ? "workflows" : "new-run");
  if (!leaving) {
    if (saving) screen.getByText(/run was not started/iu);
    else expect(screen.getByRole("link", { name: "Open started run" }).getAttribute("href")).toContain("run-new");
    if (scenario === "project") { screen.getByDisplayValue("/work/other"); return; }
    screen.getByRole("radio", { name: "Balanced", checked: true });
  }
  fireEvent.click(screen.getByRole("link", { name: "Runs" }));
  screen.getByRole("alertdialog", { name: leaving ? "unsaved graph changes" : "unsaved lineup" });
});

it.each([
  ["workflow.modelExecution.endpoints", { url: "private-value" }],
  ["workflow.modelExecution.endpoints", [null]],
  ["models", []],
  ["models", { "private-value": null }],
  ["models", { "private-value": { limits: [] } }],
] as const)("refuses a malformed lineup file at %s without losing the edited form (%#)", async (path, value) => {
  stubBrowser();
  stubControlPlane(BASE_ROUTES);
  visit(FORM);
  render(<App />);
  fireEvent.click(await screen.findByRole("radio", { name: "Balanced" }));
  const file = setIn({}, path.split("."), value);
  await act(async () => { fireEvent.change(screen.getByLabelText("import a lineup file"), { target: { files: [{ name: "lineup.json", text: async () => JSON.stringify(file) }] } }); });
  const error = screen.queryByRole("alert")?.textContent;
  expect(error).toContain(path);
  expect(error).not.toContain("private-value");
  screen.getByRole("radio", { name: "Balanced", checked: true });
  fireEvent.click(screen.getByRole("link", { name: "Runs" }));
  fireEvent.click(within(screen.getByRole("alertdialog", { name: "unsaved lineup" })).getByRole("button", { name: "keep editing" }));
  fireEvent.click(screen.getByRole("radio", { name: "Deep" }));
  screen.getByRole("radio", { name: "Deep", checked: true });
});

it("checks nested containers in a lineup file but accepts unfinished choices", async () => {
  stubBrowser();
  stubControlPlane(BASE_ROUTES);
  visit(FORM);
  render(<App />);
  const input = await screen.findByLabelText("import a lineup file");
  const load = async (value: unknown) => act(async () => {
    fireEvent.change(input, { target: { files: [{ name: "choices.json", text: async () => JSON.stringify(value) }] } });
  });
  const execution = "workflow.modelExecution";
  for (const path of ["workflow", execution, "scope", "harness", "verification", "budgets", "workflow.graph", "workflow.checkpoints",
    "workflow.feature", "workflow.feature.roles", "workflow.testing", "workflow.testing.roles", "workflow.testing.execution", "workflow.testing.execution.models",
    ...["modelEndpoints", "fallbacks", "roles", "rateLimits", "stageEffort", "maximumCostUsd", "planScope"].map(key => execution + "." + key)]) {
    await load(setIn({}, path.split("."), []));
    expect(screen.queryByRole("alert")?.textContent).toContain(path);
  }
  for (const path of ["scope.exclude", "scope.alsoRead", "scope.modules", "workflow.feature.roles.reviewers"]) {
    await load(setIn({}, path.split("."), [null]));
    expect(screen.getByRole("alert").textContent).toContain(path);
  }
  for (const key of ["fallbacks", "modelEndpoints", "roles", "rateLimits", "stageEffort", "maximumCostUsd"]) {
    await load({ workflow: { modelExecution: { [key]: { "private-value": null } } } });
    expect(screen.getByRole("alert").textContent).toContain(execution + "." + key);
    expect(screen.getByRole("alert").textContent).not.toContain("private-value");
  }
  await load({ workflow: { modelExecution: { endpoints: [{}], fallbacks: { finder: "" } } }, models: { finder: {} } });
  screen.getByText("imported choices.json");
  expect(screen.queryByRole("alert")).toBeNull();
});

it("refuses the same malformed endpoints in the JSON editor as in a lineup file", async () => {
  stubBrowser();
  stubControlPlane(BASE_ROUTES);
  visit(FORM);
  render(<App />);
  const input = await screen.findByLabelText("lineup JSON");
  const text = JSON.stringify({ workflow: { modelExecution: { endpoints: [null] } } });
  fireEvent.change(input, { target: { value: text } });
  fireEvent.click(screen.getByText("apply JSON"));
  expect(screen.getByRole("alert").textContent).toContain("workflow.modelExecution.endpoints[0]");
  screen.getByDisplayValue(text);
});

it("keeps reviews enabled while editing review rounds and restores invalid input on blur", async () => {
  stubBrowser();
  stubControlPlane(BASE_ROUTES);
  visit(FORM);
  render(<App />);
  const toggle = await screen.findByRole("checkbox", { name: "Review round" });
  fireEvent.click(toggle);
  const rounds = screen.getByLabelText("review rounds") as HTMLInputElement;
  const json = screen.getByLabelText("lineup JSON") as HTMLTextAreaElement;
  const change = (value: string) => fireEvent.change(rounds, { target: { value } });
  change("");
  expect(screen.queryByLabelText("review rounds")).toBe(rounds);
  screen.getByLabelText("who reviews");
  expect(json.value).toContain('"maxConsensusRounds": 1');
  change("2");
  expect(json.value).toContain('"maxConsensusRounds": 2');
  for (const invalid of ["", "0", "1.5", "4"]) {
    change(invalid);
    expect(rounds.value).toBe(invalid);
    expect(json.value).toContain('"maxConsensusRounds": 2');
    fireEvent.blur(rounds);
    expect(rounds.value).toBe("2");
  }
  change("");
  fireEvent.change(json, { target: { value: json.value.replace('"maxConsensusRounds": 2', '"maxConsensusRounds": 3') } });
  fireEvent.click(screen.getByText("apply JSON"));
  expect(rounds.value).toBe("3");
  fireEvent.click(toggle);
  expect(json.value).toContain('"maxConsensusRounds": 0');
  expect(screen.queryByLabelText("review rounds")).toBeNull();
  expect(screen.queryByLabelText("who reviews")).toBeNull();
});

it.each(["leave-outs", "Start", "failed Start", "switch lineup"])("rechecks the current draft once after discarding a pending check: %s", async (scenario) => {
  stubBrowser();
  let release = (): void => undefined;
  const held = new Promise<void>(resolve => { release = resolve; });
  const checked: Readonly<Record<string, unknown>>[] = [];
  const calls = stubControlPlane({ ...BASE_ROUTES, "POST /preflight": async ({ body }: { body: { config: Readonly<Record<string, unknown>> } }) => {
    checked.push(body.config);
    if (checked.length === 2) {
      await held;
      if (scenario === "failed Start") throw new Error("obsolete check");
      return { ...READY, ready: false };
    }
    return READY;
  } });
  visit(FORM);
  render(<App />);
  await screen.findByRole("radio", { name: "Deep" });
  vi.useFakeTimers();
  const advance = async (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  try {
    project("/work/fixture");
    await advance(600);
    screen.getByText("Ready to start.");
    const leave = scenario === "leave-outs";
    fireEvent.click(screen.getByRole("button", { name: leave ? "Check again" : "Start audit" }));
    expect(checked).toHaveLength(2);
    if (leave) fireEvent.click(screen.getByRole("checkbox", { name: "read mobile" }));
    else if (scenario === "switch lineup") {
      fireEvent.change(screen.getByLabelText("lineup"), { target: { value: "template:scripted-audit" } });
      await advance(0);
      screen.getByText("Scripted detectors");
    } else fireEvent.click(screen.getByRole("radio", { name: "Balanced" }));
    await advance(1200);
    expect(checked).toHaveLength(2);
    await act(async () => { release(); await held; });
    await advance(600);
    expect(checked).toHaveLength(3);
    if (leave) expect(getIn(checked[2] ?? {}, ["scope", "exclude"])).toContain("mobile");
    else if (scenario === "switch lineup") expect(checked[2]?.["models"]).toEqual({});
    else expect(checked[2]?.["auditDepth"]).toBe("balanced");
    screen.getByText(/^Ready to start\./u);
    expect(screen.queryByText("checking…")).toBeNull();
    await advance(3000);
    expect(checked).toHaveLength(3);
    expect(calls).not.toContain("POST /runs");
  } finally { vi.useRealTimers(); }
});

it.each(["another folder", "manual", "deleted", "renamed", "malformed storage", "blocked storage"])("updates only the remembered last start for the full project path: %s", async scenario => {
  stubBrowser();
  const records = new Map<string, { name: string; config: unknown }>();
  const starts: string[] = [];
  let created = 0;
  const calls = stubControlPlane({ ...BASE_ROUTES, "POST /preflight": READY,
    "GET /configurations": () => Array.from(records, ([id, entry]) => ({ id, name: entry.name })),
    "POST /configurations": ({ body }: { body: { name: string; config: unknown } }) => {
      const id = "cfg-" + String(++created);
      records.set(id, body);
      return { ...body, id };
    },
    "PUT /configurations/*": ({ path, body }: { path: string; body: { name: string; config: unknown } }) => {
      const id = path.slice("/configurations/".length);
      records.set(id, body);
      return { ...body, id };
    },
    "POST /runs": ({ body }: { body: { configurationId: string } }) => { starts.push(body.configurationId); return resource({ runId: "run-new", state: "CREATED" }); },
    "GET /runs/run-new": resource({ runId: "run-new" }), "GET /runs/run-new/overview": overview({ runId: "run-new" }), ...artifactRoutes("run-new"),
  });
  const start = async (folder: string) => {
    visit(FORM);
    render(<App />);
    await screen.findByRole("radio", { name: "Deep" });
    if (folder === "/b/web") fireEvent.click(screen.getByRole("radio", { name: "Balanced" }));
    project(folder);
    await screen.findByText("Ready to start.", {}, AFTER_CHECK);
    fireEvent.click(screen.getByRole("button", { name: "Start audit" }));
    await screen.findByRole("heading", { level: 1, name: "fixture · audit" });
    cleanup();
  };
  if (scenario === "another folder" || scenario === "deleted" || scenario === "renamed") await start("/a/web");
  if (scenario === "deleted") records.delete("cfg-1");
  if (scenario === "renamed") records.set("cfg-1", { name: "My lineup", config: {} });
  if (scenario !== "another folder") records.set("manual", { name: "last start · web", config: {} });
  if (scenario === "malformed storage") localStorage.setItem("arbitra.lastStarts", JSON.stringify({ "/a/web": ["manual"] }));
  if (scenario === "blocked storage") vi.stubGlobal("localStorage", { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); } });
  const earlier = new Map(records);
  await start(scenario === "another folder" ? "/b/web" : "/a/web");
  expect(calls.filter(call => call.startsWith("PUT /configurations/"))).toEqual([]);
  for (const [id, original] of earlier) expect(records.get(id)).toEqual(original);
  expect(starts.at(-1)).toBe("cfg-" + String(created));
  if (scenario === "another folder") {
    expect(records.get("cfg-2")?.name).toContain("b/web");
    expect(records.get("cfg-2")?.config).not.toEqual(records.get("cfg-1")?.config);
    await start("/b/web");
    await start("/a/web");
    expect(calls.filter(call => call.startsWith("PUT /configurations/"))).toEqual(["PUT /configurations/cfg-2", "PUT /configurations/cfg-1"]);
    expect(starts).toEqual(["cfg-1", "cfg-2", "cfg-2", "cfg-1"]);
  }
});

describe("template placeholders", () => {
  it.each(["Replace with OAuth2 token validation", "replace-with-care", "Document replace-with-your-model-id here"])("accepts operator text: %s", text => {
    expect(placeholders({ workflow: { feature: { request: text }, testing: { goal: text } }, scope: { modules: [text], exclude: [text] } })).toEqual([]);
  });

  it("recognises trimmed template text and identifier patterns", () => {
    expect(placeholders({
      models: { finder: { modelId: "replace-with-your-model-id", family: "replace-with-family" } },
      workflow: { testing: { goal: "  Replace with the behavior the new tests must protect.  " },
        modelExecution: { endpoints: [{ endpoint: "https://replace-with-your-host", apiKeyEnvVar: "replace-with-key" }] } },
    })).toEqual(["models.finder.modelId", "models.finder.family", "workflow.testing.goal",
      "workflow.modelExecution.endpoints[0].endpoint", "workflow.modelExecution.endpoints[0].apiKeyEnvVar"]);
  });

  it("retains all previously reported paths across the shipped templates", () => {
    // The original broad match is appropriate for a template before anyone has edited it.
    function original(value: unknown, path: string): string[] {
      if (typeof value === "string") return /^replace[- ]with/iu.test(value) || value.includes("replace-with-your") ? [path] : [];
      if (Array.isArray(value)) return value.flatMap((entry, index) => original(entry, path + "[" + String(index) + "]"));
      if (typeof value !== "object" || value === null) return [];
      return Object.entries(value).flatMap(([key, entry]) => original(entry, path === "" ? key : path + "." + key));
    }
    for (const { config, id } of TEMPLATES) expect(placeholders(config), id).toEqual(original(config, ""));
  });

  it("allows a replacement request to start after the feature check", async () => {
    stubBrowser();
    const calls = stubControlPlane({ ...BASE_ROUTES, "POST /preflight": { ...READY, mode: "feature" },
      "POST /configurations": { id: "feature" }, "POST /runs": resource({ runId: "run-new", state: "CREATED" }),
      "GET /runs/run-new": resource({ runId: "run-new" }), "GET /runs/run-new/overview": overview({ runId: "run-new" }), ...artifactRoutes("run-new") });
    visit("?page=new-run&from=template:subscription-feature-interactive");
    render(<App />);
    fireEvent.change(await screen.findByLabelText("feature request"), { target: { value: "Replace with OAuth2 token validation" } });
    project("/work/fixture");
    await waitFor(() => expect(calls).toContain("POST /preflight"), AFTER_CHECK);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Start feature run" })); });
    expect(calls).toContain("POST /runs");
  });
});

it("preserves a folder exclusion when ticking tests in a diff and returning to the whole project", async () => {
  stubBrowser();
  const files = [{ path: "src/private/a.test.ts", lines: 20, test: true, leftOut: true }, { path: "main.ts", lines: 10, test: false, leftOut: false }];
  stubControlPlane({ ...BASE_ROUTES, "POST /preflight": { ...READY, estimate: { ...READY.estimate, read: { complete: true, files } } } });
  visit(FORM);
  render(<App />);
  const scope = await screen.findByRole("combobox", { name: "scope" });
  fireEvent.change(scope, { target: { value: "diff" } });
  fireEvent.change(screen.getByLabelText("left out paths"), { target: { value: "src/private" } });
  project("/work/fixture");
  await screen.findByText("Ready to start.", {}, AFTER_CHECK);
  fireEvent.click(screen.getByRole("checkbox", { name: "audit the tests" }));
  expect(leftOutPaths()).toBe("src/private");
  screen.getByText(/tests remain left out by a folder/iu);
  fireEvent.change(scope, { target: { value: "repository" } });
  await screen.findByText("Ready to start.", {}, AFTER_CHECK);
  expect(leftOutPaths()).toBe("src/private");
});

it.each([
  ["claude-code-cli", "claude-sonnet-5-7", 180000, 64000, "balanced"],
  ["codex-cli", "gpt-9-luna", 240000, 64000, "balanced"],
  ["anthropic-messages", "claude-haiku-9", null, null, "fast"],
  ["openai-responses", "future-model", null, null, "balanced"],
  ["gemini-native", "gemini-next", null, null, "balanced"],
  ["antigravity-cli", "gemini-hydrogen-next", 240000, 65536, "balanced"],
  ["openai-compatible", "private-model", 999999, 88888, "frontier"],
] as const)("settles an unlisted ID in the %s draft only on blur", (transport, modelId, contextTokens, maxOutputTokens, capabilityTier) => {
  const original = { transport, modelId: "custom-start", family: "chosen", capabilityTier: "frontier",
    limits: { contextTokens: 999999, maxOutputTokens: 88888 }, effort: { params: { high: { effort: "high" } } } };
  function Editor() {
    const [draft, setDraft] = useState<Record<string, unknown>>({ models: { agent: original } });
    return <>
      <ChangeModels draft={draft} edit={(path, value) => setDraft((current) => setIn(current, path, value))} offered={{}} />
      <output data-testid="draft">{JSON.stringify(getIn(draft, ["models", "agent"]))}</output>
    </>;
  }
  render(<Editor />);
  const input = screen.getByLabelText("model ID for agent");
  const type = (value: string) => { fireEvent.change(input, { target: { value } }); };
  const profile = (): unknown => JSON.parse(screen.getByTestId("draft").textContent ?? "null");
  fireEvent.focus(input);
  fireEvent.blur(input);
  expect(profile()).toEqual(original);
  fireEvent.focus(input);
  type("temporary");
  type(original.modelId);
  fireEvent.blur(input);
  expect.soft(profile()).toEqual(original);
  fireEvent.focus(input);
  type("claude-sonnet-5");
  type(modelId);
  expect.soft(profile()).toEqual({ ...original, modelId });
  fireEvent.blur(input);
  expect(profile()).toEqual({ ...original, modelId, capabilityTier, limits: { contextTokens, maxOutputTokens },
    effort: transport === "openai-compatible" ? original.effort : { params: {} } });
});
