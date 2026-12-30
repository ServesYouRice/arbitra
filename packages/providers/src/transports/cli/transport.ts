import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runNativeProcess, type NativeProcessInput, type NativeProcessPort, type NativeProcessResult } from "../../process.js";
import { compareVersions, versionInRange } from "../../semver.js";
import { leftProcessesRunning, noUsage, PROCESS_TREE_NOT_TERMINATED, TransportError, withStreamTrace, withUsage, type ProviderTransport, type TransportConfiguration, type TransportId, type TransportRequest, type TransportResponse, type TransportToolCall } from "../../transport-contract.js";
import { resetTime } from "./classify.js";
import { CLI_DIALECTS, type CliDialect, type CliInvocationContext } from "./dialects.js";
import { childPath, cliHome, cliExecutableCandidates, hostNodeExecutable, type CliExecutable, type CliExecutableResolution, type DiscoveryHost, type HostLookup } from "./discovery.js";
import { defaultLimitLedgerPath, fileLimitLedger, type CliLimitLedger } from "./limits.js";
import { interpretCliReply, serializeCliFollowUp, serializeCliPrompt, type CliPrompt } from "./prompt.js";
import { StreamRecorder } from "./stream-trace.js";
import { cliModelMinimumVersion, cliTooOldForModel, type CliAuthMode, type CliTransportSupport } from "./support.js";

export interface CliTransportOptions {
  /** Host environment reader; also used for the executable override and the optional OAuth token. */
  readonly lookup?: HostLookup;
  readonly process?: NativeProcessPort;
  readonly platform?: NodeJS.Platform;
  readonly nodeExecutable?: string;
  readonly temporaryDirectory?: string;
  /** Hard ceiling per call, independent of the runtime's stage timeout. */
  readonly timeoutMs?: number;
  readonly maximumOutputBytes?: number;
  /** `null` disables the host-local usage-limit record. */
  readonly limits?: CliLimitLedger | null;
  readonly now?: () => number;
  /** A path that still could not be cleaned up at close. */
  readonly onCleanupFailure?: (path: string) => void;
}

const DEFAULT_TIMEOUT_MS = 30 * 60 * 1_000;
const DEFAULT_MAXIMUM_OUTPUT_BYTES = 16 * 1024 * 1024;
const PROBE_TIMEOUT_MS = 30_000;
const CONVERSATION_TTL_MS = 2 * 60 * 60 * 1_000;

interface CliDirectories { readonly root: string; readonly work: string; readonly control: string; readonly isolatedHome: string; readonly scratch: string }
type CliUsage = TransportResponse["usage"];
/** A CLI session whose model asked for tools, kept for the turn that answers them, with the usage it reported so far. */
interface CliConversation { readonly startedAt: number; readonly sessionId: string; readonly boundary: string; readonly directories: CliDirectories; readonly at: number; readonly usage: CliUsage }
/** The CLI a transport runs and the version it reported, with its file's size and modification time then (null: unreadable). */
interface CliResolution { readonly executable: CliExecutable; readonly version: string; readonly stamp: string | null }

/** Host variables a CLI may need to find its login, locale and user identity. Nothing else crosses. */
const PASSTHROUGH = ["USER", "LOGNAME", "LANG", "LC_ALL", "LC_CTYPE"] as const;
/** Where a CLI keeps its login when the operator moved it; a call through its dialect passes the same, so a probe asks about the login the calls use. */
const LOGIN_HOMES = ["CLAUDE_CONFIG_DIR", "CODEX_HOME"] as const;
const WINDOWS_PASSTHROUGH = ["SystemRoot", "SYSTEMROOT", "APPDATA", "LOCALAPPDATA", "PATHEXT", "HOMEDRIVE", "HOMEPATH", "USERNAME", "USERPROFILE", "ProgramData"] as const;

/**
 * A subscription CLI run as a plain completion engine. Every call gets a fresh temporary
 * root holding an empty working directory, a separate control directory for arbitra's own
 * files, and (for token auth) an isolated home; the environment is rebuilt from an allowlist;
 * the CLI version is checked against the support matrix before first use; the process tree
 * is killed on every exit path; and the root is removed afterwards. The one exception is a conversation that
 * offers tools on a CLI that keeps sessions: while its model waits for tool results, its root and the CLI's session
 * stay for the turn that continues it, and both are removed when the conversation ends, when the run that owns the
 * transport closes it, or after two hours.
 */
