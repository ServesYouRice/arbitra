import { describe, expect, it } from "vitest";
import { pauseWords, usage } from "../src/pages/new-run/usage.js";
import { findersOf } from "../src/pages/new-run/depth.js";
import { getIn, type Draft } from "../src/pages/new-run/draft.js";
import { chooseDepth, chooseLineup, justGoDraft, leftOutWords } from "../src/pages/new-run/just-go.js";
import { TEMPLATES } from "../src/pages/new-run/templates.js";
import type { DetectedCli, DetectedEnvironment } from "../src/pages/new-run/ThisComputer.js";
import type { UsageWindows } from "../src/pages/new-run/windows.js";
import { record } from "../src/pages/run/models.js";

const template = (id: string): Draft => { const found = TEMPLATES.find((item) => item.id === id); if (found === undefined) throw new Error(`no template ${id}`); return found.config; };
const NOW = new Date("2026-12-11T10:00:00Z");
const codexAt = (fiveHour: number, plan: string | null = "plus"): UsageWindows => ({ checkedAt: NOW.toISOString(), claude: { state: "not_read", reason: "Claude Code shows its usage windows only in a model call" },
  codex: { state: "read", fiveHour: { usedPercent: fiveHour, resetsAt: "2026-12-11T12:30:00Z" }, week: { usedPercent: 10, resetsAt: null }, plan } });
const cli = (transport: string, name: string, state: string): DetectedCli => ({ transport, name, state, version: "1.0.0", note: state === "ready" ? "signed in" : state.replaceAll("_", " "), fix: null });
const environment = (...clis: DetectedCli[]): DetectedEnvironment => ({ build: "test", clis, apiKeys: {} });

describe("Just go: how thorough, from the project's size and the usage windows", () => {
  it("chooses nothing before the project is read", () => {
    expect(chooseDepth(null, null, NOW)).toBeNull();
    expect(chooseDepth(0, null, NOW)).toBeNull();
  });

  it("runs deep when deep's measured tokens fit every measured window, and says a meter it did not read was taken as empty", () => {
    const choice = chooseDepth(10_000, null, NOW);
    expect(choice?.depth).toBe("deep");
    // Codex: 150–190 tokens a line of 10.6M, Claude Code: 1,100–1,700 a line of at least 315M.
    expect(choice?.reasons).toEqual(["At deep, 10,000 lines take ≈ 12M–19M tokens on the measured runs: about 10–20% of Codex's five-hour window (about 10.6M tokens on ChatGPT Plus); Codex's meter was not read, so the window is taken as empty; up to 10% of Claude Code's weekly window (at least 315M tokens on Claude Max 20x); Claude Code's meter is not read. Whether it fits what is left now is not known for Codex and Claude Code, but it would fit an empty window, so it runs at the depth the measured runs used."]);
    // Codex's meter read leaves only Claude Code's, which is read for no run.
    expect(chooseDepth(10_000, codexAt(40), NOW)?.reasons[0]).toContain("Whether it fits what is left now is not known for Claude Code, but it would fit an empty window");
    expect(chooseDepth(10_000, codexAt(40), NOW)?.reasons[0]).toContain("about 10–20% of Codex's five-hour window (about 10.6M tokens on ChatGPT Plus), with 40% used now;");
  });

  it("steps down to balanced when deep would fit an empty window but not what the meter says is left now", () => {
    const choice = chooseDepth(10_000, codexAt(90), NOW);
    expect(choice?.depth).toBe("balanced");
    expect(choice?.reasons[0]).toContain("deep would take about 10–20% of Codex's five-hour window (about 10.6M tokens on ChatGPT Plus), and 90% of it is used now (it resets");
    // Balanced is not measured: the reason never says it fits.
    expect(choice?.reasons[1]).toBe("Balanced runs the same models at medium effort; balanced and cheap have not run on a real project yet, so whether they fit is not known.");
  });

  it("steps down to cheap when deep may fill a whole window by itself", () => {
    for (const windows of [null, codexAt(0)]) {
      const choice = chooseDepth(70_000, windows, NOW);
      expect(choice?.depth).toBe("cheap");
      expect(choice?.reasons[0]).toContain("deep would take about 95–130% of Codex's five-hour window (about 10.6M tokens on ChatGPT Plus): it may pause even with an empty window");
      expect(choice?.reasons[1]).toContain("so whether they fit is not known");
    }
    // 55,000 lines take at most 10.45M of Codex's: deep still fits an empty window.
    expect(chooseDepth(55_000, codexAt(0), NOW)?.depth).toBe("deep");
  });

  it("says when Codex names a plan other than the one its window was measured on", () => {
    expect(chooseDepth(10_000, codexAt(5, "pro"), NOW)?.reasons[0]).toContain("Codex says your plan is pro, which may hold more or less");
    expect(chooseDepth(10_000, codexAt(5, "plus"), NOW)?.reasons[0]).not.toContain("your plan");
  });
});

