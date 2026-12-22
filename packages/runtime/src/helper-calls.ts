import { bundledProtocolControlPlane } from "@arbitra/protocols/bundled.js";
import { ProtocolRegistry, type ProtocolControlPlane } from "@arbitra/protocols/registry.js";
import type { ProtocolIdentity } from "@arbitra/protocols/versioning.js";
import { ContinuationStateStore } from "@arbitra/providers/continuation/store.js";
import { ProviderRegistry, type ProviderEndpoint, type TransportFactory, type TransportFactoryOptions } from "@arbitra/providers/registry.js";
import { ProviderInvocationFailure, ProviderInvocationRuntime, ProviderUsageLimitError, type InvocationTrace } from "@arbitra/providers/runtime.js";
import { RateLimitScheduler } from "@arbitra/providers/scheduler.js";
import { cliTransportSupport } from "@arbitra/providers/transports/cli/support.js";
import { sumUsage, type TransportUsage } from "@arbitra/providers/transport-contract.js";
import { frameUntrusted } from "@arbitra/security/framing";
import { redactSecrets } from "@arbitra/security/redaction";
import { readHelperSettings, type HelperModel } from "./run-helper.js";

/**
 * The run helper's model calls (WORK-REMAINING, "Run helper"): the few places its code cannot decide, each one call
 * outside any run. The short summary is the first (`short-summaries.ts`); the Feature interview and the repair
 * proposals are to take the same path.
 *
 * A call goes to `helper.model` in `<state directory>/settings.json`, read at each call, through the same transports a
 * run's calls take (`BUILTIN_TRANSPORT_FACTORIES`, by the provider runtime, which retries, times out and reads a usage
 * limit as a run's call does). It is sent only what its caller gathered: a bundled, versioned protocol as the system
 * prompt, and the input inside the untrusted-content frame, with secrets masked. Its reply must match the caller's
 * schema and pass the caller's own check; a call that fails, is refused or answers with something else throws a
 * `HelperCallError` the caller records, so a helper call never fails a run. A call is not a run's activity: nothing
 * of it is written into a run's traces or token budget; its caller records what it used.
 */

/** How a helper transport is reached: the CLI's endpoint, or the vendor's API and the variable holding its key. */
interface HelperRoute { readonly providerId: string; readonly endpoint: string; readonly apiKeyEnvVar?: string }

/**
 * The routes of the transports a helper model may take (`HELPER_TRANSPORTS` in run-helper.ts). The APIs are the
 * vendors' own, with the key variables the templates in `examples/model-backed/` name.
 */
const API_ROUTES: Readonly<Record<string, HelperRoute>> = Object.freeze({
  "anthropic-messages": { providerId: "anthropic", endpoint: "https://api.anthropic.com/v1", apiKeyEnvVar: "ARBITRA_ANTHROPIC_API_KEY" },
  "openai-responses": { providerId: "openai", endpoint: "https://api.openai.com/v1", apiKeyEnvVar: "ARBITRA_OPENAI_API_KEY" },
  "gemini-native": { providerId: "google", endpoint: "https://generativelanguage.googleapis.com/v1beta", apiKeyEnvVar: "ARBITRA_GEMINI_API_KEY" },
});
const CLI_PROVIDERS: Readonly<Record<string, string>> = Object.freeze({ "claude-code": "anthropic", codex: "openai", gemini: "google", antigravity: "google" });

/** The route to a helper model's transport; throws for a transport the helper does not take. */
export function helperRoute(transport: string): HelperRoute {
  const api = Object.hasOwn(API_ROUTES, transport) ? API_ROUTES[transport] : undefined;
  if (api !== undefined) return api;
  const cli = cliTransportSupport(transport);
  const providerId = cli === undefined ? undefined : CLI_PROVIDERS[cli.vendor];
  if (cli === undefined || providerId === undefined) throw new Error(`HELPER_TRANSPORT_UNSUPPORTED:${transport}`);
  return { providerId, endpoint: cli.endpoint };
}

/** The vendor a helper model belongs to, as a run's model profiles name theirs (`provider`). */
export function helperProvider(model: HelperModel): string { return helperRoute(model.transport).providerId; }

/** The vendor an endpoint actually reaches, only on an official route the helper also uses. */
export function helperEndpointProvider(endpoint: Pick<ProviderEndpoint, "transport" | "endpoint">): string | null {
  try {
    // OpenAI's chat and Responses APIs share an origin, even though helpers use Responses.
    const route = helperRoute(endpoint.transport === "openai-chat" ? "openai-responses" : endpoint.transport);
    const matches = route.endpoint.startsWith("cli:") ? endpoint.endpoint === route.endpoint
      : new URL(endpoint.endpoint).origin === new URL(route.endpoint).origin;
    return matches ? route.providerId : null;
  } catch { return null; }
}

