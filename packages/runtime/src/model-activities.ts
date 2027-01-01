import { createHash } from "node:crypto";
import { canonicalJson } from "@arbitra/core/config/config-store.js";
import { ModelPool, type ModelInvocationResult } from "@arbitra/providers/model-pool.js";
import { ProviderRegistry, type TransportFactoryOptions } from "@arbitra/providers/registry.js";
import { RateLimitScheduler } from "@arbitra/providers/scheduler.js";
import { DurableTokenBudget } from "@arbitra/providers/token-budget.js";
import { ContinuationStateStore } from "@arbitra/providers/continuation/store.js";
import { ProviderBudgetSuspendedError, ProviderInvocationFailure, ProviderTimeLimitError, ProviderUsageLimitError, type InvocationTrace, type TraceSink } from "@arbitra/providers/runtime.js";
import { BatchItemFailedError, BatchLane, type BatchResolution, type BatchSubmissionRecord, type BatchSubmissionView } from "@arbitra/providers/batch/lane.js";
import { inputBytesPerToken, ModelOutputLimitError, ModelTimeLimitError, outputCeiling, requestCeiling } from "./context-budget.js";
import { sumUsage, type TransportMessage, type TransportTool } from "@arbitra/providers/transport-contract.js";
import { runConfigSchema, type RunConfig } from "@arbitra/schemas/config.js";
import { AFTER_RESET_MS, DEFAULT_FALLBACK_WAIT_MS, providerExecutionSchema } from "@arbitra/schemas/provider-execution.js";
import { redactSecrets } from "@arbitra/security/redaction";
import type { RunStore } from "./run-store.js";
import type { ProtocolIdentity } from "@arbitra/protocols/versioning.js";
import type { PinnedProtocol } from "@arbitra/protocols/registry.js";
import type { ModelActivityTraceRecord } from "@arbitra/persistence/trace.js";
import { batchLaneFor, runStoreBatchBackend, validateBatchLanes } from "./model-batch-lane.js";
import { ENVIRONMENT_VERSIONS_KIND } from "./preflight.js";
import { ModelRoutes, routeCeiling } from "./model-routes.js";
import { LimitWaits, SYSTEM_WAIT_CLOCK, type LimitReset, type WaitClock } from "./limit-waits.js";

/** The transports' options, and the clock a call that waits in place for a usage limit reads (a test's; the computer's by default). */
export interface ModelActivityOptions extends TransportFactoryOptions { readonly waitClock?: WaitClock;
  /** Whether a vendor's usage limit has room before its reset (`hasUsageRoom`, by default), asked while a finder waits for it (FinderWaits). */
  readonly hasUsageRoom?: (vendor: "codex" | "claude") => Promise<boolean> }

/**
 * At most this many waits in one call for its usage limit to reset. A call refused again after a reset (a reset that
 * moved, or a window other use shares) waits again while the resets it has waited for add up to no more than
 * `fallbackWaitMs`, and no more than this many times; then it fails as a limit the run does not wait for.
 */
export const MAXIMUM_LIMIT_WAITS = 3;

export interface ModelActivityRequest<T> {
  readonly activityId: string;
  readonly modelProfileId: string;
  readonly messages: readonly TransportMessage[];
  readonly signal: AbortSignal;
  readonly effort?: "low" | "medium" | "high" | "xhigh" | "max";
  /** Protocol/schema version is part of the durable request identity. */
  readonly protocol: string;
  readonly protocolIdentity?: ProtocolIdentity;
  readonly schema: { parse(value: unknown): T };
  readonly responseMode?: "json" | "harness_turn";
  readonly tools?: readonly TransportTool[];
  readonly protocolAsset?: PinnedProtocol;
  readonly outputSchema?: unknown;
  /** The stage lays its prompt out for caches (verification under protocol 1.1.0): the source label names the protocol
   * and not the activity, so the prompts of all its calls start alike, and a Claude Code call has the locked layer in
   * its system prompt. Part of the identity through the messages it changes. */
  readonly cacheLayout?: boolean;
  /** Never part of the identity: how many characters at the start of the first input every call of the stage sends
   * alike (discovery: the repository index). The harness marks where they end in the prompt for a provider's cache
   * (`TransportMessage.sharedStart`); what is sent is unchanged. Read only for an input whose label names no call. */
  readonly sharedInput?: number;
  readonly sourcePaths?: readonly string[];
  /** With `sourcePaths`: the tools may also read every other file of the snapshot, up to this many bytes a call.
   * Part of the identity through the harness policy. */
  readonly readBeyondSource?: { readonly maximumBytes: number; readonly reading?: ReadingPolicy };
  readonly harnessIdentity?: { readonly id: string; readonly version: string; readonly policyHash: string };
  /** Per-request output reserve; defaults to the run's configured reserve. Part of the identity. */
  readonly maximumOutputTokens?: number;
  /** Marks a bounded advisor call. It is traced under the advisor's own identity. */
  readonly advisor?: AdvisorActivityIdentity;
  /** Return a completed durable result or fail; never dispatch a provider request. */
  readonly replayOnly?: boolean;
  /** The input was admitted at the rate for required input (see inputBytesPerToken), and its tool
   * history is bounded at that rate. It is not part of the identity: the messages are. */
  readonly admittedAsRequired?: boolean;
  /** Never part of the identity: this request composed again, under `activityId`, with `appended` at its end and sized
   * as its stage sizes a first attempt, so optional source gives way to what is appended (an output repair's reason
   * and rejected reply). Without it, a repair is the request's own messages with `appended` added. */
  readonly refit?: (appended: readonly TransportMessage[], activityId: string) => Promise<{ readonly messages: readonly TransportMessage[]; readonly admittedAsRequired: boolean }>;
  /** Bytes of tool results the call may take from the whole snapshot, when its stage allows more than any call may
   * (`SOURCE_READ_BYTES`). Part of the harness policy, so of the identity. */
  readonly sourceReadBytes?: number;
  /** Not itself part of the identity: this call's stage records what it left unread. So an output repair, a new
   * conversation that has read nothing itself, is told which files the rejected attempts read (`filesRead`), and where
   * tool exchanges are archived to fit, that what they read counts. */
  readonly keepsReads?: boolean;
  /** Never part of the identity: the stage that composed this request splits it when a call of it runs past the time
   * limit (`timeoutMs`), so that call is not sent again whole; it fails with ModelTimeLimitError. */
  readonly splitOnTimeLimit?: boolean;
  /** Traced only, never part of the identity: the output repairs this call starts. The harness sets 1 on the first
   * turn of a repair (`/repair-N`), so a sum over traces counts repairs, not the turns they took. */
  readonly repairCount?: number;
  /** Traced only, never part of the identity: failed tool calls whose results this call reads. The tools a turn asks
   * for run after its trace is written, so their failures are counted on the turn that receives them. */
  readonly toolCallErrors?: number;
}

/**
 * How a call reads beyond its source from production-audit 2.1.0 (`DISCOVERY_READS_BY_NAME_FROM`): the reading tools, its
 * fixed text in the system prompt, and a count of the tool turns left. All of it changes what the call sends, so a
 * call on an earlier protocol has no policy and sends what it always sent.
 */
