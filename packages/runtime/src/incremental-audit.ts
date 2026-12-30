import { createHash } from "node:crypto";
import { posix } from "node:path";
import { canonicalJson } from "@arbitra/core/config/config-store.js";
import { expandImpactedSurfaces, type ImpactedModule, type ImpactedSurfaceReport } from "@arbitra/core/preflight/impacted-surfaces.js";
import { approximateModules, resolvedImports } from "@arbitra/core/preflight/modules.js";
import { importsOf } from "./discovery-scope.js";
import { rankHotspots } from "@arbitra/core/preflight/hotspots.js";
import { CANONICAL_HARNESS_PROFILE } from "@arbitra/harness/profile.js";
import type { PinnedProtocol } from "@arbitra/protocols/registry.js";
import { runConfigSchema, type RunConfig } from "@arbitra/schemas/config.js";
import type { SourceFinding } from "@arbitra/schemas/finding.js";
import type { WorkflowGraphReference } from "@arbitra/schemas/workflow-graphs.js";
import { incrementalAuditSchema, type IncrementalAuditRequest } from "@arbitra/schemas/incremental.js";
import { providerExecutionSchema } from "@arbitra/schemas/provider-execution.js";
import { RepositoryPathGuard } from "@arbitra/security/path-guard";
import type { ActivityReplayRequest, ActivityReplaySource } from "./model-activities.js";
import { readReplayableOutput, type ProtocolPin } from "./replay-contracts.js";
import { REPOSITORY_INDEX_KIND_PREFIX } from "./repository-index.js";
import { discoveryInstructionsInput } from "./agent-instructions.js";
import type { RepositoryGit, RepositorySnapshot } from "./repository.js";
import type { RunStore, StoredRunContext } from "./run-store.js";

/*
 * Incremental and repeat Audit runs (P14).
 *
 * An incremental run is an ordinary new Audit run that names a base run. Before it
 * dispatches a discovery unit (one auditor over one scope or line window) it compares
 * the unit's complete input identity with the identity the base recorded for the same
 * unit. Only a byte-identical unit may reuse the base's saved model outputs, and then only
 * outputs whose per-activity replay identity is also unchanged. Everything else, and
 * everything uncertain, is fresh work. The base run is only ever read. A base that stopped
 * before it completed gives only the discovery units it finished; the stages after
 * discovery run again in full.
 */

export const SNAPSHOT_IDENTITY_KIND = "snapshot-identity";
export const INCREMENTAL_CONTRACT_KIND = "incremental-contract";
const UNIT_RECORD_PREFIX = "discovery-unit-";
const UNIT_DECISION_PREFIX = "incremental-unit-";
const UNIT_RESULT_PREFIX = "incremental-unit-result-";
const DISPATCH_PREFIX = "incremental-dispatch-";
const ACTIVITY_RECORD_PREFIX = "incremental-activity-";

/** Build and dependency manifests. A manifest in any ancestor directory of a unit file is part of that unit's identity. */
export const MANIFEST_FILE_NAMES: readonly string[] = Object.freeze([
  "package.json", "package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "yarn.lock", "bun.lockb",
  "tsconfig.json", "jsconfig.json", "deno.json", "pyproject.toml", "requirements.txt", "setup.cfg", "setup.py", "Pipfile", "Pipfile.lock", "poetry.lock",
  "go.mod", "go.sum", "Cargo.toml", "Cargo.lock", "pom.xml", "build.gradle", "build.gradle.kts", "settings.gradle", "Gemfile", "Gemfile.lock",
  "composer.json", "composer.lock", "Package.swift", "Package.resolved", "mix.exs", "mix.lock",
]);
const UNREADABLE = "unreadable";

/** The durable identity of one run's source snapshot, recorded before any stage runs. */
export interface SnapshotIdentity {
  readonly schemaVersion: 1;
  readonly repositoryDigest: string;
  readonly gitHead: string | null;
  /** SHA-256 of each snapshot file's exact bytes. */
  readonly files: Readonly<Record<string, string>>;
  /** SHA-256 of each manifest in an ancestor directory of a snapshot file, or `unreadable`. */
  readonly manifests: Readonly<Record<string, string>>;
}

export async function captureSnapshotIdentity(snapshot: RepositorySnapshot, repositoryDigest: string, git: RepositoryGit): Promise<SnapshotIdentity> {
  const guard = await RepositoryPathGuard.create(snapshot.root);
  const directories = new Set<string>([""]);
  for (const { path } of snapshot.files) for (let directory = posix.dirname(path); directory !== "." && directory !== ""; directory = posix.dirname(directory)) directories.add(directory);
  const manifests: Record<string, string> = {};
  for (const directory of [...directories].sort()) for (const name of MANIFEST_FILE_NAMES) {
    const path = directory === "" ? name : `${directory}/${name}`;
    try { manifests[path] = sha256(await guard.readBytes(path)); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENOTDIR") continue;
      // Present but unreadable (for example a symlink leaving the repository): its bytes
      // cannot be compared, so no unit depending on it can be reused.
      manifests[path] = UNREADABLE;
    }
  }
  let gitHead: string | null = null;
  try { gitHead = (await git.run(snapshot.root, ["rev-parse", "--verify", "HEAD^{commit}"])).trim() || null; } catch { gitHead = null; }
  return Object.freeze({ schemaVersion: 1, repositoryDigest, gitHead, files: Object.freeze(Object.fromEntries(snapshot.files.map((file) => [file.path, fileHash(file.lines)]))), manifests: Object.freeze(manifests) });
}

/** The files of `snapshot` added, removed and changed since a run recorded `identity`, by their bytes. */
export function snapshotChanges(identity: SnapshotIdentity, snapshot: RepositorySnapshot): { readonly added: readonly string[]; readonly removed: readonly string[]; readonly modified: readonly string[] } {
  return keyChanges(identity.files, Object.fromEntries(snapshot.files.map((file) => [file.path, fileHash(file.lines)])));
}

/** One discovery activity: an auditor over one scope, or one exact line window of a file. */
export interface DiscoveryUnit {
  readonly auditorId: string;
  readonly scopeId: string | null;
  readonly activityId: string;
  readonly paths: readonly string[];
  readonly window?: { readonly startLine: number; readonly endLine: number };
  readonly protocol?: PinnedProtocol;
  readonly maximumInputTokens?: number;
  readonly effort?: string;
}

/** Receives each discovery unit before its model call and after its findings are validated. */
export interface DiscoveryUnitHooks {
  begin(unit: DiscoveryUnit): Promise<void>;
  complete(unit: DiscoveryUnit, accepted: readonly SourceFinding[]): Promise<void>;
  /**
   * After `begin`: the repository index a unit that reuses its base's work is sent, the one the base sent, so its
   * request is the base's byte for byte. Every unit carries the index of the whole repository, which any change to a
   * file's line count or symbols changes; with the current one, no unit would ever be reused. The project's
   * instructions for coding agents the base sent go with it, or none when it sent none.
   */
  indexFor?(unit: DiscoveryUnit): Promise<{ readonly index: unknown; readonly instructions?: unknown } | undefined>;
}

export function unitKey(unit: { readonly auditorId: string; readonly scopeId: string | null }): string { return `${unit.auditorId}-${unit.scopeId ?? "whole"}`; }

