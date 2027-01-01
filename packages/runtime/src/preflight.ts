import { isAbsolute } from "node:path";
import type { RunnerGraph } from "@arbitra/core/runner/workflow-runner.js";
import { resolveEffort, type EffortLevel } from "@arbitra/providers/effort.js";
import type { RunConfig } from "@arbitra/schemas/config.js";
import type { ModelProfile } from "@arbitra/schemas/model-profile.js";
import { HTTPS_REQUIRED, remoteHttp } from "@arbitra/providers/transport-contract.js";
import { providerExecutionSchema, type ProviderExecution } from "@arbitra/schemas/provider-execution.js";
import { featureExecutionSchema } from "@arbitra/schemas/feature-execution.js";
import { testingExecutionSchema } from "@arbitra/schemas/testing.js";
import { verificationExecutionSchema, type VerificationExecution } from "@arbitra/schemas/verification-execution.js";
import { concreteWritePath } from "@arbitra/security/write-partitions";
import { auditorIdsFor, graphForPreset, VARIANT_SEARCH_NODE_ID, withCritic, withVariantSearch } from "./graphs.js";
import { answerCheckSetting } from "./answer-check.js";
import { mergerProfile, secondOpinionProfile } from "./audit-roles.js";
import { stageEffort, type EffortStage } from "./stage-effort.js";
import type { TestSandbox } from "./test-sandbox.js";
import { validateBatchLanes } from "./model-batch-lane.js";
import { validateAdvisorPolicy } from "./model-advisors.js";
import { NATIVE_HARNESS_SUPPORT, unenforceableNativeTools } from "@arbitra/harness/native/support.js";
import { isClaudeCodeControlPath } from "@arbitra/harness/native/claude-code/translation.js";
import { NATIVE_TESTING_WRITER_STAGE } from "./native-testing-writer.js";
import type { CliUsageLimit } from "@arbitra/providers/transports/cli/limits.js";
import { probeCliReadiness, type CliProbe, type CliReadiness } from "@arbitra/providers/transports/cli/probe.js";
import { cliModelMinimumVersion, cliTooOldForModel, cliTransportSupport } from "@arbitra/providers/transports/cli/support.js";
import { compareVersions } from "@arbitra/providers/semver.js";
import type { CliTransportOptions } from "@arbitra/providers/transports/cli/transport.js";
import { priceOf } from "@arbitra/providers/pricing.js";

/**
 * Runtime preflight: everything that can be established about a configuration before
 * a run exists, a snapshot is taken, or a provider/sandbox is contacted.
 *
 * Configuration diagnostics are pure. Environment diagnostics read only whether a
 * credential variable is set (never its value) and ask the sandbox, when it supports
 * inspection, whether the engine and pinned image are already present locally.
 */
export type PreflightSeverity = "error" | "warning";
export interface PreflightDiagnostic {
  readonly code: string;
  readonly severity: PreflightSeverity;
  /** Configuration problems need an edit; environment problems need setup on this host. */
  readonly scope: "configuration" | "environment";
  /** Dotted configuration path the operator should edit, or `$environment`. */
  readonly path: string;
  /** What is wrong and what to change. Never contains a credential value. */
  readonly message: string;
}

export class PreflightError extends Error {
  readonly statusCode = 400;
  readonly diagnostics: readonly PreflightDiagnostic[];
  constructor(diagnostics: readonly PreflightDiagnostic[]) {
    const errors = diagnostics.filter(({ severity }) => severity === "error");
    super(errors.map(({ code, path, message }) => `${code} at ${path}: ${message}`).join("\n") || "RUNTIME_PREFLIGHT_FAILED");
    this.name = "PreflightError";
    this.diagnostics = Object.freeze([...diagnostics]);
  }
}

export function assertNoPreflightErrors(diagnostics: readonly PreflightDiagnostic[]): void {
  if (diagnostics.some(({ severity }) => severity === "error")) throw new PreflightError(diagnostics);
}

const error = (code: string, path: string, message: string): PreflightDiagnostic => Object.freeze({ code, severity: "error", scope: "configuration", path, message });
const warning = (code: string, path: string, message: string): PreflightDiagnostic => Object.freeze({ code, severity: "warning", scope: "configuration", path, message });

/** The graph a configuration executes, including operator-registered presets. Mode and preset must agree. */
export function graphForConfiguration(config: RunConfig, registered: Readonly<Record<string, RunnerGraph>> = {}): RunnerGraph {
  // A saved operator-authored graph is loaded by the orchestrator, never resolved as a preset.
  if (config.workflow["graph"] !== undefined) throw new Error("WORKFLOW_GRAPH_REQUIRES_SAVED_VERSION");
  if (config.workflow["preset"] !== undefined && typeof config.workflow["preset"] !== "string") throw new Error("INVALID_WORKFLOW_PRESET");
  const testingPreset = config.mode === "testing" && testingExecutionSchema.parse(config.workflow["testing"]).mode === "execute" ? "testing-execute" : "testing-plan";
  const preset = typeof config.workflow["preset"] === "string" ? config.workflow["preset"] : undefined;
  const graph = preset !== undefined && Object.hasOwn(registered, preset) ? registered[preset] as RunnerGraph : graphForPreset(preset ?? (config.mode === "feature" ? "feature-simple" : config.mode === "testing" ? testingPreset : undefined));
  if ((graph.id === "feature-simple") !== (config.mode === "feature")) throw new Error("WORKFLOW_PRESET_MODE_MISMATCH");
  if ((graph.id === "testing-plan" || graph.id === "testing-execute") !== (config.mode === "testing") || config.mode === "testing" && graph.id !== testingPreset) throw new Error("WORKFLOW_PRESET_MODE_MISMATCH");
  if (config.mode !== "audit") return graph;
  // The plan critic is a switch (`workflow.critic`), off by default: a critic role or the audit depth no longer turns
  // it on. Switched on or off, it adds or removes the critic after any audit graph's planner. The variant search is a
  // switch the same way (`workflow.variantSearch`), off by default until it is measured, between verification and the
  // planner.
  const critic = config.workflow["critic"];
  const variants = config.workflow["variantSearch"];
  const reviewed = typeof critic === "boolean" ? withCritic(graph, critic) : graph;
  return typeof variants === "boolean" ? withVariantSearch(reviewed, variants) : reviewed;
}

export interface ConfigurationPreflightOptions {
  /** Operator-registered graphs dispatched by preset ID. */
  readonly graphs?: Readonly<Record<string, RunnerGraph>>;
  /** The resolved saved graph for `workflow.graph`; its own diagnostics come from the orchestrator. */
  readonly savedGraph?: RunnerGraph;
  /** Validates the graph's gate/human checkpoints against `workflow.checkpoints`; throws on failure. */
  readonly checkpoints?: (graph: RunnerGraph) => void;
}

