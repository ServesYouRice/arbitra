import { Agent, type Dispatcher } from "undici";

export type TransportId = "anthropic-messages" | "openai-responses" | "openai-chat" | "gemini-native" | (string & {});
export type StructuredOutputTier = "native_structured" | "schema_tool_call" | "json_mode" | "prompt_json";

export interface TransportMessage {
  readonly role: "system" | "user" | "assistant" | "tool";
  readonly content: string;
  readonly toolCallId?: string;
  readonly toolName?: string;
  readonly toolCalls?: readonly TransportToolCall[];
  /**
   * On a request's first message after its system prompt: how many UTF-16 code units at the start of `content` every
   * call of its stage sends alike (the prompt's locked layer, and for discovery the repository index). A transport that
   * marks its provider's prompt cache marks the end of that start too, so one call reads what another wrote. It changes
   * how the message is sent, never what, so it is not part of a request's identity.
   */
  readonly sharedStart?: number;
  /**
   * On the message that stands for earlier exchanges archived to fit the context: the turns before the kept ones are not
   * those they were answered after. A transport leaves out what its provider binds to the unedited conversation (Claude's
   * thinking blocks). Like the shared start, it is not part of a request's identity.
   */
  readonly standsForEarlier?: true;
}
export interface TransportTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
}
export interface TransportRequest {
  readonly modelId: string;
  readonly messages: readonly TransportMessage[];
  readonly tools?: readonly TransportTool[];
  readonly responseSchema?: Readonly<Record<string, unknown>>;
  readonly maximumOutputTokens: number;
  readonly effortParams?: Readonly<Record<string, string | number | boolean | null>>;
  readonly continuation?: string;
  /** Whether the provider must retain this response for a later turn. */
  readonly continuationEnabled?: boolean;
  /** Local route identity for opaque Responses items. Never sent as a request field. */
  readonly responseScope?: string;
}
export interface TransportUsage {
  /** Total input tokens, including cached reads/writes when reported separately. */
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly cacheReadTokens: number | null;
  readonly cacheWriteTokens: number | null;
}
/** What several tries used together; a count one of them did not give is unknown. */
export function sumUsage(usages: readonly TransportUsage[]): TransportUsage | null {
  if (usages.length === 0) return null;
  const sum = (field: keyof TransportUsage): number | null => usages.reduce<number | null>((total, usage) => total === null || usage[field] === null ? null : total + usage[field], 0);
  return { inputTokens: sum("inputTokens"), outputTokens: sum("outputTokens"), cacheReadTokens: sum("cacheReadTokens"), cacheWriteTokens: sum("cacheWriteTokens") };
}
// Keep a malformed call in its turn. A JSON-safe primitive survives history and fails
// the registry's object check before dispatch, including for tools with no required fields.
const INVALID_ARGUMENTS = false;

export function parseOpenAiArguments(raw: string): unknown {
  if (raw.trim() === "") return {};
  try { return JSON.parse(raw) as unknown; }
  catch { return INVALID_ARGUMENTS; }
}

export function encodeOpenAiArguments(args: unknown): string {
  // Only the replay gets an empty object, paired with the tool error for the original ID.
  return JSON.stringify(args === INVALID_ARGUMENTS ? {} : args);
}

/**
 * `providerState` is opaque data the provider requires back verbatim when the call is
 * replayed in history (Gemini thought signatures, natively or through its OpenAI-compatible
 * endpoint). It is never interpreted and never shown to the model as content.
 */
export interface TransportToolCall { readonly id: string; readonly name: string; readonly arguments: unknown; readonly providerState?: unknown }
export interface TransportResponse {
  readonly text: string | null;
  readonly structured: unknown;
  readonly toolCalls: readonly TransportToolCall[];
  readonly refusal: string | null;
  readonly usage: TransportUsage;
  readonly continuation: string | null;
  readonly structuredOutputTier: StructuredOutputTier;
  readonly providerRequestId: string | null;
  /** The executing client's identity when it is not the wire protocol alone, e.g. `claude-code/2.1.282` for a subscription CLI. */
  readonly transportVersion?: string;
}
export interface ProviderTransport {
  readonly id: TransportId;
  send(request: TransportRequest, signal: AbortSignal): Promise<TransportResponse>;
  /** Removes whatever the transport kept for a later turn (a CLI's open sessions). Called once the run that owns it settles. */
  close?(): Promise<void>;
}
/** `QUOTA`: the account cannot pay for the call (exhausted credits or quota); retrying cannot help. */
export type TransportErrorCode = "AUTH" | "INVALID_REQUEST" | "MALFORMED_RESPONSE" | "RATE_LIMIT" | "QUOTA" | "TIMEOUT" | "CANCELLED" | "HTTP" | "OUTPUT_LIMIT";
/**
 * Whether a failed attempt provably consumed no tokens. Only failures that happen before the
 * provider could process the request (no credential, no connection, a refusal answered before any
 * work) say `none`; everything else is `unknown`, which keeps the attempt's estimate charged.
 */