/** Every input a discovery unit depended on, per component, so a decision can name what changed. */
export interface UnitIdentity {
  /** The unit's inspection footprint: the exact bytes of every file it was given or could read. */
  readonly files: Readonly<Record<string, string>>;
  /** Transitive repository-internal imports of those files that lie outside the unit. */
  readonly imports: Readonly<Record<string, string>>;
  readonly manifests: Readonly<Record<string, string>>;
  readonly scope: string;
  readonly protocol: string;
  readonly model: string;
  readonly harness: string;
  readonly policy: string;
  /**
   * The project's instructions for coding agents the unit was sent, masked and cut as sent; absent when it was sent
   * none, so a unit recorded before this existed and sent none keeps its identity.
   */
  readonly instructions?: string;
  readonly identity: string;
}

export interface UnitEnvironment {
  readonly snapshot: SnapshotIdentity;
  readonly imports: ReadonlyMap<string, readonly string[]>;
  readonly config: RunConfig;
  /** The instruction files the snapshot read, when the scope sends them. */
  readonly instructions: RepositorySnapshot["instructions"];
}

export function unitEnvironment(snapshot: RepositorySnapshot, identity: SnapshotIdentity, config: RunConfig): UnitEnvironment {
  return { snapshot: identity, config, instructions: snapshot.instructions, imports: importsOf(snapshot) };
}

export function discoveryUnitIdentity(unit: DiscoveryUnit, environment: UnitEnvironment): UnitIdentity {
  const { snapshot, config } = environment;
  const own = new Set(unit.paths);
  const files = Object.fromEntries([...unit.paths].sort().map((path) => [path, snapshot.files[path] ?? "absent"]));
  const closure = new Set<string>(); const pending = [...unit.paths];
  while (pending.length > 0) {
    const path = pending.pop() as string;
    for (const target of environment.imports.get(path) ?? []) if (!own.has(target) && !closure.has(target)) { closure.add(target); pending.push(target); }
  }
  const imports = Object.fromEntries([...closure].sort().map((path) => [path, snapshot.files[path] ?? "absent"]));
  const ancestors = new Set<string>([""]);
  for (const path of unit.paths) for (let directory = posix.dirname(path); directory !== "." && directory !== ""; directory = posix.dirname(directory)) ancestors.add(directory);
  const manifests = Object.fromEntries(Object.entries(snapshot.manifests).filter(([path]) => ancestors.has(posix.dirname(path) === "." ? "" : posix.dirname(path))).sort(([a], [b]) => a.localeCompare(b)));
  const execution = providerExecutionSchema.parse(config.workflow["modelExecution"]);
  const endpointId = execution.modelEndpoints[unit.auditorId];
  const protocolId = unit.protocol?.protocolId ?? "production-audit";
  const components = {
    files, imports, manifests,
    scope: digest({ scope: config.scope, window: unit.window ?? null, paths: [...unit.paths].sort() }),
    protocol: digest({ protocol: unit.protocol === undefined ? null : { id: unit.protocol.protocolId, version: unit.protocol.protocolVersion, hash: unit.protocol.protocolHash }, override: config.promptOverrides[protocolId] ?? null }),
    model: digest({ modelProfileId: unit.auditorId, profile: config.models[unit.auditorId] ?? null, endpoint: execution.endpoints.find(({ id }) => id === endpointId) ?? null, maximumOutputTokens: execution.maximumOutputTokens }),
    harness: digest({ harness: config.harness, profile: CANONICAL_HARNESS_PROFILE }),
    policy: digest({ auditDepth: config.auditDepth, effort: unit.effort ?? null, maximumInputTokens: unit.maximumInputTokens ?? null, security: config.security, contextPolicies: config.contextPolicies }),
  };
  const instructions = discoveryInstructionsInput(environment.instructions ?? [], unit.maximumInputTokens);
  if (instructions !== null) return Object.freeze({ ...components, instructions: digest(instructions), identity: digest({ ...components, instructions: digest(instructions) }) });
  return Object.freeze({ ...components, identity: digest(components) });
}

export interface CitedRange { readonly sourceFindingId: string; readonly path: string; readonly startLine: number; readonly endLine: number; readonly sha256: string; readonly text: string }

/** What a run records about each discovery unit it completed, so a later run can compare. */
export interface DiscoveryUnitRecord {
  readonly schemaVersion: 1;
  readonly unitKey: string;
  readonly auditorId: string;
  readonly scopeId: string | null;
  readonly activityId: string;
  readonly paths: readonly string[];
  readonly window: { readonly startLine: number; readonly endLine: number } | null;
  readonly identity: UnitIdentity;
  /** Content hash of the exact index and instruction text used for this request. */
  readonly indexHash?: string;
  readonly citedRanges: readonly CitedRange[];
  /** The harness inspection footprint: files the model read through tools, and search scopes. */
  readonly inspection: { readonly recorded: boolean; readonly readPaths: readonly string[]; readonly searchScopes: readonly string[] };
  readonly findingsKind: string;
  readonly sourceFindingIds: readonly string[];
}

export type UnitDecision = { readonly decision: "reuse" | "regenerate"; readonly reasons: readonly string[] };

/**
 * Compare a unit's current identity with the base's record of the same unit. Unknown never
 * means equal: a missing record or footprint is a reason to regenerate.
 *
 * Since production-audit 2.0.0 a unit's tools read the whole snapshot. A file it read beyond itself is compared by its
 * bytes in the base's snapshot (`snapshots.base`) and in this one: a read of a file that changed or is gone is a reason,
 * and without both snapshots any read beyond the unit is. Searches and listings reach the model only in a later turn's
 * request, so a changed result changes that turn's replay identity and the turn is asked afresh.
 */
export function decideUnit(current: UnitIdentity, base: DiscoveryUnitRecord | null, context: { readonly baseHasUnitRecords: boolean; readonly files: ReadonlyMap<string, readonly string[]>; readonly imports: ReadonlyMap<string, readonly string[]>;
  readonly snapshots?: { readonly base: Readonly<Record<string, string>>; readonly current: Readonly<Record<string, string>> } }): UnitDecision {
  if (base === null) return { decision: "regenerate", reasons: [context.baseHasUnitRecords ? "base_unit_absent" : "base_unit_identity_unavailable"] };
  const reasons: string[] = [];
  if (!base.inspection.recorded) reasons.push("base_footprint_unavailable");
  for (const path of base.inspection.readPaths) if (!base.paths.includes(path)) {
    const { snapshots } = context;
    if (snapshots === undefined) reasons.push(`footprint_outside_unit:${path}`);
    else if (!Object.hasOwn(snapshots.base, path) || snapshots.base[path] !== snapshots.current[path]) reasons.push(`changed:read_beyond_unit:${path}`);
  }
  const importTargets = new Set(Object.keys(current.files).flatMap((path) => [...context.imports.get(path) ?? []]));
  for (const path of changedKeys(base.identity.files, current.files)) {
    reasons.push(`changed:footprint:${path}`);
    if (importTargets.has(path)) reasons.push(`changed:imports:${path}`);
  }
  for (const range of base.citedRanges) {
    const lines = context.files.get(range.path);
    if (lines === undefined || range.endLine > lines.length || fileHash(lines.slice(range.startLine - 1, range.endLine)) !== range.sha256) reasons.push(`changed:cited_lines:${range.path}:${range.startLine}-${range.endLine}`);
  }
  for (const path of changedKeys(base.identity.imports, current.imports)) reasons.push(`changed:imports:${path}`);
  for (const path of changedKeys(base.identity.manifests, current.manifests)) reasons.push(`changed:manifests:${path}`);
  for (const [path, hash] of Object.entries(current.manifests)) if (hash === UNREADABLE) reasons.push(`manifest_unverifiable:${path}`);
  for (const component of ["scope", "protocol", "model", "harness", "policy"] as const) if (base.identity[component] !== current[component]) reasons.push(`changed:${component}`);
  // Added, changed, cut differently or removed: the unit's finder never read what it is sent now.
  if ((base.identity.instructions ?? null) !== (current.instructions ?? null)) reasons.push("changed:instructions");
  const unique = [...new Set(reasons)];
  return { decision: unique.length === 0 ? "reuse" : "regenerate", reasons: unique };
}

