// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PlanQuestionsCheckpointResource } from "../../src/api/runs.js";
import { App } from "../../src/app/App.js";
import { address, stubBrowser, stubControlPlane, visit } from "../support.js";
import { artifactRoutes, overview, resource } from "./fixtures.js";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); visit(""); sessionStorage.clear(); });

const VERSION = "e".repeat(64);
const KEY = `arbitra.plan-answers:run-1:${VERSION}`;
/** Three blocking questions: one both models answered alike, one with choices, one to write out. */
const QUESTIONS: PlanQuestionsCheckpointResource = { kind: "plan-questions", checkpointId: "plan-questions", version: VERSION, status: "pending", check: { status: "answered", profile: "gpt" },
  questions: [
    { id: "Q-1", question: "Throw or clamp an out-of-range value?", blastRadius: "medium", suggestion: { answer: "Throw a RangeError.", reason: "Callers already catch it." }, choices: ["Throw a RangeError.", "Clamp to the bounds."],
      check: { answer: "Throw a RangeError.", reason: "Callers catch it.", choice: 0, blastRadius: "low", agrees: true, profile: "gpt" }, acceptable: true },
    { id: "Q-2", question: "Keep the old log format?", blastRadius: "low", suggestion: { answer: "Keep it.", reason: "Dashboards parse it." }, choices: ["Keep it.", "Switch to JSON."], acceptable: false },
    { id: "Q-3", question: "What is the new flag called?", blastRadius: "low" },
  ] };

/** A run blocked on the questions until they are sent; `sent()` is what the server took. */
function blockedRun(outcome?: Promise<boolean>): { readonly calls: string[]; readonly sent: () => unknown } {
  let sent: unknown;
  async function resolve(body: unknown) {
    if (outcome !== undefined && !await outcome) return new Response("{}", { status: 409 });
    sent = body;
    return { accepted: true };
  }
  const calls = stubControlPlane({
    "GET /runs/run-1": () => resource({ state: "BLOCKED", resumable: true, checkpoints: [sent === undefined ? QUESTIONS : { ...QUESTIONS, status: "answered" }] }),
    "GET /runs/run-1/overview": () => overview({ state: "BLOCKED", executor: "models", gate: null, pendingDecisions: sent === undefined ? 1 : 0 }),
    "POST /runs/run-1/checkpoints/plan-questions": ({ body }: { body: unknown }) => { return resolve(body); },
    "GET /runs": [],
    ...artifactRoutes("run-1"),
  });
  return { calls, sent: () => sent };
}
const form = (): Promise<HTMLElement> => screen.findByRole("form", { name: "plan questions" });
const counter = (scope: HTMLElement): string | null | undefined => scope.querySelector("#plan-questions-count")?.textContent;
const radio = (scope: HTMLElement, question: RegExp, name: string | RegExp): HTMLInputElement => within(within(scope).getByRole("group", { name: question })).getByRole("radio", { name }) as HTMLInputElement;
const unload = (): boolean => { const event = new Event("beforeunload", { cancelable: true }); window.dispatchEvent(event); return event.defaultPrevented; };