/** Collects every configuration problem the runtime would otherwise report one at a time. */
export function configurationDiagnostics(config: RunConfig, options: ConfigurationPreflightOptions = {}): readonly PreflightDiagnostic[] {
  const diagnostics: PreflightDiagnostic[] = [];
  if (config.harness.mode !== "canonical") nativeHarnessDiagnostics(config, diagnostics);
  const modelBacked = config.mode !== "audit" || Object.keys(config.models).length > 0;
  unenforcedSectionDiagnostics(config, modelBacked, diagnostics);
  const graph = config.workflow["graph"] !== undefined ? options.savedGraph : presetDiagnostics(config, options.graphs ?? {}, diagnostics);
  if (graph !== undefined && options.checkpoints !== undefined) {
    try { options.checkpoints(graph); }
    catch (failure) {
      const message = failure instanceof Error ? failure.message : String(failure);
      diagnostics.push(error(codeOf(message, "CHECKPOINT_POLICY_INVALID"), "workflow.checkpoints", `${message}. Every gate node needs a known deterministic gate policy and every human node a decision policy in workflow.checkpoints; decisions may name only human nodes of graph ${graph.id}.`));
    }
  }
  if (!modelBacked && config.workflow["incremental"] !== undefined) {
    diagnostics.push(error("INCREMENTAL_REQUIRES_MODEL_AUDIT", "workflow.incremental", "Incremental reuse saves model work, and a scripted Audit makes no model calls. Configure model profiles and workflow.modelExecution, or remove workflow.incremental."));
  }
  if (!modelBacked && config.workflow["variantSearch"] === true) {
    diagnostics.push(error("VARIANT_SEARCH_REQUIRES_MODEL_AUDIT", "workflow.variantSearch", "The variant search asks a model where else a confirmed issue occurs, and a scripted Audit makes no model calls. Configure model profiles and workflow.modelExecution, or set workflow.variantSearch to false."));
  }
  if (!modelBacked) return Object.freeze(diagnostics);
  const execution = executionOf(config, diagnostics);
  // Check at execution time so saved configurations remain available for editing.
  for (const [index, endpoint] of execution?.endpoints.entries() ?? []) {
    if ("apiKeyEnvVar" in endpoint && remoteHttp(new URL(endpoint.endpoint))) {
      diagnostics.push(error("PROVIDER_HTTPS_REQUIRED", `workflow.modelExecution.endpoints.${index}.endpoint`, HTTPS_REQUIRED));
    }
  }
  if (execution?.batch !== undefined) {
    try { validateBatchLanes(config); }
    catch (failure) {
      const message = failure instanceof Error ? failure.message : String(failure);
      diagnostics.push(error(codeOf(message, "BATCH_LANE_INVALID"), "workflow.modelExecution.batch", `${message}. A batch lane must name a configured, endpoint-bound profile that declares supports.batch, on a transport with a batch driver.`));
    }
  }
  if (execution !== undefined) fallbackDiagnostics(config, execution, diagnostics);
  if (config.mode === "audit") auditDiagnostics(config, graph, execution, diagnostics);
  if (config.mode === "feature") featureDiagnostics(config, execution, diagnostics);
  if (config.mode === "testing") testingDiagnostics(config, execution, diagnostics);
  return Object.freeze(diagnostics);
}

/**
 * A fallback to another model, or a dollar cap that could not be kept: the first is said, the second refused. A cap is
 * counted by the price table in packages/providers/src/pricing.ts, which lists no model it has no price for. A fallback
 * through the same CLI (a Gemini model of the Antigravity CLI's other usage limit) is another model by design: the
 * same model by another route is not offered.
 */
function fallbackDiagnostics(config: RunConfig, execution: ProviderExecution, diagnostics: PreflightDiagnostic[]): void {
  for (const [from, to] of Object.entries(execution.fallbacks ?? {})) {
    const [asked, fallback] = [config.models[from]?.modelId, config.models[to]?.modelId];
    if (asked !== undefined && fallback !== undefined && asked !== fallback) {
      const transport = config.models[from]?.transport;
      const sameCli = transport !== undefined && transport === config.models[to]?.transport && cliTransportSupport(transport)?.limitsPerModel === true;
      const fallbackLimit = transport === "claude-code-cli"
        ? `both go through ${transport}, where a shared usage limit may prevent the fallback from answering.`
        : `both go through ${transport}, whose usage limits are per model, so ${fallback} answers on its own limit.`;
      diagnostics.push(warning("FALLBACK_IS_ANOTHER_MODEL", `workflow.modelExecution.fallbacks.${from}`, `${from} (${asked}) falls back to ${to}, which is another model (${fallback}). When ${from} runs out its work goes on with ${fallback}, and the run's record says so; ${sameCli ? fallbackLimit : `for the same answers, fall back to ${asked} by another route.`}`));
    }
  }
  for (const id of Object.keys(execution.maximumCostUsd ?? {})) {
    const model = config.models[id]?.modelId;
    if (model !== undefined && priceOf(model) === null) diagnostics.push(error("COST_CAP_UNPRICED", `workflow.modelExecution.maximumCostUsd.${id}`, `No price is known for ${model}, so ${id}'s dollar cap could not be kept. Add the model to packages/providers/src/pricing.ts, or remove the cap.`));
  }
}

/**
 * The schema accepts these sections as free-form JSON, but no runtime stage reads them. A
 * cost cap or exclusion list that silently does nothing is worse than none, so they are
 * reported: a spend limit the runtime would ignore blocks a model-backed run outright.
 */
function unenforcedSectionDiagnostics(config: RunConfig, modelBacked: boolean, diagnostics: PreflightDiagnostic[]): void {
  if (Object.keys(config.budgets).length > 0) {
    const message = "budgets is not enforced: no stage reads maximumCostUsd, maximumModelCalls or any other key here. The enforced spend limits are workflow.modelExecution.maximumTokens (the run token budget), maximumOutputTokens and maximumRetries, and in dollars workflow.modelExecution.maximumCostUsd, per model profile on an API endpoint. Set budgets to {}.";
    diagnostics.push(modelBacked ? error("BUDGETS_NOT_ENFORCED", "budgets", message) : warning("BUDGETS_NOT_ENFORCED", "budgets", `${message} This scripted run makes no model calls.`));
  }
  if (Object.keys(config.security).length > 0) {
    diagnostics.push(warning("SECURITY_SETTINGS_NOT_ENFORCED", "security", "security is not enforced: excludeGlobs and the other keys here do not remove files from the snapshot. Exclude paths with scope.exclude (repository-relative path prefixes), or narrow the source with a module or diff scope; secret redaction applies regardless. Set security to {}."));
  }
  if (Object.keys(config.contextPolicies).length > 0) {
    diagnostics.push(warning("CONTEXT_POLICIES_NOT_ENFORCED", "contextPolicies", "contextPolicies is not read: each stage's context is fixed by its workflow (discovery is always independent). Set contextPolicies to {}."));
  }
}

const SUPPORTED_NATIVE = NATIVE_HARNESS_SUPPORT.map(({ harnessId, versionRange, stages, status }) => `${harnessId} ${versionRange.minimum} <${versionRange.below} [${stages.join(", ")}] (${status})`).join("; ");

/**
 * Native mode is admitted only for a (harness, stage, tool) combination the support matrix
 * declares and arbitra can enforce. Everything else is refused before a run exists.
 */
