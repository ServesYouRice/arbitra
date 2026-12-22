import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { accessibilityAudit, contrastAudit, guard } from "./support.js";

/**
 * Browse on New run in a real browser, over the real server and this computer's own folders: the chooser opens inside
 * the page, a person walks into a folder and chooses it, and the check reads it.
 */
test.describe("Browse", () => {
  const browseButton = (page: Page) => page.getByRole("button", { name: "Browse…" });
  const chooser = (page: Page) => page.getByRole("dialog", { name: "Choose the project folder" });

  test("walks into a folder, chooses it, and the project's field and the check have it", async ({ page, request }) => {
    const { repository } = await (await request.post("/__fixture/repositories/audit")).json() as { repository: string };
    const project = join(repository, "apps", "web app");
    await mkdir(project, { recursive: true });
    // A real one: a project whose files Git cannot list, as with an empty .git, is refused, not read.
    execFileSync("git", ["init", "--quiet"], { cwd: project });
    await writeFile(join(project, "main.ts"), "export const answer = 42;\n", "utf8");
    await guard(page);
    await page.goto("/?page=new-run");
    const field = page.getByRole("combobox", { name: "project folder" });
    await field.fill(repository);
    await browseButton(page).click();
    // It opens beside the folder typed, on it: Enter goes in.
    const own = chooser(page).getByRole("button", { name: repository.slice(dirname(repository).length + 1), exact: true });
    await expect(own).toBeFocused();
    await page.keyboard.press("Enter");
    const apps = chooser(page).getByRole("button", { name: "apps", exact: true });
    await expect(chooser(page).getByLabel("folder path")).toHaveValue(repository);
    // No file is named, here or anywhere else in the chooser.
    await expect(chooser(page).getByRole("status")).toContainText("folder");
    await expect(chooser(page)).not.toContainText(".ts");
    await apps.click();
    const listed = chooser(page).getByRole("button", { name: "web app Git project" });
    await expect(listed).toBeFocused();
    await listed.click();
    // Nothing further inside: the focus is on choosing it.
    const choose = chooser(page).getByRole("button", { name: "Choose “web app”" });
    await expect(choose).toBeFocused();
    await choose.click();
    await expect(chooser(page)).toHaveCount(0);
    await expect(browseButton(page)).toBeFocused();
    await expect(field).toHaveValue(project);
    await expect(page.getByRole("region", { name: "Project" }).getByRole("status")).toContainText("1 source file · ");
  });

  test("acts once on a double click and on a held Enter: the folder it was on, nothing deeper", async ({ page, request }) => {
    const { repository } = await (await request.post("/__fixture/repositories/audit")).json() as { repository: string };
    // Every folder holds three more, so there is one under the pointer whatever has opened, and one for the focus.
    const inside = async (folder: string, depth: number): Promise<void> => { for (const name of ["alpha", "beta", "gamma"]) { await mkdir(join(folder, name), { recursive: true }); if (depth > 1) await inside(join(folder, name), depth - 1); } };
    await inside(join(repository, "work"), 4);
    await guard(page);
    await page.goto("/?page=new-run");
    await page.getByRole("combobox", { name: "project folder" }).fill(join(repository, "work", "alpha"));
    const path = chooser(page).getByLabel("folder path");
    const row = (name: string) => chooser(page).getByRole("button", { name, exact: true });
    for (const gap of [0, 60, 150, 300]) {
      await browseButton(page).click();
      await expect(row("alpha")).toBeFocused();
      const box = await row("beta").boundingBox();
      if (box === null) throw new Error("beta is not on the page");
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      for (const clickCount of [1, 2]) { await page.mouse.down({ clickCount }); await page.mouse.up({ clickCount }); if (clickCount === 1) await page.waitForTimeout(gap); }
      // Long enough for a folder that should not have opened to show.
      await page.waitForTimeout(300);
      await expect(path, `${gap} ms between the clicks`).toHaveValue(join(repository, "work", "beta"));
      await expect(chooser(page).getByRole("button", { name: "Choose “beta”" })).toBeVisible();
      await page.keyboard.press("Escape");
    }
    // Held from Browse on: it opens the chooser, and goes no further.
    await browseButton(page).focus();
    const hold = async (): Promise<void> => { for (let repeat = 0; repeat < 12; repeat += 1) { await page.keyboard.down("Enter"); await page.waitForTimeout(40); } await page.keyboard.up("Enter"); await page.waitForTimeout(200); };
    await hold();
    await expect(path).toHaveValue(join(repository, "work"));
    await expect(row("alpha")).toBeFocused();
    await hold();
    await expect(path).toHaveValue(join(repository, "work", "alpha"));
    // And from Choose: it closes the chooser, and does not open it again.
    await chooser(page).getByRole("button", { name: "Choose “alpha”" }).focus();
    await hold();
    await expect(chooser(page)).toHaveCount(0);
    await expect(page.getByRole("combobox", { name: "project folder" })).toHaveValue(join(repository, "work", "alpha"));
  });

  test("takes a pasted path, says when there is no such folder, and closes with Escape and nothing changed", async ({ page, request }) => {
    const { repository } = await (await request.post("/__fixture/repositories/audit")).json() as { repository: string };
    await mkdir(join(repository, "src"), { recursive: true });
    await guard(page);
    await page.goto("/?page=new-run");
    // With nothing typed it opens in the person's own folder.
    await browseButton(page).click();
    const path = chooser(page).getByLabel("folder path");
    await expect(path).toHaveValue(/.+/u);
    await path.fill(`${repository}-gone`);
    await path.press("Enter");
    await expect(chooser(page).getByRole("alert")).toHaveText("There is no folder at this path.");
    await path.fill(repository);
    await chooser(page).getByRole("button", { name: "Open", exact: true }).click();
    await expect(chooser(page).getByRole("button", { name: "src", exact: true })).toBeVisible();
    await expect(chooser(page).getByRole("alert")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(chooser(page)).toHaveCount(0);
    await expect(browseButton(page)).toBeFocused();
    await expect(page.getByRole("combobox", { name: "project folder" })).toHaveValue("");
  });

  test("reads in light and dark, keeps Tab inside, and fits a phone with no sideways scroll", async ({ page, request }) => {
    const { repository } = await (await request.post("/__fixture/repositories/audit")).json() as { repository: string };
    for (const name of ["a folder with a name long enough to need a second line on a phone, and then some", "web app/.git", ...Array.from({ length: 30 }, (_value, index) => `folder ${index}`)]) await mkdir(join(repository, name), { recursive: true });
    await guard(page);
    for (const theme of ["light", "dark"] as const) {
      await page.addInitScript((chosen) => { window.localStorage.setItem("arbitra.theme", chosen); }, theme);
      await page.setViewportSize({ width: 1280, height: 860 });
      await page.goto("/?page=new-run");
      await page.getByRole("combobox", { name: "project folder" }).fill(join(repository, "web app"));
      await browseButton(page).click();
      const row = chooser(page).getByRole("button", { name: "web app Git project" });
      await expect(row).toBeFocused();
      await expect(row).toBeInViewport();
      expect(await contrastAudit(page), theme).toEqual([]);
    }
    expect(await accessibilityAudit(page)).toEqual([]);
    // Every control in turn, and round to the first: never the page behind.
    const inside = () => page.evaluate(() => document.activeElement?.closest("[role=dialog]") !== null);
    for (let step = 0; step < 12; step += 1) { await page.keyboard.press("Tab"); expect(await inside(), `step ${step}`).toBe(true); }

    for (const [width, height] of [[390, 844], [320, 568]] as const) {
      await page.setViewportSize({ width, height });
      const overflow = await page.evaluate(() => [document.documentElement, ...document.querySelectorAll(".chooser, .chooser__folders")].map((element) => element.scrollWidth - element.clientWidth));
      expect(overflow, `at ${width}px`).toEqual([0, 0, 0]);
      const box = await chooser(page).boundingBox();
      expect(box?.x ?? -1, `at ${width}px`).toBeGreaterThanOrEqual(0);
      expect((box?.x ?? 0) + (box?.width ?? 9_999), `at ${width}px`).toBeLessThanOrEqual(width);
      await expect(chooser(page).getByRole("button", { name: /^Choose “/u })).toBeInViewport();
    }
  });
});
