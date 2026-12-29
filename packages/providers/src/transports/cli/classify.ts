import { noUsage, TransportError, withUsage, type TransportUsage } from "../../transport-contract.js";
import type { CliTransportSupport } from "./support.js";

export interface CliFailureContext {
  readonly outputSeen: boolean;
  readonly usage: TransportUsage | null;
  readonly quotaRejected?: boolean;
}

/** A diagnostic may quote model output. Its wording alone says nothing about billing. */
export function classifyCliFailure(support: CliTransportSupport, text: string, exitCode: number | null, now = Date.now(), context?: CliFailureContext): TransportError {
  const usage = context?.usage ?? null;
  const zero = usage === null ? context?.outputSeen === false
    : usage.inputTokens === 0 && usage.outputTokens === 0 && !usage.cacheReadTokens && !usage.cacheWriteTokens;
  return withUsage(classify(support, text, exitCode, now, zero, context?.quotaRejected === true), usage);
}

/**
 * Maps a CLI's own failure text to the shared error classes. A plan's usage allowance
 * exhausted until a reset is QUOTA (retrying before the reset cannot help); a short
 * throttle or overload is RATE_LIMIT with the CLI's retry hint when it gives one.
 */
function classify(support: CliTransportSupport, text: string, exitCode: number | null, now: number, zero: boolean, quotaRejected: boolean): TransportError {
  const detail = cliFailureDetail(text);
  const suffix = detail === "" ? "" : `: ${detail}`;
  if (support.vendor === "gemini" && exitCode === 41 || AUTH_PATTERN.test(text)) {
    const ineligible = /IneligibleTier|no longer supported for Gemini Code Assist|UNSUPPORTED_CLIENT/iu.test(text);
    if (ineligible) return new TransportError("AUTH", `CLI_ACCOUNT_INELIGIBLE: ${support.displayName} no longer serves this Google account's tier (personal Google logins were retired from the Gemini CLI on June 18, 2026). Use the antigravity-cli transport for a personal Google AI subscription, or sign in with a Gemini Code Assist Standard or Enterprise account and export GOOGLE_CLOUD_PROJECT${suffix}`, false);
    return new TransportError("AUTH", `CLI_NOT_LOGGED_IN: ${support.displayName} is not signed in to a subscription. ${support.loginInstruction}${suffix}`, false, null, zero ? noUsage("cli_not_logged_in") : undefined);
  }
  if (MODEL_PATTERN.test(text)) {
    const effort = /requires? --effort/iu.test(text) ? " This model needs an effort level: add effort.params entries such as {\"effort\": \"medium\"} to the profile" : "";
    return new TransportError("INVALID_REQUEST", `CLI_MODEL_UNAVAILABLE: ${support.displayName} refused the configured model: the plan it is signed in to may not include it, or this copy of the CLI is older than the model and does not know it (update the CLI, then try again).${effort}${suffix}`, false, null, zero ? noUsage("cli_model_unavailable") : undefined);
  }
  if (OUTPUT_LIMIT_PATTERN.test(text)) return new TransportError("OUTPUT_LIMIT", `MODEL_OUTPUT_LIMIT_REACHED: ${support.displayName} stopped at the output ceiling${suffix}`, false);
  const rate = RATE_PATTERN.test(text);
  const quota = QUOTA_PATTERN.test(text);
  if ((quota || rate) && (PLAN_PATTERN.test(text) || (quota && !shortThrottle(text)))) {
    const reset = resetTime(text, now);
    return new TransportError("QUOTA", `CLI_USAGE_LIMIT_REACHED: the ${support.displayName} subscription's usage allowance is exhausted${reset === null ? "" : ` until ${new Date(reset).toISOString()}`}${suffix}`, false, reset === null ? null : Math.max(0, reset - now), zero && quotaRejected ? noUsage("cli_usage_limit_refused") : undefined);
  }
  if (rate || quota) return new TransportError("RATE_LIMIT", `CLI_RATE_LIMITED: ${support.displayName} was throttled${suffix}`, true, retryHint(text));
  // Observed live (P20 pilot): the Antigravity CLI ended with "Eligibility check failed: ... UNAVAILABLE (code 503):
  // The service is currently unavailable." It was not recognised, so it was not retried and the run failed.
  if (/\bAPI Error: 5\d\d|\b5\d\d\b.*(?:Internal|Service Unavailable|Bad Gateway)|\((?:code|status) 5\d\d\)|service is (?:currently |temporarily )?unavailable|stream disconnected|ECONNRESET|ETIMEDOUT|ENOTFOUND|network error/iu.test(text)
    // A gRPC status name is upper case; the word in a sentence is not such a status.
    || /\b(?:UNAVAILABLE|DEADLINE_EXCEEDED)\b/u.test(text)) {
    return new TransportError("HTTP", `CLI_UPSTREAM_ERROR: ${support.displayName} could not reach its service${suffix}`, true);
  }
  return new TransportError("HTTP", `CLI_FAILED: ${support.displayName} exited ${exitCode === null ? "without a status" : `with status ${exitCode}`}${suffix}`, false);
}

