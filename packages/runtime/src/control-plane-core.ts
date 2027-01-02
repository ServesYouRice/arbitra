import { canonicalJson } from "@arbitra/persistence/canonical-json.js";
import { assertResumeBody } from "@arbitra/schemas/http-control-plane";
import { queryActivityTraces } from "@arbitra/persistence/metrics/query.js";
import { protocolIdentity } from "@arbitra/persistence/index-db/rebuild.js";
import { CrossProtocolComparisonError } from "@arbitra/persistence/metrics/queries.js";
import { realpath, stat } from "node:fs/promises";
import { resolve } from "node:path";
import type { RunConfig } from "@arbitra/schemas/config.js";
import type { Orchestrator, AddedFallbacks, CheckedSelection, RoleReassignment } from "./orchestrator.js";
import { withIncrementalBase } from "./incremental-audit.js";
import type { SeenOwner } from "./run-lease.js";

/**
 * The server's port, satisfied by the same orchestrator the CLI uses.
 *
 * Route handlers stay thin on purpose: every decision below is the orchestrator's, so the
 * localhost UI and a CI invocation observe one run lifecycle, not two.
 */
export function controlPlaneCore(orchestrator: Orchestrator) {
  let selectedRepository = orchestrator.repository;
  const named = (body: unknown): { name: string; config: unknown } => {
    const value = body as { name?: unknown; config?: unknown } | undefined;
    if (typeof value?.name !== "string") throw new Error("CONFIGURATION_NAME_REQUIRED");
    return { name: value.name, config: value.config };
  };

  const configured = async (body: unknown): Promise<{ config: Awaited<ReturnType<Orchestrator["configurations"]["load"]>>["config"]; repository: string }> => {
    const request = body as { configurationId?: unknown; repository?: unknown; incremental?: unknown } | undefined;
    if (typeof request?.configurationId !== "string") throw new Error("CONFIGURATION_ID_REQUIRED");
    if (request.repository !== undefined && typeof request.repository !== "string") throw new Error("REPOSITORY_PATH_REQUIRED");
    const repository = request.repository === undefined ? selectedRepository : await repositoryPath(request.repository);
    // An explicit incremental request overrides the saved configuration's, exactly as the CLI flag does.
    return { config: withIncrementalBase((await orchestrator.configurations.load(request.configurationId)).config, request.incremental), repository };
  };

  return {
    configurations: {
      list: () => orchestrator.configurations.list(),
      save: async (body: unknown) => { const { name, config } = named(body); return orchestrator.configurations.save(name, config); },
      load: (id: string) => orchestrator.configurations.load(id),
      update: async (id: string, body: unknown) => { const { name, config } = named(body); return orchestrator.configurations.update(id, name, config); },
      duplicate: async (id: string, body: unknown) => orchestrator.configurations.duplicate(id, named({ ...(body as object), config: null }).name),
      validate: (body: unknown) => orchestrator.validate(body),
      export: async (id: string) => JSON.parse(await orchestrator.configurations.export(id)) as unknown,
    },

    repositories: {
      // The control plane is localhost-only and read-only, so selecting a repository just
      // records the path the operator named; it never writes to it.
      select: async (body: unknown) => {
        const path = (body as { path?: unknown } | undefined)?.path;
        selectedRepository = await repositoryPath(path);
        return Object.freeze({ repository: selectedRepository, selected: true });
      },
      /** The repository a run reads when its request names none. */
      selected: async () => Object.freeze({ repository: selectedRepository }),
    },

    runs: {
      list: () => orchestrator.listRuns(),
      overview: (id: string) => orchestrator.overview(id),
      estimate: async (body: unknown) => { const request = await configured(body); return orchestrator.estimate(request.config, request.repository); },
      /**
       * Everything checkable about an unsaved configuration before a run exists: the
       * orchestrator's preflight, and for a valid configuration the estimate over the
       * repository it would read. Nothing is saved and no run is created.
       */
      preflight: async (body: unknown) => {
        const request = body as { config?: unknown; repository?: unknown } | undefined;
        const repository = request?.repository === undefined ? selectedRepository : await repositoryPath(request.repository);
        const report = await orchestrator.preflight(request?.config);
        if (!report.valid) return Object.freeze({ ...report, repository, estimate: null, estimateError: null });
        try { return Object.freeze({ ...report, repository, estimate: await orchestrator.estimate(request?.config as RunConfig, repository), estimateError: null }); }
        // The estimate reads the snapshot a run would read, so a refused snapshot refuses the run too: the check must
        // not say ready above it (inventory, October 25, 2026: "ready to start" over REPOSITORY_FILE_LIMIT_EXCEEDED).
        catch (error) {
          const estimateError = error instanceof Error ? error.message : String(error);
          // A scope over the file limit says how many files each folder holds, so the person can leave some out until it fits.
          const folders = estimateError.startsWith("REPOSITORY_FILE_LIMIT_EXCEEDED:") ? await orchestrator.sourceFolders(request?.config as RunConfig, repository).catch(() => null) : null;
          return Object.freeze({ ...report, ready: false, repository, estimate: null, estimateError, ...(folders === null ? {} : { folders }) });
        }
      },
      // `selection` is what the page's check showed; a run that would read other files is refused before it exists.
      start: async (body: unknown) => {
        // configured loads and validates once. Dispatch that exact object, even if the saved ID changes again.
        const { config, repository } = await configured(body);
        const { checkedConfig, selection } = body as { checkedConfig?: unknown; selection?: CheckedSelection };
        if (checkedConfig !== undefined) {
          let matches: boolean;
          try { matches = canonicalJson(orchestrator.configurations.validate(checkedConfig)) === canonicalJson(config); }
          catch { throw Object.assign(new Error("INVALID_CHECKED_CONFIGURATION"), { statusCode: 400 }); }
          if (!matches) throw Object.assign(new Error("CONFIGURATION_CHANGED: The saved configuration changed since the check. Check the lineup again, then start."), { statusCode: 409 });
        }
        return orchestrator.start(config, repository, selection);
      },
      status: (id: string) => orchestrator.status(id),
      // arbitra has no accounts: whoever changes a run's limits on a resume came through the control plane (web app or HTTP API).
      resume: (id: string, body?: unknown) => {
        const options = { ...raisedLimit(body), ...leftOut(body), ...belowPlanScope(body), ...reassigned(body), ...addedFallbacks(body), ...costCaps(body) };
        assertResumeBody(body);
        return orchestrator.resume(id, { by: "operator", ...options });
      },
      // The route's schema has checked the body: the owner the page showed.
      takeOver: (id: string, body: unknown) => orchestrator.takeOver(id, body as SeenOwner),
      events: (id: string) => orchestrator.events(id),
      cancel: async (id: string) => orchestrator.cancel(id),
      respondCheckpoint: (id: string, checkpointId: string, body: unknown) => orchestrator.respondCheckpoint(id, checkpointId, body),
      artifacts: (id: string) => orchestrator.artifacts(id),
      artifact: (id: string, artifactId: string) => orchestrator.artifact(id, artifactId),
    },

    progress: {
      read: (runId: string) => orchestrator.progress(runId),
    },

    traces: {
      list: (runId: string, query: unknown) => orchestrator.traces(runId, query),
      detail: (runId: string, traceId: string) => orchestrator.trace(runId, traceId),
      artifact: (runId: string, traceId: string, slot: string) => orchestrator.traceArtifact(runId, traceId, slot),
    },

    // Operator decisions for uncertain provider batch submissions; the orchestrator versions and records them.
    batches: {
      list: (runId: string) => orchestrator.batchSubmissions(runId),
      resolve: (runId: string, submissionId: string, body: unknown) => orchestrator.resolveBatchSubmission(runId, submissionId, body),
    },

    incremental: {
      report: (runId: string) => orchestrator.incrementalReport(runId),
      // A new Audit of the project as it is now, with the run's own settings and the run as its base; returns once it exists.
      start: (baseRunId: string) => orchestrator.startIncremental(baseRunId),
    },

    replay: {
      // Returns once the new run exists, like `runs.start`; progress streams from its own events.
      start: (sourceRunId: string, body: unknown) => orchestrator.startReplay(sourceRunId, body),
      report: async (runId: string) => {
        const report = await orchestrator.replayReport(runId);
        if (report === null) throw Object.assign(new Error(`REPLAY_CONTRACT_ABSENT:${runId}`), { statusCode: 404 });
        return report;
      },
    },

    requirements: {
      current: (runId: string) => orchestrator.requirements(runId),
      approve: (runId: string, body: unknown) => orchestrator.approveRequirements(runId, body),
      revise: (runId: string, artifactId: string, draft: unknown) => orchestrator.reviseRequirements(runId, artifactId, draft),
      applyRevision: (runId: string, artifactId: string) => orchestrator.applyRequirementsRevision(runId, artifactId),
    },

    // Operator-authored graphs; the orchestrator validates, versions and later dispatches them.
    workflows: {
      list: () => orchestrator.listWorkflowGraphs(),
      versions: (graphId: string) => orchestrator.workflowGraphVersions(graphId),
      version: (graphId: string, version: string) => orchestrator.workflowGraph(graphId, version),
      validate: (body: unknown) => orchestrator.validateWorkflowGraph(body),
      save: (body: unknown) => orchestrator.saveWorkflowGraph(body),
    },

    testing: {
      view: (runId: string) => orchestrator.testing(runId),
      changeSet: (runId: string) => orchestrator.testingChangeSet(runId),
    },

    evaluation: {
      metrics: (runId: string) => orchestrator.metrics(runId),
      compare: async (request: { readonly a: unknown; readonly b: unknown }) => {
        const side = (value: unknown) => {
          const input = value as { protocolIdentity?: unknown; runIds?: unknown } | null;
          if (typeof input?.protocolIdentity !== "string" || input.protocolIdentity.trim() === "") throw new Error("COMPARISON_SIDE_REQUIRES_PROTOCOL_IDENTITY");
          if (input.runIds !== undefined && (!Array.isArray(input.runIds) || input.runIds.some((id: unknown) => typeof id !== "string" || id === ""))) throw new Error("INVALID_COMPARISON_RUN_IDS");
          return { protocolIdentity: input.protocolIdentity, runIds: input.runIds as string[] | undefined };
        };
        const a = side(request.a); const b = side(request.b);
        if (a.protocolIdentity !== b.protocolIdentity) throw new CrossProtocolComparisonError(a.protocolIdentity, b.protocolIdentity);
        const sides = [];
        for (const selected of [a, b]) {
          const ids = selected.runIds ?? await orchestrator.runIds();
          const traces = (await Promise.all([...new Set(ids)].map((id) => orchestrator.modelTraces(id)))).flat().filter((trace) => protocolIdentity(trace) === selected.protocolIdentity);
          if (traces.length === 0) return { comparable: false, error: "NO_MATCHING_PROVIDER_ACTIVITY", message: "A comparison side has no recorded activity for the exact protocol identity and selected runs." };
          sides.push({ protocolIdentity: selected.protocolIdentity, rows: queryActivityTraces(traces, { groupBy: ["model", "harness", "protocol"] }) });
        }
        return { comparable: true, protocolIdentity: a.protocolIdentity, sides };
      },
    },
  };
}

