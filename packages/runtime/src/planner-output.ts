import { planIRSchema, type PlanIR } from "@arbitra/schemas/plan.js";
import { PlannerTraceabilityError, withoutSelfReferences } from "@arbitra/workflow/nodes/planner/node.js";
import { validateTraceability, withSharedWritesOrdered } from "@arbitra/workflow/nodes/planner/traceability.js";
import { validateRequirementsPlanTraceability } from "@arbitra/workflow/nodes/requirements/planner.js";
import type { RequirementsContract } from "@arbitra/workflow/nodes/requirements/index.js";

/**
 * The one-call planner reply, validated as its node will validate it, so a traceability defect
 * is rejected while the reply can still be repaired (maximumOutputRepairs) instead of only
 * failing the finished stage. The node re-validates the returned plan unchanged. Tasks that write the same
 * files and that the reply leaves unordered are ordered here and not refused: a repair writes the whole plan again.
 */
export function traceablePlanSchema(mode: "audit" | "feature" | "testing", requirements: RequirementsContract | null, acceptedIssueIds: readonly string[] = []): { parse(value: unknown): PlanIR } {
  return { parse(value: unknown): PlanIR {
    const parsed = planIRSchema.parse(withoutSelfReferences(value));
    if (parsed.mode !== mode) throw new Error(`PLAN_MODE_MISMATCH: requested ${mode}, received ${parsed.mode}`);
    const plan = withSharedWritesOrdered(parsed);
    // Final handoffs require three digits. Section-local IDs are checked separately and renumbered.
    // Larger audit plans exceed this numbering scheme and retain their existing behavior.
    const invalidIds = mode === "audit" && plan.tasks.length > 999 ? [] : plan.tasks.map(({ id }) => id).filter((id) => !/^TASK-[0-9]{3}$/u.test(id));
    if (invalidIds.length > 0) throw new Error(`PLAN_TASK_ID_INVALID: task IDs must look like TASK-001, TASK-002, ...; found ${invalidIds.slice(0, 10).join(", ")}`);
    const diagnostics = [...validateTraceability(plan, [...acceptedIssueIds].sort()), ...(mode === "audit" || requirements === null ? [] : validateRequirementsPlanTraceability(requirements, plan, mode))];
    if (diagnostics.length > 0) throw new PlannerTraceabilityError(diagnostics);
    return plan;
  } };
}
