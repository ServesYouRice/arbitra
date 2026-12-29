// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { rankIssues, type ShortSummaryRecord, type SummaryIssue } from "@arbitra/runtime/short-summary.js";
import { ShortSummary, failureWords } from "../../src/pages/run/ShortSummary.js";
import { ApiProvider } from "../../src/app/apis.js";
import { NavigationProvider } from "../../src/app/router.js";
import { SUMMARY_WRITES_MS } from "../../src/api/runs.js";
import type { RunEvent } from "../../src/api/sse.js";
import { App } from "../../src/app/App.js";
import { ARTIFACT_CONTENT } from "../views/fixtures.js";
import { address, json, pressable, stubBrowser, stubControlPlane, visit } from "../support.js";
import { artifactRoutes, metrics, overview, resource } from "./fixtures.js";

afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); visit(""); });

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

/** Render just this panel so a replay's temporary empty event list and the server's next events are controlled. */
function openPanel(record: ShortSummaryRecord | null, events: readonly RunEvent[], onChanged = vi.fn()) {
  stubBrowser();
  const contents = record === null ? ARTIFACT_CONTENT : { ...ARTIFACT_CONTENT, "short-summary": record };
  stubControlPlane({ ...artifactRoutes("run-1", contents), "GET /settings": SETTINGS, "POST /helper/runs/run-1/short-summary": { status: "writing" } });
  const artifacts = Object.keys(contents).map((kind) => ({ artifactId: `artifact:${kind}`, kind, mediaType: "application/json", bytes: 256, redacted: true as const }));
  const panel = (next: readonly RunEvent[]) => <ApiProvider><NavigationProvider renderLeave={() => null}>
    <ShortSummary recordsReady runId="run-1" overview={overview()} artifacts={artifacts} events={next} refreshKey={0} onSelectIssue={() => undefined} onChanged={onChanged} />
  </NavigationProvider></ApiProvider>;
  const view = render(panel(events));
  return { replay: (next: readonly RunEvent[]) => view.rerender(panel(next)), onChanged };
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

  it("names the current helper during a retry and keeps writing through the accepted request and event replay", async () => {
    const failed = { t: "short_summary", runId: "run-1", status: "failed", at: "2026-12-12T10:00:00Z" };
    const panel = openPanel(summary({ status: "failed", code: "HELPER_CALL_FAILED", detail: "connection reset" }), [failed]);
    fireEvent.click(await pressable(document.body, "Write them again"));
    await waitFor(() => expect(panel.onChanged).toHaveBeenCalledOnce());
    expect(screen.getByRole("status").textContent).toMatch(/^Opus 5\.5 through Claude Code is writing/u);
    panel.replay([]);
    expect(screen.queryByRole("button", { name: "Write them again" })).toBeNull();
    expect(screen.getByRole("status").textContent).toContain("is writing");
    const writing = { ...failed, status: "writing", at: new Date().toISOString() };
    panel.replay([failed, writing]);
    expect(screen.getByRole("status").textContent).toContain("is writing");
    panel.replay([failed, writing, { ...writing, status: "failed" }]);
    expect(await screen.findByRole("button", { name: "Write them again" })).toBeTruthy();
  });

  it.each([false, true])("offers a retry after an interrupted write expires on an open tab (asked: %s)", async (asked) => {
    const intervals = vi.spyOn(globalThis, "setInterval");
    const started = Date.now();
    const now = vi.spyOn(Date, "now").mockReturnValue(started);
    const panel = openPanel(null, asked ? [] : [{ t: "short_summary", runId: "run-1", status: "writing", at: new Date(started).toISOString() }]);
    if (asked) {
      fireEvent.click(await pressable(document.body, "Write two sentences for each"));
      await waitFor(() => expect(panel.onChanged).toHaveBeenCalledOnce());
      panel.replay([]);
    }
    expect((await screen.findByRole("status")).textContent).toContain("is writing");
    now.mockReturnValue(started + SUMMARY_WRITES_MS + 1);
    const tick = intervals.mock.calls.find(([, interval]) => interval === 30_000)?.[0];
    if (typeof tick !== "function") throw new Error("writing deadline has no clock");
    act(() => { tick(); });
    expect(screen.getByRole("button", { name: "Write two sentences for each" })).toBeTruthy();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it.each([
    ["HELPER_CALL_SETUP", "the model could not be reached from this computer"],
    ["HELPER_CALL_NOT_JSON", "the model's reply did not pass arbitra's check"],
    ["HELPER_CALL_FAILED:HTTP", "the call to the model failed"],
  ])("explains %s", (code, words) => { expect(failureWords(code)).toBe(words); });

  it("keeps the titles when the sentences could not be written, says why in words, and keeps the recorded code one click down", async () => {
    open(summary({ status: "failed", code: "SHORT_SUMMARY_ISSUE_UNKNOWN", detail: "SHORT_SUMMARY_ISSUE_UNKNOWN: C-9 is not one of the issues supplied" }));
    const worry = await screen.findByRole("region", { name: "Worry about first" });
    expect(await within(worry).findByText("The sentences could not be written, so the titles stand: the model's reply did not pass arbitra's check.")).toBeTruthy();
    expect(worry.querySelector("[data-sentences]")).toBeNull();
    expect(within(worry).getByText(/^SHORT_SUMMARY_ISSUE_UNKNOWN · /u).closest("details")).not.toBeNull();
    expect(within(worry).getByRole("button", { name: "Write them again" })).toBeTruthy();
  });
});

it("refreshes a stale summary recipient without resending the request", async () => {
  const bodies: unknown[] = [];
  const changed = { transport: "codex-cli", modelId: "gpt-6.2-sol" };
  open(null, {
    "GET /settings": () => bodies.length ? { helper: { ...SETTINGS.helper, model: changed } } : SETTINGS,
    "POST /helper/runs/run-1/short-summary": ({ body }: { body: unknown }) => {
      bodies.push(body);
      return json({ message: "SHORT_SUMMARY_RECIPIENT_CHANGED" }, 409);
    },
  });
  const button = await screen.findByRole("button", { name: "Write two sentences for each" });
  await waitFor(() => expect(button).toHaveProperty("disabled", false));
  fireEvent.click(button);
  await waitFor(() => expect(bodies).toEqual([{ recipient: SETTINGS.helper.model }]));
  await screen.findByText(/through Codex/u);
  expect(bodies).toHaveLength(1);
});

it("disables summary requests when settings cannot identify the recipient", async () => {
  open(null, { "GET /settings": () => json({ message: "unavailable" }, 503) });
  const button = await screen.findByRole("button", { name: "Write two sentences for each" });
  await screen.findByText(/could not load the helper model/iu);
  expect(button).toHaveProperty("disabled", true);
});

it.each(["loading", "failed"])("reads a %s short summary without requesting a new one", async (state) => {
  const route = "GET /runs/run-1/artifacts/artifact%3Ashort-summary";
  const resource = artifactRoutes("run-1", { "short-summary": written })[route];
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  let reads = 0;
  const calls = open(written, { [route]: async () => {
    if (++reads === 1) {
      if (state === "failed") return json({ message: "offline" }, 503);
      await pending;
    }
    return resource;
  } });
  const worry = within(await screen.findByRole("region", { name: "Worry about first" }));
  expect(worry.queryByRole("button", { name: /^Write/u })).toBeNull();
  if (state === "loading") {
    await worry.findByText("Reading the short summary…");
    release();
  } else {
    await worry.findByText(/The short summary could not be read/u);
    fireEvent.click(worry.getByRole("button", { name: "Read it again" }));
  }
  await worry.findByText(/GPT-6\.2 Sol through Codex's reading/u);
  expect(calls).not.toContain("POST /helper/runs/run-1/short-summary");
  expect(reads).toBe(state === "failed" ? 2 : 1);
});
