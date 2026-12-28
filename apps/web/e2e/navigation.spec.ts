import { expect, test } from "@playwright/test";
import { accessibilityAudit, coveredControls, createRun, expectInert, guard, open, shot, stateChip, viewTab } from "./support.js";

/**
 * The ways into and around the interface that the old single screen lacked: a list of runs,
 * addresses that survive a reload and the back button, a form that starts a run, and a
 * layout whose controls stay reachable at laptop and narrow widths.
 */
test.describe("finding, starting and reading runs", () => {
  test("the run list opens a run, and every tab and selection is an address", async ({ page, request }, testInfo) => {
    const runId = await createRun(request, "audit");
    await guard(page);
    await page.goto("/");
    const table = page.getByRole("table", { name: "runs" });
    const row = table.getByRole("row").filter({ has: page.getByRole("link", { name: `open run ${runId}` }) });
    await expect(row.locator(".chip")).toHaveText("done");
    await expect(row).toContainText("scripted detectors, no model calls");
    await expect(row).toContainText(/done · (?:needs you|coverage has limits)/u);
    expect(await accessibilityAudit(page)).toEqual([]);
    await shot(page, testInfo, "navigation-01-run-list");
    await row.getByRole("link", { name: `open run ${runId}` }).click();
    await expect(page.getByRole("heading", { level: 1, name: /^audit-\d+ · audit$/u })).toBeVisible();
    // The plan to save into the project is on the Summary, with the page's one primary action. Limited coverage alone
    // does not make it a draft.
    await expect(page.getByRole("region", { name: /^The plan is ready · / }).getByRole("button", { name: "Save the plan into the project" })).toBeVisible();
    await viewTab(page, "Issues").click();
    await expect(page).toHaveURL(new RegExp(`\\?run=${runId}&view=issues$`, "u"));
    await page.locator(".issue-row__title").first().click();
    await expect(page).toHaveURL(/item=issue%3A/u);
    // The back button walks tabs, not selections: a selection replaces its tab's entry.
    await page.goBack();
    await expect(viewTab(page, "Summary")).toHaveAttribute("aria-current", "page");
    await expect(page.getByRole("complementary", { name: /^details/u })).toHaveCount(0);
    await page.goForward();
    await expect(viewTab(page, "Issues")).toHaveAttribute("aria-current", "page");
    // A reload keeps the tab and the open issue. (Back is checked above, before the reload:
    // Firefox under Playwright keeps no earlier entry across a reload.)
    await page.reload();
    await expect(page.getByRole("complementary", { name: /^details · issue /u })).toBeVisible();
    await expect(viewTab(page, "Issues")).toHaveAttribute("aria-current", "page");
    await page.getByRole("navigation", { name: "main" }).getByRole("link", { name: "Runs" }).click();
    await expect(table).toBeVisible();
    await expectInert(page);
  });

  test("a scripted run is checked and started from the new-run page", async ({ page, request }, testInfo) => {
    const { repository } = await (await request.post("/__fixture/repositories/audit")).json() as { repository: string };
    await guard(page);
    await page.goto("/?page=new-run&from=template:scripted-audit");
    await expect(page.getByLabel("lineup", { exact: true })).toHaveValue("template:scripted-audit");
    await expect(page.getByText("Scripted detectors", { exact: true })).toBeVisible();
    // The project starts empty, and the page reads it as soon as it is named: no button to check.
    await expect(page.getByLabel("project folder")).toHaveValue("");
    await page.getByLabel("project folder").fill(repository);
    const result = page.getByRole("region", { name: "check result" });
    await expect(result).toContainText("Ready to start. It calls no model: scripted detectors.");
    await expect(page.getByRole("table", { name: "folders" })).toBeVisible();
    expect(await accessibilityAudit(page)).toEqual([]);
    await shot(page, testInfo, "navigation-02-new-run-checked");
    await page.getByRole("button", { name: "Start audit" }).click();
    await expect(page.getByRole("heading", { level: 1, name: / · audit$/u })).toBeVisible();
    await expect(stateChip(page)).toHaveText("done");
    // The server records the real path (on macOS /var is /private/var), so compare its unique tail.
    await viewTab(page, "How it ran").click();
    await expect(page.getByRole("region", { name: "What it read and how" })).toContainText(repository.split("/").slice(-2).join("/"));
  });

  test("preflight refuses a run this machine cannot start, and an API-key template lists what is left to fill in", async ({ page, request }, testInfo) => {
    const { repository } = await (await request.post("/__fixture/repositories/audit")).json() as { repository: string };
    await guard(page);
    // The default lineup is complete, but this machine has none of the subscription CLIs it needs.
    await page.goto("/?page=new-run&from=template:subscription-audit");
    await expect(page.getByLabel("model for auditor-a")).toHaveValue("claude-opus-5-5");
    await expect(page.getByRole("button", { name: "Start audit" })).toBeDisabled();
    await page.getByLabel("project folder").fill(repository);
    await page.getByRole("button", { name: "Start audit" }).click();
    const result = page.getByRole("region", { name: "check result" });
    await expect(result).toContainText("Not ready:");
    await expect(result).not.toContainText("Ready to start.");
    await expect(page.getByRole("heading", { level: 1, name: "New audit" })).toBeVisible();
    await shot(page, testInfo, "navigation-03-template-refused");
    await page.goto("/?page=new-run&from=template:audit-mixed-providers");
    const open = page.getByRole("list", { name: "placeholders to fill in" });
    await expect(open.getByRole("listitem")).toHaveCount(6);
    await page.getByLabel("model for auditor-a").selectOption("gpt-6-luna");
    await expect(open.getByRole("listitem")).toHaveCount(4);
  });

  test("a working run's Summary watches it: the step in words, the stages, and a moving line that stays still under reduced motion", async ({ page, request }, testInfo) => {
    const runId = await createRun(request, "feature-slow");
    await open(page, runId, "summary");
    await expect(stateChip(page)).toHaveText("running");
    await expect(page.getByRole("region", { name: "now" })).toContainText("Requirements, exploration and planning");
    const stages = page.getByRole("group", { name: "stages" });
    await expect(stages.getByRole("button")).toHaveCount(3);
    await expect(stages.locator(".stage[aria-current='step']")).toHaveCount(1);
    const line = stages.locator(".stage-edge[data-flow='live'] line").first();
    await expect.poll(() => line.evaluate((element) => getComputedStyle(element).animationName)).toBe("stage-flow");
    await page.emulateMedia({ reducedMotion: "reduce" });
    await expect.poll(() => line.evaluate((element) => getComputedStyle(element).animationName)).toBe("none");
    expect(await accessibilityAudit(page)).toEqual([]);
    await shot(page, testInfo, "navigation-05-watching");
    // A stage opens its records beside the page.
    await stages.locator(".stage[aria-current='step']").click();
    await expect(page.getByRole("complementary", { name: /^details · / })).toBeVisible();
  });

  test("every place of a run's page fits a 390 px phone without sideways scrolling", async ({ page, request }, testInfo) => {
    const runId = await createRun(request, "audit");
    await page.setViewportSize({ width: 390, height: 844 });
    for (const view of ["summary", "issues", "plan", "results", "how-it-ran", "activity", "evaluation"]) {
      await open(page, runId, view);
      await page.waitForLoadState("networkidle");
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), view).toBe(0);
    }
    // On a phone the stages run top to bottom.
    await open(page, runId, "how-it-ran");
    // A line has no area to be "visible" by, so the test reads which of the two the stylesheet draws.
    expect(await page.locator(".stage-edge__down").first().evaluate((line) => getComputedStyle(line).display)).not.toBe("none");
    expect(await page.locator(".stage-edge__across").first().evaluate((line) => getComputedStyle(line).display)).toBe("none");
    await open(page, runId, "summary");
    await shot(page, testInfo, "navigation-06-phone-summary");
  });

  test("the Settings page saves the run helper's settings as they are changed, and a reload reads them back", async ({ page, browserName }) => {
    // The fixture keeps one settings file, which two browsers changing it at once would race on; the page is plain form controls.
    test.skip(browserName !== "chromium", "one browser changes the fixture's shared settings file");
    await guard(page);
    await page.goto("/");
    await page.getByRole("navigation", { name: "main" }).getByRole("link", { name: "Settings" }).click();
    await expect(page).toHaveURL(/\?page=settings$/u);
    const helper = page.getByRole("region", { name: "run helper" });
    const resume = helper.getByRole("checkbox", { name: /^resume stopped runs/u });
    const model = helper.getByRole("combobox", { name: "helper's model" });
    await expect(resume).toBeChecked();
    await expect(model).toHaveValue("claude-code-cli|claude-opus-5-5");
    expect(await accessibilityAudit(page)).toEqual([]);
    await resume.uncheck();
    await expect(page.getByRole("status")).toHaveText("saved");
    await model.selectOption("codex-cli|gpt-6.1-sol");
    await expect(model).toHaveValue("codex-cli|gpt-6.1-sol");
    await page.reload();
    await expect(resume).not.toBeChecked();
    await expect(model).toHaveValue("codex-cli|gpt-6.1-sol");
    // Put back, for a later run against the same fixture.
    await resume.check();
    await model.selectOption("claude-code-cli|claude-opus-5-5");
    await expect(page.getByRole("status")).toHaveText("saved");
    await expect(model).toHaveValue("claude-code-cli|claude-opus-5-5");
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
  });

  for (const width of [1100, 800]) {
    test(`no control is covered at ${width}px, and the details panel is a drawer there`, async ({ page, request }, testInfo) => {
      const runId = await createRun(request, "audit");
      await page.setViewportSize({ width, height: 900 });
      for (const view of ["summary", "issues", "how-it-ran", "activity"]) {
        await open(page, runId, view);
        await page.waitForLoadState("networkidle");
        expect(await coveredControls(page), `${view} at ${width}px`).toEqual([]);
      }
      await page.goto("/?page=new-run");
      await expect(page.getByRole("heading", { level: 1, name: "New audit" })).toBeVisible();
      expect(await coveredControls(page), `new run at ${width}px`).toEqual([]);
      await open(page, runId, "issues");
      await page.locator(".issue-row__title").first().click();
      const drawer = page.getByRole("dialog", { name: /^details · issue /u });
      await expect(drawer).toHaveAttribute("aria-modal", "true");
      await expect(drawer.getByRole("button", { name: "close details" })).toBeFocused();
      await shot(page, testInfo, `navigation-04-drawer-${width}`);
      await page.keyboard.press("Escape");
      await expect(drawer).toHaveCount(0);
    });
  }
});

test("restores the runs list position after visiting a shorter page", async ({ page, request }) => {
  const id = await createRun(request, "audit");
  const runs = await (await request.get("/runs")).json() as { runId: string }[];
  const item = runs.find((row) => row.runId === id);
  if (!item) throw new Error("Missing fixture run");
  await page.route("**/runs", (route) => route.fulfill({ json: Array.from({ length: 100 }, (_, i) =>
    i === 75 ? item : { ...item, runId: "run-fixture-" + String(i) }) }));
  await guard(page);
  await page.goto("/");
  const target = page.getByRole("link", { name: "open run " + id });
  await target.evaluate((element) => element.scrollIntoView({ block: "center" }));
  await expect(target).toBeInViewport();
  const top = await page.evaluate(() => window.scrollY);
  expect(top).toBeGreaterThan(1000);
  await target.click();
  await expect(page.getByRole("navigation", { name: "run views" })).toBeVisible();
  await page.goBack();
  await expect(target).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(top);
  await expect(target).toBeInViewport();
});
