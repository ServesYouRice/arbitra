import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fileLimitLedger } from "@arbitra/providers/transports/cli/limits.js";
import { writeCliStandIn, type CliStandInReply } from "@arbitra/providers/transports/cli/stand-in.js";
import { CLAUDE_NOT_READ, CLAUDE_ROOM_MODEL, hasUsageRoom, parseCodexRateLimits, readCodexUsage, readUsageWindows } from "../src/usage-windows.js";

/** Codex's answer as it was read on November 1, 2026 (a Plus plan, five-hour window 81% used). */
const ANSWER = JSON.stringify({ id: 2, result: { ordinaryUsageAllowed: true, rateLimits: { limitId: "codex", primary: { usedPercent: 81, windowDurationMins: 300, resetsAt: 1793554365 },
  secondary: { usedPercent: 29, windowDurationMins: 10080, resetsAt: 1794123083 }, credits: { hasCredits: false, unlimited: false, balance: "0" }, planType: "plus", rateLimitReachedType: null } } });

describe("Codex's usage windows, as its app server answers", () => {
  it("reads the five-hour window and the week with their reset times, and the plan Codex names", () => {
    expect(parseCodexRateLimits(ANSWER)).toEqual({ state: "read", plan: "plus",
      fiveHour: { usedPercent: 81, resetsAt: "2026-11-01T17:32:45.000Z" }, week: { usedPercent: 29, resetsAt: "2026-11-08T07:31:23.000Z" } });
  });

  it("names a window by its length, so a plan with only a week is not shown as a five-hour window", () => {
    const weekOnly = JSON.stringify({ id: 2, result: { rateLimits: { primary: { usedPercent: 12, windowDurationMins: 10080, resetsAt: 1794123083 }, secondary: null } } });
    expect(parseCodexRateLimits(weekOnly)).toEqual({ state: "read", plan: null, fiveHour: null, week: { usedPercent: 12, resetsAt: "2026-11-08T07:31:23.000Z" } });
    // An answer that gives no lengths is taken in order, as the first Codex versions gave it.
    const unnamed = JSON.stringify({ id: 2, result: { rateLimits: { primary: { usedPercent: 5 }, secondary: { usedPercent: 6 } } } });
    expect(parseCodexRateLimits(unnamed)).toEqual({ state: "read", plan: null, fiveHour: { usedPercent: 5, resetsAt: null }, week: { usedPercent: 6, resetsAt: null } });
  });

  it("reads nothing from an error, an answer without windows or a line that is not JSON", () => {
    for (const line of ['{"id":2,"error":{"code":-32601,"message":"method not found"}}', '{"id":2,"result":{}}', '{"id":2,"result":{"rateLimits":{"primary":{"usedPercent":"a lot"}}}}', "codex: unknown command", ""]) expect(parseCodexRateLimits(line)).toBeNull();
  });
});

let folder: string | null = null;
afterEach(async () => { if (folder !== null) await rm(folder, { recursive: true, force: true, maxRetries: 3 }); folder = null; });