describe("Just go: the lineup, from the CLIs signed in", () => {
  it("runs Claude Code and Codex when both are signed in, and waits while the CLIs are looked for", () => {
    expect(chooseLineup(null).ready).toBeNull();
    expect(chooseLineup(environment(cli("claude-code-cli", "Claude Code", "ready"), cli("codex-cli", "Codex", "ready")))).toEqual({ ready: true, words: "Claude Code and Codex, both signed in: two finders from two vendors, as on the measured runs." });
  });

  it("says which CLI is missing and why, rather than start another lineup by itself", () => {
    const lineup = chooseLineup(environment(cli("claude-code-cli", "Claude Code", "ready"), cli("codex-cli", "Codex", "not_signed_in")));
    expect(lineup).toEqual({ ready: false, words: "Just go runs Claude Code and Codex, and Codex is not signed in. Sign in and check again, or change the lineup." });
    expect(chooseLineup(environment(cli("codex-cli", "Codex", "api_key_login"))).words).toContain("Claude Code is not installed, and Codex is signed in with an API key, which would spend API credit");
  });

  it("never picks Gemini, even with Antigravity signed in, and says why", () => {
    const signed = environment(cli("claude-code-cli", "Claude Code", "ready"), cli("codex-cli", "Codex", "ready"), cli("antigravity-cli", "Antigravity", "ready"));
    expect(chooseLineup(signed).words).toContain("Gemini is only added by hand, under How thorough: Google's terms do not support its CLI inside another app on personal plans.");
    for (const start of ["subscription-audit", "subscription-audit-gemini"]) for (const depth of ["deep", "balanced", "cheap"] as const) {
      const draft = justGoDraft(template(start), depth);
      expect(findersOf(draft)).toBe(2);
      const models = Object.values(record(draft["models"])).map((profile) => `${String(record(profile)["transport"])} ${String(record(profile)["modelId"])}`);
      expect(models.filter((model) => /antigravity|gemini/iu.test(model))).toEqual([]);
    }
  });
});

describe("Just go: the lineup it starts", () => {
  it("is the depth chosen, and sends the project's instructions; with no depth chosen yet it keeps the lineup's", () => {
    const start = template("subscription-audit");
    const balanced = justGoDraft(start, "balanced");
    expect(balanced["auditDepth"]).toBe("balanced");
    expect(getIn(balanced, ["scope", "agentInstructions"])).toBe(true);
    expect(justGoDraft(start, null)["auditDepth"]).toBe(start["auditDepth"]);
    expect(justGoDraft(balanced, "balanced")).toEqual(balanced);
  });

  it("says what the check left out by itself: the tests and the generated files", () => {
    const files = [{ path: "src/app.ts", lines: 100, test: false, leftOut: false }, { path: "src/app.test.ts", lines: 40, test: true, leftOut: false }, { path: "tests/e2e.ts", lines: 60, test: true, leftOut: false },
      { path: "src/api.g.dart", lines: 900, test: false, leftOut: false }];
    expect(leftOutWords(files, ["src/app.test.ts", "tests", "src/api.g.dart"], [{ path: "src/api.g.dart" }])).toBe("Left out: the tests (2 files, 100 lines), 1 generated file (900 lines).");
    expect(leftOutWords(files, [], [])).toBe("Nothing is left out.");
  });
});

describe("Codex weekly readings and window estimates", () => {
  const reading = (week: number, fiveHour: number | null): UsageWindows => ({
    ...codexAt(10), codex: { state: "read", plan: "plus", week: { usedPercent: week, resetsAt: "2026-12-11T12:30:00Z" },
      fiveHour: fiveHour === null ? null : { usedPercent: fiveHour, resetsAt: null } },
  });
  const small = usage({ depth: "deep", finders: 2, reviewRound: false, critic: false, lines: 1000 });

  it.each([10, null])("warns about an exhausted week even with a five-hour reading of %s", fiveHour => {
    const windows = reading(100, fiveHour);
    const choice = chooseDepth(1000, windows, NOW);
    expect(choice?.depth).toBe("balanced");
    for (const text of [choice?.reasons.join(" "), pauseWords(small, windows, NOW).join(" ")]) {
      expect(text).toMatch(/Codex.*week.*pause/u);
      expect(text).toContain(new Date("2026-12-11T12:30:00Z").toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" }));
      expect(text).not.toContain("meter was not read");
    }
    expect(pauseWords(usage({ ...small.input, depth: "balanced" }), windows, NOW).join(" ")).toContain("week");
    expect(pauseWords(usage({ ...small.input, names: ["Claude Code", "OpenAI's API"] }), windows, NOW)).toEqual([]);
  });

  it("distinguishes a week-only report from no meter", () => {
    const windows = reading(75, null);
    expect(chooseDepth(1000, windows, NOW)?.depth).toBe("deep");
    for (const text of [chooseDepth(1000, windows, NOW)?.reasons.join(" "), pauseWords(small, windows, NOW).join(" ")]) {
      expect(text).toContain("no five-hour reading");
      expect(text).not.toContain("meter was not read");
    }
  });

  it("reserves certainty for a low estimate above a known capacity", () => {
    const possible = chooseDepth(60_000, null, NOW);
    expect(possible?.depth).toBe("cheap");
    expect(possible?.reasons[0]).toContain("may pause");
    expect(possible?.reasons[0]).not.toContain("pauses whatever");
    expect(chooseDepth(80_000, null, NOW)?.reasons[0]).toContain("pauses whatever");
    expect(chooseDepth(300_000, null, NOW)?.reasons[0]).toMatch(/Claude Code's weekly window.*may pause/u);
  });
});