function nativeHarnessDiagnostics(config: RunConfig, diagnostics: PreflightDiagnostic[]): void {
  if (config.mode === "audit") {
    diagnostics.push(error("NATIVE_HARNESS_DISCOVERY_FORBIDDEN", "harness.mode", "Audit discovery runs only under the canonical harness so independent auditors are measured under identical conditions; a native harness cannot be used for Audit. Set harness.mode to \"canonical\"."));
    return;
  }
  if (config.mode !== "testing") {
    diagnostics.push(error("NATIVE_HARNESS_MODE_UNSUPPORTED", "harness.mode", `No native harness supports ${config.mode} mode. Supported: ${SUPPORTED_NATIVE}. Set harness.mode to "canonical".`));
    return;
  }
  const testing = testingExecutionSchema.safeParse(config.workflow["testing"]);
  if (testing.success && testing.data.mode !== "execute") {
    diagnostics.push(error("NATIVE_HARNESS_MODE_UNSUPPORTED", "harness.mode", "A native harness serves only the Testing writer, and a Testing plan run has none. Use testing.mode \"execute\" or set harness.mode to \"canonical\"."));
    return;
  }
  const native = config.harness.native;
  if (native === undefined) {
    diagnostics.push(error("NATIVE_HARNESS_CONFIGURATION_REQUIRED", "harness.native", `Native mode needs harness.native {harnessId, stages: ["testing-writer"], apiKeyEnvVar (or credentialKind: "subscription_login"), timeoutMs, maximumTurns, maximumToolCalls, maximumTokensPerRun}. Supported: ${SUPPORTED_NATIVE}.`));
    return;
  }
  const support = NATIVE_HARNESS_SUPPORT.find(({ harnessId }) => harnessId === native.harnessId);
  if (support === undefined) {
    diagnostics.push(error(`NATIVE_HARNESS_UNSUPPORTED:${native.harnessId}`, "harness.native.harnessId", `${native.harnessId} is not in the native support matrix. Supported: ${SUPPORTED_NATIVE}.`));
    return;
  }
  for (const stage of native.stages) {
    if (!(support.stages as readonly string[]).includes(stage)) diagnostics.push(error(`NATIVE_HARNESS_STAGE_UNSUPPORTED:${stage}`, "harness.native.stages", `${support.harnessId} supports only ${support.stages.join(", ")}. Discovery, review and planning always run canonical.`));
  }
  if (!native.stages.includes(NATIVE_TESTING_WRITER_STAGE)) diagnostics.push(error("NATIVE_HARNESS_STAGE_UNSUPPORTED:none", "harness.native.stages", "List \"testing-writer\"; no other native stage is supported."));
  const kind = native.credentialKind ?? "api_key";
  if (kind === "subscription_login" && native.apiKeyEnvVar !== undefined) {
    diagnostics.push(error("NATIVE_HARNESS_CREDENTIAL_VARIABLE_FORBIDDEN", "harness.native.apiKeyEnvVar", `credentialKind "subscription_login" uses the host's own ${support.harnessId} login and passes no credential, so ${native.apiKeyEnvVar} would never be used. Remove apiKeyEnvVar, or set credentialKind to "api_key" or "oauth_token" to pass that variable instead.`));
  }
  if (kind !== "subscription_login" && native.apiKeyEnvVar === undefined) {
    diagnostics.push(error("NATIVE_HARNESS_CREDENTIAL_VARIABLE_REQUIRED", "harness.native.apiKeyEnvVar", `credentialKind "${kind}"${native.credentialKind === undefined ? " (the default)" : ""} needs apiKeyEnvVar naming the host variable that holds the ${kind === "oauth_token" ? "token from `claude setup-token`" : "API key"}. To use the host's own ${support.harnessId} login instead, set credentialKind to "subscription_login".`));
  }
  for (const { tool, reason } of unenforceableNativeTools(support, native.tools ?? support.defaultTools)) {
    const why = reason === "shell" ? "an unbounded shell cannot be confined to the write lease" : reason === "network" ? "network access cannot be enforced or recorded" : reason === "subagent" ? "subagents are a nested tool loop arbitra cannot bound" : reason === "mcp" ? "MCP servers are external tools outside the lease" : "arbitra cannot classify or bound it";
    diagnostics.push(error(`NATIVE_HARNESS_TOOL_UNENFORCEABLE:${tool}`, "harness.native.tools", `${tool} is refused: ${why}. Permitted: ${support.defaultTools.join(", ")}.`));
  }
  if (testing.success && testing.data.mode === "execute") {
    if (testing.data.execution.advisors !== undefined) diagnostics.push(error("NATIVE_HARNESS_ADVISOR_UNSUPPORTED", "workflow.testing.execution.advisors", "Advisors feed the canonical writer's prompt; the native writer does not accept advisory input. Remove advisors or use the canonical harness."));
    for (const [capability, id] of Object.entries(testing.data.execution.models)) {
      const profile = Object.hasOwn(config.models, id) ? config.models[id] : undefined;
      if (profile !== undefined && !support.modelProviders.includes(profile.provider)) diagnostics.push(error(`NATIVE_HARNESS_MODEL_INCOMPATIBLE:${id}`, `workflow.testing.execution.models.${capability}`, `${support.harnessId} serves ${support.modelProviders.join(", ")} models; ${id} is provider ${profile.provider}.`));
    }
    for (const [index, partition] of testing.data.execution.authorization.partitions.entries()) {
      for (const path of partition.paths) if (isClaudeCodeControlPath(path)) diagnostics.push(error("NATIVE_HARNESS_CONTROL_PATH_IN_LEASE", `workflow.testing.execution.authorization.partitions.${index}.paths`, `${path} would become native harness instructions or configuration; it cannot be granted to a native writer.`));
    }
  }
  if (support.status === "declared_unverified") diagnostics.push(warning("NATIVE_HARNESS_UNVERIFIED", "harness.native.harnessId", `${support.harnessId} support is declared but not yet conformance-verified against the actual native process; its event translation is an assumption checked only against a scripted stand-in.`));
}

/** Stable code prefix of a runtime error message such as `CODE:detail`. */
function codeOf(message: string, fallback: string): string {
  const code = message.split(":")[0] ?? "";
  return /^[A-Z][A-Z0-9_]+$/u.test(code) ? code : fallback;
}