export interface ReadingPolicy {
  /** The call was sent its source files whole, so a tool names their lines rather than repeat them. */
  readonly unitSuppliedWhole: boolean;
  /** Fewer tool turns than the model's profile allows. */
  readonly maximumToolTurns?: number;
}

export interface AdvisorActivityIdentity {
  readonly executorActivityId: string;
  readonly taskId: string;
  readonly useOrdinal: number;
}

export const ADVISOR_HARNESS_ID = "advisor-direct";

/** A request whose stage sets an output ceiling below its model's: the replay identity the same request has under the
 * model's ceiling, and its own ceiling. */
export interface LowerCeilingIdentity { readonly replayIdentity: string; readonly maximumOutputTokens: number }

export interface AnswerProvenance { readonly answeredBy?: string; readonly answeringIdentity?: string }
export interface ActivityReplayRequest {
  readonly activityId: string;
  readonly key: string;
  readonly replayIdentity: string;
  readonly lowerCeiling?: LowerCeilingIdentity;
  readonly fallbackIdentity?: (profile: string) => string | null;
}

function provenance(answer: AnswerProvenance | null): AnswerProvenance {
  if (answer?.answeredBy === undefined) return {};
  return { answeredBy: answer.answeredBy, ...(answer.answeringIdentity === undefined ? {} : { answeringIdentity: answer.answeringIdentity }) };
}

/**
 * A replay run's view of its immutable source run. It answers whether one activity may
 * reuse the source output: only when the activity's stage is compatible under the mode's
 * replay contract and the saved output was produced under the same replay identity, or under
 * the same request with a higher output ceiling (`lowerCeiling`) and wrote no more than this one allows.
 */
export interface ActivityReplaySource {
  dispatched?(activityId: string): Promise<void>;
  lookup(request: ActivityReplayRequest): Promise<AnswerProvenance & { readonly value: unknown; readonly sourceRunId: string; readonly sourceArtifactId: string } | null>;
  /** Record that a looked-up output could not be used after all, e.g. it fails its schema. */
  reject(request: { readonly activityId: string; readonly key: string }, reason: string): Promise<void>;
}

/** A message without the marks that say how it is sent (its shared start, that it stands for archived exchanges), as it is identified, recorded and measured. */
function withoutMarks(message: TransportMessage): TransportMessage {
  const { sharedStart, standsForEarlier, ...rest } = message;
  return sharedStart === undefined && standsForEarlier === undefined ? message : rest;
}

/** The messages as sent, with the marks the stage gave them: a shared start only where redaction left that start as it was. */
function withMarks(sent: readonly TransportMessage[], marked: readonly TransportMessage[]): readonly TransportMessage[] {
  return sent.map((message, index) => {
    const original = marked[index];
    const starts = original?.sharedStart !== undefined && message.content.startsWith(original.content.slice(0, original.sharedStart));
    return !starts && original?.standsForEarlier === undefined ? message
      : { ...message, ...(starts ? { sharedStart: original.sharedStart } : {}), ...(original?.standsForEarlier === undefined ? {} : { standsForEarlier: original.standsForEarlier }) };
  });
}

/** Whether a recorded request sent the same protocol, profile, messages and tools as this one. */
function sameRequest(recorded: { readonly protocol?: unknown; readonly modelProfileId?: unknown; readonly messages?: unknown; readonly tools?: unknown }, current: { readonly protocol: string; readonly modelProfileId: string; readonly messages: unknown; readonly tools: unknown }): boolean {
  return recorded.protocol === current.protocol && recorded.modelProfileId === current.modelProfileId && canonicalJson(recorded.messages) === canonicalJson(current.messages) && canonicalJson(recorded.tools) === canonicalJson(current.tools);
}

/**
 * The transport code of a call a finder left out by a resume would have made. Its provider is not asked: the call fails
 * at once, for this unit alone, so the unit is a gap (`provider_failed`) and the finder goes on to its next. Observed
 * live (memoria, November 11, 2026): Antigravity's Gemini allowance ran out for 72 hours with 5 of a finder's units
 * answered, and the run could only wait.
 */
export const FINDER_LEFT_OUT = "FINDER_LEFT_OUT";

/** Durable, stateless JSON model calls shared by workflow stages. No tool execution. */
export class ModelActivities {
  readonly #pool: ModelPool;
  readonly #config: RunConfig;
  readonly #execution;
  readonly #dispatchWrites = new Map<string, Promise<void>>();
  readonly #traces = new Map<string, InvocationTrace[]>();
  readonly #inflight = new Map<string, { fingerprint: string; promise: Promise<unknown> }>();
  /** Present only when `workflow.modelExecution.batch` explicitly configures a lane. */
  readonly #batch: BatchLane | null;
  readonly #replay: ActivityReplaySource | undefined;
  readonly #budget: DurableTokenBudget;
  readonly #registry: ProviderRegistry;
  /** Which profile answers a call of the profile its stage asked for, once an account has run out (`fallbacks`). */
  readonly #routes: ModelRoutes;

  /** Finders the run goes on without: left out by a resume, or once their allowance ran out (optional-steps.ts). */
  readonly #leftOut: Set<string>;
  /** Ends the waits for a usage limit of a finder's calls once it is left out (leaveOut). */
  readonly #leaving = new Map<string, AbortController>();
  /** The calls that wait in place for their subscription's usage limit to reset, by profile. */
  readonly #waits: LimitWaits;
  readonly #clock: WaitClock;
  /** `fallbackWaitMs`: the resets one call may wait for add up to no more than this. */
  readonly #wait: number;

