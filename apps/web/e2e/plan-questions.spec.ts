import { expect, test, type Page } from "@playwright/test";
import { accessibilityAudit, beforeUnloadBlocked, createRun, expectInert, leavePrompts, open, reloadAllowingLeavePrompt, stateChip, viewTab } from "./support.js";

/**
 * The plan's blocking questions in the decision banner, over an interactive model Audit stopped at them
 * (`plan-questions` in apps/server/fixtures/scripted-runs.ts): Q-null both models answered alike, so "Accept all
 * suggested" may take it; Q-log the other model answered its own way; Q-callers has no suggestion and is written out.
 */
const banner = (page: Page) => page.getByRole("region", { name: "This run is waiting for your decision" });
const form = (page: Page) => banner(page).getByRole("form", { name: "plan questions" });
const question = (page: Page, id: string) => form(page).getByRole("group", { name: new RegExp(`^${id} · `, "u") });
const counter = (page: Page) => form(page).locator("#plan-questions-count");
const send = (page: Page) => form(page).getByRole("button", { name: "send answers" });
const written = (page: Page) => form(page).getByRole("textbox", { name: /^Q-callers · high impact/u });
const together = (page: Page) => form(page).getByRole("checkbox", { name: /^Accept all suggested/u });

test.describe("the plan's questions", () => {
  test("answers are counted, kept through a reload and a move to another tab, and sent once", async ({ page, request }) => {
    const runId = await createRun(request, "plan-questions");
    await open(page, runId, "plan");
    await expect(stateChip(page)).toHaveText("needs you");
    await expect(form(page).getByText("plan questions · 3 blocking")).toBeVisible();
    await expect(counter(page)).toHaveText("0 of 3 answered");
    await expect(send(page)).toBeDisabled();
    expect(await beforeUnloadBlocked(page)).toBe(false);
    // The planner's suggestion first; the other model's own answer next, where it differs; none chosen in advance.
    await expect(question(page, "Q-null")).toContainText("Q-null · medium impact · both models agree");
    await expect(question(page, "Q-log").getByRole("radio")).toHaveCount(4);
    const second = question(page, "Q-log").locator(".plan-answer").nth(1);
    await expect(second).toContainText("Log at debug level.");
    await expect(second).toContainText("Another model (auditor-b) answered this: Warn is too loud for a routine value.");
    await expect(form(page).getByRole("radio", { checked: true })).toHaveCount(0);
    // A question with no suggestion is written out; its model-authored text is shown literally and does nothing.
    await expect(written(page)).toBeVisible();
    await expect(form(page).getByText(/Which callers may pass a value without a label\? <img src=x onerror=/u)).toBeVisible();
    await expectInert(page);
    expect(await accessibilityAudit(page)).toEqual([]);

    // Each answer counts at once; the send waits for every blocking question.
    await question(page, "Q-log").getByRole("radio", { name: /^Log at debug level\./u }).check();
    await expect(counter(page)).toHaveText("1 of 3 answered");
    expect(await beforeUnloadBlocked(page)).toBe(true);
    await expect(send(page)).toBeDisabled();
    await written(page).fill("Only the import path.");
    await expect(counter(page)).toHaveText("2 of 3 answered");
    await expect(send(page)).toBeDisabled();

    // The questions fold away and back, the count and answers staying as they are.
    const toggle = form(page).getByRole("button", { name: "hide questions" });
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await toggle.click();
    const show = form(page).getByRole("button", { name: "show 3 questions" });
    await expect(show).toHaveAttribute("aria-expanded", "false");
    await expect(question(page, "Q-log")).toBeHidden();
    await expect(written(page)).toBeHidden();
    await expect(counter(page)).toHaveText("2 of 3 answered");
    expect(await accessibilityAudit(page)).toEqual([]);
    await show.click();
    await expect(question(page, "Q-log").getByRole("radio", { name: /^Log at debug level\./u })).toBeChecked();
    await expect(written(page)).toHaveValue("Only the import path.");

    // A reload keeps the unsent answers; only this reload may open a leave prompt.
    await reloadAllowingLeavePrompt(page);
    await expect(counter(page)).toHaveText("2 of 3 answered");
    await expect(question(page, "Q-log").getByRole("radio", { name: /^Log at debug level\./u })).toBeChecked();
    await expect(written(page)).toHaveValue("Only the import path.");
    expect(await beforeUnloadBlocked(page)).toBe(true);

    // A move to another tab of the run and back keeps them too, and asks nothing.
    const asked = leavePrompts(page);
    await viewTab(page, "Issues").click();
    await expect(viewTab(page, "Issues")).toHaveAttribute("aria-current", "page");
    await viewTab(page, "Plan").click();
    await expect(viewTab(page, "Plan")).toHaveAttribute("aria-current", "page");
    await expect(counter(page)).toHaveText("2 of 3 answered");
    await expect(question(page, "Q-log").getByRole("radio", { name: /^Log at debug level\./u })).toBeChecked();
    await expect(written(page)).toHaveValue("Only the import path.");
    expect(leavePrompts(page)).toBe(asked);

    // Accept all suggested takes only the question both models answered alike; the others keep their own answers.
    await expect(form(page).getByText("They are: Q-null (Throw a typed error.). Answer the others one by one.")).toBeVisible();
    await together(page).check();
    await expect(question(page, "Q-null")).toHaveCount(0);
    await expect(form(page).getByText("Taken as suggested: Q-null (Throw a typed error.).")).toBeVisible();
    await expect(question(page, "Q-log").getByRole("radio", { name: /^Log at debug level\./u })).toBeChecked();
    await expect(written(page)).toHaveValue("Only the import path.");
    await expect(counter(page)).toHaveText("3 of 3 answered");
    await expect(send(page)).toBeEnabled();
    expect(await accessibilityAudit(page)).toEqual([]);

    // Sent once: recorded, nothing left to answer, and the run goes on only when resumed.
    await send(page).click();
    await expect(banner(page).getByRole("status")).toHaveText("answers recorded");
    await expect(banner(page).getByText("plan questions · answered")).toBeVisible();
    await expect(form(page)).toHaveCount(0);
    await expect(stateChip(page)).toHaveText("needs you");
    expect(await beforeUnloadBlocked(page)).toBe(false);
    // Nothing unsent is left to ask about or to bring back.
    const sentAt = leavePrompts(page);
    await page.reload();
    await expect(banner(page).getByText("plan questions · answered")).toBeVisible();
    expect(leavePrompts(page)).toBe(sentAt);
    expect(await page.evaluate(() => Object.keys(window.sessionStorage).filter((key) => key.startsWith("arbitra.plan-answers")))).toEqual([]);

    await banner(page).getByRole("button", { name: "resume run" }).click();
    await expect(stateChip(page)).toHaveText("done");
    await expect(banner(page)).toHaveCount(0);
    // The planner applied the answers as given: one taken together, one chosen otherwise, one written.
    const artifacts = await (await request.get(`/runs/${runId}/artifacts`)).json() as { kind: string; artifactId: string }[];
    const resolutions = artifacts.find(({ kind }) => kind === "plan-question-resolutions");
    expect(resolutions).toBeDefined();
    const record = await (await request.get(`/runs/${runId}/artifacts/${resolutions?.artifactId ?? ""}`)).json() as { content: string };
    expect(JSON.parse(record.content)).toMatchObject({ rounds: [{ answeredBy: "operator", answers: [
      { questionId: "Q-null", answer: "Throw a typed error.", how: "as_suggested", together: true },
      { questionId: "Q-log", answer: "Log at debug level.", how: "chosen_otherwise" },
      { questionId: "Q-callers", answer: "Only the import path.", how: "written" }] }] });
    await expectInert(page);
  });

  test("on a 390 px phone the questions fit without sideways scrolling", async ({ page, request }) => {
    const runId = await createRun(request, "plan-questions");
    await page.setViewportSize({ width: 390, height: 844 });
    await open(page, runId, "plan");
    await expect(counter(page)).toHaveText("0 of 3 answered");
    // The loaded order of work links back to the decision banner. Measure the full form, including Q-null's legend.
    await expect(page.getByRole("link", { name: "Answer first", exact: true })).toBeVisible();
    await expect(question(page, "Q-null")).toBeVisible();
    await expect(question(page, "Q-log")).toBeVisible();
    await expect(written(page)).toBeVisible();
    await expectQuestionsFit(page);
    await question(page, "Q-log").getByRole("radio", { name: /^Log at debug level\./u }).check();
    await written(page).fill("Only the import path.");
    await together(page).check();
    await expect(counter(page)).toHaveText("3 of 3 answered");
    await expect(question(page, "Q-null")).toHaveCount(0);
    await expectQuestionsFit(page);
    await expectInert(page);
  });
});

