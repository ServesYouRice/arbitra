import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test, type APIRequestContext, type Locator, type Page, type TestInfo } from "@playwright/test";
import { accessibilityAudit, beforeUnloadBlocked, coveredControls, expectInert, openRecord, QA_ROOT, stateChip, viewTab } from "./support.js";

/**
 * Browser acceptance for operator-authored workflow graphs (completion plan P16).
 *
 * The real control plane validates and versions every graph; the runs are produced by the
 * real orchestrator with credential-free scripted auditors. One server serves every
 * browser project, so graph and configuration names carry the project name.
 */
const QA = resolve(QA_ROOT, "p16");
const UNTRUSTED = `<img src=x onerror="window.__arbitraInjected=1">`;

async function shot(page: Page, testInfo: TestInfo, name: string): Promise<void> {
  const directory = resolve(QA, testInfo.project.name);
  mkdirSync(directory, { recursive: true });
  await page.screenshot({ path: resolve(directory, `${name}.jpg`), type: "jpeg", quality: 80, fullPage: true });
}

async function openEditor(page: Page): Promise<Locator> {
  await page.addInitScript(() => { (window as unknown as { __arbitraInjected?: unknown }).__arbitraInjected = undefined; });
  // The unsaved-changes guard is an in-page dialog; no native dialog may open.
  page.on("dialog", (dialog) => { nativeDialogs.push(dialog.message()); void dialog.dismiss(); });
  // Arrive through the app, so the browser's back button has an in-app step to guard.
  await page.goto("/");
  await page.getByRole("navigation", { name: "main" }).getByRole("link", { name: "Workflows" }).click();
  // The region's name follows the graph ID, which the tests rename.
  const editor = page.getByRole("region", { name: /^workflow graph · editing /u });
  // A preset's template keeps the shipped preset's ID, which the server refuses for a saved graph, so the editor opens
  // it as a copy under an ID of its own: Workflows opens on a graph the server accepts, not on a refusal.
  await expect(editor.getByRole("heading", { name: /^workflow graph · editing audit-three-finders-copy(-\d+)?$/u })).toBeVisible();
  await expect(validation(editor)).toHaveText(/^valid · version [a-f0-9]{64} · configuration not checked/u);
  await expect(editor.getByRole("list", { name: "validation diagnostics" })).toHaveCount(0);
  return editor;
}

const nativeDialogs: string[] = [];
test.afterEach(() => { expect(nativeDialogs.splice(0)).toEqual([]); });
const validation = (editor: Locator): Locator => editor.getByRole("region", { name: "server validation" }).getByRole("status");
const nodeButton = (editor: Locator, kind: string, id: string): Locator => editor.getByRole("list", { name: "graph nodes" }).getByRole("button", { name: new RegExp(`^${kind} node ${id}( · entry)?$`, "u") });

async function typeNodeId(page: Page, input: Locator, id: string): Promise<void> {
  await input.focus();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type(id);
  await expect(input).toHaveValue(id);
}

/** A saved configuration the editor can validate against; the Workflows page lists it when it loads. */
async function createConfiguration(request: APIRequestContext, name: string, workflow: unknown): Promise<void> {
  const response = await request.post("/configurations", { data: { name, config: { schemaVersion: 1, mode: "audit", scope: { kind: "repository" }, auditDepth: "balanced", consensusPolicy: "risk_weighted", maxConsensusRounds: 2,
    verification: {}, models: {}, harness: { mode: "canonical" }, workflow, budgets: {}, security: {}, protocols: {}, promptOverrides: {}, contextPolicies: {} } } });
  expect(response.status()).toBe(200);
}