function presetDiagnostics(config: RunConfig, registered: Readonly<Record<string, RunnerGraph>>, diagnostics: PreflightDiagnostic[]): RunnerGraph | undefined {
  if (config.mode === "testing" && config.workflow["testing"] === undefined) return undefined;
  try { return graphForConfiguration(config, registered); }
  catch (failure) {
    const message = failure instanceof Error ? failure.message : String(failure);
    if (message.startsWith("UNKNOWN_WORKFLOW_PRESET:")) diagnostics.push(error("UNKNOWN_WORKFLOW_PRESET", "workflow.preset", `${message.slice("UNKNOWN_WORKFLOW_PRESET:".length)} is not an executable preset. Use audit-balanced, audit-deep, diff-fast, diff-review, feature-simple, testing-plan, testing-execute or a graph registered with the orchestrator.`));
    else if (message === "WORKFLOW_PRESET_MODE_MISMATCH") diagnostics.push(error("WORKFLOW_PRESET_MODE_MISMATCH", "workflow.preset", `Preset ${String(config.workflow["preset"])} does not execute mode ${config.mode}. Audit uses an audit or diff preset, Feature uses feature-simple, Testing uses testing-plan with testing.mode "plan" or testing-execute with testing.mode "execute".`));
    else if (message === "INVALID_WORKFLOW_PRESET") diagnostics.push(error("INVALID_WORKFLOW_PRESET", "workflow.preset", "workflow.preset must be a preset name string."));
    else diagnostics.push(error("INVALID_WORKFLOW_CONFIGURATION", "workflow", message));
    return undefined;
  }
}

function executionOf(config: RunConfig, diagnostics: PreflightDiagnostic[]): ProviderExecution | undefined {
  if (config.workflow["modelExecution"] === undefined) {
    diagnostics.push(error("RUNTIME_MODEL_EXECUTION_CONFIGURATION_REQUIRED", "workflow.modelExecution", "Model-backed runs need workflow.modelExecution: endpoints (with apiKeyEnvVar names), modelEndpoints binding every profile, maximumOutputTokens, maximumTokens, timeoutMs, maximumRetries and rateLimits. Remove every model profile to run the scripted Audit instead."));
    return undefined;
  }
  const parsed = providerExecutionSchema.safeParse(config.workflow["modelExecution"]);
  return parsed.success ? parsed.data : undefined;
}

/** Each model stage an audit can run, with the profile it calls there; a stage the configuration switches off is left out. */
function auditStageProfiles(config: RunConfig, graph: RunnerGraph, execution: ProviderExecution): readonly (readonly [EffortStage, string])[] {
  const auditors = auditorIdsFor(graph);
  const roles = execution.roles;
  const pairs: (readonly [EffortStage, string])[] = auditors.map((id) => ["discovery", id] as const);
  if (config.maxConsensusRounds > 0) pairs.push(...auditors.map((id) => ["peerReview", id] as const));
  if (roles === undefined) return pairs;
  if (execution.maximumClusteringPairs !== 0) pairs.push(["clustering", mergerProfile(roles)]);
  pairs.push(["verification", roles.verifier], ["planner", roles.planner]);
  if (roles.mediumVerifier !== undefined) pairs.push(["verification", roles.mediumVerifier]);
  const second = config.verification["secondOpinion"] === "severe_rejections" ? secondOpinionProfile(roles, auditors, config.models).profile : undefined;
  if (second !== undefined) pairs.push(["secondOpinion", second]);
  if (graph.nodes.some(({ id }) => id === "critic")) {
    if (roles.critic !== undefined) pairs.push(["critic", roles.critic]);
    pairs.push(["revision", roles.planner]);
    if (roles.critiqueChecker !== undefined) pairs.push(["critiqueCheck", roles.critiqueChecker]);
  }
  if (graph.nodes.some(({ id }) => id === VARIANT_SEARCH_NODE_ID) && roles.variantSearcher !== undefined) pairs.push(["variantSearch", roles.variantSearcher]);
  const answerCheck = answerCheckSetting(config, roles, auditors);
  if (answerCheck.on) pairs.push(["answerCheck", answerCheck.profile]);
  return pairs.filter(([, id]) => Object.hasOwn(config.models, id));
}

/** The subscription CLIs whose effort flag takes the level's own word: a profile that sends none leaves the CLI's default. */
const EFFORT_FLAG_CLIS: Readonly<Record<string, string>> = Object.freeze({ "claude-code-cli": "Claude Code (--effort)", "codex-cli": "Codex (model_reasoning_effort)" });

function auditDiagnostics(config: RunConfig, graph: RunnerGraph | undefined, execution: ProviderExecution | undefined, diagnostics: PreflightDiagnostic[]): void {
  if (graph === undefined || execution === undefined) return;
  const auditors = auditorIdsFor(graph);
  const criticEnabled = graph.nodes.some(({ id }) => id === "critic");
  for (const id of auditors) {
    if (!Object.hasOwn(config.models, id)) diagnostics.push(error(`MODEL_PROFILE_REQUIRED:${id}`, `models.${id}`, `Preset ${graph.id} dispatches discovery to profiles ${auditors.join(", ")}. Add a profile named ${id} and bind it in workflow.modelExecution.modelEndpoints.`));
  }
  const roles = execution.roles;
  if (roles === undefined) {
    diagnostics.push(error("MODEL_EXECUTION_ROLES_REQUIRED", "workflow.modelExecution.roles", `Model Audit needs explicit roles: planner and verifier${criticEnabled ? ", and critic for this preset" : ""}. Each names a configured profile ID; nothing is selected implicitly.`));
  } else if (criticEnabled && roles.critic === undefined) {
    diagnostics.push(error("MODEL_CRITIC_PROFILE_REQUIRED", "workflow.modelExecution.roles.critic", `Preset ${graph.id} runs a plan critic. Set roles.critic to a configured profile, preferably from a different independenceGroup than roles.planner.`));
  }
  if (roles !== undefined && graph.nodes.some(({ id }) => id === VARIANT_SEARCH_NODE_ID) && roles.variantSearcher === undefined) {
    diagnostics.push(error("MODEL_VARIANT_SEARCHER_PROFILE_REQUIRED", "workflow.modelExecution.roles.variantSearcher", "workflow.variantSearch is on, so a model looks for the confirmed issues' variants. Set roles.variantSearcher to a configured profile (New run uses Gemini 3.8 Flash when Gemini is a finder, else Sonnet 5.5), or set workflow.variantSearch to false."));
  }
  if (roles !== undefined && config.verification["secondOpinion"] === "severe_rejections") {
    const second = secondOpinionProfile(roles, auditors, config.models);
    if (second.profile === undefined) diagnostics.push(warning("MODEL_SECOND_OPINION_UNAVAILABLE", "verification.secondOpinion",
      `Second opinion unavailable: ${second.unavailable}. Severe rejections requiring another opinion will stay open. Choose a different model for the second opinion.`));
  }
  // The answer check needs a model of another vendor than the planner's; without one the run goes on, and every
  // question of its plan is answered one by one.
  if (roles !== undefined && config.workflow["answerCheck"] !== false && answerCheckSetting(config, roles, auditors).on === false) {
    const planner = config.models[roles.planner]?.provider ?? "unknown";
    if (roles.answerChecker !== undefined) {
      diagnostics.push(warning("MODEL_ANSWER_CHECKER_SAME_VENDOR", "workflow.modelExecution.roles.answerChecker", `roles.answerChecker (${roles.answerChecker}) is of the planner's vendor (${planner}), so no other model answers the plan's questions, and none can be accepted together. Name a profile of another vendor, or leave the role out.`));
    } else if (config.workflow["answerCheck"] === true) {
      diagnostics.push(warning("MODEL_ANSWER_CHECK_NO_OTHER_VENDOR", "workflow.answerCheck", `workflow.answerCheck is on, but every model in the lineup is of the planner's vendor (${planner}), so no other model answers the plan's questions, and each is answered one by one. Add a model of another vendor as a finder, critic or roles.answerChecker.`));
    }
  }
  // Critical and high issues go to the verifier, so it should be the strongest checker the run names.
  const strong = roles === undefined ? undefined : config.models[roles.verifier];
  const medium = roles?.mediumVerifier === undefined ? undefined : config.models[roles.mediumVerifier];
  if (roles?.mediumVerifier !== undefined && strong !== undefined && medium !== undefined && TIER_RANK[medium.capabilityTier] > TIER_RANK[strong.capabilityTier]) {
    diagnostics.push(warning("MODEL_VERIFIER_WEAKER_THAN_MEDIUM_VERIFIER", "workflow.modelExecution.roles.verifier", `roles.verifier (${roles.verifier}, ${strong.capabilityTier}) checks the critical and high issues and roles.mediumVerifier (${roles.mediumVerifier}, ${medium.capabilityTier}) the others, so the severe issues get the weaker checker. Swap them.`));
  }
  // Every stage asks each profile it calls for that stage's effort (stageEffort, else the depth's level).
  const refused = new Set<string>(); const unsent = new Set<string>();
  for (const [stage, id] of auditStageProfiles(config, graph, execution)) {
    const level = stageEffort(config, stage, id);
    fallbackEffortDiagnostics(config, execution, id, [level], `Stage ${stage}`, diagnostics);
    if (refused.has(id)) continue;
    const before = diagnostics.length;
    effortDiagnostic(config, id, [level], `Stage ${stage}`, diagnostics);
    if (diagnostics.length > before) { refused.add(id); continue; }
    const profile = config.models[id] as ModelProfile;
    const cli = EFFORT_FLAG_CLIS[profile.transport];
    if (unsent.has(id) || cli === undefined || Object.hasOwn(resolveEffort(profile, level).params, "effort")) continue;
    unsent.add(id);
    diagnostics.push(warning(`MODEL_EFFORT_NOT_SENT:${id}`, `models.${id}.effort.params`, `Stage ${stage} asks ${id} for effort "${level}", but its effort.params sends ${cli} no effort for that level, so the model runs at the CLI's own default. Add effort.params.${level}: {"effort": "${level}"} (the CLI's word for it), as choosing the model in New run does.`));
  }
}

