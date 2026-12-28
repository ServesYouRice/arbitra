import { describe, expect, it } from "vitest";
import { PLAN_WINDOWS, pauseWords, usage, usageWords, windowSources } from "../src/pages/new-run/usage.js";
import { codexWords, resetWords, type UsageWindows } from "../src/pages/new-run/windows.js";

describe("what a run will use, from measured runs", () => {
  it("estimates a deep audit at the measured 1,200 to 1,900 tokens a line, each vendor at what it used a line", () => {
    const automation = usage({ depth: "deep", finders: 2, reviewRound: false, critic: false, lines: 26_100 });
    expect(automation.tokens).toEqual({ low: 31_320_000, high: 49_590_000 });
    expect(automation.vendors.map(({ name, low, high }) => [name, low, high])).toEqual([["Claude Code", 28_710_000, 44_370_000], ["Codex", 3_915_000, 4_959_000]]);
    // Inside the sizes measured, a time range from the slowest and the fastest minute per line.
    expect(automation.minutes).toEqual({ low: 60, high: 90 });
    expect(usageWords(automation)).toEqual({ tokens: "≈ 31.3M–49.6M tokens", vendors: "Claude Code ≈ 28.7M–44.4M · Codex ≈ 3.9M–5M", time: "1 h 00 – 1 h 30, not counting a pause for a usage limit",
      basis: "basis: 4 runs at deep since finders read beyond their unit for the tokens, 6 runs for the time, 11,719 to 138,051 lines: 1,290 to 1,892 tokens a line, 40 min to 7 h 22. Reviewing the plan is off here; it took 9 to 17% of a run's tokens.",
      short: "basis: 4 measured runs, 1,290–1,892 tokens a line" });
    const three = usage({ depth: "deep", finders: 3, reviewRound: false, critic: true, lines: 38_967 });
    expect(three.vendors.map(({ name }) => name)).toEqual(["Claude Code", "Codex", "Antigravity"]);
    expect(usageWords(three).basis).toBe("basis: 4 runs at deep since finders read beyond their unit for the tokens, 6 runs for the time, 11,719 to 138,051 lines: 1,290 to 1,892 tokens a line, 40 min to 7 h 22. Reviewing the plan, on here, takes 9 to 17% of a run's tokens on top.");
  });

  it("gives a time for a project within a tenth of the sizes measured, and none for one larger or smaller", () => {
    expect(usage({ depth: "deep", finders: 2, reviewRound: false, critic: false, lines: 151_000 }).minutes).toEqual({ low: 350, high: 520 });
    expect(usage({ depth: "deep", finders: 2, reviewRound: false, critic: false, lines: 152_000 }).minutes).toBeNull();
    expect(usage({ depth: "deep", finders: 2, reviewRound: false, critic: false, lines: 10_600 }).minutes).toEqual({ low: 20, high: 40 });
  });

  it("gives no time for a project far larger or smaller than any measured, and the rate before the project is read", () => {
    const large = usage({ depth: "deep", finders: 2, reviewRound: false, critic: false, lines: 200_000 });
    expect([large.tokens, large.minutes]).toEqual([{ low: 240_000_000, high: 380_000_000 }, null]);
    expect(usageWords(large).time).toBe("time not measured at this size: the largest measured, a property-management app, 138,051 lines, took 7 h 22");
    expect(usageWords(usage({ depth: "deep", finders: 2, reviewRound: false, critic: false, lines: 4_000 })).time).toBe("time not measured at this size: the smallest measured, a comments service, 11,719 lines, took 40 min");
    const unread = usageWords(usage({ depth: "deep", finders: 2, reviewRound: false, critic: false, lines: null }));
    expect([unread.tokens, unread.vendors, unread.time]).toEqual(["≈ 1,200 to 1,900 tokens a line of the project", null, "about 2.3 to 3.4 minutes per 1,000 lines"]);
  });

  it("says a depth or a review round no run has measured is not measured, and does not guess", () => {
    for (const depth of ["balanced", "cheap"]) {
      const words = usageWords(usage({ depth, finders: 2, reviewRound: false, critic: false, lines: 26_100 }));
      expect(words).toEqual({ tokens: "not measured yet", vendors: null, time: "the first run of it measures it", basis: null, short: null });
    }
    // One review round was measured on three earlier runs, with Gemini as the third finder and no split by vendor.
    const reviewed = usage({ depth: "deep", finders: 3, reviewRound: true, critic: false, lines: 12_000 });
    expect([reviewed.tokens, reviewed.vendors, reviewed.minutes]).toEqual([{ low: 10_800_000, high: 19_200_000 }, [], { low: 50, high: 125 }]);
  });
});

const deep = (lines: number | null, names?: readonly string[]) => usage({ depth: "deep", finders: 2, reviewRound: false, critic: false, lines, ...(names === undefined ? {} : { names }) });
const NOW = new Date("2026-11-01T12:00:00");
const CODEX_AT = (usedPercent: number): UsageWindows => ({ checkedAt: "2026-11-01T12:00:00.000Z", claude: { state: "not_read", reason: "" },
  codex: { state: "read", plan: "plus", fiveHour: { usedPercent, resetsAt: "2026-11-01T13:31:00" }, week: { usedPercent: 5, resetsAt: "2026-11-05T09:00:00" } } });

