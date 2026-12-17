import type { ActivityRecord } from "../activity.js";

export const RUN_STATES = [
  "CREATED",
  "SNAPSHOTTED",
  "PREFLIGHT_COMPLETE",
  "DISCOVERY_RUNNING",
  "DISCOVERY_COMPLETE",
  "CLUSTERED",
  "PEER_REVIEW_RUNNING",
  "CONSENSUS_PRELIMINARY",
  "VERIFYING",
  "CONSENSUS_COMPLETE",
  "PLANNING",
  "PLAN_REVIEW",
  "PLAN_REVISION",
  "COMPILED",
  "COMPLETED",
  "FAILED",
  "BLOCKED",
  "CANCELLED",
  "SUSPENDED_BUDGET",
  "SUSPENDED_RATE_LIMIT",
] as const;

export type RunState = (typeof RUN_STATES)[number];

/**
 * `at` is when the run store wrote the event (ISO-8601). The runner never sets it: the store reads the wall clock at the
 * composition boundary, and events recorded before it did have none.
 */
export type RunEvent =
  | { readonly t: "run_transition"; readonly runId: string; readonly state: RunState; readonly reason?: string; readonly at?: string }
  | { readonly t: "node_dispatched"; readonly runId: string; readonly nodeId: string; readonly activityId: string; readonly at?: string }
  | { readonly t: "node_completed"; readonly runId: string; readonly nodeId: string; readonly activityId: string; readonly replayed: boolean; readonly at?: string }
  /** The computer slept (was suspended) from `from` to `to` (ISO-8601) while the run was live. The composition root
   * records it as it sees the wake; the runner never does. */
  | { readonly t: "host_suspended"; readonly runId: string; readonly from: string; readonly to: string; readonly at?: string }
  /** What the run helper did about a stop (packages/runtime/src/run-helper.ts): the reason it read and the kind it read
   * it as, its action (`wait`, `resume`, `leave`, `resume-refused`, `wait-ended`) and why, and the time it waits for.
   * The composition root records it while the run is stopped; the runner never does. */
  | { readonly t: "helper_action"; readonly runId: string; readonly action: string; readonly reason: string; readonly kind: string; readonly result: string; readonly until?: string; readonly at?: string }
  /** A model profile's work went to its fallback (`to`), or, with no fallback left (`to` null), the run paused. `reason`:
   * the account could not pay (`credit_out`), a subscription's usage limit resets later than the run waits
   * (`usage_limit`, with `resetsAt`), the profile reached its dollar cap (`cost_cap`), or the limit `from` was switched
   * from has reset and the work goes back (`reset`). `spentUsd` is what the profile had spent through its API, null
   * when it is not priced. The composition root records it; the runner never does. */
  | { readonly t: "model_route_switched"; readonly runId: string; readonly from: string; readonly to: string | null; readonly reason: ModelRouteReason;
      readonly spentUsd: number | null; readonly resetsAt?: string; readonly effort?: string; readonly detail?: string; readonly at?: string }
  /** An optional step's model (`from`) was out of its usage allowance past what the run waits for, with no fallback
   * left, so the step went to another vendor's model (`to`) or the run went on without it (`to` null). `step`: the second
   * opinion before a severe rejection, the variant search, a finder the run can go on without, or the plan critic.
   * `resetsAt`: when the allowance resets, when the provider said. The composition root records it; the runner never
   * does. */
  | { readonly t: "optional_step_limited"; readonly runId: string; readonly step: OptionalStep; readonly from: string; readonly to: string | null; readonly resetsAt?: string; readonly detail?: string; readonly at?: string }
  /** Calls of a model profile met its subscription's usage limit, which resets within `fallbackWaitMs` (`resetsAt`, as
   * the provider gave it, with its words in `detail`), and wait in place until a minute after it (`until`), when they
   * are sent again; the run's other calls go on meanwhile. Recorded when the first of the profile's calls starts to wait,
   * and again when one waits for a later reset. The composition root records it; the runner never does. */
  | { readonly t: "model_waiting"; readonly runId: string; readonly profile: string; readonly resetsAt: string; readonly until: string; readonly detail?: string; readonly at?: string }
  /** The last of a profile's calls that waited for its usage limit stopped waiting: they went on (`went_on`), the run was
   * cancelled (`cancelled`), or the finder was left out of the run and its answers are not needed (`left_out`). */
  | { readonly t: "model_wait_ended"; readonly runId: string; readonly profile: string; readonly outcome: ModelWaitOutcome; readonly at?: string }
  /** The short summary of a finished Audit (packages/runtime/src/short-summaries.ts): its sentences are being written,
   * then were written, failed (the titles stand), or had no issue to describe. Recorded after the run, by the
   * composition root; the runner never does. */
  | { readonly t: "short_summary"; readonly runId: string; readonly status: ShortSummaryStatus; readonly at?: string };

