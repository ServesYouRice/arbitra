import { resolveEffort, type EffortLevel, type EffortResolution } from "./effort.js";
import type { ModelProfile } from "./profiles/model-profile.js";
import { ProviderRegistry } from "./registry.js";
import { ProviderInvocationRuntime, type ProviderRuntimeOptions } from "./runtime.js";
import type { TransportRequest, TransportResponse } from "./transport-contract.js";
import { assertBatchLaneSupported } from "./batch/preflight.js";
import type { BatchItemProvenance, BatchLane, BatchLaneSettings } from "./batch/lane.js";

export interface PoolModel {
  readonly id: string;
  readonly endpointId: string;
  readonly profile: Pick<ModelProfile, "provider" | "transport" | "modelId" | "effort" | "limits" | "supports">;
}

/** Routing uses this same check before choosing a fallback. */
export function requestCapacityError(profile: Pick<PoolModel["profile"], "limits" | "supports">, estimatedTokens: number, needsTools: boolean): string | null {
  if (profile.limits.contextTokens !== null && estimatedTokens > profile.limits.contextTokens) return "MODEL_CONTEXT_LIMIT_EXCEEDED";
  if (needsTools && !profile.supports.tools) return "MODEL_TOOLS_NOT_SUPPORTED";
  return null;
}

export interface ModelInvocation {
  readonly activityId: string;
  readonly modelProfileId: string;
  /** Estimated total admission, including the output reserve. Not reported as actual usage. */
  readonly estimatedTokens: number;
  readonly maximumRetries: number;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
  readonly effort?: EffortLevel;
  /** False: a call past `timeoutMs` is not sent again, since its caller sends less work (see ProviderInvocationContext). */
  readonly retryTimeouts?: boolean;
  /** Called before a failed call is sent again (see ProviderInvocationContext). A batch item is never sent again here. */
  readonly beforeResend?: () => Promise<void>;
}

export interface ModelInvocationResult {
  readonly response: TransportResponse;
  readonly modelProfileId: string;
  readonly endpointId: string;
  readonly providerId: string;
  readonly transport: string;
  readonly modelId: string;
  readonly effort: EffortResolution | null;
  /** Present only for calls that went through the explicit batch lane. */
  readonly batch?: BatchItemProvenance;
}

export interface BatchInvocation extends ModelInvocation {
  readonly lane: BatchLane;
  readonly settings: BatchLaneSettings;
  /** Request identity, so a restarted activity cannot attach to a different item. */
  readonly fingerprint: string;
  readonly traceId: string;
}

/** A single invocation path for heterogeneous models, including compatible endpoints. */
export class ModelPool {
  readonly #models = new Map<string, PoolModel>();
  readonly #runtime: ProviderInvocationRuntime;

  constructor(private readonly registry: ProviderRegistry, models: readonly PoolModel[], options: Omit<ProviderRuntimeOptions, "transports">) {
    for (const model of models) {
      if (model.id.trim() === "" || this.#models.has(model.id)) throw new Error(`INVALID_POOL_MODEL_ID:${model.id}`);
      registry.binding(model.endpointId, { providerId: model.profile.provider, transport: model.profile.transport });
      // Copy nested profile data so edits to an open configuration cannot change an in-flight run.
      this.#models.set(model.id, structuredClone(model));
    }
    this.#runtime = new ProviderInvocationRuntime({ ...options, transports: registry.transports });
  }

  async invoke(request: Omit<TransportRequest, "modelId" | "effortParams" | "continuation">, invocation: ModelInvocation): Promise<ModelInvocationResult> {
    const { model, profile, effort, binding, prepared } = this.#prepare(request, invocation);
    const response = await this.#runtime.invoke(prepared, {
      activityId: invocation.activityId,
      providerId: binding.providerId,
      // Continuation identity must bind to the actual service, not merely a shared codec.
      transportId: binding.id,
      modelId: profile.modelId,
      estimatedTokens: invocation.estimatedTokens,
      maximumRetries: invocation.maximumRetries,
      timeoutMs: invocation.timeoutMs,
      signal: invocation.signal,
      ...(invocation.retryTimeouts === undefined ? {} : { retryTimeouts: invocation.retryTimeouts }),
      ...(invocation.beforeResend === undefined ? {} : { beforeResend: invocation.beforeResend }),
    });
    return Object.freeze({ response, modelProfileId: model.id, endpointId: binding.id,
      providerId: binding.providerId, transport: binding.transport, modelId: profile.modelId, effort });
  }

  /**
   * The explicit batch lane. Only single-shot requests to models that declare batch support
   * on endpoints with a batch driver are accepted; interactive calls never arrive here.
   */
  async invokeBatch(request: Omit<TransportRequest, "modelId" | "effortParams" | "continuation">, invocation: BatchInvocation): Promise<ModelInvocationResult> {
    const { model, profile, effort, binding, prepared } = this.#prepare(request, invocation);
    this.assertBatchLane(model.id);
    const { response, provenance } = await invocation.lane.execute({
      activityId: invocation.activityId, traceId: invocation.traceId, fingerprint: invocation.fingerprint,
      endpointId: binding.id, providerId: binding.providerId, modelId: profile.modelId, request: prepared,
      estimatedTokens: invocation.estimatedTokens, settings: invocation.settings, signal: invocation.signal,
    });
    return Object.freeze({ response, modelProfileId: model.id, endpointId: binding.id,
      providerId: binding.providerId, transport: binding.transport, modelId: profile.modelId, effort, batch: provenance });
  }

  /** Preflight for a configured batch lane. Throws an actionable error before any spend. */
  assertBatchLane(modelProfileId: string): void {
    const model = this.#models.get(modelProfileId);
    if (model === undefined) throw new Error(`UNKNOWN_MODEL_PROFILE:${modelProfileId}`);
    assertBatchLaneSupported(this.registry, modelProfileId, model.endpointId, model.profile);
  }

  #prepare(request: Omit<TransportRequest, "modelId" | "effortParams" | "continuation">, invocation: ModelInvocation) {
    const model = this.#models.get(invocation.modelProfileId);
    if (model === undefined) throw new Error(`UNKNOWN_MODEL_PROFILE:${invocation.modelProfileId}`);
    const profile = model.profile;
    if (!Number.isSafeInteger(request.maximumOutputTokens) || request.maximumOutputTokens < 1) throw new Error("INVALID_MAXIMUM_OUTPUT_TOKENS");
    if (profile.limits.maxOutputTokens !== null && request.maximumOutputTokens > profile.limits.maxOutputTokens) throw new Error("MODEL_OUTPUT_LIMIT_EXCEEDED");
    if (invocation.estimatedTokens < request.maximumOutputTokens) throw new Error("OUTPUT_RESERVE_MISSING_FROM_ESTIMATE");
    const capacityError = requestCapacityError(profile, invocation.estimatedTokens, (request.tools?.length ?? 0) > 0);
    if (capacityError !== null) throw new Error(capacityError);
    if (request.responseSchema !== undefined && !profile.supports.structuredOutput) throw new Error("MODEL_STRUCTURED_OUTPUT_NOT_SUPPORTED");
    const effort = invocation.effort === undefined ? null : resolveEffort(profile, invocation.effort);
    const binding = this.registry.binding(model.endpointId);
    const prepared: TransportRequest = { ...request, modelId: profile.modelId,
      ...(binding.transport === "openai-responses" ? { responseScope: JSON.stringify([binding.id, binding.providerId]) } : {}),
      ...(effort === null ? {} : { effortParams: effort.params }) };
    return { model, profile, effort, binding, prepared };
  }
}
