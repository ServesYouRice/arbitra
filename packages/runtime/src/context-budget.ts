import { createHash } from "node:crypto";
import type { RunConfig } from "@arbitra/schemas/config.js";
import { providerExecutionSchema } from "@arbitra/schemas/provider-execution.js";

/** Input and output capacity for one model stage. Input admission reserves the full
 * output allowance (see ModelHarness.estimateInitialTokens; a discovery unit's size reserves what
 * discovery writes, see discoveryOutputReserve); output capacity bounds how
 * many per-record decisions a single structured response may be asked to carry. */
export interface StageBudget { readonly maximumInputTokens: number; readonly outputCapacity: number }

export function stageBudget(config: RunConfig, modelProfileId: string): StageBudget {
  const execution = providerExecutionSchema.parse(config.workflow["modelExecution"]);
  const profile = Object.hasOwn(config.models, modelProfileId) ? config.models[modelProfileId] : undefined;
  const context = Math.min(execution.maximumContextTokens ?? 128_000, profile?.limits.contextTokens ?? Number.POSITIVE_INFINITY);
  return { maximumInputTokens: Math.floor(context * 0.8), outputCapacity: Math.min(execution.maximumOutputTokens, profile?.limits.maxOutputTokens ?? Number.POSITIVE_INFINITY) };
}

/** The output ceiling of a call to one model: the run's ceiling, lowered to what that model's profile can write. Each
 * model is held to its own limit, so the model with the smallest limit in a lineup no longer sets every model's
 * ceiling. Observed (P20 pilot): one ceiling of 64,000 for Opus 5.5 (which writes 128,000) because Gemini 3.8
 * Flash writes 65,536, and a plan of 52 issues stopped at it. */
export function outputCeiling(config: RunConfig, modelProfileId: string): number {
  return stageBudget(config, modelProfileId).outputCapacity;
}

/** The output ceiling of one request: the one its stage sets (a verification answer's), or else its model's. */
export function requestCeiling(config: RunConfig, request: { readonly modelProfileId: string; readonly maximumOutputTokens?: number | undefined }): number {
  return request.maximumOutputTokens ?? outputCeiling(config, request.modelProfileId);
}

/**
 * Output tokens the size of a discovery unit leaves room for, unless the run sets `discoveryOutputReserveTokens`. Until
 * production-audit 2.2.0 a unit's size reserved its model's whole output ceiling, so the model that may write most got
 * the smallest units: 128,000 bytes of prompt for Opus 5.5 (ceiling 128,000) against 185,600 for GPT Sol (64,000), 162
 * units against 96 on a property-management app, though Opus never wrote half its ceiling.
 * Measured December 11, 2026 from the recorded calls of three real-project runs (2,829 answered discovery calls,
 * thinking included in every count): all the turns of one unit together wrote at most 52,493 tokens on Opus 5.5 at
 * xhigh under production-audit 2.1.0 (268 units, p99 46,746), 60,135 on Gemini at high (30 units) and 19,716 on Sol at
 * xhigh (150 units); under production-audit 1.0.0, one call a unit, Opus at high wrote at most 67,531 (90 units). No
 * discovery call stopped at its ceiling. A unit of Opus wrote 116 to 166 tokens more for each 1,000 bytes more of
 * prompt, so its units at their new size would write about 9,000 more: a p99 of about 56,000. 72,000 is that with 29%
 * to spare, and more than any unit of any of the runs wrote.
 * It is not a limit: a call still asks for its model's whole ceiling, and one that stops there is split as before.
 */
export const DISCOVERY_OUTPUT_RESERVE_TOKENS = 72_000;

/** What the size of a discovery unit of this model reserves for its answer: the run's figure for it, or the measured
 * one, and never more than the model may write. */
export function discoveryOutputReserve(config: RunConfig, modelProfileId: string): number {
  const set = providerExecutionSchema.parse(config.workflow["modelExecution"]).discoveryOutputReserveTokens;
  const reserve = typeof set === "number" ? set : set !== undefined && Object.hasOwn(set, modelProfileId) ? set[modelProfileId] : undefined;
  return Math.min(reserve ?? DISCOVERY_OUTPUT_RESERVE_TOKENS, outputCeiling(config, modelProfileId));
}

/** arbitra sizes what it sends at one token a byte unless the run sets `estimatedBytesPerToken`. Real prompts
 * measured 1.9 to 2.4 bytes a token, so one byte a token overstates them about twice, which keeps calls small.
 * What a call must carry whole is another matter: refused at that rate it fails the run, although the provider
 * would have read it (observed live: a verification question, a planner task and a plan revision item, the last
 * two over by a few percent). Such input is admitted at this many bytes a token, about what it really is, when
 * it fits at no smaller size. */
export const REQUIRED_INPUT_BYTES_PER_TOKEN = 2;

/** Bytes counted as one token when this run sizes a call, and when it admits input a call must carry whole. */
export function inputBytesPerToken(config: RunConfig): { readonly usual: number; readonly required: number } {
  const usual = providerExecutionSchema.parse(config.workflow["modelExecution"]).estimatedBytesPerToken ?? 1;
  return { usual, required: Math.max(usual, REQUIRED_INPUT_BYTES_PER_TOKEN) };
}

/** Bytes of tool results a call may take from the repository unless its stage allows more. */
export const SOURCE_READ_BYTES = 128_000;

/**
 * Bytes of tool results a call may take when it judges the whole project: as much as its model's context holds at the
 * run's bytes a token, up to the project's size, and never less than any call may. Observed live (November 30, 2026): on
 * a project of 1.0 MB an exploration and each of two reviewers spent 128,000 bytes, could no longer read even their own
 * archived results, and listed the unread files as limitations, which blocked the run.
 */