/** Raised when the stages after discovery change what they check, so their identities change with them.
 * 2: one pass of each review stage unless the run asks for more, and a model question for every undecided candidate.
 * 3: a question reads only the files its candidate cites, and the run orders tasks that write the same files.
 * 4: the verifier gives a reason, a rejected merge is re-asked place by place only across files unless the run says
 * `always`, and the verifier's confidence no longer orders the issues.
 * 5: merging asks about findings of different files that read alike, of up to 1,000 pairs, the likeliest first. */
const STAGE_LOGIC = 5;

interface StageBuild { readonly stageLogic: number; readonly harnessDigest: string }
const STAGE_BUILD_KIND = "audit-stage-build";
const CURRENT_BUILD: StageBuild = Object.freeze({ stageLogic: STAGE_LOGIC, harnessDigest: digest(CANONICAL_HARNESS_PROFILE) });

/** Only a new audit records a build. Resume must keep the provenance of completed stages. */
export async function recordAuditStageBuild(store: RunStore): Promise<void> {
  await store.publish(STAGE_BUILD_KIND, CURRENT_BUILD);
}

async function recordedStageBuild(store: RunStore): Promise<StageBuild | null> {
  const build = await readKind<StageBuild>(store, STAGE_BUILD_KIND);
  if (build === null || !Number.isSafeInteger(build.stageLogic) || typeof build.harnessDigest !== "string" || !/^[a-f0-9]{64}$/u.test(build.harnessDigest)) return null;
  return build;
}

/** Downstream stages recomputed over the union of reused and fresh findings unless their whole input identity matches. */
export const INCREMENTAL_AUDIT_STAGES: readonly { readonly stage: string; readonly prefixes: readonly string[]; readonly protocols: readonly string[] }[] = Object.freeze([
  { stage: "clustering", prefixes: ["semantic-clustering"], protocols: ["semantic-clustering"] },
  { stage: "peer-review", prefixes: ["peer-review", "peer-conflict"], protocols: ["peer-review", "peer-conflict-resolution"] },
  { stage: "verification", prefixes: ["verification"], protocols: ["targeted-verification"] },
  { stage: "planning", prefixes: ["planner", "critic"], protocols: ["planner", "plan-critic"] },
]);

export interface IncrementalStageDecision { readonly stage: string; readonly decision: "reuse" | "regenerate"; readonly reasons: readonly string[]; readonly identity: string; readonly baseIdentity: string | null }

interface StageInputs { readonly build: StageBuild; readonly config: RunConfig; readonly repositoryDigest: string; readonly manifests: Readonly<Record<string, string>> | null; readonly criticEnabled: boolean; readonly pin: (id: string) => Promise<ProtocolPin | null> }

async function auditStageIdentities(inputs: StageInputs): Promise<readonly { stage: string; identity: string; components: Record<string, string> }[]> {
  const { config } = inputs;
  const execution = providerExecutionSchema.parse(config.workflow["modelExecution"]);
  const result: { stage: string; identity: string; components: Record<string, string> }[] = [];
  let upstream: string | null = null;
  for (const definition of INCREMENTAL_AUDIT_STAGES) {
    const pins: Record<string, ProtocolPin | null> = {};
    for (const id of definition.protocols) pins[id] = await inputs.pin(id);
    const components: Record<string, string> = {
      repository: digest(inputs.repositoryDigest),
      manifests: digest(inputs.manifests),
      scope: digest(config.scope),
      harness: digest({ harness: config.harness, profile: inputs.build.harnessDigest }),
      stageLogic: digest(inputs.build.stageLogic),
      models: digest({ models: config.models, endpoints: execution.endpoints, modelEndpoints: execution.modelEndpoints, roles: execution.roles ?? null, maximumOutputTokens: execution.maximumOutputTokens }),
      protocols: digest({ pins, overrides: definition.protocols.map((id) => config.promptOverrides[id] ?? null) }),
      policy: digest({ consensusPolicy: config.consensusPolicy, maxConsensusRounds: config.maxConsensusRounds, verification: config.verification, auditDepth: config.auditDepth, security: config.security, contextPolicies: config.contextPolicies, criticEnabled: inputs.criticEnabled,
        maximumClusteringPairs: execution.maximumClusteringPairs ?? null, maximumContextTokens: execution.maximumContextTokens ?? null, maximumDiscoveryTokens: execution.maximumDiscoveryTokens ?? null, preset: config.workflow["preset"] ?? null,
        // Only when the run sets it, so the identity of a run that does not is what earlier builds computed.
        ...(execution.discoveryOutputReserveTokens === undefined ? {} : { discoveryOutputReserveTokens: execution.discoveryOutputReserveTokens }),
        // What the stages after discovery are sent and how often they check: a base audited under other settings,
        // or by a build whose stages checked differently, is not reused.
        estimatedBytesPerToken: execution.estimatedBytesPerToken ?? 1, stageEffort: execution.stageEffort ?? null, review: execution.review ?? null }),
      upstream: digest(upstream),
    };
    const identity = digest({ stage: definition.stage, components });
    result.push({ stage: definition.stage, identity, components });
    upstream = identity;
  }
  return result;
}

export interface LineageEntry {
  readonly sourceFindingId: string;
  readonly auditorId: string;
  /** Exact-content re-anchoring only; nothing is matched approximately. */
  readonly status: "unchanged" | "moved" | "absent" | "ambiguous" | "unverifiable";
  readonly locations: readonly { readonly path: string; readonly startLine: number; readonly endLine: number; readonly status: LineageEntry["status"]; readonly to?: { readonly path: string; readonly startLine: number; readonly endLine: number } }[];
}

