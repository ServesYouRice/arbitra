import { expect, test, type Page } from "@playwright/test";
import { accessibilityAudit, createRun, expectInert, open, shot } from "./support.js";

/** The selected item's address, `issue:<candidateId>` or `trace:task:<taskId>`. */
const item = (page: Page): string | null => new URL(page.url()).searchParams.get("item");

/** Every visible control inside the details drawer whose centre another element covers, such as the page behind it. */
async function coveredInDrawer(page: Page): Promise<readonly string[]> {
  return page.evaluate(() => {
    const drawer = document.querySelector("[role='dialog'].details");
    if (drawer === null) return ["no drawer"];
    const covered: string[] = [];
    for (const element of drawer.querySelectorAll("a[href], button, summary")) {
      const box = element.getBoundingClientRect();
      if (box.width === 0 || box.height === 0 || box.bottom < 0 || box.top > innerHeight) continue;
      const top = document.elementFromPoint(Math.min(box.left + box.width / 2, innerWidth - 1), box.top + box.height / 2);
      if (top !== null && top !== element && !element.contains(top) && !top.contains(element)) covered.push(`${(element.textContent ?? "").trim().slice(0, 40)} under ${String(top.className)}`);
    }
    return covered;
  });
}

/** Opens the Issues tab on a verdict with at least two issues, so there is a step to take. */
async function issuesToStep(page: Page, runId: string): Promise<void> {
  await open(page, runId, "issues");
  const verdicts = page.getByRole("tablist", { name: "verdict" }).getByRole("tab");
  await expect(verdicts).toHaveCount(4);
  const counts = (await verdicts.allInnerTexts()).map((text) => Number(text.split("·")[1]?.trim().replace(/,/gu, "")));
  const index = counts.findIndex((count) => count >= 2);
  expect(index, `a verdict with two issues or more: ${counts.join(", ")}`).toBeGreaterThanOrEqual(0);
  await verdicts.nth(index).click();
}

test.describe("the details drawer", () => {
  for (const width of [1100, 800]) {
    test(`at ${width}px it keeps Tab inside, steps through the open list, and closes on a click beside it`, async ({ page, request }, testInfo) => {
      const runId = await createRun(request, "audit");
      await page.setViewportSize({ width, height: 900 });
      await issuesToStep(page, runId);
      const rows = page.getByRole("tabpanel").locator(".issue-row__title");
      await rows.first().click();
      const drawer = page.getByRole("dialog", { name: /^details · issue /u });
      await expect(drawer.getByRole("button", { name: "close details" })).toBeFocused();
      await expect(drawer.getByText(/^1 of \d+$/u)).toBeVisible();
      await expect(drawer.getByRole("button", { name: "← Previous" })).toHaveAttribute("aria-disabled", "true");
      // Nothing in the drawer is under the page behind it, and the steps do not cover its title or close.
      expect(await coveredInDrawer(page)).toEqual([]);
      // Tab and Shift+Tab go round the drawer's own controls and never reach the page behind it.
      for (const key of [...Array<string>(24).fill("Tab"), ...Array<string>(8).fill("Shift+Tab")]) {
        await page.keyboard.press(key);
        expect(await page.evaluate(() => document.activeElement?.closest("[role='dialog']") != null), `${key} stays in the drawer`).toBe(true);
      }
      // Next and j step to the next issue in the list's order, k back; the panel stays open throughout.
      const first = item(page);
      await drawer.getByRole("button", { name: "Next →" }).click();
      await expect(drawer.getByText(/^2 of \d+$/u)).toBeVisible();
      const second = item(page);
      expect(second).not.toBe(first);
      await expect(page.getByRole("tabpanel").locator(".issue-row[data-selected='true']")).toHaveAttribute("data-candidate-id", (second ?? "").replace(/^issue:/u, ""));
      await page.keyboard.press("k");
      await expect(drawer.getByText(/^1 of \d+$/u)).toBeVisible();
      expect(item(page)).toBe(first);
      await page.keyboard.press("j");
      await expect(drawer.getByText(/^2 of \d+$/u)).toBeVisible();
      expect(item(page)).toBe(second);
      await expectInert(page);
      expect(await accessibilityAudit(page)).toEqual([]);
      await shot(page, testInfo, `drawer-01-stepping-${width}`);
      // A click on the dimmed page beside the drawer closes it.
      await page.mouse.click(Math.round(width / 8), 450);
      await expect(drawer).toHaveCount(0);
      await expect(page.locator(".details-backdrop")).toHaveCount(0);
      await expect(page).not.toHaveURL(/item=/u);
    });
  }

  test("on a 390 px phone its steps wrap under the title, without sideways scrolling", async ({ page, request }, testInfo) => {
    const runId = await createRun(request, "audit");
    await page.setViewportSize({ width: 390, height: 844 });
    await issuesToStep(page, runId);
    await page.getByRole("tabpanel").locator(".issue-row__title").first().click();
    const drawer = page.getByRole("dialog", { name: /^details · issue /u });
    await expect(drawer.getByText(/^1 of \d+$/u)).toBeVisible();
    await expect(drawer.getByRole("button", { name: "Copy the place" })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
    expect(await drawer.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
    expect(await coveredInDrawer(page)).toEqual([]);
    await shot(page, testInfo, "drawer-02-phone");
  });

  test("steps through the plan's tasks in the order of work, beside the list on a wide screen", async ({ page, request }) => {
    const runId = await createRun(request, "audit");
    await open(page, runId, "plan");
    const heading = page.getByRole("heading", { name: /Fix, in this order · \d+ tasks?$/u });
    await expect(heading).toBeVisible();
    // The text as written: a panel title is set in capitals, which innerText would read.
    const count = Number(/· (\d+) tasks?$/u.exec(await heading.textContent() ?? "")?.[1]);
    expect(count).toBeGreaterThan(0);
    await page.locator(".plan-task__title").first().click();
    const details = page.getByRole("complementary", { name: /^details · task /u });
    await expect(details.getByText(new RegExp(`^1 of ${count}$`, "u"))).toBeVisible();
    // Beside the list there is no backdrop, and Tab is the browser's own.
    await expect(page.locator(".details-backdrop")).toHaveCount(0);
    if (count < 2) return;
    await page.keyboard.press("j");
    await expect(details.getByText(new RegExp(`^2 of ${count}$`, "u"))).toBeVisible();
    await expect(page.locator(".plan-task[data-selected='true'] .plan-task__n")).toHaveText("2");
  });
});