function featureDiagnostics(config: RunConfig, execution: ProviderExecution | undefined, diagnostics: PreflightDiagnostic[]): void {
  if (config.workflow["feature"] === undefined) {
    diagnostics.push(error("FEATURE_EXECUTION_CONFIGURATION_REQUIRED", "workflow.feature", "Feature mode needs workflow.feature with request, mode (\"interactive\" or \"automatic\") and roles {requirements, exploration, planner, reviewers, critic}."));
    return;
  }
  const parsed = featureExecutionSchema.safeParse(config.workflow["feature"]);
  if (!parsed.success) return;
  const { roles } = parsed.data;
  for (const [role, id] of [["requirements", roles.requirements], ["exploration", roles.exploration], ["planner", roles.planner], ["critic", roles.critic], ...roles.reviewers.map((reviewer) => ["reviewers", reviewer] as const)] as const) {
    if (id !== undefined && !Object.hasOwn(config.models, id)) diagnostics.push(error(`FEATURE_MODEL_PROFILE_REQUIRED:${id}`, `workflow.feature.roles.${role}`, `Role ${role} names ${id}, which is not a configured model profile.`));
  }
  if (roles.reviewers.length > 0 && (roles.reviewers.length < 2 || new Set(roles.reviewers.map((id) => config.models[id]?.independenceGroup)).size !== roles.reviewers.length)) {
    diagnostics.push(error("FEATURE_REVIEW_INDEPENDENCE_REQUIRED", "workflow.feature.roles.reviewers", "Targeted requirements review needs at least two reviewers whose profiles declare distinct independenceGroup values. Omit reviewers only for low-risk Features."));
  }
  if (roles.critic !== undefined && (roles.planner === roles.critic || config.models[roles.planner]?.independenceGroup === config.models[roles.critic]?.independenceGroup)) {
    diagnostics.push(error("FEATURE_CRITIC_INDEPENDENCE_REQUIRED", "workflow.feature.roles.critic", "The Feature critic must be a different profile from the planner, with a different independenceGroup."));
  }
  if (roles.reviewers.length === 0 || roles.critic === undefined) {
    diagnostics.push(warning("FEATURE_REVIEW_ROLES_ABSENT", "workflow.feature.roles", "Without two reviewers and a critic only low-risk Features can pass; a risk-directed review will fail explicitly."));
  }
  stageEffortDiagnostics(config, execution, roles.requirements, ["medium", "high"], "requirements drafting and revision", diagnostics);
  stageEffortDiagnostics(config, execution, roles.exploration, ["medium"], "exploration", diagnostics);
  stageEffortDiagnostics(config, execution, roles.planner, ["high"], "planning", diagnostics);
  if (roles.critic !== undefined) stageEffortDiagnostics(config, execution, roles.critic, ["high"], "plan criticism", diagnostics);
  for (const id of roles.reviewers) stageEffortDiagnostics(config, execution, id, ["high"], "requirements review", diagnostics);
}

const TIER_RANK = { fast: 0, balanced: 1, frontier: 2 } as const;