const AUTH_PATTERN = /not logged in|not signed in|UNAUTHENTICATED|please (?:run )?\/?login|run `?(?:claude|codex) (?:auth )?login|invalid api key|oauth token (?:has )?expired|authentication_error|401 Unauthorized|refresh token|token_expired|Please set an Auth method|Error authenticating|Authentication cancelled|IneligibleTier|no longer supported for Gemini Code Assist|Login with Google/iu;
const MODEL_PATTERN = /model is not supported when using|model_not_found|model[^\n]{0,80}(?:does not exist|not found|is not available|not supported)|invalid model|unknown model|requires? --effort/iu;
const OUTPUT_LIMIT_PATTERN = /exceeded the \d+ output token maximum|exceeded the output token limit|max_output_tokens|Output token limit hit/iu;
const QUOTA_PATTERN = /quota[^\n]{0,40}(?:exhausted|exceeded|reached|used up)|(?:exhausted|exceeded|reached|used up)[^\n]{0,40}quota|usage limit|hit your (?:usage )?limit|limit reached|out of (?:extra )?usage|exhausted your (?:daily )?quota|quota exceeded[^\n]*per ?day|daily (?:request )?limit|weekly limit|credit balance/iu;
const RATE_PATTERN = /rate[ _-]?limit|too many requests|\b429\b|RESOURCE_EXHAUSTED|overloaded|\b529\b/iu;

const PLAN_PATTERN = /usage limit|credit balance|out of (?:extra )?usage|daily|weekly|monthly|per[ _-]?(?:day|week|month)|\b(?:[2-9]|\d{2,})[ -]?(?:hours?|h)\b/iu;

function shortThrottle(text: string): boolean {
  if (/rate[ _-]?limit/iu.test(text)) return true;
  // Google uses "quota exceeded" for both plan exhaustion and per-minute throttles.
  if (!/exceeded[^\n]{0,40}quota|quota[^\n]{0,40}exceeded/iu.test(text)) return false;
  const delay = retryHint(text);
  return /per[ _-]?minute/iu.test(text) || (delay !== null && delay <= 60_000);
}

/** Bounded single-line failure text with anything credential-shaped removed. */
export function cliFailureDetail(text: string): string {
  const lines = text.split(/\r?\n/u).map((line) => line.trim()).filter((line) => line !== "" && !/^at\s/u.test(line) && !line.startsWith("{") && !/^Warning: 256-color/u.test(line));
  const relevant = lines.find((line) => MODEL_PATTERN.test(line) || AUTH_PATTERN.test(line) || QUOTA_PATTERN.test(line) || RATE_PATTERN.test(line) || OUTPUT_LIMIT_PATTERN.test(line)) ?? lines[lines.length - 1] ?? "";
  return relevant.replace(/(sk-(?:ant-[a-z0-9]+-|proj-)?|AIza|ya29\.|eyJ)[A-Za-z0-9_.*-]{6,}/gu, "$1<redacted>")
    .replace(/\b(key|token|secret|code)=[^\s&]+/giu, "$1=<redacted>").replace(/[\w.+-]+@[\w-]+\.[\w.]+/gu, "<email>").slice(0, 300);
}

/** "try again in 2 hours 5 minutes", "retry in 23.5s", "retry after 30 seconds". */
export function retryHint(text: string): number | null {
  const match = /(?:try again|retry|refresh(?:es)?|resets?)(?: after| in)\s+([\d.]+\s*(?:s|sec|secs|seconds?|m|min|mins|minutes?|h|hours?)\b(?:[\s,and]+[\d.]+\s*(?:s|sec|secs|seconds?|m|min|mins|minutes?|h|hours?|d|days?)\b)*)/iu.exec(text);
  if (match?.[1] === undefined) return null;
  let total = 0;
  for (const part of match[1].matchAll(/([\d.]+)\s*([a-z]+)/giu)) {
    const value = Number(part[1]); const unit = (part[2] ?? "").toLowerCase();
    if (!Number.isFinite(value)) return null;
    total += value * (unit.startsWith("d") ? 86_400_000 : unit.startsWith("h") ? 3_600_000 : unit.startsWith("m") ? 60_000 : 1_000);
  }
  return total > 0 ? Math.ceil(total) : null;
}

/**
 * When a plan allowance resets: a relative hint, an epoch (`limit reached|1758900000`), an ISO time, or a clock time
 * on this machine's clock (`try again at 9:33 PM`, `resets 9pm`), taken as its next occurrence.
 */
export function resetTime(text: string, now: number): number | null {
  const epoch = /\|(\d{10})\b/u.exec(text)?.[1] ?? /resets?(?:_?at)?["':\s]+(\d{10})\b/iu.exec(text)?.[1];
  if (epoch !== undefined) return Number(epoch) * 1_000;
  const stated = /\b(?:resets?(?:[ _]?at)?|try again at|until)["': \t]+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))\b/giu;
  for (const match of text.matchAll(stated)) {
    const reset = Date.parse(match[1] ?? "");
    if (reset > now) return reset;
  }
  const relative = retryHint(text);
  if (relative !== null) return now + relative;
  // Observed live (October 21, 2026): the Codex CLI said "You've hit your usage limit. ... try again at 9:33 PM."
  const clock = /(?:try again|resets?)\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(?:([ap])\.?\s?m\b\.?|(?<=:\d{2}))/iu.exec(text);
  if (clock === null) return null;
  const hour = Number(clock[1]) % (clock[3] === undefined ? 24 : 12) + (clock[3]?.toLowerCase() === "p" ? 12 : 0);
  const minute = Number(clock[2] ?? 0);
  if (hour > 23 || minute > 59) return null;
  const at = new Date(now); at.setHours(hour, minute, 0, 0);
  // The limit was reached a moment ago, so a time already past is tomorrow's.
  if (at.getTime() <= now) at.setDate(at.getDate() + 1);
  return at.getTime();
}
