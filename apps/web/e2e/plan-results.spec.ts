import { expect, test } from "@playwright/test";
import { accessibilityAudit, createRun, open, shot, viewTab } from "./support.js";

/** Triage of a run's plan and of what came of carrying it out, from the keyboard and the mouse, over a real run. */
test.describe("the plan and its results", () => {
  test("the tasks narrow to the models pressed and by Find, and every control is named", async ({ page, request }, testInfo) => {
    const runId = await createRun(request, "audit");
    await open(page, runId, "plan");
    const tasks = page.getByRole("region", { name: /Fix, in this order · \d+ tasks?$/u });
    const rows = tasks.locator(".plan-task");
    await expect(rows.first()).toBeVisible();
    const total = await rows.count();
    // A strength with no task has nothing to narrow to; one with tasks is a toggle.
    const tiers = tasks.getByRole("list", { name: "tasks by the model they need" }).getByRole("button");
    await expect(tiers).toHaveCount(3);
    const pressable = tasks.locator(".tier:enabled").first();
    const count = Number(/ · (\d+)/u.exec(await pressable.innerText())?.[1]);
    await pressable.focus();
    await page.keyboard.press("Enter");
    await expect(pressable).toHaveAttribute("aria-pressed", "true");
    await expect(tasks.getByRole("status")).toHaveText(`${count} of ${total} match`);
    expect(await accessibilityAudit(page)).toEqual([]);
    await shot(page, testInfo, "plan-01-tier-pressed");
    await page.keyboard.press("Enter");
    await expect(pressable).toHaveAttribute("aria-pressed", "false");
    await expect(tasks.getByRole("status")).toHaveCount(0);
    // Find reads each task's ID and title.
    const id = await rows.first().locator(".plan-task__id").innerText();
    const find = tasks.getByRole("searchbox", { name: "Find" });
    await find.fill(id);
    await expect(tasks.getByRole("status")).toHaveText(/^[1-9]\d* of \d+ match$/u);
    await expect(rows.first().locator(".plan-task__id")).toHaveText(id);
    await find.fill("no task holds these words");
    await expect(tasks.getByText("No task matches.")).toBeVisible();
    await find.fill("");
    await expect(rows).toHaveCount(Math.min(total, 20));
  });

  test("once the plan is saved, its results link each issue and task to their records, and narrow by Find and test proof", async ({ page, request }, testInfo) => {
    const runId = await createRun(request, "audit");
    await open(page, runId, "plan");
    const card = page.getByRole("region", { name: /^The plan is ready · / });
    await card.getByRole("button", { name: "Save the plan into the project" }).click();
    await expect(card.getByRole("button", { name: "Save the plan into the project" })).toHaveCount(0);
    await viewTab(page, "Results").click();
    // The saved folder's results.json lists each planned issue before the coding agent has reported any.
    const unreported = page.getByRole("region", { name: /^Not reported yet · \d+$/u });
    await expect(unreported).toBeVisible();
    const entries = unreported.locator(".result-list > li");
    const total = await entries.count();
    expect(total).toBeGreaterThan(0);
    const first = entries.first();
    await expect(first.getByRole("link")).toHaveCount(2);
    const results = page.getByRole("region", { name: "results" });
    const unproven = results.getByRole("button", { name: "Not proven by test" });
    await unproven.click();
    await expect(unproven).toHaveAttribute("aria-pressed", "true");
    // Nothing is proven by a test yet, so every entry stays.
    await expect(results.getByRole("status")).toHaveText(`${total} of ${total} match`);
    const title = await first.locator(".result-list__title").innerText();
    await results.getByRole("searchbox", { name: "Find" }).fill(title);
    await expect(results.getByRole("status")).toHaveText(/^[1-9]\d* of \d+ match$/u);
    expect(await accessibilityAudit(page)).toEqual([]);
    await shot(page, testInfo, "results-01-found");
    // The task opens on the Plan tab, the issue on the Issues tab, each one click down.
    await first.getByRole("link").nth(1).click();
    await expect(page).toHaveURL(/view=plan&item=trace%3Atask%3A/u);
    await expect(page.getByRole("complementary", { name: /^details · task /u })).toBeVisible();
    await page.goBack();
    await expect(viewTab(page, "Results")).toHaveAttribute("aria-current", "page");
    await page.getByRole("region", { name: /^Not reported yet · / }).locator(".result-list > li").first().getByRole("link").first().click();
    await expect(page).toHaveURL(/view=issues&item=issue%3A/u);
    await expect(page.getByRole("complementary", { name: /^details · issue /u })).toBeVisible();
    await expect(page.getByRole("complementary", { name: /^details · issue /u })).not.toContainText("This run recorded no issue");
  });
});