test.describe("workflow canvas editing", () => {
  test("edit, undo and redo from controls and shortcuts, guarded by unsaved-changes checks", async ({ page }, testInfo) => {
    const editor = await openEditor(page);
    const dirty = editor.locator(".editor-dirty");
    await expect(dirty).toHaveText("no unsaved changes · not saved as a version");
    expect(await beforeUnloadBlocked(page)).toBe(false);
    await editor.getByRole("button", { name: "add human node" }).click();
    await expect(nodeButton(editor, "human", "human")).toBeVisible();
    await expect(dirty).toHaveText("unsaved changes");
    await editor.getByRole("button", { name: "undo" }).click();
    await expect(nodeButton(editor, "human", "human")).toHaveCount(0);
    await expect(dirty).toHaveText("no unsaved changes · not saved as a version");
    await editor.getByRole("button", { name: "redo" }).click();
    await expect(nodeButton(editor, "human", "human")).toBeVisible();
    await page.keyboard.press("ControlOrMeta+z");
    await expect(nodeButton(editor, "human", "human")).toHaveCount(0);
    await page.keyboard.press("ControlOrMeta+Shift+z");
    await expect(nodeButton(editor, "human", "human")).toBeVisible();
    await editor.getByRole("button", { name: "remove edge verification to planner" }).click();
    await expect(editor.getByRole("list", { name: "graph edges" })).not.toContainText("verification → planner");
    await page.keyboard.press("ControlOrMeta+z");
    await expect(editor.getByRole("list", { name: "graph edges" })).toContainText("verification → planner");
    await page.keyboard.press("ControlOrMeta+y");
    await expect(editor.getByRole("list", { name: "graph edges" })).not.toContainText("verification → planner");
    await expect(dirty).toHaveText("unsaved changes");

    // Unsaved changes: the browser asks before unloading, and every in-app exit asks first.
    expect(await beforeUnloadBlocked(page)).toBe(true);
    const main = page.getByRole("navigation", { name: "main" });
    await main.getByRole("link", { name: "Runs" }).click();
    const guard = page.getByRole("alertdialog", { name: "unsaved graph changes" });
    await expect(guard).toBeVisible();
    await expect(guard.getByRole("button", { name: "keep editing" })).toBeFocused();
    await shot(page, testInfo, "editor-01-unsaved-guard");
    await page.keyboard.press("Escape");
    await expect(guard).toHaveCount(0);
    await expect(editor).toBeVisible();
    await expect(page).toHaveURL(/page=workflows/u);
    await main.getByRole("link", { name: "New run" }).click();
    await expect(guard).toBeVisible();
    await guard.getByRole("button", { name: "keep editing" }).click();
    await expect(editor).toBeVisible();
    await expect(nodeButton(editor, "human", "human")).toBeVisible();
    // The browser's own back button is guarded the same way.
    await page.goBack();
    await expect(guard).toBeVisible();
    await guard.getByRole("button", { name: "keep editing" }).click();
    await expect(editor).toBeVisible();
    await shot(page, testInfo, "editor-02-edited");
    await main.getByRole("link", { name: "Runs" }).click();
    await guard.getByRole("button", { name: "discard changes" }).click();
    await expect(page.getByRole("heading", { level: 1, name: "Runs" })).toBeVisible();
    expect(await beforeUnloadBlocked(page)).toBe(false);
  });

  test("the inspector sits beside the canvas above 1180px and stays in view, and under the lists below it", async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const editor = await openEditor(page);
    await nodeButton(editor, "model", "auditor-a").click();
    const canvas = editor.getByTestId("editor-canvas");
    const inspector = editor.getByRole("region", { name: "node inspector · auditor-a" });
    const boxes = async () => { const [left, right] = [await canvas.boundingBox(), await inspector.boundingBox()]; if (left === null || right === null) throw new Error("editor not laid out"); return { canvas: left, inspector: right }; };
    let laid = await boxes();
    expect(laid.inspector.x).toBeGreaterThanOrEqual(laid.canvas.x + laid.canvas.width);
    expect(laid.inspector.y).toBeLessThan(laid.canvas.y + laid.canvas.height);
    expect(await coveredControls(page)).toEqual([]);
    // Editing a node listed far down the page keeps its fields in view.
    await editor.getByRole("list", { name: "graph edges" }).getByRole("button").last().scrollIntoViewIfNeeded();
    await nodeButton(editor, "model", "planner").click();
    await expect(editor.getByRole("region", { name: "node inspector · planner" }).getByLabel("label", { exact: true })).toBeInViewport();
    await shot(page, testInfo, "editor-07-inspector-beside");
    await page.setViewportSize({ width: 1100, height: 800 });
    await nodeButton(editor, "model", "auditor-a").click();
    laid = await boxes();
    expect(laid.inspector.y).toBeGreaterThanOrEqual(laid.canvas.y + laid.canvas.height);
    expect(await coveredControls(page)).toEqual([]);
  });

  test("keyboard-only editing; the server rejects invalid edges, unbounded loops, missing roles and unauthorized changes", async ({ page, request }, testInfo) => {
    const project = testInfo.project.name;
    await createConfiguration(request, `keyboard-${project}`, { checkpoints: { mode: "interactive" } });
    const editor = await openEditor(page);
    // Validation checks model roles and checkpoint policy against the selected configuration.
    await page.getByLabel("check against configuration").selectOption({ label: `keyboard-${project}` });
    await expect(validation(editor)).toContainText("checked against configuration");

    await editor.getByLabel("graph id").focus();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type(`keyboard-${project}`);
    await expect(editor.getByRole("heading", { name: `workflow graph · editing keyboard-${project}` })).toBeVisible();
    await expect(validation(editor)).toContainText("valid · version");

    // Tab order reaches the add-node controls from the graph ID, through the canvas. WebKit on
    // macOS moves focus to buttons only with Option+Tab (the platform's full keyboard access);
    // elsewhere plain Tab reaches every control.
    const next = project === "webkit" && process.platform === "darwin" ? "Alt+Tab" : "Tab";
    let reached = false;
    for (let step = 0; step < 80 && !reached; step += 1) {
      await page.keyboard.press(next);
      reached = await page.evaluate(() => document.activeElement?.getAttribute("aria-label") === "add deterministic node");
    }
    expect(reached).toBe(true);
    for (let step = 0; step < 4; step += 1) await page.keyboard.press(next);
    await expect(editor.getByRole("button", { name: "add human node" })).toBeFocused();
    await page.keyboard.press("Enter");
    await editor.getByLabel("node id").focus();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type("signoff");
    await page.keyboard.press("Enter");
    await expect(nodeButton(editor, "human", "signoff")).toBeVisible();
    await editor.getByLabel("checkpoint prompt").focus();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type(`Plan the accepted issues? ${UNTRUSTED}`);
    await editor.getByRole("button", { name: "remove edge verification to planner" }).focus();
    await page.keyboard.press("Enter");
    await typeNodeId(page, editor.getByLabel("connect from"), "verification");
    await typeNodeId(page, editor.getByLabel("connect to"), "signoff");
    await editor.getByRole("button", { name: "connect", exact: true }).focus();
    await page.keyboard.press("Enter");
    await typeNodeId(page, editor.getByLabel("connect from"), "signoff");
    await typeNodeId(page, editor.getByLabel("connect to"), "planner");
    await editor.getByRole("button", { name: "connect", exact: true }).focus();
    await page.keyboard.press("Enter");
    await expect(editor.getByRole("list", { name: "graph edges" })).toContainText("signoff → planner");
    await expect(validation(editor)).toContainText("valid · version");

    // Delete from the node list with the keyboard, then undo it.
    await editor.getByRole("button", { name: "add gate node" }).focus();
    await page.keyboard.press("Enter");
    await nodeButton(editor, "gate", "gate").focus();
    await page.keyboard.press("Delete");
    await expect(nodeButton(editor, "gate", "gate")).toHaveCount(0);
    await page.keyboard.press("ControlOrMeta+z");
    await expect(nodeButton(editor, "gate", "gate")).toBeVisible();
    await nodeButton(editor, "gate", "gate").focus();
    await page.keyboard.press("Enter");
    await page.keyboard.press("Delete");
    await expect(nodeButton(editor, "gate", "gate")).toHaveCount(0);

    // An edge back to the entry is an invalid edge and an unbounded cycle; the save is refused.
    await typeNodeId(page, editor.getByLabel("connect from"), "planner");
    await typeNodeId(page, editor.getByLabel("connect to"), "preflight");
    await editor.getByRole("button", { name: "connect", exact: true }).focus();
    await page.keyboard.press("Enter");
    const diagnostics = editor.getByRole("list", { name: "validation diagnostics" });
    await expect(diagnostics).toContainText("EDGE_INTO_ENTRY");
    await expect(diagnostics).toContainText("UNBOUNDED_CYCLE");
    await shot(page, testInfo, "editor-03-invalid-cycle");
    await page.keyboard.press("ControlOrMeta+s");
    await expect(editor.getByRole("alert")).toHaveText(/^save refused · WORKFLOW_GRAPH_INVALID:.*UNBOUNDED_CYCLE/u);
    await page.keyboard.press("ControlOrMeta+z");
    await expect(diagnostics).toHaveCount(0);

    // A model node whose role the configuration does not bind.
    await editor.getByRole("button", { name: "add model node" }).focus();
    await page.keyboard.press("Enter");
    await typeNodeId(page, editor.getByLabel("connect from"), "preflight");
    await typeNodeId(page, editor.getByLabel("connect to"), "auditor-new");
    await editor.getByRole("button", { name: "connect", exact: true }).focus();
    await page.keyboard.press("Enter");
    await typeNodeId(page, editor.getByLabel("connect from"), "auditor-new");
    await typeNodeId(page, editor.getByLabel("connect to"), "consensus");
    await editor.getByRole("button", { name: "connect", exact: true }).focus();
    await page.keyboard.press("Enter");
    await expect(diagnostics).toContainText("MODEL_ROLE_UNAVAILABLE");
    await page.keyboard.press("ControlOrMeta+s");
    await expect(editor.getByRole("alert")).toHaveText("save refused · WORKFLOW_GRAPH_INVALID:MODEL_ROLE_UNAVAILABLE");
    for (let step = 0; step < 3; step += 1) await page.keyboard.press("ControlOrMeta+z");
    await expect(nodeButton(editor, "model", "auditor-new")).toHaveCount(0);
    await expect(validation(editor)).toContainText("valid · version");
    await expectInert(page);
    expect(await accessibilityAudit(page)).toEqual([]);
    await page.keyboard.press("ControlOrMeta+s");
    await expect(editor.getByRole("status").filter({ hasText: /^saved keyboard-/u })).toHaveText(new RegExp(`^saved keyboard-${project} @ [a-f0-9]{64}$`, "u"));
    await expect(editor.locator(".editor-dirty")).toHaveText(/^no unsaved changes · version [a-f0-9]{64}$/u);
    await shot(page, testInfo, "editor-04-keyboard-saved");

    // Unauthorized control-plane, write and shipped-preset changes are refused by the server itself.
    const templates = (await (await request.get("/workflows")).json() as { templates: { id: string; nodes: { id: string; config?: unknown }[] }[] }).templates;
    const preset = templates.find(({ id }) => id === "audit-three-finders");
    const unchanged = await request.post("/workflows", { data: { graph: preset } });
    expect(unchanged.status()).toBe(422);
    expect(await unchanged.json()).toMatchObject({ message: "WORKFLOW_GRAPH_INVALID:UNAUTHORIZED_CHANGE" });
    const write = await request.post("/workflows/validate", { data: { graph: { ...preset, id: `write-${project}`, nodes: preset?.nodes.map((node) => node.id === "planner" ? { ...node, config: { writeAuthority: "repository" } } : node) } } });
    expect(await write.json()).toMatchObject({ valid: false, privileged: [{ category: "write_authority" }] });
  });

  test("a saved edited graph is the graph that executes and resumes", async ({ page, request }, testInfo) => {
    const project = testInfo.project.name;
    const graphId = `run-${project}`;
    const editor = await openEditor(page);
    await editor.getByLabel("graph id").fill(graphId);
    await editor.getByRole("button", { name: "add human node" }).click();
    await editor.getByLabel("node id").fill("signoff");
    await editor.getByLabel("node id").press("Enter");
    await editor.getByLabel("checkpoint prompt").fill(`Plan the accepted issues? ${UNTRUSTED}`);
    await editor.getByRole("button", { name: "remove edge verification to planner" }).click();
    await editor.getByLabel("connect from").fill("verification");
    await editor.getByLabel("connect to").fill("signoff");
    await editor.getByRole("button", { name: "connect", exact: true }).click();
    await editor.getByLabel("connect from").fill("signoff");
    await editor.getByLabel("connect to").fill("planner");
    await editor.getByRole("button", { name: "connect", exact: true }).click();
    await expect(validation(editor)).toContainText("valid · version");
    await editor.getByRole("button", { name: "save as new version" }).click();
    const reference = JSON.parse(await editor.getByLabel("run configuration reference").innerText()) as { graph: { id: string; version: string } };
    expect(reference.graph.id).toBe(graphId);
    const { version } = reference.graph;
    const record = await (await request.get(`/workflows/${graphId}/versions/${version}`)).json() as { graph: { nodes: { id: string }[] } };
    expect(record.graph.nodes.map(({ id }) => id)).toContain("signoff");

    // The saved version starts its run from the new-run page, with its reference filled in.
    const { repository } = await (await request.post("/__fixture/repositories/audit")).json() as { repository: string };
    await page.getByRole("link", { name: "start an Audit run with this graph" }).click();
    await expect(page.getByLabel("graph", { exact: true })).toHaveValue(`graph:${graphId}:${version}`);
    await expect(page.getByLabel("ask me before", { exact: true })).toHaveValue("interactive");
    await page.getByLabel("project folder").fill(repository);
    await expect(page.getByRole("region", { name: "check result" })).toContainText("Ready to start.");
    await page.getByRole("button", { name: "Start audit" }).click();
    await expect(stateChip(page)).toHaveText("needs you");
    const runId = new URL(page.url()).searchParams.get("run") ?? "";
    expect(runId).toMatch(/^run-/u);
    const banner = page.getByRole("region", { name: "This run is waiting for your decision" });
    await expect(banner).toContainText("checkpoint · signoff");
    await expect(banner).toContainText("Plan the accepted issues? <img src=x");
    await openRecord(page, "Activity");
    const identity = page.getByLabel("executed graph identity");
    await expect(identity).toHaveText(`executes ${graphId} @ ${version} · executed graph matches the saved version`);
    await expect(page.getByRole("list", { name: "live run stages" })).toContainText("◫ human · New human");
    await expectInert(page);
    await shot(page, testInfo, "editor-05-saved-graph-blocked");

    // A later version of the same graph must not change what this run resumes.
    const later = await request.post("/workflows", { data: { graph: { ...record.graph, nodes: record.graph.nodes.map((node) => node.id === "signoff" ? { ...node, label: "Later sign-off" } : node) }, parentVersion: version } });
    expect(later.status()).toBe(200);
    const laterVersion = (await later.json() as { record: { version: string } }).record.version;
    expect(laterVersion).not.toBe(version);

    await banner.getByRole("button", { name: "approve" }).click();
    await expect(banner.getByText("checkpoint signoff · approved")).toBeVisible();
    await banner.getByRole("button", { name: "resume run" }).click();
    await expect(stateChip(page)).toHaveText("done");
    const status = await (await request.get(`/runs/${runId}`)).json() as { state: string; workflowGraph: unknown; workflow: unknown };
    expect(status).toMatchObject({ state: "COMPLETED", workflowGraph: { id: graphId, version, executedVersion: version }, workflow: record.graph });
    // An old link to the graph view lands on the activity tab.
    await page.goto(`/?run=${encodeURIComponent(runId)}&view=graph`);
    await expect(page.getByLabel("executed graph identity")).toHaveText(`executes ${graphId} @ ${version} · executed graph matches the saved version`);
    await expect(page.getByRole("list", { name: "live run stages" })).toContainText("◫ human · New human");
    await viewTab(page, "Issues").click();
    await expect(page.getByRole("region", { name: "issues" }).getByText(/^\d+ issues? · \d+ confirmed · \d+ unsettled · \d+ rejected · \d+ not checked$/u)).toBeVisible();
    await openRecord(page, "Activity");
    await shot(page, testInfo, "editor-06-saved-graph-completed");
  });
});

