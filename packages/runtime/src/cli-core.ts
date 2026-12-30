import { RUN_STATES } from "@arbitra/core/runner/events.js";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { RunConfig } from "@arbitra/schemas/config.js";
import type { ReplayRequest } from "@arbitra/schemas/replay.js";
import type { BatchResolutionRequest } from "@arbitra/schemas/provider-execution.js";
import { PLAN_QUESTIONS_CHECKPOINT_ID } from "@arbitra/schemas/checkpoint-policy.js";
import type { AuditReplayOverrides, Orchestrator } from "./orchestrator.js";
import { PreflightError } from "./preflight.js";
import { PRESET_ALIASES } from "./graphs.js";

/** Whether a preset name, or its earlier name, is the three-finder audit. */
const threeFinders = (preset: string): boolean => (Object.hasOwn(PRESET_ALIASES, preset) ? PRESET_ALIASES[preset] : preset) === "audit-three-finders";
import { withIncrementalBase } from "./incremental-audit.js";
import { applyTestingChangeSet, ChangeSetApplicationError } from "./testing-change-set.js";

export interface CoreCommandResult {
  readonly disposition: "passed" | "failed" | "system_failure" | "suspended" | "unknown";
  readonly reasons?: readonly string[];
  readonly value?: unknown;
}

export type WorkflowCliRequest =
  | { readonly action: "list" }
  | { readonly action: "show"; readonly graphId: string; readonly version?: string }
  | { readonly action: "validate" | "save"; readonly graphPath: string; readonly configurationId?: string; readonly parentVersion?: string; readonly authorize: readonly string[] };

export type AuditCliTarget = Readonly<
  { kind: "full" }
  | { kind: "module"; moduleId: string }
  | { kind: "diff"; target: "staged" | "working_tree" | "range"; base?: string; head?: string; range?: string }
>;

/** SyntaxError can quote a fragment of the file, including a truncated secret. */
async function readOperatorJson(path: string): Promise<unknown> {
  const contents = await readFile(resolve(path), "utf8");
  try { return JSON.parse(contents) as unknown; }
  catch (error) {
    if (error instanceof SyntaxError) throw new Error(`INVALID_JSON_FILE:${path}`);
    throw error;
  }
}

/**
 * The CLI's port, satisfied by the one orchestrator.
 *
 * Every command maps a domain outcome onto a disposition and lets `exitPolicy` turn that
 * into the process exit code. Nothing here re-derives a gate: the gate is the
 * orchestrator's, so CI and the UI cannot disagree about whether a run passed.
 */
