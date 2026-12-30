import { z } from "zod";
import { effortLevelSchema } from "./model-profile.js";

const identifier = z.string().trim().min(1);

/** Check raw names before the record parser trims keys and overwrites an earlier entry. */
function identifierRecord<T extends z.ZodType>(value: T) {
  return z.preprocess((raw, context) => {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return raw;
    const seen = new Set<string>();
    for (const key of Object.keys(raw)) {
      const id = key.trim();
      if (seen.has(id)) context.addIssue({ code: "custom", message: `Duplicate identifier after trimming: ${id}` });
      seen.add(id);
    }
    return raw;
  }, z.record(identifier, value));
}

const endpointUrl = z.string().url().refine((value) => {
  const url = new URL(value);
  return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash;
}, "Provider endpoints must use HTTP(S) and cannot contain credentials, queries, or fragments");

const environmentName = z.string().regex(/^[A-Z_][A-Z0-9_]*$/u);

/** An HTTP API endpoint, authenticated with an API key read from the named environment variable. */
export const httpProviderEndpointSchema = z.object({
  id: identifier,
  providerId: identifier,
  transport: identifier,
  endpoint: endpointUrl,
  apiKeyEnvVar: environmentName,
}).strict();

/** Subscription CLI transports and the only endpoint each accepts. */
export const CLI_TRANSPORT_ENDPOINTS: Readonly<Record<string, string>> = Object.freeze({ "claude-code-cli": "cli://claude-code", "codex-cli": "cli://codex", "gemini-cli": "cli://gemini", "antigravity-cli": "cli://antigravity" });

/**
 * A vendor CLI signed in with the operator's own subscription. `subscription_login` uses the
 * CLI's existing login on this host; `oauth_token` (Claude Code only) reads a long-lived token
 * from `oauthTokenEnvVar` and runs the CLI with an isolated configuration directory.
 */
export const cliProviderEndpointSchema = z.object({
  id: identifier,
  providerId: identifier,
  transport: identifier,
  endpoint: z.string().regex(/^cli:\/\/[a-z][a-z0-9-]{0,40}$/u, "CLI endpoints have the form cli://<vendor>"),
  auth: z.enum(["subscription_login", "oauth_token"]),
  oauthTokenEnvVar: environmentName.optional(),
}).strict().superRefine((value, context) => {
  const expected = Object.hasOwn(CLI_TRANSPORT_ENDPOINTS, value.transport) ? CLI_TRANSPORT_ENDPOINTS[value.transport] : undefined;
  if (expected !== undefined && value.endpoint !== expected) context.addIssue({ code: "custom", path: ["endpoint"], message: `Transport ${value.transport} requires endpoint ${expected}` });
  if (value.auth === "oauth_token" && value.oauthTokenEnvVar === undefined) context.addIssue({ code: "custom", path: ["oauthTokenEnvVar"], message: "Token authentication names the environment variable that holds the token" });
  if (value.auth === "oauth_token" && value.transport !== "claude-code-cli" && expected !== undefined) context.addIssue({ code: "custom", path: ["auth"], message: "Only Claude Code supports token authentication" });
  if (value.auth === "subscription_login" && value.oauthTokenEnvVar !== undefined) context.addIssue({ code: "custom", path: ["oauthTokenEnvVar"], message: "A subscription login uses no token variable" });
});

export const providerEndpointSchema = z.union([httpProviderEndpointSchema, cliProviderEndpointSchema]).superRefine((value, context) => {
  if (!("auth" in value) && Object.hasOwn(CLI_TRANSPORT_ENDPOINTS, value.transport)) context.addIssue({ code: "custom", path: ["endpoint"], message: `Transport ${value.transport} is a subscription CLI: use endpoint ${CLI_TRANSPORT_ENDPOINTS[value.transport] ?? ""} with auth, not an HTTP URL and API key` });
});

/**
 * One explicit, opt-in batch lane. Only single-shot activities in the listed activity groups for this
 * model profile use it; every other call stays on the interactive path.
 */
export const batchLaneSchema = z.object({
  modelProfileId: identifier,
  /** First segment of the durable activity ID, for example "semantic-clustering" or "critic". */
  activityGroups: z.array(identifier).min(1),
  pollIntervalMs: z.number().int().min(1_000).max(3_600_000),
  maximumWaitMs: z.number().int().positive().max(2 * 24 * 60 * 60 * 1_000),
  maximumItemsPerSubmission: z.number().int().positive().max(10_000),
  collectWindowMs: z.number().int().min(0).max(600_000),
  /** Maximum possibly submitted attempts per item. Confirmed unsent attempts do not count. */
  maximumAttempts: z.number().int().min(1).max(5).default(2),
}).strict();