export type UsageEvidence = { readonly consumption: "none"; readonly rule: string } | { readonly consumption: "unknown" };
export const USAGE_UNKNOWN: UsageEvidence = Object.freeze({ consumption: "unknown" });
export function noUsage(rule: string): UsageEvidence { return Object.freeze({ consumption: "none", rule }); }
export type TimeoutOrigin = "local" | "upstream";
export class TransportError extends Error {
  constructor(
    readonly code: TransportErrorCode,
    message: string,
    readonly retryable: boolean,
    readonly retryAfterMs: number | null = null,
    readonly evidence: UsageEvidence = USAGE_UNKNOWN,
    /** What the call's streams showed until it failed, when its transport read them (a CLI). */
    readonly stream: StreamTrace | null = null,
    /** What the provider said an answer it billed but arbitra could not use had read and written; null when it did not say both. */
    readonly usage: TransportUsage | null = null,
    /** Local stage, CLI or fetch deadlines. HTTP timeout responses explicitly identify the upstream. */
    readonly timeoutOrigin: TimeoutOrigin | null = code === "TIMEOUT" ? "local" : null,
  ) { super(message); this.name = "TransportError"; }
}
/**
 * What a failed call's streams showed until it stopped: how many events came, when the last came and what it was, and
 * how its stderr ended (bounded, redacted). Times are ISO-8601. It tells a call that received nothing from one that
 * was streaming when its time ran out: observed (October 26, 2026), a timed-out call kept no trace of either.
 */
export interface StreamTrace {
  readonly startedAt: string; readonly stoppedAt: string;
  readonly events: number; readonly lastEventAt: string | null; readonly lastEventType: string | null;
  readonly stderrTail: string;
}
/** The same failure with its stream's trace. A timeout says in its message what the stream showed, so the run's failed calls do. */
export function withStreamTrace(error: TransportError, stream: StreamTrace): TransportError {
  return new TransportError(error.code, error.code === "TIMEOUT" ? `${error.message}; ${streamSummary(stream)}` : error.message, error.retryable, error.retryAfterMs, error.evidence, stream, error.usage, error.timeoutOrigin);
}
/** "stream: no event in the 25.0 min it ran" or "stream: 48 events in 15.0 min, the last (assistant) 0.2 min before it stopped", with the end of stderr. */
export function streamSummary(stream: StreamTrace): string {
  const minutes = (from: string, to: string): string => `${(Math.max(0, Date.parse(to) - Date.parse(from)) / 60_000).toFixed(1)} min`;
  const events = stream.events === 0 || stream.lastEventAt === null ? `stream: no event in the ${minutes(stream.startedAt, stream.stoppedAt)} it ran`
    : `stream: ${stream.events} event${stream.events === 1 ? "" : "s"} in ${minutes(stream.startedAt, stream.stoppedAt)}, the last${stream.lastEventType === null ? "" : ` (${stream.lastEventType})`} ${minutes(stream.lastEventAt, stream.stoppedAt)} before it stopped`;
  const tail = stream.stderrTail.split(/\r?\n/u).map((line) => line.trim()).filter((line) => line !== "").join(" / ").slice(-120);
  return tail === "" ? events : `${events}; stderr: ${tail}`;
}
/** A CLI's process tree outlived its call. The failure is final, so no retry starts another CLI beside it. */
export const PROCESS_TREE_NOT_TERMINATED = "CLI_PROCESS_TREE_NOT_TERMINATED";
export function leftProcessesRunning(error: unknown): error is TransportError {
  return error instanceof TransportError && error.message.startsWith(PROCESS_TREE_NOT_TERMINATED);
}
/** The same failure, with its usage evidence stated. */
export function withUsageEvidence(error: TransportError, evidence: UsageEvidence): TransportError {
  return new TransportError(error.code, error.message, error.retryable, error.retryAfterMs, evidence, error.stream, error.usage, error.timeoutOrigin);
}
/** The same failure, with what its answer used. */
export function withUsage(error: TransportError, usage: TransportUsage | null): TransportError {
  return usage === null ? error : new TransportError(error.code, error.message, error.retryable, error.retryAfterMs, error.evidence, error.stream, usage, error.timeoutOrigin);
}

/** URL normalizes IPv4 addresses before this exact loopback check. */
export function remoteHttp(url: URL): boolean {
  return url.protocol === "http:" && url.hostname !== "localhost" && url.hostname !== "[::1]" && !/^127(?:\.\d{1,3}){3}$/u.test(url.hostname);
}
export const HTTPS_REQUIRED = "HTTP is allowed only for a server on this computer. Use HTTPS for other servers.";

export interface TransportConfiguration {
  readonly endpoint: string;
  readonly apiKeyEnv: string;
  readonly compatibleProviderName?: string;
  /** Subscription CLI endpoints (`cli://<vendor>`): how the CLI authenticates. No API key is involved. */
  readonly cli?: { readonly auth: "subscription_login" | "oauth_token"; readonly oauthTokenEnv: string | null };
}

