// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RequirementsResource } from "../../src/api/operator.js";
import type { RunResource } from "../../src/api/runs.js";
import { FeatureView } from "../../src/views/feature/FeatureView.js";

/** Choosing every waiting default at once, and a draft revision that says what is wrong with its JSON. */
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const contract = (pending: readonly string[]): RequirementsResource => ({
  artifactId: "contract-a", pendingAmbiguityIds: pending,
  contract: { schemaVersion: 1, featureRequest: "Add session preferences", assumptions: [{ id: "assumption", statement: "Sessions exist", confidence: "high" }],
    ambiguities: [{ id: "migration", question: "Migrate?", proposedDefault: "Keep sessions", blastRadius: "high" }, { id: "retention", question: "Keep for how long?", proposedDefault: "30 days", blastRadius: "high" },
      { id: "naming", question: "Naming?", proposedDefault: "camelCase", blastRadius: "low" }],
    acceptance: [{ id: "acceptance", assertion: "Sessions keep preferences" }], outOfScope: [], decision: { mode: "interactive", acceptedDefaults: [] } },
});
const run: RunResource = { runId: "run-1", state: "BLOCKED", resumable: true, checkpoints: [], workflow: { id: "feature-simple", nodes: [], edges: [] } };
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
const ticked = (id: string) => (screen.getByLabelText(`approve default for ${id}`) as HTMLInputElement).checked;
const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;

describe("Feature contract selection and revision", () => {
  it("selects every pending default at once, clears the selection, and approves what is selected", async () => {
    const calls: { path: string; body: unknown }[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input); calls.push({ path, body: init?.body === undefined ? undefined : JSON.parse(String(init.body)) as unknown });
      return path.endsWith("/approve") ? json(contract([])) : json(contract(["migration", "retention"]));
    });
    render(<FeatureView runId="run-1" run={run} artifacts={[]} />);
    const all = await screen.findByRole("button", { name: "select all pending" }) as HTMLButtonElement;
    expect([all.disabled, button("clear selection").disabled, button("approve selected defaults").disabled]).toEqual([false, true, true]);
    fireEvent.click(screen.getByLabelText("approve default for retention"));
    fireEvent.click(all);
    expect([ticked("migration"), ticked("retention")]).toEqual([true, true]);
    // Nothing more to select; the low-impact default needs no approval and has no tick.
    expect([all.disabled, button("clear selection").disabled]).toEqual([true, false]);
    expect(screen.queryByLabelText("approve default for naming")).toBeNull();
    fireEvent.click(button("clear selection"));
    expect([ticked("migration"), ticked("retention"), button("approve selected defaults").disabled]).toEqual([false, false, true]);
    fireEvent.click(all);
    fireEvent.click(button("approve selected defaults"));
    await waitFor(() => expect(calls.find(({ path }) => path.endsWith("/approve"))?.body).toEqual({ artifactId: "contract-a", ambiguityIds: ["migration", "retention"] }));
  });

  it("offers no select-all for a single pending default, nor while the run does not wait", async () => {
    vi.stubGlobal("fetch", async () => json(contract(["migration"])));
    render(<FeatureView runId="run-1" run={run} artifacts={[]} />);
    await screen.findByRole("button", { name: "approve selected defaults" });
    expect(screen.queryByRole("button", { name: "select all pending" })).toBeNull();
    cleanup();
    vi.stubGlobal("fetch", async () => json(contract(["migration", "retention"])));
    render(<FeatureView runId="run-1" run={{ ...run, state: "RUNNING" }} artifacts={[]} />);
    expect((await screen.findByRole("button", { name: "select all pending" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("says what is wrong with a draft that is not JSON beside it, sends nothing, and clears it once the draft parses", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => { calls.push(String(input)); return json(contract(["migration", "retention"])); });
    render(<FeatureView runId="run-1" run={run} artifacts={[]} />);
    fireEvent.click(await screen.findByRole("button", { name: "revise draft" }));
    const editor = screen.getByLabelText("draft JSON") as HTMLTextAreaElement;
    expect(editor.getAttribute("aria-invalid")).toBe("false");
    fireEvent.change(editor, { target: { value: '{ "assumptions": [,] }' } });
    fireEvent.click(button("submit revision"));
    const parseError = (() => { try { JSON.parse('{ "assumptions": [,] }'); return ""; } catch (cause) { return (cause as Error).message; } })();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(`Not sent: the draft is not valid JSON (${parseError}).`);
    expect(parseError).not.toBe("");
    // Beside the draft it is about, and read with it; no reload is offered for it.
    expect([editor.getAttribute("aria-invalid"), editor.getAttribute("aria-describedby")]).toEqual(["true", alert.id]);
    expect(alert.closest("form")).toBe(editor.closest("form"));
    expect(screen.queryByRole("button", { name: "reload contract" })).toBeNull();
    expect(calls.some((path) => path.endsWith("/revise"))).toBe(false);
    fireEvent.change(editor, { target: { value: JSON.stringify({ assumptions: [], ambiguities: [], acceptance: [], outOfScope: [] }) } });
    fireEvent.click(button("submit revision"));
    await waitFor(() => expect(calls.some((path) => path.endsWith("/revise"))).toBe(true));
    expect(screen.queryByText(/Not sent: the draft is not valid JSON/u)).toBeNull();
  });
});
