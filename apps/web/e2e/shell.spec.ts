import { expect, test, type Locator, type Page } from "@playwright/test";
import { accessibilityAudit, guard } from "./support.js";

/**
 * The frame every page shares, as the built app and the real server give it: the icon mark as the favicon, IBM Plex
 * from the app's own files, this browser's theme, and New run's section style kept to New run.
 */
test.describe("the shell", () => {
  test("the favicon and the fonts are the app's own files, sent with their types, and nothing is asked of another address", async ({ page, request }) => {
    const asked: string[] = [];
    page.on("request", (sent) => { asked.push(sent.url()); });
    await guard(page);
    await page.goto("/?page=settings");
    await expect(page.getByRole("region", { name: "appearance" })).toBeVisible();
    const icon = await page.locator('link[rel="icon"]').getAttribute("href");
    expect(icon).toMatch(/^\/assets\/mark-triangle-icon-[\w-]+\.svg$/u);
    const sent = await request.get(icon ?? "");
    expect(sent.ok()).toBe(true);
    expect(sent.headers()["content-type"]).toBe("image/svg+xml");
    // Each face the pages use loads from the bundled files, whatever this computer has installed.
    const faces = await page.evaluate(async () => {
      const wanted = ["400 13px 'IBM Plex Mono'", "500 13px 'IBM Plex Mono'", "600 13px 'IBM Plex Mono'", "400 16px 'IBM Plex Sans'", "600 16px 'IBM Plex Sans'"];
      return (await Promise.all(wanted.map(async (font) => await document.fonts.load(font)))).flat().map((face) => `${face.family.replaceAll('"', "")} ${face.weight} ${face.status}`);
    });
    expect(faces).toEqual(["IBM Plex Mono 400 loaded", "IBM Plex Mono 500 loaded", "IBM Plex Mono 600 loaded", "IBM Plex Sans 400 loaded", "IBM Plex Sans 600 loaded"]);
    const fonts = asked.filter((url) => /\.woff2?$/u.test(new URL(url).pathname));
    expect(fonts.length).toBeGreaterThan(0);
    for (const url of fonts) {
      expect(new URL(url).pathname).toMatch(/^\/assets\/ibm-plex-(?:mono|sans)-latin-[456]00-normal-[\w-]+\.woff2$/u);
      expect((await request.get(url)).headers()["content-type"]).toBe("font/woff2");
    }
    const origin = new URL(page.url()).origin;
    expect(asked.filter((url) => url.startsWith("http") && new URL(url).origin !== origin)).toEqual([]);
  });

  test("the theme chosen on Settings shows at once, outlasts a reload and reaches another tab; the system's follows the computer", async ({ page, context }) => {
    await guard(page);
    await page.emulateMedia({ colorScheme: "light" });
    await page.goto("/?page=settings");
    const appearance = page.getByRole("region", { name: "appearance" });
    const system = appearance.getByRole("radio", { name: /^system/u });
    await expect(system).toBeChecked();
    const body = page.locator("body");
    const light = await groundOf(page);
    await page.emulateMedia({ colorScheme: "dark" });
    await expect.poll(() => groundOf(page)).not.toBe(light);
    const dark = await groundOf(page);
    // A choice holds against the computer's setting.
    await appearance.getByRole("radio", { name: "light", exact: true }).check();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    await expect(body).toHaveCSS("background-color", light);
    await appearance.getByRole("radio", { name: "dark", exact: true }).check();
    await page.emulateMedia({ colorScheme: "light" });
    await expect(body).toHaveCSS("background-color", dark);
    // It outlasts a reload,
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await expect(appearance.getByRole("radio", { name: "dark", exact: true })).toBeChecked();
    await expect(body).toHaveCSS("background-color", dark);
    expect(await accessibilityAudit(page)).toEqual([]);
    // and reaches another tab of this browser, which goes back to the computer's setting with it.
    const other = await context.newPage();
    await other.emulateMedia({ colorScheme: "light" });
    await other.goto("/");
    await expect(other.locator("html")).toHaveAttribute("data-theme", "dark");
    await expect(other.locator("body")).toHaveCSS("background-color", dark);
    await system.check();
    await expect(page.locator("html")).not.toHaveAttribute("data-theme");
    await expect(other.locator("html")).not.toHaveAttribute("data-theme");
    await expect(other.locator("body")).toHaveCSS("background-color", light);
    await other.close();
  });

  test("New run's section style stays on New run: Settings and Workflows keep their panels' even edges after it", async ({ page }) => {
    await guard(page);
    await page.goto("/?page=new-run");
    const numbered = page.locator(".new-run section.form-section").first();
    await expect(numbered).toBeVisible();
    // The first screen (Just go) is the compact one: its sections have 12px above them, the full form's 32px.
    expect(await edges(numbered)).toMatchObject({ display: "grid", top: "12px" });
    // The same document, with New run's stylesheet loaded, as a person moving between the pages has it.
    const main = page.getByRole("navigation", { name: "main" });
    await main.getByRole("link", { name: "Settings" }).click();
    for (const name of ["run helper", "appearance"]) {
      const panel = page.getByRole("region", { name });
      await expect(panel).toBeVisible();
      const { display, top, start, topColour, startColour } = await edges(panel);
      expect({ name, display, top, topColour }).toEqual({ name, display: "grid", top: start, topColour: startColour });
    }
    await main.getByRole("link", { name: "Workflows" }).click();
    const against = page.getByRole("region", { name: "check against" });
    await expect(against).toBeVisible();
    const { display, top, start, topColour, startColour } = await edges(against);
    expect({ display, top, topColour }).toEqual({ display: "grid", top: start, topColour: startColour });
    // Settings, with its new panel, still fits a phone.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/?page=settings");
    await expect(page.getByRole("region", { name: "appearance" })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
  });
});

async function groundOf(page: Page): Promise<string> {
  return await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
}

/** A panel's layout and its top and start edges: the same padding and border colour on both when nothing restyles it. */
async function edges(panel: Locator): Promise<{ readonly display: string; readonly top: string; readonly start: string; readonly topColour: string; readonly startColour: string }> {
  return await panel.evaluate((element) => {
    const style = getComputedStyle(element);
    return { display: style.display, top: style.paddingTop, start: style.paddingLeft, topColour: style.borderTopColor, startColour: style.borderLeftColor };
  });
}