/** The immutable decision record an incremental run is created with, and resumed from. */
export interface IncrementalContract {
  readonly schemaVersion: 1;
  readonly baseRunId: string;
  /** The base's state when the run was planned. Unless it is `COMPLETED`, only the discovery units the base finished are reused. */
  readonly baseState: string;
  readonly graph?: ExecutedGraphIdentity;
  readonly baseGraph?: ExecutedGraphIdentity | null;
  readonly strategy: "incremental" | "full_fallback";
  readonly fallbackReasons: readonly string[];
  readonly baseRepositoryDigest: string;
  readonly repositoryDigest: string;
  readonly baseGitHead: string | null;
  readonly gitHead: string | null;
  readonly changedPaths: { readonly added: readonly string[]; readonly removed: readonly string[]; readonly modified: readonly string[] };
  readonly changedManifests: { readonly added: readonly string[]; readonly removed: readonly string[]; readonly modified: readonly string[] };
  /** Paths Git reports changed between the base commit and the working tree; informational, never authoritative. */
  readonly gitChangedPaths: readonly string[] | null;
  readonly affectedSurfaces: ImpactedSurfaceReport;
  readonly hotspots: readonly { readonly path: string; readonly rank: number; readonly score: number }[] | null;
  readonly stages: readonly IncrementalStageDecision[];
  /**
   * Peer-review views are shuffled by a per-run seed. When the peer-review stage identity
   * matches the base, the base's seed is kept so identical views, and their saved reviews,
   * can be reused. Null means this run's own seed.
   */
  readonly peerReviewSeed?: string | null;
  readonly baseFindingLineage: readonly LineageEntry[] | null;
}

export function incrementalRequestOf(config: RunConfig): IncrementalAuditRequest | undefined {
  const value = config.workflow["incremental"];
  return value === undefined ? undefined : incrementalAuditSchema.parse(value);
}

/** The same overlay for the CLI flag and the HTTP body: the request becomes part of the run's stored configuration. */
export function withIncrementalBase(config: RunConfig, request: unknown): RunConfig {
  if (request === undefined) return config;
  const parsed = incrementalAuditSchema.safeParse(request);
  if (!parsed.success) throw Object.assign(new Error(`INVALID_INCREMENTAL_REQUEST:${parsed.error.issues.map(({ path, message }) => `${path.join(".") || "$"}: ${message}`).join("; ")}`), { statusCode: 400 });
  return runConfigSchema.parse({ ...config, workflow: { ...config.workflow, incremental: parsed.data } });
}

export interface ExecutedGraphIdentity { readonly reference: WorkflowGraphReference | null; readonly version: string }

export interface IncrementalPlanInput {
  readonly base: RunStore;
  readonly baseState: string;
  readonly baseContext: StoredRunContext;
  readonly repository: string;
  readonly config: RunConfig;
  readonly criticEnabled: boolean;
  readonly snapshot: RepositorySnapshot;
  readonly identity: SnapshotIdentity;
  readonly git: RepositoryGit;
  /** The graph this run executes: its saved-graph reference (null for a preset) and content version. */
  readonly graph: ExecutedGraphIdentity;
  /** The graph the base executed, or null when its stored definition is unavailable. */
  readonly baseGraph: ExecutedGraphIdentity | null;
  readonly targetPin: (id: string) => Promise<ProtocolPin>;
  readonly basePin: (id: string) => Promise<ProtocolPin | null>;
}

/** Decide, before the run exists, whether safe reuse can be established at all, and for which downstream stages. */
export async function planIncrementalAudit(input: IncrementalPlanInput): Promise<IncrementalContract> {
  const { base, baseContext, identity } = input;
  const baseConfig = baseContext.modelConfiguration;
  if (baseConfig === undefined) throw new Error("INCREMENTAL_BASE_CONFIGURATION_ABSENT");
  const fallbackReasons: string[] = [];
  // A base that stopped before it completed (failed, cancelled, blocked, paused on its budget or a usage limit, or left
  // working when its process stopped) holds the discovery units it finished, each recorded as it finished: those may be
  // reused, and the stages after discovery run again in full. One this arbitra is still executing is still adding to them.
  // Observed live (October 27, 2026, v0.3.1, macOS): a deep audit failed after ten hours with one finder's 32 units and
  // another's 16 finished; five unrelated files were edited the next morning, and the audit had to start over.
  if (input.baseState === "RUNNING") fallbackReasons.push("base_run_live");
  const unfinished = input.baseState === "COMPLETED" ? null : `base_run_not_completed:${input.baseState}`;
  if (baseContext.repository !== input.repository) fallbackReasons.push("base_repository_differs");
  if (input.baseGraph === null) fallbackReasons.push("base_workflow_graph_unavailable");
  else if (canonicalJson(input.baseGraph) !== canonicalJson(input.graph)) fallbackReasons.push("workflow_graph_changed");
  const baseIdentity = await readKind<SnapshotIdentity>(base, SNAPSHOT_IDENTITY_KIND);
  if (baseIdentity === null) fallbackReasons.push("base_snapshot_identity_unavailable");
  else if (baseIdentity.repositoryDigest !== baseContext.repositoryDigest) fallbackReasons.push("base_snapshot_identity_inconsistent");
  if (baseIdentity?.gitHead != null) {
    if (identity.gitHead === null) fallbackReasons.push("git_identity_unavailable");
    else if (baseIdentity.gitHead !== identity.gitHead) {
      // A base commit that is no longer an ancestor means history was rewritten; reuse is not established.
      try { await input.git.run(input.snapshot.root, ["merge-base", "--is-ancestor", baseIdentity.gitHead, identity.gitHead]); }
      catch { fallbackReasons.push("git_history_rewritten"); }
    }
  }
  const changedPaths = keyChanges(baseIdentity?.files ?? {}, identity.files);
  const changedManifests = keyChanges(baseIdentity?.manifests ?? {}, identity.manifests);
  let gitChangedPaths: string[] | null = null;
  if (baseIdentity?.gitHead != null && identity.gitHead !== null && !fallbackReasons.includes("git_history_rewritten")) {
    try { gitChangedPaths = (await input.git.run(input.snapshot.root, ["diff", "--name-only", "-z", baseIdentity.gitHead, "--"])).split("\0").filter((path) => path !== "").sort(); } catch { gitChangedPaths = null; }
  }
  const changed = [...changedPaths.added, ...changedPaths.removed, ...changedPaths.modified, ...changedManifests.added, ...changedManifests.removed, ...changedManifests.modified];
  const affectedSurfaces = expandImpactedSurfaces(changed, impactedModules(input.snapshot, identity, changedPaths.removed, changedManifests.removed));
  let hotspots: { path: string; rank: number; score: number }[] | null = null;
  if (identity.gitHead !== null) {
    try {
      const log = await input.git.run(input.snapshot.root, ["log", "-n", "500", "--no-renames", "--format=%x00%H%x00%an%x00%aI%x00%s", "--name-only", "-z"]);
      const changedSet = new Set(changed);
      hotspots = rankHotspots(log).filter(({ path }) => changedSet.has(path)).map(({ path, rank, score }) => ({ path, rank, score }));
    } catch { hotspots = null; }
  }
  const recorded = await recordedStageBuild(base);
  const target = await auditStageIdentities({ build: CURRENT_BUILD, config: input.config, repositoryDigest: identity.repositoryDigest, manifests: identity.manifests, criticEnabled: input.criticEnabled, pin: input.targetPin });
  const prior = recorded === null ? [] : await auditStageIdentities({ build: recorded, config: baseConfig, repositoryDigest: baseContext.repositoryDigest, manifests: baseIdentity?.manifests ?? null, criticEnabled: baseContext.criticEnabled, pin: input.basePin });
  const stages = target.map((stage): IncrementalStageDecision => {
    const before = prior.find((item) => item.stage === stage.stage);
    const reasons = fallbackReasons.length > 0 ? ["full_audit_fallback"] : unfinished !== null ? [unfinished]
      : before === undefined ? ["base_stage_build_unavailable"] : Object.entries(stage.components).filter(([name, value]) => before.components[name] !== value).map(([name]) => `changed:${name}`);
    return Object.freeze({ stage: stage.stage, decision: reasons.length === 0 ? "reuse" : "regenerate", reasons: Object.freeze(reasons), identity: stage.identity, baseIdentity: before?.identity ?? null });
  });
  const records = await baseUnitRecords(base);
  const lineage = records.length === 0 ? null : findingLineage(records, input.snapshot);
  const baseContract = await readKind<IncrementalContract>(base, INCREMENTAL_CONTRACT_KIND);
  const peerReviewSeed = stages.find(({ stage }) => stage === "peer-review")?.decision === "reuse" ? baseContract?.peerReviewSeed ?? base.runId : null;
  return Object.freeze({ schemaVersion: 1, peerReviewSeed, graph: input.graph, baseGraph: input.baseGraph, baseRunId: base.runId, baseState: input.baseState, strategy: fallbackReasons.length === 0 ? "incremental" : "full_fallback", fallbackReasons: Object.freeze(fallbackReasons),
    baseRepositoryDigest: baseContext.repositoryDigest, repositoryDigest: identity.repositoryDigest, baseGitHead: baseIdentity?.gitHead ?? null, gitHead: identity.gitHead,
    changedPaths, changedManifests, gitChangedPaths, affectedSurfaces, hotspots, stages: Object.freeze(stages), baseFindingLineage: lineage });
}