test("keyboard save commits the focused node ID and its edges", async ({ page, request }, testInfo) => {
  const editor = await openEditor(page);
  const graphId = "keyboard-id-" + testInfo.project.name;
  await editor.getByLabel("graph id").fill(graphId);
  await editor.getByRole("button", { name: "add human node" }).click();
  await editor.getByLabel("checkpoint prompt").fill("Approve this plan?");
  await editor.getByRole("button", { name: "remove edge verification to planner" }).click();
  for (const [from, to] of [["verification", "human"], ["human", "planner"]] as const) {
    await editor.getByLabel("connect from").fill(from);
    await editor.getByLabel("connect to").fill(to);
    await editor.getByRole("button", { name: "connect", exact: true }).click();
  }
  await nodeButton(editor, "human", "human").click();
  const field = editor.getByLabel("node id");
  let saves = 0;
  page.on("request", (req) => { if (req.method() === "POST" && req.url().endsWith("/workflows")) saves++; });
  await field.fill("planner");
  await field.press("ControlOrMeta+s");
  await expect(editor.getByText("node id planner is already used")).toBeVisible();
  expect(saves).toBe(0);
  await field.fill("signoff");
  await field.press("ControlOrMeta+s");
  await expect(editor.locator(".editor-dirty")).toContainText("no unsaved changes · version");
  expect(saves).toBe(1);
  const ref = JSON.parse(await editor.getByLabel("run configuration reference").innerText()) as { graph: { version: string } };
  const saved = await (await request.get(`/workflows/${graphId}/versions/${ref.graph.version}`)).json() as { graph: { edges: unknown[] } };
  expect(saved.graph.edges).toEqual(expect.arrayContaining([expect.objectContaining({ from: "verification", to: "signoff" }), expect.objectContaining({ from: "signoff", to: "planner" })]));
});

