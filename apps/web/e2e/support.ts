import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type APIRequestContext, type Page, type TestInfo } from "@playwright/test";

/**
 * Screenshots are retained evidence: docs/qa/p10/<browser>/<scenario>.jpg. ARBITRA_QA_DIRECTORY puts them elsewhere
 * (the full check in .claude/hooks/check.sh does, so that a pass leaves the tracked evidence as it was).
 */
// An empty value counts as unset, so it never sends them to the current folder.
export const QA_ROOT = process.env["ARBITRA_QA_DIRECTORY"] || resolve(dirname(fileURLToPath(import.meta.url)), "../../../docs/qa");
export const QA_DIRECTORY = resolve(QA_ROOT, "p10");

export async function createRun(request: APIRequestContext, scenario: string): Promise<string> {
  const response = await request.post(`/__fixture/runs/${scenario}`);
  expect(response.ok(), await response.text()).toBe(true);
  return ((await response.json()) as { runId: string }).runId;
}

/** Open a run's page on one place (`summary`, `issues`, `plan`, `results`, `how-it-ran`, `requirements`, `execution`, or the records `activity`, `evaluation`). */
export async function open(page: Page, runId: string, view: string): Promise<void> {
  await guard(page);
  await page.goto(view === "summary" ? `/?run=${encodeURIComponent(runId)}` : `/?run=${encodeURIComponent(runId)}&view=${view}`);
  await expect(page.getByRole("navigation", { name: "run views" })).toBeVisible();
}

/** Open one of the run's records, one click down from How it ran, as a person reaches them. */
export async function openRecord(page: Page, label: "Activity" | "Evaluation"): Promise<void> {
  await viewTab(page, "How it ran").click();
  await page.getByRole("region", { name: "Records" }).getByRole("link", { name: label, exact: true }).click();
  await expect(page.getByRole("navigation", { name: "records" }).getByRole("link", { name: label, exact: true })).toHaveAttribute("aria-current", "page");
}

/**
 * Model text in these runs tries to set a global and open dialogs; both must stay inert. A leave prompt is accepted
 * only during `reloadAllowingLeavePrompt`; every other dialog is recorded for `expectInert` and dismissed.
 */
export async function guard(page: Page): Promise<void> {
  if (dialogs.has(page)) return;
  const seen: string[] = []; dialogs.set(page, seen); leaves.set(page, 0);
  page.on("dialog", (dialog) => {
    if (dialog.type() === "beforeunload") {
      leaves.set(page, (leaves.get(page) ?? 0) + 1);
      if (allowedLeave.delete(page)) { void dialog.accept(); return; }
    }
    seen.push(dialog.message()); void dialog.dismiss();
  });
  await page.addInitScript(() => { (window as unknown as { __arbitraInjected?: unknown }).__arbitraInjected = undefined; });
}

/** How many times the browser asked before the page was left (see `guard`). */
const leaves = new WeakMap<Page, number>();
export function leavePrompts(page: Page): number { return leaves.get(page) ?? 0; }

/** Allow at most one leave prompt during this reload; the permission ends even if the reload fails or asks nothing. */
const allowedLeave = new WeakSet<Page>();
export async function reloadAllowingLeavePrompt(page: Page): Promise<void> {
  await guard(page);
  allowedLeave.add(page);
  try { await page.reload(); }
  finally { allowedLeave.delete(page); }
}

/** Probe the app's leave guard without relying on whether the browser chooses to show a native prompt. */
export const beforeUnloadBlocked = (page: Page): Promise<boolean> => page.evaluate(() => { const event = new Event("beforeunload", { cancelable: true }); window.dispatchEvent(event); return event.defaultPrevented; });

export async function shot(page: Page, testInfo: TestInfo, name: string): Promise<void> {
  const directory = resolve(QA_DIRECTORY, testInfo.project.name);
  mkdirSync(directory, { recursive: true });
  await page.screenshot({ path: resolve(directory, `${name}.jpg`), type: "jpeg", quality: 80 });
}