/** A stage's effort: one level for every model it calls, or one per model profile (`{ "auditor-b": "max" }`). */
const stageEffortLevel = z.union([effortLevelSchema, identifierRecord(effortLevelSchema)]);

/** The model stages whose effort a run may set on its own. */
export const EFFORT_STAGES = ["discovery", "clustering", "peerReview", "verification", "secondOpinion", "critiqueCheck", "variantSearch", "planner", "critic", "revision", "answerCheck"] as const;
export type EffortStage = typeof EFFORT_STAGES[number];

/** Configured limits are operator policy, not a shipped table of provider capabilities. */
export const providerExecutionSchema = z.object({
  endpoints: z.array(providerEndpointSchema).min(1),
  modelEndpoints: identifierRecord(identifier),
  /** `verifier` checks each issue against the code; it is the strongest checker, and critical and high issues always
   * go to it. `mediumVerifier`: the model that checks the issues below high instead (medium ones, and lower ones when
   * they are checked); by default the verifier. `merger`: the model that decides whether two findings are one issue;
   * by default the verifier. `critiqueChecker`: the model that checks each blocking critique before it forces a
   * revision. Off unless set; a model of neither the planner's nor the critic's family judges the claim between them
   * most evenly. `secondOpinion`: the model asked again when the verifier rejects a severe issue a reviewer backed
   * (`verification.secondOpinion`); by default the critic, or another auditor than the verifier. `variantSearcher`: the
   * model that looks for the same defect elsewhere in the repository after verification, when `workflow.variantSearch`
   * is on; it only proposes, and what it proposes is checked like any finding. `answerChecker`: the model of another
   * vendor than the planner's that answers the plan's blocking questions on its own (`workflow.answerCheck`); by
   * default the critic, else the second opinion, else a finder, whichever is first of another vendor. */
  roles: z.object({ planner: identifier, verifier: identifier, mediumVerifier: identifier.optional(), merger: identifier.optional(), critic: identifier.optional(), critiqueChecker: identifier.optional(), secondOpinion: identifier.optional(), variantSearcher: identifier.optional(), answerChecker: identifier.optional() }).strict().optional(),
  maximumClusteringPairs: z.number().int().min(0).max(1000).optional(),
  maximumOutputTokens: z.number().int().positive(),
  maximumDiscoveryTokens: z.number().int().positive().optional(),
  /** Output tokens the size of a discovery unit leaves room for (from production-audit 2.2.0): one figure for every
   * finder, or one per model profile (`{ "auditor-a": 72000, "auditor-b": 32000 }`). Left out (or for a profile its map
   * leaves out) it is what the measured runs wrote, with headroom (DISCOVERY_OUTPUT_RESERVE_TOKENS in
   * packages/runtime/src/context-budget.ts); never more than the model's own output ceiling. It sizes units only: a
   * call may still write up to `maximumOutputTokens`. */
  discoveryOutputReserveTokens: z.union([z.number().int().positive(), identifierRecord(z.number().int().positive())]).optional(),
  /** Independent calls one auditor has in flight at a time within a stage (default 1). Each call in flight holds its own budget reservation, and the provider's maxConcurrent still applies. */
  maximumParallelCalls: z.number().int().min(1).max(8).optional(),
  maximumContextTokens: z.number().int().positive().optional(),
  /** Bytes of a prompt counted as one token when a call after discovery is sized (default 1, which counts about
   * twice what a provider reads: real prompts measured 1.9 to 2.5 bytes a token). At 2 a call carries about what
   * its context holds. Discovery units stay at one byte a token: their size is how finely the audit reads. */
  estimatedBytesPerToken: z.number().min(1).max(4).optional(),
  /** Effort per model stage, in the CLIs' words (low, medium, high, xhigh, max), as each model profile's
   * `effort.params` sends it: finding issues (`discovery`), merging duplicates (`clustering`), peer review, checking
   * issues (`verification`), the second opinion before a severe rejection, the check of a blocking critique
   * (`critiqueCheck`), the search for variants of confirmed issues (`variantSearch`), the plan, the plan critic and
   * the plan's revision, and another vendor's answers to the plan's blocking questions (`answerCheck`). A stage's value
   * is one level, or one per profile (`{ "auditor-a": "high", "auditor-b": "max" }`). The second opinion and the
   * critique check follow `verification` when they are left out, and the answer check `planner`; any other stage left out
   * (or a profile its map leaves out) runs at the level of the audit depth. */
  stageEffort: z.object(Object.fromEntries(EFFORT_STAGES.map((stage) => [stage, stageEffortLevel])) as Record<EffortStage, typeof stageEffortLevel>).partial().strict().optional(),
  /** Checks beyond one pass of each review stage. All are off unless set: candidates of different peer-review
   * batches are not compared for a merge, plan records of different critic batches are not compared, and the
   * critic does not read the revised plan again. */
  review: z.object({ crossBatchMergeChecks: z.boolean(), criticPairChecks: z.boolean(), recheckRevisedPlan: z.boolean() }).partial().strict().optional(),
  /** An audit plan of more accepted issues than this is written in sections of related issues side by side, each a
   * whole plan in one call, and joined. Off unless set: the plan is one call while it fits, else notes, an outline
   * and one call a task. */
  planSections: z.object({ issuesPerSection: z.number().int().min(1).max(500) }).strict().optional(),
  /** An audit plan covers the accepted issues of at least this severity; the others are listed with their evidence,
   * without tasks. Off unless set: every accepted issue is planned. */
  planScope: z.object({ minimumSeverity: z.enum(["critical", "high", "medium", "low", "informational"]) }).strict().optional(),
  timeoutMs: z.number().int().positive().max(2_147_483_647),
  maximumRetries: z.number().int().min(0).max(10),
  /** Re-asks, per model stage, after a reply fails output validation (invalid JSON, schema or grounding). Each is a separate durable, budgeted activity. */
  maximumOutputRepairs: z.number().int().min(0).max(3).default(0),
  maximumTokens: z.number().int().positive(),
  rateLimits: identifierRecord(z.object({
    rpm: z.number().int().positive(),
    tpm: z.number().int().positive(),
    maxConcurrent: z.number().int().positive(),
  }).strict()),
  batch: z.object({ lanes: z.array(batchLaneSchema).min(1) }).strict().optional(),
  /** When a profile's account runs out, the profile the rest of its work goes to, the calls left of a stage already
   * running included: `{ "opus-api": "opus-cc", "opus-cc": "opus-api" }`, the same model through an API key and
   * through a subscription CLI, either way round. A profile runs out when its provider says the account cannot pay
   * (credit or quota exhausted), when a subscription's usage limit resets later than `fallbackWaitMs`, or when it
   * reaches its `maximumCostUsd`. A fallback that runs out goes on to its own fallback; without one the run pauses. The
   * two profiles should be the same model: a switch to another model is said so where it is recorded. */
  fallbacks: identifierRecord(identifier).optional(),
  /** Dollars a profile on an API endpoint may spend in this run, priced by the table in
   * packages/providers/src/pricing.ts (cache writes and reads apart). Once it is reached the profile's work goes to its
   * fallback, or the run pauses. Calls already in flight finish, so a run can pass the cap by what they cost. */
  maximumCostUsd: identifierRecord(z.number().positive().max(1_000_000)).optional(),
  /** A subscription's usage limit that resets within this many milliseconds is waited for rather than switched from
   * (default 30 minutes; see DEFAULT_FALLBACK_WAIT_MS): each call it refuses waits in place until a minute after the
   * reset (AFTER_RESET_MS) and is then sent again, while the run's other calls go on. */
  fallbackWaitMs: z.number().int().min(0).max(7 * 24 * 60 * 60 * 1_000).optional(),
}).strict().superRefine((value, context) => {
  const ids = new Set<string>();
  for (const [index, endpoint] of value.endpoints.entries()) {
    if (ids.has(endpoint.id)) context.addIssue({ code: "custom", path: ["endpoints", index, "id"], message: "Duplicate endpoint ID" });
    ids.add(endpoint.id);
    if (!Object.hasOwn(value.rateLimits, endpoint.providerId)) context.addIssue({ code: "custom", path: ["rateLimits", endpoint.providerId], message: "Provider rate policy required" });
  }
  for (const [modelId, endpointId] of Object.entries(value.modelEndpoints)) {
    if (!ids.has(endpointId)) context.addIssue({ code: "custom", path: ["modelEndpoints", modelId], message: "Unknown provider endpoint" });
  }
  const laned = new Set<string>();
  for (const [index, lane] of (value.batch?.lanes ?? []).entries()) {
    if (!Object.hasOwn(value.modelEndpoints, lane.modelProfileId)) context.addIssue({ code: "custom", path: ["batch", "lanes", index, "modelProfileId"], message: "Batch lane model has no endpoint binding" });
    if (laned.has(lane.modelProfileId)) context.addIssue({ code: "custom", path: ["batch", "lanes", index, "modelProfileId"], message: "Duplicate batch lane for model" });
    laned.add(lane.modelProfileId);
    if (new Set(lane.activityGroups).size !== lane.activityGroups.length) context.addIssue({ code: "custom", path: ["batch", "lanes", index, "activityGroups"], message: "Duplicate batch lane activity group" });
  }
  for (const [from, to] of Object.entries(value.fallbacks ?? {})) {
    if (!Object.hasOwn(value.modelEndpoints, from)) context.addIssue({ code: "custom", path: ["fallbacks", from], message: "Fallback for a model with no endpoint binding" });
    if (!Object.hasOwn(value.modelEndpoints, to)) context.addIssue({ code: "custom", path: ["fallbacks", from], message: "Fallback model has no endpoint binding" });
    if (from === to) context.addIssue({ code: "custom", path: ["fallbacks", from], message: "A model cannot be its own fallback" });
  }
  for (const id of Object.keys(value.maximumCostUsd ?? {})) {
    const endpoint = value.endpoints.find((entry) => entry.id === value.modelEndpoints[id]);
    if (endpoint === undefined) context.addIssue({ code: "custom", path: ["maximumCostUsd", id], message: "Cost cap for a model with no endpoint binding" });
    else if ("auth" in endpoint) context.addIssue({ code: "custom", path: ["maximumCostUsd", id], message: "A subscription CLI is paid by its plan, not per token: only a model on an API endpoint takes a cost cap" });
  }
  if (value.maximumTokens < value.maximumOutputTokens) context.addIssue({ code: "custom", path: ["maximumTokens"], message: "Token budget cannot be smaller than the output reserve" });
  if (value.maximumDiscoveryTokens !== undefined && value.maximumDiscoveryTokens <= value.maximumOutputTokens) context.addIssue({ code: "custom", path: ["maximumDiscoveryTokens"], message: "Discovery context budget must leave room beyond the output reserve" });
  if (value.maximumContextTokens !== undefined && value.maximumContextTokens <= value.maximumOutputTokens) context.addIssue({ code: "custom", path: ["maximumContextTokens"], message: "Context budget must leave room beyond the output reserve" });
});

