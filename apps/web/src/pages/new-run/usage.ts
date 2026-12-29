import { duration, tokenWords } from "../../app/words.js";
import { resetWords, type UsageWindows } from "./windows.js";

/**
 * What a run will use before it starts, from measured runs only (docs/qa/real-runs.md): tokens from the tokens a line
 * the runs used, by vendor from what each used a line, and a time range only for a project of a size a run measured. A depth or a
 * setting no run has measured says so instead of a guess. A vendor's five-hour or weekly window is a share of the
 * person's plan, which the app does not know: `PLAN_WINDOWS` holds what the windows held on the plans measured, and
 * `pauseWords` says what a run of this size would take of one, as what was measured on that plan and not a promise.
 */
export interface MeasuredRun { readonly project: string; readonly lines: number; readonly minutes: number; readonly tokensPerLine: number }
/** `tokensPerLine` when the rate comes from other runs than the time; else each run's own. */
interface Basis { readonly runs: readonly MeasuredRun[]; readonly what: string; readonly tokensPerLine?: readonly number[] }
const ratesOf = (basis: Basis): readonly number[] => basis.tokensPerLine ?? basis.runs.map(({ tokensPerLine }) => tokensPerLine);

/**
 * At deep, no review round. The tokens are from the runs since finders read beyond their unit: the MacBook run (three
 * finders, October 26 to 27, its time mostly asleep), a social web app (two, November 1), memoria (three, November 10 to
 * 11) and a property-management app (three, November 21 to 25); the three before used half as many (605 to 688). The
 * time counts those three too, with the plan critic on. A run's time leaves out its waits and the computer's sleep.
 */
const DEEP: Basis = { what: "4 runs at deep since finders read beyond their unit for the tokens, 6 runs for the time", tokensPerLine: [1_290, 1_330, 1_482, 1_892], runs: [
  { project: "a comments service", lines: 11_719, minutes: 40, tokensPerLine: 640 },
  { project: "a desktop automation app", lines: 26_100, minutes: 71, tokensPerLine: 605 },
  { project: "nextra", lines: 38_967, minutes: 105, tokensPerLine: 688 },
  { project: "a social web app", lines: 84_380, minutes: 197, tokensPerLine: 1_330 },
  { project: "memoria", lines: 87_971, minutes: 270, tokensPerLine: 1_482 },
  { project: "a property-management app", lines: 138_051, minutes: 442, tokensPerLine: 1_892 },
] };
/** At deep with one review round and Gemini as the third finder (October 20 to 22, 2026), on earlier builds. */
const REVIEWED: Basis = { what: "3 runs at deep with one review round on October 20 to 22", runs: [
  { project: "a web app", lines: 10_716, minutes: 110, tokensPerLine: 1_455 },
  { project: "a beach-status map", lines: 11_291, minutes: 80, tokensPerLine: 1_560 },
  { project: "a blog with a CMS", lines: 14_204, minutes: 63, tokensPerLine: 922 },
] };
const SIZE_MARGIN = 0.1;
/**
 * What each vendor used a line at deep, rounded outward, on the runs whose records split it since finders read beyond
 * their unit: a social web app, memoria and the property-management app. Claude Code took 1,154, 1,262 and 1,682 (it also
 * merges, checks and plans, so what a run finds moves it), Codex 175, 189 and 159, which did not grow with the rest: a
 * share of the whole would. Antigravity took 152 on the MacBook run, and 31 and 51 where its limit ended it early.
 */
const VENDOR_RATES: readonly (readonly [string, { readonly low: number; readonly high: number }])[] = [
  ["Claude Code", { low: 1_100, high: 1_700 }], ["Codex", { low: 150, high: 190 }], ["Antigravity", { low: 30, high: 160 }],
];

