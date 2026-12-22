import { askCodexServer } from "./codex-app-server.js";
import { CLAUDE_ISOLATION, CLAUDE_QUIET } from "./dialects.js";
import type { CliExecutable } from "./discovery.js";
import { runCliCommand, type CliCommandOptions } from "./transport.js";

/** The efforts arbitra may ask of a CLI's model. The CLIs know others (`ultra`, `persistent`), which let a call run far past its stage. */
const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type CliEffort = (typeof EFFORTS)[number];

/** One model as its CLI lists it. */
export interface CliModel {
  readonly id: string;
  /** What the CLI calls it. */
  readonly name: string;
  /** The CLI's own line about it, without its name. */
  readonly description?: string;
  /** The efforts it takes, of those arbitra uses; absent when it takes none or the CLI does not say. */
  readonly efforts?: readonly CliEffort[];
}

/**
 * How long a CLI has to list its models; a slower one gives none. Claude Code 2.1.354 and Codex 0.179.0 each took under
 * 0.4 seconds, start and end included (December 21, 2026, Linux). What this computer has is shown once every CLI has
 * answered, so one that hangs here holds back the others.
 */
export const MODEL_LIST_TIMEOUT_MS = 5_000;

function record(value: unknown): Record<string, unknown> | null { return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null; }
function parsed(line: string): Record<string, unknown> | null { try { return record(JSON.parse(line)); } catch { return null; } }
/** A CLI's words as one short line; null when it gave none. */
function words(value: unknown, limit: number): string | null {
  const line = typeof value === "string" ? value.replace(/[\s\p{Cc}\p{Cf}]+/gu, " ").trim() : "";
  return line === "" ? null : line.length <= limit ? line : `${line.slice(0, limit - 1).trimEnd()}…`;
}
function effortsOf(values: unknown): readonly CliEffort[] {
  const offered = Array.isArray(values) ? values : [];
  return EFFORTS.filter((effort) => offered.includes(effort));
}
function modelOf(id: string, name: unknown, description: unknown, efforts: readonly CliEffort[]): CliModel {
  const line = words(description, 160);
  return Object.freeze({ id, name: words(name, 60) ?? id, ...(line === null ? {} : { description: line }), ...(efforts.length === 0 ? {} : { efforts }) });
}

const CLAUDE_MODEL_ID = /^claude-[a-z0-9]+(?:-[a-z0-9]+)*$/u;
/** `claude-sonnet-4-6[1m]` asks for the same model with another context window; arbitra asks for the plain one. */
const withoutVariant = (value: unknown): string | null => typeof value === "string" ? value.replace(/\[[^\]]*\]$/u, "") : null;

/**
 * Claude Code's answer to the `initialize` control request, as the models it lists: null when the line is not that
 * answer, empty when it names no model arbitra could call. `value` may be an alias (`opus`), so the ID is
 * `resolvedModel`; a version without that field gives only the values that are whole IDs. Only `models` is read: the
 * same answer carries the operator's account, commands and agents, which arbitra neither keeps nor shows.
 */
export function parseClaudeModels(line: string): readonly CliModel[] | null {
  const message = parsed(line);
  if (message?.["type"] !== "control_response") return null;
  const listed = record(record(message["response"])?.["response"])?.["models"];
  const entries = (Array.isArray(listed) ? listed : []).map(record).filter((entry) => entry !== null);
  // The default is an entry of its own ("Default (recommended)") beside the model it stands for, which has its name.
  const isDefault = (entry: Record<string, unknown>) => entry["value"] === "default";
  // Seen both ways on 2.1.354: `Sonnet 5.6` with a line of its own, and `Sonnet` with `Sonnet 5.6 · Most efficient…`.
  const described = (entry: Record<string, unknown>) => {
    const line = words(entry["description"], 400); const name = isDefault(entry) ? "" : words(entry["displayName"], 60) ?? "";
    const [, titled, rest] = /^([^·]{1,60}) · (.+)$/u.exec(line ?? "") ?? [];
    return titled !== undefined && titled.startsWith(name) ? { name: titled, line: rest } : { name, line: isDefault(entry) ? null : line };
  };
  const models = new Map<string, CliModel>();
  for (const entry of [...entries.filter((entry) => !isDefault(entry)), ...entries.filter(isDefault)]) {
    const id = withoutVariant(entry["resolvedModel"] ?? entry["value"]);
    if (id === null || !CLAUDE_MODEL_ID.test(id) || models.has(id)) continue;
    const { name, line: description } = described(entry);
    models.set(id, modelOf(id, name, description, entry["supportsEffort"] === false ? [] : effortsOf(entry["supportedEffortLevels"])));
  }
  return [...models.values()];
}