  constructor(private readonly store: RunStore, config: RunConfig, options: ModelActivityOptions = {}, replay?: ActivityReplaySource, leftOut: readonly string[] = []) {
    this.#replay = replay;
    this.#leftOut = new Set(leftOut);
    this.#config = runConfigSchema.parse(config);
    this.#execution = providerExecutionSchema.parse(this.#config.workflow["modelExecution"]);
    const execution = this.#execution;
    const registry = new ProviderRegistry(execution.endpoints, options);
    this.#registry = registry;
    this.#routes = new ModelRoutes(store, this.#config, execution);
    this.#clock = options.waitClock ?? SYSTEM_WAIT_CLOCK;
    this.#waits = new LimitWaits(store, this.#clock);
    this.#wait = execution.fallbackWaitMs ?? DEFAULT_FALLBACK_WAIT_MS;
    const budget = new DurableTokenBudget(execution.maximumTokens, store.tokenBudgetBackend());
    this.#budget = budget;
    const traces: TraceSink = { dispatched: (id) => {
      if (replay?.dispatched === undefined || this.#dispatchWrites.has(id)) return;
      // Telemetry cannot change whether a provider is called or charged. The final
      // attempt trace also provides evidence if the marker could not be written.
      this.#dispatchWrites.set(id, replay.dispatched(id).catch(() => undefined));
    }, record: (trace) => {
      const traces = this.#traces.get(trace.activityId) ?? [];
      traces.push(trace);
      this.#traces.set(trace.activityId, traces);
    } };
    this.#pool = new ModelPool(registry, Object.entries(this.#config.models).map(([id, profile]) => {
      const endpointId = execution.modelEndpoints[id];
      if (endpointId === undefined) throw new Error(`MODEL_ENDPOINT_ABSENT:${id}`);
      return { id, profile, endpointId };
    }), {
      scheduler: new RateLimitScheduler(execution.rateLimits),
      budget,
      // Each protocol call sends its entire explicit input. Replaying an interrupted
      // call must not silently append it to a provider-side conversation.
      continuation: new ContinuationStateStore({ async load() { return null; }, async save() {} }, { enabled: false, now: () => 0 }),
      traces, ...(options.suspends === undefined ? {} : { suspends: options.suspends }),
    });
    if (execution.batch === undefined) this.#batch = null;
    else {
      validateBatchLanes(this.#config);
      for (const lane of execution.batch.lanes) this.#pool.assertBatchLane(lane.modelProfileId);
      this.#batch = new BatchLane({ namespace: store.runId, driver: (endpointId) => registry.batchDriver(endpointId), budget,
        backend: runStoreBatchBackend(store), traces, requestTimeoutMs: execution.timeoutMs });
    }
  }

  /**
   * Removes what the transports keep for a later turn (a CLI's sessions and their directories). Called once the run
   * that owns these activities settles: a transport only sweeps its kept sessions inside a later call, and a settled
   * run makes none. A transport that fails to close does not keep the others open.
   */
  async close(): Promise<void> { await this.#registry.close(); }

  /** Collects late results and retries reconciliation of uncertain submissions. Never resubmits. */
  async reconcileBatches() { return this.#batchLane().reconcile(); }
  async batchSubmissions(): Promise<readonly BatchSubmissionRecord[]> { return this.#batchLane().submissions(); }
  async batchView(): Promise<readonly BatchSubmissionView[]> { return this.#batchLane().view(); }
  /** Operator decision, against the version they inspected, after checking the provider console for an uncertain submission. */
  async resolveBatchSubmission(submissionId: string, version: string, resolution: BatchResolution, by: string) {
    return this.#batchLane().resolveUncertain(submissionId, version, resolution, by);
  }
  #batchLane(): BatchLane {
    if (this.#batch === null) throw new Error("BATCH_LANE_NOT_CONFIGURED");
    return this.#batch;
  }

  async invoke<T>(input: ModelActivityRequest<T>): Promise<T> {
    if (!input.activityId.trim() || !input.protocol.trim()) throw new Error("INVALID_MODEL_ACTIVITY_IDENTITY");
    if (input.signal.aborted) throw new Error("MODEL_ACTIVITY_CANCELLED");
    if (input.maximumOutputTokens !== undefined && (!Number.isSafeInteger(input.maximumOutputTokens) || input.maximumOutputTokens < 1)) throw new Error("INVALID_MAXIMUM_OUTPUT_TOKENS");
    if (input.advisor !== undefined) {
      // Round-zero discovery is independent: an advisor is structurally unavailable there.
      if (isDiscoveryActivity(input.activityId) || isDiscoveryActivity(input.advisor.executorActivityId)) throw new Error("ADVISOR_DISABLED_IN_DISCOVERY");
      if ((input.tools?.length ?? 0) > 0 || input.responseMode === "harness_turn") throw new Error("ADVISOR_TOOLS_FORBIDDEN");
    }
    const profile = Object.hasOwn(this.#config.models, input.modelProfileId) ? this.#config.models[input.modelProfileId] : undefined;
    if (profile === undefined) throw new Error(`UNKNOWN_MODEL_PROFILE:${input.modelProfileId}`);
    // These marks say how a message is sent, not what: the identity, the recorded request and the estimate leave it
    // out, so a run recorded before it was marked resumes and replays, and it is marked again only as the call is sent.
    const redacted = structuredClone(input.messages).map((message) => ({ ...withoutMarks(message), content: redactSecrets(message.content).text }));
    const messages = profile.quirks.systemPromptSupport === "full" ? redacted : redacted.map((message) => message.role === "system" ? { ...message, role: "user" as const } : message);
    // The run's token limit bounds its spending; it is not part of what a call is sent, so a run paused on its budget
    // and resumed with a raised limit keeps its activities. Records made before this carry the limit (`legacy`). Nor
    // are the fallbacks and dollar caps: they choose which route answers, not what the call asks.
    const identity = (execution: unknown) => hash({ protocol: input.protocol, protocolIdentity: input.protocolIdentity ?? null, modelProfileId: input.modelProfileId, profile, execution, messages, effort: input.effort ?? null, responseMode: input.responseMode ?? "json", tools: input.tools ?? [], harnessIdentity: input.harnessIdentity ?? null, sourcePaths: input.sourcePaths === undefined ? null : [...input.sourcePaths].sort(),
      ...(input.maximumOutputTokens === undefined ? {} : { maximumOutputTokens: input.maximumOutputTokens }), ...(input.advisor === undefined ? {} : { advisor: input.advisor }) });
    const fingerprint = identity({ ...this.#execution, maximumTokens: undefined, fallbacks: undefined, maximumCostUsd: undefined, fallbackWaitMs: undefined });
    const legacy = identity(this.#execution);
    const replayIdentity = this.#replayIdentity(input, profile, messages);
    const key = `model-activity-${hash(input.activityId)}`;
    const inflight = this.#inflight.get(key);
    if (inflight !== undefined) {
      // Two requests under one activity in one process: a stage's own fault, not work recorded by another build.
      if (inflight.fingerprint !== fingerprint) throw new Error("MODEL_ACTIVITY_INPUT_CHANGED");
      return input.schema.parse(await inflight.promise);
    }
    const promise = this.execute(input, messages, fingerprint, key, replayIdentity, legacy);
    this.#inflight.set(key, { fingerprint, promise });
    try { return await promise; }
    finally { this.#inflight.delete(key); }
  }

  /**
   * The identity a replay compares: the complete request and the model/endpoint that
   * answers it, but not run-local budget, retry, rate or lane settings, which cannot change
   * the meaning of a saved output.
   */
  #replayIdentity(input: ModelActivityRequest<unknown>, profile: unknown, messages: readonly TransportMessage[], maximumOutputTokens = requestCeiling(this.#config, input)): string {
    const endpointId = this.#execution.modelEndpoints[input.modelProfileId];
    return hash({ protocol: input.protocol, protocolIdentity: input.protocolIdentity ?? null, modelProfileId: input.modelProfileId, profile,
      endpoint: this.#execution.endpoints.find(({ id }) => id === endpointId) ?? null, maximumOutputTokens,
      messages, effort: input.effort ?? null, responseMode: input.responseMode ?? "json", tools: input.tools ?? [], harnessIdentity: input.harnessIdentity ?? null,
      sourcePaths: input.sourcePaths === undefined ? null : [...input.sourcePaths].sort() });
  }

  #answeringIdentity(id: string): string | null {
    const profile = this.#config.models[id];
    const endpoint = this.#execution.endpoints.find((item) => item.id === this.#execution.modelEndpoints[id]);
    return profile === undefined || endpoint === undefined ? null : hash({ profile, endpoint });
  }

  #fallbackIdentity(requested: string, answeredBy: string): string | null {
    const seen = new Set([requested]);
    const fallbacks = this.#execution.fallbacks;
    for (let id = fallbacks?.[requested]; id !== undefined && !seen.has(id); id = fallbacks?.[id]) {
      if (id === answeredBy) return this.#answeringIdentity(id);
      seen.add(id);
    }
    return null;
  }

  private async execute<T>(input: ModelActivityRequest<T>, messages: readonly TransportMessage[], fingerprint: string, key: string, replayIdentity: string, legacy: string): Promise<T> {
    const profile = this.#config.models[input.modelProfileId];
    if (profile === undefined) throw new Error("TRACE_PROFILE_ABSENT");
    const existing = await this.read(key) as { fingerprint?: unknown; value?: unknown; replayIdentity?: unknown } | null;
    if (existing !== null) {
      // The fingerprint binds the run's whole execution settings; the replay identity binds only what the call meant
      // (its request, model and endpoint). An answer of the same meaning is kept when a resume gave another stage's
      // role to a new profile, which changes those settings and nothing this call sent.
      if (!matchesRequest(existing, fingerprint, legacy, replayIdentity)) throw await this.#inputChanged(input.activityId);
      return input.schema.parse(existing.value);
    }
    // A paid answer is saved, then its trace, then the mapping above. When the mapping write fails, or the process
    // stops before it, the answer is on disk but unmapped, and asking the provider again pays for it twice.
    // The trace names the saved answer, so it is taken from there, and only from a trace of this exact request that
    // validated its output, with the output intact under its content address and bound to the same request.
    // Writing the mapping first instead would not cover a failed mapping write, and a process stopping after it
    // would leave a completed activity without its trace.
    const prior = await this.read(`${key}-trace`) as ActivityTraceArtifact | null;
    const recovered = await this.#validatedOutput(prior, input.activityId, fingerprint, legacy, replayIdentity);
    if (recovered !== null) {
      const value = input.schema.parse(recovered.value);
      await this.store.publish(key, { fingerprint, value, replayIdentity, ...provenance(prior) }, input.activityId);
      return value;
    }
    // A stop before the trace publication leaves only the validated answer receipt.
    const receipt = await this.read(`recovery-${key}`) as AnswerReceipt | null;
    if (receipt !== null && receipt.terminal.activityId === input.activityId && receipt.terminal.runId === this.store.runId) {
      const saved = await this.#validatedOutput(receipt, input.activityId, fingerprint, legacy, replayIdentity);
      if (saved !== null) {
        const value = input.schema.parse(saved.value);
        const terminal = await this.store.recoverModelTrace(receipt.terminal);
        await this.store.publish(`${key}-trace`, { ...receipt, terminal, executions: terminal.attempt,
          attempts: [...(prior?.attempts ?? []), ...(receipt.attempts ?? [])] }, input.activityId);
        await this.store.publish(key, { fingerprint, value, replayIdentity, ...provenance(receipt) }, input.activityId);
        return value;
      }
    }
    if (input.replayOnly === true) throw new Error("MODEL_ACTIVITY_NOT_COMPLETED");
    // A replay run consults its source only for activities it has not started itself.
    if (this.#replay !== undefined && await this.read(`${key}-input`) === null) {
      // A stage that lowered its ceiling after the source ran (verification's 16,000 tokens an answer, October 25, 2026,
      // where earlier runs asked for the model's 128,000) may still take an answer that wrote no more than that.
      const ceiling = outputCeiling(this.#config, input.modelProfileId);
      const lowerCeiling = input.maximumOutputTokens !== undefined && input.maximumOutputTokens < ceiling ? { replayIdentity: this.#replayIdentity(input, profile, messages, ceiling), maximumOutputTokens: input.maximumOutputTokens } : undefined;
      const reused = await this.#replay.lookup({ activityId: input.activityId, key, replayIdentity, fallbackIdentity: (id) => this.#fallbackIdentity(input.modelProfileId, id), ...(lowerCeiling === undefined ? {} : { lowerCeiling }) });
      if (reused !== null) {
        let value: T | undefined;
        try { value = input.schema.parse(reused.value); }
        catch { await this.#replay.reject({ activityId: input.activityId, key }, "source_output_invalid"); }
        if (value !== undefined) {
          // Reuse makes no provider call and charges no budget in this run. Provenance names
          // the immutable source artifact the output came from.
          await this.store.publish(key, { fingerprint, value, replayIdentity, ...provenance(reused), replayedFrom: { runId: reused.sourceRunId, artifactId: reused.sourceArtifactId } }, input.activityId);
          return value;
        }
      }
    }
    // A finder left out of the run answers from what it recorded only.
    if (this.#leftOut.has(input.modelProfileId)) throw new ProviderInvocationFailure(`${FINDER_LEFT_OUT}: ${input.modelProfileId} was left out of the run`, 0, "LEFT_OUT", FINDER_LEFT_OUT);
    const maximumOutputTokens = input.maximumOutputTokens ?? outputCeiling(this.#config, input.modelProfileId);
    // UTF-8 bytes at the run's rate provide an admission estimate, not actual token usage. Input admitted as
    // required is counted at its own rate here too, or the provider pool would refuse what the stage admitted.
    const rates = inputBytesPerToken(this.#config);
    const estimatedInput = Math.ceil(Buffer.byteLength(JSON.stringify({ messages, tools: input.tools ?? [] }), "utf8") / (input.admittedAsRequired === true ? rates.required : rates.usual));
    const estimatedTokens = estimatedInput + maximumOutputTokens;
    const estimate = { inputTokens: estimatedInput, outputTokens: maximumOutputTokens, requestedProfile: input.modelProfileId, needsTools: (input.tools?.length ?? 0) > 0 };
    // The profile that answers: the one the stage asked for, or its fallback once its account has run out or its dollar
    // limit could not take this call. A run whose profiles are all out pauses here, before anything is sent. What the
    // call could cost is held against a dollar limit until it is settled (ModelRoutes).
    await this.#routes.route(input.modelProfileId, input.effort, estimate);
    // Record identity before spend so a failed or interrupted activity cannot be
    // resumed with a different prompt/profile under the same durable activity ID.
    const identity = await this.read(`${key}-input`) as {
      fingerprint?: unknown; protocol?: unknown; modelProfileId?: unknown; messages?: unknown; tools?: unknown;
      settings?: Record<string, string>; settingsChange?: { previousInput: string; changed: string[]; unknown: string[] };
    } | null;
    if (identity !== null && identity.fingerprint !== fingerprint && identity.fingerprint !== legacy && !sameRequest(identity, { protocol: input.protocol, modelProfileId: input.modelProfileId, messages, tools: input.tools ?? [] })) throw await this.#inputChanged(input.activityId);
    // Keep comparisons stable across serialization without recording endpoint or profile details.
    const endpointId = this.#execution.modelEndpoints[input.modelProfileId];
    const settings: Record<string, string> = {
      effort: hash(input.effort ?? null), maximumOutputTokens: hash(maximumOutputTokens), profile: hash(canonicalJson(profile)),
      endpoint: hash(canonicalJson(this.#execution.endpoints.find(item => item.id === endpointId) ?? null)),
      protocolIdentity: hash(canonicalJson(input.protocolIdentity ?? null)), responseMode: hash(input.responseMode ?? "json"),
      harnessIdentity: hash(canonicalJson(input.harnessIdentity ?? null)),
    };
    let settingsChange = identity?.settingsChange;
    if (identity !== null) {
      const changed: string[] = []; const unknown: string[] = [];
      for (const name of Object.keys(settings)) {
        if (identity.settings?.[name] === undefined) unknown.push(name);
        else if (identity.settings[name] !== settings[name]) changed.push(name);
      }
      if (changed.length || unknown.length) {
        // Preserve the old input and its link to any earlier settings before replacing the active kind.
        const previous = await this.store.publish(`superseded-${key}-${hash(canonicalJson(identity))}`, identity, input.activityId);
        settingsChange = { previousInput: previous.artifactId, changed, unknown };
      }
    }
    const requestArtifact = await this.store.publish(`${key}-input`, { activityId: input.activityId, fingerprint, protocol: input.protocol,
      modelProfileId: input.modelProfileId, messages, tools: input.tools ?? [], settings, ...(settingsChange ? { settingsChange } : {}) });
    // Held last, once nothing before the call can fail: a hold nobody settles would count as possibly charged.
    let { route, heldUsd: held } = await this.#routes.admit(input.modelProfileId, input.effort, estimate, input.signal);
    let result: ModelInvocationResult | undefined;
    let value!: T;
    let outputValidated = false;
    let failed = false;
    let failure: unknown = null;
    let outputArtifactRef: string | null = null;
    // The waits this call made for a usage limit to reset: how many, the resets they waited for, and how long they took.
    const waited: Waited = { count: 0, resetsMs: 0, ms: 0 };
    // Each try sent is paid for, so each is settled by itself, by what it said it used; what one held is let go only
    // where it provably used nothing. A try sent again is held anew, and the dollar limit decides whether it fits.
    const costs: (number | null)[] = [];
    let settled = 0;
    const settle = async (): Promise<void> => {
      for (const sent of (this.#traces.get(input.activityId) ?? []).slice(settled)) {
        settled += 1;
        if (sent.released !== undefined) continue;
        const holding = held;
        held = 0;
        costs.push(await this.#routes.charge(route, sent.usage, input.effort, holding));
      }
    };
    const beforeResend = async (): Promise<void> => {
      await settle();
      if (held > 0) return;
      const next = await this.#routes.readmit(route, estimate);
      if (next === null) throw new NoRoomForTryError(route);
      held = next;
    };
    const startedAt = Date.now();
    try {
      // A call refused because its account ran out is sent again to the profile's fallback, when it has one: the
      // calls left of a stage already running go there too, and the run goes on instead of pausing. One refused by a
      // subscription's limit that resets within `fallbackWaitMs` waits in place until a minute after the reset and is
      // sent again, while the run's other calls go on; a call of a profile whose calls wait so waits with them, unsent.
      // A waiting call holds no budget reservation or scheduler slot (each send takes and gives back its own), and the
      // wait counts toward neither its time limit nor its retries, which start afresh with each send. Observed live (a
      // real-project audit, November 21, 2026): Sol met Codex's five-hour limit seven minutes before its reset, its
      // discovery failed, and Sol sat idle for two hours until Opus's discovery ended and the run could pause and resume.
      let refusal: (LimitReset & { detail: string }) | undefined;
      for (;;) {
        try {
          const pending = refusal ?? this.#waits.pending(route);
          if (pending !== undefined) {
            const delay = Math.max(0, pending.resetsAt - this.#clock.now());
            if (!this.#mayWait(waited, delay)) throw new ProviderUsageLimitError("Profile is waiting for its usage limit to reset.", 0, delay);
            const detail = refusal?.detail ?? "";
            refusal = undefined;
            await this.#waitForReset(input, route, pending, detail, waited);
            continue;
          }
          result = await this.#send(input, messages, route, estimatedTokens, maximumOutputTokens, fingerprint, key, beforeResend);
          break;
        }
        catch (error) {
          // The dollar limit has no room for another try: the call goes to the fallback, or the run pauses here.
          if (error instanceof NoRoomForTryError && !input.signal.aborted) { ({ route, heldUsd: held } = await this.#routes.admit(input.modelProfileId, input.effort, estimate, input.signal)); continue; }
          if (!(error instanceof ProviderUsageLimitError) || input.signal.aborted) throw error;
          // Refused for its account's limit, the try used nothing: what it held is let go.
          await settle();
          const releasing = held;
          held = 0;
          await this.#routes.release(route, releasing);
          const resetIn = error.retryAfterMs;
          const canWait = resetIn !== null && this.#mayWait(waited, resetIn);
          const resetsAt = this.#clock.now() + (resetIn ?? 0);
          const reset = { resetsAt, until: resetsAt + AFTER_RESET_MS };
          if (!canWait && resetIn !== null) await this.#waits.extend(route, reset);
          const next = await this.#routes.exhausted(route, error, input.effort, canWait, estimate);
          if (next === null) throw waited.count === 0 ? error : new UsageLimitAfterWaitError(error, waited.ms);
          if (next !== "wait") { ({ route, heldUsd: held } = await this.#routes.admit(next.route, input.effort, estimate, input.signal)); continue; }
          refusal = { ...reset, detail: error.message };
        }
      }
      await settle();
      const harnessTurn = input.responseMode === "harness_turn";
      if (!harnessTurn && result.response.refusal !== null) throw new Error("MODEL_ACTIVITY_REFUSED");
      if (!harnessTurn && result.response.toolCalls.length > 0) throw new Error("MODEL_ACTIVITY_UNEXPECTED_TOOL_CALLS");
      let parsed: unknown = harnessTurn ? { text: result.response.text, toolCalls: result.response.toolCalls, refusal: result.response.refusal, usage: result.response.usage } : result.response.structured;
      if (!harnessTurn && parsed === null) {
        parsed = parsePromptJson(result.response.text ?? "");
      }
      // Always return the same redacted payload that a resumed call will receive.
      const safe = JSON.parse(JSON.stringify(parsed, (_key, value: unknown) => typeof value === "string" ? redactSecrets(value).text : value)) as unknown;
      // Nested tool arguments are schema-opaque. Canonicalize them before first use
      // so artifact serialization cannot change later model-history fingerprints.
      value = input.schema.parse(JSON.parse(canonicalJson(safe)));
      outputValidated = true;
      outputArtifactRef = (await this.store.artifacts.put({ activityId: input.activityId, fingerprint, replayIdentity, value }, "json", { durability: "expensive" })).relativePath;
    } catch (error) {
      failed = true;
      failure = error;
      // A try that failed after it was sent may have been charged. What is still held then is for one that used nothing.
      await settle().catch(() => undefined);
      await this.#routes.release(route, held).catch(() => undefined);
      held = 0;
    }
    try {
      const traces = this.#traces.get(input.activityId) ?? [];
      this.#traces.delete(input.activityId);
      await this.#dispatchWrites.get(input.activityId);
      this.#dispatchWrites.delete(input.activityId);
      const answering = this.#config.models[route] ?? profile;
      const endpointId = this.#execution.modelEndpoints[route];
      const endpoint = this.#execution.endpoints.find(({ id }) => id === endpointId);
      const refusal = result?.response.refusal ?? null;
      const outcome = input.signal.aborted ? "cancelled" : refusal !== null ? "refusal" : failure !== null ? "error" : "success";
      // Known only when each failed attempt said what it used, or provably used nothing (its reservation was released).
      const used = traces.flatMap((entry) => entry.outcome === "completed" ? result?.response.usage ?? null : entry.released === undefined ? entry.usage : []);
      const usage = used.includes(null) ? null : sumUsage(used.filter((each) => each !== null));
      const costUsd = costs.length === 0 || costs.includes(null) ? null : costs.reduce<number>((sum, cost) => sum + (cost ?? 0), 0);
      const terminal: Omit<ModelActivityTraceRecord, "attempt"> = {
        schemaVersion: 1, runId: this.store.runId, nodeId: input.activityId.split("/")[0] ?? input.activityId, activityId: input.activityId,
        modelId: answering.modelId, modelProfileVersion: hash(answering), transportId: answering.transport, transportVersion: result?.response.transportVersion ?? "1.0.0",
        harnessId: input.advisor !== undefined ? ADVISOR_HARNESS_ID : input.harnessIdentity?.id ?? "direct-json", harnessVersion: input.harnessIdentity?.version ?? "1.0.0", harnessPolicyHash: input.harnessIdentity?.policyHash ?? hash({ tools: input.tools ?? [] }),
        protocolId: input.protocolIdentity?.protocolId ?? input.protocol.split("@")[0] ?? input.protocol,
        protocolVersion: input.protocolIdentity?.protocolVersion ?? input.protocol.split("@")[1] ?? "unversioned",
        protocolHash: input.protocolIdentity?.protocolHash ?? hash(input.protocol), promptHash: hash({ messages, tools: input.tools ?? [] }), resolvedProviderConfigHash: hash({ endpoint, modelId: answering.modelId, effort: result?.effort ?? null }),
        capability: answering.capabilityTier, effortRequested: input.effort ?? null, effortResolved: result?.effort?.applied ?? null,
        inputArtifactRefs: [requestArtifact.ref.relativePath], outputArtifactRef,
        // A wait for a usage limit to reset is not the call's own time.
        durationMs: Math.max(0, Date.now() - startedAt - waited.ms), tokenUsage: usage, costUsd,
        cacheHitRate: usage?.inputTokens != null && usage.inputTokens > 0 && usage.cacheReadTokens !== null ? Math.min(1, usage.cacheReadTokens / usage.inputTokens) : null,
        toolCallCount: result?.response.toolCalls.length ?? 0, toolCallErrors: input.toolCallErrors ?? 0, repairCount: input.repairCount ?? 0,
        refusal: outcome === "refusal" ? refusal : null,
        error: outcome === "error" || outcome === "cancelled" ? { code: outcome === "cancelled" ? "CANCELLED" : failure instanceof Error ? failure.name : "UNKNOWN", message: failure instanceof Error ? failure.message : outcome } : null,
        continuationState: null, outcome,
        // Advisor calls are separate traces; their total is null whenever either side is unreported.
        advisorTokens: input.advisor === undefined || usage?.inputTokens == null || usage.outputTokens == null ? null : usage.inputTokens + usage.outputTokens,
      };
      const receipt = {
        activityId: input.activityId, protocol: input.protocol, fingerprint, replayIdentity,
        protocolIdentity: input.protocolIdentity ?? null,
        modelProfileId: input.modelProfileId,
        // The fallback that answered, when the profile asked for had run out.
        ...(route === input.modelProfileId ? {} : { answeredBy: route, answeringIdentity: this.#answeringIdentity(route) }),
        // The waits it made in place for its usage limit to reset, and how long they took.
        ...(waited.count === 0 ? {} : { waitedForLimit: { waits: waited.count, ms: waited.ms } }),
        outputValidated,
        terminal, attempts: traces,
        provenance: result === undefined ? null : {
          endpointId: result.endpointId, providerId: result.providerId, transport: result.transport,
          modelId: result.modelId, effort: result.effort, usage: result.response.usage,
          structuredOutputTier: result.response.structuredOutputTier, providerRequestId: result.response.providerRequestId, ...(result.response.transportVersion === undefined ? {} : { transportVersion: result.response.transportVersion }),
          lane: result.batch === undefined ? "interactive" : "batch", ...(result.batch === undefined ? {} : { batch: result.batch }),
        },
      };
      // Publish the content address before even looking up the attempt. The distinct
      // prefix keeps a receipt out of completed-answer and trace counts.
      let receiptFailure: { error: unknown } | undefined;
      if (outputArtifactRef !== null) {
        try { await this.store.publish(`recovery-${key}`, receipt); }
        catch (error) {
          // Still try the legacy trace path, so a failed receipt alone cannot cost another call.
          receiptFailure = { error };
        }
      }
      const executions = await this.store.nextModelTraceAttempt(input.activityId);
      const fullTrace = { ...terminal, attempt: executions };
      await this.store.recordModelTrace(fullTrace);
      await this.store.publish(`${key}-trace`, { ...receipt, executions, terminal: fullTrace,
        attempts: [...(prior?.attempts ?? []), ...traces] }, input.activityId);
      if (receiptFailure) throw receiptFailure.error;
    } catch (error) {
      if (!failed) throw error;
      // A disk error must not replace the typed pause or split in flight. Never log provider data.
      process.emitWarning(`Could not save the model trace for ${key} after a failed call.`, { code: "MODEL_TRACE_WRITE_FAILED" });
    }
    if (failed) {
      // A response cut at the output ceiling is incomplete, not merely malformed.
      if (failure instanceof ProviderInvocationFailure && failure.causeCode === "OUTPUT_LIMIT" || failure instanceof BatchItemFailedError && failure.code === "OUTPUT_LIMIT") throw new ModelOutputLimitError(input.activityId);
      // A call past its time limit that the provider did not send again: the stage that made it splits it.
      if (failure instanceof ProviderTimeLimitError) throw new ModelTimeLimitError(input.activityId);
      throw failure;
    }
    await this.store.publish(key, { fingerprint, value, replayIdentity, ...(route === input.modelProfileId ? {} : { answeredBy: route, answeringIdentity: this.#answeringIdentity(route) }) }, input.activityId);
    return value;
  }

  /**
   * One call of a request on `route`: the profile its stage asked for, or the fallback that answers for it. The
   * request keeps its identity (what the stage asked, of which profile); only what the answering profile cannot take
   * is fitted to it: system messages, when it reads none, and the output ceiling, when its own is lower.
   */
  async #send(input: ModelActivityRequest<unknown>, messages: readonly TransportMessage[], route: string, estimatedTokens: number, maximumOutputTokens: number, fingerprint: string, key: string, beforeResend: () => Promise<void>): Promise<ModelInvocationResult> {
    const asked = route === input.modelProfileId;
    const answering = this.#config.models[route];
    if (answering === undefined) throw new Error(`UNKNOWN_MODEL_PROFILE:${route}`);
    const sent = withMarks(asked || answering.quirks.systemPromptSupport === "full" ? messages : messages.map((message) => message.role === "system" ? { ...message, role: "user" as const } : message), input.messages);
    const ceiling = routeCeiling(asked, maximumOutputTokens, answering.limits.maxOutputTokens);
    const invocation = {
      activityId: input.activityId, modelProfileId: route, estimatedTokens: estimatedTokens - maximumOutputTokens + ceiling,
      maximumRetries: this.#execution.maximumRetries, timeoutMs: this.#execution.timeoutMs,
      signal: input.signal, beforeResend, ...(input.effort === undefined ? {} : { effort: input.effort }), ...(input.splitOnTimeLimit === true ? { retryTimeouts: false } : {}),
    };
    const request = { messages: sent, maximumOutputTokens: ceiling, ...(input.tools === undefined ? {} : { tools: input.tools }) };
    // Only explicitly configured (model, node) pairs use the batch lane; tool-bearing
    // requests are interactive by definition and never move onto it.
    const lane = this.#batch === null || (input.tools?.length ?? 0) > 0 || input.advisor !== undefined ? undefined : batchLaneFor(this.#execution, route, input.activityId);
    return this.#batch === null || lane === undefined ? this.#pool.invoke(request, invocation)
      : this.#pool.invokeBatch(request, { ...invocation, lane: this.#batch, settings: lane, fingerprint, traceId: key });
  }

  /** Whether a call that has waited `waited` may wait for a reset `resetIn` milliseconds away (MAXIMUM_LIMIT_WAITS). */
  #mayWait(waited: Waited, resetIn: number): boolean {
    return waited.count < MAXIMUM_LIMIT_WAITS && waited.resetsMs + Math.max(0, resetIn) <= this.#wait;
  }

  /**
   * Waits in place for the usage limit `route` met to reset (LimitWaits). A run cancelled meanwhile ends the wait at
   * once, and so does a finder left out of the run, whose answer is no longer needed: the call then fails as cancelled,
   * or as left out, and is not sent.
   */
  async #waitForReset(input: ModelActivityRequest<unknown>, route: string, reset: LimitReset, detail: string, waited: Waited): Promise<void> {
    const started = this.#clock.now();
    const maximumResetAt = started + this.#wait - waited.resetsMs;
    const ended = await this.#waits.wait(route, { ...reset, detail }, { maximumResetAt, cancelled: input.signal, leftOut: this.#leavingSignal(input.modelProfileId) });
    waited.count += 1; waited.resetsMs += Math.max(0, ended.resetsAt - started); waited.ms += ended.waitedMs;
    if (ended.outcome === "cancelled") throw new ProviderInvocationFailure("Provider request cancelled while it waited for its usage limit to reset", 0, "CANCELLED");
    if (ended.outcome === "went_on" && ended.resetsAt > maximumResetAt) throw new ProviderUsageLimitError("Extended usage reset exceeds the wait allowance.", 0, Math.max(0, ended.resetsAt - this.#clock.now()));
    if (ended.outcome === "left_out") throw new ProviderInvocationFailure(`${FINDER_LEFT_OUT}: ${input.modelProfileId} was left out of the run`, 0, "LEFT_OUT", FINDER_LEFT_OUT);
  }

  /** Aborts when `profile` is left out of the run (leaveOut). */
  #leavingSignal(profile: string): AbortSignal {
    let leaving = this.#leaving.get(profile);
    if (leaving === undefined) {
      leaving = new AbortController();
      if (this.#leftOut.has(profile)) leaving.abort();
      this.#leaving.set(profile, leaving);
    }
    return leaving.signal;
  }

  /** What the run has spent on its priced API profiles, and the switches its profiles made. */
  async routes() { return this.#routes.state(); }

  /**
   * Whether the run waits for this usage limit rather than go on without the call (ModelRoutes.waits). A call waits in
   * place for a limit the run waits for, so its stage meets one only from a call that could not; and one a call met again
   * after it had waited as long as the run waits (UsageLimitAfterWaitError) is not waited for again: an optional step
   * goes on without its model, as for a limit that resets later.
   */
  waitsFor(profile: string, error: ProviderUsageLimitError): boolean { return !(error instanceof UsageLimitAfterWaitError) && this.#routes.waits(profile, error); }

  /** From now on a call of this finder fails at once, unsent, as for a finder a resume left out; one that waits for its usage limit stops waiting. */
  leaveOut(profile: string): void { this.#leftOut.add(profile); this.#leaving.get(profile)?.abort(); }

  /**
   * Charge an activity that runs outside the provider pool (a native harness process)
   * to the same durable run budget. The reservation is committed before launch and
   * stays charged at its full estimate until measured usage replaces it.
   */
  async reserveExternal(activityId: string, estimatedTokens: number): Promise<string> {
    const reservation = await this.#budget.reserve(activityId, estimatedTokens);
    if (!reservation.allowed || reservation.reservationId === undefined) throw new ProviderBudgetSuspendedError(reservation.reason ?? "Run token budget exhausted");
    return reservation.reservationId;
  }

  /** Record harness-reported usage for an external reservation. Partial usage never lowers the charge below the estimate. */
  async recordExternalUsage(activityId: string, reservationId: string, usage: NonNullable<InvocationTrace["usage"]>): Promise<void> {
    await this.#budget.recordActual(activityId, usage, reservationId);
  }

  /** Measured usage of a finished activity: null means unknown, never zero. Absent trace → undefined. */
  async activityUsage(activityId: string): Promise<{ readonly usage: InvocationTrace["usage"] | null; readonly outcome: string } | undefined> {
    const trace = await this.read(`model-activity-${hash(activityId)}-trace`) as { terminal?: ModelActivityTraceRecord } | null;
    if (trace?.terminal === undefined) return undefined;
    return { usage: trace.terminal.tokenUsage, outcome: trace.terminal.outcome };
  }

  /** The refusal of a recorded activity this build asks for differently, with the build the run recorded at its start. */
  async #inputChanged(activityId: string): Promise<ModelActivityInputChangedError> {
    const started = await this.read(ENVIRONMENT_VERSIONS_KIND) as { arbitra?: unknown } | null;
    return new ModelActivityInputChangedError(activityId, typeof started?.arbitra === "string" ? started.arbitra : null);
  }

  /** The answer a trace of this request recorded as validated, when its saved copy is intact and of the same request. */
  async #validatedOutput(trace: ActivityTraceArtifact | null, activityId: string, fingerprint: string, legacy: string, replayIdentity: string): Promise<{ readonly value: unknown } | null> {
    const ref = trace?.terminal?.outputArtifactRef;
    if (trace?.outputValidated !== true || typeof ref !== "string" || !matchesRequest(trace, fingerprint, legacy, replayIdentity)
      || trace.activityId !== undefined && trace.activityId !== activityId) return null;
    try {
      // Read by content address: a file whose bytes do not hash to its name is refused.
      const output = await this.store.artifacts.getByRelativePath<RequestIdentity & { activityId?: unknown; value?: unknown }>(ref);
      if (output.activityId !== undefined && output.activityId !== activityId) return null;
      return matchesRequest(output, fingerprint, legacy, replayIdentity) && Object.hasOwn(output, "value") ? { value: output.value } : null;
    } catch { return null; }
  }

  private async read(kind: string): Promise<unknown> {
    const artifact = await this.store.artifactByKind(kind);
    return artifact === undefined ? null : JSON.parse((await this.store.readArtifact(artifact.artifactId)).content) as unknown;
  }
}

/**
 * A recorded activity whose request this build of arbitra makes differently. The refusal stands: the record answers
 * another request, and asking again would pay for the work twice. The message says which activity, and to resume with
 * the build the run started on (named when the run recorded it) or start a new run. Observed live (veritra, October
 * 25, 2026): a change to one sentence every critic batch carries failed the resume with the bare code.
 */
export class ModelActivityInputChangedError extends Error {
  constructor(readonly activityId: string, readonly startedOn: string | null) {
    super(`MODEL_ACTIVITY_INPUT_CHANGED:${activityId}: the request this version of arbitra makes for ${activityId} differs from the one the run recorded, so the run cannot reuse that work. Resume it with the arbitra version it started on,${startedOn === null ? "" : ` ${JSON.stringify(startedOn)},`} or start a new run.`);
    this.name = "ModelActivityInputChangedError";
  }
}

/**
 * A usage limit a call met again after it had waited in place for resets as long as the run waits (`fallbackWaitMs`,
 * MAXIMUM_LIMIT_WAITS times at most). The call does not wait again: a core stage pauses the run as rate limited, as for
 * any usage limit, and the run helper resumes it after the reset; an optional step goes on without its model
 * (ModelActivities.waitsFor). The reason says how long the call had waited.
 */
export class UsageLimitAfterWaitError extends ProviderUsageLimitError {
  constructor(error: ProviderUsageLimitError, readonly waitedMs: number) {
    const minutes = Math.max(1, Math.round(waitedMs / 60_000));
    super(`${error.message} The call had already waited ${minutes} minute${minutes === 1 ? "" : "s"} in place for its limit to reset.`, error.attempts, error.retryAfterMs);
    this.name = "ProviderUsageLimitError";
  }
}

/** A call that failed is not sent to `profile` again: its dollar limit has no room for another try. Never leaves this module. */
class NoRoomForTryError extends Error {
  constructor(profile: string) { super(`MODEL_COST_CAP_REACHED:${profile}`); this.name = "NoRoomForTryError"; }
}

/** The waits one call made for a usage limit to reset: how many, the resets they waited for, and how long they took. */
interface Waited { count: number; resetsMs: number; ms: number }

interface RequestIdentity { readonly fingerprint?: unknown; readonly replayIdentity?: unknown }

/** Older outputs have no replay identity and still require an exact fingerprint. */
function matchesRequest(saved: RequestIdentity, fingerprint: string, legacy: string, replayIdentity: string): boolean {
  return saved.fingerprint === fingerprint || saved.fingerprint === legacy || saved.replayIdentity === replayIdentity;
}

/** The `-trace` artifact of an activity, as far as a later call of it reads it. */
interface ActivityTraceArtifact extends AnswerProvenance, RequestIdentity { readonly activityId?: unknown; readonly attempts?: InvocationTrace[]; readonly executions?: number; readonly outputValidated?: unknown; readonly terminal?: { readonly outputArtifactRef?: unknown } }

interface AnswerReceipt extends ActivityTraceArtifact { readonly terminal: Omit<ModelActivityTraceRecord, "attempt"> }

function isDiscoveryActivity(activityId: string): boolean { return activityId.endsWith("/discovery") || activityId.split("/").includes("discovery"); }
function hash(value: unknown): string { return createHash("sha256").update(JSON.stringify(value)).digest("hex"); }

/**
 * The prompt compiler asks every model to quote source into a <quotes> block before
 * reasoning, so a prompt-JSON reply is legitimately quotes, optional reasoning and then the
 * JSON document, often in a Markdown fence (observed live on Gemini through the
 * OpenAI-compatible endpoint). The answer is the document that ends the reply: either the
 * whole reply, a closing fenced block, or a JSON object starting on its own line and running
 * to the end. Nothing may follow it, and JSON embedded mid-prose is never picked.
 *
 * Two slips are read past, because sending the reply back costs a whole call: closing brackets
 * left over after a complete document, and an earlier fenced block the model abandoned before
 * the one that ends the reply. Observed live (P20 pilot): 7 of 31 task expansions of about
 * 20,000 characters ended in one bracket too many and one restarted in a second fence; each
 * was sent back, and the eight repairs read 0.9M tokens.
 */
export function parsePromptJson(text: string): unknown {
  // A new line can start a document even inside an earlier candidate's unclosed
  // string. Keep independent scans in the original order, but bound their total
  // input, including the surplus-closer pass and its possible prefix parse.
  let remaining = 96 * text.length;
  const attempt = (candidate: string): { value: unknown } | null => {
    remaining -= 3 * candidate.length;
    if (remaining < 0) throw new Error("MODEL_ACTIVITY_INVALID_JSON");
    try { return { value: JSON.parse(candidate) as unknown }; }
    catch { return withoutSurplusClosers(candidate); }
  };
  const whole = attempt(text);
  if (whole !== null) return whole.value;
  const body = text.replace(/^\s*<quotes>[\s\S]*?<\/quotes>/u, "").trimEnd();
  const closing = /\n[ \t]*```$/u.exec(body);
  if (closing !== null) {
    // The block that ends the reply opens at the last fence before it; a reply with one block opens at the first.
    const openers = [...body.slice(0, closing.index + 1).matchAll(/```(?:json)?[ \t]*\n/gu)];
    for (const opener of openers.reverse()) {
      const parsed = attempt(body.slice(opener.index + opener[0].length, closing.index));
      if (parsed !== null) return parsed.value;
    }
  }
  for (const match of body.matchAll(/(?:^|\n)[ \t]*(?=[{[])/gu)) {
    const parsed = attempt(body.slice(match.index + match[0].length));
    if (parsed !== null) return parsed.value;
  }
  throw new Error("MODEL_ACTIVITY_INVALID_JSON");
}

/** The document a text opens with, when all that follows it is closing brackets and white space. */
function withoutSurplusClosers(candidate: string): { value: unknown } | null {
  const text = candidate.trimStart();
  if (!text.startsWith("{") && !text.startsWith("[")) return null;
  let depth = 0; let inString = false; let escaped = false;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (inString) { if (escaped) escaped = false; else if (character === "\\") escaped = true; else if (character === "\"") inString = false; continue; }
    if (character === "\"") inString = true;
    else if (character === "{" || character === "[") depth += 1;
    else if (character === "}" || character === "]") {
      depth -= 1;
      if (depth > 0) continue;
      if (!/^[\s}\]]+$/u.test(text.slice(index + 1)) || !/[}\]]/u.test(text.slice(index + 1))) return null;
      try { return { value: JSON.parse(text.slice(0, index + 1)) as unknown }; } catch { return null; }
    }
  }
  return null;
}
