import type { PlanOutline, PlanResultRecord } from "../../api/runs.js";

export type TaskExecutionState = "done" | "blocked" | "incomplete" | "not_started";

export function isCounted(entry: PlanResultRecord["issues"][number]): boolean {
  return entry.counted !== false;
}

const TERMINAL_DONE = new Set(["fixed", "no_change_needed", "not_reproducible"]);

/**
 * Execution state of one task from `results.json`: `not_started` before results exist, `done` once every issue the
 * task addresses has a terminal valid outcome, `blocked` when any is blocked, and `incomplete` otherwise. An entry the
 * server does not count (one that says fixed and names no test) is no outcome.
 */
export function taskExecutionState(
  task: PlanOutline["tasks"][number],
  results: PlanResultRecord | null,
): TaskExecutionState {
  if (results === null) return "not_started";
  const issueIds = new Set(task.issues);
  const entries = results.issues.filter((entry) => isCounted(entry) && (entry.task === task.id || (entry.task === null && issueIds.has(entry.issue))));
  if (entries.length === 0) return "incomplete";
  if (entries.some((entry) => entry.result === "blocked")) return "blocked";
  const reported = new Map(entries.map((entry) => [entry.issue, entry.result]));
  const complete = task.issues.length > 0
    ? task.issues.every((id) => { const result = reported.get(id); return result !== undefined && result !== null && TERMINAL_DONE.has(result); })
    : entries.every((entry) => entry.result !== null && TERMINAL_DONE.has(entry.result));
  return complete ? "done" : "incomplete";
}

/** First task in order of work that is not finished yet once execution results exist; null before execution or once all tasks are done. */
export function firstIncompleteTaskId(outline: PlanOutline | null, results: PlanResultRecord | null): string | null {
  if (outline === null || results === null) return null;
  return outline.tasks.find((task) => taskExecutionState(task, results) !== "done")?.id ?? null;
}
