import { expect, test } from "@playwright/test";
import { createRun, open } from "./support.js";

test("the app opens directly but cannot be framed from another port", async ({ page, baseURL }) => {
  const app = new URL("/", baseURL);
  const other = new URL(app);
  other.port = String(Number(app.port) + 1);
  const policyErrors: string[] = [];
  page.on("console", (message) => {
    if (/content security policy|frame-ancestors/iu.test(message.text())) policyErrors.push(message.text());
  });
  const direct = await page.goto(app.href);
  expect(direct?.status()).toBe(200);
  expect(direct?.headers()["content-security-policy"]).toBe("frame-ancestors 'none'");
  await expect(page.getByRole("main")).toBeVisible();
  expect(policyErrors).toEqual([]);

  await page.route(other.href, (route) => route.fulfill({ contentType: "text/html", body: '<iframe src="' + app.href + '"></iframe>' }));
  expect(direct?.headers()["x-frame-options"]).toBe("DENY");
  // Chromium can block a framed document before exposing a response to Playwright.
  const framed = page.waitForRequest((request) => request.url() === app.href && request.isNavigationRequest());
  await page.goto(other.href);
  const attempt = await framed;
  expect(attempt.frame()).not.toBe(page.mainFrame());
  const response = await attempt.response();
  if (response === null) expect(attempt.failure()?.errorText).toMatch(/BLOCKED|ABORTED|cancelled/iu);
  else expect(response.headers()["x-frame-options"]).toBe("DENY");
  await expect(page.frameLocator("iframe").getByRole("main")).toHaveCount(0);
});

for (const tab of ["issues", "plan"]) {
  test("a failed listing can be retried on " + tab, async ({ page, request }) => {
    const id = await createRun(request, "audit");
    const path = "**/runs/" + id + "/artifacts";
    await page.route(path, (route) => route.fulfill({ status: 503, json: { message: "listing unavailable" } }));
    await open(page, id, tab);
    await expect(page.getByText("The run’s records could not be read.")).toBeVisible();
    await expect(page.getByText(/recorded no issues|wrote no plan/u)).toHaveCount(0);
    await page.unroute(path);
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    const records = tab === "issues" ? page.getByRole("tablist", { name: "verdict" }) : page.locator(".plan-task").first();
    await expect(records).toBeVisible();
  });
}

test("the run page recovers from a lost event connection without reloading", async ({ page, request }) => {
  const id = await createRun(request, "audit");
  let connections = 0;
  await page.route("**/runs/" + id + "/events", (route) => {
    connections++;
    return connections === 1 ? route.abort("failed") : route.continue();
  });
  await open(page, id, "summary");
  await expect(page.getByText(/Reconnecting automatically/u)).toBeVisible();
  await expect.poll(() => connections).toBeGreaterThan(1);
  await expect(page.getByText(/Reconnecting automatically/u)).toHaveCount(0);
  await expect(page.getByRole("region", { name: /^Issues · /u })).toBeVisible();
});

test("the summary waits for confirmation after the displayed recipient changes", async ({ page, request }) => {
  const id = await createRun(request, "audit");
  const path = "**/settings";
  await page.route(path, (route) => route.fulfill({ json: { helper: {
    autoResume: true, model: { transport: "codex-cli", modelId: "gpt-6.2-sol" },
  } } }));
  await open(page, id, "summary");
  const panel = page.getByRole("region", { name: "Worry about first" });
  await expect(panel).toContainText("through Codex");
  await page.unroute(path);
  const write = panel.getByRole("button", { name: "Write two sentences for each" });
  const reply = page.waitForResponse((response) => response.url().endsWith("/short-summary") && response.request().method() === "POST");
  await write.click();
  expect((await reply).status()).toBe(409);
  await expect(panel).toContainText("The helper model changed");
  await expect(panel).toContainText("through Claude Code");
  await expect(panel.locator("[data-sentences]")).toHaveCount(0);
  await write.click();
  await expect(panel.locator("[data-sentences]")).toHaveCount(3);
});

for (const tab of ["plan", "results"]) {
  test("a failed results read and recovery on " + tab, async ({ page, request }) => {
    const id = await createRun(request, "audit");
    const path = "**/handoff/runs/" + id + "/results";
    const fail = async (): Promise<void> => {
      await page.route(path, (route) => route.fulfill({ status: 503, json: { message: "temporarily unavailable" } }));
    };
    await fail();
    await open(page, id, tab);
    const alert = page.getByRole("alert").filter({ hasText: "The results could not be read" });
    await expect(alert).toContainText("Progress is unknown");
    const again = page.getByRole("button", { name: "Read results again" });
    await page.unroute(path);
    await again.click();
    await expect(again).toBeEnabled();
    await expect(alert).toHaveCount(0);
    await fail();
    await again.click();
    await expect(alert).toContainText("last successful read");
    await expect(tab === "results" ? page.getByText("Not carried out yet") : page.locator(".plan-task").first()).toBeVisible();
  });
}

