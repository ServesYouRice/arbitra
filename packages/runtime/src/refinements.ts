import { compareSemver } from "@arbitra/protocols/versioning.js";
import type { Refinement } from "@arbitra/schemas/refinements.js";
import { outsideFactsOutputSchema } from "./outside-facts.js";

/**
 * What reviewers of a Feature's requirements would add to ones they accept.
 *
 * A vote to revise blocks the review until the contract changes and every stage reads it again. Observed live (a
 * deployment handbook and its infrastructure, November 30 and December 1, 2026): a reviewer accepted 31 requirements of
 * 34 and asked for three more precise; with those words in, it accepted 30 and asked for four others ("Keep the control
 * inventory and live tests. One proof needs a more precise claim"). A review that can only block never settles that way.
 * From feature-review 1.3.0 such a precision has its own field. It blocks nothing, the planner must carry it and the
 * critic checks that it did. A run pinned earlier is sent what it was sent.
 */
export const REFINEMENTS_FROM = "1.3.0";

export function asksRefinements(protocolVersion: string): boolean {
  try { return compareSemver(protocolVersion, REFINEMENTS_FROM) >= 0; } catch { return false; }
}

export const REFINEMENTS_RULE = "Vote revise when a requirement, as written, is wrong: it contradicts the request, a recorded decision, the documentation or another requirement, it would permit something unsafe, it cannot be carried out or checked, or it leaves out something the request asks for. A requirement that is right and could only be more precise is accepted, and the precision goes in refinements: what must also hold, with the IDs of the requirements it makes precise. The planner must carry every refinement into its tasks and an independent critic checks that it did, so recording one is not a weaker vote. A refinement never changes, narrows or replaces a requirement or a recorded decision.";

/** The output schema a review is sent at a protocol version. Before 1.3.0 it holds no refinements, as it was. */
export function reviewOutputSchema(schema: unknown, protocolVersion: string): unknown {
  const record = schema as Record<string, unknown>;
  const { refinements, ...properties } = record["properties"] as Record<string, unknown>;
  const before = outsideFactsOutputSchema({ ...record, properties }, protocolVersion) as Record<string, unknown>;
  if (!asksRefinements(protocolVersion)) return before;
  return { ...before, properties: { ...before["properties"] as Record<string, unknown>, refinements }, required: [...before["required"] as string[], "refinements"] };
}

/** Named, so an output repair can correct the one link that is wrong. */
export function checkRefinements(refinements: readonly Refinement[] | undefined, requirementIds: ReadonlySet<string>): void {
  for (const { mustAlsoHold, requirementIds: named } of refinements ?? []) for (const id of named) {
    if (!requirementIds.has(id)) throw new Error(`REFINEMENT_UNKNOWN_REQUIREMENT:${id}: "${mustAlsoHold.slice(0, 120)}" must name recorded requirement IDs`);
  }
}

/** Refinements in the order they were recorded; one recorded in the same words twice keeps the requirements of both. */
export function mergeRefinements(...lists: readonly (readonly Refinement[] | undefined)[]): readonly Refinement[] {
  const merged = new Map<string, Refinement>();
  for (const refinement of lists.flatMap((list) => list ?? [])) {
    const known = merged.get(refinement.mustAlsoHold);
    merged.set(refinement.mustAlsoHold, { mustAlsoHold: refinement.mustAlsoHold, requirementIds: [...new Set([...known?.requirementIds ?? [], ...refinement.requirementIds])] });
  }
  return [...merged.values()];
}

/** Planner requests carry ambiguities globally. Review batches instead select every kind explicitly. */
export function linkedToScope(ids: readonly string[], addressable?: ReadonlySet<string>) {
  const selected = new Set(ids);
  return (links: readonly string[]) => links.some((id) => selected.has(id))
    || (addressable !== undefined && !links.some((id) => addressable.has(id)));
}

/** The refinements that bear on these requirements. */
export function scopedRefinements(refinements: readonly Refinement[], requirementIds: readonly string[], addressable?: ReadonlySet<string>): readonly Refinement[] {
  const includes = linkedToScope(requirementIds, addressable);
  return refinements.filter(({ requirementIds: named }) => includes(named));
}

export const CARRY_REFINEMENTS_RULE = "refinements lists what reviewers who accepted the requirements say must also hold. Carry every one: a task that addresses one of its requirementIds states it in what it must do or in how it is verified. A refinement never changes, narrows or replaces a requirement or an approved default: where one would, or where two disagree, keep the requirement and add an open question that does not block.";
export const CHECK_REFINEMENTS_RULE = "Check that a task addressing each refinement's requirements carries it in the work or verification. If a refinement conflicts with an approved requirement, an approved default or another refinement, keeping the approved contract and naming the conflict in a nonblocking open question is correct. That omission is not a defect. Report every other omission, including when the question is missing or does not name the conflict, and judge whether the omission blocks.";
