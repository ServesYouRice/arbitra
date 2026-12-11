import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { accessibilityAudit, coveredControls, guard } from "./support.js";

/**
 * Just go in a real browser, over the real control plane: New run opens on the project's folder and what arbitra
 * chose, the check reads the project (and finds its instructions for coding agents, in any case), and changing a
 * choice opens the full form with the choices in it. The fixture's machine has no subscription CLI, so it never starts.
 */
test.describe("Just go", () => {
  test("shows each choice once the project is read, covers nothing at any width, and opens the full form to change one", async ({ page, request }) => {
    const { repository } = await (await request.post("/__fixture/repositories/audit")).json() as { repository: string };
    await writeFile(join(repository, "Claude.md"), "Only operators delete rooms.\n", "utf8");
    await guard(page);
    await page.goto("/?page=new-run");
    await expect(page.getByRole("heading", { level: 2, name: "Just go" })).toBeVisible();
    await expect(page.getByRole("radio", { name: "Deep" })).toHaveCount(0);
    await page.getByLabel("project folder").fill(repository);
    const chosen = page.getByRole("list", { name: "what Just go chose" });
    const row = (name: string) => chosen.getByRole("listitem").filter({ hasText: name });
    await expect(row("How thorough")).toContainText("Deep");
    await expect(row("What to read")).toContainText(/\d+ source files? · [\d,]+ lines/u);
    await expect(row("Instructions")).toContainText("Claude.md");
    await expect(row("Estimate")).toContainText(/≈ .+ tokens/u);
    expect(await accessibilityAudit(page)).toEqual([]);

    for (const width of [1100, 800]) {
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate(() => window.scrollTo(0, 0));
      expect(await coveredControls(page), `just go at ${width}px`).toEqual([]);
    }
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
    await page.setViewportSize({ width: 1600, height: 1000 });

    await row("What to read").getByRole("button", { name: "change what to read" }).click();
    await expect(page.locator("#read")).toBeFocused();
    await expect(page.getByRole("radio", { name: "Deep" })).toBeChecked();
    await expect(page.getByLabel("send the project's instructions")).toBeChecked();
    await expect(page.getByLabel("project folder")).toHaveValue(repository);
  });
});