function impactedModules(snapshot: RepositorySnapshot, identity: SnapshotIdentity, removedPaths: readonly string[], removedManifests: readonly string[]): readonly ImpactedModule[] {
  const files = snapshot.files.map(({ path, lines }) => ({ path, content: lines.join("\n") }));
  // Keep the existing report for edits and additions. Only removed files need extra targets.
  const imports = removedPaths.length === 0 ? resolvedImports(files) : importsOf(snapshot, new Set(removedPaths));
  const manifests = [...Object.keys(identity.manifests), ...removedManifests.filter((path) => MANIFEST_FILE_NAMES.includes(posix.basename(path)))];
  const modules = approximateModules(files);
  const grouped = new Set(modules.flatMap(({ files: paths }) => paths));
  const all = [...modules.map(({ id, files: paths }) => ({ id, files: paths })), ...snapshot.files.filter(({ path }) => !grouped.has(path)).map(({ path }) => ({ id: path, files: [path] }))];
  return all.map(({ id, files: paths }) => ({ id, files: paths, relations: [
    ...paths.flatMap((from) => (imports.get(from) ?? []).map((to) => ({ from, to, kind: "import" as const }))),
    ...manifests.flatMap((manifest) => {
      const directory = posix.dirname(manifest) === "." ? "" : posix.dirname(manifest);
      return paths.filter((path) => directory === "" || path.startsWith(`${directory}/`)).map((to) => ({ from: manifest, to, kind: "manifest" as const }));
    }),
  ] }));
}

/** Where each base finding's cited lines are now, by exact content only. */
export function findingLineage(records: readonly DiscoveryUnitRecord[], snapshot: RepositorySnapshot): readonly LineageEntry[] {
  const files = new Map(snapshot.files.map(({ path, lines }) => [path, lines]));
  const byFinding = new Map<string, { auditorId: string; ranges: CitedRange[] }>();
  for (const record of records) for (const range of record.citedRanges) {
    const entry = byFinding.get(range.sourceFindingId) ?? { auditorId: record.auditorId, ranges: [] };
    entry.ranges.push(range); byFinding.set(range.sourceFindingId, entry);
  }
  const order: LineageEntry["status"][] = ["unverifiable", "absent", "ambiguous", "moved", "unchanged"];
  return [...byFinding.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([sourceFindingId, { auditorId, ranges }]) => {
    const locations = ranges.map((range) => {
      const same = files.get(range.path);
      if (same !== undefined && range.endLine <= same.length && fileHash(same.slice(range.startLine - 1, range.endLine)) === range.sha256) return { path: range.path, startLine: range.startLine, endLine: range.endLine, status: "unchanged" as const };
      // Stored text may have been redacted; then its hash no longer proves the content.
      const wanted = range.text.split("\n");
      if (fileHash(wanted) !== range.sha256) return { path: range.path, startLine: range.startLine, endLine: range.endLine, status: "unverifiable" as const };
      const matches: { path: string; startLine: number; endLine: number }[] = [];
      for (const [path, lines] of files) for (let start = 0; start + wanted.length <= lines.length && matches.length < 2; start += 1) {
        if (wanted.every((line, offset) => lines[start + offset] === line)) matches.push({ path, startLine: start + 1, endLine: start + wanted.length });
      }
      const [first] = matches;
      if (matches.length === 1 && first !== undefined) return { path: range.path, startLine: range.startLine, endLine: range.endLine, status: "moved" as const, to: first };
      return { path: range.path, startLine: range.startLine, endLine: range.endLine, status: matches.length === 0 ? "absent" as const : "ambiguous" as const };
    });
    const status = order.find((candidate) => locations.some((location) => location.status === candidate)) ?? "unchanged";
    return Object.freeze({ sourceFindingId, auditorId, status, locations: Object.freeze(locations) });
  });
}

interface UnitDecisionRecord {
  readonly unitKey: string; readonly auditorId: string; readonly scopeId: string | null; readonly activityId: string; readonly paths: readonly string[];
  readonly baseRunId: string; readonly decision: "reuse" | "regenerate"; readonly reasons: readonly string[];
  readonly reusedFrom: { readonly runId: string; readonly unitArtifactId: string; readonly findingsArtifactId: string | null } | null;
}

interface ActivityRecord {
  readonly activityId: string; readonly unitKey: string | null; readonly stage: string | null; readonly baseRunId: string;
  readonly decision: "reused" | "regenerated"; readonly reason?: string; readonly sourceArtifactId?: string;
  readonly savedUsage?: { readonly inputTokens: number | null; readonly outputTokens: number | null } | null;
}

/**
 * Serves base outputs to an incremental run. Discovery outputs are served only for a unit
 * whose recorded decision is `reuse`, and only to that same unit's activities, so a fresh
 * auditor never sees another auditor's (or the base's) findings in round zero.
 */
export class IncrementalSeed implements ActivityReplaySource {
  readonly #units = new Map<string, UnitDecisionRecord>();
  constructor(readonly base: RunStore, private readonly target: RunStore, readonly contract: IncrementalContract) {
    if (base.runId !== contract.baseRunId || target.runId === base.runId) throw new Error("INCREMENTAL_SEED_RUN_MISMATCH");
  }

  setUnitDecision(record: UnitDecisionRecord): void { this.#units.set(record.activityId, record); }

  async dispatched(activityId: string): Promise<void> {
    const id = createHash("sha256").update(activityId).digest("hex");
    await this.target.publish(DISPATCH_PREFIX + id, { activityId }, activityId);
  }

  #scope(activityId: string) {
    const unitActivity = discoveryUnitActivity(activityId);
    const unit = unitActivity === null ? undefined : this.#units.get(unitActivity);
    const stage = unitActivity === null ? INCREMENTAL_AUDIT_STAGES.find(({ prefixes }) => prefixes.some((prefix) => activityId === prefix || activityId.startsWith(`${prefix}/`)))?.stage ?? null : null;
    return { unitActivity, unit, stage };
  }