/**
 * Codex's answer to `model/list`, one page: the models it offers, without those it hides, and where the next page
 * starts. Null when the line is not such an answer.
 */
export function parseCodexModels(line: string): { readonly models: readonly CliModel[]; readonly nextCursor: string | null } | null {
  const result = record(parsed(line)?.["result"]);
  if (result === null || !Array.isArray(result["data"])) return null;
  const models = (result["data"] as unknown[]).flatMap((entry) => {
    const model = record(entry);
    const id = model?.["model"] ?? model?.["id"];
    if (model === null || typeof id !== "string" || !/^[\w.-]{1,80}$/u.test(id) || model["hidden"] === true) return [];
    const efforts = Array.isArray(model["supportedReasoningEfforts"]) ? model["supportedReasoningEfforts"].map((effort) => record(effort)?.["reasoningEffort"]) : [];
    return [modelOf(id, model["displayName"], model["description"], effortsOf(efforts))];
  });
  const cursor = result["nextCursor"];
  return { models, nextCursor: typeof cursor === "string" && cursor !== "" ? cursor : null };
}

const CLAUDE_INITIALIZE = `${JSON.stringify({ type: "control_request", request_id: "1", request: { subtype: "initialize" } })}\n`;

async function claudeModels(executable: CliExecutable, timeoutMs: number, options: CliCommandOptions): Promise<readonly CliModel[]> {
  let models: readonly CliModel[] = [];
  // Its input is closed once it has answered: killed instead, Claude Code leaves a file of the session in its configuration.
  await runCliCommand(executable, ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", ...CLAUDE_ISOLATION, "--no-session-persistence", "--disable-slash-commands"],
    { ...options, extraEnvironment: CLAUDE_QUIET, session: { stdin: CLAUDE_INITIALIZE, timeoutMs, onLine: (line, input) => {
      const answer = parseClaudeModels(line);
      if (answer === null) return;
      models = answer;
      input.end();
    } } });
  return models;
}

async function codexModels(executable: CliExecutable, timeoutMs: number, options: CliCommandOptions): Promise<readonly CliModel[]> {
  const models = new Map<string, CliModel>();
  let whole = false;
  await askCodexServer(executable, { method: "model/list", params: {}, timeoutMs, answer: (line) => {
    const page = parseCodexModels(line);
    for (const model of page?.models ?? []) if (!models.has(model.id)) models.set(model.id, model);
    whole = page !== null && page.nextCursor === null;
    return page === null || page.nextCursor === null ? null : { cursor: page.nextCursor };
  } }, options);
  // Part of a list would say that Codex does not offer the rest.
  return whole ? [...models.values()] : [];
}

/**
 * The models Claude Code or Codex says it offers, asked without a model call: neither gets a prompt, so no tokens are
 * used, and Claude Code starts with the isolation of every call (no MCP server, plugin or hook of the operator's). Null
 * for another CLI and for one that is too old, slow or odd to answer; never an error.
 *
 * Codex's list is its whole picker, older models included. Claude Code's is its `/model` menu, which is shorter than what
 * it serves: with the environment arbitra gives it (`DISABLE_TELEMETRY`), it names the newest model of each line and
 * leaves out the earlier ones it still answers with (observed December 21, 2026, 2.1.354: no Opus 5.5). So a model
 * missing there is not one Claude Code refuses.
 */
export async function listCliModels(transport: string, executable: CliExecutable, options: CliCommandOptions & { readonly timeoutMs?: number }): Promise<readonly CliModel[] | null> {
  const { timeoutMs = MODEL_LIST_TIMEOUT_MS, ...command } = options;
  try {
    const models = transport === "claude-code-cli" ? await claudeModels(executable, timeoutMs, command) : transport === "codex-cli" ? await codexModels(executable, timeoutMs, command) : [];
    return models.length === 0 ? null : models;
  } catch { return null; }
}
