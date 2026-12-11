import { expect, test } from "@playwright/test";
import { accessibilityAudit, createRun, open, shot } from "./support.js";

/**
 * Triage of a run's plan, from the keyboard and the mouse, over a real run. The Results tab's Find, filter and links
 * are checked in `test/pages/plan-results.test.tsx`: a scripted audit's plan cannot be saved here to give it a
 * `results.json` (its tasks carry no `readFirst`, and the export answers 500).
 */
test.describe("the plan's tasks", () => {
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
    // The task a row names opens one click down, from the keyboard.
    await rows.first().locator(".plan-task__title").focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("complementary", { name: `details · task ${id}` })).toBeVisible();
  });
});
