import type { OfferedModels } from "./model-catalog.js";
import { counted, tokenWords } from "../../app/words.js";
import type { ReadFile } from "../../api/runs.js";
import { findersOf, isDepthLineup, withDepth, withFinders, type Depth } from "./depth.js";
import { withInstructionsSent, type Draft } from "./draft.js";
import { leftOut } from "./reading.js";
import type { DetectedEnvironment } from "./ThisComputer.js";
import { codexNotice, PLAN_WINDOWS, usage, windowRisk, type PlanWindow } from "./usage.js";
import { resetWords, type UsageWindow, type UsageWindows } from "./windows.js";

/**
 * Just go (WORK-REMAINING, "Less work for the user", item 2): New run chooses everything from this computer and the
 * project, in code, with no model call, and shows each choice and why before Start. Every choice is the full form's
 * own, so changing one opens that form with them filled in.
 *
 * - How thorough, from the project's size and the usage windows: deep's tokens are the only ones measured (usage.ts),
 *   so the choice compares deep with each window whose size was measured (`PLAN_WINDOWS`), taking off what the
 *   vendor's meter says is used now where it is read (Codex's five-hour window). Deep when it fits what is left of
 *   every window; balanced when it would fit an empty window but not what is left now; cheap when it would fill a
 *   whole window by itself, as a run that large may pause even with an empty window. Balanced and cheap are not measured, so
 *   the reason never says either fits: only how far deep does not. These are the tests `pauseWords` warns by.
 * - The lineup: Claude Code and Codex, the measured two finders, when both are signed in. Gemini is never chosen
 *   here: it is only ever added by hand, under Google's terms (README, "Default lineup").
 * - What to read: the check's own defaults (generated files and the tests left out), and the project's instructions
 *   for coding agents sent to the finders as context.
 */

export interface DepthChoice { readonly depth: Depth; readonly reasons: readonly string[] }

const CLAUDE = "claude-code-cli";
const CODEX = "codex-cli";
const ANTIGRAVITY = "antigravity-cli";
const NAMES: readonly string[] = ["Claude Code", "Codex"];

/** What a vendor's meter says now of one measured window, or null when it is not read (Claude Code's never is). */
function meterOf(limit: PlanWindow, windows: UsageWindows | null): UsageWindow | null {
  if (windows === null || limit.vendor !== "Codex" || windows.codex.state !== "read") return null;
  return limit.window === "five-hour" ? windows.codex.fiveHour : windows.codex.week;
}

const percent = (value: number): string => `${Math.round(value)}%`;
const range = (low: number, high: number): string => { const down = Math.floor(low / 5) * 5; const up = Math.ceil(high / 5) * 5; return down === up ? `${down}%` : `${down}–${up}%`; };

/**
 * How thorough a run of this many lines should be, and why, from deep's measured tokens and the usage windows. Null
 * before the project is read.
 */