  async lookup(request: ActivityReplayRequest) {
    const { unitActivity, unit, stage } = this.#scope(request.activityId);
    const scope = { unitKey: unit?.unitKey ?? null, stage };
    const miss = async (reason: string) => { await this.#record(request, scope, { decision: "regenerated", reason }); return null; };
    if (unitActivity !== null) {
      if (unit === undefined) return miss("unit_decision_absent");
      if (unit.decision !== "reuse") return miss("unit_invalidated");
    } else {
      if (stage === null) return miss("activity_outside_incremental_contract");
      if (this.contract.stages.find((item) => item.stage === stage)?.decision !== "reuse") return miss("stage_invalidated");
    }
    const saved = await readReplayableOutput(this.base, request.key, request.replayIdentity, request.lowerCeiling, request.fallbackIdentity);
    if ("reason" in saved) return miss(saved.reason);
    const trace = await readKind<{ terminal?: { tokenUsage?: { inputTokens?: number | null; outputTokens?: number | null } | null } }>(this.base, `${request.key}-trace`);
    const usage = trace?.terminal?.tokenUsage;
    await this.#record(request, scope, { decision: "reused", sourceArtifactId: saved.sourceArtifactId, savedUsage: usage == null ? null : { inputTokens: usage.inputTokens ?? null, outputTokens: usage.outputTokens ?? null } });
    return { ...saved, sourceRunId: this.base.runId };
  }

  async reject(request: { readonly activityId: string; readonly key: string }, reason: string): Promise<void> {
    const { unit, stage } = this.#scope(request.activityId);
    await this.#record(request, { unitKey: unit?.unitKey ?? null, stage }, { decision: "regenerated", reason });
  }

  async #record(request: { readonly activityId: string; readonly key: string }, scope: { unitKey: string | null; stage: string | null }, outcome: Pick<ActivityRecord, "decision" | "reason" | "sourceArtifactId" | "savedUsage">): Promise<void> {
    const record: ActivityRecord = { activityId: request.activityId, ...scope, baseRunId: this.base.runId, ...outcome };
    await this.target.publish(`${ACTIVITY_RECORD_PREFIX}${request.key}`, record, request.activityId);
  }
}

/** `<auditor>[/<scope>]/discovery` for a discovery activity or one of its harness turns. */
export function discoveryUnitActivity(activityId: string): string | null {
  const unit = activityId.replace(/\/turn-(0|[1-9][0-9]*)$/u, "");
  return unit.endsWith("/discovery") ? unit : null;
}

/**
 * Records every discovery unit's identity as the unit finishes (so any run can serve as a
 * base, one that stopped partway with the units it finished) and, in an incremental run,
 * decides and records each unit's reuse before it dispatches.
 */
export class DiscoveryUnits implements DiscoveryUnitHooks {
  readonly #environment: UnitEnvironment;
  readonly #files: ReadonlyMap<string, readonly string[]>;
  readonly #identities = new Map<string, UnitIdentity>();
  readonly #decisions = new Map<string, UnitDecisionRecord>();
  readonly #indexHashes = new Map<string, string>();
  readonly #copies = new Map<string, Promise<string>>();
  #baseRecords: Promise<readonly DiscoveryUnitRecord[]> | undefined;
  #baseSnapshot: Promise<SnapshotIdentity | null> | undefined;

  constructor(private readonly store: RunStore, config: RunConfig, snapshot: RepositorySnapshot, identity: SnapshotIdentity, private readonly seed?: IncrementalSeed) {
    this.#environment = unitEnvironment(snapshot, identity, config);
    this.#files = new Map(snapshot.files.map(({ path, lines }) => [path, lines]));
  }