/** Check the page and the question form in both states of Accept all suggested. */
async function expectQuestionsFit(page: Page): Promise<void> {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
  expect(await form(page).evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
  expect(await accessibilityAudit(page)).toEqual([]);
}

test("answers stay locked while sending and survive a refusal", async ({ page, request }) => {
  const id = await createRun(request, "plan-questions");
  const path = "**/runs/" + id + "/checkpoints/plan-questions";
  let release = (): void => {};
  const pending = new Promise<void>((resolve) => { release = resolve; });
  let calls = 0;
  await page.route(path, async (route) => {
    calls++;
    await pending;
    await route.fulfill({ status: 409, json: { message: "STALE_PLAN_QUESTIONS" } });
  });
  await open(page, id, "plan");
  await together(page).check();
  const choice = question(page, "Q-log").getByRole("radio", { name: /^Log at debug level\./u });
  await choice.check();
  await written(page).fill("Keep current callers.");
  await send(page).click();
  await expect(together(page)).toBeDisabled();
  await expect(choice).toBeDisabled();
  await expect(written(page)).toBeDisabled();
  await expect(written(page)).toBeVisible();
  await expect(written(page)).toHaveValue("Keep current callers.");
  await form(page).evaluate((element) => (element as HTMLFormElement).requestSubmit());
  release();
  await expect(send(page)).toBeEnabled();
  expect(calls).toBe(1);
  await expect(choice).toBeChecked();
  await expect(written(page)).toHaveValue("Keep current callers.");
  await page.unroute(path);
  await send(page).click();
  await expect(banner(page).getByText("plan questions · answered")).toBeVisible();
});

test("a revised plan can be saved beside its draft without reloading", async ({ page, request }) => {
  const id = await createRun(request, "plan-questions");
  await open(page, id, "plan");
  const save = page.getByRole("button", { name: "Save the plan into the project" });
  const copy = page.getByRole("button", { name: "Copy that request" });
  await save.click();
  await expect(copy).toBeVisible();
  await together(page).check();
  await question(page, "Q-log").getByRole("radio", { name: /^Log at debug level\./u }).check();
  await written(page).fill("Keep current callers.");
  await send(page).click();
  await banner(page).getByRole("button", { name: "resume run" }).click();
  await expect(stateChip(page)).toHaveText("done");
  await expect(page.getByText(/^The plan has changed since it was saved/u)).toBeVisible();
  await expect(copy).toHaveCount(0);
  await save.click();
  await expect(copy).toBeVisible();
  const response = await (await request.get("/handoff/runs/" + id)).json() as { saved: { currency: string }[] };
  expect(response.saved.map((folder) => folder.currency)).toEqual(["current", "earlier"]);
});