export function wholeProjectReadBytes(config: RunConfig, modelProfileId: string, projectBytes: number): number {
  const execution = providerExecutionSchema.parse(config.workflow["modelExecution"]);
  const profile = Object.hasOwn(config.models, modelProfileId) ? config.models[modelProfileId] : undefined;
  const context = Math.min(execution.maximumContextTokens ?? 128_000, profile?.limits.contextTokens ?? Number.POSITIVE_INFINITY);
  return Math.max(SOURCE_READ_BYTES, Math.min(projectBytes, Math.floor(context * inputBytesPerToken(config).usual)));
}

/** The model stages whose effort a run may set on its own (`stageEffort`). */
export type { EffortStage } from "./stage-effort.js";

/** Conservative output reserves for stages that must emit one decision per supplied
 * record. They size batches before spend; truncation is still detected afterwards.
 * The planner's three are measured (P20 pilot, Opus at medium effort): a plan in one call took 58,000 tokens for
 * 45 issues and stopped at a 64,000-token ceiling for 52, after nine minutes that were thrown away; the briefs
 * of those 52 took 45,000 tokens and their outline 60,000. */
export const OUTPUT_TOKENS_PER_RECORD = Object.freeze({
  peerReviewCandidate: 160,
  criticRecord: 60,
  plannerBriefIssue: 900,
  plannerPlanIssue: 1_400,
  plannerOutlineIssue: 1_200,
  testingSelectionCandidate: 120,
  featureReviewRequirement: 150,
  testingRiskPath: 250,
  requirementsRecord: 200,
  featureExplorationRequirement: 300,
  clusteringPair: 300,
});

/** Characters of a complete plan task written per output token, thinking included: tasks of about 20,000 characters
 * took about 12,000 output tokens each to write out (P20 pilot, Opus 5.5 at xhigh). */
export const PLAN_TASK_CHARACTERS_PER_OUTPUT_TOKEN = 20_000 / 12_000;

/** How many records one answer is expected to hold, for a stage that can go on in smaller parts and asks before
 * it spends on one call that cannot hold them all. A reserve is what a record adds to a large answer, so an answer
 * of a dozen records is not judged by it and is asked for whole, as it was before. */
export function expectedRecordCapacity(outputCapacity: number, tokensPerRecord: number): number {
  return Math.max(12, Math.floor(outputCapacity / tokensPerRecord));
}

export function outputRecordLimit(outputCapacity: number, tokensPerRecord: number, stage: string): number {
  const limit = Math.floor(outputCapacity / tokensPerRecord);
  if (!Number.isFinite(limit) || limit < 1) throw new Error(`MODEL_OUTPUT_CAPACITY_INSUFFICIENT:${stage}:${outputCapacity}<${tokensPerRecord}`);
  return limit;
}

/** A provider stopped this activity at its output ceiling. The activity is recorded as
 * output-limited so resumed composition splits it instead of repeating the spend. */
export class ModelOutputLimitError extends Error {
  constructor(readonly activityId: string) { super(`MODEL_OUTPUT_LIMIT_REACHED:${activityId}`); this.name = "ModelOutputLimitError"; }
}

export function outputLimitKind(activityId: string): string {
  return `model-output-limit-${createHash("sha256").update(activityId).digest("hex").slice(0, 32)}`;
}

/**
 * A call of this activity ran past its time limit (`timeoutMs`), and its stage splits it rather than send it again
 * whole (`splitOnTimeLimit`). The activity is recorded as time-limited, so a resumed run splits it the same way.
 */
export class ModelTimeLimitError extends Error {
  constructor(readonly activityId: string) { super(`MODEL_TIME_LIMIT_REACHED:${activityId}`); this.name = "ModelTimeLimitError"; }
}

export function timeLimitKind(activityId: string): string {
  return `model-time-limit-${createHash("sha256").update(activityId).digest("hex").slice(0, 32)}`;
}

/**
 * The provider or the model declined to answer this activity (a content filter, a policy refusal). The activity
 * is recorded as refused, so a resumed run does not ask again; a stage that can go on without this one answer
 * records the gap instead of failing the run.
 */
export class ModelRefusalError extends Error {
  constructor(readonly activityId: string, readonly refusal: string) { super(`MODEL_ACTIVITY_REFUSED:${activityId}`); this.name = "ModelRefusalError"; }
}

export function refusalKind(activityId: string): string {
  return `model-refusal-${createHash("sha256").update(activityId).digest("hex").slice(0, 32)}`;
}

/** A reply that stayed invalid after its repairs (see ModelHarness.invoke); never a provider or policy failure. */
export function isModelOutputRejection(error: unknown): boolean { return error instanceof Error && (error as { modelOutputRejected?: unknown }).modelOutputRejected === true; }

/** Errors that mean "this stage shape cannot be admitted"; composition may split it. */
export function isCapacityError(error: unknown): boolean {
  return error instanceof ModelOutputLimitError || error instanceof Error && error.message === "MODEL_REQUIRED_CONTEXT_LIMIT_EXCEEDED";
}

/** Re-run a deterministic composition after an output-limited activity. Completed model
 * activities are durable, so replanning reuses them; each retry retires one more activity. */
export async function replanOnOutputLimit<T>(run: () => Promise<T>, maximumReplans = 64): Promise<T> {
  const retired = new Set<string>();
  for (;;) {
    try { return await run(); }
    catch (error) {
      if (!(error instanceof ModelOutputLimitError) || retired.has(error.activityId) || retired.size >= maximumReplans) throw error;
      retired.add(error.activityId);
    }
  }
}