export function orchestratorCore(orchestrator: Orchestrator) {
  const load = async (configPath: string): Promise<RunConfig> => {
    const parsed = await readOperatorJson(configPath);
    return orchestrator.configurations.validate(parsed);
  };

  const statePolicy = async (runId: string, recorded: string) => {
    const state = RUN_STATES.find((candidate) => candidate === recorded);
    const reasons = [`run_${recorded.toLowerCase()}`];
    switch (state) {
      case "COMPLETED": return { disposition: "passed", reasons: [] } as const;
      case "FAILED": {
        const gate = await orchestrator.gate(runId);
        if (gate.reasons.some((reason) => reason.startsWith("checkpoint_rejected:") || reason.startsWith("gate_failed:"))) {
          return { disposition: "failed", reasons: gate.reasons, gateStatus: gate.gateStatus } as const;
        }
        return { disposition: "system_failure", reasons } as const;
      }
      case "CREATED": case "SNAPSHOTTED": case "PREFLIGHT_COMPLETE": case "DISCOVERY_RUNNING":
      case "DISCOVERY_COMPLETE": case "CLUSTERED": case "PEER_REVIEW_RUNNING": case "CONSENSUS_PRELIMINARY":
      case "VERIFYING": case "CONSENSUS_COMPLETE": case "PLANNING": case "PLAN_REVIEW": case "PLAN_REVISION":
      case "COMPILED": case "BLOCKED": case "CANCELLED": case "SUSPENDED_BUDGET": case "SUSPENDED_RATE_LIMIT":
        return { disposition: "suspended", reasons } as const;
      case undefined: return { disposition: "system_failure", reasons } as const;
      default: return state satisfies never;
    }
  };

  const completed = async (runId: string, state: string): Promise<CoreCommandResult> => {
    if (state !== "COMPLETED") {
      const policy = await statePolicy(runId, state);
      const resource = await orchestrator.status(runId);
      return { disposition: policy.disposition, reasons: policy.reasons,
        value: policy.disposition === "failed" ? { ...resource, gateStatus: policy.gateStatus } : resource };
    }
    const gate = await orchestrator.gate(runId);
    return {
      disposition: gate.gateStatus === "passed" ? "passed" : "failed",
      reasons: gate.reasons,
      value: { runId, state, gateStatus: gate.gateStatus, summary: await orchestrator.summary(runId) },
    };
  };

  /** A start refused by the preflight is a system failure that names each error; nothing was started. */
  const preflighted = async (start: () => Promise<CoreCommandResult>): Promise<CoreCommandResult> => {
    try { return await start(); }
    catch (error) {
      if (!(error instanceof PreflightError)) throw error;
      return { disposition: "system_failure", reasons: ["preflight_failed", ...error.diagnostics.filter(({ severity }) => severity === "error").map(({ code }) => code)], value: { diagnostics: error.diagnostics } };
    }
  };

  return {
    async applyRequirementsRevision(runId: string, artifactId: string): Promise<CoreCommandResult> {
      return { disposition: "passed", value: await orchestrator.applyRequirementsRevision(runId, artifactId) };
    },
    /** Record one decision for the current version of a generic human checkpoint. For the
     * plan-questions checkpoint, `decision` is a JSON file of `{"answers": [{questionId, answer} or {questionId, choice}],
     * "acceptSuggested": true}`; with `acceptSuggested`, `answers` may be left out. */
    async respondCheckpoint(runId: string, checkpointId: string, version: string, decision: string): Promise<CoreCommandResult> {
      if (checkpointId !== PLAN_QUESTIONS_CHECKPOINT_ID) return { disposition: "passed", value: await orchestrator.respondCheckpoint(runId, checkpointId, { version, decision }) };
      const file: unknown = await readOperatorJson(decision);
      const { answers, acceptSuggested } = typeof file === "object" && file !== null && !Array.isArray(file) ? file as { answers?: unknown; acceptSuggested?: unknown } : { answers: undefined, acceptSuggested: undefined };
      return { disposition: "passed", value: await orchestrator.respondCheckpoint(runId, checkpointId, { version, answers: answers ?? (acceptSuggested === true ? [] : undefined), ...(acceptSuggested === undefined ? {} : { acceptSuggested }) }) };
    },
    /** The run's batch submissions. Unresolved uncertain submissions suspend (exit 3) until an operator decides. */
    async batches(runId: string): Promise<CoreCommandResult> {
      const view = await orchestrator.batchSubmissions(runId);
      const pending = view.submissions.filter(({ resolvable }) => resolvable).map(({ id }) => `batch_submission_uncertain:${id}`);
      return { disposition: pending.length === 0 ? "passed" : "suspended", reasons: pending, value: view };
    },
    /** One versioned decision for an uncertain batch submission; the same body `POST /runs/:id/batches/:submissionId/resolve` accepts. */
    async resolveBatch(runId: string, submissionId: string, request: BatchResolutionRequest): Promise<CoreCommandResult> {
      return { disposition: "passed", value: await orchestrator.resolveBatchSubmission(runId, submissionId, request) };
    },
    /** The same list, show, validate and save the HTTP workflow routes expose. */
    async workflow(request: WorkflowCliRequest): Promise<CoreCommandResult> {
      if (request.action === "list") return { disposition: "passed", value: await orchestrator.listWorkflowGraphs() };
      if (request.action === "show") return { disposition: "passed", value: request.version === undefined ? await orchestrator.workflowGraphVersions(request.graphId) : await orchestrator.workflowGraph(request.graphId, request.version) };
      const graph: unknown = await readOperatorJson(request.graphPath);
      const body = { graph, authorize: request.authorize, ...(request.configurationId === undefined ? {} : { configurationId: request.configurationId }) };
      const validation = await orchestrator.validateWorkflowGraph(body);
      if (!validation.valid) return { disposition: "failed", reasons: [...new Set(validation.diagnostics.map(({ code }) => code))], value: validation };
      if (request.action === "validate") return { disposition: "passed", reasons: [], value: validation };
      return { disposition: "passed", reasons: [], value: await orchestrator.saveWorkflowGraph({ ...body, parentVersion: request.parentVersion ?? null }) };
    },
    async requirements(runId: string): Promise<CoreCommandResult> {
      return { disposition: "passed", value: await orchestrator.requirements(runId) };
    },
    async approveRequirements(runId: string, artifactId: string, ambiguityIds: readonly string[]): Promise<CoreCommandResult> {
      return { disposition: "passed", value: await orchestrator.approveRequirements(runId, { artifactId, ambiguityIds }) };
    },
    async reviseRequirements(runId: string, artifactId: string, draftPath: string): Promise<CoreCommandResult> {
      const draft: unknown = await readOperatorJson(draftPath);
      return { disposition: "passed", value: await orchestrator.reviseRequirements(runId, artifactId, draft) };
    },
    /** Configuration errors fail validation; environment readiness is reported alongside. */
    async validate(configPath: string): Promise<CoreCommandResult> {
      let parsed: unknown;
      try { parsed = await readOperatorJson(configPath); }
      catch (error) {
        return { disposition: "failed", reasons: ["invalid_configuration"], value: { valid: false, message: describe(error) } };
      }
      const report = await orchestrator.preflight(parsed);
      const codes = report.diagnostics.filter(({ severity, scope }) => severity === "error" && scope === "configuration").map(({ code }) => code);
      return { disposition: report.valid ? "passed" : "failed", reasons: report.valid ? [] : ["invalid_configuration", ...codes], value: report };
    },

    async estimate(configPath: string): Promise<CoreCommandResult> {
      return { disposition: "passed", reasons: [], value: await orchestrator.estimate(await load(configPath)) };
    },

    /** `options.incremental` is the same request `POST /runs` accepts; it overrides the configuration's. */
    async run(configPath: string, options: { readonly incremental?: { readonly baseRunId: string } } = {}): Promise<CoreCommandResult> {
      return preflighted(async () => {
        const { runId, state } = await orchestrator.run(withIncrementalBase(await load(configPath), options.incremental));
        return completed(runId, state);
      });
    },

    /**
     * `start-incremental <base-run-id>`: the new Audit `POST /runs/:id/incremental` starts, waited for as `run` waits.
     * It takes the base's own settings and folder, where `run <config> --incremental` takes a configuration file and
     * audits the folder the CLI is opened in: a run started in the app has no such file, and its project is another folder.
     */
    async startIncremental(baseRunId: string): Promise<CoreCommandResult> {
      return preflighted(async () => {
        const { runId } = await orchestrator.startIncremental(baseRunId);
        return completed(runId, (await orchestrator.wait(runId)).state);
      });
    },

    /** `audit --preset ... --full` runs the preset without a saved configuration file. */
    async audit(request: { readonly preset: string; readonly target: AuditCliTarget }): Promise<CoreCommandResult> {
      const config = orchestrator.configurations.validate({
        schemaVersion: 1,
        mode: "audit",
        scope: request.target.kind === "diff"
          ? { kind: "diff", diffMode: request.target.target, ...(request.target.range === undefined ? { base: request.target.base ?? "origin/main", head: request.target.head ?? "HEAD" } : { revisionRange: request.target.range }) }
          : request.target.kind === "module" ? { kind: "module", modules: [request.target.moduleId] } : { kind: "repository" },
        // Three finders review every issue, as audit-deep (their earlier name) did; scripted detectors read no depth.
        auditDepth: request.preset === "diff-fast" ? "fast" : threeFinders(request.preset) ? "deep" : "balanced",
        consensusPolicy: request.preset === "diff-fast" ? "minimal" : threeFinders(request.preset) ? "full" : "risk_weighted",
        // One review round: what it leaves undecided goes to verification, not to another round.
        maxConsensusRounds: request.preset === "diff-fast" ? 0 : 1,
        verification: {}, models: {}, harness: { mode: "canonical" },
        workflow: { preset: request.preset },
        budgets: {}, security: {}, protocols: {}, promptOverrides: {}, contextPolicies: {},
      });
      const { runId, state } = await orchestrator.run(config);
      const result = await completed(runId, state);
      // No models are configured, so the auditors are the scripted detectors; the result says so and where a model audit starts.
      const value = typeof result.value === "object" && result.value !== null ? result.value : {};
      return { ...result, value: { ...value, execution: { auditors: "scripted detectors", modelCalls: 0, preset: request.preset, modelAudit: "arbitra run <config> with models set in workflow.modelExecution (docs/setup.md, \"Preparing a live run\"), or New run in the app" } } };
    },

    async status(runId: string): Promise<CoreCommandResult> {
      const resource = await orchestrator.status(runId);
      const { disposition, reasons } = await statePolicy(runId, resource.state);
      return { disposition, reasons, value: resource };
    },

    async resume(runId: string): Promise<CoreCommandResult> {
      await orchestrator.resume(runId);
      return completed(runId, (await orchestrator.wait(runId)).state);
    },

    async replay(runId: string, overrides: AuditReplayOverrides): Promise<CoreCommandResult> {
      const replayed = await orchestrator.replay(runId, overrides);
      return completed(replayed.runId, replayed.state);
    },

    /** A mode-specific replay request read from a JSON file; the same request the HTTP route accepts. */
    async replayRequest(runId: string, requestPath: string): Promise<CoreCommandResult> {
      const request: unknown = await readOperatorJson(requestPath);
      const replayed = await orchestrator.replay(runId, request as ReplayRequest);
      return completed(replayed.runId, replayed.state);
    },

    /** Reuse decisions, saved work and coverage of an incremental Audit run. */
    async incremental(runId: string): Promise<CoreCommandResult> {
      const report = await orchestrator.incrementalReport(runId);
      return { disposition: report.coverage.degradedVersusFullRun ? "failed" : "passed", reasons: report.coverage.degradedVersusFullRun ? ["incremental_coverage_degraded"] : [], value: report };
    },

    /**
     * The only path that writes a verified Testing change set outside the run. The target is
     * named explicitly. Each baseline is rechecked, though a replacement can still race
     * an edit between the final hash and rename. Partial results are safe to retry.
     */
    async applyChanges(runId: string, targetDirectory: string): Promise<CoreCommandResult> {
      if (targetDirectory.trim() === "") throw new Error("TESTING_CHANGE_SET_TARGET_REQUIRED");
      const verified = await orchestrator.testingChangeSet(runId);
      try {
        return { disposition: "passed", reasons: [], value: { runId, changeSetArtifactId: verified.changeSetArtifactId, ...await applyTestingChangeSet(verified.changeSet, resolve(targetDirectory)) } };
      } catch (error) {
        if (!(error instanceof ChangeSetApplicationError)) throw error;
        const { applied, remaining } = error.progress;
        const message = [error.message, `Applied: ${applied.map(({ path }) => path).join(", ") || "none"}`, `Remaining: ${remaining.join(", ") || "none"}`].join("\n");
        const value = { runId, changeSetArtifactId: verified.changeSetArtifactId, ...error.progress, message };
        if (error.progress.stale.length > 0) return { disposition: "failed", reasons: ["stale_destination"], value };
        return { disposition: "system_failure", reasons: ["change_set_write_failed"], value };
      }
    },

    async diff(runA: string, runB: string): Promise<CoreCommandResult> {
      return { disposition: "passed", reasons: [], value: await orchestrator.diff(runA, runB) };
    },

    async trace(runId: string): Promise<CoreCommandResult> {
      return { disposition: "passed", reasons: [], value: { runId, artifacts: await orchestrator.artifacts(runId) } };
    },

    async exportRun(runId: string, format: "json"): Promise<CoreCommandResult> {
      const artifacts = await orchestrator.artifacts(runId);
      const contents = await Promise.all(artifacts.map(async ({ artifactId, kind }) => [kind, await orchestrator.artifact(runId, artifactId)] as const));
      return { disposition: "passed", reasons: [], value: { runId, format, artifacts: Object.fromEntries(contents) } };
    },

    async report(runId: string): Promise<CoreCommandResult> {
      const gate = await orchestrator.gate(runId);
      return { disposition: gate.gateStatus === "passed" ? "passed" : "failed", reasons: gate.reasons, value: await orchestrator.summary(runId) };
    },
  };
}

function describe(error: unknown): string { return error instanceof Error ? error.message : String(error); }
