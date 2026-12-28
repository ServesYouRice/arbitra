import { expect, test } from "@playwright/test";

test("a failed page download leaves navigation usable and the document can be reloaded", async ({ page, browserName }) => {
  let attempts = 0;
  await page.route("**/SettingsPage-*.js", route => ++attempts === 1 ? route.abort() : route.continue());
  await page.goto("/");
  const nav = page.getByRole("navigation", { name: "main" });
  await nav.getByRole("link", { name: "Settings" }).click();
  await expect(page.getByRole("alert")).toContainText("could not load", { timeout: 5000 });
  await expect(page.getByRole("banner")).toBeVisible();
  await nav.getByRole("link", { name: "Runs" }).click();
  await expect(page.getByRole("main").getByRole("heading", { level: 1 })).toBeVisible();
  await nav.getByRole("link", { name: "Settings" }).click();
  const reload = page.waitForResponse(response => response.request().isNavigationRequest() && response.url() === page.url());
  await page.getByRole("button", { name: "Reload page" }).click();
  expect((await reload).ok()).toBe(true);
  await expect(nav).toBeVisible();
  // WebKit can retain the failed module across reloads without requesting it again.
  const alert = page.getByRole("alert");
  const heading = page.getByRole("heading", { name: "Settings", exact: true });
  await expect(alert.or(heading)).toBeVisible();
  if (browserName === "webkit" && attempts === 1) {
    await expect(alert).toContainText("could not load");
    await nav.getByRole("link", { name: "Runs" }).click();
    await expect(page.getByRole("heading", { name: "Runs", exact: true })).toBeVisible();
  } else {
    await expect(heading).toBeVisible();
  }
});