function testingDiagnostics(config: RunConfig, execution: ProviderExecution | undefined, diagnostics: PreflightDiagnostic[]): void {
  if (config.workflow["testing"] === undefined) {
    diagnostics.push(error("TESTING_EXECUTION_CONFIGURATION_REQUIRED", "workflow.testing", "Testing mode needs workflow.testing with mode (\"plan\" or \"execute\"), goal, roles {analyst, planner} and optional evidence-backed commands."));
    return;
  }
  const parsed = testingExecutionSchema.safeParse(config.workflow["testing"]);
  if (!parsed.success) return;
  const settings = parsed.data;
  for (const [role, id] of Object.entries(settings.roles)) {
    if (!Object.hasOwn(config.models, id)) diagnostics.push(error(`TESTING_MODEL_PROFILE_REQUIRED:${id}`, `workflow.testing.roles.${role}`, `Role ${role} names ${id}, which is not a configured model profile.`));
  }
  const analyst = config.models[settings.roles.analyst];
  if (analyst !== undefined && analyst.capabilityTier !== "frontier") {
    diagnostics.push(error("TESTING_FRONTIER_ANALYST_REQUIRED", "workflow.testing.roles.analyst", `Testing risk analysis requires a profile declared capabilityTier "frontier"; ${settings.roles.analyst} declares "${analyst.capabilityTier}".`));
  }
  stageEffortDiagnostics(config, execution, settings.roles.analyst, ["high"], "Testing risk analysis", diagnostics);
  stageEffortDiagnostics(config, execution, settings.roles.planner, ["high"], "Testing planning", diagnostics);
  if (settings.mode !== "execute") return;
  for (const capability of ["fast", "balanced", "frontier"] as const) {
    const id = settings.execution.models[capability];
    const path = `workflow.testing.execution.models.${capability}`;
    const profile = Object.hasOwn(config.models, id) ? config.models[id] : undefined;
    if (profile === undefined) { diagnostics.push(error("TESTING_TASK_MODEL_CONFIGURATION_INVALID", path, `${id} is not a configured model profile.`)); continue; }
    if (!profile.supports.tools) diagnostics.push(error("TESTING_TASK_MODEL_CONFIGURATION_INVALID", path, `Testing writers edit files only through leased tools; ${id} must declare supports.tools true.`));
    if (TIER_RANK[profile.capabilityTier] < TIER_RANK[capability]) diagnostics.push(error("TESTING_TASK_MODEL_CONFIGURATION_INVALID", path, `${capability} tasks need a profile at or above that tier; ${id} declares "${profile.capabilityTier}".`));
    if (capability === "frontier") stageEffortDiagnostics(config, execution, id, ["high"], "Testing frontier tasks", diagnostics);
    // Other writers receive the planned task's routing effort, which is unknown until planning.
    else stageEffortDiagnostics(config, execution, id, ["low", "medium", "high", "xhigh"], `Testing ${capability} tasks (planned routing effort)`, diagnostics, "warning");
  }
  const advisors = settings.execution.advisors;
  if (advisors !== undefined) {
    try { validateAdvisorPolicy(config, advisors); }
    catch (failure) {
      const message = failure instanceof Error ? failure.message : String(failure);
      diagnostics.push(error(codeOf(message, "ADVISOR_MODEL_CONFIGURATION_INVALID"), "workflow.testing.execution.advisors", `${message}. Each advisor tier must name a configured profile at or above that tier whose declared limits admit the advisor's maximumOutputTokens and maximumContextTokens.`));
    }
    const bindings = config.workflow["modelExecution"] === undefined ? undefined : providerExecutionSchema.safeParse(config.workflow["modelExecution"]);
    for (const [tier, id] of Object.entries(advisors.models)) {
      if (id !== undefined && bindings?.success === true && !Object.hasOwn(bindings.data.modelEndpoints, id)) diagnostics.push(error(`ADVISOR_MODEL_ENDPOINT_ABSENT:${id}`, `workflow.testing.execution.advisors.models.${tier}`, `Advisor profile ${id} has no endpoint in workflow.modelExecution.modelEndpoints.`));
    }
  }
  const { verification } = settings.execution;
  const boundChecks = verification.execution.checks.filter(({ id }) => verification.bindings.some(({ checkId }) => checkId === id));
  for (const [index, partition] of settings.execution.authorization.partitions.entries()) {
    for (const path of partition.paths) {
      if (!boundChecks.some(({ sourcePaths }) => sourcePaths.includes(path))) {
        diagnostics.push(error("TESTING_WRITE_WITHOUT_VERIFICATION_CHECK", `workflow.testing.execution.authorization.partitions.${index}.paths`, `${path} is writable but no command-bound sandbox check lists it in sourcePaths, so its changes could never be verified. Add it to a check's sourcePaths or remove the grant.`));
      }
      try { concreteWritePath(path); }
      catch (failure) {
        diagnostics.push(error("TESTING_WRITE_PATH_INVALID", `workflow.testing.execution.authorization.partitions.${index}.paths`, `${failure instanceof Error ? failure.message : String(failure)}. Write grants are exact repository-relative file paths; directories, globs and control-plane paths are not granted.`));
      }
    }
  }
}

/** A fallback receives the stage's unchanged effort even when the requested profile collapses it. */
function fallbackEffortDiagnostics(config: RunConfig, execution: ProviderExecution | undefined, id: string, levels: readonly EffortLevel[], purpose: string, diagnostics: PreflightDiagnostic[]): void {
  const fallbacks = execution?.fallbacks;
  if (fallbacks === undefined) return;
  const seen = new Set([id]);
  for (let next = fallbacks[id]; next !== undefined && !seen.has(next); next = fallbacks[next]) {
    seen.add(next);
    const profile = config.models[next];
    if (profile === undefined) break;
    for (const level of levels) {
      try { resolveEffort(profile, level); }
      catch {
        const code = `FALLBACK_EFFORT_UNSUPPORTED:${next}:${level}`;
        if (diagnostics.some((item) => item.code === code)) continue;
        diagnostics.push(error(code, `models.${next}.effort`, `${purpose} asks ${id} for effort "${level}". Its fallback ${next} must support that effort or declare effort.collapse.${level} naming a supported level.`));
      }
    }
  }
}

function stageEffortDiagnostics(config: RunConfig, execution: ProviderExecution | undefined, id: string, levels: readonly EffortLevel[], purpose: string, diagnostics: PreflightDiagnostic[], severity: PreflightSeverity = "error"): void {
  effortDiagnostic(config, id, levels, purpose, diagnostics, severity);
  fallbackEffortDiagnostics(config, execution, id, levels, purpose, diagnostics);
}

function effortDiagnostic(config: RunConfig, id: string, levels: readonly EffortLevel[], purpose: string, diagnostics: PreflightDiagnostic[], severity: PreflightSeverity = "error"): void {
  const profile: ModelProfile | undefined = Object.hasOwn(config.models, id) ? config.models[id] : undefined;
  if (profile === undefined) return;
  for (const level of levels) {
    try { resolveEffort(profile, level); }
    catch {
      diagnostics.push((severity === "error" ? error : warning)(`MODEL_EFFORT_UNSUPPORTED:${id}`, `models.${id}.effort`, `${purpose} ${severity === "error" ? "requests" : "may request"} effort "${level}". Add it to effort.supported, or declare effort.collapse.${level} naming a supported level; collapse is recorded per call, never silent.`));
      return;
    }
  }
}

export interface EnvironmentPreflightOptions {
  readonly credential: (environmentName: string) => string | undefined;
  readonly sandbox?: Pick<TestSandbox, "inspect">;
  readonly signal?: AbortSignal;
  /** False skips checks whose failure is only a warning (Audit's optional sandbox). */
  readonly includeWarnings?: boolean;
  /** True when requests would reach real provider endpoints (no injected HTTP client). */
  readonly liveDispatch?: boolean;
  /** Subscription CLI host options (environment reader, process runner, limits record) shared with the transports. */
  readonly cli?: CliTransportOptions;
  readonly cliProbe?: CliProbe;
  /** Filled with the version each subscription CLI endpoint reports, by endpoint ID (null when unreadable). */
  readonly cliVersions?: Map<string, string | null>;
}

/** The artifact recording the version each subscription CLI reported at a run's start, and any change on a resume. */
export const ENVIRONMENT_VERSIONS_KIND = "environment-versions";

/** Shipped templates name no real model; a live request must never be sent for one. */
export const MODEL_IDENTITY_PLACEHOLDER_PREFIX = "replace-with-";