/** `names` says what reaches each finder in this lineup ("Anthropic's API", "the third finder"); the rates are the measured ones. */
export interface UsageInput { readonly depth: string; readonly finders: 2 | 3; readonly reviewRound: boolean; readonly critic: boolean; readonly lines: number | null; readonly names?: readonly string[] }
export interface Usage {
  readonly basis: Basis | null;
  readonly perLine: { readonly low: number; readonly high: number } | null;
  readonly tokens: { readonly low: number; readonly high: number } | null;
  readonly vendors: readonly { readonly name: string; readonly low: number; readonly high: number }[];
  /** Null when no run of this kind was as small or as large as the project. */
  readonly minutes: { readonly low: number; readonly high: number } | null;
  readonly perThousandLines: { readonly low: number; readonly high: number } | null;
  readonly input: UsageInput;
}

export function usage(input: UsageInput): Usage {
  const basis = input.depth !== "deep" ? null : input.reviewRound ? REVIEWED : DEEP;
  if (basis === null) return { basis, perLine: null, tokens: null, vendors: [], minutes: null, perThousandLines: null, input };
  const rates = ratesOf(basis);
  // The measured rates, widened to the hundreds around them: an estimate with a little room, as people read one.
  const perLine = { low: Math.floor(Math.min(...rates) / 100) * 100, high: Math.ceil(Math.max(...rates) / 100) * 100 };
  const speeds = basis.runs.map(({ minutes, lines }) => minutes / lines * 1_000);
  const perThousandLines = { low: Math.min(...speeds), high: Math.max(...speeds) };
  if (input.lines === null) return { basis, perLine, tokens: null, vendors: [], minutes: null, perThousandLines, input };
  const tokens = { low: input.lines * perLine.low, high: input.lines * perLine.high };
  const project = input.lines;
  // Multiple finders can draw from a single vendor window. Keep their first-seen order.
  const totals = new Map<string, { name: string; low: number; high: number }>();
  if (!input.reviewRound) VENDOR_RATES.slice(0, input.finders).forEach(([vendor, rate], index) => {
    const name = input.names?.[index] ?? vendor;
    const total = totals.get(name) ?? { name, low: 0, high: 0 };
    total.low += project * rate.low;
    total.high += project * rate.high;
    totals.set(name, total);
  });
  const vendors = [...totals.values()];
  // A project within a tenth of the sizes measured counts as measured: nextra's checkout reads a few lines more than
  // its run did. Further out, the time per line is not known to hold.
  const sizes = basis.runs.map(({ lines }) => lines);
  const measuredSize = input.lines >= Math.min(...sizes) * (1 - SIZE_MARGIN) && input.lines <= Math.max(...sizes) * (1 + SIZE_MARGIN);
  const minutes = measuredSize ? { low: Math.floor(input.lines / 1_000 * perThousandLines.low / 5) * 5, high: Math.ceil(input.lines / 1_000 * perThousandLines.high / 5) * 5 } : null;
  return { basis, perLine, tokens, vendors, minutes, perThousandLines, input };
}