describe("what a run takes of a vendor's usage window, as measured on one plan", () => {
  it("records what each window held, with where it was measured", () => {
    expect(PLAN_WINDOWS.map(({ vendor, window, tokens, atLeast }) => [vendor, window, tokens, atLeast])).toEqual([["Codex", "five-hour", 10_600_000, false], ["Claude Code", "weekly", 315_000_000, true]]);
    expect(windowSources()[0]).toBe("Codex's five-hour window, about 10.6M tokens on ChatGPT Plus: November 1, 2026, a social web app (84,380 lines, Opus and Sol at xhigh): Codex's five-hour window went from 0 to 100% for about 10.6M tokens, Sol's share of the whole run was 14.8M, and the run paused for 3 hours.");
  });

  it("says a run of the size of the one that paused is likely to pause on Codex's five-hour window, with the measured basis, and does not block", () => {
    const [codex, ...rest] = pauseWords(deep(84_380));
    expect(codex).toBe("A run this size is likely to pause on Codex's five-hour window: about 115–155% of it, from 1.4–1.8% of a window per 1,000 lines on the measured runs. A window held about 10.6M tokens on ChatGPT Plus; on your plan it may hold more or less. A run that pauses carries on by itself after the reset.");
    // Claude's week held at least 315M tokens, so a run this size is nowhere near it, and its five-hour window has no known size.
    expect(rest).toEqual([]);
  });

  it("says nothing for a run that fits, one with no project read, a depth not measured, a review round, or an API route", () => {
    expect(pauseWords(deep(26_100))).toEqual([]);
    expect(pauseWords(deep(null))).toEqual([]);
    expect(pauseWords(usage({ depth: "balanced", finders: 2, reviewRound: false, critic: false, lines: 84_380 }))).toEqual([]);
    expect(pauseWords(usage({ depth: "deep", finders: 2, reviewRound: true, critic: false, lines: 84_380 }))).toEqual([]);
    expect(pauseWords(deep(84_380, ["Anthropic's API", "OpenAI's API"]))).toEqual([]);
  });

  it("says may pause where only the top of the range reaches the window, and names the weekly window of a project far larger", () => {
    expect(pauseWords(deep(65_000))[0]).toMatch(/^A run this size may pause on Codex's five-hour window: about 90–120% of it/u);
    // The week held at least 315M tokens, so a run over that is not certain to pause on it.
    const huge = pauseWords(deep(290_000));
    expect(huge.map((words) => /^A run this size (.*?) window:/u.exec(words)?.[1])).toEqual(["is likely to pause on Codex's five-hour", "may pause on Claude Code's weekly"]);
    expect(huge[1]).toContain("up to 100–160% of it");
    expect(huge[1]).toContain("A window held at least 315M tokens on Claude Max 20x");
  });

  it("warns of a window already mostly used, from the meter as read now, and stays quiet when the room is enough or the meter was not read", () => {
    const small = deep(10_000);
    expect(pauseWords(small)).toEqual([]);
    expect(pauseWords(small, CODEX_AT(5), NOW)).toEqual([]);
    expect(pauseWords(small, CODEX_AT(90), NOW)).toEqual(["Codex's five-hour window is 90% used now, and a run this size takes about 10–20% of it (as measured on ChatGPT Plus), so it may pause before it ends; the window resets 13:31. A run that pauses carries on by itself after the reset."]);
    expect(pauseWords(small, { ...CODEX_AT(90), codex: { state: "not_read", reason: "Codex is not installed" } }, NOW)).toEqual([]);
  });
});

describe("a meter reading in words", () => {
  it("gives each window's use and reset, the week after a semicolon, and the plan Codex names", () => {
    expect(codexWords(CODEX_AT(31), NOW)).toBe("5-hour window 31% used, resets 13:31; week 5%, resets Thu 09:00 · plus plan");
  });

  it("gives nothing for a meter that was not read, and no reset for one that gave none", () => {
    expect(codexWords({ ...CODEX_AT(31), codex: { state: "not_read", reason: "Codex is not installed" } }, NOW)).toBeNull();
    expect(codexWords({ ...CODEX_AT(31), codex: { state: "read", plan: null, fiveHour: { usedPercent: 31.4, resetsAt: null }, week: null } }, NOW)).toBe("5-hour window 31% used");
    expect(resetWords("not a time", NOW)).toBeNull();
  });
});

it("combines finder ranges before comparing a shared vendor's window", () => {
  const input = { depth: "deep", finders: 3, reviewRound: false, critic: false, lines: 40_000 } as const;
  const separate = usage(input);
  expect(separate.vendors.map(({ name, low, high }) => [name, low, high])).toEqual([
    ["Claude Code", 44_000_000, 68_000_000], ["Codex", 6_000_000, 7_600_000], ["Antigravity", 1_200_000, 6_400_000],
  ]);
  expect(pauseWords(separate)).toEqual([]);
  const shared = usage({ ...input, names: ["Claude Code", "Codex", "Codex"] });
  expect(shared.vendors).toEqual([separate.vendors[0], { name: "Codex", low: 7_200_000, high: 14_000_000 }]);
  expect(pauseWords(shared)[0]).toContain("may pause on Codex's five-hour window");
  expect(usageWords(shared).vendors).toBe("Claude Code ≈ 44M–68M · Codex ≈ 7.2M–14M");
  // The run estimate has its own measured range, independent of the per-vendor ranges.
  expect(shared.tokens).toEqual(separate.tokens);
  for (const bound of ["low", "high"] as const) {
    const sum = shared.vendors.reduce((n, vendor) => n + vendor[bound], 0);
    expect(sum).toBe(separate.vendors.reduce((n, vendor) => n + vendor[bound], 0));
    expect(sum - (shared.tokens?.[bound] ?? 0)).toBe(bound === "low" ? 3_200_000 : 6_000_000);
  }
});
