import { posix } from "node:path";
import { featureExplorationSchema, requirementsContractSchema, type FeatureExploration } from "@arbitra/schemas/requirements.js";
import { createHash } from "node:crypto";
import type { RequirementsContract } from "@arbitra/workflow/nodes/requirements/index.js";
import { locateLineEvidence } from "./evidence-grounding.js";
import { groundRequirementConflicts } from "./documented-behaviour.js";
import { NEW_FILES_ARE_NOT_SURFACES } from "./prompt-conventions.js";
import type { PlannerCompositionPort, PlannerStage } from "./planner-context.js";
import { checkOutsideFacts, mergeOutsideFacts, outsideFactsOutputSchema } from "./outside-facts.js";
import type { RepositorySnapshot } from "./repository.js";
import { requirementIndex } from "./requirement-records.js";

/** Exploration may propose scope, but every surface must retain grounded source evidence. */
export function validateFeatureExploration(value: unknown, requirements: RequirementsContract, snapshot: RepositorySnapshot): FeatureExploration {
  const contract = requirementsContractSchema.parse(requirements);
  const exploration = featureExplorationSchema.parse(value);
  const requirementIds = new Set([...contract.assumptions, ...contract.ambiguities, ...contract.acceptance].map(({ id }) => id));
  const files = new Map(snapshot.files.map((file) => [file.path, file]));
  const surfaces = new Map(exploration.preflight.affectedSurfaces.map((surface) => [surface.id, surface]));
  for (const surface of surfaces.values()) {
    if (surface.relevantTo.some((id) => !requirementIds.has(id))) throw new Error(`FEATURE_EXPLORATION_UNKNOWN_REQUIREMENT:${surface.id}`);
    for (const path of surface.paths) {
      if (!files.has(path)) throw new Error(`FEATURE_EXPLORATION_UNKNOWN_PATH:${path}: ${NEW_FILES_ARE_NOT_SURFACES}`);
      if (!exploration.evidence.some((evidence) => evidence.surfaceId === surface.id && evidence.path === path)) throw new Error(`FEATURE_EXPLORATION_EVIDENCE_MISSING:${surface.id}:${path}`);
    }
  }
  exploration.evidence = exploration.evidence.map((evidence) => {
    const surface = surfaces.get(evidence.surfaceId);
    const anchored = surface === undefined || !surface.paths.includes(evidence.path) ? null : locateLineEvidence(evidence, files.get(evidence.path));
    // Named, so an output repair can correct the one quotation that failed.
    if (anchored === null) throw new Error(`FEATURE_EXPLORATION_UNGROUNDED_EVIDENCE: evidence for surface ${evidence.surfaceId} at ${evidence.path} lines ${evidence.startLine}-${evidence.endLine} must quote lines of a path that surface lists, exactly`);
    return anchored;
  });
  checkOutsideFacts(exploration.outsideFacts, requirementIds);
  exploration.documentedBehaviourConflicts = groundRequirementConflicts(exploration.documentedBehaviourConflicts, requirementIds, snapshot, contract.featureRequest);
  return exploration;
}

/** Requirement records (assumptions, ambiguities and acceptance) for `ids` with their defaults;
 * the request, scope exclusions and a complete requirement index stay global. */
function explorationRequirements(requirements: RequirementsContract, ids: readonly string[]) {
  const selected = new Set(ids);
  return { ...requirements, assumptions: requirements.assumptions.filter(({ id }) => selected.has(id)), ambiguities: requirements.ambiguities.filter(({ id }) => selected.has(id)), acceptance: requirements.acceptance.filter(({ id }) => selected.has(id)),
    decision: { ...requirements.decision, acceptedDefaults: requirements.decision.acceptedDefaults.filter(({ ambiguityId }) => selected.has(ambiguityId)) },
    requirementScope: { completeRequirementSet: false, requirementIds: ids, requirementIndex: requirementIndex(requirementsContractSchema.parse(requirements)) } };
}