/** What a run will use, in words; `short` is the basis in one line for a card, `basis` the whole of it. */
export interface UsageWords { readonly tokens: string; readonly vendors: string | null; readonly time: string; readonly basis: string | null; readonly short: string | null }
export function usageWords(estimate: Usage): UsageWords {
  const { basis, perLine, perThousandLines, input } = estimate;
  if (basis === null || perLine === null || perThousandLines === null) return { tokens: "not measured yet", vendors: null, time: "the first run of it measures it", basis: null, short: null };
  const range = (low: number, high: number) => `${tokenWords(low)}–${tokenWords(high)}`;
  const runs = [...basis.runs].sort((a, b) => a.lines - b.lines);
  const smallest = runs[0]; const largest = runs.at(-1);
  const time = (minutes: number) => duration(minutes * 60_000);
  const timeWords = estimate.minutes !== null ? `${time(estimate.minutes.low)} – ${time(estimate.minutes.high)}, not counting a pause for a usage limit`
    : input.lines === null ? `about ${perThousandLines.low.toFixed(1)} to ${perThousandLines.high.toFixed(1)} minutes per 1,000 lines`
    : smallest !== undefined && input.lines < smallest.lines ? `time not measured at this size: the smallest measured, ${smallest.project}, ${smallest.lines.toLocaleString("en")} lines, took ${time(smallest.minutes)}`
    : largest === undefined ? "time not measured at this size" : `time not measured at this size: the largest measured, ${largest.project}, ${largest.lines.toLocaleString("en")} lines, took ${time(largest.minutes)}`;
  const rates = ratesOf(basis);
  const minutes = basis.runs.map(({ minutes: taken }) => taken);
  const critic = input.critic ? "Reviewing the plan, on here, takes 9 to 17% of a run's tokens on top." : "Reviewing the plan is off here; it took 9 to 17% of a run's tokens.";
  return {
    tokens: estimate.tokens === null ? `≈ ${perLine.low.toLocaleString("en")} to ${perLine.high.toLocaleString("en")} tokens a line of the project` : `≈ ${range(estimate.tokens.low, estimate.tokens.high)} tokens`,
    vendors: estimate.vendors.length === 0 ? null : estimate.vendors.map(({ name, low, high }) => `${name} ≈ ${range(low, high)}`).join(" · "),
    time: timeWords,
    short: `basis: ${rates.length} measured runs, ${Math.min(...rates).toLocaleString("en")}–${Math.max(...rates).toLocaleString("en")} tokens a line`,
    basis: `basis: ${basis.what}, ${(smallest?.lines ?? 0).toLocaleString("en")} to ${(largest?.lines ?? 0).toLocaleString("en")} lines: ${Math.min(...rates).toLocaleString("en")} to ${Math.max(...rates).toLocaleString("en")} tokens a line, ${time(Math.min(...minutes))} to ${time(Math.max(...minutes))}. ${critic}`,
  };
}

/**
 * What one vendor's usage window held, as measured on one plan. These are readings of single plans, not what any plan
 * holds, and the people who use arbitra are on others: the words that use them say so. Reading cost per line is about
 * to change (discovery is being made cheaper), so the tokens a line come from the runs above and these stay the only
 * place a window's size is written.
 */
export interface PlanWindow {
  readonly vendor: "Claude Code" | "Codex";
  readonly window: "five-hour" | "weekly";
  /** What the window held, in tokens (input including cache reads and writes, plus output). */
  readonly tokens: number;
  /** The meter showed no limit reached: the window holds this much or more, so a run under it is certain not to pause on it, and one over it is not certain to. */
  readonly atLeast: boolean;
  readonly plan: string;
  readonly source: string;
}
export const PLAN_WINDOWS: readonly PlanWindow[] = [
  { vendor: "Codex", window: "five-hour", tokens: 10_600_000, atLeast: false, plan: "ChatGPT Plus",
    source: "November 1, 2026, a social web app (84,380 lines, Opus and Sol at xhigh): Codex's five-hour window went from 0 to 100% for about 10.6M tokens, Sol's share of the whole run was 14.8M, and the run paused for 3 hours" },
  // Claude's five-hour window has no row: October's about 57M does not hold, since on November 1 Opus used 62.8M in
  // under two hours and no limit was reached.
  { vendor: "Claude Code", window: "weekly", tokens: 315_000_000, atLeast: true, plan: "Claude Max 20x",
    source: "meter against tokens since October 22, 2026: the week held at least 315M tokens" },
];

/** Where each window's size was measured, one per line, for the details under the estimates. */
export const windowSources = (): readonly string[] => PLAN_WINDOWS.map(({ vendor, window, tokens, atLeast, plan, source }) => `${vendor}'s ${window} window, ${atLeast ? "at least " : "about "}${tokenWords(tokens)} tokens on ${plan}: ${source}.`);

