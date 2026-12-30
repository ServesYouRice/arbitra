import {
  FetchHttpClient, HTTPS_REQUIRED, remoteHttp, noUsage, TransportError, withUsage, type HttpClient, type HttpResponse, type ProviderTransport,
  type StructuredOutputTier, type TransportConfiguration, type TransportId, type TransportRequest,
  type TransportResponse, type TransportToolCall, type TransportUsage,
} from "../transport-contract.js";

/** Connection failures that happen before any request byte reaches the provider. */
const NOT_CONNECTED: ReadonlySet<string> = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT"]);

export interface ProtocolCodec {
  readonly id: TransportId;
  readonly path: string | ((request: TransportRequest) => string);
  encode(request: TransportRequest): unknown;
  parse(body: unknown, request: TransportRequest, headers: Readonly<Record<string, string>>, redact?: (text: string) => string): TransportResponse;
  /** What the provider says an answer used, whether or not `parse` takes that answer. */
  usage(body: unknown): Partial<TransportUsage>;
  authHeaders(apiKey: string): Readonly<Record<string, string>>;
  /** Asks for the answer as a server-sent event stream (`stream: true`), whose events `parse` is given in order. */
  readonly stream?: boolean;
}

export class JsonProtocolTransport implements ProviderTransport {
  readonly id: TransportId;
  private readonly endpoint: string;
  constructor(
    configuration: TransportConfiguration,
    private readonly codec: ProtocolCodec,
    private readonly client: HttpClient = new FetchHttpClient(),
    private readonly credential: (environmentName: string) => string | undefined = (name) => process.env[name],
  ) {
    this.id = codec.id;
    let endpoint: URL;
    try {
      endpoint = new URL(configuration.endpoint);
      if (!["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) throw new Error("invalid endpoint");
      endpoint.pathname = ensureTrailingSlash(endpoint.pathname);
      this.endpoint = endpoint.toString();
    }
    catch { throw new Error("INVALID_TRANSPORT_ENDPOINT"); }
    if (remoteHttp(endpoint)) throw new Error(`INVALID_TRANSPORT_ENDPOINT: ${HTTPS_REQUIRED}`);
    this.apiKeyEnvironmentName = configuration.apiKeyEnv;
    this.compatibleProviderName = configuration.compatibleProviderName ?? null;
  }
  readonly apiKeyEnvironmentName: string;
  readonly compatibleProviderName: string | null;

  async send(request: TransportRequest, signal: AbortSignal): Promise<TransportResponse> {
    if (signal.aborted) throw new TransportError("CANCELLED", "Provider request cancelled", false);
    const apiKey = this.credential(this.apiKeyEnvironmentName);
    if (apiKey === undefined || apiKey.length === 0) throw new TransportError("AUTH", `Credential environment variable ${this.apiKeyEnvironmentName} is not set`, false, null, noUsage("credential_missing"));
    const redact = (text: string) => redactProviderText(text, apiKey);
    const sanitized = (error: TransportError) => new TransportError(error.code, redact(error.message), error.retryable,
      error.retryAfterMs, error.evidence, error.stream, error.usage, error.timeoutOrigin);
    let url: string; let body: unknown;
    try {
      url = new URL(typeof this.codec.path === "string" ? this.codec.path : this.codec.path(request), this.endpoint).toString();
      const encoded = this.codec.encode(request);
      body = this.codec.stream === true ? { ...encoded as Record<string, unknown>, stream: true } : encoded;
    } catch (error) {
      throw new TransportError("INVALID_REQUEST", error instanceof Error ? redact(error.message) : "Invalid provider request", false, null, noUsage("request_not_encoded"));
    }
    let response: HttpResponse;
    try {
      response = await this.client.send({
        url, headers: this.codec.authHeaders(apiKey), body, signal, ...(this.codec.stream === true ? { responseEncoding: "sse" as const } : { stageDeadline: true }),
      });
    } catch (error) {
      if (signal.aborted || (error instanceof Error && error.name === "AbortError")) throw new TransportError("CANCELLED", "Provider request cancelled", false);
      if (error instanceof TransportError) throw sanitized(error);
      // A connection that was never established cannot have reached the model.
      const cause = (error as { cause?: { code?: unknown }; code?: unknown }).cause?.code ?? (error as { code?: unknown }).code;
      const refused = typeof cause === "string" && NOT_CONNECTED.has(cause);
      throw new TransportError("HTTP", redact(error instanceof Error ? error.message : String(error)), true, null, refused ? noUsage(`connection_not_established:${cause}`) : undefined);
    }
    assertHttpSuccess(response, apiKey);
    try { return this.codec.parse(response.body, request, response.headers, redact); }
    catch (error) {
      // The provider bills an answer arbitra cannot use as it does one it can, so what it used goes with the failure.
      throw withUsage(error instanceof TransportError ? sanitized(error) : new TransportError("MALFORMED_RESPONSE", error instanceof Error ? redact(error.message) : "Malformed provider response", false), statedUsage(this.codec, response.body));
    }
  }
}

/** What an answer says it used, in and out; null when it does not say both, or cannot be read. */
export function statedUsage(codec: Pick<ProtocolCodec, "usage">, body: unknown): TransportUsage | null {
  let usage: TransportUsage;
  try { usage = wholeUsage(codec.usage(body)); } catch { return null; }
  return usage.inputTokens === null || usage.outputTokens === null ? null : usage;
}
function wholeUsage(usage: Partial<TransportUsage> | undefined): TransportUsage {
  return Object.freeze({ inputTokens: usage?.inputTokens ?? null, outputTokens: usage?.outputTokens ?? null, cacheReadTokens: usage?.cacheReadTokens ?? null, cacheWriteTokens: usage?.cacheWriteTokens ?? null });
}

/** A response stopped by the requested output ceiling is incomplete, even when its
 * prefix happens to parse. Fail explicitly so callers can split the stage rather than
 * treating a truncated structured result as malformed or complete. */
export function assertOutputComplete(stopped: boolean, limit = "maximumOutputTokens"): void {
  if (stopped) throw new TransportError("OUTPUT_LIMIT", "MODEL_OUTPUT_LIMIT_REACHED: provider stopped at " + limit, false);
}

export function response(
  request: TransportRequest,
  values: {
    text?: string | null; structured?: unknown; toolCalls?: readonly TransportToolCall[]; refusal?: string | null;
    usage?: Partial<TransportUsage>; continuation?: string | null; tier?: StructuredOutputTier; requestId?: string | null;
  },
): TransportResponse {
  const text = values.text ?? null;
  let structured = values.structured ?? null;
  if (request.responseSchema !== undefined && structured === null && text !== null && values.refusal == null && (values.toolCalls?.length ?? 0) === 0) {
    try { structured = JSON.parse(text); } catch { throw new Error("Structured response was not valid JSON"); }
  }
  return Object.freeze({
    text, structured, toolCalls: Object.freeze([...(values.toolCalls ?? [])]), refusal: values.refusal ?? null,
    usage: wholeUsage(values.usage),
    continuation: values.continuation ?? null,
    structuredOutputTier: values.tier ?? (request.responseSchema === undefined ? "prompt_json" : "native_structured"),
    providerRequestId: values.requestId ?? null,
  });
}

export function object(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${label} must be an object`);
  return value as Record<string, unknown>;
}
export function array(value: unknown): readonly unknown[] { return Array.isArray(value) ? value : []; }
export function string(value: unknown): string | null { return typeof value === "string" ? value : null; }
export function toolCallField(value: unknown, field: "name" | "id" | "call_id" | "arguments"): string {
  if (typeof value !== "string" || (field !== "arguments" && value.trim() === "")) {
    throw new TransportError("MALFORMED_RESPONSE", `Invalid tool call field: ${field}`, false);
  }
  return value;
}
export function number(value: unknown): number | null { return typeof value === "number" && Number.isFinite(value) ? value : null; }

function assertHttpSuccess(value: HttpResponse, credential: string): void {
  if (value.status >= 200 && value.status < 300) return;
  const detail = providerErrorDetail(value.body, credential);
  const quotaIds = googleDetails(value.body).flatMap(googleViolations).map(({ quotaId, quotaValue }) =>
    typeof quotaValue === "string" || typeof quotaValue === "number" ? `${quotaId}=${quotaValue}` : quotaId);
  // Quota identities first: they decide the class and must survive downstream truncation.
  const suffix = (quotaIds.length === 0 ? "" : ` [quota ${redactProviderText([...new Set(quotaIds)].join(", "), credential, 300)}]`) + (detail === null ? "" : `: ${detail}`);
  // Observed live: OpenAI answers exhausted credit with 429 insufficient_quota and Anthropic
  // with 400 "credit balance is too low". Neither is a rate limit or a malformed request,
  // and retrying only repeats the refusal.
  // Google reports per-minute throttles and exhausted daily or zero allowances with the same
  // 429 RESOURCE_EXHAUSTED "exceeded your current quota" text; only its QuotaFailure details
  // tell them apart (observed live on a free-tier key). A windowed throttle is a rate limit.
  // Refusals answered before any work consumed nothing; other failures keep their estimate charged.
  if (isQuotaRefusal(value.status, value.body)) throw new TransportError("QUOTA", `Provider account has no usable credit or quota${suffix}`, false, null, noUsage("provider_quota_refused"));
  if (value.status === 429) {
    const header = Object.entries(value.headers).find(([name]) => name.toLowerCase() === "retry-after")?.[1];
    throw new TransportError("RATE_LIMIT", `Provider rate limit${suffix}`, true, retryAfterMilliseconds(header) ?? googleRetryDelay(value.body), noUsage("http_429_rate_limited"));
  }
  if (value.status === 408 || value.status === 504) throw new TransportError("TIMEOUT", "Provider request timed out", true, null, undefined, null, null, "upstream");
  if (value.status === 401 || value.status === 403) throw new TransportError("AUTH", `Provider rejected credentials${suffix}`, false, null, noUsage("http_auth_refused"));
  // Even a structured overload can come from a gateway after it forwarded the request.
  const refusedUnprocessed = [400, 404, 413, 422].includes(value.status);
  throw new TransportError("HTTP", `Provider HTTP ${value.status}${suffix}`, value.status >= 500, null, refusedUnprocessed ? noUsage(`http_${value.status}_refused`) : undefined);
}

/**
 * Exhausted credit or allowance, shared by the interactive transports and batch drivers:
 * OpenAI 429 insufficient_quota / 400 billing_hard_limit_reached, Anthropic 400 credit
 * balance, and Google QuotaFailure details naming an hourly or longer window.
 * Not the bare word "billing": Google puts it in ordinary per-minute 429s.
 */
export function isQuotaRefusal(status: number, body: unknown): boolean {
  if (status === 503 || status === 529) return false;
  const quota = googleQuotaWindow(body);
  if (quota !== null) return quota === "exhausted";
  const detail = providerErrorDetail(body);
  return [400, 402, 429].includes(status) && detail !== null && /insufficient_quota|billing_hard_limit|credit_balance|credit balance|payment required/iu.test(detail);
}

function googleDetails(body: unknown): readonly Record<string, unknown>[] {
  const root = Array.isArray(body) ? body[0] as unknown : body;
  const error = root !== null && typeof root === "object" ? (root as Record<string, unknown>)["error"] : undefined;
  const details = error !== null && typeof error === "object" ? (error as Record<string, unknown>)["details"] : undefined;
  return Array.isArray(details) ? details.filter((item): item is Record<string, unknown> => item !== null && typeof item === "object") : [];
}

function googleViolations(detail: Record<string, unknown>): { quotaId: string; quotaValue: unknown }[] {
  if (!Array.isArray(detail["violations"])) return [];
  return (detail["violations"] as unknown[]).flatMap((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return [];
    const { quotaId, quotaValue } = item as Record<string, unknown>;
    return typeof quotaId === "string" ? [{ quotaId, quotaValue }] : [];
  });
}

/** Only typed quota failures establish a window. A long window takes precedence over a short throttle. */
function googleQuotaWindow(body: unknown): "window" | "exhausted" | null {
  const violations = googleDetails(body)
    .filter((detail) => typeof detail["@type"] === "string" && detail["@type"].endsWith("google.rpc.QuotaFailure"))
    .flatMap(googleViolations);
  if (violations.some(({ quotaId }) => /Per(?:Hour|Day|Week|Month)(?![a-z])/u.test(quotaId))) return "exhausted";
  return violations.some(({ quotaId }) => /Per(?:Second|Minute)(?![a-z])/u.test(quotaId)) ? "window" : null;
}

function googleRetryDelay(body: unknown): number | null {
  const delay = googleDetails(body).find((detail) => typeof detail["@type"] === "string" && detail["@type"].endsWith("google.rpc.RetryInfo"))?.["retryDelay"];
  const seconds = typeof delay === "string" ? /^(\d+(?:\.\d+)?)s$/u.exec(delay)?.[1] : undefined;
  return seconds === undefined ? null : Math.ceil(Number(seconds) * 1_000);
}

/** Mask before normalizing or clipping so a boundary cannot leave a credential fragment. */
export function redactProviderText(text: string, credential?: string, limit = 400): string {
  const masked = credential ? text.replaceAll(credential, "<redacted>") : text;
  return masked.replace(/(sk-(?:ant-|proj-)?|AIza|AQ\.)[A-Za-z0-9_.-]{6,}/gu, "$1<redacted>").replace(/\b(key|token|secret)=[^\s&]+/giu, "$1=<redacted>").replace(/\s+/gu, " ").slice(0, limit);
}

/**
 * The provider's own error classification, bounded and stripped of anything credential-like,
 * so an operator can tell a schema rejection from an outage. Only the error object's
 * type/code/status and the start of its message are kept; request echoes are not.
 */
export function providerErrorDetail(body: unknown, credential?: string): string | null {
  const root = Array.isArray(body) ? body[0] as unknown : body;
  if (root === null || typeof root !== "object") return null;
  const error = (root as Record<string, unknown>)["error"];
  if (error === null || typeof error !== "object") return null;
  const fields = error as Record<string, unknown>;
  const redact = (value: string) => redactProviderText(value, credential);
  const parts = [fields["type"], fields["code"], fields["status"]].filter((part): part is string | number => typeof part === "string" || typeof part === "number").map((part) => redact(String(part)));
  const message = typeof fields["message"] === "string" ? redactProviderText(fields["message"], credential, 240) : null;
  const text = [...new Set(parts)].join("/") + (message === null ? "" : ` ${message}`);
  return text.trim().slice(0, 400) || null;
}
function ensureTrailingSlash(value: string): string { return value.endsWith("/") ? value : `${value}/`; }

export function retryAfterMilliseconds(value: string | undefined, now = Date.now()): number | null {
  if (value === undefined) return null;
  const trimmed = value.trim();
  if (/^(?:0|[1-9]\d*)(?:\.\d+)?$/u.test(trimmed)) {
    const milliseconds = Number(trimmed) * 1_000;
    return Number.isFinite(milliseconds) ? milliseconds : null;
  }
  if (!/^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/u.test(trimmed)) return null;
  const date = Date.parse(trimmed);
  return Number.isFinite(date) ? Math.max(0, date - now) : null;
}