test("layout failure leaves edits available and explains recovery", async ({ page }) => {
  const pattern = "**/assets/elk.bundled-*.js";
  await page.route(pattern, (route) => route.abort("failed"));
  const editor = await openEditor(page);
  await expect(editor.getByRole("alert")).toContainText("save your changes before reloading");
  await editor.getByLabel("graph id").fill("edited-offline");
  await expect(editor.getByRole("button", { name: "save as new version" })).toBeEnabled();
  await page.unroute(pattern);
  await editor.getByRole("button", { name: "Retry layout" }).click();
  await expect(editor.getByLabel("graph id")).toHaveValue("edited-offline");
});

test("label editing preserves the current canvas zoom", async ({ page }) => {
  const editor = await openEditor(page);
  const canvas = editor.getByTestId("editor-canvas");
  await nodeButton(editor, "model", "auditor-a").click();
  const viewport = canvas.locator(".react-flow__viewport");
  const finder = canvas.getByTestId("rf__node-auditor-a");
  await expect(finder).toBeVisible();
  await expect(finder).not.toHaveCSS("transform", "matrix(1, 0, 0, 1, 0, 0)");
  const initial = await viewport.evaluate((el) => getComputedStyle(el).transform);
  await canvas.locator(".react-flow__controls-zoomin").click();
  await expect(viewport).not.toHaveCSS("transform", initial);
  const zoom = await viewport.evaluate((el) => getComputedStyle(el).transform);
  await editor.getByLabel("label", { exact: true }).fill("Changed finder");
  await expect(canvas.getByText(/Changed finder/u)).toBeVisible();
  await expect(validation(editor)).toContainText("valid · version");
  expect(await viewport.evaluate((el) => getComputedStyle(el).transform)).toBe(zoom);
});