describe("the plan questions' answers", () => {
  it("counts the answers beside send, keeps those not sent through a reload, and forgets them once the server takes them", async () => {
    stubBrowser();
    const { calls, sent } = blockedRun();
    visit("?run=run-1");
    render(<App />);
    let questions = await form();
    const send = within(questions).getByRole("button", { name: "send answers" }) as HTMLButtonElement;
    // The count is beside send and describes it, so a disabled send says why.
    expect(counter(questions)).toBe("0 of 3 answered");
    expect(document.getElementById(send.getAttribute("aria-describedby") ?? "")?.textContent).toBe("0 of 3 answered");
    fireEvent.click(radio(questions, /Q-2 · low impact/u, "Switch to JSON."));
    expect(counter(questions)).toBe("1 of 3 answered");
    fireEvent.change(within(questions).getByLabelText(/Q-3 · low impact/u), { target: { value: "strict-ranges" } });
    expect(counter(questions)).toBe("2 of 3 answered");
    expect(send.disabled).toBe(true);
    expect(JSON.parse(sessionStorage.getItem(KEY) ?? "null")).toEqual({ drafts: { "Q-2": { choice: 1, text: "" }, "Q-3": { choice: null, text: "strict-ranges" } }, together: false });

    // A reload finds them as they were.
    cleanup();
    render(<App />);
    questions = await form();
    expect(radio(questions, /Q-2 · low impact/u, "Switch to JSON.").checked).toBe(true);
    expect((within(questions).getByLabelText(/Q-3 · low impact/u) as HTMLTextAreaElement).value).toBe("strict-ranges");
    expect(counter(questions)).toBe("2 of 3 answered");

    // The questions both models answered alike count once they are accepted together.
    fireEvent.click(within(questions).getByRole("checkbox", { name: /Accept all suggested/u }));
    expect(counter(questions)).toBe("3 of 3 answered");
    fireEvent.click(within(questions).getByRole("button", { name: "send answers" }));
    await waitFor(() => expect(sent()).toEqual({ version: VERSION, answers: [{ questionId: "Q-2", choice: 1 }, { questionId: "Q-3", answer: "strict-ranges" }], acceptSuggested: true }));
    await waitFor(() => expect(screen.queryByRole("form", { name: "plan questions" })).toBeNull());
    expect(sessionStorage.getItem(KEY)).toBeNull();
    expect(calls.filter((call) => call === "POST /runs/run-1/checkpoints/plan-questions")).toHaveLength(1);
  });

  it("keeps the answers when the server refuses them, to send again", async () => {
    stubBrowser();
    stubControlPlane({
      "GET /runs/run-1": () => resource({ state: "BLOCKED", resumable: true, checkpoints: [QUESTIONS] }),
      "GET /runs/run-1/overview": () => overview({ state: "BLOCKED", executor: "models", gate: null, pendingDecisions: 1 }),
      "POST /runs/run-1/checkpoints/plan-questions": () => new Response(JSON.stringify({ statusCode: 409, error: "Conflict", message: "STALE_PLAN_QUESTIONS" }), { status: 409, headers: { "content-type": "application/json" } }),
      ...artifactRoutes("run-1"),
    });
    visit("?run=run-1");
    render(<App />);
    const questions = await form();
    fireEvent.click(radio(questions, /Q-1 · medium impact/u, "Clamp to the bounds."));
    fireEvent.click(radio(questions, /Q-2 · low impact/u, /^Keep it\./u));
    fireEvent.change(within(questions).getByLabelText(/Q-3 · low impact/u), { target: { value: "strict-ranges" } });
    fireEvent.click(within(questions).getByRole("button", { name: "send answers" }));
    expect(await screen.findByText(/That did not go through/u)).toBeTruthy();
    expect(JSON.parse(sessionStorage.getItem(KEY) ?? "null")?.drafts?.["Q-1"]).toEqual({ choice: 1, text: "" });
    expect(unload()).toBe(true);
  });

  it("folds the questions away and back, keeping the answers and the count in view", async () => {
    stubBrowser();
    blockedRun();
    visit("?run=run-1");
    render(<App />);
    const questions = await form();
    fireEvent.click(radio(questions, /Q-2 · low impact/u, "Switch to JSON."));
    const toggle = within(questions).getByRole("button", { name: "hide questions" });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const body = document.getElementById(toggle.getAttribute("aria-controls") ?? "");
    expect(body?.hidden).toBe(false);
    fireEvent.click(toggle);
    expect(toggle.textContent).toBe("show 3 questions");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(body?.hidden).toBe(true);
    expect(within(questions).queryByRole("group", { name: /Q-2/u })).toBeNull();
    // Hidden, the questions are still there, and so is how many are answered.
    expect(document.getElementById(toggle.getAttribute("aria-controls") ?? "")).toBe(body);
    expect(counter(questions)).toBe("1 of 3 answered");
    expect(within(questions).getByRole("button", { name: "send answers" })).toBeTruthy();
    fireEvent.click(within(questions).getByRole("button", { name: "show 3 questions" }));
    expect(radio(questions, /Q-2 · low impact/u, "Switch to JSON.").checked).toBe(true);
  });

  it("asks before the tab closes while answers are not sent, and not when moving through the run or the app, which keep them", async () => {
    stubBrowser();
    blockedRun();
    visit("?run=run-1");
    render(<App />);
    let questions = await form();
    // Nothing chosen, nothing to lose.
    expect(unload()).toBe(false);
    fireEvent.click(radio(questions, /Q-2 · low impact/u, "Switch to JSON."));
    expect(unload()).toBe(true);
    // Another tab of the run: no question asked, the answer stays where it was.
    fireEvent.click(within(screen.getByRole("navigation", { name: "run views" })).getByRole("link", { name: "Issues" }));
    await waitFor(() => expect(address().get("view")).toBe("issues"));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(radio(await form(), /Q-2 · low impact/u, "Switch to JSON.").checked).toBe(true);
    // Another page and back again: the tab kept them.
    fireEvent.click(within(screen.getByRole("navigation", { name: "main" })).getByRole("link", { name: "Runs" }));
    expect(await screen.findByText("no runs yet")).toBeTruthy();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(unload()).toBe(false);
    act(() => window.history.back());
    questions = await form();
    expect(radio(questions, /Q-2 · low impact/u, "Switch to JSON.").checked).toBe(true);
    expect(unload()).toBe(true);
  });

  it("drops what it cannot use: an earlier version's answers, a choice the question does not have, and storage that cannot be read", async () => {
    stubBrowser();
    blockedRun();
    const earlier = `arbitra.plan-answers:run-1:${"0".repeat(64)}`;
    const other = `arbitra.plan-answers:run-2:${VERSION}`;
    sessionStorage.setItem(earlier, JSON.stringify({ drafts: { "Q-2": { choice: 1, text: "" } }, together: false }));
    sessionStorage.setItem(other, JSON.stringify({ drafts: { "Q-2": { choice: 1, text: "" } }, together: false }));
    sessionStorage.setItem(KEY, JSON.stringify({ drafts: { "Q-2": { choice: 7, text: "" }, "Q-3": { choice: null, text: "kept" }, "Q-9": { choice: null, text: "not asked" } }, together: "yes" }));
    visit("?run=run-1");
    render(<App />);
    let questions = await form();
    expect(within(within(questions).getByRole("group", { name: /Q-2 · low impact/u })).getAllByRole("radio").some((input) => (input as HTMLInputElement).checked)).toBe(false);
    expect((within(questions).getByLabelText(/Q-3 · low impact/u) as HTMLTextAreaElement).value).toBe("kept");
    expect((within(questions).getByRole("checkbox", { name: /Accept all suggested/u }) as HTMLInputElement).checked).toBe(false);
    expect(counter(questions)).toBe("1 of 3 answered");
    // The earlier version's questions are not asked any more; another run's answers are its own.
    expect(sessionStorage.getItem(earlier)).toBeNull();
    expect(sessionStorage.getItem(other)).not.toBeNull();

    cleanup();
    sessionStorage.setItem(KEY, "{not json");
    render(<App />);
    questions = await form();
    expect(counter(questions)).toBe("0 of 3 answered");

    // Storage the browser refuses keeps nothing, and the form works as it did.
    cleanup();
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("SecurityError"); });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("SecurityError"); });
    render(<App />);
    questions = await form();
    fireEvent.click(radio(questions, /Q-2 · low impact/u, "Switch to JSON."));
    expect(counter(questions)).toBe("1 of 3 answered");
  });
});