/** A stand-in `codex` (a script the host's Node runs) that behaves as `behaviour` says; its process ID is written beside it. */
async function codex(behaviour: "answers" | "too_old" | "silent", answer = ANSWER): Promise<{ readonly lookup: (name: string) => string | undefined; readonly pidFile: string }> {
  folder = await mkdtemp(join(tmpdir(), "arbitra-usage-"));
  const script = join(folder, "codex.js");
  const pidFile = join(folder, "pid");
  const source = [
    "#!/usr/bin/env node",
    `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
    behaviour === "too_old" ? `console.error("error: unrecognized subcommand 'app-server'"); process.exit(2);` : "",
    `let buffer = ""; const newline = String.fromCharCode(10);`,
    `process.stdin.on("data", (chunk) => { buffer += chunk; let at; while ((at = buffer.indexOf(newline)) >= 0) { const line = buffer.slice(0, at); buffer = buffer.slice(at + 1); if (${behaviour === "answers"} && JSON.parse(line).id === 2) process.stdout.write(${JSON.stringify(answer)} + newline); } });`,
    // Like the real server, it quits at the end of its input, which is why the input stays open until it answers.
    `process.stdin.on("end", () => process.exit(0)); setTimeout(() => {}, 60000);`,
  ].join("\n");
  await writeFile(script, source, "utf8");
  await chmod(script, 0o755);
  return { lookup: (name) => name === "ARBITRA_CODEX_EXECUTABLE" ? script : process.env[name], pidFile };
}
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

describe("reading Codex without a model call", () => {
  it("asks the app server and reads its answer before the server is gone, then ends it", { timeout: 30_000 }, async () => {
    const { lookup, pidFile } = await codex("answers");
    const started = Date.now();
    const reading = await readCodexUsage({ lookup });
    expect(reading).toMatchObject({ state: "read", plan: "plus", fiveHour: { usedPercent: 81 }, week: { usedPercent: 29 } });
    expect(Date.now() - started).toBeLessThan(9_000);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(alive(Number(await readFile(pidFile, "utf8")))).toBe(false);
  });

  it("says not read for a Codex that is absent or too old, and gives up on one that never answers, ending its process", { timeout: 30_000 }, async () => {
    expect(await readCodexUsage({ lookup: (name) => name === "ARBITRA_CODEX_EXECUTABLE" ? join(tmpdir(), "no-such-codex.js") : process.env[name] })).toEqual({ state: "not_read", reason: "Codex is not installed" });
    const old = await codex("too_old");
    expect(await readCodexUsage({ lookup: old.lookup })).toEqual({ state: "not_read", reason: "Codex did not give its usage windows" });
    const silent = await codex("silent");
    const started = Date.now();
    expect(await readCodexUsage({ lookup: silent.lookup, timeoutMs: 1_000 })).toEqual({ state: "not_read", reason: "Codex did not give its usage windows" });
    expect(Date.now() - started).toBeLessThan(8_000);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(alive(Number(await readFile(silent.pidFile, "utf8")))).toBe(false);
  });

  it("does not read Claude Code's windows: they appear only in a model call", async () => {
    const { lookup } = await codex("answers");
    expect(await readUsageWindows({ lookup })).toMatchObject({ claude: CLAUDE_NOT_READ, codex: { state: "read" } });
  });
});

describe("whether a limit a run waits for has room before its reset", () => {
  /** The limit a call through a CLI recorded when it was refused, days before its reset. */
  async function limited(directory: string, transport: string) {
    const limits = fileLimitLedger(join(directory, "limits.json"));
    await limits.record({ transport, observedAt: Date.now(), resetsAt: Date.now() + 5 * 24 * 3_600_000, message: "usage limit reached" });
    return limits;
  }
  async function claude(reply: CliStandInReply) {
    folder = await mkdtemp(join(tmpdir(), "arbitra-usage-"));
    const script = await writeCliStandIn(folder, { vendor: "claude-code", replies: [reply], reportFile: join(folder, "report") });
    return { lookup: (name: string) => name === "ARBITRA_CLAUDE_CODE_EXECUTABLE" ? script : process.env[name], report: join(folder, "report.0"), limits: await limited(folder, "claude-code-cli") };
  }

  it("Claude Code has room once its cheapest model answers a word, sent nothing of the project, and its limit no longer refuses a resume", { timeout: 30_000 }, async () => {
    const { lookup, limits, report } = await claude({ kind: "text", text: "ok" });
    expect(await hasUsageRoom("claude", { lookup, limits })).toBe(true);
    expect(await limits.current("claude-code-cli", Date.now())).toBeNull();
    const call = JSON.parse(await readFile(report, "utf8")) as { readonly argv: readonly string[]; readonly stdin: string; readonly files: readonly string[]; readonly system: string };
    expect(call.argv[call.argv.indexOf("--model") + 1]).toBe(CLAUDE_ROOM_MODEL);
    expect(call.stdin).toContain("ok?");
    expect(call.stdin.length + call.system.length).toBeLessThan(2_000);
    expect(call.files).toEqual([]);
  });

  it.each<CliStandInReply["kind"]>(["usage_limit", "not_logged_in", "rate_limit"])("Claude Code has none known where the call ends in %s, and the limit stays", { timeout: 30_000 }, async (kind) => {
    const { lookup, limits } = await claude({ kind } as CliStandInReply);
    expect(await hasUsageRoom("claude", { lookup, limits })).toBe(false);
    expect(await limits.current("claude-code-cli", Date.now())).not.toBeNull();
  });

  it("Codex has room when its meters show some, at no call, and its limit no longer refuses a resume", { timeout: 30_000 }, async () => {
    const { lookup } = await codex("answers");
    const limits = await limited(folder ?? "", "codex-cli");
    expect(await hasUsageRoom("codex", { lookup, limits })).toBe(true);
    expect(await limits.current("codex-cli", Date.now())).toBeNull();
  });

  it("Codex has none while either meter is full, or when they were not read", { timeout: 30_000 }, async () => {
    const full = JSON.stringify({ id: 2, result: { rateLimits: { primary: { usedPercent: 3, windowDurationMins: 300, resetsAt: 1793554365 }, secondary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: 1794123083 } } } });
    for (const { lookup } of [await codex("answers", full), await codex("too_old")]) {
      const limits = await limited(folder ?? "", "codex-cli");
      expect(await hasUsageRoom("codex", { lookup, limits })).toBe(false);
      expect(await limits.current("codex-cli", Date.now())).not.toBeNull();
    }
  });
});