test("unsaved dialog captures focus and Escape after clicking text and backdrop", async ({ page }) => {
  const editor = await openEditor(page);
  await editor.getByLabel("graph id").fill("draft-graph");
  const runs = page.getByRole("navigation", { name: "main" }).getByRole("link", { name: "Runs" });
  const dialog = page.getByRole("alertdialog");
  for (const target of [dialog.getByRole("heading"), page.locator(".unsaved-backdrop")]) {
    await runs.click();
    await target.click({ position: { x: 2, y: 2 } });
    await page.keyboard.press("Shift+Tab");
    await expect(dialog.getByRole("button", { name: "discard changes" })).toBeFocused({ timeout: 2000 });
    await page.keyboard.press("Tab");
    await expect(dialog.getByRole("button", { name: "keep editing" })).toBeFocused();
    await target.click({ position: { x: 2, y: 2 } });
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0, { timeout: 2000 });
    await expect(editor.getByLabel("graph id")).toHaveValue("draft-graph");
  }
});

test("unsaved dialog actions are reachable at 320 by 180", async ({ page }) => {
  const editor = await openEditor(page);
  await editor.getByLabel("graph id").fill("draft-graph");
  const runs = page.getByRole("navigation", { name: "main" }).getByRole("link", { name: "Runs" });
  for (const name of ["keep editing", "discard changes"]) {
    await page.setViewportSize({ width: 1100, height: 800 });
    await runs.click();
    const dialog = page.getByRole("alertdialog");
    await expect(dialog).toBeVisible();
    await page.setViewportSize({ width: 320, height: 180 });
    const button = dialog.getByRole("button", { name });
    await button.evaluate((element) => element.scrollIntoView({ block: "nearest" }));
    await expect(button).toBeInViewport({ ratio: 1, timeout: 2000 });
    await button.click();
    await expect(dialog).toHaveCount(0);
  }
});
