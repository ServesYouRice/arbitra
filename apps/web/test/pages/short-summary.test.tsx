// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { rankIssues, type ShortSummaryRecord, type SummaryIssue } from "@arbitra/runtime/short-summary.js";
import { App } from "../../src/app/App.js";
import { ARTIFACT_CONTENT } from "../views/fixtures.js";
import { address, stubBrowser, stubControlPlane, visit } from "../support.js";
import { artifactRoutes, metrics, overview, resource } from "./fixtures.js";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); visit(""); });

const issues = (ARTIFACT_CONTENT["canonical-issues"] as { readonly issues: readonly (SummaryIssue & { readonly claim: { readonly title: string } })[] }).issues;
const places = rankIssues(issues);
const titleOf = (id: string): string => issues.find(({ candidateId }) => candidateId === id)?.claim.title ?? id;
const SETTINGS = { helper: { autoResume: true, model: { transport: "claude-code-cli", modelId: "claude-opus-5-5" } } };

function summary(outcome: ShortSummaryRecord["outcome"], issueSetId = "artifact:canonical-issues"): ShortSummaryRecord {
  return { schemaVersion: 1, issueSetId, places, trigger: "completed", at: "2026-12-12T10:00:00.000Z", outcome, model: { transport: "codex-cli", modelId: "gpt-6.2-sol" } };
}
const written = summary({ status: "written", sentences: places.map(({ candidateId }) => ({ issueId: candidateId, whatCanGoWrong: `${candidateId} loses a user's draft.`, whoCanTrigger: "Any signed-in user can trigger it." })) });

function open(record: ShortSummaryRecord | null, extra: Readonly<Record<string, unknown>> = {}): string[] {
  stubBrowser();
  const calls = stubControlPlane({ "GET /runs/run-1": resource(), "GET /runs/run-1/overview": overview(), "GET /runs/run-1/metrics": metrics(), "GET /handoff/runs/run-1": { saved: [] }, "GET /settings": SETTINGS,
    ...artifactRoutes("run-1", record === null ? ARTIFACT_CONTENT : { ...ARTIFACT_CONTENT, "short-summary": record }), ...extra });
  visit("?run=run-1");
  render(<App />);
  return calls;
}

describe("the issues to worry about first", () => {
  it("ranks at most three of the run's issues, adds each one's two sentences with who wrote them, and opens an issue's details from its title", async () => {
    expect(places.length).toBeGreaterThan(0);
    open(written);
    const worry = await screen.findByRole("region", { name: "Worry about first" });
    const items = await within(worry).findAllByRole("listitem");
    expect(items.map((item) => within(item).getByRole("button").textContent)).toEqual(places.map(({ candidateId }) => titleOf(candidateId)));
    expect(items.length).toBeLessThanOrEqual(3);
    const first = places[0]?.candidateId ?? "";
    expect(await within(worry).findByText(`${first} loses a user's draft. Any signed-in user can trigger it.`)).toBeTruthy();
    expect(within(worry).getByText(/GPT-6\.2 Sol through Codex's reading of its record/u)).toBeTruthy();
    // What the code ranked it by is on the row; nothing filtered is hidden.
    expect(items[0]?.querySelector(".worry-item__facts")?.textContent).toMatch(new RegExp(`^${places[0]?.severity ?? ""} · ${places[0]?.verdict ?? ""} · found by `, "u"));
    expect(within(worry).getByRole("link", { name: `All ${issues.length} issues, rejected ones too` }).getAttribute("href")).toBe("/?run=run-1&view=issues");
    fireEvent.click(within(items[0] as HTMLElement).getByRole("button"));
    await waitFor(() => { expect(address().get("item")).toBe(`issue:${first}`); });
  });

  it("shows no sentence written from another issue set, and asks for them naming the model that would receive the records", async () => {
    let asked = 0;
    const calls = open(summary(written.outcome, "artifact:canonical-issues-older"), { "POST /helper/runs/run-1/short-summary": () => { asked += 1; return { status: "writing" }; } });
    const worry = await screen.findByRole("region", { name: "Worry about first" });
    await within(worry).findAllByRole("listitem");
    expect(worry.querySelector("[data-sentences]")).toBeNull();
    expect(await within(worry).findByText(/to Opus 5\.5 through Claude Code, the run helper's model in Settings\./u)).toBeTruthy();
    fireEvent.click(within(worry).getByRole("button", { name: "Write two sentences for each" }));
    await waitFor(() => { expect(asked).toBe(1); });
    expect(calls).toContain("POST /helper/runs/run-1/short-summary");
  });

  it("keeps the titles when the sentences could not be written, says why in words, and keeps the recorded code one click down", async () => {
    open(summary({ status: "failed", code: "SHORT_SUMMARY_ISSUE_UNKNOWN", detail: "SHORT_SUMMARY_ISSUE_UNKNOWN: C-9 is not one of the issues supplied" }));
    const worry = await screen.findByRole("region", { name: "Worry about first" });
    expect(await within(worry).findByText("The sentences could not be written, so the titles stand: the model's reply did not pass arbitra's check.")).toBeTruthy();
    expect(worry.querySelector("[data-sentences]")).toBeNull();
    expect(within(worry).getByText(/^SHORT_SUMMARY_ISSUE_UNKNOWN · /u).closest("details")).not.toBeNull();
    expect(within(worry).getByRole("button", { name: "Write them again" })).toBeTruthy();
  });
});