/** Untrusted text rendered as text: no injected element, handler or script ran. */
const dialogs = new WeakMap<Page, string[]>();
export async function expectInert(page: Page): Promise<void> {
  expect(dialogs.get(page) ?? []).toEqual([]);
  expect(await page.evaluate(() => (window as unknown as { __arbitraInjected?: unknown }).__arbitraInjected)).toBeUndefined();
  expect(await page.locator("img[src='x'], script:not([src])").count()).toBe(0);
}

export function viewTab(page: Page, label: string) {
  return page.getByRole("navigation", { name: "run views" }).getByRole("link", { name: label, exact: true });
}

/** The run's state chip in the page header: the state in words; the recorded code is in How it ran's details. */
export function stateChip(page: Page) {
  return page.locator(".run-header__title .chip");
}

/**
 * Every visible control whose centre another element covers. Found by browser QA: a fixed
 * panel the width of the old inspector column sat invisibly over the form beside it and
 * swallowed its clicks.
 */
export async function coveredControls(page: Page): Promise<readonly string[]> {
  return page.evaluate(() => {
    const covered: string[] = [];
    for (const element of document.querySelectorAll("a[href], button, input, select, textarea, summary")) {
      const box = element.getBoundingClientRect();
      if (box.width === 0 || box.height === 0 || box.bottom < 0 || box.top > innerHeight || box.right < 0 || box.left > innerWidth) continue;
      const x = Math.min(Math.max(box.left + box.width / 2, 0), innerWidth - 1);
      const y = Math.min(Math.max(box.top + box.height / 2, 0), innerHeight - 1);
      const top = document.elementFromPoint(x, y);
      if (top !== null && top !== element && !element.contains(top) && !top.contains(element)) covered.push(`${element.tagName.toLowerCase()} "${(element.textContent ?? element.getAttribute("aria-label") ?? "").trim().slice(0, 40)}" under ${top.tagName.toLowerCase()}.${String(top.className).split(" ").join(".")}`);
    }
    return covered;
  });
}

/**
 * A dependency-free accessibility audit of the rendered page: every interactive control has
 * an accessible name, form controls are labelled, images have alt text, IDs are unique,
 * aria-labelledby/aria-controls references resolve, and the page has landmarks and headings.
 */
export async function accessibilityAudit(page: Page): Promise<readonly string[]> {
  return page.evaluate(() => {
    const problems: string[] = [];
    const visible = (element: Element): boolean => { const box = (element as HTMLElement).getBoundingClientRect(); const style = getComputedStyle(element); return box.width > 0 && box.height > 0 && style.visibility !== "hidden" && style.display !== "none"; };
    const name = (element: Element): string => {
      const labelledBy = element.getAttribute("aria-labelledby");
      if (labelledBy !== null) return labelledBy.split(/\s+/u).map((id) => document.getElementById(id)?.textContent ?? "").join(" ").trim();
      const aria = element.getAttribute("aria-label"); if (aria !== null) return aria.trim();
      const id = element.getAttribute("id");
      const explicit = id === null ? null : document.querySelector(`label[for="${CSS.escape(id)}"]`);
      const wrapping = element.closest("label");
      if (element instanceof HTMLInputElement || element instanceof HTMLSelectElement || element instanceof HTMLTextAreaElement) return (explicit?.textContent ?? wrapping?.textContent ?? element.getAttribute("title") ?? "").trim();
      return (element.textContent ?? element.getAttribute("title") ?? "").trim();
    };
    for (const element of document.querySelectorAll("button, a[href], input:not([type=hidden]), select, textarea, [role=button], summary")) {
      if (!visible(element)) continue;
      if (name(element) === "") problems.push(`unnamed ${element.tagName.toLowerCase()} ${element.outerHTML.slice(0, 120)}`);
    }
    for (const image of document.querySelectorAll("img")) if (!image.hasAttribute("alt")) problems.push(`image without alt ${image.outerHTML.slice(0, 120)}`);
    const ids = [...document.querySelectorAll("[id]")].map((element) => element.id);
    for (const id of new Set(ids.filter((value, index) => ids.indexOf(value) !== index))) problems.push(`duplicate id ${id}`);
    for (const element of document.querySelectorAll("[aria-labelledby], [aria-controls], [aria-describedby]")) {
      for (const attribute of ["aria-labelledby", "aria-controls", "aria-describedby"]) {
        for (const id of (element.getAttribute(attribute) ?? "").split(/\s+/u).filter(Boolean)) if (document.getElementById(id) === null) problems.push(`${attribute} references missing #${id}`);
      }
    }
    if (document.querySelector("main") === null) problems.push("no main landmark");
    if (document.querySelector("h1, h2") === null) problems.push("no heading");
    if (document.documentElement.getAttribute("lang") === null) problems.push("no document language");
    return problems;
  });
}