  async begin(unit: DiscoveryUnit): Promise<void> {
    const current = discoveryUnitIdentity(unit, this.#environment);
    this.#identities.set(unit.activityId, current);
    const seed = this.seed;
    if (seed === undefined) return;
    const kind = `${UNIT_DECISION_PREFIX}${unitKey(unit)}`;
    // A resumed run keeps the decision it recorded; it never re-decides against the base.
    const existing = await readKind<UnitDecisionRecord>(this.store, kind);
    if (existing !== null) { this.#decisions.set(unit.activityId, existing); seed.setUnitDecision(existing); return; }
    let decision: UnitDecision;
    let reusedFrom: UnitDecisionRecord["reusedFrom"] = null;
    if (seed.contract.strategy === "full_fallback") decision = { decision: "regenerate", reasons: ["full_audit_fallback", ...seed.contract.fallbackReasons] };
    else {
      this.#baseRecords ??= baseUnitRecords(seed.base);
      this.#baseSnapshot ??= readKind<SnapshotIdentity>(seed.base, SNAPSHOT_IDENTITY_KIND);
      const records = await this.#baseRecords;
      const baseSnapshot = await this.#baseSnapshot;
      const base = records.find((record) => record.unitKey === unitKey(unit) && record.activityId === unit.activityId) ?? null;
      decision = decideUnit(current, base, { baseHasUnitRecords: records.length > 0, files: this.#files, imports: this.#environment.imports,
        ...(baseSnapshot === null ? {} : { snapshots: { base: baseSnapshot.files, current: this.#environment.snapshot.files } }) });
      if (decision.decision === "reuse" && base !== null) {
        const artifacts = await seed.base.listArtifacts();
        const unitArtifact = artifacts.find(({ kind: item }) => item === `${UNIT_RECORD_PREFIX}${base.unitKey}`);
        const findings = artifacts.find(({ kind: item }) => item === base.findingsKind);
        if (unitArtifact === undefined) decision = { decision: "regenerate", reasons: ["base_unit_identity_unavailable"] };
        else reusedFrom = { runId: seed.base.runId, unitArtifactId: unitArtifact.artifactId, findingsArtifactId: findings?.artifactId ?? null };
      }
    }
    const record: UnitDecisionRecord = { unitKey: unitKey(unit), auditorId: unit.auditorId, scopeId: unit.scopeId, activityId: unit.activityId, paths: [...unit.paths], baseRunId: seed.base.runId, ...decision, reusedFrom };
    await this.store.publish(kind, record, unit.auditorId);
    this.#decisions.set(unit.activityId, record);
    seed.setUnitDecision(record);
  }

  async indexFor(unit: DiscoveryUnit): Promise<{ readonly index: unknown; readonly instructions?: unknown } | undefined> {
    if (this.seed === undefined || this.#decisions.get(unit.activityId)?.decision !== "reuse") return undefined;
    const base = this.seed.base;
    this.#baseRecords ??= baseUnitRecords(base);
    const hash = (await this.#baseRecords).find((record) => record.unitKey === unitKey(unit) && record.activityId === unit.activityId)?.indexHash;
    // Old runs recorded just the auditor-wide index. A new run can contain several generations of it.
    const kind = `${REPOSITORY_INDEX_KIND_PREFIX}${unit.auditorId}`;
    const descriptor = (await base.listArtifacts()).find((item) => hash === undefined ? item.kind === kind
      : item.ref.hash === hash && (item.kind.startsWith(REPOSITORY_INDEX_KIND_PREFIX) || item.kind === `incremental-index-${hash}`));
    if (descriptor === undefined) return undefined;
    const recorded = await base.artifacts.get<{ readonly json?: unknown; readonly instructions?: unknown }>(descriptor.ref).catch(() => null);
    if (typeof recorded?.json !== "string") return undefined;
    const key = descriptor.ref.hash;
    let copy = this.#copies.get(key);
    if (copy === undefined) {
      copy = this.#copyIndex(key, recorded);
      this.#copies.set(key, copy);
    }
    this.#indexHashes.set(unit.activityId, await copy);
    return { index: JSON.parse(recorded.json) as unknown, ...(typeof recorded.instructions === "string" ? { instructions: JSON.parse(recorded.instructions) as unknown } : {}) };
  }

  async #copyIndex(hash: string, recorded: unknown): Promise<string> {
    const present = (await this.store.listArtifacts()).some((item) => item.ref.hash === hash &&
      (item.kind.startsWith(REPOSITORY_INDEX_KIND_PREFIX) || item.kind === `incremental-index-${hash}`));
    if (present) return hash;
    return (await this.store.publish(`incremental-index-${hash}`, recorded)).ref.hash;
  }

  async complete(unit: DiscoveryUnit, accepted: readonly SourceFinding[]): Promise<void> {
    const indexHash = this.#indexHashes.get(unit.activityId) ?? (await this.store.listArtifacts())
      .find(({ kind }) => kind === `${REPOSITORY_INDEX_KIND_PREFIX}${unit.auditorId}`)?.ref.hash;
    const identity = this.#identities.get(unit.activityId) ?? discoveryUnitIdentity(unit, this.#environment);
    const citedRanges = new Map<string, CitedRange>();
    for (const finding of accepted) for (const location of finding.locations) {
      const lines = this.#files.get(location.path);
      if (lines === undefined) continue;
      const cited = lines.slice(location.startLine - 1, location.endLine);
      const range = { sourceFindingId: finding.sourceFindingId, path: location.path, startLine: location.startLine, endLine: location.endLine, sha256: fileHash(cited), text: cited.join("\n") };
      citedRanges.set(canonicalJson([range.sourceFindingId, range.path, range.startLine, range.endLine]), range);
    }
    const harness = await readKind<{ inspection?: { reads?: readonly { path: string }[]; searches?: readonly { scope: string }[] } }>(this.store, `harness-${createHash("sha256").update(unit.activityId).digest("hex")}`);
    const inspection = harness?.inspection === undefined ? { recorded: false, readPaths: [], searchScopes: [] }
      : { recorded: true, readPaths: [...new Set((harness.inspection.reads ?? []).map(({ path }) => path))].sort(), searchScopes: [...new Set((harness.inspection.searches ?? []).map(({ scope }) => scope))].sort() };
    const findingsKind = unit.scopeId === null ? `findings-${unit.auditorId}` : `findings-${unit.auditorId}-${unit.scopeId}`;
    const record: DiscoveryUnitRecord = { schemaVersion: 1, unitKey: unitKey(unit), auditorId: unit.auditorId, scopeId: unit.scopeId, activityId: unit.activityId, paths: [...unit.paths], window: unit.window ?? null, identity,
      ...(indexHash === undefined ? {} : { indexHash }), citedRanges: [...citedRanges.values()], inspection, findingsKind, sourceFindingIds: accepted.map(({ sourceFindingId }) => sourceFindingId) };
    await this.store.publish(`${UNIT_RECORD_PREFIX}${unitKey(unit)}`, record, unit.auditorId);
    const decision = this.#decisions.get(unit.activityId);
    if (this.seed === undefined || decision === undefined) return;
    // Provenance of each finding a reused unit produced, and a consistency check against the base's own findings.
    let baseFindings: readonly SourceFinding[] | null = null;
    if (decision.reusedFrom?.findingsArtifactId != null) {
      try { baseFindings = JSON.parse((await this.seed.base.readArtifact(decision.reusedFrom.findingsArtifactId)).content) as readonly SourceFinding[]; } catch { baseFindings = null; }
    }
    const activities = await replayOutcomes(this.store, unit.activityId);
    const actual = unitOutcome(decision, activities);
    const originals = new Map((baseFindings ?? []).map((finding) => [finding.sourceFindingId, canonicalJson(finding)]));
    const source = actual.reusedFrom;
    await this.store.publish(`${UNIT_RESULT_PREFIX}${unitKey(unit)}`, {
      unitKey: unitKey(unit), decision: actual.decision,
      findings: accepted.map((finding) => ({ sourceFindingId: finding.sourceFindingId,
        ...(source?.findingsArtifactId != null && originals.get(finding.sourceFindingId) === canonicalJson(finding)
          ? { reusedFrom: { runId: source.runId, artifactId: source.findingsArtifactId } } : {}) })),
      findingsMatchBase: baseFindings === null ? null : canonicalJson(baseFindings) === canonicalJson(accepted),
    }, unit.auditorId);
  }
}

async function baseUnitRecords(base: RunStore): Promise<readonly DiscoveryUnitRecord[]> {
  const records: DiscoveryUnitRecord[] = [];
  for (const descriptor of (await base.listArtifacts()).filter(({ kind }) => kind.startsWith(UNIT_RECORD_PREFIX))) {
    try {
      const record = await base.artifacts.get<DiscoveryUnitRecord>(descriptor.ref);
      if (record.schemaVersion === 1 && `${UNIT_RECORD_PREFIX}${record.unitKey}` === descriptor.kind) records.push(record);
    } catch { /* An unreadable record is simply unavailable: its unit is regenerated. */ }
  }
  return records;
}

/** A lookup hit is provisional until the validated answer is saved with the same provenance. */
async function replayOutcomes(store: RunStore, unit?: string): Promise<ActivityRecord[]> {
  const artifacts = await store.listArtifacts();
  const byKind = new Map(artifacts.map((artifact) => [artifact.kind, artifact]));
  const records = artifacts.filter(({ kind, nodeId }) => kind.startsWith(ACTIVITY_RECORD_PREFIX)
    && (unit === undefined || (nodeId !== null && discoveryUnitActivity(nodeId) === unit)));
  return Promise.all(records.map(async ({ kind, ref }) => {
    const record = await store.artifacts.get<ActivityRecord>(ref);
    if (record.decision !== "reused") return record;
    const output = byKind.get(kind.slice(ACTIVITY_RECORD_PREFIX.length));
    const saved = output && await store.artifacts.get<{ replayedFrom?: { runId: string; artifactId: string } }>(output.ref);
    if (saved?.replayedFrom?.runId === record.baseRunId && saved.replayedFrom.artifactId === record.sourceArtifactId) return record;
    return { ...record, decision: "regenerated" as const, reason: "replay_not_completed" };
  }));
}

function unitOutcome(plan: UnitDecisionRecord, activities: readonly ActivityRecord[]): UnitDecisionRecord {
  if (plan.decision !== "reuse") return plan;
  const turns = activities.filter((item) => item.unitKey === plan.unitKey);
  const miss = turns.find((item) => item.decision !== "reused" || item.baseRunId !== plan.reusedFrom?.runId);
  if (turns.length > 0 && miss === undefined) return plan;
  return { ...plan, decision: "regenerate", reusedFrom: null, reasons: [...plan.reasons, miss?.reason ?? "replay_not_completed"] };
}

/** The inspectable reuse, saved work and coverage of an incremental run, derived from its artifacts. */
export async function incrementalReport(store: RunStore) {
  const contract = await readKind<IncrementalContract>(store, INCREMENTAL_CONTRACT_KIND);
  if (contract === null) return null;
  const artifacts = await store.listArtifacts();
  const read = async <T>(prefix: string): Promise<T[]> => Promise.all(artifacts.filter(({ kind }) => kind.startsWith(prefix)).map(({ ref }) => store.artifacts.get<T>(ref)));
  const plans = (await read<UnitDecisionRecord>(UNIT_DECISION_PREFIX)).filter((record) => typeof record.activityId === "string" && Array.isArray(record.reasons));
  const records = await read<DiscoveryUnitRecord>(UNIT_RECORD_PREFIX);
  const activities = await replayOutcomes(store);
  const completed = new Set(records.map(({ unitKey }) => unitKey));
  const decisions = plans.map((plan) => unitOutcome(plan, completed.has(plan.unitKey) ? activities : []));
  const dispatched = new Set((await read<{ activityId: string }>(DISPATCH_PREFIX)).map(({ activityId }) => activityId));
  // Older runs lack markers. A crash between handoff and durable evidence cannot
  // prove a send: count only markers or attempt traces, never an open reservation.
  const traces = artifacts.filter(({ kind, nodeId }) => /^model-activity-[0-9a-f]{64}-trace$/u.test(kind) && nodeId !== null && !dispatched.has(nodeId));
  for (const { ref } of traces) {
    const trace = await store.artifacts.get<{ activityId: string; attempts?: { released?: string }[] }>(ref);
    if (trace.attempts?.some(({ released }) => released !== "not_dispatched")) dispatched.add(trace.activityId);
  }
  const identity = await readKind<SnapshotIdentity>(store, SNAPSHOT_IDENTITY_KIND);
  const reused = activities.filter(({ decision }) => decision === "reused");
  const regenerated = activities.filter(({ decision }) => decision === "regenerated");
  const known = reused.filter(({ savedUsage }) => savedUsage != null && savedUsage.inputTokens !== null && savedUsage.outputTokens !== null);
  const byReason: Record<string, number> = {};
  for (const { reason } of regenerated) byReason[reason ?? "unknown"] = (byReason[reason ?? "unknown"] ?? 0) + 1;
  const snapshotPaths = Object.keys(identity?.files ?? {}).sort();
  const auditors = [...new Set(records.map(({ auditorId }) => auditorId))].sort();
  const coverage = await Promise.all(auditors.map(async (auditorId) => {
    const covered = new Set(records.filter((record) => record.auditorId === auditorId).flatMap(({ paths }) => paths));
    const validation = await readKind<{ truncated?: boolean; unexaminedDueToBudget?: readonly string[] }>(store, `discovery-validation-${auditorId}`);
    return { auditorId, uncoveredPaths: snapshotPaths.filter((path) => !covered.has(path)), truncated: validation?.truncated ?? null, unexaminedDueToBudget: validation?.unexaminedDueToBudget ?? null };
  }));
  const reusedUnitLimitations = (await Promise.all(decisions.filter(({ decision }) => decision === "reuse").map(async ({ unitKey: key, auditorId, scopeId }) => {
    const validation = await readKind<{ truncated?: boolean; unexaminedDueToBudget?: readonly string[]; limitations?: readonly string[] }>(store, scopeId === null ? `discovery-validation-${auditorId}` : `discovery-validation-${auditorId}-${scopeId}`);
    return validation !== null && (validation.truncated === true || (validation.unexaminedDueToBudget?.length ?? 0) > 0) ? [{ unitKey: key, truncated: validation.truncated === true, unexaminedDueToBudget: validation.unexaminedDueToBudget ?? [] }] : [];
  }))).flat();
  const unitsReused = decisions.filter(({ decision }) => decision === "reuse").length;
  return {
    baseRunId: contract.baseRunId, baseState: contract.baseState, strategy: contract.strategy, fallbackReasons: contract.fallbackReasons,
    changedPaths: contract.changedPaths, changedManifests: contract.changedManifests, gitChangedPaths: contract.gitChangedPaths, affectedSurfaces: contract.affectedSurfaces, hotspots: contract.hotspots,
    stages: contract.stages.map(({ stage, decision, reasons }) => ({ stage, decision, reasons,
      reusedActivities: reused.filter((record) => record.stage === stage).length, regeneratedActivities: regenerated.filter((record) => record.stage === stage).length })),
    units: decisions.map(({ unitKey: key, auditorId, scopeId, paths, decision, reasons, reusedFrom }) => ({ unitKey: key, auditorId, scopeId, paths, decision, reasons, reusedFrom })).sort((a, b) => a.unitKey.localeCompare(b.unitKey)),
    savedWork: {
      discoveryUnits: { total: decisions.length, reused: unitsReused, regenerated: decisions.length - unitsReused },
      modelCalls: { reused: reused.length, made: dispatched.size },
      // Usage the base provider did not report stays unknown rather than counted as zero.
      tokensSaved: { inputTokens: known.reduce((sum, { savedUsage }) => sum + (savedUsage?.inputTokens ?? 0), 0), outputTokens: known.reduce((sum, { savedUsage }) => sum + (savedUsage?.outputTokens ?? 0), 0), callsWithUnknownUsage: reused.length - known.length },
      regeneratedByReason: byReason,
    },
    coverage: {
      snapshotPaths: snapshotPaths.length,
      byAuditor: coverage,
      reusedUnitLimitations,
      // Units are allocated on the current snapshot exactly as a full run allocates them, so
      // coverage differs from a full run only where a path is uncovered or a reused unit carried a limitation.
      degradedVersusFullRun: coverage.some(({ uncoveredPaths }) => uncoveredPaths.length > 0) || reusedUnitLimitations.length > 0,
    },
    baseFindingLineage: contract.baseFindingLineage,
  };
}

async function readKind<T>(store: RunStore, kind: string): Promise<T | null> {
  const descriptor = (await store.listArtifacts()).find((item) => item.kind === kind);
  if (descriptor === undefined) return null;
  try { return await store.artifacts.get<T>(descriptor.ref); } catch { return null; }
}

export { readKind as readIncrementalArtifact };

function keyChanges(before: Readonly<Record<string, string>>, after: Readonly<Record<string, string>>) {
  return {
    added: Object.keys(after).filter((path) => !Object.hasOwn(before, path)).sort(),
    removed: Object.keys(before).filter((path) => !Object.hasOwn(after, path)).sort(),
    modified: Object.keys(after).filter((path) => Object.hasOwn(before, path) && before[path] !== after[path]).sort(),
  };
}

function changedKeys(before: Readonly<Record<string, string>>, after: Readonly<Record<string, string>>): readonly string[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((path) => before[path] !== after[path]).sort();
}

function fileHash(lines: readonly string[]): string { return sha256(lines.join("\n")); }
function sha256(value: string | Uint8Array): string { return createHash("sha256").update(value).digest("hex"); }
function digest(value: unknown): string { return sha256(canonicalJson(value ?? null)); }
