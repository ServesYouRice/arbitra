import { expect, test, type Page } from "@playwright/test";
import { accessibilityAudit, contrastAudit, createRun, guard, open, shot } from "./support.js";

/** The run's metrics with an estimate: a scripted run has none, so the page is given one a real run had. */
async function withEstimate(page: Page, missed: unknown): Promise<void> {
  await page.route("**/runs/*/metrics", async (route) => {
    const response = await route.fetch();
    const metrics = await response.json() as { confirmedYield: object };
    await route.fulfill({ response, json: { ...metrics, confirmedYield: { ...metrics.confirmedYield, confirmed: 292, missed } } });
  });
}

/** How much a finished audit probably missed, on its Summary. */
test.describe("how much a run missed", () => {
  test("draws the confirmed issues beside those probably missed, readable in both themes and on a phone", async ({ page, request }, testInfo) => {
    const runId = await createRun(request, "audit");
    await guard(page);
    await withEstimate(page, { status: "estimated", missed: 194, shared: 65 });
    for (const theme of ["light", "dark"] as const) {
      await page.addInitScript((chosen) => { window.localStorage.setItem("arbitra.theme", chosen); }, theme);
      await open(page, runId, "summary");
      const section = page.getByRole("region", { name: "How much did we miss?" });
      await expect(section.getByText("About 190 more were probably missed")).toBeVisible();
      const [found, missed] = await Promise.all([section.getByText("292 confirmed", { exact: true }).boundingBox(), section.getByText("about 190 missed", { exact: true }).boundingBox()]);
      // On one line, as wide as their counts.
      expect(found?.y).toBe(missed?.y);
      expect((found?.width ?? 0) / (missed?.width ?? 1)).toBeCloseTo(292 / 194, 1);
      expect(await contrastAudit(page), theme).toEqual([]);
    }
    await page.getByRole("region", { name: "How much did we miss?" }).scrollIntoViewIfNeeded();
    await shot(page, testInfo, "missed");
    await page.setViewportSize({ width: 320, height: 700 });
    await expect(page.getByRole("region", { name: "How much did we miss?" }).getByText("about 190 missed", { exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
    expect(await accessibilityAudit(page)).toEqual([]);
  });

  test("says why there is no number where the count cannot be trusted", async ({ page, request }) => {
    const runId = await createRun(request, "audit");
    await withEstimate(page, { status: "too_few_shared", shared: 2 });
    await open(page, runId, "summary");
    const section = page.getByRole("region", { name: "How much did we miss?" });
    await expect(section).toContainText("No estimate for this run");
    await expect(section).toContainText("It takes 7 to tell.");
    await expect(section.getByText(/missed$/u)).toHaveCount(0);
  });
});