it.each([true, false])("locks answers and ignores repeat submits until the server responds (accepted %s)", async (accepted) => {
  stubBrowser();
  let finish: (ok: boolean) => void = () => { throw new Error("Missing response"); };
  const { calls } = blockedRun(new Promise((resolve) => { finish = resolve; }));
  visit("?run=run-1");
  render(<App />);
  const questions = await form();
  const choice = radio(questions, /Q-2 · low impact/u, "Switch to JSON.");
  const answer = within(questions).getByLabelText(/Q-3 · low impact/u) as HTMLTextAreaElement;
  fireEvent.click(choice);
  fireEvent.change(answer, { target: { value: "strict-ranges" } });
  fireEvent.click(within(questions).getByRole("checkbox"));
  fireEvent.submit(questions);
  fireEvent.submit(questions);
  expect(questions.querySelectorAll("input:enabled,textarea:enabled")).toHaveLength(0);
  expect(calls.filter((call) => call.startsWith("POST "))).toHaveLength(1);
  await act(async () => { finish(accepted); });
  if (accepted) {
    await waitFor(() => expect(screen.queryByRole("form", { name: "plan questions" })).toBeNull());
    expect(sessionStorage.getItem(KEY)).toBeNull();
  } else {
    await screen.findByText(/That did not go through/u);
    expect(questions.querySelectorAll("input:disabled,textarea:disabled")).toHaveLength(0);
    expect(choice.checked).toBe(true);
    expect(answer.value).toBe("strict-ranges");
  }
});
