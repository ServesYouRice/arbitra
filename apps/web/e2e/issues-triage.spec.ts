import { expect, test } from "@playwright/test";
import { accessibilityAudit, createRun, open, viewTab } from "./support.js";

/** Triage at a real run's scale: each verdict is an address the Summary links to, and a verdict's counts narrow its list. */
test.describe("issues triage", () => {
  test("a verdict on the Summary opens on the Issues tab and stays in the address, a switch rewriting it in place", async ({ page, request }) => {
    const runId = await createRun(request, "audit");
    await open(page, runId, "summary");
    await page.getByRole("region", { name: /^Issues · / }).locator("a.verdict[data-verdict='not checked']").click();
    await expect(page).toHaveURL(new RegExp(`\\?run=${runId}&view=issues&verdict=not-checked$`, "u"));
    const verdicts = page.getByRole("tablist", { name: "verdict" });
    await expect(verdicts.getByRole("tab", { selected: true })).toHaveText(/^Not checked · \d+$/u);
    await verdicts.getByRole("tab", { name: /^Confirmed · / }).click();
    await expect(page).toHaveURL(new RegExp(`\\?run=${runId}&view=issues&verdict=confirmed$`, "u"));
    // The back button walks tabs, not verdicts.
    await page.goBack();
    await expect(viewTab(page, "Summary")).toHaveAttribute("aria-current", "page");
    await page.goForward();
    await expect(verdicts.getByRole("tab", { selected: true })).toHaveText(/^Confirmed · \d+$/u);
    await page.reload();
    await expect(verdicts.getByRole("tab", { selected: true })).toHaveText(/^Confirmed · \d+$/u);
  });

  test("a verdict's severity counts narrow its list, By file orders it, and the choices fit a phone", async ({ page, request }) => {
    const runId = await createRun(request, "audit");
    await open(page, runId, "issues");
    const group = page.getByRole("tabpanel");
    const rows = group.locator(".issue-row");
    await expect(rows.first()).toBeVisible();
    const total = await rows.count();
    const severity = group.getByRole("group", { name: "severity" }).getByRole("button").first();
    await severity.click();
    await expect(severity).toHaveAttribute("aria-pressed", "true");
    await expect(group.getByText(/^\d+ of \d+ match$/u)).toBeVisible();
    expect(await rows.count()).toBeGreaterThan(0);
    expect(await rows.count()).toBeLessThanOrEqual(total);
    await group.getByRole("button", { name: "By file" }).click();
    await expect(group.getByRole("list", { name: /issues, by file$/u })).toBeVisible();
    expect(await accessibilityAudit(page)).toEqual([]);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(group.getByRole("button", { name: "By file" })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
    await severity.click();
    await expect(group.getByText(/^\d+ of \d+ match$/u)).toHaveCount(0);
  });
});
