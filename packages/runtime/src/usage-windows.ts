import { ContinuationStateStore } from "@arbitra/providers/continuation/store.js";
import { ProviderRegistry } from "@arbitra/providers/registry.js";
import { ProviderInvocationRuntime } from "@arbitra/providers/runtime.js";
import { RateLimitScheduler } from "@arbitra/providers/scheduler.js";
import { askCodexServer } from "@arbitra/providers/transports/cli/codex-app-server.js";
import { hostNodeExecutable } from "@arbitra/providers/transports/cli/discovery.js";
import { defaultLimitLedgerPath, fileLimitLedger, type CliLimitLedger } from "@arbitra/providers/transports/cli/limits.js";
import type { NativeProcessPort } from "@arbitra/providers/process.js";
import { cliTransportSupport } from "@arbitra/providers/transports/cli/support.js";
import { supportedCliExecutable, type CliCommandOptions } from "@arbitra/providers/transports/cli/transport.js";

/** One usage window of a plan as a vendor's meter shows it now: how much of it is used, and when it resets. */
export interface UsageWindow { readonly usedPercent: number; /** ISO time; null when the meter gave none. */ readonly resetsAt: string | null }
/** What one vendor's meters say, or why they were not read. Never a guess: a meter that was not read is `not_read`. */
export type VendorUsage =
  | { readonly state: "read"; readonly fiveHour: UsageWindow | null; readonly week: UsageWindow | null; /** The plan the vendor names, such as `plus`. */ readonly plan: string | null }
  | { readonly state: "not_read"; readonly reason: string };
export interface UsageWindows { readonly checkedAt: string; readonly codex: VendorUsage; readonly claude: VendorUsage }

/** How long Codex has to answer; a slower or older Codex is simply not read. */
export const CODEX_READ_TIMEOUT_MS = 10_000;
const FIVE_HOURS = 300;
const WEEK = 10_080;

const record = (value: unknown): Record<string, unknown> | null => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;

function windowOf(value: unknown): { readonly window: UsageWindow; readonly minutes: number | null } | null {
  const meter = record(value);
  const used = meter?.["usedPercent"];
  if (meter === null || typeof used !== "number" || !Number.isFinite(used) || used < 0) return null;
  const resets = meter["resetsAt"];
  const minutes = meter["windowDurationMins"];
  return { window: { usedPercent: used, resetsAt: typeof resets === "number" && Number.isFinite(resets) && resets > 0 ? new Date(resets * 1000).toISOString() : null }, minutes: typeof minutes === "number" ? minutes : null };
}

/**
 * Codex's answer to `account/rateLimits/read`: `result.rateLimits.primary` and `.secondary`, each a window with its
 * length in minutes (300 is the five-hour window, 10,080 the week). A plan with one window names it by its length, so a
 * week-only plan is not shown as a five-hour one; a window with no length is taken in order. Null when the line is not
 * an answer with usable windows.
 */
export function parseCodexRateLimits(line: string): VendorUsage | null {
  let message: Record<string, unknown> | null;
  try { message = record(JSON.parse(line)); } catch { return null; }
  const result = record(message?.["result"]);
  const limits = record(record(record(result?.["rateLimitsByLimitId"])?.["codex"]) ?? result?.["rateLimits"]);
  if (limits === null) return null;
  const windows = [windowOf(limits["primary"]), windowOf(limits["secondary"])];
  if (windows.every((window) => window === null)) return null;
  let fiveHour: UsageWindow | null = null; let week: UsageWindow | null = null;
  for (const [index, entry] of windows.entries()) {
    if (entry === null) continue;
    if (entry.minutes === FIVE_HOURS || (entry.minutes === null && index === 0)) fiveHour ??= entry.window;
    else if (entry.minutes === WEEK || (entry.minutes === null && index === 1)) week ??= entry.window;
  }
  if (fiveHour === null && week === null) return null;
  const plan = limits["planType"];
  return { state: "read", fiveHour, week, plan: typeof plan === "string" && /^[\w -]{1,30}$/u.test(plan) ? plan : null };
}

export interface UsageReadOptions {
  readonly lookup?: (name: string) => string | undefined;
  /** Replaces the native process runner, as the readiness probe's tests do. */
  readonly process?: NativeProcessPort;
  readonly timeoutMs?: number;
}

/**
 * Codex's meters, read through `codex app-server` (its own `account/rateLimits/read`): no model call, no tokens used.
 * The server is ended as soon as it answers, or at the timeout, and its process tree with it. A Codex that is absent,
 * too old to have the server, signed out or slow is `not_read`, never an error.
 */