export class CliTransport implements ProviderTransport {
  readonly id: TransportId;
  readonly #support: CliTransportSupport;
  readonly #auth: CliAuthMode;
  readonly #oauthTokenEnv: string | null;
  readonly #lookup: HostLookup;
  readonly #process: NativeProcessPort;
  readonly #platform: NodeJS.Platform;
  readonly #node: string;
  readonly #temporary: string | undefined;
  readonly #timeoutMs: number;
  readonly #maximumOutputBytes: number;
  readonly #limits: CliLimitLedger | null;
  readonly #now: () => number;
  readonly #onCleanupFailure: (path: string) => void;
  readonly #pendingCleanup: { directories: CliDirectories; session: string | null | undefined; startedAt: number; removeRoot: boolean }[] = [];
  #executable: CliResolution | undefined;
  #probing: { controller: AbortController; result: Promise<CliResolution>; waiters: number } | undefined;
  /** Kept sessions by `conversationKey`; one input completed twice with the same tool calls keeps two. */
  readonly #conversations = new Map<string, CliConversation[]>();
  /** Secret to this transport: the calls of one stage frame their transcripts alike, and no repository text can. */
  readonly #markerSeed = randomBytes(16).toString("hex");

  constructor(configuration: TransportConfiguration, private readonly dialect: CliDialect, options: CliTransportOptions = {}) {
    this.#support = dialect.support;
    this.id = dialect.support.transport;
    if (configuration.endpoint !== this.#support.endpoint) throw new Error("INVALID_TRANSPORT_ENDPOINT");
    this.#auth = configuration.cli?.auth ?? "subscription_login";
    if (!this.#support.authModes.includes(this.#auth)) throw new Error(`CLI_AUTH_MODE_UNSUPPORTED:${this.#support.transport}:${this.#auth}`);
    this.#oauthTokenEnv = configuration.cli?.oauthTokenEnv ?? null;
    if (this.#auth === "oauth_token" && this.#oauthTokenEnv === null) throw new Error("INVALID_CREDENTIAL_ENVIRONMENT_REFERENCE");
    this.#lookup = options.lookup ?? ((name) => process.env[name]);
    this.#process = options.process ?? { run: runNativeProcess };
    this.#platform = options.platform ?? process.platform;
    this.#node = options.nodeExecutable ?? hostNodeExecutable();
    this.#temporary = options.temporaryDirectory;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#maximumOutputBytes = options.maximumOutputBytes ?? DEFAULT_MAXIMUM_OUTPUT_BYTES;
    const ledgerPath = options.limits === undefined ? defaultLimitLedgerPath(this.#lookup, this.#platform) : null;
    this.#limits = options.limits === undefined ? ledgerPath === null ? null : fileLimitLedger(ledgerPath) : options.limits;
    this.#now = options.now ?? Date.now;
    this.#onCleanupFailure = options.onCleanupFailure ?? ((path) => process.emitWarning(`Could not remove CLI data at ${path}`, { code: "CLI_CLEANUP_FAILED" }));
  }

  async send(request: TransportRequest, signal: AbortSignal): Promise<TransportResponse> {
    if (signal.aborted) throw new TransportError("CANCELLED", "Provider request cancelled", false);
    const oauthToken = this.#auth === "oauth_token" ? this.#lookup(this.#oauthTokenEnv ?? "") ?? "" : null;
    if (oauthToken === "") throw new TransportError("AUTH", `Credential environment variable ${this.#oauthTokenEnv ?? ""} is not set`, false, null, noUsage("credential_missing"));
    const { executable, version } = await this.#resolve(signal);
    checkCancellation(signal);
    const minimum = cliModelMinimumVersion(this.#support, request.modelId);
    if (minimum !== null && (compareVersions(version, minimum) ?? 0) < 0) throw new TransportError("INVALID_REQUEST", cliTooOldForModel(this.#support, version, executable.path, request.modelId, minimum), false, null, noUsage("cli_too_old_for_model"));
    const nativeSchema = this.dialect.nativeSchema(request);
    const prompt = serializeCliPrompt(request, { nativeSchema, systemInArguments: true, markerSeed: this.#markerSeed });
    const run = { request, signal, oauthToken, executable, version, nativeSchema };
    await this.#sweep();
    // A conversation that offers tools runs in the CLI's own session. When the model asked for tools, the next turn
    // continues that session with the tool results alone; the CLI reads the rest from its cache. Measured on Claude
    // Code (October 14, 2026, 14,000 tokens of source): a continued turn read 91% of its prompt from the cache, a
    // turn sent whole 19%, and the whole one wrote the rest to the cache again.
    if (this.dialect.session === undefined || (request.tools?.length ?? 0) === 0) return this.#call(run, prompt, await this.#directories(), undefined);
    const last = lastToolRequest(request.messages);
    const previous = last < 0 ? undefined : this.#take(conversationKey(request, last, request.messages[last]?.toolCalls ?? []));
    if (previous !== undefined) {
      let followUp: CliPrompt;
      try {
        followUp = { system: prompt.system, body: serializeCliFollowUp(request, last + 1, previous.boundary), boundary: prompt.boundary, callIds: prompt.callIds };
      } catch (error) {
        await this.#remove(previous.directories, previous.sessionId, previous.startedAt);
        throw error;
      }
      try {
        return await this.#call(run, followUp, previous.directories, { id: previous.sessionId, resume: true }, previous.boundary, previous.usage, previous.startedAt);
      } catch (error) {
        // The session has been taken, so the next attempt sends the conversation whole.
        // Only a proven unbilled rejection can reuse this reservation. Otherwise the
        // runtime must charge the failed turn and approve and reserve the resend.
        if (leftProcessesRunning(error) || !(error instanceof TransportError) || error.retryable && error.code !== "MALFORMED_RESPONSE" || ["QUOTA", "CANCELLED", "TIMEOUT", "OUTPUT_LIMIT", "AUTH", "RATE_LIMIT", "INVALID_REQUEST"].includes(error.code)) throw error;
        if (error.evidence.consumption !== "none") {
          throw new TransportError(error.code, error.message, true, error.retryAfterMs, error.evidence, error.stream, error.usage, error.timeoutOrigin);
        }
      }
    }
    return this.#call(run, prompt, await this.#directories(), { id: randomUUID(), resume: false }, prompt.boundary);
  }

  /**
   * Removes every conversation still kept for a turn that will not come: the run that owns the transport has settled.
   * Each run is its own process with its own transports, so the two-hour sweep of a later call would never reach them.
   * The transport stays usable.
   */
  async close(): Promise<void> {
    const conversations = [...this.#conversations.values()].flat();
    this.#conversations.clear();
    await Promise.all(conversations.map((conversation) => this.#remove(conversation.directories, conversation.sessionId, conversation.startedAt)));
    await this.#retryCleanup(true);
  }

  /**
   * One CLI process. A session whose model asked for tools is kept for the next turn; everything else is removed. A
   * continued session whose CLI reports usage for the whole conversation (`reported`: what it reported up to the turn
   * before) is charged the difference, the turn alone.
   */
  async #call(run: { readonly request: TransportRequest; readonly signal: AbortSignal; readonly oauthToken: string | null; readonly executable: CliExecutable; readonly version: string; readonly nativeSchema: boolean },
    prompt: CliPrompt, directories: CliDirectories, session: CliInvocationContext["session"], sessionBoundary?: string, reported?: CliUsage, startedAt = this.#now()): Promise<TransportResponse> {
    const { request, signal, oauthToken, executable, version, nativeSchema } = run;
    let kept = false; let sessionId: () => string | null = () => session?.resume === true ? session.id : null;
    let sharedLimit: (() => boolean) | undefined;
    let turn: CliUsage | null = null;
    let stream: StreamRecorder | null = null; let stderr = "";
    try {
      const context: CliInvocationContext = { request, prompt, work: directories.work, control: directories.control, isolatedHome: directories.isolatedHome, auth: this.#auth, oauthToken, nativeSchema, lookup: this.#lookup, timeoutMs: this.#timeoutMs, platform: this.#platform,
        hostHome: this.#hostHome(), base: this.#baseEnvironment(executable, directories.scratch), ...(session === undefined ? {} : { session }) };
      const invocation = await this.dialect.prepare(context);
      const stop = new AbortController();
      const processSignal = AbortSignal.any([signal, stop.signal]);
      const reader = this.dialect.reader(context, { signal: processSignal, stop: (failure) => stop.abort(failure) });
      sharedLimit = reader.sharedLimit;
      const fallback = sessionId; sessionId = () => reader.sessionId?.() ?? fallback();
      const recorder = stream = new StreamRecorder(this.#now);
      checkCancellation(signal);
      let result: NativeProcessResult;
      try {
        result = await this.#process.run({ executable: executable.command, arguments: [...executable.prefixArguments, ...invocation.arguments], cwd: directories.work,
          environment: invocation.environment, stdin: invocation.stdin, timeoutMs: this.#timeoutMs, maximumOutputBytes: this.#maximumOutputBytes, signal: processSignal,
          onLine: (line) => { recorder.line(line); reader.line(line); }, onStderr: (chunk) => { recorder.stderr(chunk); reader.stderr?.(chunk); } });
      } finally {
        // Resolve any pending reason before accepting a reply or removing the conversation database.
        await reader.settle?.();
      }
      stderr = result.stderr;
      // Before the reason it stopped: a timeout is retried, and another CLI must not start beside processes still running.
      if (!result.treeTerminated) throw new TransportError("HTTP", `${PROCESS_TREE_NOT_TERMINATED}: ${this.#support.displayName} left processes running${result.pid === null ? "" : ` (process ${result.pid} and its descendants)`}`, false);
      checkCancellation(signal);
      if (stop.signal.aborted) throw stop.signal.reason;
      this.#assertStopped(result, signal);
      const outcome = reader.finish(result.exitCode, result.stderr);
      if (outcome.sessionId !== null) sessionId = () => outcome.sessionId;
      const usage: CliUsage = Object.freeze({ inputTokens: outcome.usage.inputTokens ?? null, outputTokens: outcome.usage.outputTokens ?? null, cacheReadTokens: outcome.usage.cacheReadTokens ?? null, cacheWriteTokens: outcome.usage.cacheWriteTokens ?? null });
      turn = session?.resume === true && reported !== undefined && this.dialect.session?.cumulativeUsage === true ? turnUsage(usage, reported) : usage;
      // A CLI that takes no output ceiling writes a reply of any length; one past the ceiling is refused, as an HTTP
      // provider's stop at it is. The model has still written it: only the model's own limit and the timeout bound that.
      if (this.dialect.enforcesOutputCeiling !== true && turn.outputTokens !== null && turn.outputTokens > request.maximumOutputTokens) {
        throw new TransportError("OUTPUT_LIMIT", `MODEL_OUTPUT_LIMIT_REACHED: ${this.#support.displayName} reported ${turn.outputTokens} output tokens, above maximumOutputTokens ${request.maximumOutputTokens}`, false);
      }
      // A provider's notice in place of an answer is a refusal, not a reply to parse.
      const refusal = this.dialect.refusal?.(outcome.text) ?? null;
      const text = sessionBoundary === undefined || sessionBoundary === prompt.boundary ? outcome.text : unframedAssistant(outcome.text, sessionBoundary);
      const reply = refusal === null ? interpretCliReply(text, request, prompt.boundary, outcome.structured, prompt.callIds) : { text: null, structured: null, toolCalls: Object.freeze([]) };
      await this.#limits?.clear(this.id, this.#support.limitsPerModel === true ? request.modelId : undefined).catch(() => undefined);
      if (session !== undefined && sessionBoundary !== undefined && reply.toolCalls.length > 0) {
        const key = conversationKey(request, request.messages.length, reply.toolCalls);
        this.#conversations.set(key, [...this.#conversations.get(key) ?? [], { sessionId: outcome.sessionId ?? session.id, boundary: sessionBoundary, directories, startedAt, at: this.#now(), usage }]);
        kept = true;
      }
      return Object.freeze({
        text: reply.text, structured: reply.structured, toolCalls: reply.toolCalls, refusal, usage: turn,
        continuation: null, structuredOutputTier: request.responseSchema === undefined ? "prompt_json" : nativeSchema ? "native_structured" : "prompt_json",
        providerRequestId: outcome.sessionId, transportVersion: `${this.#support.vendor}/${version}`,
      });
    } catch (failure) {
      // A completed turn still consumed its reported tokens when its answer was refused.
      const caught = failure instanceof TransportError && failure.usage === null
        && (failure.code === "OUTPUT_LIMIT" || failure.code === "MALFORMED_RESPONSE")
        && turn !== null && turn.inputTokens !== null && turn.outputTokens !== null
        ? withUsage(failure, turn) : failure;
      // Which CLI refused which model: a copy older than the model is refused like a plan without it.
      const refused = `CLI_MODEL_UNAVAILABLE: ${this.#support.displayName} refused the configured model`;
      const error = caught instanceof TransportError && caught.message.startsWith(refused)
        ? new TransportError(caught.code, `CLI_MODEL_UNAVAILABLE: ${this.#support.displayName} ${version} (${executable.path}) refused ${request.modelId}${caught.message.slice(refused.length)}`, caught.retryable, caught.retryAfterMs, caught.evidence, caught.stream, caught.usage, caught.timeoutOrigin) : caught;
      if (error instanceof TransportError && error.code === "QUOTA") {
        const now = this.#now();
        await this.#limits?.record({ transport: this.id, ...(sharedLimit?.() ? { shared: true } : this.#support.limitsPerModel === true ? { modelId: request.modelId } : {}), observedAt: now,
          resetsAt: error.retryAfterMs === null ? resetTime(error.message, now) : now + error.retryAfterMs, message: error.message }).catch(() => undefined);
      }
      // A call that ran fails with what its streams showed (its last event, how stderr ended), for its attempt's record.
      throw stream !== null && error instanceof TransportError && error.stream === null ? withStreamTrace(error, stream.trace(stderr)) : error;
    } finally {
      if (!kept) await this.#remove(directories, session !== undefined || this.dialect.session?.storesEveryCall === true ? sessionId() : undefined, startedAt);
    }
  }

  /** A fresh temporary root: an empty working directory, a control directory for arbitra's own files, an isolated home. */
  async #directories(): Promise<CliDirectories> {
    const root = await realpath(await mkdtemp(join(this.#temporary ?? tmpdir(), "arbitra-cli-")));
    const directories = { root, work: join(root, "work"), control: join(root, "control"), isolatedHome: join(root, "home"), scratch: join(root, "tmp") };
    await Promise.all([directories.work, directories.control, directories.isolatedHome, directories.scratch].map((directory) => mkdir(directory, { mode: 0o700 })));
    return directories;
  }

  /** Removes a call's directories and, when `session` is given (null: its ID was never seen), what the CLI stored for it. */
  async #remove(directories: CliDirectories, session: string | null | undefined, startedAt: number, removeRoot = true, report?: Set<string>): Promise<void> {
    const paths: string[] = [];
    let remaining: string | null | undefined;
    if (session !== undefined) {
      try {
        await this.dialect.session?.forget(directories.work, session, { auth: this.#auth, isolatedHome: directories.isolatedHome,
          lookup: this.#lookup, hostHome: this.#hostHome(), startedAt, now: this.#now() });
      } catch (error) {
        remaining = session;
        for (const failure of error instanceof AggregateError ? error.errors : [error]) {
          const path = (failure as NodeJS.ErrnoException | null)?.path;
          paths.push(typeof path === "string" ? path : directories.root);
        }
      }
    }
    let rootFailed = false;
    if (removeRoot) {
      try { await rm(directories.root, { recursive: true, force: true, maxRetries: 3 }); }
      catch { rootFailed = true; paths.push(directories.root); }
    }
    if (paths.length === 0) return;
    if (report) for (const path of paths) report.add(path);
    else this.#pendingCleanup.push({ directories, session: remaining, startedAt, removeRoot: rootFailed });
  }

  async #retryCleanup(closing: boolean): Promise<void> {
    const report = closing ? new Set<string>() : undefined;
    for (const { directories, session, startedAt, removeRoot } of this.#pendingCleanup.splice(0)) {
      await this.#remove(directories, session, startedAt, removeRoot, report);
    }
    for (const path of report ?? []) {
      try { this.#onCleanupFailure(path); } catch { /* A diagnostic must never change the run result. */ }
    }
  }

  #take(key: string): CliConversation | undefined {
    const [conversation, ...rest] = this.#conversations.get(key) ?? [];
    if (rest.length === 0) this.#conversations.delete(key); else this.#conversations.set(key, rest);
    return conversation;
  }

  /** A conversation that was never continued (its run stopped) is removed after two hours. */
  async #sweep(): Promise<void> {
    await this.#retryCleanup(false);
    const now = this.#now(); const expired: CliConversation[] = [];
    for (const [key, conversations] of [...this.#conversations]) {
      const kept = conversations.filter((conversation) => now - conversation.at < CONVERSATION_TTL_MS);
      if (kept.length === conversations.length) continue;
      expired.push(...conversations.filter((conversation) => !kept.includes(conversation)));
      if (kept.length === 0) this.#conversations.delete(key); else this.#conversations.set(key, kept);
    }
    for (const conversation of expired) await this.#remove(conversation.directories, conversation.sessionId, conversation.startedAt);
  }

  #assertStopped(result: NativeProcessResult, signal: AbortSignal): void {
    if (result.stopped === null) return;
    if (result.stopped === "violation") {
      if (result.violation instanceof TransportError) throw result.violation;
      throw new TransportError("MALFORMED_RESPONSE", `CLI_EVENT_STREAM_INVALID: ${result.violation instanceof Error ? result.violation.message.slice(0, 200) : "unreadable event"}`, false);
    }
    if (result.stopped === "cancelled" || signal.aborted) throw new TransportError("CANCELLED", "Provider request cancelled", false);
    if (result.stopped === "timeout") throw new TransportError("TIMEOUT", `${this.#support.displayName} did not finish within ${this.#timeoutMs}ms`, true);
    if (result.stopped === "output_limit") throw new TransportError("OUTPUT_LIMIT", `MODEL_OUTPUT_LIMIT_REACHED: ${this.#support.displayName} wrote more than ${this.#maximumOutputBytes} bytes`, false);
    throw new TransportError("INVALID_REQUEST", `CLI_SPAWN_FAILED: ${this.#support.displayName} could not be started`, false, null, noUsage("cli_not_started"));
  }

  async #resolve(signal: AbortSignal): Promise<CliResolution> {
    // A CLI updated in place (npm's Codex, winget's agy) runs new code under the path it had: each call compares the
    // file's size and modification time with the probe's, and a changed file is resolved and its version probed again.
    const cached = this.#executable;
    if (cached !== undefined) {
      if (await executableStamp(cached.executable.path) === cached.stamp) return cached;
      if (this.#executable === cached) this.#executable = undefined;
    }
    checkCancellation(signal);
    if (this.#executable !== undefined) return this.#executable;
    if (this.#probing === undefined) {
      const controller = new AbortController();
      const result = this.#probe(controller.signal).then((resolved) => {
        checkCancellation(controller.signal);
        // An unreadable or unstable stamp requires a fresh probe on the next request.
        if (resolved.stamp !== null) this.#executable = resolved;
        return resolved;
      }).finally(() => {
        if (this.#probing?.controller === controller) this.#probing = undefined;
      });
      this.#probing = { controller, result, waiters: 0 };
    }
    // A request can leave a shared probe without interrupting the other callers.
    const probe = this.#probing;
    probe.waiters += 1;
    return new Promise<CliResolution>((resolve, reject) => {
      const cancel = () => {
        if (--probe.waiters === 0) {
          if (this.#probing === probe) this.#probing = undefined;
          probe.controller.abort();
        }
        reject(new TransportError("CANCELLED", "Provider request cancelled", false));
      };
      signal.addEventListener("abort", cancel, { once: true });
      probe.result.then(resolve, reject).finally(() => signal.removeEventListener("abort", cancel));
    });
  }

  async #probe(signal: AbortSignal): Promise<CliResolution> {
    const options: CliCommandOptions = { lookup: this.#lookup, process: this.#process, platform: this.#platform, nodeExecutable: this.#node, temporaryDirectory: this.#temporary, signal };
    const { resolution, version: known, stamp: knownStamp } = await supportedCliExecutable(this.#support, { platform: this.#platform, lookup: this.#lookup, nodeExecutable: this.#node }, options);
    if (!resolution.found) throw new TransportError("INVALID_REQUEST", `CLI_NOT_INSTALLED: ${resolution.detail}. ${this.#support.installInstruction}`, false, null, noUsage("cli_unavailable"));
    const { version, stamp } = known === null ? await stampedVersion(resolution.executable, this.#support, options)
      : { version: known, stamp: knownStamp };
    if (version === null) throw new TransportError("INVALID_REQUEST", `CLI_VERSION_UNREADABLE: ${this.#support.displayName} at ${resolution.executable.path} did not report a version`, false, null, noUsage("cli_unavailable"));
    if (!versionInRange(version, this.#support.versionRange)) {
      throw new TransportError("INVALID_REQUEST", `CLI_VERSION_UNSUPPORTED: ${this.#support.displayName} ${version} is outside the supported range ${this.#support.versionRange.minimum} to below ${this.#support.versionRange.below}`, false, null, noUsage("cli_unavailable"));
    }
    return Object.freeze({ executable: resolution.executable, version, stamp });
  }

  #hostHome(): string | undefined { return cliHome(this.#platform, this.#lookup); }
  #baseEnvironment(executable: CliExecutable, scratch: string): Record<string, string> {
    return cliBaseEnvironment(executable, scratch, { lookup: this.#lookup, platform: this.#platform, nodeExecutable: this.#node, home: this.#hostHome() });
  }
}

export function cliBaseEnvironment(executable: CliExecutable, scratch: string, host: { readonly lookup: HostLookup; readonly platform: NodeJS.Platform; readonly nodeExecutable: string; readonly home: string | undefined }): Record<string, string> {
  const environment: Record<string, string> = { PATH: childPath(executable, null, host.platform, host.nodeExecutable, host.lookup), TMPDIR: scratch, TMP: scratch, TEMP: scratch, NO_COLOR: "1", TERM: "dumb", CI: "1" };
  if (host.home !== undefined) environment["HOME"] = host.home;
  for (const name of [...PASSTHROUGH, ...(host.platform === "win32" ? WINDOWS_PASSTHROUGH : [])]) { const value = host.lookup(name); if (value !== undefined && value !== "") environment[name] = value; }
  return environment;
}

function checkCancellation(signal?: AbortSignal): void {
  if (signal?.aborted) throw new TransportError("CANCELLED", "Provider request cancelled", false);
}

export interface CliCommandOptions {
  readonly signal?: AbortSignal;
  readonly lookup: HostLookup;
  readonly process?: NativeProcessPort | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly nodeExecutable?: string | undefined;
  readonly temporaryDirectory?: string | undefined;
  readonly extraEnvironment?: Readonly<Record<string, string>>;
  /** A short conversation with a CLI: `stdin` is written and the input kept open, each line it prints goes to `onLine` with that input (closing it ends the CLI), and it is ended at `timeoutMs`. */
  readonly session?: { readonly stdin: string; readonly timeoutMs: number; readonly onLine: (line: string, input: NativeProcessInput) => void };
}

/** Runs a short, model-free CLI command (version, auth status) in an empty directory with the sanitized environment. */
export async function runCliCommand(executable: CliExecutable, commandArguments: readonly string[], options: CliCommandOptions): Promise<NativeProcessResult> {
  const root = await realpath(await mkdtemp(join(options.temporaryDirectory ?? tmpdir(), "arbitra-cli-probe-")));
  try {
    const platform = options.platform ?? process.platform;
    const environment = { ...cliBaseEnvironment(executable, root, { lookup: options.lookup, platform, nodeExecutable: options.nodeExecutable ?? hostNodeExecutable(),
      home: cliHome(platform, options.lookup) }),
      ...Object.fromEntries(LOGIN_HOMES.flatMap((name) => { const value = options.lookup(name); return value === undefined || value === "" ? [] : [[name, value]]; })), ...options.extraEnvironment };
    const { session } = options;
    let input: NativeProcessInput = { write: () => undefined, end: () => undefined };
    checkCancellation(options.signal);
    return await (options.process ?? { run: runNativeProcess }).run({ executable: executable.command, arguments: [...executable.prefixArguments, ...commandArguments], cwd: root,
      environment, ...(session === undefined ? { stdin: "", timeoutMs: PROBE_TIMEOUT_MS }
        : { stdin: session.stdin, keepStdinOpen: true, onInput: (opened: NativeProcessInput) => { input = opened; }, timeoutMs: session.timeoutMs, onLine: (line: string) => session.onLine(line, input) }),
      maximumOutputBytes: 256 * 1024, signal: options.signal ?? new AbortController().signal });
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined); }
}

/** An executable file's size and modification time, which an update in place changes; null when it cannot be read. */
async function executableStamp(path: string): Promise<string | null> {
  return stat(path).then((file) => `${file.size}:${file.mtimeMs}`, () => null);
}

/** The CLI's own version (`2.1.282 (Claude Code)`, `codex-cli 0.154.0-alpha.6`, `0.61.0`) as major.minor.patch. */
export async function probeCliVersion(executable: CliExecutable, support: CliTransportSupport, options: CliCommandOptions): Promise<string | null> {
  const result = await runCliCommand(executable, ["--version"], options);
  if (!result.treeTerminated) throw new TransportError("HTTP", PROCESS_TREE_NOT_TERMINATED + ": " + support.displayName + " version probe left processes running", false);
  if (result.stopped === "cancelled" || options.signal?.aborted) throw new TransportError("CANCELLED", "Provider request cancelled", false);
  if (result.stopped !== null || result.exitCode !== 0) return null;
  return /(\d{1,6}\.\d{1,6}\.\d{1,6})/u.exec(result.stdout)?.[1] ?? null;
}

async function stampedVersion(executable: CliExecutable, support: CliTransportSupport, options: CliCommandOptions) {
  for (let attempt = 0; ; attempt++) {
    const before = await executableStamp(executable.path);
    const version = await probeCliVersion(executable, support, options);
    const after = await executableStamp(executable.path);
    if (before === after) return { version, stamp: before };
    if (before === null || after === null || attempt >= 1) return { version, stamp: null };
    if (options.signal) checkCancellation(options.signal);
  }
}

/** One installation of a CLI on this host, with the version it reported (null: it reported none). */
export interface CliInstallation { readonly path: string; readonly version: string | null }

/**
 * The installation a call uses: of several, the one whose supported version is newest, with that version (of equals,
 * the first in search order); of one, or of several none of which is supported, the first, whose version the caller
 * probes and reports. `installations` lists every one of several, with its version. The newest rather than the first,
 * since an older copy can predate a model: observed live (October 26, 2026, macOS), the Codex CLI inside the ChatGPT
 * app (0.158.0-alpha.2.1) did not know GPT-6.1 Sol, which the npm CLI (0.164.0) served.
 */
export async function supportedCliExecutable(support: CliTransportSupport, host: DiscoveryHost, options: CliCommandOptions): Promise<{ readonly resolution: CliExecutableResolution; readonly stamp: string | null; readonly version: string | null; readonly installations: readonly CliInstallation[] }> {
  const candidates = await cliExecutableCandidates(support, host);
  const installed = candidates.flatMap((candidate) => candidate.found ? [candidate] : []);
  const first = installed[0] ?? candidates[0] ?? { found: false as const, reason: "not_found" as const, detail: `${support.command} was not found through ${support.executableEnvVar}, PATH or the documented install locations` };
  if (installed.length <= 1) return { resolution: first, stamp: null, version: null, installations: [] };
  const probed = await Promise.all(installed.map(async (candidate) => ({ candidate, ...await stampedVersion(candidate.executable, support, options).catch((error: unknown) => {
    if (leftProcessesRunning(error) || (error instanceof TransportError && error.code === "CANCELLED")) throw error;
    return { version: null, stamp: null };
  }) })));
  let newest: { readonly candidate: (typeof installed)[number]; readonly stamp: string | null; readonly version: string } | undefined;
  for (const { candidate, version, stamp } of probed) {
    if (version !== null && versionInRange(version, support.versionRange) && (newest === undefined || (compareVersions(version, newest.version) ?? 0) > 0)) newest = { candidate, version, stamp };
  }
  const installations = probed.map(({ candidate, version }) => ({ path: candidate.executable.path, version }));
  return newest === undefined ? { resolution: first, stamp: null, version: null, installations } : { resolution: newest.candidate, stamp: newest.stamp, version: newest.version, installations };
}

export function cliTransportFactory(dialectId: string) {
  return (configuration: TransportConfiguration, options: { readonly credential?: (name: string) => string | undefined; readonly cli?: CliTransportOptions }): ProviderTransport => {
    const dialect = CLI_DIALECTS[dialectId];
    if (dialect === undefined) throw new Error(`UNKNOWN_TRANSPORT:${dialectId}`);
    return new CliTransport(configuration, dialect, { ...options.cli, ...(options.credential === undefined || options.cli?.lookup !== undefined ? {} : { lookup: options.credential }) });
  };
}


/**
 * The conversation a request's first `length` messages make, for the CLI and model it goes to, with the tool calls its
 * model answered: one input completed twice may ask for different tools, and each answer belongs to its own session.
 * A call's ID is derived from the conversation, its name and its arguments, so the IDs stand for the calls.
 */
function conversationKey(request: TransportRequest, length: number, toolCalls: readonly TransportToolCall[]): string {
  return createHash("sha256").update(JSON.stringify({ model: request.modelId, tools: request.tools ?? [], schema: request.responseSchema ?? null, messages: request.messages.slice(0, length),
    calls: toolCalls.map(({ id }) => id) })).digest("hex");
}

/** A continued turn's own usage, where the CLI reports the whole conversation's: what it reports less what it had. */
function turnUsage(usage: CliUsage, before: CliUsage): CliUsage {
  const less = (now: number | null, then: number | null): number | null => now === null || then === null ? null : Math.max(0, now - then);
  return Object.freeze({ inputTokens: less(usage.inputTokens, before.inputTokens), outputTokens: less(usage.outputTokens, before.outputTokens),
    cacheReadTokens: less(usage.cacheReadTokens, before.cacheReadTokens), cacheWriteTokens: less(usage.cacheWriteTokens, before.cacheWriteTokens) });
}

/** The index of the last assistant message that asked for tools, or -1. */
function lastToolRequest(messages: TransportRequest["messages"]): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) if (messages[index]?.role === "assistant" && (messages[index]?.toolCalls?.length ?? 0) > 0) return index;
  return -1;
}

/** A continued session's reply may come inside the markers of the session's first boundary; they are removed. */
function unframedAssistant(reply: string, boundary: string): string {
  const begin = `<<<BEGIN assistant ${boundary}>>>`; const end = `<<<END assistant ${boundary}>>>`;
  const trimmed = reply.trim();
  if (!trimmed.startsWith(begin)) return reply;
  const inner = trimmed.slice(begin.length).trim();
  return inner.endsWith(end) ? inner.slice(0, -end.length).trim() : inner;
}