/** Credentials and local sandbox prerequisites. Reports presence only, never values. */
export async function environmentDiagnostics(config: RunConfig, options: EnvironmentPreflightOptions): Promise<readonly PreflightDiagnostic[]> {
  const diagnostics: PreflightDiagnostic[] = [];
  const parsed = config.workflow["modelExecution"] === undefined ? undefined : providerExecutionSchema.safeParse(config.workflow["modelExecution"]);
  const modelBacked = config.mode !== "audit" || Object.keys(config.models).length > 0;
  if (modelBacked && options.liveDispatch === true) {
    for (const [id, profile] of Object.entries(config.models)) {
      if (profile.modelId.startsWith(MODEL_IDENTITY_PLACEHOLDER_PREFIX) || profile.family.startsWith(MODEL_IDENTITY_PLACEHOLDER_PREFIX)) {
        diagnostics.push(error(`MODEL_IDENTITY_PLACEHOLDER:${id}`, `models.${id}.modelId`, "This profile still names a template placeholder. Set modelId and family, and review supports, limits and effort, from your provider's documentation before a live run; arbitra ships no model catalogue."));
      }
    }
  }
  if (modelBacked && parsed?.success === true) {
    const execution = parsed.data;
    for (const [index, endpoint] of execution.endpoints.entries()) {
      const models = Object.entries(execution.modelEndpoints).filter(([, endpointId]) => endpointId === endpoint.id).map(([id]) => id);
      if (models.length === 0) continue;
      if (!("apiKeyEnvVar" in endpoint)) { await cliDiagnostics(endpoint, index, models, models.flatMap((id) => config.models[id]?.modelId ?? []), options, diagnostics); continue; }
      const value = options.credential(endpoint.apiKeyEnvVar);
      if (value === undefined || value.length === 0) {
        diagnostics.push(error(`PROVIDER_CREDENTIAL_MISSING:${endpoint.id}`, `workflow.modelExecution.endpoints.${index}.apiKeyEnvVar`, `Environment variable ${endpoint.apiKeyEnvVar} is not set for endpoint ${endpoint.id} (profiles ${models.join(", ")}). Export it in the process that runs arbitra; the value is read only at dispatch and never written to configuration, runs or responses.`));
      }
    }
  }
  const native = config.harness.mode === "native" ? config.harness.native : undefined;
  const nativeSupport = native === undefined ? undefined : NATIVE_HARNESS_SUPPORT.find(({ harnessId }) => harnessId === native.harnessId);
  if (native !== undefined && nativeSupport !== undefined) {
    const executable = options.credential(nativeSupport.executableEnvVar);
    const kind = native.credentialKind ?? "api_key";
    const login = kind === "subscription_login";
    if (executable === undefined || !isAbsolute(executable)) {
      diagnostics.push(error("NATIVE_HARNESS_EXECUTABLE_MISSING", "$environment", `Set ${nativeSupport.executableEnvVar} to the absolute path of the ${nativeSupport.displayName} executable. The path is host configuration, never run configuration; its version is probed before each native run and must be ${login ? nativeSupport.subscriptionLogin.minimumVersion : nativeSupport.versionRange.minimum} or later${login ? " (subscription_login)" : ""} and below ${nativeSupport.versionRange.below}.`));
    }
    // A variable with subscription_login is a configuration error (NATIVE_HARNESS_CREDENTIAL_VARIABLE_FORBIDDEN); it is never read.
    const credential = native.apiKeyEnvVar === undefined || login ? undefined : options.credential(native.apiKeyEnvVar);
    if (native.apiKeyEnvVar !== undefined && !login && (credential === undefined || credential.length === 0)) {
      diagnostics.push(error(`NATIVE_HARNESS_CREDENTIAL_MISSING:${native.apiKeyEnvVar}`, "harness.native.apiKeyEnvVar", `Environment variable ${native.apiKeyEnvVar} is not set. It is passed to the native process as ${nativeSupport.credentialTargets[kind] ?? nativeSupport.credentialTarget} and is its only credential.`));
    }
    if (login && [options.credential("HOME"), options.credential("USERPROFILE")].every((home) => home === undefined || home.length === 0)) {
      diagnostics.push(error("NATIVE_HARNESS_HOST_HOME_MISSING", "$environment", `credentialKind "subscription_login" uses the host's own ${nativeSupport.harnessId} login, found through HOME (USERPROFILE on Windows), and neither is set. Run arbitra as the user who signed in to \`claude\`.`));
    }
  }
  const sandbox = sandboxRequirement(config);
  if (sandbox !== undefined && (sandbox.required || options.includeWarnings !== false) && options.sandbox?.inspect !== undefined) {
    const availability = await options.sandbox.inspect(sandbox.execution.image, options.signal ?? new AbortController().signal);
    const make = sandbox.required ? error : warning;
    const consequence = sandbox.required ? "Testing execution cannot verify changes without it" : "Audit verification checks will be recorded as unavailable coverage gaps";
    if (availability.engine === "unavailable") {
      diagnostics.push(make("SANDBOX_ENGINE_UNAVAILABLE", "$environment", `A running local Linux Docker engine is required for ${sandbox.path}. ${consequence}. Start Docker and confirm \`docker info --format '{{.OSType}}'\` prints linux.${availability.detail === null ? "" : ` Detail: ${availability.detail}`}`));
    } else if (availability.image === "absent") {
      diagnostics.push(make(`SANDBOX_IMAGE_UNAVAILABLE:${sandbox.execution.image}`, `${sandbox.path}.image`, `The pinned image is not present locally and arbitra never pulls or builds images. ${consequence}. Pull or load it yourself so that \`docker image inspect ${sandbox.execution.image}\` succeeds; the image must already contain the test dependencies.`));
    }
  }
  return Object.freeze(diagnostics.map((diagnostic) => Object.freeze({ ...diagnostic, scope: "environment" as const })));
}

/**
 * Subscription CLI readiness without a model call: installed, supported version, signed in to
 * a subscription rather than an API key, and not at a recorded usage limit. Each failure names
 * the exact command or setting that fixes it.
 */