/** A percentage to the nearest 5 outward, as a time is: 124 → 120, 144 → 145. */
const roundedPercent = (low: number, high: number): string => {
  const down = Math.floor(low / 5) * 5; const up = Math.ceil(high / 5) * 5;
  return down === up ? `${down}%` : `${down}–${up}%`;
};

/** The Codex week has no measured capacity. Only a full meter establishes a pause. */
export function codexNotice(windows: UsageWindows | null, now: Date): { exhausted: boolean; text: string } | null {
  const meter = windows?.codex;
  if (meter?.state !== "read") return null;
  const missing = meter.fiveHour === null ? "Codex gave no five-hour reading." : "";
  if (meter.week === null || meter.week.usedPercent < 100) return missing === "" ? null : { exhausted: false, text: missing };
  const reset = resetWords(meter.week.resetsAt, now);
  const text = `Codex's weekly allowance is used up. The run pauses until the week resets${reset === null ? "" : ` at ${reset}`}.`;
  return { exhausted: true, text: missing === "" ? text : `${text} ${missing}` };
}

export function windowRisk(limit: PlanWindow, low: number, high: number): "over" | "possible" | null {
  if (limit.atLeast) return low >= 100 ? "possible" : null;
  return low > 100 ? "over" : high >= 100 ? "possible" : null;
}

/**
 * What a run of this size would take of the vendors' windows, in plain lines: one for each window it is likely to fill,
 * and one for Codex's five-hour window when it is too full now for a run of this size to end without pausing. A direct
 * reading applies even to unmeasured depths. Vendors reached through API keys have no subscription window.
 */
export function pauseWords(estimate: Usage, windows: UsageWindows | null = null, now: Date = new Date()): readonly string[] {
  if (estimate.input.lines === null || estimate.input.lines === 0) return [];
  const lines = estimate.input.lines;
  const usesCodex = VENDOR_RATES.slice(0, estimate.input.finders).some(([name], index) => (estimate.input.names?.[index] ?? name) === "Codex");
  const notice = usesCodex ? codexNotice(windows, now) : null;
  const out: string[] = notice === null ? [] : [notice.text];
  if (estimate.tokens === null) return out;
  for (const limit of PLAN_WINDOWS) {
    const vendor = estimate.vendors.find(({ name }) => name === limit.vendor);
    if (vendor === undefined) continue;
    const low = vendor.low / limit.tokens * 100; const high = vendor.high / limit.tokens * 100;
    const perThousand = (tokens: number) => tokens / lines * 1_000 / limit.tokens * 100;
    const held = `${limit.atLeast ? "at least " : "about "}${tokenWords(limit.tokens)} tokens`;
    const about = `${limit.atLeast ? "up to" : "about"} ${roundedPercent(low, high)} of it`;
    const risk = windowRisk(limit, low, high);
    if (risk !== null) {
      const lead = risk === "over" ? "is likely to pause" : "may pause";
      out.push(`A run this size ${lead} on ${limit.vendor}'s ${limit.window} window: ${about}, from ${perThousand(vendor.low).toFixed(1)}–${perThousand(vendor.high).toFixed(1)}% of a window per 1,000 lines on the measured runs. A window held ${held} on ${limit.plan}; on your plan it may hold more or less. A run that pauses carries on by itself after the reset.`);
      continue;
    }
    // Codex's meter is read now: a run that fits an empty window may not fit what is left of it.
    const used = limit.vendor === "Codex" && limit.window === "five-hour" && windows?.codex.state === "read" ? windows.codex.fiveHour : null;
    if (used !== null && used.usedPercent + high >= 100) {
      const reset = resetWords(used.resetsAt, now);
      out.push(`${limit.vendor}'s ${limit.window} window is ${Math.round(used.usedPercent)}% used now, and a run this size takes ${about} (as measured on ${limit.plan}), so it may pause before it ends${reset === null ? "" : `; the window resets ${reset}`}. A run that pauses carries on by itself after the reset.`);
    }
  }
  return out;
}