/** One question to the helper's model. */
export interface HelperQuestion<T> {
  /** A caller that authorised a destination pins that selection through dispatch. Otherwise read current settings. */
  readonly model?: HelperModel;
  /** What the call is for, as its activity is named (`short-summary/<run>`). */
  readonly purpose: string;
  /** The bundled protocol its system prompt is. */
  readonly protocol: { readonly id: string; readonly version: string };
  /** What the caller gathered, sent inside the untrusted-content frame. */
  readonly input: unknown;
  readonly responseSchema: Readonly<Record<string, unknown>>;
  /** The caller's check of the reply; it throws for a reply it refuses. */
  readonly parse: (value: unknown) => T;
  readonly maximumOutputTokens: number;
  readonly signal?: AbortSignal;
}

export interface HelperAnswer<T> {
  readonly value: T;
  readonly model: HelperModel;
  readonly protocol: ProtocolIdentity;
  readonly usage: Pick<TransportUsage, "inputTokens" | "outputTokens">;
  readonly attempts: number;
}

/**
 * Why a helper call gave no answer: `usage_limit` (the model's allowance is out), `provider` (the call failed or ran out
 * of time), `refused` (the model declined), `malformed` (the reply was not JSON, or the caller's check refused it) or
 * `setup` (no route to the model, or the protocol could not be read). The message says what happened, secrets masked.
 */
export class HelperCallError extends Error {
  constructor(readonly kind: "usage_limit" | "provider" | "refused" | "malformed" | "setup", readonly code: string, message: string, readonly model: HelperModel | null, readonly usage: Pick<TransportUsage, "inputTokens" | "outputTokens"> | null = null) {
    super(redactSecrets(message).text.slice(0, 600));
    this.name = "HelperCallError";
  }
}

export interface HelperCallOptions extends TransportFactoryOptions {
  /** Transports by ID that take the place of the built-in ones (a test's or a fixture's scripted ones). */
  readonly factories?: Readonly<Record<string, TransportFactory>>;
  /** Where the protocols are read; the bundled ones by default. */
  readonly protocols?: ProtocolControlPlane;
  /** A call that runs longer is stopped. A CLI takes its time starting; ten minutes by default. */
  readonly timeoutMs?: number;
  /** A failed call is sent again this many times, when its failure is one a retry can help. */
  readonly maximumRetries?: number;
}

/** Ten minutes: a frontier model through its CLI, at its default effort, answers a few short records well within it. */
export const HELPER_CALL_TIMEOUT_MS = 10 * 60_000;
/** A helper call is small by design; one that would read more than this is refused before it is sent. */
export const HELPER_CALL_TOKEN_LIMIT = 200_000;
/** A rough count of a message's tokens, as the provider runtime admits a call by: about three characters a token. */
const estimateTokens = (characters: number): number => Math.ceil(characters / 3);

export class HelperCalls {
  readonly #stateDirectory: string;
  readonly #options: HelperCallOptions;
  readonly #protocols: ProtocolRegistry;

  constructor(stateDirectory: string, options: HelperCallOptions = {}) {
    this.#stateDirectory = stateDirectory;
    this.#options = options;
    this.#protocols = new ProtocolRegistry(options.protocols ?? bundledProtocolControlPlane());
  }

