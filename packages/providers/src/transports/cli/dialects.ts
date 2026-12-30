import { setTimeout as delay } from "node:timers/promises";
import { writeFile, mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { TransportError, type TransportRequest, type TransportUsage } from "../../transport-contract.js";
import { redactCliDiagnostic } from "./redact.js";
import type { CliPrompt } from "./prompt.js";
import { classifyCliFailure, cliFailureDetail, type CliFailureContext } from "./classify.js";
import { requireCliTransportSupport, type CliAuthMode, type CliTransportSupport } from "./support.js";

/**
 * Per-vendor invocation: the flags that make each CLI a plain completion engine, the
 * environment it needs to find its own login, and the reader for its event stream. A reader
 * throws from `line` to stop the process at the first forbidden event.
 */
export interface CliInvocationContext {
  readonly request: TransportRequest;
  readonly prompt: CliPrompt;
  /** Empty working directory the CLI runs in. */
  readonly work: string;
  /** arbitra-owned files (system prompt, schema), outside the working directory. */
  readonly control: string;
  /** Isolated home and configuration directory, used only for token authentication. */
  readonly isolatedHome: string;
  readonly auth: CliAuthMode;
  readonly base: Readonly<Record<string, string>>;
  readonly hostHome: string | undefined;
  readonly lookup: (name: string) => string | undefined;
  readonly oauthToken: string | null;
  readonly nativeSchema: boolean;
  readonly timeoutMs: number;
  readonly platform: NodeJS.Platform;
  /** The CLI's own session this call starts (`resume: false`) or continues (`resume: true`), when the dialect keeps
   * sessions (`CliDialect.session`) and the conversation offers tools. Absent: a call that saves no session. */
  readonly session?: { readonly id: string; readonly resume: boolean };
}
export interface CliInvocation { readonly arguments: readonly string[]; readonly environment: Readonly<Record<string, string>>; readonly stdin: string }
export interface CliOutcome { readonly text: string; readonly usage: Partial<TransportUsage>; readonly sessionId: string | null; readonly structured?: unknown }
export interface CliStreamReader {
  /** A rejected window known to apply across models on this login. */
  sharedLimit?(): boolean;
  /** A process may exit while its final diagnostic is still being written. */
  settle?(): Promise<void>;
  line(line: string): void;
  stderr?(chunk: string): void;
  /** The CLI's own session or conversation ID, once the stream has named it. */
  sessionId?(): string | null;
  /** The completed reply, or a classified failure. Called only when the process was not stopped. */
  finish(exitCode: number | null, stderr: string): CliOutcome;
}
export interface CliDialect {
  readonly support: CliTransportSupport;
  /** Whether a response schema is enforced by the CLI itself rather than by the prompt. */
  nativeSchema(request: TransportRequest): boolean;
  prepare(context: CliInvocationContext): Promise<CliInvocation>;
  reader(context: CliInvocationContext, control?: { signal: AbortSignal; stop(error: TransportError): void }): CliStreamReader;
  /** The provider's own notice when it answered in place of the model (a content filter), else null. */
  refusal?(reply: string): string | null;
  /**
   * The CLI stops each model request at `maximumOutputTokens` and the reader fails a reply stopped there. Without it the
   * CLI takes no output ceiling, and the transport refuses a reply whose reported output passes the ceiling.
   */
  readonly enforcesOutputCeiling?: boolean;
  /**
   * A CLI that can continue its own session: a tool turn then sends only the tool results, and the CLI reads the
   * conversation so far from its prompt cache instead of being sent all of it again.
   */
  readonly session?: CliSessions;
}

export interface CliSessions {
  /** Removes what the CLI stored for the session `id` that ran in `work`, once its conversation has ended. */
  forget(work: string, id: string | null, context: Pick<CliInvocationContext, "auth" | "isolatedHome" | "lookup" | "hostHome"> & { startedAt: number; now: number }): Promise<void>;
  /** The usage a continued session reports adds up every turn of the conversation so far, not the turn alone. */
  readonly cumulativeUsage?: boolean;
  /** The CLI stores every call's conversation and has no flag against it, so every call is forgotten when it ends. */
  readonly storesEveryCall?: boolean;
}

/**
 * Gemini's content filter answers in place of the model, as plain text. Observed live (P20 pilot): one discovery
 * unit got this notice three times in a row; read as a reply it was repaired as invalid JSON until the run failed.
 */
export function geminiFilterNotice(reply: string): string | null {
  const text = reply.trim();
  return text.length < 2_000 && text.startsWith("This request was blocked by Gemini's filters.") ? text.slice(0, 500) : null;
}

/**
 * The CLI used, or was set up with, its own agent tools. Nothing the process did is used. A
 * model's own attempt during a reply (`duringReply`) is retried within the usual bounds: every
 * attempt is a fresh process in an empty directory, and the same request usually answers plainly
 * the next time. Observed live (P20 pilot): one Gemini reply in a peer review ran `run_command`,
 * and without a retry that one call failed the whole run. A CLI that starts with tools or MCP
 * servers is a setup fault and is not retried.
 */
export function forbiddenToolUse(support: CliTransportSupport, what: string, duringReply = false): TransportError {
  return new TransportError("MALFORMED_RESPONSE", `CLI_AGENT_TOOL_USE_FORBIDDEN: ${support.displayName} attempted ${what.slice(0, 120)}; the CLI's own agent tools are disabled and nothing it did is trusted`, duringReply);
}

/** Keep incomplete usage distinct from absence. Only complete counts can establish zero. */
function failureUsage(vendor: "claude" | "codex" | "gemini" | "antigravity", raw: unknown): TransportUsage | null {
  if (raw == null) return null;
  const usage = record(raw);
  const readKey = { claude: "cache_read_input_tokens", codex: "cached_input_tokens", gemini: "cached", antigravity: "cache_read_tokens" }[vendor];
  const writeKey = vendor === "claude" ? "cache_creation_input_tokens" : "cache_write_input_tokens";
  const read = count(usage?.[readKey]); const write = count(usage?.[writeKey]);
  const input = count(usage?.["input_tokens"]); const output = count(usage?.["output_tokens"]);
  const total = count(usage?.["total_tokens"]);
  const thinking = vendor === "antigravity" ? count(usage?.["thinking_tokens"]) : null;
  const extraInput = vendor === "claude" || vendor === "antigravity" ? (read ?? 0) + (write ?? 0) : 0;
  const extraOutput = input !== null && output !== null && total === input + output ? 0 : thinking ?? 0;
  const incomplete = (usage?.[readKey] !== undefined && read === null) || (usage?.[writeKey] !== undefined && write === null);
  const inconsistent = input === 0 && output === 0 && extraInput === 0 && extraOutput === 0 && [read, write, total, thinking].some((value) => value !== null && value > 0);
  return { inputTokens: input === null || incomplete || inconsistent ? null : input + extraInput,
    outputTokens: output === null ? null : output + extraOutput, cacheReadTokens: read, cacheWriteTokens: write };
}

/** A clean exit without the CLI's completion event is unreadable output, not a service failure. */
function incomplete(support: CliTransportSupport, exitCode: number | null, failureText: string, context: CliFailureContext): TransportError {
  if (exitCode === 0 && failureText.trim() === "") return new TransportError("MALFORMED_RESPONSE", `CLI_EVENT_STREAM_INVALID: ${support.displayName} exited without a completion event`, false);
  return classifyCliFailure(support, failureText, exitCode, undefined, context);
}

function record(value: unknown): Record<string, unknown> | null { return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null; }
function count(value: unknown): number | null { return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null; }
function text(value: unknown): string | null { return typeof value === "string" ? value : null; }
function parseLine(line: string): Record<string, unknown> | null { try { return record(JSON.parse(line)); } catch { return null; } }
function effortParameter(request: TransportRequest, support: CliTransportSupport, allowed: Readonly<Record<string, (value: unknown) => boolean>>): Readonly<Record<string, string | number>> {
  const result: Record<string, string | number> = {};
  for (const [key, value] of Object.entries(request.effortParams ?? {})) {
    const valid = allowed[key];
    if (valid === undefined || !valid(value)) throw new TransportError("INVALID_REQUEST", `CLI_EFFORT_PARAMETER_UNSUPPORTED: ${support.displayName} accepts effort parameters ${Object.keys(allowed).join(", ") || "none"}; ${key} is not usable`, false);
    result[key] = value as string | number;
  }
  return result;
}

const CLAUDE = requireCliTransportSupport("claude-code-cli");
const CODEX = requireCliTransportSupport("codex-cli");
const GEMINI = requireCliTransportSupport("gemini-cli");
const ANTIGRAVITY = requireCliTransportSupport("antigravity-cli");

/** What keeps Claude Code to itself: no tools, no MCP servers, and none of the operator's settings, CLAUDE.md, skills, plugins or hooks. Every call has these, and so has the one that asks for its models. */
export const CLAUDE_ISOLATION: readonly string[] = Object.freeze(["--tools", "", "--strict-mcp-config", "--mcp-config", "{\"mcpServers\":{}}", "--setting-sources", "", "--safe-mode"]);
/** No update, telemetry, memory or terminal title from a Claude Code arbitra runs. */
export const CLAUDE_QUIET: Readonly<Record<string, string>> = Object.freeze({
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1", DISABLE_TELEMETRY: "1", DISABLE_ERROR_REPORTING: "1",
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", CLAUDE_CODE_DISABLE_TERMINAL_TITLE: "1",
});

/** Claude Code saves no session unless the call starts one (`--session-id`) or continues one (`--resume`). */
function sessionArguments(session: CliInvocationContext["session"]): readonly string[] {
  return session === undefined ? ["--no-session-persistence"] : session.resume ? ["--resume", session.id] : ["--session-id", session.id];
}

/**
 * Claude Code in print mode. `--tools ""` removes every built-in tool, `--safe-mode` disables
 * CLAUDE.md, skills, plugins, hooks and MCP, `--setting-sources ""` ignores settings files,
 * and the system prompt is replaced outright. Thinking is off unless requested, and an
 * output-ceiling stop is fatal: Claude Code would otherwise ask the model to continue.
 */
export const claudeCodeDialect: CliDialect = {
  support: CLAUDE,
  // CLAUDE_CODE_MAX_OUTPUT_TOKENS becomes each model request's max_tokens (lowered further only to the model's own
  // cap). The usage Claude Code reports adds up every request of a call, two for a native schema, so it is not checked.
  enforcesOutputCeiling: true,
  // Claude Code keeps a session per working directory under its configuration directory, in projects/<the
  // directory with every other character a dash>.
  session: { async forget(work, _id, context) {
    const configuration = context.auth === "oauth_token" ? join(context.isolatedHome, ".claude") : context.lookup("CLAUDE_CONFIG_DIR") ?? (context.hostHome === undefined ? undefined : join(context.hostHome, ".claude"));
    if (configuration !== undefined) await rm(join(configuration, "projects", work.replace(/[^a-zA-Z0-9]/gu, "-")), { recursive: true, force: true });
  } },
  nativeSchema: (request) => request.responseSchema !== undefined && (request.tools?.length ?? 0) === 0,
  async prepare(context) {
    const effort = effortParameter(context.request, CLAUDE, { effort: (value) => typeof value === "string" && ["low", "medium", "high", "xhigh", "max"].includes(value), thinkingTokens: (value) => count(value) !== null });
    await writeFile(join(context.control, "system.md"), context.prompt.system, { mode: 0o600 });
    const token = context.auth === "oauth_token";
    if (token) await mkdir(join(context.isolatedHome, ".claude"), { recursive: true, mode: 0o700 });
    const environment: Record<string, string> = {
      ...context.base,
      ...(token ? { HOME: context.isolatedHome, CLAUDE_CONFIG_DIR: join(context.isolatedHome, ".claude"), CLAUDE_CODE_OAUTH_TOKEN: context.oauthToken ?? "" }
        : { ...(context.lookup("CLAUDE_CONFIG_DIR") === undefined ? {} : { CLAUDE_CONFIG_DIR: context.lookup("CLAUDE_CONFIG_DIR") ?? "" }) }),
      CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(context.request.maximumOutputTokens),
      MAX_THINKING_TOKENS: String(effort["thinkingTokens"] ?? 0),
      ...CLAUDE_QUIET,
    };
    const schema = context.nativeSchema && context.request.responseSchema !== undefined ? ["--json-schema", JSON.stringify(context.request.responseSchema)] : [];
    return {
      arguments: ["-p", "--output-format", "stream-json", "--verbose", "--model", context.request.modelId, ...CLAUDE_ISOLATION, ...sessionArguments(context.session), "--disable-slash-commands", "--system-prompt-file", join(context.control, "system.md"),
        ...(typeof effort["effort"] === "string" ? ["--effort", effort["effort"]] : []), ...schema],
      environment, stdin: context.prompt.body,
    };
  },
  reader(context) {
    const allowedTools = context.nativeSchema ? ["StructuredOutput"] : [];
    let result: Record<string, unknown> | null = null; let rejected: string | null = null; let shared = false; let sessionId: string | null = null;
    let lastText: string | null = null; let outputSeen = false;
    return {
      sharedLimit: () => shared,
      line(line) {
        const event = parseLine(line);
        if (event === null) return;
        sessionId = text(event["session_id"]) ?? sessionId;
        if (event["type"] === "system" && event["subtype"] === "init") {
          const tools = Array.isArray(event["tools"]) ? event["tools"].map(String) : [];
          const unexpected = tools.filter((tool) => !allowedTools.includes(tool));
          if (unexpected.length > 0) throw forbiddenToolUse(CLAUDE, `to start with tools ${unexpected.join(", ")}`);
          if (Array.isArray(event["mcp_servers"]) && event["mcp_servers"].length > 0) throw forbiddenToolUse(CLAUDE, "to start with MCP servers");
          const keySource = text(event["apiKeySource"]);
          if (context.auth === "subscription_login" && keySource !== null && keySource !== "none") {
            throw new TransportError("AUTH", `CLI_API_KEY_IN_USE: Claude Code reported API-key authentication (${keySource.slice(0, 40)}) in subscription mode; nothing was sent on a key`, false);
          }
        }
        if (event["type"] === "assistant") {
          outputSeen = true;
          const message = record(event["message"]);
          if (event["error"] === "max_output_tokens" || event["api_error"] === "max_output_tokens") throw new TransportError("OUTPUT_LIMIT", "MODEL_OUTPUT_LIMIT_REACHED: Claude Code stopped at maximumOutputTokens", false);
          for (const part of Array.isArray(message?.["content"]) ? message["content"] as unknown[] : []) {
            const content = record(part);
            if (content?.["type"] === "tool_use" && !allowedTools.includes(String(content["name"]))) throw forbiddenToolUse(CLAUDE, `tool ${String(content["name"])}`, true);
            if (content?.["type"] === "text") lastText = text(content["text"]);
          }
        }
        // Claude Code answers an output-ceiling stop by asking the model to continue; that
        // would spend more of the plan on an answer arbitra has already rejected.
        if (event["type"] === "user" && event["isSynthetic"] === true && /output token limit/iu.test(JSON.stringify(event["message"] ?? ""))) {
          throw new TransportError("OUTPUT_LIMIT", "MODEL_OUTPUT_LIMIT_REACHED: Claude Code stopped at maximumOutputTokens", false);
        }
        if (event["type"] === "rate_limit_event") {
          const info = record(event["rate_limit_info"]);
          if (info?.["status"] === "rejected") {
            const type = info["rateLimitType"];
            shared = type === "five_hour" || type === "seven_day";
            rejected = `usage limit reached (${String(type ?? "plan")})|${String(count(info["resetsAt"]) ?? "")}`;
          }
        }
        if (event["type"] === "result") result = event;
      },
      finish(exitCode, stderr) {
        if (result === null) throw incomplete(CLAUDE, exitCode, `${rejected ?? ""}\n${stderr}`, { outputSeen, usage: null });
        const resultText = text(result["result"]);
        if (result["is_error"] === true || exitCode !== 0) {
          // A failed process can echo the audit answer as its result. Only CLI diagnostics
          // can establish that the account needs attention or the plan is exhausted.
          const diagnostic = result["is_error"] === true && resultText?.trim() !== lastText?.trim() ? resultText : null;
          const errors = Array.isArray(result["errors"]) ? result["errors"] : [result["errors"]];
          const details = [result["error"], ...errors].map((error) => text(error) ?? text(record(error)?.["message"]));
          const failure = [rejected, ...details, result["subtype"], result["api_error_status"], diagnostic, stderr].join("\n");
          throw classifyCliFailure(CLAUDE, failure, exitCode, undefined,
            { outputSeen: outputSeen || result["structured_output"] != null, usage: failureUsage("claude", result["usage"]), quotaRejected: rejected !== null });
        }
        const reply = resultText ?? lastText ?? "";
        const usage = record(result["usage"]);
        const input = count(usage?.["input_tokens"]); const read = count(usage?.["cache_read_input_tokens"]); const write = count(usage?.["cache_creation_input_tokens"]);
        const complete = usage !== null && (usage["cache_read_input_tokens"] === undefined || read !== null) && (usage["cache_creation_input_tokens"] === undefined || write !== null);
        return { text: reply, sessionId, ...(result["structured_output"] === undefined ? {} : { structured: result["structured_output"] }),
          usage: { inputTokens: input === null || !complete ? null : input + (read ?? 0) + (write ?? 0), outputTokens: count(usage?.["output_tokens"]), cacheReadTokens: read, cacheWriteTokens: write } };
      },
    };
  },
};

/** Codex agent features that expose tools or load outside instructions. None may run. */
export const CODEX_DISABLED_FEATURES: readonly string[] = Object.freeze(["shell_tool", "unified_exec", "apps", "plugins", "browser_use", "browser_use_external", "computer_use", "image_generation",
  "multi_agent", "view_image", "hooks", "skill_search", "tool_suggest", "goals", "sleep_tool", "in_app_browser", "shell_snapshot", "workspace_dependencies", "remote_plugin", "skill_mcp_dependency_install"]);
const CODEX_ALLOWED_ITEMS = new Set(["agent_message", "reasoning", "error"]);

/** Try every session artifact even if another is locked. */
async function removeArtifacts(paths: readonly string[], recursive: boolean, failures: unknown[] = []): Promise<void> {
  const results = await Promise.allSettled(paths.map((path) => rm(path, { recursive, force: true })));
  for (const result of results) if (result.status === "rejected") failures.push(result.reason);
  if (failures.length) throw new AggregateError(failures, "CLI session cleanup failed");
}

/** The local date Codex names a session folder by: year, month, day. */
function codexDay(day: Date): readonly string[] {
  return [String(day.getFullYear()), String(day.getMonth() + 1).padStart(2, "0"), String(day.getDate()).padStart(2, "0")];
}

/**
 * `codex exec` with no user config or rules, the read-only sandbox, approvals never granted and
 * every optional tool feature disabled. Codex still declares a few built-in functions that cannot
 * be switched off, so any command, file, MCP, search or collaboration item in the event stream
 * stops the process and fails the call. A call saves no session (`--ephemeral`) unless it starts
 * one, and a tool turn continues it with `codex exec resume`. Codex's own databases (thread index,
 * logs) go to the call's control directory, so arbitra's calls never enter the operator's. Codex
 * takes no output ceiling (0.162.1 has no flag or setting for one), so the transport refuses a
 * reply reported past `maximumOutputTokens`.
 */
export const codexDialect: CliDialect = {
  support: CODEX,
  // Codex keeps a session as one rollout file under its home, sessions/<year>/<month>/<day>/rollout-<time>-<thread>.jsonl,
  // by the local date it started. A continued conversation may span several days. Measured on
  // 0.162.1 (October 14, 2026): a continued turn read 98% of its prompt from the cache, and the usage it reports adds
  // up every turn of the thread so far.
  session: { cumulativeUsage: true, async forget(_work, id, context) {
    if (id === null || !/^[A-Za-z0-9-]{1,80}$/u.test(id)) return;
    const home = context.lookup("CODEX_HOME") ?? (context.hostHome === undefined ? undefined : join(context.hostHome, ".codex"));
    if (home === undefined) return;
    // The child may use a different local zone. Walk calendar days, including a day on either side.
    const day = new Date(Math.min(context.startedAt, context.now));
    const end = new Date(Math.max(context.startedAt, context.now));
    day.setHours(12, 0, 0, 0); end.setHours(12, 0, 0, 0);
    day.setDate(day.getDate() - 1); end.setDate(end.getDate() + 1);
    const paths: string[] = []; const failures: unknown[] = [];
    for (; day <= end; day.setDate(day.getDate() + 1)) {
      const directory = join(home, "sessions", ...codexDay(day));
      try {
        for (const name of await readdir(directory)) {
          if (name.startsWith("rollout-") && name.endsWith(`-${id}.jsonl`)) paths.push(join(directory, name));
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") failures.push(error);
      }
    }
    await removeArtifacts(paths, false, failures);
  } },
  nativeSchema: (request) => request.responseSchema !== undefined && (request.tools?.length ?? 0) === 0,
  async prepare(context) {
    const effort = effortParameter(context.request, CODEX, { effort: (value) => typeof value === "string" && ["minimal", "low", "medium", "high", "xhigh", "max"].includes(value) });
    const schemaPath = join(context.control, "schema.json");
    if (context.nativeSchema) await writeFile(schemaPath, JSON.stringify(context.request.responseSchema), { mode: 0o600 });
    const codexHome = context.lookup("CODEX_HOME");
    const state = join(context.control, "codex-state");
    await mkdir(state, { recursive: true, mode: 0o700 });
    // The system text replaces Codex's own agent instructions. Codex 0.162 ignores `base_instructions` (it says so as
    // an error item and goes on without the text: observed October 14, 2026, a secret word given there was unknown to
    // the model), so every Codex call of the P20 pilot ran without arbitra's instructions; `model_instructions_file`
    // carries them, and leaves out about 4,200 tokens of Codex's own prompt a call.
    const instructions = join(context.control, "instructions.md");
    await writeFile(instructions, context.prompt.system, { mode: 0o600 });
    const toml = (value: string) => JSON.stringify(value);
    const shared = ["--ignore-user-config", "--ignore-rules", "--skip-git-repo-check", "--json", "--model", context.request.modelId, ...CODEX_DISABLED_FEATURES.flatMap((feature) => ["--disable", feature]),
      "-c", "web_search=\"disabled\"", "-c", "project_doc_max_bytes=0", "-c", "include_environment_context=false", "-c", "include_apps_instructions=false",
      "-c", "include_permissions_instructions=false", "-c", "include_collaboration_mode_instructions=false", "-c", "approval_policy=\"never\"", "-c", "mcp_servers={}",
      "-c", `model_instructions_file=${toml(instructions)}`,
      ...(typeof effort["effort"] === "string" ? ["-c", `model_reasoning_effort=${toml(effort["effort"])}`] : [])];
    // `exec resume` takes neither --sandbox nor --cd: the sandbox is set as configuration, and the process already runs
    // in the session's working directory.
    const commandArguments = context.session?.resume === true ? ["exec", "resume", ...shared, "-c", "sandbox_mode=\"read-only\"", context.session.id, "-"]
      : ["exec", ...(context.session === undefined ? ["--ephemeral"] : []), "--sandbox", "read-only", "--color", "never", "--cd", context.work, ...shared,
        ...(context.nativeSchema ? ["--output-schema", schemaPath] : []), "-"];
    return {
      arguments: commandArguments,
      environment: { ...context.base, ...(codexHome === undefined ? {} : { CODEX_HOME: codexHome }), CODEX_SQLITE_HOME: state },
      stdin: context.prompt.body,
    };
  },
  reader() {
    let outputSeen = false; let threadId: string | null = null; let reply: string | null = null; let usage: Record<string, unknown> | null = null;
    let completed = false; const failures: string[] = [];
    return {
      sessionId: () => threadId,
      line(line) {
        const event = parseLine(line);
        if (event === null) return;
        if (event["type"] === "thread.started") threadId = text(event["thread_id"]);
        if (typeof event["type"] === "string" && event["type"].startsWith("item.")) {
          const item = record(event["item"]);
          const kind = String(item?.["type"] ?? "unknown");
          if (kind === "agent_message" || kind === "reasoning") outputSeen = true;
          if (!CODEX_ALLOWED_ITEMS.has(kind)) throw forbiddenToolUse(CODEX, `a ${kind} item`, true);
          // A setting Codex ignores changes what the model is told without failing the call: it is a setup fault.
          const notice = kind === "error" ? text(item?.["message"]) ?? "" : "";
          if (/unrecognized configuration setting|is ignored/iu.test(notice)) throw new TransportError("INVALID_REQUEST", `CLI_CONFIGURATION_IGNORED: Codex ignored a setting arbitra relies on: ${notice.replace(/\s+/gu, " ").slice(0, 240)}`, false);
          if (kind === "agent_message" && event["type"] === "item.completed") reply = text(item?.["text"]);
        }
        if (event["type"] === "turn.completed") { completed = true; usage = record(event["usage"]); }
        if (event["type"] === "turn.failed") failures.push(text(record(event["error"])?.["message"]) ?? "turn failed");
        if (event["type"] === "error") failures.push(text(event["message"]) ?? "error");
      },
      finish(exitCode, stderr) {
        if (!completed || reply === null || exitCode !== 0) throw incomplete(CODEX, exitCode, `${failures.join("\n")}\n${stderr}`, { outputSeen, usage: failureUsage("codex", usage) });
        const read = count(usage?.["cached_input_tokens"]);
        return { text: reply, sessionId: threadId,
          usage: { inputTokens: count(usage?.["input_tokens"]), outputTokens: count(usage?.["output_tokens"]), cacheReadTokens: read, cacheWriteTokens: count(usage?.["cache_write_input_tokens"]) } };
      },
    };
  },
};

/** Appended to the stdin prompt by Gemini's headless flag. */
export const GEMINI_PROMPT_SUFFIX = "(End of input. Write your reply now.)";

/**
 * Gemini CLI headless with stream-json events. Workspace settings in the empty working
 * directory register no tools, allow no MCP server, disable hooks, skills, agents and memory,
 * and point context loading at a file that never exists; the system prompt is replaced
 * through GEMINI_SYSTEM_MD and extensions are disabled on the command line. No output ceiling
 * is set: a `modelConfigs` override could carry `maxOutputTokens`, but the CLI accepts a reply
 * cut there as complete, so the transport refuses a reply reported past the ceiling instead.
 */
export const geminiDialect: CliDialect = {
  support: GEMINI,
  nativeSchema: () => false,
  async prepare(context) {
    effortParameter(context.request, GEMINI, {});
    await writeFile(join(context.control, "system.md"), context.prompt.system, { mode: 0o600 });
    await mkdir(join(context.work, ".gemini"), { recursive: true });
    await writeFile(join(context.work, ".gemini", "settings.json"), JSON.stringify(GEMINI_WORKSPACE_SETTINGS), { mode: 0o600 });
    const project = context.lookup("GOOGLE_CLOUD_PROJECT");
    return {
      arguments: ["--output-format", "stream-json", "--approval-mode", "plan", "--extensions", "none", "--model", context.request.modelId, "--prompt", GEMINI_PROMPT_SUFFIX],
      environment: { ...context.base, GEMINI_SYSTEM_MD: join(context.control, "system.md"), GEMINI_CLI_TRUST_WORKSPACE: "true", GEMINI_CLI_NO_RELAUNCH: "true", NO_BROWSER: "true",
        ...(project === undefined ? {} : { GOOGLE_CLOUD_PROJECT: project }) },
      stdin: context.prompt.body,
    };
  },
  reader() {
    let lostEvent = false;
    let sessionId: string | null = null; let reply = ""; let result: Record<string, unknown> | null = null; const failures: string[] = [];
    return {
      line(line) {
        const event = parseLine(line);
        if (event === null) {
          if (line.trimStart().startsWith("{") || /"type"\s*:/u.test(line)) lostEvent = true;
          return;
        }
        if (event["type"] === "init") sessionId = text(event["session_id"]);
        if (event["type"] === "tool_use" || event["type"] === "tool_result") throw forbiddenToolUse(GEMINI, `tool ${String(event["tool_name"] ?? event["tool_id"] ?? "unknown")}`, true);
        if (event["type"] === "message" && event["role"] === "assistant") reply += text(event["content"]) ?? "";
        if (event["type"] === "error") failures.push(text(event["message"]) ?? "error");
        if (event["type"] === "result") result = event;
      },
      finish(exitCode, stderr) {
        if (result === null || result["status"] !== "success" || exitCode !== 0) {
          throw incomplete(GEMINI, exitCode, `${failures.join("\n")}\n${text(record(result?.["error"])?.["message"]) ?? ""}\n${stderr}`, { outputSeen: reply !== "", usage: failureUsage("gemini", result?.["stats"]) });
        }
        // The result has no authoritative copy of the answer to repair a missing delta.
        if (lostEvent) throw new TransportError("MALFORMED_RESPONSE", "CLI_EVENT_STREAM_INVALID: Gemini CLI lost a response event", true,
          null, undefined, null, failureUsage("gemini", result["stats"]));
        const stats = record(result["stats"]);
        return { text: reply, sessionId, usage: { inputTokens: count(stats?.["input_tokens"]), outputTokens: count(stats?.["output_tokens"]), cacheReadTokens: count(stats?.["cached"]), cacheWriteTokens: null } };
      },
    };
  },
};

export const GEMINI_WORKSPACE_SETTINGS = Object.freeze({
  tools: { core: ["arbitra-no-tools"] }, mcp: { allowed: ["arbitra-no-mcp"] }, mcpServers: {},
  context: { fileName: "ARBITRA_NO_CONTEXT_FILE.md", includeDirectoryTree: false },
  hooksConfig: { enabled: false }, skills: { enabled: false }, experimental: { enableAgents: false, autoMemory: false },
});

/**
 * Largest prompt, in UTF-8 bytes, the Antigravity CLI takes whole. It keeps only the first
 * 191,580 bytes of a prompt and silently replaces the rest with "<truncated N bytes>",
 * whether the prompt is the `-p` argument (measured live on agy 1.2.14, macOS) or a
 * stream-json message on stdin (agy 1.3.3, Windows).
 */
export const ANTIGRAVITY_PROMPT_LIMIT = 190_000;

/** The largest prompt, in UTF-8 bytes, a transport takes whole, when it has such a limit. Whatever a run counts
 * as a token, a prompt over this is refused by the transport, so sizing has to keep under it. */
export function promptByteLimit(transport: string): number | null { return transport === "antigravity-cli" ? ANTIGRAVITY_PROMPT_LIMIT : null; }

/**
 * stderr notices of a tool call soft-denied in headless mode (the run otherwise continues and exits 0). A notice names
 * the tool, command or action; an ordinary "permission denied" from the system (EACCES on a cache folder, a keyring
 * warning) is not one.
 */
const ANTIGRAVITY_DENIAL = /\b(?:tool|command|action)\b[^\n]{0,120}\b(?:denied|requires? (?:approval|permission)|not (?:approved|permitted|allowed))|\bsoft[- ]denied\b|approval required/iu;
/**
 * Step types of a plain answer (observed live on agy 1.2.11); any other step is agent tool use. A continued
 * conversation (`--conversation`) starts with the CLI's own `system_message` notice (agy 1.3.5, October 19, 2026:
 * "All your subagents and background tasks have been stopped due to server restart. ..."), which is not tool use.
 * Taken for tool use, it failed every continued tool turn of the P20 pilot, which was then sent whole again.
 */
const ANTIGRAVITY_STEPS = new Set(["user_input", "agent_response", "finish", "thinking", "reasoning", "planner_response", "system_message"]);
/**
 * agy 1.4.7 streams a step of type `unknown` between the user input and the answer of every plain reply (observed live,
 * October 26, 2026, macOS: DONE in 0.0003 s, with nothing but its index, state and duration). Taken for tool use, it
 * failed every Gemini call of a run. Only that bare shape passes: an `unknown` step that names a tool or carries any
 * other field is still tool use.
 */
const ANTIGRAVITY_BARE_STEP_FIELDS = new Set(["conversation_id", "step_index", "state", "step_type", "duration_seconds"]);
function antigravityBareUnknownStep(step: string, payload: Record<string, unknown> | null): boolean {
  return step === "unknown" && payload !== null && Object.keys(payload).every((key) => ANTIGRAVITY_BARE_STEP_FIELDS.has(key));
}

/**
 * The text the CLI stored for one step of a conversation, as lines, or none when it cannot
 * be read. The stream names an `error_message` step without saying what failed (observed live
 * on agy 1.3.3: {"step_index":2,"state":"DONE","step_type":"error_message","duration_seconds":0}).
 * The reason is only in the CLI's own conversation database, as the readable runs of a protobuf
 * payload. The row can trail the event, so the read is tried for up to half a second. `held` says what a payload with
 * no readable reason held, for the call's record: the database is removed once the call ends, so a layout a new CLI
 * version brings can only be diagnosed from that record.
 */
interface StepText { readonly lines: readonly string[]; readonly held: string | null }
function antigravityStepText(home: string | undefined, step: Record<string, unknown> | null): StepText | null {
  const conversation = text(step?.["conversation_id"]); const index = count(step?.["step_index"]);
  if (home === undefined || conversation === null || !/^[A-Za-z0-9-]{1,80}$/u.test(conversation) || index === null) return null;
  let held: string | null = null;
  try {
    const database = new DatabaseSync(join(home, ".gemini", "antigravity-cli", "conversations", `${conversation}.db`), { readOnly: true });
    try {
      const row = database.prepare("SELECT step_payload FROM steps WHERE idx = ?").get(index);
      const payload = row?.["step_payload"];
      if (!(payload instanceof Uint8Array)) return { lines: [], held };
      const decoded = Buffer.from(payload).toString("latin1");
      // Identifiers of the conversation and its trajectory are readable runs too, and so is a bare hex identifier
      // (agy 1.4.7, observed live October 26, 2026: "8e2810e05a27466393bf43ac8c6e7157" was the only run, and it was
      // reported as the reason). None of them is the reason.
      const lines = (decoded.match(/[\x20-\x7e]{12,}/gu) ?? []).filter((run) => !/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-/u.test(run) && !/^.{0,2}[0-9a-f]{24,}.{0,2}$/iu.test(run));
      if (lines.length > 0) return { lines, held: null };
      held = `the step held ${payload.byteLength} bytes; readable: ${(decoded.match(/[\x20-\x7e]{4,}/gu) ?? []).join(" | ") || "none"}`.slice(0, 160);
    } finally { database.close(); }
  } catch { /* No database, or not this layout: the reason stays unknown. */ }
  return { lines: [], held };
}

/**
 * The CLI's own step for a model call that failed, which is not tool use. Observed live on agy
 * 1.3.3 (P20 pilot, four of four such steps): Gemini 3.8 Flash passed its 65,536 output tokens,
 * thinking included, and the step read "Your previous response was cut off because it exceeded
 * the output token limit. Please continue from where you left off". The reason is classified
 * like any CLI failure. The CLI would go on to retry by itself; arbitra stops it instead, so a
 * reply continued past the output limit is never accepted.
 */
function antigravityModelFailure({ lines, held }: StepText): TransportError {
  // An unread or unrecognised failure is retried within the usual bounds, as the CLI itself would retry it.
  if (lines.length === 0) return new TransportError("HTTP", `CLI_MODEL_CALL_FAILED: the Antigravity CLI reported a failed model call and its reason could not be read${held === null ? "" : ` (${cliFailureDetail(held)})`}`, true);
  const failure = classifyCliFailure(ANTIGRAVITY, lines.join("\n"), 1);
  return failure.message.startsWith("CLI_FAILED") ? new TransportError("HTTP", `CLI_MODEL_CALL_FAILED: the Antigravity CLI reported a failed model call: ${cliFailureDetail(lines.join(" "))}`, true) : failure;
}

/** What the Antigravity CLI keeps of one conversation under its home: the database, the agent's notes and annotations. */
function antigravityConversationFiles(home: string, id: string): readonly string[] {
  const root = join(home, ".gemini", "antigravity-cli");
  return [...["", "-wal", "-shm", "-journal"].map((suffix) => join(root, "conversations", `${id}.db${suffix}`)), join(root, "brain", id), join(root, "annotations", `${id}.pbtxt`), join(root, "implicit", `${id}.pb`)];
}

/**
 * Gemini's backend refusing a native function call the model began, which arbitra never offers. Observed live
 * (November 10, 2026, agy 1.5.4, Gemini 3.8 Flash high, memoria's audit on production-audit 2.1.0): 6 of 10 first
 * discovery turns ended "Your previous response contained an improperly formatted function call: Malformed function
 * call: ... Function call is empty", three attempts each, after the model had written a complete tool-call envelope as
 * its text. Replayed alone, the same request did it again with the envelope whole in the result's `response`.
 */
const MALFORMED_FUNCTION_CALL = /improperly formatted function call|Malformed function call/iu;

/**
 * The failure such a call ends with when no whole reply survives it: a reply the model wrote wrong, not a machine, an
 * account or an outage, so its own code (`CLI_MALFORMED_FUNCTION_CALL`) lets a finder go on past it. The CLI retries by
 * itself after the error step and may still end the call ERROR (observed live November 10: 27 deltas, the error, then
 * 811 more), so the call is followed to its end rather than stopped at the step.
 */
function malformedFunctionCall(failure: TransportError): TransportError {
  return new TransportError("MALFORMED_RESPONSE", failure.message.replace(/^CLI_MODEL_CALL_FAILED:/u, "CLI_MALFORMED_FUNCTION_CALL:"), true);
}

function antigravityUsage(envelope: Record<string, unknown>): TransportUsage {
  const usage = record(envelope["usage"]);
  const input = count(usage?.["input_tokens"]); const output = count(usage?.["output_tokens"]); const thinking = count(usage?.["thinking_tokens"]);
  const read = count(usage?.["cache_read_tokens"]);
  // agy 1.3.3 counts thinking inside output_tokens (total_tokens is input_tokens + output_tokens, observed
  // live); adding it again nearly doubled Gemini's reported output. Where the total does not show that,
  // thinking is added: over-counting keeps the run budget conservative.
  const thinkingInOutput = input !== null && output !== null && count(usage?.["total_tokens"]) === input + output;
  // input_tokens leaves out what was read from the cache (agy 1.3.5, observed live: a continued turn added 6,755
  // input tokens and 21,246 cache reads), so the prompt is the two together, as for the other CLIs.
  return { inputTokens: input === null ? null : input + (read ?? 0), outputTokens: output === null ? null : output + (thinkingInOutput ? 0 : thinking ?? 0), cacheReadTokens: read, cacheWriteTokens: null };
}

/**
 * The reply of a call whose model wrote its whole answer as text before the CLI reported the malformed function call:
 * accepted only when that text is one complete JSON value (a tool-call envelope or a final answer), so a reply cut
 * short by the failure still fails the call as before.
 */
function answeredBeforeFunctionCallFailure(envelope: Record<string, unknown>, streamed: string, conversation: string | null, failure: TransportError): CliOutcome {
  const reply = text(envelope["response"])?.trim() || streamed.trim();
  try { JSON.parse(reply); } catch { throw failure; }
  return { text: reply, sessionId: text(envelope["conversation_id"]) ?? conversation, usage: antigravityUsage(envelope) };
}

/**
 * Antigravity CLI (`agy`), Google's CLI for personal Google AI subscriptions, in headless
 * print mode with stream-json events. It has no documented system-prompt flag, so the engine
 * preamble and system text lead the prompt; `--sandbox` confines it, permissions are never
 * skipped, and tool steps in the stream or soft-denied tool notices on stderr fail the call.
 * A stream-json message on stdin keeps prompts out of process arguments on every platform.
 * The CLI reads the response schema from a private file in the control directory. A tool turn
 * continues the conversation (`--conversation`) with the tool results alone. The CLI takes no
 * output ceiling (agy 1.4.7 has no flag for one), so the transport refuses a reply reported past
 * `maximumOutputTokens`; only the model's own limit, where the CLI's error step stops the call, and
 * the timeout bound what it writes.
 */
export const antigravityDialect: CliDialect = {
  support: ANTIGRAVITY,
  refusal: geminiFilterNotice,
  // The CLI stores every conversation in the operator's home, one to two megabytes each (observed: 1.2 GB after the
  // P20 pilot's calls), and has no flag against it, so every call's conversation is removed once it has ended.
  // Measured on 1.3.5 (October 14, 2026): a continued turn read 21,246 tokens from the cache where the first read
  // none, and its usage, duration and turn count add up every turn of the conversation so far.
  session: { cumulativeUsage: true, storesEveryCall: true, async forget(_work, id, context) {
    if (id === null || !/^[A-Za-z0-9-]{1,80}$/u.test(id) || context.hostHome === undefined) return;
    await removeArtifacts(antigravityConversationFiles(context.hostHome, id), true);
  } },
  nativeSchema: (request) => request.responseSchema !== undefined && (request.tools?.length ?? 0) === 0,
  async prepare(context) {
    const effort = effortParameter(context.request, ANTIGRAVITY, { effort: (value) => typeof value === "string" && ["low", "medium", "high", "max"].includes(value) });
    // A continued conversation already holds the instructions; its turn sends the tool results alone.
    const continued = context.session?.resume === true ? context.session.id : null;
    const prompt = continued === null ? `${context.prompt.system}\n\n${context.prompt.body}` : context.prompt.body;
    const bytes = Buffer.byteLength(prompt, "utf8");
    if (bytes > ANTIGRAVITY_PROMPT_LIMIT) throw new TransportError("INVALID_REQUEST", `CLI_PROMPT_TOO_LARGE: the Antigravity CLI keeps at most ${ANTIGRAVITY_PROMPT_LIMIT} bytes of a prompt (it silently drops the rest of a longer one); this request has ${bytes}. Lower limits.contextTokens for profiles on this endpoint (see docs/setup.md) or use another transport for this role`, false);
    const passthrough = Object.fromEntries(["DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR"].flatMap((name) => { const value = context.lookup(name); return value === undefined || value === "" ? [] : [[name, value]]; }));
    const schemaPath = join(context.control, "schema.json");
    if (context.nativeSchema) await writeFile(schemaPath, JSON.stringify(context.request.responseSchema), { mode: 0o600 });
    return {
      // Effort is usually part of the model slug (gemini-3.8-flash-low); a bare slug such as
      // gemini-3.8-flash needs effort.params {"effort": ...} or the CLI refuses the selection.
      arguments: ["--input-format", "stream-json", "--output-format", "stream-json", ...(continued === null ? [] : ["--conversation", continued]),
        "--model", context.request.modelId, ...(typeof effort["effort"] === "string" ? ["--effort", effort["effort"]] : []),
        "--sandbox", "--disable-slash-commands", "--print-timeout", `${Math.max(1, Math.ceil(context.timeoutMs / 1_000))}s`,
        ...(context.nativeSchema ? ["--json-schema", schemaPath] : [])],
      // One message per line; the CLI runs its single turn and exits when stdin ends.
      environment: { ...context.base, ...passthrough }, stdin: `${JSON.stringify({ event: "user", message: { content: prompt } })}\n`,
    };
  },
  reader(context, control) {
    let envelope: Record<string, unknown> | null = null; let streamed = ""; let conversation: string | null = null;
    // A failed function call the CLI reports after the model wrote its whole reply as text: kept, not thrown at once.
    let functionCallFailure: TransportError | null = null;
    let notice: string | undefined;
    let tail: string | undefined;
    function scanStderr(chunk: string, final = false): void {
      if (notice !== undefined) return;
      const buffer = (tail ?? "") + chunk;
      const match = ANTIGRAVITY_DENIAL.exec(buffer);
      // A word boundary at a chunk end might disappear when the next chunk arrives.
      if (match && (final || match.index + match[0].length < buffer.length)) {
        notice = redactCliDiagnostic(match[0]).slice(0, 80);
        return;
      }
      // The pattern spans at most 120 intervening code points plus its keywords.
      // Keep enough UTF-16 units for a split match and preserve its leading word boundary.
      const start = Math.max(buffer.lastIndexOf("\n") + 1, buffer.length - 320);
      tail = (start > 0 && /\w/u.test(buffer[start - 1] ?? "") ? "x" : "") + buffer.slice(start);
    }
    const pending: Promise<void>[] = [];
    function classify(reason: StepText): void {
      const failure = antigravityModelFailure(reason);
      if (!MALFORMED_FUNCTION_CALL.test(failure.message)) throw failure;
      functionCallFailure = malformedFunctionCall(failure);
    }
    async function retry(step: Record<string, unknown> | null, first: StepText, signal: AbortSignal): Promise<void> {
      let reason = first;
      for (let attempt = 0; attempt < 2; attempt++) {
        await delay(250, undefined, { signal });
        const next = antigravityStepText(context.hostHome, step);
        if (next?.lines.length) return classify(next);
        if (next?.held) reason = next;
      }
      classify(reason);
    }
    return {
      async settle() { await Promise.all(pending); },
      stderr: scanStderr,
      sessionId: () => conversation,
      // Events are {"event": <kind>, <kind>: {...}}: init, step_update (one per agent step) and result.
      line(line) {
        const event = parseLine(line);
        if (event === null) return;
        const kind = String(event["event"] ?? "");
        const payload = record(event[kind]);
        conversation = text(event["conversation_id"]) ?? text(payload?.["conversation_id"]) ?? conversation;
        if (kind === "step_update") {
          const step = String(payload?.["step_type"] ?? "unknown");
          if (step === "error_message") {
            const first = antigravityStepText(context.hostHome, payload);
            if (!first || first.lines.length || !control) return classify(first ?? { lines: [], held: null });
            pending.push(retry(payload, first, control.signal).catch((error: unknown) => {
              if (!control.signal.aborted) control.stop(error instanceof TransportError ? error : new TransportError("HTTP", "CLI_MODEL_CALL_FAILED: lookup failed", true));
            }));
            return;
          }
          if (!ANTIGRAVITY_STEPS.has(step) && !antigravityBareUnknownStep(step, payload)) throw forbiddenToolUse(ANTIGRAVITY, `a ${step.slice(0, 60)} step${typeof payload?.["tool_name"] === "string" ? ` (${payload["tool_name"].slice(0, 40)})` : ""}`, true);
          if (step === "agent_response") streamed += text(payload?.["text_delta"]) ?? "";
        } else if (kind === "result" && payload !== null) {
          if (String(payload["status"]).toUpperCase() === "WAITING") throw forbiddenToolUse(ANTIGRAVITY, "an action that waits for approval", true);
          envelope = payload;
        } else if (kind !== "init" && /tool|function|command|action|permission/iu.test(kind)) throw forbiddenToolUse(ANTIGRAVITY, `a ${kind.slice(0, 60)} event`, true);
      },
      finish(exitCode, stderr) {
        scanStderr(tail === undefined ? stderr : "", true);
        if (notice !== undefined) throw forbiddenToolUse(ANTIGRAVITY, `a tool call that was soft-denied (${notice})`, true);
        if (envelope === null) {
          if (functionCallFailure !== null && exitCode === 0 && stderr.trim() === "") {
            return answeredBeforeFunctionCallFailure({}, streamed, conversation, functionCallFailure);
          }
          throw functionCallFailure ?? incomplete(ANTIGRAVITY, exitCode, stderr, { outputSeen: streamed !== "", usage: null });
        }
        const status = String(envelope["status"]).toUpperCase();
        const failure = `${text(envelope["error"]) ?? text(record(envelope["error"])?.["message"]) ?? ""}\n${stderr}`;
        if (status === "CANCELED" || status === "INTERRUPTED") throw new TransportError("HTTP", `CLI_INTERRUPTED: the Antigravity CLI reported ${status}`, true);
        if (status === "INVALID") throw new TransportError("INVALID_REQUEST", `CLI_REQUEST_INVALID: the Antigravity CLI refused the request: ${failure.trim().slice(0, 240)}`, false);
        if (status !== "SUCCESS" || exitCode !== 0) {
          const error = classifyCliFailure(ANTIGRAVITY, failure, exitCode === 0 ? 1 : exitCode, undefined,
            { outputSeen: streamed !== "" || Boolean(envelope["response"]) || envelope["structured_output"] != null, usage: failureUsage("antigravity", envelope["usage"]) });
          // An ERROR with no other cause is how the CLI ends a malformed call.
          if (functionCallFailure !== null && status === "ERROR" && error.message.startsWith("CLI_FAILED")
            && (failure.trim() === "" || MALFORMED_FUNCTION_CALL.test(failure))) {
            return answeredBeforeFunctionCallFailure(envelope, streamed, conversation, functionCallFailure);
          }
          throw error;
        }
        const structured = envelope["structured_output"];
        const present = structured !== undefined && structured !== null;
        // With a schema the answer is `structured_output`; `response` then carries narration and
        // internal tool records. Known CLI defect (antigravity-cli#1065): --json-schema can report
        // SUCCESS with no structured output, which is never a success. An empty SUCCESS is the CLI's slip, not the
        // model's answer, so the call is tried again in a fresh process within the usual bounds. Observed live (P20
        // pilot): one empty SUCCESS in the last critic call failed a panel run after 117 minutes.
        if (functionCallFailure !== null && (context.nativeSchema ? !present : !(text(envelope["response"]) ?? streamed).trim())) {
          return answeredBeforeFunctionCallFailure(envelope, streamed, conversation, functionCallFailure);
        }
        if (context.nativeSchema && !present) throw new TransportError("MALFORMED_RESPONSE", "CLI_EMPTY_SUCCESS: the Antigravity CLI reported SUCCESS without structured output", true);
        const reply = context.nativeSchema ? JSON.stringify(structured) : (text(envelope["response"]) ?? streamed).replace(/\n$/u, "");
        if (reply.trim() === "") throw new TransportError("MALFORMED_RESPONSE", "CLI_EMPTY_SUCCESS: the Antigravity CLI reported SUCCESS with an empty response", true);
        return { text: reply, sessionId: text(envelope["conversation_id"]) ?? conversation, ...(present ? { structured } : {}),
          usage: antigravityUsage(envelope) };
      },
    };
  },
};

export const CLI_DIALECTS: Readonly<Record<string, CliDialect>> = Object.freeze({ "claude-code-cli": claudeCodeDialect, "codex-cli": codexDialect, "gemini-cli": geminiDialect, "antigravity-cli": antigravityDialect });
