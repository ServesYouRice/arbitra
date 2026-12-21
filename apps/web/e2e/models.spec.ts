import { expect, test, type Page } from "@playwright/test";
import { accessibilityAudit, guard } from "./support.js";

/**
 * The models the CLIs on this computer list, in a real browser: a model newer than arbitra's own list is offered on New
 * run and in Settings, and one described at length neither widens a phone's page nor hides its focus.
 */
const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const LONG = "For the hardest long-running work across a whole repository, with the largest window and the slowest, most careful answers of the line";
const cli = (transport: string, name: string, models: readonly object[]) => ({ transport, name, state: "ready", version: "2.1.354", note: "signed in", fix: null, path: `/usr/bin/${transport}`, models });
const ENVIRONMENT = { build: "test", apiKeys: {}, clis: [
  cli("claude-code-cli", "Claude Code", [{ id: "claude-opus-5-6", name: "Opus 5.6", description: "For complex work", efforts: EFFORTS }, { id: "claude-opus-6", name: "Opus 6", description: LONG, efforts: EFFORTS }]),
  cli("codex-cli", "Codex", [{ id: "gpt-6.3-astra", name: "GPT-6.3-Astra", efforts: EFFORTS }, { id: "gpt-6.1-sol", name: "GPT-6.1-Sol", efforts: EFFORTS }])] };

const overflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
test.beforeEach(async ({ page }) => {
  await guard(page);
  await page.route("**/diagnostics/environment*", (route) => route.fulfill({ json: ENVIRONMENT }));
});

test("New run offers a model only the CLI knows, and fits a phone when its words are long", async ({ page }) => {
  await page.goto("/?page=new-run&from=template:subscription-audit");
  await expect(page.getByRole("table", { name: "CLIs on this computer" })).toContainText("offers GPT-6.3 Astra, GPT-6.1 Sol");
  const finder = page.getByLabel("model: finder 1");
  const effort = page.getByLabel("effort: finder 1");
  // The longest option does not push the effort off the model's line.
  expect((await effort.boundingBox())?.y).toBe((await finder.boundingBox())?.y);
  await finder.selectOption({ label: `Opus 6 (${LONG}, not measured)` });
  await expect(effort).toHaveValue("xhigh");
  await page.getByLabel("model: write the plan").selectOption({ label: `Opus 6 (${LONG}, not measured)` });
  await page.getByLabel("model: finder 2").selectOption({ label: "GPT-6.3 Astra (most capable, heaviest on usage)" });
  await expect(page.locator(".lineup-card").filter({ has: page.getByRole("radio", { name: "Deep" }) })).toContainText("GPT-6.3 Astra · xhigh");
  expect(await accessibilityAudit(page)).toEqual([]);
  for (const width of [800, 390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    expect(await overflow(page), `new run at ${width}px`).toBe(0);
  }
  await finder.focus();
  const ring = await finder.evaluate((element) => { const style = getComputedStyle(element); const holder = element.closest(".clips-select"); const room = holder === null ? 0 : element.getBoundingClientRect().left - holder.getBoundingClientRect().left; return { style: style.outlineStyle, held: room >= Number.parseFloat(style.outlineWidth) + Number.parseFloat(style.outlineOffset) }; });
  expect(ring).toEqual({ style: "solid", held: true });
});

test("Settings offers it to the run helper, and fits a phone", async ({ page }) => {
  // The page's own settings: the fixture's are shared by the specs that run beside this one.
  let helper = { autoResume: true, model: { transport: "claude-code-cli", modelId: "claude-opus-5-5" } };
  await page.route("**/settings", (route) => {
    if (route.request().method() === "PUT") helper = { ...helper, ...(route.request().postDataJSON() as { helper: Partial<typeof helper> }).helper };
    return route.fulfill({ json: { helper } });
  });
  await page.goto("/?page=settings");
  await page.getByLabel("helper's model").selectOption({ label: `Opus 6 · ${LONG}` });
  await expect(page.getByText("saved", { exact: true })).toBeVisible();
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    expect(await overflow(page), `settings at ${width}px`).toBe(0);
  }
  expect(helper.model).toEqual({ transport: "claude-code-cli", modelId: "claude-opus-6" });
});
