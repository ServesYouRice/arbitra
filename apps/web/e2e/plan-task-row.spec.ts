import { expect, test } from "@playwright/test";
import { createRun, open } from "./support.js";

test("plan titles keep their space beside long task relationships", async ({ page, request }) => {
  const runId = await createRun(request, "audit");
  const ids = Array.from({ length: 40 }, (_, index) => `TASK-${String(index + 2).padStart(3, "0")}`);
  await page.route("**/handoff/runs/*/outline", async (route) => {
    const tasks = ["TASK-001", ...ids].map((id, index) => ({
      id, title: "Validate the saved configuration before applying changes", tier: "balanced", folder: "balanced",
      after: index === 1 ? ["TASK-001"] : [], sameFilesAs: index === 0 ? ids : [], issues: [],
    }));
    await route.fulfill({ json: { tasks, questions: [], checks: [], checksFolder: "checks", alsoFound: 0, unverified: 0 } });
  });
  await open(page, runId, "plan");
  const rows = page.locator(".plan-task");
  const links = rows.first().locator(".plan-task__facts a");
  await expect(links).toHaveText(ids);
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  for (const width of [700, 701, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    for (const index of [0, 1]) {
      const row = rows.nth(index);
      const geometry = await row.evaluate((element) => {
        const titleElement = element.querySelector(".plan-task__title");
        const factsElement = element.querySelector(".plan-task__facts");
        if (titleElement === null || factsElement === null) throw new Error("Missing task title or relationships");
        const title = titleElement.getBoundingClientRect();
        const facts = factsElement.getBoundingClientRect();
        return { title, facts, overflow: element.scrollWidth - element.clientWidth };
      });
      const { title, facts, overflow } = geometry;
      expect.soft(overflow, `row ${index} at ${width}px`).toBeLessThanOrEqual(1);
      if (width <= 700) {
        expect(title.left).toBeCloseTo(facts.left, 0);
        expect(facts.top).toBeGreaterThanOrEqual(title.bottom);
      } else {
        expect.soft(title.width, `title beside row ${index} facts at ${width}px`).toBeGreaterThanOrEqual(facts.width);
        expect(facts.left).toBeGreaterThanOrEqual(title.right);
      }
    }
    await expect(links.last()).toBeVisible();
  }
});
