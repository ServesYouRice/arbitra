import { expect, test } from "@playwright/test";
import { createRun, open } from "./support.js";

test("Feature activity distinguishes a critique from a recorded revision", async ({ page, request }) => {
  const runId = await createRun(request, "feature-blocked");
  const kinds = ["feature-plan-initial-review", "feature-plan-review", "feature-plan-original"];
  await page.route("**/runs/" + runId + "/artifacts", route => route.fulfill({
    json: kinds.map(kind => ({ kind, artifactId: kind, mediaType: "application/json", bytes: 2, redacted: true })),
  }));
  await open(page, runId, "activity");
  const stages = page.getByRole("list", { name: "live run stages" });
  const expand = stages.getByRole("button", { name: /expand Requirements, exploration and planning/u });
  const critic = stages.getByRole("button", { name: /Independent critic/u });
  const revision = stages.getByRole("button", { name: /Plan revision and re-review/u });
  await expand.click();
  await expect(critic).toBeVisible();
  await expect(revision).toHaveCount(0);
  kinds.push("feature-plan-revision");
  await page.reload();
  await expand.click();
  await expect(critic).toBeVisible();
  await expect(revision).toBeVisible();
});