/** One exploration when it fits; otherwise durable requirement batches. Surfaces sharing an ID
 * merge by union of paths, categories and requirement links; exact evidence is retained and
 * batch metrics merge as conservative upper bounds so routing never under-reports risk. */
export async function exploreWithContext(requirements: RequirementsContract, snapshot: RepositorySnapshot, port: PlannerCompositionPort, maximumRecords: number, jsonSchema: unknown = outsideFactsOutputSchema(featureExplorationSchema.toJSONSchema(), "1.0.0")): Promise<FeatureExploration> {
  const grounded = { parse: (value: unknown) => validateFeatureExploration(value, requirements, snapshot) };
  const full: PlannerStage = { activityId: "exploration/full", instruction: "", input: { requirements }, schema: grounded, jsonSchema };
  const fullStopped = await port.outputLimited?.(full) === true;
  if (!fullStopped && await port.fits(full)) return validateFeatureExploration(await port.call(full), requirements, snapshot);
  const ids = [...requirements.assumptions, ...requirements.ambiguities, ...requirements.acceptance].map(({ id }) => id);
  const request = (batch: readonly string[]): PlannerStage => ({ activityId: `exploration/batch/${createHash("sha256").update(JSON.stringify(batch)).digest("hex").slice(0, 24)}`,
    instruction: "Explore affected surfaces for one batch of approved Feature requirements: the complete requirement set cannot share one exploration context or response. Explore the requirement records in requirementScope.requirementIds and map every surface to recorded requirement IDs from the complete requirementIndex. Other batches are explored separately; surfaces with the same ID are merged by union, so reuse a surface ID only for the same code surface. Report the risk metrics for this batch.",
    input: { requirements: explorationRequirements(requirements, batch) }, schema: grounded, jsonSchema });
  // Reconstruct the original input-sized batches first. A recorded output stop means
  // that request did fit the input budget. Splitting it must not move later boundaries.
  const limit = fullStopped ? Math.min(maximumRecords, Math.ceil(ids.length / 2)) : maximumRecords;
  const planned: string[][] = [];
  let current: string[] = [];
  for (const id of ids) {
    if (current.length < limit) {
      const candidate = request([...current, id]);
      if (await port.fits(candidate) || await port.outputLimited?.(candidate)) { current.push(id); continue; }
    }
    if (current.length > 0) planned.push(current);
    if (!await port.fits(request([id]))) throw new Error(`FEATURE_EXPLORATION_REQUIREMENT_CONTEXT_EXCEEDED:${id}`);
    current = [id];
  }
  if (current.length > 0) planned.push(current);
  const batches: string[][] = [];
  const split = async (batch: string[]): Promise<void> => {
    if (!await port.outputLimited?.(request(batch))) { batches.push(batch); return; }
    if (batch.length === 1) throw new Error(`FEATURE_EXPLORATION_REQUIREMENT_CONTEXT_EXCEEDED:${batch[0]}`);
    const middle = Math.ceil(batch.length / 2);
    await split(batch.slice(0, middle));
    await split(batch.slice(middle));
  };
  for (const batch of planned) await split(batch);
  if (batches.length === 0) throw new Error("MODEL_REQUIRED_CONTEXT_LIMIT_EXCEEDED");
  await port.publish("exploration-batches", batches.map((requirementIds) => ({ activityId: request(requirementIds).activityId, requirementIds })));
  const parts: FeatureExploration[] = [];
  for (const batch of batches) parts.push(validateFeatureExploration(await port.call(request(batch)), requirements, snapshot));
  separateSurfaceIds(parts);
  const union = (left: readonly string[], right: readonly string[]) => [...new Set([...left, ...right])];
  const surfaces = new Map<string, FeatureExploration["preflight"]["affectedSurfaces"][number]>();
  for (const surface of parts.flatMap(({ preflight }) => preflight.affectedSurfaces)) {
    const existing = surfaces.get(surface.id);
    surfaces.set(surface.id, existing === undefined ? surface : { id: surface.id, paths: union(existing.paths, surface.paths), riskCategories: union(existing.riskCategories, surface.riskCategories), relevantTo: union(existing.relevantTo, surface.relevantTo) });
  }
  const evidence = [...new Map(parts.flatMap((part) => part.evidence).map((entry) => [JSON.stringify(entry), entry])).values()];
  const sum = (select: (part: FeatureExploration) => number) => parts.reduce((total, part) => total + select(part), 0);
  const conflicts = [...new Map(parts.flatMap((part) => part.documentedBehaviourConflicts).map((entry) => [JSON.stringify(entry), entry])).values()];
  const merged = validateFeatureExploration({ summary: parts.map(({ summary }) => summary).join("\n"), evidence, limitations: [...new Set(parts.flatMap(({ limitations }) => limitations))], documentedBehaviourConflicts: conflicts, ...(parts.every(({ outsideFacts }) => outsideFacts === undefined) ? {} : { outsideFacts: mergeOutsideFacts(...parts.map(({ outsideFacts }) => outsideFacts)) }),
    preflight: { affectedSurfaces: [...surfaces.values()], securitySensitiveSurfaceCount: Math.min(surfaces.size, sum(({ preflight }) => preflight.securitySensitiveSurfaceCount)),
      migrationInvolvement: parts.some(({ preflight }) => preflight.migrationInvolvement), architectureBreadth: sum(({ preflight }) => preflight.architectureBreadth), testingComplexity: sum(({ preflight }) => preflight.testingComplexity) } }, requirements, snapshot);
  await port.publish("exploration-composition", { kind: "requirement_batches_merged_by_surface", batches: batches.length, surfaces: surfaces.size, metrics: "conservative_upper_bound_of_batch_metrics" });
  return merged;
}

// Group same-ID surfaces by connected paths before naming them. A later batch may
// bridge several earlier groups, so allocate IDs only once every link is known.
function separateSurfaceIds(parts: FeatureExploration[]): void {
  type Surface = FeatureExploration["preflight"]["affectedSurfaces"][number];
  const owners = new Map<string, Map<string, Surface>>();
  const parents = new Map<Surface, Surface>();
  const root = (surface: Surface): Surface => {
    let group = surface;
    while (parents.has(group)) group = parents.get(group) ?? group;
    if (surface !== group) parents.set(surface, group);
    return group;
  };
  for (const { preflight } of parts) for (const surface of preflight.affectedSurfaces) {
    const paths = owners.get(surface.id) ?? new Map<string, Surface>();
    owners.set(surface.id, paths);
    for (const path of surface.paths) {
      const key = posix.normalize(path.replaceAll("\\", "/"));
      const prior = paths.get(key);
      if (prior === undefined) paths.set(key, surface);
      else {
        const group = root(prior);
        if (group !== surface) parents.set(group, surface);
      }
    }
  }

  const reserved = new Set(owners.keys());
  const assigned = new Map<Surface, string>();
  const suffixes = new Map<string, number>();
  for (const part of parts) {
    const renamed = new Map<string, string>();
    for (const surface of part.preflight.affectedSurfaces) {
      const group = root(surface);
      let replacement = assigned.get(group);
      if (replacement === undefined) {
        let suffix = suffixes.get(surface.id) ?? 1;
        replacement = surface.id;
        if (suffix > 1) {
          while (reserved.has(surface.id + "-" + suffix)) suffix++;
          replacement = surface.id + "-" + suffix;
        }
        suffixes.set(surface.id, suffix + 1);
        reserved.add(replacement);
        assigned.set(group, replacement);
      }
      if (replacement === surface.id) continue;
      renamed.set(surface.id, replacement);
      surface.id = replacement;
    }
    for (const entry of part.evidence) entry.surfaceId = renamed.get(entry.surfaceId) ?? entry.surfaceId;
  }
}