/** A resume body's raised token limit, if it names one. */
function raisedLimit(body: unknown): { readonly maximumTokens?: number } {
  const value = typeof body === "object" && body !== null ? (body as { maximumTokens?: unknown }).maximumTokens : undefined;
  if (value === undefined) return {};
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) throw Object.assign(new Error("INVALID_TOKEN_LIMIT"), { statusCode: 400 });
  return { maximumTokens: value };
}

/** `maximumCostUsd`: new dollar caps for API profiles, by profile id, each a positive number. */
function costCaps(body: unknown): { readonly maximumCostUsd?: Readonly<Record<string, number>> } {
  const value = typeof body === "object" && body !== null ? (body as { maximumCostUsd?: unknown }).maximumCostUsd : undefined;
  if (value === undefined) return {};
  if (typeof value !== "object" || value === null || Array.isArray(value) || !Object.values(value).every((cap) => typeof cap === "number" && Number.isFinite(cap) && cap > 0)) throw Object.assign(new Error("INVALID_COST_CAP"), { statusCode: 400 });
  return { maximumCostUsd: value as Record<string, number> };
}

/** The finders a resume goes on without (`leaveOut`): ids of the run's own finders, checked by the orchestrator. */
function leftOut(body: unknown): { readonly leaveOut?: readonly string[] } {
  const value = typeof body === "object" && body !== null ? (body as { leaveOut?: unknown }).leaveOut : undefined;
  if (value === undefined) return {};
  if (!Array.isArray(value) || value.length === 0 || !value.every((id) => typeof id === "string" && id.trim() !== "")) throw Object.assign(new Error("INVALID_LEAVE_OUT"), { statusCode: 400 });
  return { leaveOut: value as string[] };
}