  /** The model a call made now would go to: `helper.model` in the settings, or the default. */
  async model(): Promise<HelperModel> { return (await readHelperSettings(this.#stateDirectory)).model; }

  async ask<T>(question: HelperQuestion<T>): Promise<HelperAnswer<T>> {
    const model = question.model ?? await this.model();
    let protocol;
    let route: HelperRoute;
    try {
      protocol = await this.#protocols.resolve(question.protocol.id, question.protocol.version);
      route = helperRoute(model.transport);
    } catch (error) { throw new HelperCallError("setup", "HELPER_CALL_SETUP", message(error), model); }
    const endpoint: ProviderEndpoint = { id: "helper", providerId: route.providerId, transport: model.transport, endpoint: route.endpoint, ...(route.apiKeyEnvVar === undefined ? {} : { apiKeyEnvVar: route.apiKeyEnvVar }) };
    let registry: ProviderRegistry;
    try { registry = new ProviderRegistry([endpoint], this.#options); }
    catch (error) { throw new HelperCallError("setup", "HELPER_CALL_SETUP", message(error), model); }
    const system = `${protocol.content}\nReturn only JSON matching this schema:\n${JSON.stringify(question.responseSchema)}`;
    const user = frameUntrusted(JSON.stringify(question.input), { sourceId: question.purpose });
    const messages = [{ role: "system" as const, content: redactSecrets(system).text }, { role: "user" as const, content: redactSecrets(user).text }];
    const estimated = estimateTokens(system.length + user.length) + question.maximumOutputTokens;
    const traces: InvocationTrace[] = [];
    // What the call's answers used, one that could not be used and was asked for again included.
    const billed: TransportUsage[] = [];
    const used = (): Pick<TransportUsage, "inputTokens" | "outputTokens"> | null => { const sum = sumUsage(billed); return sum === null ? null : { inputTokens: sum.inputTokens, outputTokens: sum.outputTokens }; };
    const runtime = new ProviderInvocationRuntime({
      transports: registry.transports,
      scheduler: new RateLimitScheduler({ [route.providerId]: { rpm: 60, tpm: 10_000_000, maxConcurrent: 1 } }),
      budget: {
        reserve: (_activity, tokens) => tokens <= HELPER_CALL_TOKEN_LIMIT ? { allowed: true } : { allowed: false, reason: `HELPER_CALL_TOO_LARGE: about ${tokens} tokens, above the ${HELPER_CALL_TOKEN_LIMIT} a helper call may use` },
        recordActual: (_activity, usage) => { billed.push(usage); },
      },
      // Each helper call sends its whole input; nothing carries over to another.
      continuation: new ContinuationStateStore({ async load() { return null; }, async save() {} }, { enabled: false, now: () => 0 }),
      traces: { record: (trace) => { traces.push(trace); } },
      ...(this.#options.suspends === undefined ? {} : { suspends: this.#options.suspends }),
    });
    const signal = question.signal ?? new AbortController().signal;
    try {
      let response;
      try {
        response = await runtime.invoke({ modelId: model.modelId, messages, responseSchema: question.responseSchema, maximumOutputTokens: question.maximumOutputTokens }, {
          activityId: question.purpose, providerId: route.providerId, transportId: "helper", modelId: model.modelId, estimatedTokens: estimated,
          maximumRetries: this.#options.maximumRetries ?? 1, timeoutMs: this.#options.timeoutMs ?? HELPER_CALL_TIMEOUT_MS, signal,
        });
      } catch (error) {
        if (error instanceof ProviderUsageLimitError) throw new HelperCallError("usage_limit", "HELPER_CALL_USAGE_LIMIT", error.message, model, used());
        if (error instanceof ProviderInvocationFailure) {
          if (error.causeCode === "AUTH" || ["CLI_NOT_INSTALLED", "CLI_NOT_LOGGED_IN", "CLI_VERSION_UNSUPPORTED", "CLI_TOO_OLD_FOR_MODEL"].includes(error.transportCode ?? "")) {
            throw new HelperCallError("setup", "HELPER_CALL_SETUP", error.message, model, used());
          }
          if (error.causeCode === "MALFORMED_RESPONSE") throw new HelperCallError("malformed", "HELPER_CALL_NOT_JSON", error.message, model, used());
        }
        const code = error instanceof ProviderInvocationFailure ? `HELPER_CALL_FAILED:${error.causeCode}` : "HELPER_CALL_FAILED";
        throw new HelperCallError("provider", code, message(error), model, used());
      }
      const usage = used() ?? { inputTokens: response.usage.inputTokens, outputTokens: response.usage.outputTokens };
      if (response.refusal !== null) throw new HelperCallError("refused", "HELPER_CALL_REFUSED", `The model declined: ${response.refusal}`, model, usage);
      let reply: unknown = response.structured;
      if (reply === null || reply === undefined) {
        try { reply = JSON.parse(response.text ?? ""); }
        catch { throw new HelperCallError("malformed", "HELPER_CALL_NOT_JSON", "The reply was not JSON.", model, usage); }
      }
      let value: T;
      try { value = question.parse(reply); }
      catch (error) { throw new HelperCallError("malformed", typeof (error as { code?: unknown }).code === "string" ? (error as { code: string }).code : "HELPER_CALL_REPLY_REFUSED", message(error), model, usage); }
      const identity: ProtocolIdentity = { protocolId: protocol.protocolId, protocolVersion: protocol.protocolVersion, protocolHash: protocol.protocolHash };
      return Object.freeze({ value, model, protocol: identity, usage, attempts: traces.length });
    } finally { await registry.close(); }
  }
}

function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }
