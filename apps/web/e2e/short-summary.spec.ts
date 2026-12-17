import { expect, test } from "@playwright/test";
import { accessibilityAudit, createRun, expectInert, open, shot } from "./support.js";

/**
 * The short summary on a finished scripted Audit: the issues to worry about first, ranked by code, show by title at
 * once; asked for, the run helper's model writes two sentences for each (scripted by the fixture: no model is called),
 * and they arrive on the open page without a reload. An issue's evidence is one click down, in its details.
 */
test.describe("the short summary", () => {
  test("opens a finished audit with the issues to worry about, adds their sentences when asked, and opens an issue's details from its title", async ({ page, request }, testInfo) => {
    const runId = await createRun(request, "audit");
    await open(page, runId, "summary");
    const worry = page.getByRole("region", { name: "Worry about first" });
    const items = worry.getByRole("list", { name: "issues to worry about first" }).getByRole("listitem");
    await expect(items).toHaveCount(3);
    // Ranked by code: the scripted run's high issue first, then medium, then low; a scripted run writes no sentence by itself.
    await expect(items.first()).toHaveAttribute("data-severity", "high");
    await expect(items.nth(1)).toHaveAttribute("data-severity", "medium");
    await expect(items.nth(2)).toHaveAttribute("data-severity", "low");
    await expect(items.first().getByRole("button", { name: "Catch block swallows the error" })).toBeVisible();
    await expect(items.first()).toContainText("high · not checked · found by 3 of 3 scripted detectors");
    await expect(worry.locator("[data-sentences]")).toHaveCount(0);
    await expect(worry).toContainText("the run helper's model in Settings.");
    await expect(worry.getByRole("link", { name: "All 4 issues, rejected ones too" })).toBeVisible();

    await worry.getByRole("button", { name: "Write two sentences for each" }).click();
    await expect(worry.locator("[data-sentences]")).toHaveCount(3, { timeout: 30_000 });
    await expect(items.first().locator("[data-sentences]")).toContainText("Left as it is, the code at src/handlers.ts:2 can fail in the way the record names: catch block swallows the error.");
    await expect(worry).toContainText("'s reading of its record");
    // The model's markup is shown as text.
    await expect(items.first().locator("[data-sentences]")).toContainText("<img src=x");
    await expectInert(page);
    expect(await accessibilityAudit(page)).toEqual([]);
    await shot(page, testInfo, "short-summary");

    await items.first().getByRole("button", { name: "Catch block swallows the error" }).click();
    await expect(page).toHaveURL(new RegExp(`[?&]item=issue%3A|[?&]item=issue:`, "u"));
    await expect(page.getByRole("complementary", { name: /^details · issue / }).or(page.getByRole("dialog", { name: /^details · issue / }))).toBeVisible();
  });

  test("fits a phone: the issues, their facts and the button, with no sideways scroll", async ({ page, request }) => {
    const runId = await createRun(request, "audit");
    await page.setViewportSize({ width: 390, height: 844 });
    await open(page, runId, "summary");
    const worry = page.getByRole("region", { name: "Worry about first" });
    await expect(worry.getByRole("listitem")).toHaveCount(3);
    await expect(worry.getByRole("button", { name: "Write two sentences for each" })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
    expect(await accessibilityAudit(page)).toEqual([]);
  });
});
