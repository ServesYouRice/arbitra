import { compareSemver } from "@arbitra/protocols/versioning.js";
import type { OutsideFact } from "@arbitra/schemas/outside-facts.js";
import type { PlanIR } from "@arbitra/schemas/plan.js";
import { LIMITATIONS_DEFINITION } from "./prompt-conventions.js";

/**
 * Facts a Feature run cannot read in the repository.
 *
 * A limitation blocks a Feature's review and withholds its handoff, because it says something in the repository went
 * unread. Observed live (a deployment handbook and its infrastructure, November 30, 2026): reviewers also listed what no
 * reading settles, such as a provider's current price and whether a server exists yet, so each review blocked whatever
 * the contract said. From feature-exploration and feature-review 1.1.0 such a fact has its own field. It blocks nothing,
 * the planner reads it, and the plan carries each one as an open question that says to verify it. A run pinned at 1.0.0
 * is sent the schema it was always sent.
 */
export const OUTSIDE_FACTS_FROM = "1.1.0";

export function asksOutsideFacts(protocolVersion: string): boolean {
  try { return compareSemver(protocolVersion, OUTSIDE_FACTS_FROM) >= 0; } catch { return false; }
}

/**
 * What 1.2.0 adds: what reading leaves that is no gap. Observed live (November 30, 2026): an exploration that had read
 * every file recorded that it counted line numbers by hand, and others that a template's values were masked. Each withholds
 * the handoff, though arbitra corrects line numbers itself and no model can see a masked value.
 */
export const NOT_LIMITATIONS_FROM = "1.2.0";
/** Whether what a call read counts through its output repairs and its archived history (`keepsReads`), at this protocol version. */
export function countsWhatWasRead(protocolVersion: string): boolean {
  try { return compareSemver(protocolVersion, NOT_LIMITATIONS_FROM) >= 0; } catch { return false; }
}

export function notLimitationsRule(voting: boolean): string {
  return `arbitra ${voting ? "finds each quotation in its file and corrects its line numbers: quote exactly, give the closest line numbers you have, do not search only to find them," : "checks each quotation against its file and corrects line numbers that are a few lines off: quote exactly"} and do not record line numbers as a limitation. A value shown as [REDACTED:...] was masked on purpose before any model saw it. It is not a limitation: where a requirement turns on it, record in outsideFacts what its owner must check in the file.`;
}

/** How a stage is told to record limitations and outside facts, at its protocol's version. `voting`: it also decides requirements. */
export function limitationsRule(protocolVersion: string, voting: boolean): string {
  if (!asksOutsideFacts(protocolVersion)) return LIMITATIONS_DEFINITION;
  return `${LIMITATIONS_DEFINITION} ${outsideFactsRule(voting)}${compareSemver(protocolVersion, NOT_LIMITATIONS_FROM) >= 0 ? ` ${notLimitationsRule(voting)}` : ""}`;
}

/** What 1.1.0 adds to the instruction of an exploration or a review. `voting`: the stage also decides requirements. */
export function outsideFactsRule(voting: boolean): string {
  return `A fact that no file of the repository can settle, such as a provider's current price, limits or terms, or the state of a server or an account, is not a limitation: record it in outsideFacts as what to verify, with the IDs of the requirements it bears on, and the plan will say to verify it. What a file states is never an outside fact, and a file you did not read is a limitation.${voting ? " Do not vote revise or uncertain only because an outside fact is unverified, unless the requirement states that fact as settled." : ""}`;
}

/**
 * The output schema an exploration or a review is sent at a protocol version. From 1.1.0 outsideFacts is required;
 * before it there is none, so a run pinned at 1.0.0 sends byte for byte the schema it recorded.
 */
export function outsideFactsOutputSchema(schema: unknown, protocolVersion: string): unknown {
  const record = schema as Record<string, unknown>;
  const { outsideFacts, ...properties } = record["properties"] as Record<string, unknown>;
  if (!asksOutsideFacts(protocolVersion)) return { ...record, properties };
  return { ...record, properties: { ...properties, outsideFacts }, required: [...record["required"] as string[], "outsideFacts"] };
}

/** Named, so an output repair can correct the one link that is wrong. */
export function checkOutsideFacts(facts: readonly OutsideFact[] | undefined, requirementIds: ReadonlySet<string>): void {
  for (const { toVerify, requirementIds: named } of facts ?? []) for (const id of named) {
    if (!requirementIds.has(id)) throw new Error(`OUTSIDE_FACT_UNKNOWN_REQUIREMENT:${id}: "${toVerify.slice(0, 120)}" must name recorded requirement IDs`);
  }
}

/** Facts in the order they were recorded; one recorded in the same words twice keeps the requirements of both. */
export function mergeOutsideFacts(...lists: readonly (readonly OutsideFact[] | undefined)[]): readonly OutsideFact[] {
  const merged = new Map<string, OutsideFact>();
  for (const fact of lists.flatMap((list) => list ?? [])) {
    const known = merged.get(fact.toVerify);
    merged.set(fact.toVerify, { toVerify: fact.toVerify, requirementIds: [...new Set([...known?.requirementIds ?? [], ...fact.requirementIds])] });
  }
  return [...merged.values()];
}

export const FACTS_TO_VERIFY_RULE = "factsToVerify lists facts that no file of the repository settles and that nobody has checked. Never state one as settled: a task that relies on one begins by verifying it and says what to do when it turns out otherwise. The plan's open questions list them already, so do not add them again.";

/**
 * The plan with each fact as an open question that does not block. It is added here rather than asked of the planner, so
 * none is lost, and added again to a revised plan, whose planner may have reworded one.
 */
export function withFactsToVerify(plan: PlanIR, facts: readonly OutsideFact[]): PlanIR {
  if (facts.length === 0) return plan;
  const questions = facts.map(({ toVerify, requirementIds }, index) => ({ id: `outside-fact-${String(index + 1).padStart(3, "0")}`,
    question: `Verify before relying on it: ${toVerify} (bears on ${requirementIds.join(", ")})`, blocking: false, blastRadius: "medium" as const }));
  const added = new Set(questions.map(({ id }) => id));
  return { ...plan, unresolvedQuestions: [...plan.unresolvedQuestions.filter(({ id }) => !added.has(id)), ...questions] };
}