export interface HttpRequest {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: unknown;
  readonly signal: AbortSignal;
  /** Only whole-body model calls use their stage signal instead of fetch's idle limits. */
  readonly stageDeadline?: boolean;
  /** Defaults to POST. GET requests carry no body. */
  readonly method?: "GET" | "POST";
  /** Defaults to JSON. Multipart bodies must be {@link MultipartBody}. */
  readonly bodyEncoding?: "json" | "multipart";
  /** Defaults to JSON. Text responses (for example JSONL result files) return the raw string. A server-sent event
   * stream (`sse`) returns the data of its events, each parsed as JSON, in order; a response that is not an event
   * stream (an error) is read as JSON. */
  readonly responseEncoding?: "json" | "text" | "sse";
}
export interface MultipartBody {
  readonly fields: Readonly<Record<string, string>>;
  readonly file: { readonly field: string; readonly filename: string; readonly contentType: string; readonly content: string };
}
export interface HttpResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: unknown;
}
export interface HttpClient { send(request: HttpRequest): Promise<HttpResponse>; }

const stageDispatcher = new Agent({ headersTimeout: 0, bodyTimeout: 0 });

export class FetchHttpClient implements HttpClient {
  /** Batch acknowledgement and metadata checks interpret a missing body alongside its status. */
  constructor(private readonly unreadableBody: "throw" | "null" = "throw", private readonly dispatcher: Dispatcher = stageDispatcher) {}

  async send(request: HttpRequest): Promise<HttpResponse> {
    let response: Response;
    const method = request.method ?? "POST";
    let body: string | FormData | undefined;
    let headers: Record<string, string> = { ...request.headers };
    if (method === "POST" && request.bodyEncoding === "multipart") {
      const multipart = request.body as MultipartBody;
      const form = new FormData();
      for (const [name, value] of Object.entries(multipart.fields)) form.append(name, value);
      form.append(multipart.file.field, new Blob([multipart.file.content], { type: multipart.file.contentType }), multipart.file.filename);
      body = form;
    } else if (method === "POST") {
      headers = { "content-type": "application/json", ...headers };
      body = JSON.stringify(request.body);
    }
    try {
      response = await fetch(request.url, { method, headers, redirect: "manual", ...(body === undefined ? {} : { body }), signal: request.signal,
        ...(request.stageDeadline === true ? { dispatcher: this.dispatcher } : {}),
      });
    } catch (error) {
      if (request.signal.aborted) throw new TransportError("CANCELLED", "Provider request cancelled", false);
      if (error instanceof DOMException && error.name === "TimeoutError") throw new TransportError("TIMEOUT", "Provider request timed out", true);
      throw error;
    }
    // Custom auth headers can survive redirects. Neither the target URL nor a body echoing it belongs in diagnostics.
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      return { status: response.status, headers: {}, body: null };
    }
    const streamed = request.responseEncoding === "sse" && (response.headers.get("content-type") ?? "").includes("text/event-stream") && response.body !== null;
    let parsed: unknown = null;
    try {
      if (streamed) parsed = await eventStreamData(response, request.signal);
      else {
        const text = await response.text();
        if (request.responseEncoding === "text") parsed = text;
        else {
          try { parsed = JSON.parse(text) as unknown; }
          catch { /* Complete but malformed. The codec diagnoses this response. */ }
        }
      }
    } catch (error) {
      if (request.signal.aborted) throw new TransportError("CANCELLED", "Provider request cancelled", false);
      if (response.ok && this.unreadableBody === "throw") {
        // Headers already arrived. A later connection error cannot establish zero usage.
        throw new TransportError("HTTP", error instanceof Error ? error.message : "Provider response interrupted", true);
      }
    }
    return { status: response.status, headers: Object.fromEntries(response.headers.entries()), body: parsed };
  }
}

/**
 * The data of a server-sent event stream, each event's parsed as JSON, in order; comments and events without data are
 * skipped. A stream cut before its end throws, as a lost connection does, so the call is retried.
 */
async function eventStreamData(response: Response, signal: AbortSignal): Promise<unknown[]> {
  const events: unknown[] = [];
  const take = (block: string) => {
    const data = block.split(/\r?\n/u).filter((line) => line.startsWith("data:")).map((line) => line.slice(line.startsWith("data: ") ? 6 : 5)).join("\n");
    if (data !== "" && data !== "[DONE]") events.push(JSON.parse(data) as unknown);
  };
  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let ended = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      ended = done;
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      for (let end = /\r?\n\r?\n/u.exec(buffer); end !== null; end = /\r?\n\r?\n/u.exec(buffer)) {
        take(buffer.slice(0, end.index));
        buffer = buffer.slice(end.index + end[0].length);
      }
      if (done) break;
    }
  } catch (error) {
    if (signal.aborted) throw new TransportError("CANCELLED", "Provider request cancelled", false);
    throw error;
  } finally {
    // Cancellation may never settle. Start it before retry without masking the read failure.
    if (!ended) void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  if (buffer.trim() !== "") take(buffer);
  return events;
}
