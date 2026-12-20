import { expect, test } from "@playwright/test";
import { accessibilityAudit, contrastAudit, createRun, guard, open, viewTab } from "./support.js";

/**
 * Browser verification for contrast in light and dark themes, keyboard focus visibility at large zoom,
 * active run tab visibility and overflow cues at 320 px, and compact Plan/New-audit above-the-fold layout.
 */
test.describe("contrast, zoom focus and narrow-width reflow", () => {
  test("meets normal-text contrast in both light and dark themes across Runs, New audit and Run views", async ({ page, request }) => {
    const runId = await createRun(request, "audit");
    await guard(page);
    for (const theme of ["light", "dark"] as const) {
      await page.addInitScript((chosen) => { window.localStorage.setItem("arbitra.theme", chosen); }, theme);
      await page.goto("/");
      await expect(page.getByRole("table", { name: "runs" })).toBeVisible();
      expect(await contrastAudit(page), `Runs (${theme})`).toEqual([]);

      await page.goto("/?page=new-run");
      await expect(page.getByRole("heading", { level: 1, name: "New audit" })).toBeVisible();
      expect(await contrastAudit(page), `New audit (${theme})`).toEqual([]);

      await open(page, runId, "summary");
      await expect(page.getByRole("region", { name: "Needs you" })).toBeVisible();
      expect(await contrastAudit(page), `Run summary (${theme})`).toEqual([]);

      await open(page, runId, "plan");
      await expect(page.locator(".plan-task").first()).toBeVisible();
      expect(await contrastAudit(page), `Run plan (${theme})`).toEqual([]);
    }
  });

  test("scrolls the active run tab fully into view at 320 px with a visible overflow cue and keyboard navigation", async ({ page, request }) => {
    const runId = await createRun(request, "audit");
    await page.setViewportSize({ width: 320, height: 700 });
    await open(page, runId, "how-it-ran");
    const active = viewTab(page, "How it ran");
    await expect(active).toHaveAttribute("aria-current", "page");
    await expect(active).toBeVisible();
    const bounds = await page.evaluate(() => {
      const container = document.querySelector('nav[aria-label="run views"]')?.getBoundingClientRect();
      const tab = document.querySelector('nav[aria-label="run views"] a[aria-current="page"]')?.getBoundingClientRect();
      return {
        pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        containerLeft: container?.left ?? 0,
        containerRight: container?.right ?? 0,
        tabLeft: tab?.left ?? 0,
        tabRight: tab?.right ?? 0,
      };
    });
    expect(bounds.pageOverflow).toBe(0);
    expect(bounds.tabLeft).toBeGreaterThanOrEqual(bounds.containerLeft - 1);
    expect(bounds.tabRight).toBeLessThanOrEqual(bounds.containerRight + 1);
    await expect(page.getByRole("button", { name: "more tabs to the left" })).toBeVisible();

    // Focusing the first tab from the keyboard brings it fully into view and shows the right overflow cue.
    await viewTab(page, "Summary").focus();
    const firstBounds = await page.evaluate(() => {
      const container = document.querySelector('nav[aria-label="run views"]')?.getBoundingClientRect();
      const tab = document.querySelector('nav[aria-label="run views"] a')?.getBoundingClientRect();
      return { containerLeft: container?.left ?? 0, tabLeft: tab?.left ?? 0 };
    });
    expect(firstBounds.tabLeft).toBeGreaterThanOrEqual(firstBounds.containerLeft - 1);
    await expect(page.getByRole("button", { name: "more tabs to the right" })).toBeVisible();
    expect(await accessibilityAudit(page)).toEqual([]);
  });

  test("keeps keyboard focus visible at large zoom and keeps the first Plan task above the fold at 1280 x 780", async ({ page, request }) => {
    const runId = await createRun(request, "audit");
    await page.setViewportSize({ width: 1280, height: 780 });
    await open(page, runId, "plan");
    const firstTask = page.locator(".plan-task").first();
    await expect(firstTask).toBeVisible();
    const taskBox = await firstTask.boundingBox();
    expect(taskBox).not.toBeNull();
    expect((taskBox?.y ?? 9999) + (taskBox?.height ?? 0)).toBeLessThanOrEqual(780);

    // Simulate 400% zoom reflow (320px CSS viewport) and verify keyboard focus outline remains visible and in viewport.
    await page.setViewportSize({ width: 320, height: 568 });
    await page.goto("/?page=new-run");
    const browse = page.getByRole("button", { name: "Browse…" });
    await browse.focus();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
    const focus = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      if (el === null) return null;
      const box = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return {
        outlineStyle: style.outlineStyle,
        outlineWidth: Number.parseFloat(style.outlineWidth),
        inViewport: box.left >= 0 && box.right <= window.innerWidth && box.top >= 0 && box.bottom <= window.innerHeight,
      };
    });
    expect(focus?.outlineStyle).toBe("solid");
    expect(focus?.outlineWidth ?? 0).toBeGreaterThanOrEqual(1);
    expect(focus?.inViewport).toBe(true);
  });
});
