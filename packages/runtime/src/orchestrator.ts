import { createHash, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { ConfigStore } from "@arbitra/core/config/config-store.js";
import type { NodeExecutionContext, RunnerGraph, RunHandle } from "@arbitra/core/runner/workflow-runner.js";
import { WorkflowRunner } from "@arbitra/core/runner/workflow-runner.js";
import { diffRuns, type ComparableRun, type ReplayOverrides } from "@arbitra/core/replay/index.js";
import type { RunEvent, RunState } from "@arbitra/core/runner/events.js";
import { runConfigSchema, type RunConfig } from "@arbitra/schemas/config.js";
import { DEFAULT_AUDITORS, type AuditFinding } from "./auditors.js";
import type { CanonicalIssueSet } from "@arbitra/workflow/nodes/canonical-issues.js";
import { AUDIT_THREE_FINDERS_GRAPH, auditorIdsFor, auditStageState, PRESET_NAMES, VARIANT_SEARCH_NODE_ID, withCritic } from "./graphs.js";
import { apiKeyChecks, type ApiKeyCheck } from "./api-key-check.js";
import { assertNoPreflightErrors, configurationDiagnostics, ENVIRONMENT_VERSIONS_KIND, environmentDiagnostics, graphForConfiguration, PreflightError, type ConfigurationPreflightOptions, type PreflightDiagnostic } from "./preflight.js";
import { DockerTestSandbox } from "./test-sandbox.js";
import { canonicalise, converge, critique, discover, plan, preflight, readStage, verify, type AuditContext, type ConvergenceResult, type Plan } from "./pipeline.js";
import { suggestLeaveOuts } from "./generated-files.js";
import { agentInstructionPaths, defaultGit, SNAPSHOT_FILE_LIMIT, SNAPSHOT_RULES, snapshotRepository, sourceFolderCounts, type RepositorySnapshot } from "./repository.js";
import { isTestPath, modulePartition } from "./discovery-scope.js";
import { assertDiscoveryResumable } from "./model-discovery.js";
import { listRunIds, RunStore, runsDirectoryOf, type ArtifactDescriptor, type StoredRunContext } from "./run-store.js";
import { RunLeases, type RunOwner, type SeenOwner } from "./run-lease.js";
import { ModelAuditPipeline, validateModelAudit, type AuditUnitOptions } from "./model-pipeline.js";
import { captureSnapshotIdentity, INCREMENTAL_CONTRACT_KIND, incrementalReport, incrementalRequestOf, IncrementalSeed, planIncrementalAudit, readIncrementalArtifact, recordAuditStageBuild, SNAPSHOT_IDENTITY_KIND, snapshotChanges, withIncrementalBase, type IncrementalContract, type SnapshotIdentity } from "./incremental-audit.js";
import type { TestSandbox } from "./test-sandbox.js";
import type { HttpClient } from "@arbitra/providers/transport-contract.js";
import type { PlanIR } from "@arbitra/schemas/plan.js";
import { loadActivityTraces } from "@arbitra/persistence/trace.js";
import { indexedTraceEntry, indexedTracePage } from "./trace-browser.js";
import { evaluationMetrics } from "./evaluation-metrics.js";
import { confirmedYield } from "./confirmed-yield.js";
import { FeaturePipeline, validateModelFeature, type FeatureOutcome } from "./feature-pipeline.js";
import { TestingPipeline, validateModelTesting, type TestingOutcome } from "./testing-pipeline.js";
import type { TestingPlanExecutionOutcome } from "./testing-plan-executor.js";
import { testingExecutionSchema } from "@arbitra/schemas/testing.js";
import { requirementsApprovalSchema } from "@arbitra/schemas/feature-execution.js";
import { requirementsDraftSchema } from "@arbitra/schemas/requirements.js";
import { RequirementsCheckpoint } from "./requirements-checkpoint.js";
import { auditProtocolDefaults, FEATURE_PROTOCOL_DEFAULTS, ModelProtocols } from "./model-protocols.js";
import { readRequirementsProposal } from "./requirements-revision.js";
import { GraphCheckpoints, validateGraphCheckpoints, type CheckpointView, type GatePolicyRegistry } from "@arbitra/core/runner/graph-checkpoints.js";
import { checkpointPolicySchema, checkpointResponseSchema, PLAN_QUESTIONS_CHECKPOINT_ID, type CheckpointPolicy } from "@arbitra/schemas/checkpoint-policy.js";
import { PlanQuestionsCheckpoint, type PlanQuestionsCheckpointResource } from "./plan-questions.js";
import { batchResolutionRequestSchema, providerExecutionSchema } from "@arbitra/schemas/provider-execution.js";
import { answerCheckerProfile, checkerProfile, mergerProfile, secondOpinionProfile, type AuditRoles } from "./audit-roles.js";
import { ModelActivities, type ModelActivityOptions } from "./model-activities.js";
import { graphCheckpointStore } from "./graph-checkpoint-store.js";
import { canonicalJson } from "@arbitra/core/config/config-store.js";
import { replayRequestSchema, type FeatureReplayRequest, type ReplayRequest, type TestingReplayRequest } from "@arbitra/schemas/replay.js";
import { featureExecutionSchema } from "@arbitra/schemas/feature-execution.js";
import { ProtocolRegistry } from "@arbitra/protocols/registry.js";
import { bundledProtocolControlPlane } from "@arbitra/protocols/bundled.js";
import { hashProtocolBytes } from "@arbitra/protocols/versioning.js";
import { decideStages, readReplayContract, REPLAY_CONTRACT_KIND, ReplaySeed, replayReport, stageIdentities, type ProtocolPin, type ReplayContract, type StageDecision } from "./replay-contracts.js";

/** An Audit replay's policy. Without `criticEnabled` it keeps the critic of its source run (see `#startAuditReplay`). */
export type AuditReplayOverrides = Omit<ReplayOverrides, "criticEnabled"> & { readonly criticEnabled?: boolean };

/** A replay's new run, with the per-stage reuse decisions for Feature and Testing. */
export interface ReplayResource {
  readonly runId: string;
  readonly sourceRunId: string;
  readonly mode: "audit" | "feature" | "testing";
  readonly state: RunState;
  readonly stages?: readonly StageDecision[];
  readonly execution?: ReplayContract["execution"];
}
import { testingOperatorView, testingVerifiedChangeSet } from "./testing-operator-view.js";
import { WorkflowGraphStore, type WorkflowGraphVersionRecord } from "@arbitra/persistence/workflow-graph-store.js";
import { workflowGraphReferenceSchema, workflowGraphSaveRequestSchema, workflowGraphValidateRequestSchema, type WorkflowGraphAuthorization, type WorkflowGraphReference } from "@arbitra/schemas/workflow-graphs.js";
import { authoredTemplates, boundedRounds, runnerGraphOf, validateAuthoredGraph, type AuthoredGraphValidation } from "./authored-graphs.js";
import type { WorkflowGraph } from "@arbitra/workflow/graph-schema.js";
import { PROJECT_COMMANDS_KIND, projectCommands } from "./project-commands.js";
import { digestArtifact, needsDigest, summariseProgress, timeline, type ArtifactDigest } from "./run-progress.js";
import type { RunProgress } from "@arbitra/schemas/run-progress.js";
import { holdForRun, sleptSpans, withHostSuspends, type RunHost } from "./run-host.js";
import type { KeepAwakeStatus } from "./keep-awake.js";

/** A run's executed graph identity: the saved version it references and the version of what actually ran. */
export interface RunWorkflowGraphIdentity extends WorkflowGraphReference { readonly executedVersion: string }

export interface OrchestratorOptions {
  /** Where runs and saved configurations live. Defaults to `<repository>/.runs`. */
  readonly stateDirectory?: string;
  readonly repository?: string;
  readonly newRunId?: () => string;
  readonly providerOptions?: ModelActivityOptions;
  readonly testSandbox?: TestSandbox;
  /**
   * Additional audit-mode graphs dispatched by preset ID. They cannot replace a shipped
   * preset. Their gate/human nodes use the generic checkpoint behavior below.
   */
  readonly graphs?: Readonly<Record<string, RunnerGraph>>;
  /** Additional deterministic gate policies. Built-in policy IDs cannot be replaced. */
  readonly gatePolicies?: GatePolicyRegistry;
  /** The clock recorded on saved workflow graph versions (ISO-8601). */
  readonly now?: () => string;
  /**
   * The arbitra build this process runs (`arbitraBuild`). Each run records the build it starts on with its environment
   * versions, so a resume on another build that cannot reuse the run's recorded work names the one to resume it with.
   */
  readonly build?: string;
  /**
   * The computer the runs run on (`processHost()` for the CLI and the server): kept awake while any run is live, and its
   * sleeps watched, so a call a sleep cut is sent again and each sleep is recorded in the run. Without it nothing is
   * held or watched.
   */
  readonly host?: RunHost;
  /** The client the pre-run API key check asks providers through. Without it the check asks through fetch, and only
   * when calls would reach real providers (no `providerOptions.client`). */
  readonly keyCheckClient?: HttpClient;
}

/**
 * Follows runs from outside them (`Orchestrator.observe`), as the run helper does. `live` is told each run this process
 * starts or resumes, as it starts; `cancelled` each cancel the owner asks for, before it is made, and answers whether it
 * was waiting to resume that run.
 */
export interface RunObserver {
  live?(runId: string): void;
  cancelled?(runId: string): Promise<boolean>;
}

export interface PreflightReport {
  readonly valid: boolean;
  readonly ready: boolean;
  readonly mode: RunConfig["mode"] | null;
  readonly preset: string | null;
  /** False for a scripted Audit (no model profiles); null when the schema is invalid. */
  readonly modelBacked: boolean | null;
  readonly diagnostics: readonly PreflightDiagnostic[];
  /** Each API key endpoint, as its provider answered before the run: asked only when calls would reach real providers. */
  readonly apiKeys?: readonly ApiKeyCheck[];
}

export type RequirementsCheckpointResource = { readonly artifactId: string; readonly kind: "requirements"; readonly pendingAmbiguityIds: readonly string[]; readonly revisionProposalArtifactId?: string };
export type RunCheckpointResource = RequirementsCheckpointResource | CheckpointView | PlanQuestionsCheckpointResource;

export interface RunResource {
  readonly runId: string;
  readonly state: string;
  readonly resumable: boolean;
  /** The live process that owns the run when it is not this one (run-lease.ts): the run is read here, not resumed. */
  readonly owner?: RunOwner;
  readonly checkpoints: readonly RunCheckpointResource[];
  /** How generic human nodes resolve for this run; absent when the run has no such policy. */
  readonly checkpointMode?: CheckpointPolicy["mode"];
  readonly preservedArtifacts: number;
  readonly workflow?: RunnerGraph;
  /** Present when the run executes a saved operator-authored graph. */
  readonly workflowGraph?: RunWorkflowGraphIdentity;
}

/** One run in the operator's run list: what it is, where it stands, and its gate once it has completed. */
export interface RunListItem {
  readonly runId: string;
  /** Null only when the run's records cannot be read; `problem` then says why. */
  readonly state: string | null;
  /** The reason recorded with the latest state transition, such as why a run failed. */
  readonly reason: string | null;
  readonly mode: RunConfig["mode"] | null;
  readonly workflowId: string | null;
  readonly repository: string | null;
  /** A scripted Audit runs deterministic detectors and makes no model calls. */
  readonly executor: "models" | "scripted" | null;
  /** When the run was created and when it last recorded an event or an artifact (ISO-8601). */
  readonly createdAt: string | null;
  readonly updatedAt: string | null;
  /**
   * Whether this process is executing the run. A running state with `live: false` means the
   * run is being executed elsewhere (such as the CLI) or was interrupted when its process
   * stopped; nothing on disk tells the two apart, so resuming is the operator's call.
   */
  readonly live: boolean;
  readonly replayOf: string | null;
  /** Operator decisions the run is waiting on: pending human checkpoints and requirements approvals. */
  readonly pendingDecisions: number;
  /** The gate the CLI turns into an exit code; null until the run has completed. */
  readonly gate: { readonly status: "passed" | "failed"; readonly reasons: readonly string[] } | null;
  readonly problem: string | null;
  /**
   * How long the run worked, summed from each start or resume to its next stop, as its run page counts it. Null while
   * it works, since the list is not read again each second, and when an event the sum needs has no time.
   */
  readonly elapsedMs?: number | null;
  /** A completed Audit's confirmed issues, counted as `confirmed-yield.ts` counts them; null for every other run. */
  readonly confirmedIssues?: number | null;
}

/** A run's list entry plus the settings it was created with, read from its stored context. */
export interface RunOverview extends RunListItem {
  readonly scope: StoredRunContext["scope"];
  readonly consensusPolicy: StoredRunContext["consensusPolicy"];
  readonly maximumRounds: number;
  readonly criticEnabled: boolean;
  readonly checkpointMode: CheckpointPolicy["mode"] | null;
  readonly workflowGraph: WorkflowGraphReference | null;
  /** The validated configuration of a model-backed run; a scripted Audit stores none. */
  readonly configuration: RunConfig | null;
}

/**
 * The composition root.
 *
 * Both interfaces call this one object: `apps/cli` through `orchestratorCore`, and
 * `apps/server` through `controlPlaneCore`. There is no second orchestration path.
 */
export class Orchestrator {
  readonly repository: string;
  /** Where runs, saved configurations and the settings live (`<repository>/.runs` by default). */
  readonly stateDirectory: string;
  readonly configurations: ConfigStore<RunConfig>;
  /** Operator-authored graphs: content-addressed, immutable per version. */
  readonly workflowGraphs: WorkflowGraphStore;

  readonly #runsDirectory: string;
  readonly #newRunId: () => string;
  readonly #live = new Map<string, RunHandle>();
  readonly #listCache = new Map<string, { readonly stamp: string; readonly item: RunListItem }>();
  readonly #resuming = new Set<string>();
  /** The runs this process owns, against every other process over the same state directory (run-lease.ts). */
  readonly #leases: RunLeases;
  /** Who follows runs from outside them, such as the run helper (run-helper.ts), which resumes the stops a resume helps. */
  readonly #observers = new Set<RunObserver>();
  readonly #providerOptions: ModelActivityOptions;
  readonly #keyCheckClient: HttpClient | undefined;
  readonly #testSandbox: TestSandbox | undefined;
  readonly #graphs: Readonly<Record<string, RunnerGraph>>;
  readonly #gatePolicies: GatePolicyRegistry;
  /** What the progress read takes from each artifact, by run and artifact ID; artifacts never change once written. */
  readonly #digests = new Map<string, ArtifactDigest>();
  readonly #build: string | undefined;
  readonly #host: RunHost | undefined;

  constructor(options: OrchestratorOptions = {}) {
    this.#build = options.build;
    this.repository = resolve(options.repository ?? process.cwd());
    const state = resolve(options.stateDirectory ?? resolve(this.repository, ".runs"));
    this.stateDirectory = state;
    this.#runsDirectory = runsDirectoryOf(state);
    this.#leases = new RunLeases(state);
    this.configurations = new ConfigStore<RunConfig>(resolve(state, "configurations"), runConfigSchema);
    // arbitra-determinism: allow -- wall-clock save time is read only at the composition boundary
    this.workflowGraphs = new WorkflowGraphStore(resolve(state, "workflows"), { now: options.now ?? ((): string => new Date().toISOString()) });
    // arbitra-determinism: allow -- run identity is minted at the composition boundary
    this.#newRunId = options.newRunId ?? ((): string => `run-${randomUUID()}`);
    this.#host = options.host;
    // Every model call of every run reads the host's suspends through the provider options its stages already pass on.
    this.#providerOptions = withHostSuspends(options.providerOptions ?? {}, options.host);
    this.#keyCheckClient = options.keyCheckClient;
    this.#testSandbox = options.testSandbox;
    for (const id of Object.keys(options.graphs ?? {})) {
      if (PRESET_NAMES.includes(id)) throw new Error(`DUPLICATE_WORKFLOW_PRESET:${id}`);
      if (options.graphs?.[id]?.id !== id) throw new Error(`WORKFLOW_PRESET_ID_MISMATCH:${id}`);
    }
    this.#graphs = Object.freeze({ ...options.graphs });
    const builtIn: GatePolicyRegistry = {
      // The same reasons the public quality gate reports, over the artifacts written so far.
      quality_gate: async ({ runId }) => {
        const reasons = await this.#qualityReasons(runId, false);
        return { passed: reasons.length === 0, reasons };
      },
    };
    for (const id of Object.keys(options.gatePolicies ?? {})) if (Object.hasOwn(builtIn, id)) throw new Error(`DUPLICATE_GATE_POLICY:${id}`);
    this.#gatePolicies = Object.freeze({ ...options.gatePolicies, ...builtIn });
  }

  validate(value: unknown): { readonly valid: boolean; readonly errors?: readonly string[] } {
    const parsed = runConfigSchema.safeParse(value);
    return parsed.success ? { valid: true } : { valid: false, errors: parsed.error.issues.map(({ path, message }) => `${path.join(".") || "$"}: ${message}`) };
  }

  /**
   * A pre-flight cost estimate. Scripted auditors make no provider calls, so the estimate
   * reports zero spend and says why, rather than inventing a number.
   *
   * `read` lists every file the scope would read without its leave-outs, with its lines, whether it is a test and
   * whether the scope leaves it out, so New run can count a folder, the tests or a generated file in or out without
   * reading the project again. When the scope without its leave-outs is more than a run reads, only the files read
   * are listed and `complete` is false. `agentInstructions` names the project's instructions for coding agents, and
   * whether the scope sends them to the finders.
   */
  async estimate(config: RunConfig, repository = this.repository): Promise<unknown> {
    const validated = this.configurations.validate(config);
    const { graph } = await this.#assertRunnable(validated);
    const snapshot = await snapshotRepository(resolve(repository), SNAPSHOT_FILE_LIMIT, { scope: validated.scope, ...testingSnapshotOptions(validated) });
    const { exclude, ...unexcluded } = validated.scope;
    const whole = exclude === undefined || exclude.length === 0 ? snapshot
      : await snapshotRepository(resolve(repository), SNAPSHOT_FILE_LIMIT, { scope: unexcluded, ...testingSnapshotOptions(validated) }).catch(() => null);
    const listed = whole ?? snapshot;
    const read = new Set(snapshot.files.map(({ path }) => path));
    return Object.freeze({
      estimate: Object.freeze({
        files: snapshot.files.length,
        lines: snapshot.files.reduce((total, file) => total + file.lines.length, 0),
        nodes: graph.nodes.length,
        auditors: auditorIdsFor(graph).length,
        // The variant search is a step of its own when it is on; what it costs is not measured yet.
        variantSearch: graph.nodes.some(({ id }) => id === VARIANT_SEARCH_NODE_ID),
        providerCalls: Object.keys(validated.models).length > 0 ? null : 0,
        costUsd: Object.keys(validated.models).length > 0 ? null : 0,
        currency: null,
        basis: Object.keys(validated.models).length > 0 ? "configured_models_cost_unknown_without_pricing_and_outputs" : "scripted_auditors_make_no_provider_calls",
      }),
      // How the files were chosen: by Git's listing, in a folder of no Git project (`none`), or without asking Git (`off`).
      listing: snapshot.listing ?? "listed",
      read: Object.freeze({ complete: whole !== null, files: Object.freeze(listed.files.map((file) => Object.freeze({ path: file.path, lines: file.lines.length, test: isTestPath(file.path), leftOut: !read.has(file.path) }))) }),
      // Over the files before the leave-outs too, so a suggestion already taken stays listed as taken.
      suggestedLeaveOut: await suggestLeaveOuts(listed),
      // The project's instructions for coding agents, found whether or not the scope sends them, so New run can say which.
      agentInstructions: Object.freeze({ sent: snapshot.instructions !== undefined,
        paths: snapshot.instructions?.map(({ path }) => path) ?? await agentInstructionPaths(resolve(repository), validated.scope).catch(() => []) }),
      gate: "clear",
    });
  }

  /** The source files each folder at the top of the scope holds, before its leave-outs: for a scope more than a run reads. */
  async sourceFolders(config: RunConfig, repository = this.repository): Promise<unknown> {
    return sourceFolderCounts(resolve(repository), this.configurations.validate(config).scope);
  }

  /**
   * Everything checkable before a run exists: schema, roles, capabilities, effort,
   * write authority, credentials (presence only) and local sandbox prerequisites.
   * `valid` covers the configuration; `ready` additionally covers the environment.
   */
  async preflight(value: unknown): Promise<PreflightReport> {
    let config: RunConfig;
    try { config = this.configurations.validate(value); }
    catch (failure) {
      return Object.freeze({ valid: false, ready: false, mode: null, preset: null, modelBacked: null, diagnostics: Object.freeze(schemaDiagnostics(failure)) });
    }
    const saved = await this.#savedGraph(config);
    const configuration = [...saved.diagnostics, ...configurationDiagnostics(config, this.#preflightOptions(config, saved.graph))];
    // Whether each API key is taken and its models known, asked of the provider without a generation.
    const keys = this.#keyCheckClient === undefined && this.#providerOptions.client !== undefined ? null
      : await apiKeyChecks(config, { credential: this.#environmentOptions().credential, ...(this.#keyCheckClient === undefined ? {} : { client: this.#keyCheckClient }) });
    const environment = [...await environmentDiagnostics(config, this.#environmentOptions()), ...keys?.diagnostics ?? []];
    const valid = !configuration.some(({ severity }) => severity === "error");
    const preset = presetOf(config) ?? (valid ? (saved.graph ?? graphForConfiguration(config, this.#graphs)).id : null);
    return Object.freeze({ valid, ready: valid && !environment.some(({ severity }) => severity === "error"), mode: config.mode, preset,
      modelBacked: config.mode !== "audit" || Object.keys(config.models).length > 0, diagnostics: Object.freeze([...configuration, ...environment]), ...(keys === null ? {} : { apiKeys: keys.checks }) });
  }

  #preflightOptions(config: RunConfig, savedGraph?: RunnerGraph): ConfigurationPreflightOptions {
    return { graphs: this.#graphs, ...(savedGraph === undefined ? {} : { savedGraph }), checkpoints: (graph) => validateGraphCheckpoints(graph, checkpointPolicyOf(config), this.#gatePolicies) };
  }

  #environmentOptions() {
    return { credential: this.#providerOptions.credential ?? ((name: string) => process.env[name]), sandbox: this.#testSandbox ?? new DockerTestSandbox(), liveDispatch: this.#providerOptions.client === undefined,
      ...(this.#providerOptions.cli === undefined ? {} : { cli: this.#providerOptions.cli }) };
  }

  /**
   * Start a run and return as soon as it is created; it continues in the background. `checked` is the selection a check
   * showed before Start: a project whose files are no longer that selection is refused, so nothing unseen is sent.
   */
  async start(config: RunConfig, repository = this.repository, checked?: CheckedSelection): Promise<RunResource> {
    const validated = this.configurations.validate(config);
    const { graph, authored } = await this.#assertRunnable(validated);
    // Fail before a run, snapshot or provider call exists rather than at first dispatch.
    const cliVersions = new Map<string, string | null>();
    const environment = await environmentDiagnostics(validated, { ...this.#environmentOptions(), includeWarnings: false, cliVersions });
    if (environment.some(({ severity }) => severity === "error")) throw new PreflightError(environment);
    const incremental = incrementalRequestOf(validated);
    const base = incremental === undefined ? undefined : await this.#incrementalBase(incremental.baseRunId);
    const runId = this.#newRunId();
    const store = new RunStore(this.#runsDirectory, runId);
    const selectedRepository = resolve(repository);
    const snapshot = await snapshotRepository(selectedRepository, SNAPSHOT_FILE_LIMIT, { scope: validated.scope, ...testingSnapshotOptions(validated) });
    if (checked !== undefined) assertSelection(snapshot, checked);
    const modelConfiguration = Object.keys(validated.models).length > 0 ? validated : undefined;
    const checkpointPolicy = checkpointPolicyOf(validated);
    // A saved graph's identity is fixed in the run context, and its loop's explicit
    // maximum caps the consensus rounds the configuration allows.
    const storedContext: StoredRunContext = Object.freeze({ repository: selectedRepository, repositoryDigest: snapshotDigest(snapshot), snapshotRules: SNAPSHOT_RULES, scope: validated.scope, consensusPolicy: validated.consensusPolicy,
      maximumRounds: authored === undefined ? validated.maxConsensusRounds : boundedRounds(graph, validated.maxConsensusRounds), criticEnabled: graph.nodes.some(({ id }) => id === "critic"),
      ...(modelConfiguration === undefined ? {} : { modelConfiguration }), ...(checkpointPolicy === undefined ? {} : { checkpointPolicy }), ...(authored === undefined ? {} : { workflowGraph: authored }) });
    // Every run records its files' hashes: an Audit's discovery units are decided against them, and a refused resume names the files that changed.
    const identity = await captureSnapshotIdentity(snapshot, storedContext.repositoryDigest, defaultGit);
    // Reuse is decided against the base before the run exists; the run then only reads it.
    const contract = base === undefined || modelConfiguration?.mode !== "audit" ? undefined : await planIncrementalAudit({
      base: base.store, baseState: base.state, baseContext: base.context, repository: selectedRepository, config: modelConfiguration, criticEnabled: storedContext.criticEnabled, snapshot, identity, git: defaultGit,
      // Reuse is bound to the executed graph: a saved graph reuses only from a base that ran the same graph.
      graph: { reference: authored ?? null, version: WorkflowGraphStore.versionOf(graph) }, baseGraph: await this.#executedGraphIdentity(base.store, base.context),
      targetPin: (id) => registryProtocolPin(modelConfiguration.protocols, id, auditProtocolDefaults(modelConfiguration)),
      // A protocol the base never pinned produced no base output, so assuming the new pin cannot enable reuse.
      basePin: async (id) => await storedProtocolPin(base.store, id) ?? registryProtocolPin(modelConfiguration.protocols, id, auditProtocolDefaults(modelConfiguration)),
    });
    if (runId === contract?.baseRunId) throw new Error("INCREMENTAL_MUST_CREATE_NEW_RUN");
    this.#claimNew(runId);
    try {
      await store.saveContext(storedContext);
      if (validated.mode === "audit") await recordAuditStageBuild(store);
      await store.publish(SNAPSHOT_IDENTITY_KIND, identity);
      if (contract !== undefined) await store.publish(INCREMENTAL_CONTRACT_KIND, contract);
      await this.#recordVersions(store, cliVersions);
      // Plans name the project's own test and check commands; they are read once, with the snapshot.
      if (modelConfiguration !== undefined && (validated.mode === "audit" || validated.mode === "feature")) await store.publish(PROJECT_COMMANDS_KIND, { commands: await projectCommands(snapshot) });
      const units: AuditUnitOptions | undefined = modelConfiguration?.mode !== "audit" ? undefined : { identity, ...(contract === undefined || base === undefined ? {} : { seed: new IncrementalSeed(base.store, store, contract) }) };
      const context: AuditContext = Object.freeze({
        snapshot,
        store,
        auditors: auditorsFor(graph, modelConfiguration),
        auditorKind: modelConfiguration === undefined ? "scripted_auditors" : "model_auditors",
        policy: Object.freeze({ name: storedContext.consensusPolicy, quorum: 2, minimumIndependentGroupsForHighRisk: 2 }),
        maximumRounds: storedContext.maximumRounds,
        criticEnabled: storedContext.criticEnabled,
        variantSearchEnabled: graph.nodes.some(({ id }) => id === VARIANT_SEARCH_NODE_ID),
      });
      const { runner, close } = this.#runner(store, context, undefined, modelConfiguration, checkpointPolicy, undefined, units);
      const handle = runner.start(graph, { runId });
      this.#track(store, handle, close);
      return Object.freeze({ runId, state: handle.state, resumable: true, checkpoints: Object.freeze([]), preservedArtifacts: 0 });
    } finally { this.#unclaim(runId); }
  }

  /** The graph a base run executed, or null when its stored definition is unavailable. */
  async #executedGraphIdentity(store: RunStore, context: StoredRunContext): Promise<{ readonly reference: WorkflowGraphReference | null; readonly version: string } | null> {
    try { return { reference: context.workflowGraph ?? null, version: WorkflowGraphStore.versionOf((await store.definitions().load(store.runId)).graph) }; }
    catch { return null; }
  }

  /**
   * The base of an incremental Audit. A request that cannot mean an incremental Audit fails
   * before a run exists; a base that is merely not reusable (still running here, rewritten
   * history, missing identities) is recorded and the run falls back to fresh work.
   */
  async #incrementalBase(baseRunId: string): Promise<{ readonly store: RunStore; readonly context: StoredRunContext; readonly state: string }> {
    const store = new RunStore(this.#runsDirectory, baseRunId);
    let context: StoredRunContext;
    try { context = await store.loadContext(); }
    catch (error) {
      if (error instanceof Error && error.message === `RUN_CONTEXT_ABSENT:${baseRunId}`) throw Object.assign(new Error(`INCREMENTAL_BASE_ABSENT:${baseRunId}`), { statusCode: 404 });
      throw error;
    }
    const mode = context.modelConfiguration === undefined ? "scripted_audit" : context.modelConfiguration.mode;
    if (mode !== "audit") throw Object.assign(new Error(`INCREMENTAL_BASE_MODE_MISMATCH:${mode}`), { statusCode: 409 });
    const state = this.#isLive(baseRunId) || this.#leases.holder(baseRunId) !== null ? "RUNNING" : (await this.status(baseRunId)).state;
    return { store, context, state };
  }

  /**
   * Start a new Audit of a run's project as it is now, with the run's own settings and the run as its incremental base,
   * so it reuses the discovery the run finished: the way on for a run that stopped and whose files changed since.
   */
  async startIncremental(baseRunId: string): Promise<RunResource> {
    const { context } = await this.#incrementalBase(baseRunId);
    if (context.modelConfiguration === undefined) throw Object.assign(new Error("INCREMENTAL_BASE_MODE_MISMATCH:scripted_audit"), { statusCode: 409 });
    return this.start(withIncrementalBase(context.modelConfiguration, { baseRunId }), context.repository);
  }

  /** Start a run and wait for it to finish. The CLI path; the UI uses `start`. */
  async run(config: RunConfig): Promise<{ readonly runId: string; readonly state: RunState; readonly summary: unknown }> {
    const resource = await this.start(config);
    const handle = this.#live.get(resource.runId);
    if (handle === undefined) throw new Error(`RUN_HANDLE_ABSENT:${resource.runId}`);
    const state = await handle.result;
    return Object.freeze({ runId: resource.runId, state, summary: await this.summary(resource.runId) });
  }

  async wait(runId: string): Promise<RunResource> {
    const live = this.#live.get(runId);
    if (live !== undefined) await live.result;
    return this.status(runId);
  }

  /**
   * Create a new run from a saved one and wait for it. Each mode has its own replay
   * contract (see `startReplay`); the source run is only read.
   */
  async replay(sourceRunId: string, request: AuditReplayOverrides | ReplayRequest): Promise<{ readonly runId: string; readonly state: RunState }> {
    const started = await this.startReplay(sourceRunId, request);
    const handle = this.#live.get(started.runId);
    return Object.freeze({ runId: started.runId, state: handle === undefined ? (await this.status(started.runId)).state as RunState : await handle.result });
  }

  /**
   * Start a replay and return once the new run exists. Audit reuses round-zero discovery
   * under new consensus policy. Feature and Testing reuse each saved stage only while its
   * recorded identity (source, scope, requirements, models, protocols, harness,
   * authorization and verification) still matches; everything else is regenerated and
   * charged to the new run. Replay never resumes the source: that is `resume`.
   */
  async startReplay(sourceRunId: string, value: unknown): Promise<ReplayResource> {
    const request = parseReplayRequest(value);
    this.#claim(sourceRunId, () => Object.assign(new Error(`REPLAY_SOURCE_RUNNING:${sourceRunId}`), { statusCode: 409 }));
    try {
      await this.status(sourceRunId);
      const source = new RunStore(this.#runsDirectory, sourceRunId);
      const original = await source.loadContext();
      const sourceMode = original.modelConfiguration?.mode ?? "audit";
      if (request.mode === "audit") {
        if (sourceMode === "feature") throw Object.assign(new Error("FEATURE_AUDIT_REPLAY_NOT_SUPPORTED"), { statusCode: 409 });
        if (sourceMode === "testing") throw Object.assign(new Error("TESTING_AUDIT_REPLAY_NOT_SUPPORTED"), { statusCode: 409 });
        const { consensusPolicy, maximumRounds, criticEnabled, configuration, repository } = request;
        return await this.#startAuditReplay(sourceRunId, source, original, { consensusPolicy, maximumRounds, ...(criticEnabled === undefined ? {} : { criticEnabled }) },
          { ...(configuration === undefined ? {} : { configuration }), ...(repository === undefined ? {} : { repository }) });
      }
      if (request.mode !== sourceMode) throw Object.assign(new Error(`REPLAY_MODE_MISMATCH:${sourceMode}:${request.mode}`), { statusCode: 409 });
      return await this.#startModelReplay(sourceRunId, source, original, request);
    } finally { this.#unclaim(sourceRunId); }
  }

  async #startModelReplay(sourceRunId: string, source: RunStore, original: StoredRunContext, request: FeatureReplayRequest | TestingReplayRequest): Promise<ReplayResource> {
    const sourceConfig = original.modelConfiguration;
    if (sourceConfig === undefined) throw new Error("REPLAY_SOURCE_CONFIGURATION_ABSENT");
    let config = this.configurations.validate(request.configuration ?? sourceConfig);
    if (config.mode !== request.mode) throw Object.assign(new Error(`REPLAY_CONFIGURATION_MODE_MISMATCH:${config.mode}`), { statusCode: 400 });
    let execution: ReplayContract["execution"] = { mode: "none" };
    if (request.mode === "testing") {
      config = testingReplayConfiguration(config, request.execution);
      execution = request.execution.mode === "plan" ? { mode: "plan" } : { mode: "execute", authority: "replay_request", authorizationDigest: createHash("sha256").update(canonicalJson(request.execution.authorization)).digest("hex") };
    }
    const { graph } = await this.#assertRunnable(config);
    // Regenerated stages dispatch models and may run checks: same environment gate as `start`.
    const cliVersions = new Map<string, string | null>();
    const environment = await environmentDiagnostics(config, { ...this.#environmentOptions(), includeWarnings: false, cliVersions });
    if (environment.some(({ severity }) => severity === "error")) throw new PreflightError(environment);
    const checkpointPolicy = checkpointPolicyOf(config);
    const snapshot = await snapshotRepository(original.repository, SNAPSHOT_FILE_LIMIT, { scope: config.scope, ...testingSnapshotOptions(config) });
    const repositoryDigest = snapshotDigest(snapshot);
    const mode = request.mode;
    const protocolDefaults = mode === "feature" ? FEATURE_PROTOCOL_DEFAULTS : {};
    const targetPins = new Map<string, ProtocolPin>();
    const target = await stageIdentities(mode, config, { repositoryDigest, scope: config.scope, protocol: async (id) => {
      const pin = await registryProtocolPin(config.protocols, id, protocolDefaults); targetPins.set(id, pin); return pin;
    } });
    const sourceIdentities = await stageIdentities(mode, sourceConfig, { repositoryDigest: original.repositoryDigest, scope: original.scope,
      protocol: (id) => storedProtocolPin(source, id), unpinned: async (id) => targetPins.get(id) ?? registryProtocolPin(config.protocols, id, protocolDefaults) });
    const stages = decideStages(mode, sourceIdentities, target);
    const requirements: ReplayContract["requirements"] = request.mode === "feature" && request.requirements?.decision === "reuse_approved"
      ? { decision: "reuse_approved", artifactId: request.requirements.artifactId } : { decision: "reapprove" };
    const approved = requirements.decision === "reuse_approved" ? await approvedRequirements(source, sourceConfig, config, snapshot, stages, requirements.artifactId) : undefined;

    const runId = this.#newRunId();
    if (runId === sourceRunId) throw new Error("REPLAY_MUST_CREATE_NEW_RUN");
    const store = new RunStore(this.#runsDirectory, runId);
    this.#claimNew(runId);
    try {
      await store.saveContext({ repository: original.repository, repositoryDigest, snapshotRules: SNAPSHOT_RULES, scope: config.scope, replaySourceRunId: sourceRunId, consensusPolicy: config.consensusPolicy,
        maximumRounds: config.maxConsensusRounds, criticEnabled: graph.nodes.some(({ id }) => id === "critic"), modelConfiguration: config, ...(checkpointPolicy === undefined ? {} : { checkpointPolicy }) });
      await store.publish(SNAPSHOT_IDENTITY_KIND, await captureSnapshotIdentity(snapshot, repositoryDigest, defaultGit));
      await this.#recordVersions(store, cliVersions);
      // Pin the exact protocol bytes the decisions were made against into the new run.
      const protocols = new ModelProtocols(store, config.protocols, undefined, protocolDefaults);
      for (const [id, pin] of targetPins) {
        const pinned = await protocols.resolve(id);
        if (pinned.protocolVersion !== pin.protocolVersion || pinned.protocolHash !== pin.protocolHash) throw new Error(`REPLAY_PROTOCOL_PIN_CHANGED:${id}`);
      }
      const contract: ReplayContract = Object.freeze({ schemaVersion: 1, sourceRunId, mode, sourceRepositoryDigest: original.repositoryDigest, repositoryDigest, stages, execution, requirements });
      await store.publish(REPLAY_CONTRACT_KIND, contract);
      if (approved !== undefined) await approved.copyTo(store);
      const seed = new ReplaySeed(source, store, contract);
      const context: AuditContext = Object.freeze({ snapshot, store, auditors: [], auditorKind: "model_auditors", policy: Object.freeze({ name: config.consensusPolicy, quorum: 2, minimumIndependentGroupsForHighRisk: 2 }), maximumRounds: config.maxConsensusRounds, criticEnabled: false });
      const { runner, close } = this.#runner(store, context, undefined, config, checkpointPolicy, seed);
      const handle = runner.start(graph, { runId });
      this.#track(store, handle, close);
      return Object.freeze({ runId, sourceRunId, mode, state: handle.state, stages, execution });
    } finally { this.#unclaim(runId); }
  }

  async #startAuditReplay(sourceRunId: string, source: RunStore, sourceContext: StoredRunContext, requested: AuditReplayOverrides, changes: { readonly configuration?: RunConfig; readonly repository?: string } = {}): Promise<ReplayResource> {
    const repository = changes.repository === undefined ? sourceContext.repository : resolve(changes.repository);
    const snapshot = await snapshotRepository(repository, SNAPSHOT_FILE_LIMIT, { scope: sourceContext.scope, rules: sourceContext.snapshotRules ?? 1 });
    if (snapshotDigest(snapshot) !== sourceContext.repositoryDigest) throw await repositoryChanged(source, snapshot, "A replay reads the files its source read: put them back as they were, or pass a checkout that holds them as the repository.");
    const definition = await source.definitions().load(sourceRunId);
    const original: StoredRunContext = { ...sourceContext, repository, ...(changes.configuration === undefined ? {} : { modelConfiguration: await this.#replayConfiguration(sourceContext, definition.graph, changes.configuration) }) };
    // The plan critic is a switch, off by default since October 25, 2026. A replay that does not set it follows the
    // replacement configuration's `workflow.critic`, else its source run, which had the critic or not.
    const switched = changes.configuration?.workflow["critic"];
    const overrides: ReplayOverrides = { ...requested, criticEnabled: requested.criticEnabled ?? (typeof switched === "boolean" ? switched : sourceContext.criticEnabled) };
    const replayGraph = withCritic(definition.graph, overrides.criticEnabled);
    if (original.workflowGraph !== undefined) {
      // A replay of a saved graph executes that exact version; it cannot edit it.
      await this.#verifyExecutedGraph(original.workflowGraph, definition.graph);
      if (replayGraph !== definition.graph) throw Object.assign(new Error("REPLAY_SAVED_GRAPH_IMMUTABLE:criticEnabled"), { statusCode: 409 });
    }
    validateGraphCheckpoints(replayGraph, original.checkpointPolicy, this.#gatePolicies);
    if (original.modelConfiguration !== undefined) validateModelAudit(original.modelConfiguration, auditorIdsFor(replayGraph), overrides.criticEnabled, replayGraph.nodes.some(({ id }) => id === VARIANT_SEARCH_NODE_ID));
    const auditors = auditorsFor(definition.graph, original.modelConfiguration);
    const findings = Object.fromEntries(await Promise.all(auditors.map(async ({ auditorId }) => [auditorId, await readStage<readonly AuditFinding[]>(source, `findings-${auditorId}`)] as const)));
    const runId = this.#newRunId();
    if (runId === sourceRunId) throw new Error("REPLAY_MUST_CREATE_NEW_RUN");
    const store = new RunStore(this.#runsDirectory, runId);
    this.#claimNew(runId);
    try {
      await store.saveContext({ ...original, replaySourceRunId: sourceRunId, consensusPolicy: overrides.consensusPolicy, maximumRounds: overrides.maximumRounds, criticEnabled: overrides.criticEnabled });
      await recordAuditStageBuild(store);
      await store.publish(SNAPSHOT_IDENTITY_KIND, await captureSnapshotIdentity(snapshot, sourceContext.repositoryDigest, defaultGit));
      await this.#recordVersions(store, new Map());
      await store.publish("replay-source", { sourceRunId, overrides, ...(changes.configuration === undefined ? {} : { configurationReplaced: true }), ...(changes.repository === undefined ? {} : { repository }), reusedArtifacts: (await source.listArtifacts()).filter(({ kind }) => auditors.some(({ auditorId }) => kind === `findings-${auditorId}`)).map(({ artifactId, ref }) => ({ artifactId, hash: ref.hash })) });
      if (original.modelConfiguration !== undefined) {
        for (const artifact of (await source.listArtifacts()).filter(({ kind }) => kind.startsWith("model-protocol-"))) {
          await store.publish(artifact.kind, JSON.parse((await source.readArtifact(artifact.artifactId)).content));
        }
        for (const { auditorId } of auditors) await store.publish(`discovery-validation-${auditorId}`, await readStage(source, `discovery-validation-${auditorId}`), auditorId);
        // A replay plans with the commands its source read, so the two plans differ only by what the replay changed.
        const commands = (await source.listArtifacts()).findLast(({ kind }) => kind === PROJECT_COMMANDS_KIND);
        if (commands !== undefined) await store.publish(PROJECT_COMMANDS_KIND, JSON.parse((await source.readArtifact(commands.artifactId)).content));
      }
      const context: AuditContext = Object.freeze({ snapshot, store, auditors, auditorKind: original.modelConfiguration === undefined ? "scripted_auditors" : "model_auditors", policy: Object.freeze({ name: overrides.consensusPolicy, quorum: 2, minimumIndependentGroupsForHighRisk: 2 }), maximumRounds: overrides.maximumRounds, criticEnabled: overrides.criticEnabled,
        variantSearchEnabled: replayGraph.nodes.some(({ id }) => id === VARIANT_SEARCH_NODE_ID) });
      const { runner, close } = this.#runner(store, context, findings, original.modelConfiguration, original.checkpointPolicy);
      const handle = runner.start(replayGraph, { ...definition.config, runId });
      this.#track(store, handle, close);
      return Object.freeze({ runId, sourceRunId, mode: "audit" as const, state: handle.state });
    } finally { this.#unclaim(runId); }
  }

  /**
   * The configuration an Audit replay runs its later stages with. Discovery is reused, so whatever produced it stays
   * as the source had it: mode, scope, preset and each auditor's profile. The new configuration must also pass the
   * checks a new run's does, with its CLIs and endpoints ready, since the replay dispatches it.
   */
  async #replayConfiguration(source: StoredRunContext, graph: RunnerGraph, value: RunConfig): Promise<RunConfig> {
    const previous = source.modelConfiguration;
    if (previous === undefined) throw Object.assign(new Error("REPLAY_CONFIGURATION_REQUIRES_MODEL_AUDIT"), { statusCode: 409 });
    const config = this.configurations.validate(value);
    const changed = (name: string, before: unknown, after: unknown) => {
      if (canonicalJson(before ?? null) !== canonicalJson(after ?? null)) throw Object.assign(new Error(`REPLAY_CONFIGURATION_CHANGES_DISCOVERY:${name}`), { statusCode: 409 });
    };
    changed("mode", previous.mode, config.mode);
    changed("scope", previous.scope, config.scope);
    changed("workflow.preset", presetOf(previous), presetOf(config));
    for (const auditorId of auditorIdsFor(graph)) changed(`models.${auditorId}`, previous.models[auditorId], config.models[auditorId]);
    const environment = await environmentDiagnostics(config, { ...this.#environmentOptions(), includeWarnings: false });
    if (environment.some(({ severity }) => severity === "error")) throw new PreflightError(environment);
    return config;
  }

  /** The inspectable reuse/regeneration provenance of a Feature or Testing replay run. */
  async replayReport(runId: string) {
    return replayReport(new RunStore(this.#runsDirectory, runId));
  }

  async diff(runA: string, runB: string) {
    const comparable = async (runId: string): Promise<ComparableRun> => {
      await this.status(runId);
      const store = new RunStore(this.#runsDirectory, runId);
      const issues = await readStage<CanonicalIssueSet>(store, "canonical-issues");
      return { runId, issues: issues.issues.map((issue) => ({ id: issue.candidateId, status: issue.disposition, severity: issue.severity, verification: issue.verificationOutcome })), metrics: { ...issues.summary } };
    };
    const [a, b] = await Promise.all([comparable(runA), comparable(runB)]);
    return diffRuns(a, b);
  }

  /**
   * Resumes a run; `maximumTokens` raises a model run's token limit first (a run paused on its budget goes on), and
   * `leaveOut` names finders the run goes on without (one whose provider's allowance is out for days), and
   * `skipBelowPlanScope` stops putting issues below the plan's minimum severity to the verifier.
   */
  /**
   * Frees a run another computer left owned, once a person has confirmed that its arbitra has stopped (`RunLeases.free`).
   * Nothing is resumed: the run is only resumable here again.
   */
  async takeOver(runId: string, seen: SeenOwner): Promise<RunResource> {
    await this.#requireRun(runId);
    this.#leases.free(runId, seen);
    return this.status(runId);
  }

  async resume(runId: string, options: ResumeOptions = {}): Promise<RunResource> {
    this.#claim(runId, () => new Error(`RUN_ALREADY_LIVE:${runId}`));
    try { return await this.#resume(runId, options); }
    finally { this.#unclaim(runId); }
  }

  async #resume(runId: string, { by, maximumTokens, leaveOut, skipBelowPlanScope, reassign, addFallbacks, maximumCostUsd }: ResumeOptions): Promise<RunResource> {
    const previous = await this.status(runId);
    if (!previous.resumable) throw new Error(`RUN_NOT_RESUMABLE:${runId}`);
    const store = new RunStore(this.#runsDirectory, runId);
    // The options change the context in memory only; it is saved once every check below has passed, so a refused resume
    // leaves the run's limits and roles as they were (review, December 12, 2026).
    const loaded = await store.loadContext();
    const raised = maximumTokens === undefined ? loaded : raisedTokenLimit(loaded, maximumTokens);
    const narrowed = skipBelowPlanScope === true ? skippedBelowPlanScope(raised) : raised;
    const finders = auditorIdsFor((await store.definitions().load(runId)).graph);
    const kept = leaveOut === undefined ? narrowed : finderLeftOut(narrowed, finders, leaveOut);
    const reassigned = reassign === undefined ? kept : await reassignedRoles(store, kept, finders, reassign);
    const routed = addFallbacks === undefined ? reassigned : withAddedFallbacks(reassigned, addFallbacks);
    const storedContext = maximumCostUsd === undefined ? routed : raisedCostCaps(routed, maximumCostUsd);
    const snapshot = await snapshotRepository(storedContext.repository, SNAPSHOT_FILE_LIMIT, { scope: storedContext.scope, rules: storedContext.snapshotRules ?? 1, ...testingSnapshotOptions(storedContext.modelConfiguration) });
    if (snapshotDigest(snapshot) !== storedContext.repositoryDigest) {
      // A model Audit's finished discovery is not lost with it: a new run of the project as it is now reuses it.
      throw await repositoryChanged(store, snapshot, storedContext.modelConfiguration?.mode === "audit" && storedContext.replaySourceRunId === undefined
        ? `Put them back as they were to resume it, or start an incremental audit of the project as it is now with this run as its base and its settings (start-incremental ${runId}), which reuses the discovery it finished.`
        : "Put them back as they were to resume it, or start a new run of the project as it is now.");
    }
    if (storedContext.modelConfiguration !== undefined) await this.#recordEnvironmentChange(store, storedContext.modelConfiguration);
    const definition = await store.definitions().load(runId);
    // A saved graph resumes as the exact version the run started with, never a later one.
    if (storedContext.workflowGraph !== undefined) await this.#verifyExecutedGraph(storedContext.workflowGraph, definition.graph);
    // The stored definition and stored policy are authoritative; a later configuration
    // edit cannot turn an unresolved checkpoint into an approval.
    validateGraphCheckpoints(definition.graph, storedContext.checkpointPolicy, this.#gatePolicies);
    const context: AuditContext = Object.freeze({
      snapshot, store, auditors: auditorsFor(definition.graph, storedContext.modelConfiguration),
      auditorKind: storedContext.modelConfiguration === undefined ? "scripted_auditors" : "model_auditors",
      policy: Object.freeze({ name: storedContext.consensusPolicy, quorum: 2, minimumIndependentGroupsForHighRisk: 2 }),
      maximumRounds: storedContext.maximumRounds, criticEnabled: storedContext.criticEnabled,
      variantSearchEnabled: definition.graph.nodes.some(({ id }) => id === VARIANT_SEARCH_NODE_ID),
      ...(storedContext.leftOutFinders === undefined ? {} : { leftOut: storedContext.leftOutFinders }),
    });
    const sourceStore = storedContext.replaySourceRunId === undefined ? undefined : new RunStore(this.#runsDirectory, storedContext.replaySourceRunId);
    const modelReplay = sourceStore !== undefined && (storedContext.modelConfiguration?.mode === "feature" || storedContext.modelConfiguration?.mode === "testing");
    const reused = sourceStore === undefined || modelReplay ? undefined : Object.fromEntries(await Promise.all(context.auditors.map(async ({ auditorId }) => [auditorId, await readStage<readonly AuditFinding[]>(sourceStore, `findings-${auditorId}`)] as const)));
    // Resuming a replay run continues that run under the contract it was created with; it
    // never re-decides reuse from the current configuration.
    const seed = modelReplay && sourceStore !== undefined ? new ReplaySeed(sourceStore, store, await resumableReplayContract(store, storedContext)) : undefined;
    // A discovery left unfinished under an earlier production-audit is refused here, before the run starts again.
    if (storedContext.modelConfiguration?.mode === "audit" && reused === undefined) await assertDiscoveryResumable(store, context.auditors.map(({ auditorId }) => auditorId));
    const units = storedContext.modelConfiguration?.mode === "audit" && reused === undefined ? await this.#resumeUnits(store, snapshot, storedContext.repositoryDigest) : undefined;
    // The runner is built from the changed configuration before it is saved: a route it cannot build (a mistyped
    // transport) refuses the resume with the run's configuration as it was.
    const { runner, close } = this.#runner(store, context, reused, storedContext.modelConfiguration, storedContext.checkpointPolicy, seed, units);
    if (storedContext !== loaded) {
      try {
        await store.replaceContext(storedContext);
        await recordResumeChanges(store, by ?? "unnamed", loaded, storedContext);
      } catch (error) { await close().catch(() => undefined); throw error; }
    }
    const handle = runner.resume(runId);
    this.#track(store, handle, close);
    return Object.freeze({ runId, state: handle.state, resumable: true, checkpoints: Object.freeze([]), preservedArtifacts: (await store.listArtifacts()).length });
  }

  /**
   * The versions a run starts on: arbitra's build and each subscription CLI's. A resume on another build whose recorded
   * model work it would ask for differently names the build from here (`ModelActivityInputChangedError`).
   */
  async #recordVersions(store: RunStore, cli: ReadonlyMap<string, string | null>): Promise<void> {
    if (cli.size > 0 || this.#build !== undefined) await store.publish(ENVIRONMENT_VERSIONS_KIND, { ...(this.#build === undefined ? {} : { arbitra: this.#build }), cli: Object.fromEntries(cli) });
  }

  /**
   * A subscription CLI can update itself while a run is paused (a usage-limit pause lasts hours), and the stages after
   * the resume then run on the new version. The resume goes on; the change is recorded beside the start's versions so
   * the plan can say so.
   */
  async #recordEnvironmentChange(store: RunStore, config: RunConfig): Promise<void> {
    const recorded = (await store.listArtifacts()).findLast(({ kind }) => kind === ENVIRONMENT_VERSIONS_KIND);
    if (recorded === undefined) return;
    const before = (JSON.parse((await store.readArtifact(recorded.artifactId)).content) as { readonly cli: Readonly<Record<string, string | null>> }).cli;
    const now = new Map<string, string | null>();
    try { await environmentDiagnostics(config, { ...this.#environmentOptions(), includeWarnings: false, cliVersions: now }); } catch { return; }
    const changed = Object.fromEntries([...now].filter(([id, version]) => Object.hasOwn(before, id) && before[id] !== version).map(([id, version]) => [id, { from: before[id] ?? null, to: version }]));
    if (Object.keys(changed).length > 0) await store.publish(ENVIRONMENT_VERSIONS_KIND, { cli: Object.fromEntries(now), changedOnResume: changed });
  }

  /** Whether the run's repository still holds exactly the files the run read. */
  async repositoryMatches(runId: string): Promise<boolean> {
    await this.#requireRun(runId);
    const context = await new RunStore(this.#runsDirectory, runId).loadContext();
    try { return snapshotDigest(await snapshotRepository(context.repository, SNAPSHOT_FILE_LIMIT, { scope: context.scope, rules: context.snapshotRules ?? 1, ...testingSnapshotOptions(context.modelConfiguration) })) === context.repositoryDigest; }
    catch { return false; }
  }

  /** The digest of the files the run read (its snapshot), which a saved plan's manifest records. */
  async repositoryDigest(runId: string): Promise<string> {
    await this.#requireRun(runId);
    return (await new RunStore(this.#runsDirectory, runId).loadContext()).repositoryDigest;
  }

  /** The run's repository as it is now, in the modules discovery packs; empty when it can no longer be read. */
  async modules(runId: string): Promise<readonly { readonly id: string; readonly files: readonly string[] }[]> {
    await this.#requireRun(runId);
    const context = await new RunStore(this.#runsDirectory, runId).loadContext();
    try { return modulePartition(await snapshotRepository(context.repository, SNAPSHOT_FILE_LIMIT, { scope: context.scope, rules: context.snapshotRules ?? 1, ...testingSnapshotOptions(context.modelConfiguration) })); }
    catch { return []; }
  }

  /** A resumed Audit keeps its recorded snapshot identity and incremental contract; it never re-decides reuse. */
  async #resumeUnits(store: RunStore, snapshot: RepositorySnapshot, repositoryDigest: string): Promise<AuditUnitOptions> {
    let identity = await readIncrementalArtifact<SnapshotIdentity>(store, SNAPSHOT_IDENTITY_KIND);
    if (identity === null) { identity = await captureSnapshotIdentity(snapshot, repositoryDigest, defaultGit); await store.publish(SNAPSHOT_IDENTITY_KIND, identity); }
    const contract = await readIncrementalArtifact<IncrementalContract>(store, INCREMENTAL_CONTRACT_KIND);
    return { identity, ...(contract === null ? {} : { seed: new IncrementalSeed(new RunStore(this.#runsDirectory, contract.baseRunId), store, contract) }) };
  }

  /** Per-unit reuse decisions, saved work and coverage of an incremental Audit run. */
  async incrementalReport(runId: string) {
    await this.#requireRun(runId);
    const report = await incrementalReport(new RunStore(this.#runsDirectory, runId));
    if (report === null) throw Object.assign(new Error(`INCREMENTAL_CONTRACT_ABSENT:${runId}`), { statusCode: 404 });
    return report;
  }

  async status(runId: string): Promise<RunResource> {
    const live = this.#live.get(runId);
    const store = new RunStore(this.#runsDirectory, runId);
    const events = await store.loadEvents();
    const last = [...events].reverse().find((event): event is Extract<RunEvent, { t: "run_transition" }> => event.t === "run_transition");
    const state = live?.state ?? last?.state ?? "CREATED";
    // An absent run is a missing resource. Observed (UI inventory, October 25, 2026): the run page read it as a 500.
    if (last === undefined && live === undefined) throw Object.assign(new Error(`RUN_ABSENT:${runId}`), { statusCode: 404 });
    const workflow = last === undefined ? undefined : (await store.definitions().load(runId)).graph;
    const checkpoints: RunCheckpointResource[] = [];
    const stored = last === undefined ? undefined : await store.loadContext();
    // Mode, not graph ID: an authorized saved Audit graph may reuse a preset's ID.
    if (state === "BLOCKED" && workflow?.id === "feature-simple" && stored?.modelConfiguration?.mode === "feature") {
      const current = await this.requirements(runId);
      if (current !== null) checkpoints.push({ artifactId: current.artifactId, kind: "requirements", pendingAmbiguityIds: current.pendingAmbiguityIds,
        ...(current.revisionProposal === undefined ? {} : { revisionProposalArtifactId: current.revisionProposal.artifactId }) });
    }
    if (stored?.modelConfiguration?.mode === "audit") {
      const questions = await new PlanQuestionsCheckpoint(store).view();
      if (questions !== null) checkpoints.push(questions);
    }
    const policy = stored?.checkpointPolicy;
    if (workflow !== undefined) checkpoints.push(...await this.#checkpoints(store, policy).list(workflow));
    const workflowGraph = stored?.workflowGraph === undefined || workflow === undefined ? undefined : Object.freeze({ ...stored.workflowGraph, executedVersion: WorkflowGraphStore.versionOf(workflow) });
    // A run another process owns is read here, not resumed: that process may be working on it (run-lease.ts).
    const owner = live === undefined ? this.#leases.holder(runId) : null;
    return Object.freeze({ runId, state, resumable: state !== "COMPLETED" && owner === null, ...(owner === null ? {} : { owner }), checkpoints: Object.freeze(checkpoints), ...(policy === undefined ? {} : { checkpointMode: policy.mode }), preservedArtifacts: (await store.listArtifacts()).length, ...(workflow === undefined ? {} : { workflow }), ...(workflowGraph === undefined ? {} : { workflowGraph }) });
  }

  /**
   * Record an operator decision for a generic human checkpoint. The run must be blocked
   * and idle, the version must be current, and each version accepts one decision. The
   * decision is durable; execution continues only through an explicit resume.
   */
  async respondCheckpoint(runId: string, checkpointId: string, value: unknown): Promise<{ readonly accepted: true; readonly runId: string; readonly state: RunState; readonly checkpoint: CheckpointView | PlanQuestionsCheckpointResource }> {
    // Plan questions take answers, not a decision: one complete set per plan version.
    const parsed = checkpointId === PLAN_QUESTIONS_CHECKPOINT_ID ? null : checkpointResponseSchema.safeParse(value);
    if (parsed?.success === false) throw Object.assign(new Error("CHECKPOINT_RESPONSE_INVALID: a checkpoint response is {version, decision}"), { statusCode: 400 });
    const response = parsed === null ? null : parsed.data;
    this.#claim(runId, () => Object.assign(new Error(`RUN_ALREADY_LIVE:${runId}`), { statusCode: 409 }));
    try {
      const status = await this.status(runId);
      if (status.state !== "BLOCKED") throw Object.assign(new Error("CHECKPOINT_RESPONSE_REQUIRES_BLOCKED_RUN"), { statusCode: 409 });
      const store = new RunStore(this.#runsDirectory, runId);
      if (response === null) {
        const questions = new PlanQuestionsCheckpoint(store);
        await questions.respond(value);
        const checkpoint = await questions.view();
        if (checkpoint === null) throw new Error(`CHECKPOINT_NOT_FOUND:${checkpointId}`);
        return Object.freeze({ accepted: true as const, runId, state: status.state as RunState, checkpoint });
      }
      const checkpoints = this.#checkpoints(store, (await store.loadContext()).checkpointPolicy);
      await checkpoints.respond(checkpointId, response.version, response.decision);
      const workflow = (await store.definitions().load(runId)).graph;
      const checkpoint = (await checkpoints.list(workflow)).find((view) => view.checkpointId === checkpointId);
      if (checkpoint === undefined) throw new Error(`CHECKPOINT_NOT_FOUND:${checkpointId}`);
      return Object.freeze({ accepted: true as const, runId, state: status.state as RunState, checkpoint });
    } finally { this.#unclaim(runId); }
  }

  /** The run's provider batch submissions, including uncertain ones and the evidence recorded for them. */
  async batchSubmissions(runId: string) {
    await this.#requireRun(runId);
    const activities = await this.#batchActivities(runId);
    return Object.freeze({ runId, configured: activities !== null, live: this.#live.has(runId) || this.#resuming.has(runId), submissions: activities === null ? [] : await activities.batchView() });
  }

  /**
   * Record an operator decision for one uncertain batch submission. The run must be idle,
   * the version must be current, and each version accepts one decision. Nothing is
   * submitted here; a bound job is polled and collected when the run resumes.
   */
  async resolveBatchSubmission(runId: string, submissionId: string, value: unknown) {
    const { version, by, ...decision } = batchResolutionRequestSchema.parse(value);
    await this.#requireRun(runId);
    this.#claim(runId, () => Object.assign(new Error(`RUN_ALREADY_LIVE:${runId}`), { statusCode: 409 }));
    try {
      const activities = await this.#batchActivities(runId);
      if (activities === null) throw Object.assign(new Error(`BATCH_LANE_NOT_CONFIGURED:${runId}`), { statusCode: 409 });
      try { await activities.resolveBatchSubmission(submissionId, version, decision, by); }
      catch (error) {
        const code = error instanceof Error ? error.message.split(":")[0] ?? "" : "";
        const statusCode = code === "BATCH_SUBMISSION_ABSENT" ? 404 : ["BATCH_SUBMISSION_NOT_UNCERTAIN", "BATCH_SUBMISSION_VERSION_STALE", "BATCH_PROVIDER_JOB_ALREADY_BOUND", "BATCH_PROVIDER_JOB_UNVERIFIED"].includes(code) ? 409 : undefined;
        throw statusCode === undefined ? error : Object.assign(error as Error, { statusCode });
      }
      const submission = (await activities.batchView()).find(({ id }) => id === submissionId);
      if (submission === undefined) throw new Error(`BATCH_SUBMISSION_ABSENT:${submissionId}`);
      return Object.freeze({ accepted: true as const, runId, submission });
    } finally { this.#unclaim(runId); }
  }

  async #batchActivities(runId: string): Promise<ModelActivities | null> {
    const config = (await new RunStore(this.#runsDirectory, runId).loadContext()).modelConfiguration;
    const execution = config?.workflow["modelExecution"] as { batch?: unknown } | undefined;
    if (config === undefined || execution?.batch === undefined) return null;
    return new ModelActivities(new RunStore(this.#runsDirectory, runId), config, this.#providerOptions);
  }

  #checkpoints(store: RunStore, policy: CheckpointPolicy | undefined): GraphCheckpoints {
    return new GraphCheckpoints(graphCheckpointStore(store), policy, this.#gatePolicies);
  }

  async #assertRunnable(config: RunConfig): Promise<{ readonly graph: RunnerGraph; readonly authored?: WorkflowGraphReference }> {
    const saved = await this.#savedGraph(config);
    assertNoPreflightErrors([...saved.diagnostics, ...configurationDiagnostics(config, this.#preflightOptions(config, saved.graph))]);
    // The composed stages re-check their own settings; keep those checks authoritative.
    assertRuntimeConfiguration(config, this.#graphs, saved.graph);
    const graph = saved.graph ?? graphForConfiguration(config, this.#graphs);
    validateGraphCheckpoints(graph, checkpointPolicyOf(config), this.#gatePolicies);
    return saved.reference === undefined ? { graph } : { graph, authored: saved.reference };
  }

  /**
   * Resolve `workflow.graph` to its saved version and re-validate it against this run's
   * configuration. A missing or invalid version becomes preflight configuration
   * diagnostics at `workflow.graph`, so it is refused before any run exists.
   */
  async #savedGraph(config: RunConfig): Promise<{ readonly graph?: RunnerGraph; readonly reference?: WorkflowGraphReference; readonly diagnostics: readonly PreflightDiagnostic[] }> {
    if (config.workflow["graph"] === undefined) return { diagnostics: [] };
    const failed = (code: string, path: string, message: string) => ({ diagnostics: [Object.freeze({ code, severity: "error" as const, scope: "configuration" as const, path, message })] });
    const reference = workflowGraphReferenceSchema.parse(config.workflow["graph"]);
    const record = await this.workflowGraphs.get(reference.id, reference.version);
    if (record === null) return failed("WORKFLOW_GRAPH_VERSION_ABSENT", "workflow.graph", `Saved graph ${reference.id} has no version ${reference.version}. Save the graph first and reference the exact version the save returned.`);
    if ((record.graph as { id?: unknown }).id !== reference.id) return failed("WORKFLOW_GRAPH_ID_MISMATCH", "workflow.graph.id", `Version ${reference.version} is not a version of graph ${reference.id}.`);
    const validation = this.#validateGraph(record.graph, record.authorizations as readonly WorkflowGraphAuthorization[], config);
    if (!validation.valid) {
      return { diagnostics: validation.diagnostics.map(({ code, path, message }) => Object.freeze({ code, severity: "error" as const, scope: "configuration" as const, path: `workflow.graph(${reference.id}).${path}`, message })) };
    }
    return { graph: runnerGraphOf(record.graph as WorkflowGraph), reference: Object.freeze({ ...reference }), diagnostics: [] };
  }

  /** The graph a run executed must be byte-for-byte the saved version it references. */
  async #verifyExecutedGraph(reference: WorkflowGraphReference, executed: RunnerGraph): Promise<void> {
    const record = await this.workflowGraphs.get(reference.id, reference.version);
    if (record === null) throw Object.assign(new Error(`WORKFLOW_GRAPH_VERSION_ABSENT:${reference.id}:${reference.version}`), { statusCode: 409 });
    if (WorkflowGraphStore.versionOf(executed) !== reference.version) throw Object.assign(new Error(`RUN_WORKFLOW_GRAPH_MISMATCH:${reference.id}:${reference.version}`), { statusCode: 409 });
  }

  #validateGraph(graph: unknown, authorize: readonly WorkflowGraphAuthorization[], configuration?: RunConfig): AuthoredGraphValidation {
    return validateAuthoredGraph(graph, { gatePolicies: this.#gatePolicies, authorize, reservedIds: [...PRESET_NAMES, ...Object.keys(this.#graphs)], ...(configuration === undefined ? {} : { configuration }) });
  }

  /** Saved graphs by ID with their versions, and an editable template of each Audit preset. */
  async listWorkflowGraphs() {
    return Object.freeze({ graphs: await this.workflowGraphs.list(), templates: authoredTemplates() });
  }

  async workflowGraphVersions(graphId: string) {
    const versions = await this.workflowGraphs.versions(graphId);
    if (versions.length === 0) throw Object.assign(new Error(`WORKFLOW_GRAPH_ABSENT:${graphId}`), { statusCode: 404 });
    return Object.freeze({ graphId, versions });
  }

  async workflowGraph(graphId: string, version: string): Promise<WorkflowGraphVersionRecord> {
    const record = await this.workflowGraphs.get(graphId, version);
    if (record === null) throw Object.assign(new Error(`WORKFLOW_GRAPH_VERSION_ABSENT:${graphId}:${version}`), { statusCode: 404 });
    return record;
  }

  /** The server-side validator the editor and CLI call; nothing is written. */
  async validateWorkflowGraph(value: unknown): Promise<AuthoredGraphValidation> {
    const request = parseRequest(workflowGraphValidateRequestSchema, value);
    const configuration = request.configurationId === undefined ? undefined : (await this.configurations.load(request.configurationId)).config;
    return this.#validateGraph(request.graph, request.authorize, configuration);
  }

  /**
   * Save a validated graph as an immutable version. An invalid graph is refused with its
   * diagnostic codes. Only authorizations the graph actually needs are recorded.
   */
  async saveWorkflowGraph(value: unknown): Promise<{ readonly record: WorkflowGraphVersionRecord; readonly created: boolean; readonly validation: AuthoredGraphValidation }> {
    const request = parseRequest(workflowGraphSaveRequestSchema, value);
    const configuration = request.configurationId === undefined ? undefined : (await this.configurations.load(request.configurationId)).config;
    const validation = this.#validateGraph(request.graph, request.authorize, configuration);
    if (!validation.valid) throw Object.assign(new Error(`WORKFLOW_GRAPH_INVALID:${[...new Set(validation.diagnostics.map(({ code }) => code))].join(",")}`), { statusCode: 422 });
    const graph = request.graph as unknown as WorkflowGraph;
    const needed = new Set(validation.privileged.map(({ category }) => category));
    const saved = await this.workflowGraphs.save({ graphId: graph.id, graph, parentVersion: request.parentVersion, authorizations: request.authorize.filter((category) => needed.has(category)) });
    return Object.freeze({ ...saved, validation });
  }

  async requirements(runId: string) {
    const store = new RunStore(this.#runsDirectory, runId);
    const { modelConfiguration: config } = await store.loadContext();
    if (config?.mode !== "feature") throw new Error("FEATURE_RUN_REQUIRED");
    const settings = validateModelFeature(config);
    const protocol = await new ModelProtocols(store, config.protocols).resolve("feature-requirements");
    // Reading the saved contract must work even when source has since changed.
    // Only mutations and execution need the original repository snapshot.
    const current = await new RequirementsCheckpoint(store, { mode: settings.mode, protocolVersion: protocol.protocolVersion, protocolHash: protocol.protocolHash,
      runtime: { async generate() { throw new Error("REQUIREMENTS_READ_CANNOT_GENERATE"); } } }).current();
    if (current === null) return null;
    const pointer = (await store.listArtifacts()).find(({ kind }) => kind === "requirements-revision-proposal-current");
    let revisionProposal;
    if (pointer !== undefined) {
      const saved = await store.artifacts.get<{ artifactId: string; baseArtifactId: string }>(pointer.ref);
      if (saved.baseArtifactId === current.artifactId) revisionProposal = { artifactId: saved.artifactId, ...await readRequirementsProposal(store, saved.artifactId) };
    }
    return { ...current, ...(revisionProposal === undefined ? {} : { revisionProposal }) };
  }

  /** The read-only Testing operator view: stored authority, plan versus execution, repair and handoff. */
  async testing(runId: string) {
    const status = await this.status(runId);
    const { modelConfiguration: config } = await new RunStore(this.#runsDirectory, runId).loadContext();
    if (config?.mode !== "testing") throw Object.assign(new Error("TESTING_RUN_REQUIRED"), { statusCode: 409 });
    return testingOperatorView(new RunStore(this.#runsDirectory, runId), runId, status.state, config);
  }

  /** The exact verified Testing change set, rechecked against its completion record. */
  async testingChangeSet(runId: string) {
    await this.status(runId);
    const store = new RunStore(this.#runsDirectory, runId);
    if ((await store.loadContext()).modelConfiguration?.mode !== "testing") throw Object.assign(new Error("TESTING_RUN_REQUIRED"), { statusCode: 409 });
    return testingVerifiedChangeSet(store, runId);
  }

  async applyRequirementsRevision(runId: string, artifactId: string) {
    return this.#changeRequirements(runId, (pipeline) => pipeline.applyRequirementsRevision(artifactId));
  }

  async approveRequirements(runId: string, value: unknown) {
    const approval = requirementsApprovalSchema.parse(value);
    return this.#changeRequirements(runId, async (pipeline) => (await pipeline.requirements(new AbortController().signal)).checkpoint.approve(approval.artifactId, approval.ambiguityIds));
  }

  async reviseRequirements(runId: string, artifactId: string, draft: unknown) {
    const parsed = requirementsDraftSchema.parse(draft);
    return this.#changeRequirements(runId, async (pipeline) => (await pipeline.requirements(new AbortController().signal)).checkpoint.revise(artifactId, parsed));
  }

  async #changeRequirements<T>(runId: string, change: (pipeline: FeaturePipeline) => Promise<T>): Promise<T> {
    this.#claim(runId, () => Object.assign(new Error(`RUN_ALREADY_LIVE:${runId}`), { statusCode: 409 }));
    try {
      if ((await this.status(runId)).state !== "BLOCKED") throw Object.assign(new Error("REQUIREMENTS_EDIT_REQUIRES_BLOCKED_RUN"), { statusCode: 409 });
      const pipeline = await this.#featurePipeline(runId);
      // Its transports are closed as a run's are (see `#track`).
      try { return await change(pipeline); }
      finally { await pipeline.close().catch(() => undefined); }
    } catch (error) {
      if (error instanceof Error && error.message === "STALE_REQUIREMENTS_CHECKPOINT") throw Object.assign(error, { statusCode: 409 });
      throw error;
    } finally { this.#unclaim(runId); }
  }

  async #featurePipeline(runId: string): Promise<FeaturePipeline> {
    const store = new RunStore(this.#runsDirectory, runId);
    const context = await store.loadContext();
    if (context.modelConfiguration?.mode !== "feature") throw new Error("FEATURE_RUN_REQUIRED");
    const snapshot = await snapshotRepository(context.repository, SNAPSHOT_FILE_LIMIT, { scope: context.scope, rules: context.snapshotRules ?? 1 });
    if (snapshotDigest(snapshot) !== context.repositoryDigest) throw await repositoryChanged(store, snapshot, "Put them back as they were to go on with its requirements, or start a new feature run of the project as it is now.");
    return new FeaturePipeline(store, context.modelConfiguration, snapshot, this.#providerOptions);
  }

  async cancel(runId: string): Promise<RunResource> {
    const handle = this.#live.get(runId);
    // A run the owner cancelled is never resumed by an observer; one an observer was waiting to resume stays as it is.
    let waited = false;
    for (const observer of this.#observers) if (await observer.cancelled?.(runId).catch(() => false) === true) waited = true;
    if (handle === undefined) {
      if (waited) return await this.status(runId);
      const existing = await this.status(runId);
      if (["COMPLETED", "FAILED", "CANCELLED"].includes(existing.state)) return existing;
      throw new Error(`RUN_NOT_LIVE:${runId}`);
    }
    handle.cancel("cancelled_by_operator");
    const state = await handle.result;
    return Object.freeze({ runId, state, resumable: state !== "COMPLETED", checkpoints: Object.freeze([]), preservedArtifacts: (await new RunStore(this.#runsDirectory, runId).listArtifacts()).length });
  }

  /**
   * The SSE feed. A live run streams from the runner; a finished one replays its recorded
   * events so a late subscriber sees the same history rather than an empty stream.
   */
  async *events(runId: string): AsyncIterable<RunEvent> {
    const store = new RunStore(this.#runsDirectory, runId);
    let cursor = 0;
    while (true) {
      // Read the durable sequence for each subscriber. An event's position, not its
      // content, is its identity: resume can legitimately emit the same transition twice.
      const live = this.#live.get(runId);
      const history = await store.loadEvents();
      for (const event of history.slice(cursor)) yield event;
      cursor = history.length;
      if (live === undefined) {
        if (cursor === 0) throw Object.assign(new Error(`RUN_ABSENT:${runId}`), { statusCode: 404 });
        return;
      }
      await Promise.race([delay(50), live.result.then(() => undefined, () => undefined)]);
    }
  }

  /** When the computer slept while the run was live, from its recorded events; sleeps split only by dark wakes read as one. */
  async slept(runId: string): Promise<readonly { readonly from: string; readonly to: string }[]> {
    return sleptSpans(await new RunStore(this.#runsDirectory, runId).loadEvents());
  }

  /** Whether this computer is kept awake while a run works; null when this orchestrator holds nothing (no host). */
  keepAwake(): KeepAwakeStatus | null { return this.#host?.keepAwake.status() ?? null; }

  async artifacts(runId: string): Promise<readonly PublicArtifact[]> {
    return (await new RunStore(this.#runsDirectory, runId).listArtifacts()).map(withoutRef);
  }

  async artifact(runId: string, artifactId: string): Promise<unknown> {
    const { descriptor, content } = await new RunStore(this.#runsDirectory, runId).readArtifact(artifactId);
    return Object.freeze({ ...withoutRef(descriptor), content, truncated: false, continuationArtifactId: null });
  }

  async runIds(): Promise<readonly string[]> { return listRunIds(this.#runsDirectory); }

  /**
   * Every recorded run, newest first. A run whose records cannot be read is listed with the
   * reason, not dropped. An entry is recomputed only when its run's files or liveness change,
   * or while the run is blocked: the UI polls this while runs are active, and most runs are
   * finished.
   */
  async listRuns(): Promise<readonly RunListItem[]> {
    const ids = await this.runIds();
    const items: RunListItem[] = [];
    // Bounded fan-out: each entry reads several files, and a large run store must not exhaust descriptors.
    for (let start = 0; start < ids.length; start += LIST_CONCURRENCY) items.push(...await Promise.all(ids.slice(start, start + LIST_CONCURRENCY).map((runId) => this.#cachedListItem(runId))));
    return Object.freeze(items.sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? "") || a.runId.localeCompare(b.runId)));
  }

  async #cachedListItem(runId: string): Promise<RunListItem> {
    const times = await new RunStore(this.#runsDirectory, runId).times();
    const stamp = `${times.createdAt ?? ""}|${times.updatedAt ?? ""}|${times.artifactsAt ?? ""}|${this.#isLive(runId)}`;
    const cached = this.#listCache.get(runId);
    // A blocked run's decisions can land outside the stamped files (plan-question answers are
    // create-once records), so its entry is always read afresh. Blocked runs are few.
    if (cached !== undefined && cached.stamp === stamp && cached.item.state !== "BLOCKED") return cached.item;
    const item = await this.#runListItem(runId);
    this.#listCache.set(runId, { stamp, item });
    return item;
  }

  #isLive(runId: string): boolean { return this.#live.has(runId) || this.#resuming.has(runId); }

  /**
   * Takes a run for a change made here: refused while it is live or being changed in this orchestrator (`refusal`), or
   * open in another process over the same state directory (RUN_OWNED_ELSEWHERE, 409).
   */
  #claim(runId: string, refusal: () => Error): void {
    if (this.#isLive(runId)) throw refusal();
    this.#leases.claim(runId);
    this.#resuming.add(runId);
  }

  /**
   * Takes a run about to be made, before anything of it is written: one that cannot be claimed (a full disk, no write
   * access) never begins (second check, December 21, 2026: it went on, and was paid for, behind a Start that had failed).
   */
  #claimNew(runId: string): void { this.#claim(runId, () => new Error(`RUN_ALREADY_LIVE:${runId}`)); }

  /** Ends a change `#claim` began; the run stays owned while it is live here. */
  #unclaim(runId: string): void {
    this.#resuming.delete(runId);
    if (!this.#live.has(runId)) this.#leases.release(runId);
  }

  /** The list entry plus the settings the run was created with. */
  async overview(runId: string): Promise<RunOverview> {
    await this.#requireRun(runId);
    const context = await new RunStore(this.#runsDirectory, runId).loadContext();
    return Object.freeze({ ...await this.#runListItem(runId), scope: context.scope, consensusPolicy: context.consensusPolicy, maximumRounds: context.maximumRounds,
      criticEnabled: context.criticEnabled, checkpointMode: context.checkpointPolicy?.mode ?? null, workflowGraph: context.workflowGraph ?? null, configuration: context.modelConfiguration ?? null });
  }

  async #runListItem(runId: string): Promise<RunListItem> {
    const store = new RunStore(this.#runsDirectory, runId);
    const { createdAt, updatedAt: eventAt, artifactsAt } = await store.times();
    // Events record only state changes; a stage's work shows as artifacts, so an hour-long stage is not "last active" at its start.
    const updatedAt = eventAt === null || artifactsAt !== null && artifactsAt > eventAt ? artifactsAt : eventAt;
    const times = { createdAt, updatedAt, live: this.#isLive(runId) };
    try {
      const context = await store.loadContext();
      const status = await this.status(runId);
      const events = await store.loadEvents();
      const transition = [...events].reverse().find((event): event is Extract<RunEvent, { t: "run_transition" }> => event.t === "run_transition");
      const mode = context.modelConfiguration?.mode ?? "audit";
      // The gate fails every unfinished run with run_not_completed, which says nothing the state does not.
      const gate = status.state === "COMPLETED" ? await this.gate(runId) : null;
      // The run's clock from the events just read; an interval still open (a working run) has no end to count to.
      const { run } = timeline(events, [], status.state, times.live);
      return Object.freeze({ runId, state: status.state, reason: transition?.state === status.state ? transition.reason ?? null : null, mode,
        workflowId: status.workflow?.id ?? null, repository: context.repository, executor: context.modelConfiguration === undefined ? "scripted" : "models", ...times,
        replayOf: context.replaySourceRunId ?? null, pendingDecisions: pendingDecisions(status.checkpoints), gate: gate === null ? null : Object.freeze({ status: gate.gateStatus, reasons: gate.reasons }), problem: null,
        elapsedMs: run.endedAt === null ? null : run.elapsedMs, confirmedIssues: status.state === "COMPLETED" && mode === "audit" ? await this.#confirmedIssues(runId, store) : null });
    } catch (error) {
      return Object.freeze({ runId, state: null, reason: null, mode: null, workflowId: null, repository: null, executor: null, ...times, replayOf: null, pendingDecisions: 0, gate: null,
        problem: error instanceof Error ? error.message : String(error), elapsedMs: null, confirmedIssues: null });
    }
  }

  /**
   * A completed Audit's confirmed issues. Its issue set does not change once the run completed, so the count is read
   * from it once and kept with the run's list entry. A run that recorded no issue set has no count.
   */
  async #confirmedIssues(runId: string, store: RunStore): Promise<number | null> {
    const listed = this.#listCache.get(runId)?.item;
    if (listed?.state === "COMPLETED" && typeof listed.confirmedIssues === "number") return listed.confirmedIssues;
    if (!(await store.listArtifacts()).some(({ kind }) => kind === "canonical-issues")) return null;
    return confirmedYield(await readStage<CanonicalIssueSet>(store, "canonical-issues"), {}, []).confirmed;
  }

  /**
   * What the run has done so far, from its own records: each stage's status and working time, the parts each auditor
   * has read, the issues found before any check, the tokens used, the calls started again after their time limit and
   * how many issues the check has answered. The run page reads this while the run works; each artifact it needs is
   * read once.
   */
  async progress(runId: string): Promise<RunProgress> {
    await this.#requireRun(runId);
    const store = new RunStore(this.#runsDirectory, runId);
    const [status, context, events, descriptors, traces] = await Promise.all([this.status(runId), store.loadContext(), store.loadEvents(), store.listArtifacts(), loadActivityTraces(this.#runsDirectory, runId)]);
    const byId = new Map(descriptors.map((descriptor) => [descriptor.artifactId, descriptor]));
    if (this.#digests.size > MAXIMUM_DIGESTS) this.#digests.clear();
    const digest = async ({ artifactId }: { readonly artifactId: string }): Promise<ArtifactDigest> => {
      const key = `${runId}\u0000${artifactId}`;
      const known = this.#digests.get(key);
      if (known !== undefined) return known;
      const descriptor = byId.get(artifactId);
      const value = descriptor === undefined || !needsDigest(descriptor.kind, descriptor.nodeId ?? null) ? { kind: "other" as const } : digestArtifact(descriptor.kind, await store.artifacts.get<unknown>(descriptor.ref), descriptor.nodeId ?? null);
      this.#digests.set(key, value);
      return value;
    };
    // arbitra-determinism: allow -- the read time lets the page count a running stage's time on, at the composition boundary
    const now = new Date().toISOString();
    return summariseProgress({ runId, state: status.state, live: this.#isLive(runId), now, events, graph: status.workflow, configuration: context.modelConfiguration, descriptors, digest, traces });
  }

  async modelTraces(runId: string) {
    await this.#requireRun(runId);
    return loadActivityTraces(this.#runsDirectory, runId);
  }

  async #requireRun(runId: string): Promise<void> {
    try { await new RunStore(this.#runsDirectory, runId).loadContext(); }
    catch (error) {
      if (error instanceof Error && error.message === `RUN_CONTEXT_ABSENT:${runId}`) throw Object.assign(error, { statusCode: 404 });
      throw error;
    }
  }

  /** Served from the persistent per-run trace index; the committed JSONL log stays authoritative. */
  async traces(runId: string, query: unknown = {}) {
    await this.#requireRun(runId);
    return indexedTracePage(this.#runsDirectory, runId, query);
  }

  async trace(runId: string, traceId: string) {
    await this.#requireRun(runId);
    return indexedTraceEntry(this.#runsDirectory, runId, traceId);
  }

  async traceArtifact(runId: string, traceId: string, slot: string) {
    const { trace } = await this.trace(runId, traceId);
    const input = /^input-(0|[1-9][0-9]*)$/u.exec(slot);
    const reference = slot === "output" ? trace.outputArtifactRef : input === null ? undefined : trace.inputArtifactRefs[Number(input[1])];
    if (reference == null) throw Object.assign(new Error("TRACE_ARTIFACT_ABSENT"), { statusCode: 404 });
    const value = await new RunStore(this.#runsDirectory, runId).artifacts.getByRelativePath<unknown>(reference);
    return { reference, content: JSON.stringify(value, null, 2), redacted: true as const };
  }

  async metrics(runId: string) {
    return evaluationMetrics(new RunStore(this.#runsDirectory, runId), await this.modelTraces(runId));
  }

  /** The shape both `report` and the CLI's human output read. */
  async summary(runId: string): Promise<unknown> {
    const store = new RunStore(this.#runsDirectory, runId);
    const descriptors = await store.listArtifacts();
    if ((await store.loadContext()).modelConfiguration?.mode === "testing") {
      const outcome = descriptors.some(({ kind }) => kind === "testing-outcome") ? await readStage<TestingOutcome>(store, "testing-outcome") : null;
      const execution = descriptors.some(({ kind }) => kind === "testing-execution-outcome") ? await readStage<TestingPlanExecutionOutcome>(store, "testing-execution-outcome") : null;
      return { runId, mode: "testing", outcome, execution, artifacts: descriptors.length, ...await replaySummary(store) };
    }
    if ((await store.loadContext()).modelConfiguration?.mode === "feature") {
      const outcome = descriptors.some(({ kind }) => kind === "feature-outcome") ? await readStage<FeatureOutcome>(store, "feature-outcome") : null;
      return { runId, mode: "feature", outcome, requirements: await this.requirements(runId), artifacts: descriptors.length, ...await replaySummary(store) };
    }
    const issues = descriptors.find(({ kind }) => kind === "canonical-issues");
    if (issues === undefined) return Object.freeze({ runId, issues: null, artifacts: descriptors.length });
    const parsed = JSON.parse((await store.readArtifact(issues.artifactId)).content) as {
      summary: { auditorCount: number; sourceFindingCount: number; acceptedCount: number; rejectedCount: number; unresolvedCount: number; singleSourceCount: number };
      coverage: { complete: boolean };
      limitations: readonly string[];
    };
    const incremental = await incrementalReport(store);
    return Object.freeze({ runId, ...parsed.summary, coverageComplete: parsed.coverage.complete, limitations: parsed.limitations, artifacts: descriptors.length,
      ...(incremental === null ? {} : { incremental: { baseRunId: incremental.baseRunId, baseState: incremental.baseState, strategy: incremental.strategy, fallbackReasons: incremental.fallbackReasons, savedWork: incremental.savedWork, coverageDegraded: incremental.coverage.degradedVersusFullRun } }) });
  }

  /**
   * The gate the CLI turns into an exit code. It fails closed: an unresolved issue or
   * incomplete coverage is a failure, never a pass earned by running out of budget.
   */
  async gate(runId: string): Promise<{ readonly gateStatus: "passed" | "failed"; readonly reasons: readonly string[] }> {
    const store = new RunStore(this.#runsDirectory, runId);
    const reasons = [...await this.#qualityReasons(runId, true)];
    // Generic gate/human outcomes are part of the public gate in every mode, so a pending,
    // rejected or failed checkpoint can never be reported as a pass.
    if ((await store.loadEvents()).length > 0) {
      const workflow = (await store.definitions().load(runId)).graph;
      for (const reason of await this.#checkpoints(store, (await store.loadContext()).checkpointPolicy).gateReasons(workflow)) if (!reasons.includes(reason)) reasons.push(reason);
      if ((await new PlanQuestionsCheckpoint(store).view())?.status === "pending") reasons.push(`checkpoint_pending:${PLAN_QUESTIONS_CHECKPOINT_ID}`);
    }
    return Object.freeze({ gateStatus: reasons.length === 0 ? "passed" : "failed", reasons: Object.freeze(reasons) });
  }

  /** Artifact-derived quality reasons; `completion` adds the terminal-state requirement. */
  async #qualityReasons(runId: string, completion: boolean): Promise<readonly string[]> {
    const completed = async (): Promise<readonly string[]> => !completion || (await this.status(runId)).state === "COMPLETED" ? [] : ["run_not_completed"];
    const featureStore = new RunStore(this.#runsDirectory, runId);
    if ((await featureStore.loadContext()).modelConfiguration?.mode === "testing") {
      const artifacts = await featureStore.listArtifacts();
      const outcome = artifacts.some(({ kind }) => kind === "testing-outcome") ? await readStage<TestingOutcome>(featureStore, "testing-outcome") : null;
      const reasons = [...(await completed()), ...(outcome === null ? ["no_testing_plan_result"] : outcome.reasons),
        ...(outcome !== null && outcome.selectedGaps > 0 && !artifacts.some(({ kind }) => kind === "implementation") ? ["no_implementation_handoff"] : [])];
      if (outcome !== null && !outcome.passed && reasons.length === 0) reasons.push("testing_plan_failed");
      const config = (await featureStore.loadContext()).modelConfiguration;
      if (config !== undefined && testingExecutionSchema.parse(config.workflow["testing"]).mode === "execute" && outcome?.selectedGaps !== 0) {
        const execution = artifacts.some(({ kind }) => kind === "testing-execution-outcome") ? await readStage<TestingPlanExecutionOutcome>(featureStore, "testing-execution-outcome") : null;
        if (execution === null) reasons.push("no_testing_execution_result");
        else {
          reasons.push(...execution.reasons);
          if (!execution.passed && execution.reasons.length === 0) reasons.push("testing_execution_failed");
          if (execution.planFingerprint !== outcome?.planFingerprint) reasons.push("testing_execution_plan_mismatch");
        }
        if (!artifacts.some(({ kind }) => kind === "testing-execution-completion")) reasons.push("no_verified_testing_handoff");
      }
      return reasons;
    }
    if ((await featureStore.loadContext()).modelConfiguration?.mode === "feature") {
      const artifacts = await featureStore.listArtifacts();
      const outcome = artifacts.some(({ kind }) => kind === "feature-outcome") ? await readStage<FeatureOutcome>(featureStore, "feature-outcome") : null;
      const reasons = [...(await completed()),
        ...(outcome === null ? ["no_feature_plan_result"] : outcome.reasons),
        ...(!artifacts.some(({ kind }) => kind === "implementation") ? ["no_implementation_handoff"] : [])];
      if (outcome !== null && !outcome.passed && reasons.length === 0) reasons.push("feature_plan_review_failed");
      return reasons;
    }
    const summary = await this.summary(runId) as { issues?: null; unresolvedCount?: number; coverageComplete?: boolean };
    // A run that produced no canonical issue set established no trustworthy result, so it
    // fails rather than passing on the absence of anything to object to.
    if (summary.issues === null) return ["no_canonical_issue_set"];
    const store = new RunStore(this.#runsDirectory, runId);
    const artifacts = await store.listArtifacts();
    // Issues the run chose not to verify because the plan leaves them out stay with the peer vote; one the vote left
    // open is reported on the board but does not hold the gate.
    let unresolved = summary.unresolvedCount ?? 0;
    if (unresolved > 0 && artifacts.some(({ kind }) => kind === "verification-below-plan-scope")) {
      const skipped = new Set((await readStage<{ candidateIds: readonly string[] }>(store, "verification-below-plan-scope")).candidateIds);
      unresolved = (await readStage<{ issues: readonly { candidateId: string; disposition: string }[] }>(store, "canonical-issues")).issues
        .filter(({ candidateId, disposition }) => (disposition === "needs_verification" || disposition === "non_consensus") && !skipped.has(candidateId)).length;
    }
    const reasons = [
      ...(await completed()),
      ...(unresolved > 0 ? ["unresolved_issues"] : []),
      ...(summary.coverageComplete === false ? ["degraded_coverage"] : []),
    ];
    if (artifacts.some(({ kind }) => kind === "plan-ir")) {
      const plan = await readStage<{ unresolvedQuestions: readonly { blocking: boolean }[] }>(store, "plan-ir");
      if (plan.unresolvedQuestions.some(({ blocking }) => blocking)) reasons.push("blocking_plan_questions");
    }
    if (artifacts.some(({ kind }) => kind === "critic-feedback")) {
      // A blocking item the single revision worked in is no longer open; one it could not revise still is, until the
      // operator answers the question it asks (`ModelAuditPipeline.critique`).
      const feedback = await readStage<{ items: readonly { blocking: boolean }[]; revision?: { notRevisedCritiqueItemIds: readonly string[] } }>(store, "critic-feedback");
      if (feedback.items.some(({ blocking }) => blocking) && (feedback.revision === undefined || feedback.revision.notRevisedCritiqueItemIds.length > 0)) reasons.push("blocking_critic_feedback");
    }
    if (artifacts.some(({ kind }) => kind === "critic-result")) {
      const review = await readStage<{ degradedReviewCoverage: boolean }>(store, "critic-result");
      if (review.degradedReviewCoverage) reasons.push("degraded_critic_coverage");
    }
    return reasons;
  }

  /** The runner of one run, and what closes the run's model transports once the run settles (see `#track`). */
  #runner(store: RunStore, context: AuditContext, reusedFindings: Readonly<Record<string, readonly AuditFinding[]>> | undefined, modelConfiguration: RunConfig | undefined, checkpointPolicy: CheckpointPolicy | undefined, replay?: ReplaySeed, units?: AuditUnitOptions): { readonly runner: WorkflowRunner; readonly close: () => Promise<void> } {
    // Every mode gets the same generic gate/human executors; none has an implicit pass.
    const checkpoints = this.#checkpoints(store, checkpointPolicy).executors();
    if (modelConfiguration?.mode === "testing") {
      // A planning replay holds no sandbox at all, so it cannot dispatch checks.
      const planReplay = replay !== undefined && replay.contract.execution.mode !== "execute";
      const testing = new TestingPipeline(store, this.configurations.validate(modelConfiguration), context.snapshot, this.#providerOptions, planReplay ? undefined : this.#testSandbox, replay);
      return { close: () => testing.close(), runner: new WorkflowRunner({ journal: store.journalPort(), artifacts: store.artifacts, definitions: store.definitions(), loadRecords: () => store.loadRecords(), executors: {
        deterministic: async ({ node }) => {
          if (node.id === "render") return testing.render();
          const result = { mode: "testing", fileCount: context.snapshot.files.length, readOnly: true, testsExecuted: false };
          await store.publish("preflight", result, "preflight"); return result;
        }, subgraph: ({ node, signal }) => {
          if (node.id !== "execute") return testing.run(signal);
          if (planReplay) throw new Error("REPLAY_PLAN_CANNOT_EXECUTE");
          return testing.execute(signal);
        },
        ...checkpoints,
      } }) };
    }
    if (modelConfiguration?.mode === "feature") {
      const feature = new FeaturePipeline(store, this.configurations.validate(modelConfiguration), context.snapshot, this.#providerOptions, replay);
      return { close: () => feature.close(), runner: new WorkflowRunner({ journal: store.journalPort(), artifacts: store.artifacts, definitions: store.definitions(), loadRecords: () => store.loadRecords(), executors: {
        deterministic: async ({ node }) => {
          if (node.id === "render") return feature.render();
          const result = { mode: "feature", fileCount: context.snapshot.files.length, sourceOnly: true };
          await store.publish("preflight", result, "preflight"); return result;
        },
        subgraph: ({ signal }) => feature.run(signal),
        ...checkpoints,
      } }) };
    }
    const models = modelConfiguration === undefined ? undefined : new ModelAuditPipeline(context, this.configurations.validate(modelConfiguration), this.#providerOptions, this.#testSandbox, units);
    // Stages hand off through the artifact store rather than through closure state, so a
    // resumed run can start at any node with every earlier stage's output still readable.
    return { close: async () => { await models?.close(); }, runner: new WorkflowRunner({
      journal: store.journalPort(),
      artifacts: store.artifacts,
      definitions: store.definitions(),
      loadRecords: () => store.loadRecords(),
      // The overview reads which stage the audit is in from these transitions.
      stageState: auditStageState,
      executors: {
        deterministic: async () => { await models?.prepareProtocols(); return preflight(context); },
        model: async ({ node, signal }: NodeExecutionContext) => {
          if (node.id === "planner") {
            const issues = await readStage<CanonicalIssueSet>(store, "canonical-issues");
            const produced = models === undefined ? await plan(context, issues) : await models.plan(issues, signal);
            // Without a critic the plan is final here, and the handoff is rendered from it.
            if (models !== undefined && !context.criticEnabled) { await models.checkOpenQuestions(signal); await models.handoff(); }
            return { tasks: produced.tasks.length, acceptedIssues: produced.acceptedIssueIds.length };
          }
          if (node.id === VARIANT_SEARCH_NODE_ID) {
            if (models === undefined) throw new Error("VARIANT_SEARCH_REQUIRES_MODEL_AUDIT");
            return await models.searchVariants(signal);
          }
          if (node.id === "critic") {
            const issues = await readStage<CanonicalIssueSet>(store, "canonical-issues");
            const reviewed = models === undefined ? await critique(context, await readStage<Plan>(store, "plan-ir"), issues) : await models.critique(await readStage<PlanIR>(store, "plan-ir"), issues, signal);
            if (models !== undefined) { await models.checkOpenQuestions(signal); await models.handoff(); }
            return { items: reviewed?.items.length ?? 0, blocking: reviewed?.items.filter(({ blocking }) => blocking).length ?? 0 };
          }
          const discovered = reusedFindings === undefined ? models === undefined ? discover(context, node.id) : await models.discover(node.id, signal) : reusedFindings[node.id];
          if (discovered === undefined) throw new Error(`REPLAY_SOURCE_FINDINGS_UNAVAILABLE:${node.id}`);
          await store.publish(`findings-${node.id}`, discovered, node.id);
          return { auditorId: node.id, findingCount: discovered.length };
        },
        loop: async ({ signal }) => {
          const findings = await this.#collectFindings(store, context);
          const convergence = models === undefined ? await converge(context, findings) : await models.converge(findings, signal);
          return { candidates: convergence.consensus.candidates.length, accepted: convergence.consensus.candidates.filter(({ outcome }) => outcome === "accepted").length };
        },
        subgraph: async ({ signal }) => {
          const convergence = await readStage<ConvergenceResult>(store, "consensus-state");
          if (models !== undefined) {
            const issues = await models.verify(convergence, signal);
            return { issues: issues.issues.length };
          }
          const verification = await verify(context, convergence);
          const issues = await canonicalise(context, convergence, verification);
          return { verified: verification.length, issues: issues.issues.length };
        },
        ...checkpoints,
      },
    }) };
  }

  async #collectFindings(store: RunStore, context: AuditContext): Promise<Readonly<Record<string, readonly AuditFinding[]>>> {
    const entries = await Promise.all(context.auditors.map(async ({ auditorId }) => [auditorId, await readStage<readonly AuditFinding[]>(store, `findings-${auditorId}`)] as const));
    return Object.fromEntries(entries);
  }

  #track(store: RunStore, handle: RunHandle, close: () => Promise<void>): void {
    const runId = store.runId;
    // Its lease was taken before it began, by whoever started or resumed it, and is held until it settles.
    this.#live.set(runId, handle);
    // The computer stays awake until the run settles, and each sleep it lives through goes into its events (run-host.ts),
    // through the store its runner appends to.
    if (this.#host !== undefined) holdForRun(this.#host, store, handle.result);
    void handle.result.finally(() => {
      if (this.#live.get(runId) !== handle) return;
      this.#live.delete(runId);
      if (!this.#resuming.has(runId)) this.#leases.release(runId);
    }).catch(() => undefined);
    // A CLI transport keeps a session for its next tool turn and sweeps old ones only inside a later call, which a
    // settled run never makes. Its transports are closed once its result settles, whatever the outcome; a
    // failure to close is never the run's result. A resume builds its own pipeline and transports.
    void handle.result.then(() => close(), () => close()).catch(() => undefined);
    for (const observer of this.#observers) { try { observer.live?.(runId); } catch { /* an observer never stops a run */ } }
  }

  /** Follows every run this process starts or resumes, and every cancel; returns the call that stops it. */
  observe(observer: RunObserver): () => void {
    this.#observers.add(observer);
    return () => { this.#observers.delete(observer); };
  }
}

export { AUDIT_THREE_FINDERS_GRAPH, type RunnerGraph };

/** The store's content-addressed ref stays internal; callers address artifacts by id. */
export type PublicArtifact = Omit<ArtifactDescriptor, "ref">;
function withoutRef(descriptor: ArtifactDescriptor): PublicArtifact {
  return Object.freeze({ artifactId: descriptor.artifactId, kind: descriptor.kind, mediaType: descriptor.mediaType, bytes: descriptor.bytes, redacted: descriptor.redacted, nodeId: descriptor.nodeId });
}

/** Artifact digests the progress read keeps before it starts again; one large run holds a few thousand. */
const MAXIMUM_DIGESTS = 50_000;
/** How many runs the run list reads at once. */
const LIST_CONCURRENCY = 8;

/**
 * A pending human checkpoint is one decision. A requirements checkpoint is listed only while
 * the run is blocked on it, and counts at least one even with no default left to approve: a
 * revision proposal or an explicit resume still waits on the operator.
 */
function pendingDecisions(checkpoints: readonly RunCheckpointResource[]): number {
  return checkpoints.reduce((count, checkpoint) => count + (checkpoint.kind === "requirements" ? Math.max(1, checkpoint.pendingAmbiguityIds.length) : checkpoint.status === "pending" ? 1 : 0), 0);
}

/** The run config's `workflow` section is free-form JSON, so the preset is read defensively. */
function presetOf(config: RunConfig): string | undefined {
  const preset = (config.workflow as { preset?: unknown } | undefined)?.preset;
  return typeof preset === "string" ? preset : undefined;
}

/** Do not misrepresent a scripted audit as an uncomposed model/Feature/Testing run. */
function assertRuntimeConfiguration(config: RunConfig, registered: Readonly<Record<string, RunnerGraph>>, saved?: RunnerGraph): void {
  const resolveGraph = (): RunnerGraph => saved ?? graphForConfiguration(config, registered);
  // Native harnesses serve only the stages in their support matrix (the Testing writer).
  // Audit discovery keeps the canonical baseline; Feature has no native stage.
  if (config.harness.mode !== "canonical") {
    if (config.mode === "audit") throw new Error("NATIVE_HARNESS_DISCOVERY_FORBIDDEN");
    if (config.mode !== "testing") throw new Error(`NATIVE_HARNESS_MODE_UNSUPPORTED:${config.mode}`);
  }
  if (config.mode === "testing") { validateModelTesting(config); resolveGraph(); return; }
  if (config.mode === "feature") { validateModelFeature(config); resolveGraph(); return; }
  if (Object.keys(config.models).length > 0) {
    if (config.workflow["modelExecution"] === undefined) throw new Error("RUNTIME_MODEL_EXECUTION_CONFIGURATION_REQUIRED");
    const graph = resolveGraph();
    validateModelAudit(config, auditorIdsFor(graph), graph.nodes.some(({ id }) => id === "critic"), graph.nodes.some(({ id }) => id === VARIANT_SEARCH_NODE_ID));
  }
  if (config.mode === "audit" && Object.keys(config.models).length === 0 && config.workflow["variantSearch"] === true) throw new Error("VARIANT_SEARCH_REQUIRES_MODEL_AUDIT");
  if (config.workflow["preset"] !== undefined && typeof config.workflow["preset"] !== "string") throw new Error("INVALID_WORKFLOW_PRESET");
  resolveGraph();
}

function parseRequest<T>(schema: { safeParse(value: unknown): { success: true; data: T } | { success: false; error: { issues: readonly { path: readonly PropertyKey[]; message: string }[] } } }, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw Object.assign(new Error(`INVALID_WORKFLOW_GRAPH_REQUEST:${parsed.error.issues.map(({ path, message }) => `${path.map(String).join(".") || "$"}: ${message}`).join("; ")}`), { statusCode: 400 });
  return parsed.data;
}

function checkpointPolicyOf(config: RunConfig): CheckpointPolicy | undefined {
  const value = config.workflow["checkpoints"];
  return value === undefined ? undefined : checkpointPolicySchema.parse(value);
}

function schemaDiagnostics(failure: unknown): PreflightDiagnostic[] {
  const issues = (failure as { issues?: unknown }).issues;
  if (Array.isArray(issues)) return issues.map((issue: { path?: readonly PropertyKey[]; message?: string }) => Object.freeze({ code: "CONFIG_SCHEMA_INVALID", severity: "error" as const, scope: "configuration" as const, path: (issue.path ?? []).map(String).join(".") || "$", message: issue.message ?? "Invalid value" }));
  const message = failure instanceof Error ? failure.message : String(failure);
  const [code, path] = message.split(":", 2);
  if (code === "RESOLVED_CREDENTIAL_FORBIDDEN") return [Object.freeze({ code, severity: "error" as const, scope: "configuration" as const, path: path?.replace(/^\$\.?/u, "") || "$", message: "A credential value is present in the configuration. Remove it and name an environment variable in an …EnvVar field (for example apiKeyEnvVar) instead." })];
  if (code === "INVALID_CREDENTIAL_ENVIRONMENT_REFERENCE") return [Object.freeze({ code, severity: "error" as const, scope: "configuration" as const, path: path?.replace(/^\$\.?/u, "") || "$", message: "Environment-variable references must be uppercase names such as PROVIDER_API_KEY, never the secret itself." })];
  return [Object.freeze({ code: "CONFIG_INVALID", severity: "error" as const, scope: "configuration" as const, path: "$", message })];
}

/** The files a run read; with the project's instructions for coding agents when it sent them, so a resume reads the same. */
function snapshotDigest(snapshot: RepositorySnapshot): string {
  return createHash("sha256").update(JSON.stringify(snapshot.instructions === undefined ? snapshot.files : { files: snapshot.files, instructions: snapshot.instructions })).digest("hex");
}

/** The files a check said a run reads, by path, and the project's instruction files it said are sent. */
export interface CheckedSelection { readonly files: readonly string[]; readonly instructions?: readonly string[] }

/** Refuses a snapshot that holds other files than the check showed (409). A file whose text alone changed is the same selection. */
function assertSelection(snapshot: RepositorySnapshot, checked: CheckedSelection): void {
  const differences = (now: readonly { readonly path: string }[], before: readonly string[]): readonly string[] => {
    const seen = new Set(before); const paths = new Set(now.map(({ path }) => path));
    return [...[...paths].filter((path) => !seen.has(path)).map((path) => `added ${path}`), ...before.filter((path) => !paths.has(path)).map((path) => `removed ${path}`)];
  };
  const changed = [...differences(snapshot.files, checked.files), ...checked.instructions === undefined ? [] : differences(snapshot.instructions ?? [], checked.instructions)];
  if (changed.length === 0) return;
  throw Object.assign(new Error(`SCOPE_SELECTION_CHANGED: the files this run would read changed since the check: ${changed.slice(0, CHANGED_FILES_NAMED).join(", ")}${changed.length > CHANGED_FILES_NAMED ? ` and ${changed.length - CHANGED_FILES_NAMED} more` : ""}. Check the project again, then start.`), { statusCode: 409 });
}

/** Files a refusal names before it says how many more changed. */
const CHANGED_FILES_NAMED = 10;

/**
 * The refusal of a run whose repository no longer holds the files it read (409): what to do, then how many files were
 * changed, added and removed since the run recorded its snapshot identity, naming the first ten. Observed live (October
 * 27, 2026, v0.3.1, macOS): five files of a ten-hour audit's scope were edited after it failed, its resume answered
 * `500 {"error":"REQUEST_FAILED"}` with a bare `RUN_REPOSITORY_CHANGED:<id>`, and the files had to be found with `find -newer`.
 */
async function repositoryChanged(store: RunStore, snapshot: RepositorySnapshot, advice: string): Promise<Error> {
  const identity = await readIncrementalArtifact<SnapshotIdentity>(store, SNAPSHOT_IDENTITY_KIND);
  const changes = identity === null ? null : snapshotChanges(identity, snapshot);
  const named = changes === null ? [] : [...changes.modified.map((path) => `changed ${path}`), ...changes.added.map((path) => `added ${path}`), ...changes.removed.map((path) => `removed ${path}`)];
  const counts = changes === null ? [] : ([[changes.modified.length, "changed"], [changes.added.length, "added"], [changes.removed.length, "removed"]] as const).filter(([count]) => count > 0).map(([count, word]) => `${count} ${word}`);
  // The instruction files are not in the snapshot's identity, so a change to one alone names no file.
  const files = named.length === 0 ? changes === null || snapshot.instructions === undefined ? "" : " Its source files are as they were, so one of the project's instruction files for coding agents (AGENTS.md, CLAUDE.md and the like) changed." : ` ${named.length} ${named.length === 1 ? "file" : "files"} changed since the run read them (${counts.join(", ")}): ${named.slice(0, CHANGED_FILES_NAMED).join(", ")}${named.length > CHANGED_FILES_NAMED ? ` and ${named.length - CHANGED_FILES_NAMED} more` : ""}`;
  return Object.assign(new Error(`RUN_REPOSITORY_CHANGED:${store.runId}: the repository no longer holds the files the run read. ${advice}${files}`), { statusCode: 409 });
}

function testingSnapshotOptions(config: RunConfig | undefined) {
  return config?.mode === "testing" ? { includeTestMetadata: true, additionalPaths: testingExecutionSchema.parse(config.workflow["testing"]).commands.map(({ evidence }) => evidence.path) } : {};
}

function auditorsFor(graph: RunnerGraph, config?: RunConfig) {
  const ids = auditorIdsFor(graph);
  if (config !== undefined) return ids.map((auditorId) => {
    const profile = config.models[auditorId];
    if (profile === undefined) throw new Error(`MODEL_PROFILE_REQUIRED:${auditorId}`);
    return { auditorId, independenceGroup: profile.independenceGroup, ruleIds: [] };
  });
  return DEFAULT_AUDITORS.filter(({ auditorId }) => ids.includes(auditorId));
}

async function replaySummary(store: RunStore): Promise<{ readonly replay?: unknown }> {
  const report = await replayReport(store);
  return report === null ? {} : { replay: report };
}

/** The contract a replay run resumes under; it must be intact and name the run's own source and mode. */
async function resumableReplayContract(store: RunStore, context: StoredRunContext): Promise<ReplayContract> {
  const contract = await readReplayContract(store);
  if (contract === null) throw Object.assign(new Error(`REPLAY_CONTRACT_ABSENT:${store.runId}`), { statusCode: 409 });
  if (contract.sourceRunId !== context.replaySourceRunId || contract.mode !== context.modelConfiguration?.mode) throw Object.assign(new Error(`REPLAY_CONTRACT_MISMATCH:${store.runId}`), { statusCode: 409 });
  return contract;
}

/** Legacy Audit overrides carry no `mode`; every other request names its replay contract. */
function parseReplayRequest(value: unknown): ReplayRequest {
  const candidate = typeof value === "object" && value !== null && !Array.isArray(value) && !Object.hasOwn(value, "mode") ? { mode: "audit", ...value } : value;
  const parsed = replayRequestSchema.safeParse(candidate);
  if (!parsed.success) throw Object.assign(new Error(`INVALID_REPLAY_REQUEST:${parsed.error.issues.map(({ path, message }) => `${path.join(".") || "$"}: ${message}`).join("; ")}`), { statusCode: 400 });
  return parsed.data;
}

/**
 * Testing replay chooses execution explicitly. A planning replay drops execution settings,
 * so its graph has no execute node. An execution replay takes its write authority only from
 * the replay request, never from the source run or a supplied configuration.
 */
function testingReplayConfiguration(config: RunConfig, execution: TestingReplayRequest["execution"]): RunConfig {
  const settings = testingExecutionSchema.parse(config.workflow["testing"]);
  const preset = presetOf(config);
  if (execution.mode === "plan") {
    const { goal, roles, commands } = settings;
    return runConfigSchema.parse({ ...config, workflow: { ...config.workflow, testing: { mode: "plan", goal, roles, commands }, ...(preset === undefined ? {} : { preset: "testing-plan" }) } });
  }
  if (settings.mode !== "execute") throw Object.assign(new Error("REPLAY_EXECUTION_CONFIGURATION_REQUIRED"), { statusCode: 400 });
  return runConfigSchema.parse({ ...config, workflow: { ...config.workflow, testing: { ...settings, execution: { ...settings.execution, authorization: execution.authorization } }, ...(preset === undefined ? {} : { preset: "testing-execute" }) } });
}

/** The protocol a new run would pin, resolved without writing anything. */
async function registryProtocolPin(selections: Readonly<Record<string, unknown>>, id: string, defaults: Readonly<Record<string, string>> = {}): Promise<ProtocolPin> {
  const selected = Object.hasOwn(selections, id) ? selections[id] : Object.hasOwn(defaults, id) ? defaults[id] : "1.0.0";
  if (typeof selected !== "string") throw new Error(`INVALID_PROTOCOL_SELECTION:${id}`);
  const protocol = await new ProtocolRegistry(bundledProtocolControlPlane()).resolve(id, selected);
  return { protocolVersion: protocol.protocolVersion, protocolHash: protocol.protocolHash };
}

/** The protocol a source run pinned, or null when it has no intact pinned copy. */
async function storedProtocolPin(store: RunStore, id: string): Promise<ProtocolPin | null> {
  const descriptor = (await store.listArtifacts()).find(({ kind }) => kind === `model-protocol-${id}`);
  if (descriptor === undefined) return null;
  try {
    const stored = await store.artifacts.get<{ protocolId?: unknown; protocolVersion?: unknown; protocolHash?: unknown; content?: unknown }>(descriptor.ref);
    if (stored.protocolId !== id || typeof stored.protocolVersion !== "string" || typeof stored.protocolHash !== "string" || typeof stored.content !== "string"
      || hashProtocolBytes(new TextEncoder().encode(stored.content)) !== stored.protocolHash) return null;
    return { protocolVersion: stored.protocolVersion, protocolHash: stored.protocolHash };
  } catch { return null; }
}

/**
 * Validate an explicit request to reuse the source run's approved requirements contract.
 * It must name the source's current contract, be fully approved, and be compatible with
 * the new run; otherwise the replay fails rather than silently re-deriving requirements.
 */
async function approvedRequirements(source: RunStore, sourceConfig: RunConfig, config: RunConfig, snapshot: RepositorySnapshot, stages: readonly StageDecision[], artifactId: string) {
  const conflict = (message: string) => Object.assign(new Error(message), { statusCode: 409 });
  const decision = stages.find(({ stage }) => stage === "requirements");
  if (decision?.decision !== "reuse") throw conflict(`REPLAY_REQUIREMENTS_CONTRACT_INCOMPATIBLE:${decision?.reasons.join(",") ?? "stage_absent"}`);
  const pin = await storedProtocolPin(source, "feature-requirements");
  if (pin === null) throw conflict("REPLAY_REQUIREMENTS_ARTIFACT_MISSING:protocol");
  const sourceSettings = featureExecutionSchema.parse(sourceConfig.workflow["feature"]);
  const settings = featureExecutionSchema.parse(config.workflow["feature"]);
  const readOnly = { async generate(): Promise<never> { throw new Error("REQUIREMENTS_READ_CANNOT_GENERATE"); } };
  let current;
  try { current = await new RequirementsCheckpoint(source, { mode: sourceSettings.mode, protocolVersion: pin.protocolVersion, protocolHash: pin.protocolHash, runtime: readOnly }).current(); }
  catch { throw conflict("REPLAY_REQUIREMENTS_ARTIFACT_MISSING:contract"); }
  if (current === null) throw conflict("REPLAY_REQUIREMENTS_CONTRACT_ABSENT");
  if (current.artifactId !== artifactId) throw conflict("REPLAY_REQUIREMENTS_CONTRACT_STALE");
  if (current.pendingAmbiguityIds.length > 0) throw conflict("REPLAY_REQUIREMENTS_NOT_APPROVED");
  // The same input identity the checkpoint itself enforces when it is opened.
  const repositorySummary = { fileCount: snapshot.files.length, snapshotDigest: snapshotDigest(snapshot), modelProfileId: settings.roles.requirements };
  const inputFingerprint = createHash("sha256").update(canonicalJson({ featureRequest: settings.request, repositorySummary, mode: settings.mode })).digest("hex");
  if (inputFingerprint !== current.inputFingerprint) throw conflict("REPLAY_REQUIREMENTS_CONTRACT_INCOMPATIBLE:input_changed");
  const artifacts = await source.listArtifacts();
  const read = async (kind: string): Promise<unknown> => {
    const descriptor = artifacts.find((item) => item.kind === kind);
    if (descriptor === undefined) throw conflict(`REPLAY_REQUIREMENTS_ARTIFACT_MISSING:${kind}`);
    try { return await source.artifacts.get<unknown>(descriptor.ref); }
    catch { throw conflict(`REPLAY_REQUIREMENTS_ARTIFACT_MISSING:${kind}`); }
  };
  const copies: { kind: string; value: unknown }[] = [];
  let next: string | null = current.artifactId;
  for (let depth = 0; next !== null; depth += 1) {
    const id: string = next;
    const version = artifacts.find((item) => item.artifactId === id);
    if (depth > 64 || version === undefined || !version.kind.startsWith("requirements-contract-version-")) throw conflict("REPLAY_REQUIREMENTS_LINEAGE_INVALID");
    const lineageKind = version.kind.replace("requirements-contract-version-", "requirements-contract-lineage-");
    const lineage = await read(lineageKind) as { artifactId?: unknown; parentArtifactId?: unknown };
    if (lineage.artifactId !== id || (lineage.parentArtifactId !== null && typeof lineage.parentArtifactId !== "string")) throw conflict("REPLAY_REQUIREMENTS_LINEAGE_INVALID");
    copies.unshift({ kind: version.kind, value: await read(version.kind) }, { kind: lineageKind, value: lineage });
    next = lineage.parentArtifactId as string | null;
  }
  const ledger = artifacts.some(({ kind }) => kind === "feature-requirements-revisions") ? await read("feature-requirements-revisions") : undefined;
  const approvedArtifactId = current.artifactId;
  return {
    async copyTo(store: RunStore): Promise<void> {
      for (const { kind, value } of copies) await store.publish(kind, value, "requirements");
      if (ledger !== undefined) await store.publish("feature-requirements-revisions", ledger, "feature");
      await store.publish("requirements-checkpoint-head", { artifactId: approvedArtifactId, inputFingerprint, protocolVersion: pin.protocolVersion, protocolHash: pin.protocolHash }, "requirements");
      const head = await new RequirementsCheckpoint(store, { mode: settings.mode, protocolVersion: pin.protocolVersion, protocolHash: pin.protocolHash, runtime: readOnly }).current();
      if (head?.artifactId !== approvedArtifactId || head.pendingAmbiguityIds.length > 0) throw new Error("REPLAY_REQUIREMENTS_COPY_MISMATCH");
      await store.publish("replay-requirements", { sourceRunId: source.runId, artifactId: approvedArtifactId, copiedArtifactKinds: copies.map(({ kind }) => kind) }, "requirements");
    },
  };
}

/**
 * The stored context with a model run's token limit raised. Only the limit changes, and only upwards: everything the
 * run has charged stays charged, and every other setting stays the one it started with.
 */
/** What a resume may change first: see `Orchestrator.resume`. */
export interface ResumeOptions {
  /** Who asked for the options, recorded with what they changed (`resume-changes`); arbitra has no accounts, so this names the way in. */
  readonly by?: string;
  readonly maximumTokens?: number; readonly leaveOut?: readonly string[]; readonly skipBelowPlanScope?: boolean; readonly reassign?: RoleReassignment; readonly addFallbacks?: AddedFallbacks; readonly maximumCostUsd?: Readonly<Record<string, number>> }

/** The run's record of what each accepted resume changed (artifact `resume-changes`), oldest first. */
export const RESUME_CHANGES_KIND = "resume-changes";

/**
 * Adds to the run's record what a resume changed of its limits, finders, roles and fallbacks, each from and to, with who
 * asked (review, December 12, 2026: a raised limit left no trace of its earlier value or of who raised it).
 */
async function recordResumeChanges(store: RunStore, by: string, before: StoredRunContext, after: StoredRunContext): Promise<void> {
  const execution = (context: StoredRunContext) => (context.modelConfiguration?.workflow["modelExecution"] ?? {}) as Record<string, unknown>;
  const options: readonly (readonly [string, (context: StoredRunContext) => unknown])[] = [
    ["maximumTokens", (context) => execution(context)["maximumTokens"] ?? null],
    ["maximumCostUsd", (context) => execution(context)["maximumCostUsd"] ?? null],
    ["leftOutFinders", (context) => context.leftOutFinders ?? []],
    ["belowPlanScope", (context) => context.modelConfiguration?.verification.belowPlanScope ?? null],
    ["roles", (context) => execution(context)["roles"] ?? null],
    ["fallbacks", (context) => execution(context)["fallbacks"] ?? null],
    ["models", (context) => Object.keys(context.modelConfiguration?.models ?? {}).sort()],
  ];
  const changed = options.flatMap(([option, read]) => {
    const from = read(before); const to = read(after);
    return JSON.stringify(from) === JSON.stringify(to) ? [] : [{ option, from, to }];
  });
  if (changed.length === 0) return;
  const recorded = (await store.listArtifacts()).find(({ kind }) => kind === RESUME_CHANGES_KIND);
  const earlier = recorded === undefined ? [] : (JSON.parse((await store.readArtifact(recorded.artifactId)).content) as { changes: unknown[] }).changes;
  // arbitra-determinism: allow -- when an operator's change was made, stamped at the composition boundary
  await store.publish(RESUME_CHANGES_KIND, { changes: [...earlier, { at: new Date().toISOString(), by, changed }] });
}

/**
 * Fallback routes a resume adds (`addFallbacks`): profiles under new names with their endpoints, and the profile each
 * named one goes on to when its account runs out. Profiles, endpoints and fallbacks already in the run stay as they are.
 */
export interface AddedFallbacks {
  readonly fallbacks: Readonly<Record<string, string>>;
  readonly models?: Readonly<Record<string, unknown>>;
  readonly endpoints?: readonly { readonly id: string }[];
  readonly modelEndpoints?: Readonly<Record<string, string>>;
}

/**
 * Roles given to model profiles the resume adds (`reassign`): a stage not yet started may run on another route, such as
 * the owner's Claude subscription instead of API credit. Profiles and endpoints already in the run stay as they are.
 */
export interface RoleReassignment {
  readonly roles: Readonly<Record<string, string>>;
  readonly models?: Readonly<Record<string, unknown>>;
  readonly endpoints?: readonly { readonly id: string }[];
  readonly modelEndpoints?: Readonly<Record<string, string>>;
}

/** The profile each use of a role resolves to, and the graph node that makes the calls. */
function roleUses(roles: AuditRoles, auditorIds: readonly string[], models: Parameters<typeof answerCheckerProfile>[2]): readonly { readonly use: string; readonly node: string; readonly profile: string | undefined }[] {
  return [
    { use: "merger", node: "consensus", profile: mergerProfile(roles) },
    { use: "verifier", node: "verification", profile: roles.verifier },
    { use: "mediumVerifier", node: "verification", profile: checkerProfile(roles, "medium") },
    { use: "secondOpinion", node: "verification", profile: secondOpinionProfile(roles, auditorIds, models).profile },
    { use: "planner", node: "planner", profile: roles.planner },
    { use: "critic", node: "planner", profile: roles.critic },
    { use: "critiqueChecker", node: "planner", profile: roles.critiqueChecker },
    { use: "answerChecker", node: "planner", profile: answerCheckerProfile(roles, auditorIds, models) },
    { use: "variantSearcher", node: VARIANT_SEARCH_NODE_ID, profile: roles.variantSearcher },
  ];
}

/**
 * The context of a model audit whose roles `reassign` gives to profiles it adds. A role whose stage has started keeps
 * its profile, and so does every use another role's default makes of it (the merger is the verifier unless named), so
 * no recorded answer changes its model. Observed live (memoria, November 11, 2026): the API credit ran out before the
 * plan, while the owner's Claude subscription had room for it.
 */
async function reassignedRoles(store: RunStore, context: StoredRunContext, auditorIds: readonly string[], reassign: RoleReassignment): Promise<StoredRunContext> {
  const configuration = context.modelConfiguration;
  if (configuration?.mode !== "audit") throw Object.assign(new Error("REASSIGN_NEEDS_MODEL_AUDIT"), { statusCode: 409 });
  const execution = providerExecutionSchema.parse(configuration.workflow["modelExecution"]);
  if (execution.roles === undefined) throw Object.assign(new Error("MODEL_EXECUTION_ROLES_REQUIRED"), { statusCode: 409 });
  const added = reassign.models ?? {};
  const replaced = [...Object.keys(added).filter((id) => Object.hasOwn(configuration.models, id)), ...(reassign.endpoints ?? []).map(({ id }) => id).filter((id) => execution.endpoints.some((endpoint) => endpoint.id === id)),
    ...Object.keys(reassign.modelEndpoints ?? {}).filter((id) => !Object.hasOwn(added, id))];
  if (replaced.length > 0) throw Object.assign(new Error(`REASSIGN_REPLACES_PROFILE: ${replaced.join(", ")} is already in the run; add a profile under a new name`), { statusCode: 400 });
  const roles = { ...execution.roles, ...reassign.roles } as AuditRoles;
  const endpointIds = new Set([...execution.endpoints, ...(reassign.endpoints ?? [])].map(({ id }) => id));
  for (const id of Object.keys(added)) if (!endpointIds.has(reassign.modelEndpoints?.[id] ?? "")) throw Object.assign(new Error(`REASSIGN_ENDPOINT_REQUIRED:${id}`), { statusCode: 400 });
  const next = runConfigSchema.parse({ ...configuration, models: { ...configuration.models, ...added },
    workflow: { ...configuration.workflow, modelExecution: { ...configuration.workflow["modelExecution"] as object, endpoints: [...execution.endpoints, ...(reassign.endpoints ?? [])], modelEndpoints: { ...execution.modelEndpoints, ...reassign.modelEndpoints }, roles } } });
  providerExecutionSchema.parse(next.workflow["modelExecution"]);
  for (const id of Object.values(roles)) if (id !== undefined && !Object.hasOwn(next.models, id)) throw Object.assign(new Error(`MODEL_PROFILE_REQUIRED:${id}`), { statusCode: 400 });
  const started = new Set((await store.loadEvents()).flatMap((event) => event.t === "node_dispatched" ? [event.nodeId] : []));
  const after = roleUses(roles, auditorIds, next.models);
  const moved = roleUses(execution.roles, auditorIds, configuration.models).filter(({ use, node, profile }) => started.has(node) && after.find((entry) => entry.use === use)?.profile !== profile);
  if (moved.length > 0) throw Object.assign(new Error(`REASSIGN_STAGE_STARTED: ${moved.map(({ use, node }) => `${use} (${node})`).join(", ")} has started and keeps its profile`), { statusCode: 409 });
  const reassigned: StoredRunContext = { ...context, modelConfiguration: next };
  return reassigned;
}

/**
 * The context of a run that goes on to the fallbacks `added` names. A fallback chooses which route answers a call, not
 * what the call asks (it is outside every activity's identity), so no recorded answer changes and a run of any mode may
 * take one at any stage, where `reassign` moves only an Audit's roles not yet started. Observed live (a Feature run,
 * December 2, 2026): the planner's subscription ran out for the week between two parts of its plan, while API credit for
 * the same model had room, and the owner's other subscription had room for another.
 */
function withAddedFallbacks(context: StoredRunContext, added: AddedFallbacks): StoredRunContext {
  const configuration = context.modelConfiguration;
  if (configuration === undefined) throw Object.assign(new Error("RUN_HAS_NO_MODEL_EXECUTION"), { statusCode: 409 });
  const raw = configuration.workflow["modelExecution"] as Record<string, unknown>;
  const execution = providerExecutionSchema.parse(raw);
  const models = added.models ?? {};
  const replaced = [...Object.keys(models).filter((id) => Object.hasOwn(configuration.models, id)),
    ...(added.endpoints ?? []).map(({ id }) => id).filter((id) => execution.endpoints.some((endpoint) => endpoint.id === id)),
    ...Object.keys(added.modelEndpoints ?? {}).filter((id) => !Object.hasOwn(models, id)),
    ...Object.keys(added.fallbacks).filter((id) => Object.hasOwn(execution.fallbacks ?? {}, id))];
  if (replaced.length > 0) throw Object.assign(new Error(`FALLBACK_REPLACES: ${[...new Set(replaced)].join(", ")} is already in the run; add a profile under a new name, and a fallback only to a profile that has none`), { statusCode: 400 });
  const next = runConfigSchema.safeParse({ ...configuration, models: { ...configuration.models, ...models },
    workflow: { ...configuration.workflow, modelExecution: { ...raw, endpoints: [...execution.endpoints, ...(added.endpoints ?? [])], modelEndpoints: { ...execution.modelEndpoints, ...added.modelEndpoints }, fallbacks: { ...execution.fallbacks, ...added.fallbacks } } } });
  const parsed = next.success ? providerExecutionSchema.safeParse(next.data.workflow["modelExecution"]) : next;
  if (!next.success || !parsed.success) {
    const issues = (next.success ? parsed : next).error?.issues ?? [];
    throw Object.assign(new Error(`INVALID_FALLBACK: ${issues.map(({ path, message }) => `${path.join(".")}: ${message}`).join("; ")}`), { statusCode: 400 });
  }
  const routed: StoredRunContext = { ...context, modelConfiguration: next.data };
  return routed;
}

/**
 * The context of a model audit whose verifier is no longer asked about issues below the plan's minimum severity
 * (`verification.belowPlanScope: "skip"`). Answers already given are kept; the questions are bound to their issue, so
 * no other answer changes. Observed live (memoria, November 11, 2026): 684 issues went to an API-billed verifier at
 * about $0.25 each, low ones among them, and the credit left would not reach the plan.
 */
function skippedBelowPlanScope(context: StoredRunContext): StoredRunContext {
  const configuration = context.modelConfiguration;
  const scope = (configuration?.workflow["modelExecution"] as { planScope?: { minimumSeverity?: unknown } } | undefined)?.planScope;
  if (configuration === undefined || typeof scope?.minimumSeverity !== "string") throw Object.assign(new Error("RUN_HAS_NO_PLAN_SCOPE: the run plans issues of every severity"), { statusCode: 409 });
  const skipped: StoredRunContext = { ...context, modelConfiguration: { ...configuration, verification: { ...configuration.verification, belowPlanScope: "skip" } } };
  return skipped;
}

/**
 * The context of a model audit resumed without the finders `leaveOut` names, added to any left out before. Two finders
 * at least stay, so findings are still reviewed by another.
 */
function finderLeftOut(context: StoredRunContext, auditorIds: readonly string[], leaveOut: readonly string[]): StoredRunContext {
  if (context.modelConfiguration?.mode !== "audit") throw Object.assign(new Error("LEAVE_OUT_NEEDS_MODEL_AUDIT"), { statusCode: 409 });
  const unknown = leaveOut.filter((id) => !auditorIds.includes(id));
  if (unknown.length > 0) throw Object.assign(new Error(`LEAVE_OUT_UNKNOWN_FINDER: ${unknown.join(", ")} is not a finder of this run (${auditorIds.join(", ")})`), { statusCode: 400 });
  const leftOut = [...new Set([...(context.leftOutFinders ?? []), ...leaveOut])].sort();
  if (auditorIds.length - leftOut.length < 2) throw Object.assign(new Error("LEAVE_OUT_TOO_MANY: two finders at least must stay"), { statusCode: 400 });
  // A finder that also plans, checks or critiques is needed after discovery; the run is configured again for that.
  const roles = Object.entries((context.modelConfiguration.workflow["modelExecution"] as { roles?: Record<string, unknown> } | undefined)?.roles ?? {}).filter(([, id]) => typeof id === "string" && leftOut.includes(id));
  if (roles.length > 0) throw Object.assign(new Error(`LEAVE_OUT_HOLDS_ROLE: ${roles.map(([role, id]) => `${String(id)} is the run's ${role}`).join(", ")}`), { statusCode: 409 });
  const left: StoredRunContext = { ...context, leftOutFinders: leftOut };
  return left;
}

/**
 * The context of a run whose API profiles a resume gives new dollar caps (`maximumCostUsd`), each set as given; the
 * others stay. A profile paused at its cap goes on once its spend is below the new one (see ModelRoutes).
 */
function raisedCostCaps(context: StoredRunContext, caps: Readonly<Record<string, number>>): StoredRunContext {
  const configuration = context.modelConfiguration;
  const execution = configuration?.workflow["modelExecution"] as Record<string, unknown> | undefined;
  if (configuration === undefined || execution === undefined) throw Object.assign(new Error("RUN_HAS_NO_MODEL_EXECUTION"), { statusCode: 409 });
  const next = { ...execution, maximumCostUsd: { ...execution["maximumCostUsd"] as Record<string, number> | undefined, ...caps } };
  const parsed = providerExecutionSchema.safeParse(next);
  if (!parsed.success) throw Object.assign(new Error(`INVALID_COST_CAP: ${parsed.error.issues.map(({ path, message }) => `${path.join(".")}: ${message}`).join("; ")}`), { statusCode: 400 });
  const raised: StoredRunContext = { ...context, modelConfiguration: { ...configuration, workflow: { ...configuration.workflow, modelExecution: next } } };
  return raised;
}

function raisedTokenLimit(context: StoredRunContext, maximumTokens: number): StoredRunContext {
  const configuration = context.modelConfiguration;
  const execution = configuration?.workflow["modelExecution"] as { maximumTokens?: unknown } | undefined;
  if (configuration === undefined || execution === undefined || typeof execution.maximumTokens !== "number") throw Object.assign(new Error("RUN_HAS_NO_TOKEN_LIMIT"), { statusCode: 409 });
  if (!Number.isSafeInteger(maximumTokens) || maximumTokens <= execution.maximumTokens) throw Object.assign(new Error(`TOKEN_LIMIT_NOT_RAISED: the run's limit is ${execution.maximumTokens}`), { statusCode: 400 });
  const raised: StoredRunContext = { ...context, modelConfiguration: { ...configuration, workflow: { ...configuration.workflow, modelExecution: { ...execution, maximumTokens } } } };
  return raised;
}