/** `skipBelowPlanScope: true` stops verifying issues the plan leaves out. */
function belowPlanScope(body: unknown): { readonly skipBelowPlanScope?: boolean } {
  const value = typeof body === "object" && body !== null ? (body as { skipBelowPlanScope?: unknown }).skipBelowPlanScope : undefined;
  if (value === undefined) return {};
  if (typeof value !== "boolean") throw Object.assign(new Error("INVALID_SKIP_BELOW_PLAN_SCOPE"), { statusCode: 400 });
  return { skipBelowPlanScope: value };
}

/** `reassign`: roles given to model profiles the resume adds, with those profiles and their endpoints. */
function reassigned(body: unknown): { readonly reassign?: RoleReassignment } {
  const value = typeof body === "object" && body !== null ? (body as { reassign?: unknown }).reassign : undefined;
  if (value === undefined) return {};
  const plain = (entry: unknown): entry is Record<string, unknown> => typeof entry === "object" && entry !== null && !Array.isArray(entry);
  if (!plain(value) || !plain(value["roles"]) || !Object.values(value["roles"]).every((id) => typeof id === "string") || value["models"] !== undefined && !plain(value["models"])
    || value["endpoints"] !== undefined && (!Array.isArray(value["endpoints"]) || !value["endpoints"].every((endpoint) => plain(endpoint) && typeof endpoint["id"] === "string"))
    || value["modelEndpoints"] !== undefined && (!plain(value["modelEndpoints"]) || !Object.values(value["modelEndpoints"]).every((id) => typeof id === "string"))) throw Object.assign(new Error("INVALID_REASSIGN"), { statusCode: 400 });
  return { reassign: value as unknown as RoleReassignment };
}