export async function readCodexUsage(options: UsageReadOptions = {}): Promise<VendorUsage> {
  const lookup = options.lookup ?? ((name: string) => process.env[name]);
  const support = cliTransportSupport("codex-cli");
  if (support === undefined) return { state: "not_read", reason: "Codex is not known" };
  const command: CliCommandOptions = { lookup, ...(options.process === undefined ? {} : { process: options.process }) };
  try {
    const { resolution } = await supportedCliExecutable(support, { platform: process.platform, lookup, nodeExecutable: hostNodeExecutable() }, command);
    if (!resolution.found) return { state: "not_read", reason: "Codex is not installed" };
    let reading: VendorUsage | null = null;
    await askCodexServer(resolution.executable, { method: "account/rateLimits/read", timeoutMs: options.timeoutMs ?? CODEX_READ_TIMEOUT_MS, answer: (line) => { reading = parseCodexRateLimits(line); return null; } }, command);
    return reading ?? { state: "not_read", reason: "Codex did not give its usage windows" };
  } catch { return { state: "not_read", reason: "Codex could not be asked" }; }
}

/** The vendor whose usage window a subscription's limit is, from the CLI a reason or a route names; an API's credit has none. */
export function vendorOf(cli: string | null): "codex" | "claude" | null {
  if (cli === null) return null;
  return /codex/iu.test(cli) ? "codex" : /claude/iu.test(cli) ? "claude" : null;
}

/**
 * Claude Code's meters appear only in a stream-json call (`rate_limit_event`), which costs a model call; arbitra makes
 * none to read them, and records only the event that says a limit was reached. So they are not read. Whether a limit a
 * run already waits for has reset is the one exception (`claudeHasRoom`).
 */
export const CLAUDE_NOT_READ: VendorUsage = { state: "not_read", reason: "Claude Code shows its usage windows only in a model call" };

export async function readUsageWindows(options: UsageReadOptions = {}): Promise<UsageWindows> {
  return Object.freeze({ checkedAt: new Date().toISOString(), codex: await readCodexUsage(options), claude: CLAUDE_NOT_READ });
}

/** Claude's cheapest model, asked only whether the subscription answers at all. */
export const CLAUDE_ROOM_MODEL = "claude-haiku-5-5";
/** How long Claude Code has to answer one word; a slower one has not said that it has room. */
export const CLAUDE_ROOM_TIMEOUT_MS = 120_000;

export interface UsageRoomOptions extends UsageReadOptions {
  /** Where the CLIs' last usage limits are kept; the file every call through a CLI uses by default. */
  readonly limits?: CliLimitLedger | null;
}

/**
 * Whether a vendor's usage limit has room now, asked every hour while a run waits for it to reset (run-helper.ts): the
 * limit can reset days before it was due. False also when it could not be learnt, so the run then waits as it did.
 */
export async function hasUsageRoom(vendor: "codex" | "claude", options: UsageRoomOptions = {}): Promise<boolean> {
  return vendor === "codex" ? await codexHasRoom(options) : await claudeHasRoom(options);
}

/** Codex's meters say it for nothing. The limit kept for its calls is then over, or it would refuse the resume until the reset it names. */
async function codexHasRoom(options: UsageRoomOptions): Promise<boolean> {
  const usage = await readCodexUsage(options);
  if (usage.state !== "read" || [usage.fiveHour, usage.week].some((window) => window !== null && window.usedPercent >= 100)) return false;
  const path = defaultLimitLedgerPath(options.lookup ?? ((name) => process.env[name]), process.platform);
  const limits = options.limits === undefined ? path === null ? null : fileLimitLedger(path) : options.limits;
  await limits?.clear("codex-cli").catch(() => undefined);
  return true;
}

/**
 * Claude Code says it only by answering: one word, asked of its cheapest model, with nothing of the project in it. A
 * limit still in force refuses the call, which then uses nothing. A model with a weekly limit of its own can still be out
 * when this one answers; the run then waits for that reset (`RunHelper.#limitStop`).
 */
async function claudeHasRoom(options: UsageRoomOptions): Promise<boolean> {
  const support = cliTransportSupport("claude-code-cli");
  if (support === undefined) return false;
  const registry = new ProviderRegistry([{ id: "room", providerId: "anthropic", transport: support.transport, endpoint: support.endpoint }], { cli: options });
  const runtime = new ProviderInvocationRuntime({
    transports: registry.transports, scheduler: new RateLimitScheduler({ anthropic: { rpm: 60, tpm: 1_000_000, maxConcurrent: 1 } }),
    budget: { reserve: () => ({ allowed: true }), recordActual: () => undefined }, traces: { record: () => undefined },
    continuation: new ContinuationStateStore({ async load() { return null; }, async save() {} }, { enabled: false, now: () => 0 }),
  });
  try {
    await runtime.invoke({ modelId: CLAUDE_ROOM_MODEL, messages: [{ role: "system", content: "Reply with the word ok and nothing else." }, { role: "user", content: "ok?" }], maximumOutputTokens: 1_000 },
      { activityId: "usage-room", providerId: "anthropic", transportId: "room", modelId: CLAUDE_ROOM_MODEL, estimatedTokens: 1_100, maximumRetries: 0, timeoutMs: CLAUDE_ROOM_TIMEOUT_MS, signal: new AbortController().signal });
    return true;
  } catch { return false; } finally { await registry.close(); }
}