/**
 * Checks WCAG 2.1 contrast ratios of rendered text elements against their effective opaque background colour.
 * Normal text must meet 4.5:1; large text (>= 24px or >= 18.66px bold) must meet 3.0:1. Disabled controls are skipped.
 */
export async function contrastAudit(page: Page): Promise<readonly string[]> {
  return page.evaluate(() => {
    const parseColor = (value: string): readonly [number, number, number, number] | null => {
      const match = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+))?\s*\)/u.exec(value);
      if (match === null) return null;
      return [Number(match[1]), Number(match[2]), Number(match[3]), match[4] === undefined ? 1 : Number(match[4])];
    };
    const luminance = (r: number, g: number, b: number): number => {
      const lin = (c: number): number => { const s = c / 255; return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
      return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
    };
    const backgroundOf = (element: Element): readonly [number, number, number] => {
      let current: Element | null = element;
      while (current !== null) {
        const parsed = parseColor(getComputedStyle(current).backgroundColor);
        if (parsed !== null && parsed[3] > 0.99) return [parsed[0], parsed[1], parsed[2]];
        current = current.parentElement;
      }
      const body = parseColor(getComputedStyle(document.body).backgroundColor);
      return body === null ? [255, 255, 255] : [body[0], body[1], body[2]];
    };
    const hasOwnText = (element: Element): boolean => [...element.childNodes].some((node) => node.nodeType === Node.TEXT_NODE && (node.textContent ?? "").trim() !== "");
    const failures: string[] = [];
    for (const element of document.querySelectorAll("h1, h2, h3, h4, p, a, button, label, dt, dd, th, td, li, summary, span")) {
      if (!hasOwnText(element)) continue;
      if (element.closest(".visually-hidden, [hidden]")) continue;
      if ((element instanceof HTMLButtonElement || element instanceof HTMLInputElement || element instanceof HTMLSelectElement) && element.disabled) continue;
      if (element.getAttribute("aria-disabled") === "true") continue;
      const box = (element as HTMLElement).getBoundingClientRect();
      const style = getComputedStyle(element);
      if (box.width === 0 || box.height === 0 || style.visibility === "hidden" || style.display === "none" || Number.parseFloat(style.opacity) === 0) continue;
      const fg = parseColor(style.color);
      if (fg === null) continue;
      const bg = backgroundOf(element);
      const l1 = luminance(fg[0], fg[1], fg[2]);
      const l2 = luminance(bg[0], bg[1], bg[2]);
      const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      const size = Number.parseFloat(style.fontSize);
      const weight = Number.parseInt(style.fontWeight, 10) || 400;
      const threshold = size >= 24 || (size >= 18.66 && weight >= 700) ? 3.0 : 4.5;
      if (ratio < threshold) {
        failures.push(`${element.tagName.toLowerCase()}.${String(element.className).trim().split(/\s+/u).join(".")} "${(element.textContent ?? "").trim().slice(0, 32)}" ${ratio.toFixed(2)}:1 < ${threshold}:1 (${style.color} on rgb(${bg.join(", ")}))`);
      }
    }
    return failures;
  });
}