/** `addFallbacks`: fallbacks a resume adds, with the profiles and endpoints they name. */
function addedFallbacks(body: unknown): { readonly addFallbacks?: AddedFallbacks } {
  const value = typeof body === "object" && body !== null ? (body as { addFallbacks?: unknown }).addFallbacks : undefined;
  if (value === undefined) return {};
  const plain = (entry: unknown): entry is Record<string, unknown> => typeof entry === "object" && entry !== null && !Array.isArray(entry);
  const names = (entry: unknown) => plain(entry) && Object.values(entry).every((id) => typeof id === "string" && id.trim() !== "");
  if (!plain(value) || !names(value["fallbacks"]) || Object.keys(value["fallbacks"] as object).length === 0 || value["models"] !== undefined && !plain(value["models"])
    || value["endpoints"] !== undefined && (!Array.isArray(value["endpoints"]) || !value["endpoints"].every((endpoint) => plain(endpoint) && typeof endpoint["id"] === "string"))
    || value["modelEndpoints"] !== undefined && !names(value["modelEndpoints"])) throw Object.assign(new Error("INVALID_ADD_FALLBACKS"), { statusCode: 400 });
  return { addFallbacks: value as unknown as AddedFallbacks };
}

async function repositoryPath(value: unknown): Promise<string> {
  if (typeof value !== "string" || value.trim() === "") throw new Error("REPOSITORY_PATH_REQUIRED");
  const path = resolve(value);
  const entry = await stat(path).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw Object.assign(new Error(`REPOSITORY_NOT_FOUND:${path}`), { statusCode: 404 });
    throw error;
  });
  if (!entry.isDirectory()) throw new Error(`REPOSITORY_NOT_DIRECTORY:${path}`);
  return realpath(path);
}