export const SHORT_SUMMARY_STATUSES = ["writing", "written", "failed", "nothing_to_describe"] as const;
export type ShortSummaryStatus = (typeof SHORT_SUMMARY_STATUSES)[number];

export const MODEL_WAIT_OUTCOMES = ["went_on", "cancelled", "left_out"] as const;
export type ModelWaitOutcome = (typeof MODEL_WAIT_OUTCOMES)[number];

export const MODEL_ROUTE_REASONS = ["credit_out", "usage_limit", "cost_cap", "reset"] as const;
export type ModelRouteReason = (typeof MODEL_ROUTE_REASONS)[number];

/** The steps a run goes on without when their model's allowance is out (packages/runtime/src/optional-steps.ts). */
export const OPTIONAL_STEPS = ["secondOpinion", "variantSearch", "finder", "critic"] as const;
export type OptionalStep = (typeof OPTIONAL_STEPS)[number];

export type RunnerJournalRecord = ActivityRecord | RunEvent;

export interface RunnerJournalPort {
  append(record: RunnerJournalRecord, durability?: "cheap" | "expensive"): Promise<void>;
}

export function isRunEvent(record: unknown): record is RunEvent {
  if (typeof record !== "object" || record === null || Array.isArray(record)) return false;
  const value = record as Record<string, unknown>;
  if (typeof value["runId"] !== "string" || value["runId"] === "") return false;
  if (value["at"] !== undefined && (typeof value["at"] !== "string" || Number.isNaN(Date.parse(value["at"])))) return false;
  if (value["t"] === "run_transition") return typeof value["state"] === "string" && RUN_STATES.includes(value["state"] as RunState) && (value["reason"] === undefined || typeof value["reason"] === "string");
  if (value["t"] === "node_dispatched") return typeof value["nodeId"] === "string" && value["nodeId"] !== "" && typeof value["activityId"] === "string" && value["activityId"] !== "";
  if (value["t"] === "node_completed") return typeof value["nodeId"] === "string" && value["nodeId"] !== "" && typeof value["activityId"] === "string" && value["activityId"] !== "" && typeof value["replayed"] === "boolean";
  if (value["t"] === "host_suspended") return [value["from"], value["to"]].every((time) => typeof time === "string" && !Number.isNaN(Date.parse(time)));
  if (value["t"] === "helper_action") return typeof value["action"] === "string" && value["action"] !== "" && typeof value["reason"] === "string" && typeof value["kind"] === "string" && typeof value["result"] === "string"
    && (value["until"] === undefined || (typeof value["until"] === "string" && !Number.isNaN(Date.parse(value["until"]))));
  if (value["t"] === "model_route_switched") return typeof value["from"] === "string" && value["from"] !== "" && (value["to"] === null || typeof value["to"] === "string" && value["to"] !== "")
    && MODEL_ROUTE_REASONS.includes(value["reason"] as ModelRouteReason) && (value["spentUsd"] === null || typeof value["spentUsd"] === "number" && Number.isFinite(value["spentUsd"]) && value["spentUsd"] >= 0)
    && (value["resetsAt"] === undefined || typeof value["resetsAt"] === "string" && !Number.isNaN(Date.parse(value["resetsAt"])))
    && (value["effort"] === undefined || typeof value["effort"] === "string") && (value["detail"] === undefined || typeof value["detail"] === "string");
  if (value["t"] === "optional_step_limited") return OPTIONAL_STEPS.includes(value["step"] as OptionalStep) && typeof value["from"] === "string" && value["from"] !== "" && (value["to"] === null || typeof value["to"] === "string" && value["to"] !== "")
    && (value["resetsAt"] === undefined || typeof value["resetsAt"] === "string" && !Number.isNaN(Date.parse(value["resetsAt"]))) && (value["detail"] === undefined || typeof value["detail"] === "string");
  if (value["t"] === "model_waiting") return typeof value["profile"] === "string" && value["profile"] !== "" && [value["resetsAt"], value["until"]].every((time) => typeof time === "string" && !Number.isNaN(Date.parse(time)))
    && (value["detail"] === undefined || typeof value["detail"] === "string");
  if (value["t"] === "short_summary") return SHORT_SUMMARY_STATUSES.includes(value["status"] as ShortSummaryStatus);
  if (value["t"] === "model_wait_ended") return typeof value["profile"] === "string" && value["profile"] !== "" && MODEL_WAIT_OUTCOMES.includes(value["outcome"] as ModelWaitOutcome);
  return false;
}