test("rejected fixes stay visible without adding to completed work", async ({ page, request }) => {
  const id = await createRun(request, "audit");
  await page.route("**/handoff/runs/" + id + "/results", (route) => route.fulfill({ json: { results: {
    relative: "plan", modifiedAt: new Date().toISOString(), issues: [
      { issue: "C-99", title: "Rejected fix", task: "TASK-999", result: "fixed", counted: false },
    ], foundWhileFixing: [], summary: { issues: 1, reported: 0, results: {}, provenByFailingTest: 0,
      notProvenByTest: 0, checkedEndToEnd: 0, foundWhileFixing: { reported: 0 } },
  } } }));
  await open(page, id, "results");
  await page.getByRole("button", { name: "Review invalid result" }).click();
  await expect(page.getByText("Not counted by the server.")).toBeVisible();
  await expect(page.getByText(/C-99/u)).toBeVisible();
  await expect(page.getByRole("region", { name: /^Fixed ·/u })).toHaveCount(0);
});

test("completion beats retained progress when the last refresh fails", async ({ page, request }) => {
  const runId = await createRun(request, "audit");
  const path = "/runs/" + runId + "/progress";
  const progress = await (await request.get(path)).json() as { stages: { nodeId: string }[] };
  const first = progress.stages[0];
  if (first === undefined) throw new Error("Missing fixture stage");
  const at = new Date().toISOString();
  let completed = false;
  let failedReads = 0;
  await page.route("**" + path, (route) => {
    if (!completed) return route.fulfill({ json: { ...progress, readAt: at, stages: [{ ...first, status: "running", runningSince: at }, ...progress.stages.slice(1)] } });
    failedReads++;
    return route.fulfill({ status: 503, json: { message: "progress unavailable" } });
  });
  let release = (): void => {};
  const ready = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/runs/" + runId + "/events", async (route) => {
    await ready;
    const event = { runId, t: "node_completed", nodeId: first.nodeId, at: new Date().toISOString() };
    await route.fulfill({ contentType: "text/event-stream", body: "data: " + JSON.stringify(event) + "\n\n" });
  });
  await open(page, runId, "how-it-ran");
  const stage = page.getByRole("group", { name: "stages" }).locator(".stage").first();
  await expect(stage).toHaveAttribute("data-status", "running");
  completed = true;
  release();
  await expect.poll(() => failedReads).toBeGreaterThan(0);
  await expect(stage).toHaveAttribute("data-status", "done");
});

test("How it ran keeps records and retries failed settings", async ({ page, request }) => {
  const runId = await createRun(request, "audit");
  const path = "**/runs/" + runId + "/overview";
  await page.route(path, (route) => route.fulfill({ status: 503, json: { message: "overview unavailable" } }));
  await open(page, runId, "how-it-ran");
  await expect(page.getByText("The run's settings could not be read.")).toBeVisible();
  await expect(page.getByText("reading the run's settings")).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Activity", exact: true })).toBeVisible();
  await expect(page.getByText("Read the report to send")).toBeVisible();
  await expect(page.getByRole("group", { name: "stages" })).toBeVisible();
  await page.unroute(path);
  await page.getByRole("button", { name: "Retry settings" }).click();
  await expect(page.getByRole("heading", { name: "What it read and how" })).toBeVisible();
  await expect(page.getByText("The run's settings could not be read.")).toHaveCount(0);
});

test("the runs list waits for a slow recovery before polling again", async ({ page, request }) => {
  const runId = await createRun(request, "audit");
  const items = await (await request.get("/runs")).json() as { runId: string }[];
  const item = items.find((row) => row.runId === runId);
  if (item === undefined) throw new Error("Missing fixture run");
  await page.clock.install();
  let calls = 0;
  let release = (): void => {};
  const recovered = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/runs", async (route) => {
    calls++;
    if (calls === 1) return route.fulfill({ json: [{ ...item, state: "DISCOVERY_RUNNING", live: true }] });
    if (calls === 2) return route.fulfill({ status: 503, json: { message: "offline" } });
    await recovered;
    return route.fulfill({ json: [item] });
  });
  await page.goto("/");
  const table = page.getByRole("table", { name: "runs" });
  await expect(table).toContainText("running");
  await page.clock.fastForward(4500);
  await expect(page.getByRole("alert")).toContainText("offline");
  await page.clock.fastForward(4500);
  await expect.poll(() => calls).toBe(3);
  await page.clock.fastForward(10000);
  await expect(page.getByRole("alert")).toContainText("offline");
  expect(calls).toBe(3);
  release();
  await expect(table).toContainText("done");
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("the problem report keeps a single request and an edited draft", async ({ page, request }) => {
  const id = await createRun(request, "audit");
  let release = (): void => {};
  const wait = new Promise<void>((resolve) => { release = resolve; });
  let calls = 0;
  await page.route("**/diagnostics/runs/" + id + "/summary", async (route) => {
    calls++;
    await wait;
    await route.fulfill({ contentType: "text/plain", body: "Original text" });
  });
  await open(page, id, "summary");
  const button = page.getByRole("button", { name: "Report a problem" });
  await button.click();
  await expect.poll(() => calls).toBe(1);
  await button.click();
  await button.click();
  await expect(page.getByRole("button", { name: "Copy the text" })).toHaveCount(0);
  release();
  const draft = page.getByRole("textbox", { name: "report text" });
  await draft.fill("Keep my changes");
  await button.click();
  await button.click();
  await expect(draft).toHaveValue("Keep my changes");
  expect(calls).toBe(1);
});