export function chooseDepth(lines: number | null, windows: UsageWindows | null, now: Date = new Date()): DepthChoice | null {
  if (lines === null || lines <= 0) return null;
  const deep = usage({ depth: "deep", finders: 2, reviewRound: false, critic: false, lines, names: NAMES });
  if (deep.tokens === null) return null;
  const notice = codexNotice(windows, now);
  const facts: string[] = [];
  const whole: string[] = [];
  const pausing: string[] = [];
  const unread: string[] = [];
  for (const limit of PLAN_WINDOWS) {
    const vendor = deep.vendors.find(({ name }) => name === limit.vendor);
    if (vendor === undefined) continue;
    const low = vendor.low / limit.tokens * 100; const high = vendor.high / limit.tokens * 100;
    const held = `${limit.vendor}'s ${limit.window} window (${limit.atLeast ? "at least " : "about "}${tokenWords(limit.tokens)} tokens on ${limit.plan})`;
    // A window held "at least" so much is taken up by no more than the high end; an exact one by about the range.
    const share = `${limit.atLeast ? `up to ${Math.ceil(high / 5) * 5}%` : `about ${range(low, high)}`} of ${held}`;
    const meter = meterOf(limit, windows);
    const plan = limit.vendor === "Codex" && windows?.codex.state === "read" && windows.codex.plan !== null && !/plus/iu.test(windows.codex.plan) ? `; Codex says your plan is ${windows.codex.plan}, which may hold more or less` : "";
    const risk = windowRisk(limit, low, high);
    if (risk !== null) {
      const consequence = risk === "over" ? "more than a whole window, so it pauses whatever is used now" : "it may pause even with an empty window";
      whole.push(`deep would take ${share}: ${consequence}${plan}`);
      continue;
    }
    if (meter !== null && meter.usedPercent + high >= 100) {
      const reset = resetWords(meter.resetsAt, now);
      pausing.push(`deep would take ${share}, and ${percent(meter.usedPercent)} of it is used now${reset === null ? "" : ` (it resets ${reset})`}, so it would likely pause before it ends${plan}`);
      continue;
    }
    if (meter === null) unread.push(limit.vendor);
    if (limit.vendor === "Codex" && meter === null && notice !== null) { facts.push(share + plan); continue; }
    facts.push(`${share}${meter === null ? limit.vendor === "Codex" ? "; Codex's meter was not read, so the window is taken as empty" : `; ${limit.vendor}'s meter is not read` : `, with ${percent(meter.usedPercent)} used now`}${plan}`);
  }
  const tokens = `${notice === null ? "" : notice.text + " "}At deep, ${lines.toLocaleString("en")} lines take ≈ ${tokenWords(deep.tokens.low)}–${tokenWords(deep.tokens.high)} tokens on the measured runs`;
  const unmeasured = "balanced and cheap have not run on a real project yet, so whether they fit is not known";
  if (whole.length > 0) return { depth: "cheap", reasons: [`${tokens}: ${whole.join("; ")}.`, `Cheap finds with the lighter models (Sonnet 5.5 and GPT-6 Luna), and Opus still checks the critical and high issues; ${unmeasured}.`] };
  if (notice?.exhausted && pausing.length === 0) pausing.push(...facts);
  if (pausing.length > 0) return { depth: "balanced", reasons: [`${tokens}: ${pausing.join("; ")}.`, `Balanced runs the same models at medium effort; ${unmeasured}.`] };
  // A meter that was not read says nothing about what is left: "it fits" would be a guess.
  const fits = unread.length === 0 ? "It fits" : `Whether it fits what is left now is not known for ${unread.join(" and ")}, but it would fit an empty window`;
  return { depth: "deep", reasons: [`${tokens}: ${facts.join("; ")}. ${fits}, so it runs at the depth the measured runs used.`] };
}

export interface LineupChoice {
  /** Both CLIs are signed in; null while the CLIs on this computer are being checked. */
  readonly ready: boolean | null;
  readonly words: string;
}

/** A CLI that is not ready, in words (packages/runtime/src/environment.ts names the states). */
const CLI_STATES: Readonly<Record<string, string>> = Object.freeze({ not_installed: "is not installed", not_signed_in: "is not signed in",
  unsupported_version: "is at a version arbitra does not support", api_key_login: "is signed in with an API key, which would spend API credit" });

/** The lineup Just go runs, from the CLIs this computer has signed in (the readiness probe preflight uses). */
export function chooseLineup(environment: DetectedEnvironment | null, failure: string | null = null): LineupChoice {
  if (environment === null) return { ready: null, words: failure === null ? "looking for the CLIs on this computer…" : "The CLIs on this computer could not be checked; the check before Start asks them again." };
  const cli = (transport: string) => environment.clis.find((entry) => entry.transport === transport);
  const missing = [cli(CLAUDE) ?? { name: "Claude Code", state: "not_installed" }, cli(CODEX) ?? { name: "Codex", state: "not_installed" }].filter(({ state }) => state !== "ready");
  const gemini = cli(ANTIGRAVITY)?.state === "ready" ? " Antigravity is signed in too, but Gemini is only added by hand, under How thorough: Google's terms do not support its CLI inside another app on personal plans." : "";
  if (missing.length === 0) return { ready: true, words: `Claude Code and Codex, both signed in: two finders from two vendors, as on the measured runs.${gemini}` };
  const states = missing.map(({ name, state }) => `${name} ${CLI_STATES[state] ?? `is ${state.replaceAll("_", " ")}`}`).join(", and ");
  return { ready: false, words: `Just go runs Claude Code and Codex, and ${states}. Sign in and check again, or change the lineup.${gemini}` };
}

/** The lineup as Just go starts it: the chosen depth (none chosen yet keeps the lineup's), two finders, the project's instructions sent. */
export function justGoDraft(draft: Draft, depth: Depth | null, offered: OfferedModels = {}): Draft {
  let next = withInstructionsSent(draft, true);
  if (!isDepthLineup(next)) return next;
  if (findersOf(next) === 3) next = withFinders(next, 2, offered);
  return depth === null || next["auditDepth"] === depth ? next : withDepth(next, depth, offered);
}

/** What the check leaves out by itself, in words: the tests, and each generated file it suggested. */
export function leftOutWords(files: readonly ReadFile[], exclude: readonly string[], suggested: readonly { readonly path: string }[]): string {
  const out = files.filter(({ path }) => leftOut(exclude, path));
  const tests = out.filter(({ test }) => test);
  const generated = out.filter(({ path, test }) => !test && suggested.some((entry) => entry.path === path));
  const other = out.length - tests.length - generated.length;
  const lines = (list: readonly ReadFile[]) => list.reduce((total, entry) => total + entry.lines, 0).toLocaleString("en");
  const parts = [tests.length === 0 ? null : `the tests (${counted(tests.length, "file")}, ${lines(tests)} lines)`,
    generated.length === 0 ? null : `${counted(generated.length, "generated file")} (${lines(generated)} lines)`,
    other === 0 ? null : `${counted(other, "other file")}`].filter((part): part is string => part !== null);
  return parts.length === 0 ? "Nothing is left out." : `Left out: ${parts.join(", ")}.`;
}