async function cliDiagnostics(endpoint: { readonly id: string; readonly transport: string; readonly auth: "subscription_login" | "oauth_token"; readonly oauthTokenEnvVar?: string | undefined }, index: number, models: readonly string[], modelIds: readonly string[], options: EnvironmentPreflightOptions, diagnostics: PreflightDiagnostic[]): Promise<void> {
  const support = cliTransportSupport(endpoint.transport);
  if (support === undefined) return;
  const path = `workflow.modelExecution.endpoints.${index}`;
  const who = `${support.displayName} for endpoint ${endpoint.id} (profiles ${models.join(", ")})`;
  const readiness = await (options.cliProbe ?? probeCliReadiness)(endpoint.transport, {
    lookup: options.cli?.lookup ?? options.credential, auth: endpoint.auth, oauthTokenEnv: endpoint.oauthTokenEnvVar ?? null,
    ...(options.cli?.process === undefined ? {} : { process: options.cli.process }), ...(options.cli?.platform === undefined ? {} : { platform: options.cli.platform }),
    ...(options.cli?.nodeExecutable === undefined ? {} : { nodeExecutable: options.cli.nodeExecutable }), ...(options.cli?.limits === undefined ? {} : { limits: options.cli.limits }),
    modelIds,
  });
  options.cliVersions?.set(endpoint.id, readiness.version);
  if (!readiness.executable.found) {
    diagnostics.push(error(`SUBSCRIPTION_CLI_NOT_INSTALLED:${endpoint.id}`, "$environment", `${who} is not available: ${readiness.executable.detail}. ${support.installInstruction}`));
    return;
  }
  if (readiness.version === null) diagnostics.push(error(`SUBSCRIPTION_CLI_VERSION_UNREADABLE:${endpoint.id}`, "$environment", `${who} at ${readiness.executable.executable.path} did not report a version through --version. Reinstall it or point ${support.executableEnvVar} at a working executable.`));
  else if (readiness.versionSupported !== true) diagnostics.push(error(`SUBSCRIPTION_CLI_VERSION_UNSUPPORTED:${endpoint.id}`, "$environment", `${who} is version ${readiness.version}; arbitra supports ${support.versionRange.minimum} or later and below ${support.versionRange.below}. Install a supported version or point ${support.executableEnvVar} at one.`));
  else {
    for (const modelId of new Set(modelIds)) {
      const minimum = cliModelMinimumVersion(support, modelId);
      if (minimum !== null && (compareVersions(readiness.version, minimum) ?? 0) < 0) diagnostics.push(error(`SUBSCRIPTION_CLI_TOO_OLD_FOR_MODEL:${endpoint.id}`, "$environment", `${who}: ${cliTooOldForModel(support, readiness.version, readiness.executable.executable.path, modelId, minimum)}`));
    }
  }
  if (readiness.auth === "not_logged_in") {
    diagnostics.push(error(`SUBSCRIPTION_CLI_NOT_LOGGED_IN:${endpoint.id}`, endpoint.auth === "oauth_token" ? `${path}.oauthTokenEnvVar` : "$environment", endpoint.auth === "oauth_token"
      ? `${who} uses token authentication, but ${readiness.authDetail ?? "the token variable is not set"}. Run \`claude setup-token\` and export the token in ${endpoint.oauthTokenEnvVar ?? "the named variable"}.`
      : `${who} is not signed in to a subscription. ${support.loginInstruction}`));
  }
  if (readiness.auth === "api_key_login") diagnostics.push(error(`SUBSCRIPTION_CLI_API_KEY_LOGIN:${endpoint.id}`, "$environment", `${who} is signed in with an API key${readiness.authDetail === null ? "" : ` (${readiness.authDetail})`}, which would spend API credit rather than the subscription. ${support.loginInstruction} To use an API key deliberately, bind this role to an API transport instead.`));
  if (readiness.auth === "unverified") diagnostics.push(warning(`SUBSCRIPTION_CLI_AUTH_UNVERIFIED:${endpoint.id}`, "$environment", `${who}: sign-in cannot be confirmed without a model call${readiness.authDetail === null ? "" : ` (${readiness.authDetail})`}; it is verified by the first call. If that call fails with CLI_NOT_LOGGED_IN: ${support.loginInstruction}`));
  if (support.limitsPerModel === true) modelLimitDiagnostics(endpoint.id, who, readiness, modelIds, diagnostics);
  else if (readiness.usageLimit !== null) {
    const until = readiness.usageLimit.resetsAt === null ? null : new Date(readiness.usageLimit.resetsAt).toISOString();
    diagnostics.push((until === null ? warning : error)(`SUBSCRIPTION_CLI_USAGE_LIMIT_REACHED:${endpoint.id}`, "$environment", `${who} reported its subscription usage limit ${until === null ? "recently (reset time unknown)" : `and resets at ${until}`}. Wait for the reset, raise the plan's limit, or bind these roles to another endpoint for this run.`));
  }
  if (support.status === "declared_unverified") diagnostics.push(warning(`SUBSCRIPTION_CLI_UNVERIFIED:${endpoint.transport}`, path, `${support.displayName} support is declared but not yet verified by a recorded live run; it is tested against scripted stand-in executables only.`));
}

/**
 * The usage limits recorded for a CLI whose limits are per model (the Antigravity CLI): a model at its limit leaves the
 * others answering, and a profile on it goes on with its fallback, or is left out when it is a finder the run can do
 * without, so the run is refused only when every model it calls through the CLI is out until a known time. Observed
 * live (November 21, 2026): Gemini 4 Argon met a weekly limit of its own; a limit kept for the whole CLI would have
 * refused for a week a run on the other Gemini models, Argon's own fallback among them. A transport entry may identify a shared Claude
 * window or come from an earlier build that did not say which model was out. Keep both as warnings.
 */
function modelLimitDiagnostics(endpointId: string, who: string, readiness: CliReadiness, modelIds: readonly string[], diagnostics: PreflightDiagnostic[]): void {
  const until = (limit: CliUsageLimit): string => limit.resetsAt === null ? "recently (reset time unknown)" : `until ${new Date(limit.resetsAt).toISOString()}`;
  if (readiness.usageLimit?.shared === true) {
    diagnostics.push(warning(`SUBSCRIPTION_CLI_USAGE_LIMIT_REACHED:${endpointId}`, "$environment",
      `${who} reported a usage limit shared by all models ${until(readiness.usageLimit)}. Wait for a reset or use another endpoint.`));
  }
  const limits = readiness.modelLimits ?? [];
  if (limits.length > 0) {
    const every = new Set(modelIds).size === limits.length && limits.every(({ resetsAt }) => resetsAt !== null);
    const named = limits.map((limit) => `${limit.modelId ?? "a model"} ${until(limit)}`).join("; ");
    diagnostics.push((every ? error : warning)(`SUBSCRIPTION_CLI_USAGE_LIMIT_REACHED:${endpointId}`, "$environment", every
      ? `${who}: every model it would call reported its usage limit (${named}). Wait for a reset, or bind these roles to another endpoint for this run.`
      : readiness.support.transport === "claude-code-cli"
        ? `${who} reported usage limits (${named}). Other models may also be affected.`
        : `${who} reported usage limits (${named}). Other models on this CLI have separate limits.`));
    return;
  }
  if (readiness.usageLimit !== null && readiness.usageLimit.shared !== true) diagnostics.push(warning(`SUBSCRIPTION_CLI_USAGE_LIMIT_REACHED:${endpointId}`, "$environment", `${who} reported a usage limit ${until(readiness.usageLimit)} without saying which models are affected.`));
}

function sandboxRequirement(config: RunConfig): { readonly execution: VerificationExecution; readonly path: string; readonly required: boolean } | undefined {
  if (config.mode === "testing") {
    const testing = testingExecutionSchema.safeParse(config.workflow["testing"]);
    if (testing.success && testing.data.mode === "execute") return { execution: testing.data.execution.verification.execution, path: "workflow.testing.execution.verification.execution", required: true };
    return undefined;
  }
  if (config.mode !== "audit" || config.verification["execution"] === undefined) return undefined;
  const execution = verificationExecutionSchema.safeParse(config.verification["execution"]);
  if (!execution.success || execution.data.checks.length === 0 || execution.data.maximumRuns === 0) return undefined;
  return { execution: execution.data, path: "verification.execution", required: false };
}