/**
 * How long a subscription's usage limit may take to reset and still be waited for rather than switched from: 30
 * minutes. A Claude or Codex window is five hours, so a limit met late in one resets soon, and a wait that short costs
 * the run less than the API would charge for the calls it saves (memoria, November 2026: Opus spent nearly $200 of
 * API credit before its plan). A call the limit refuses waits in place until a minute after the reset and is sent again,
 * while the run's other calls go on; it waits again only while the resets it has waited for add up to no more than this,
 * then fails, and the run pauses as rate limited for the run helper to resume. A weekly limit, or a window hours from
 * resetting, switches.
 */
export const DEFAULT_FALLBACK_WAIT_MS = 30 * 60 * 1_000;

/**
 * A usage limit is waited for until this long after its reset: by a call that waits in place for it (ModelActivities)
 * and by the run helper before it resumes a run paused on one, so neither is refused again by a reset a little late.
 */
export const AFTER_RESET_MS = 60_000;

/** Batch submission IDs are 32 hex characters and appear in URLs and artifact kinds. */
export const BATCH_SUBMISSION_ID_PATTERN = /^[a-f0-9]{32}$/u;
const batchResolutionBase = { version: z.string().regex(/^[a-f0-9]{64}$/u), by: z.string().min(1).max(200).regex(/\S/u) };
/**
 * Operator decision for one uncertain batch submission, made against the version the
 * operator inspected. `provider_job` binds the job found in the provider console;
 * `not_submitted` declares it never accepted, so its items may be sent again;
 * `abandon` fails its items with their spend left unknown.
 */
export const batchResolutionRequestSchema = z.discriminatedUnion("decision", [
  z.strictObject({ ...batchResolutionBase, decision: z.literal("provider_job"), providerJobId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/u) }),
  z.strictObject({ ...batchResolutionBase, decision: z.literal("not_submitted") }),
  z.strictObject({ ...batchResolutionBase, decision: z.literal("abandon") }),
]);
export type BatchResolutionRequest = z.infer<typeof batchResolutionRequestSchema>;

export type ProviderExecution = z.infer<typeof providerExecutionSchema>;
