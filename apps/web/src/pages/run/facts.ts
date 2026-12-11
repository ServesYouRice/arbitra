import type { RunOverview, RunProgress } from "../../api/runs.js";
import type { RunEvent } from "../../api/sse.js";
import { isActive } from "../../app/format.js";
import type { WorkflowJson } from "../../graph/layout.js";
import { checkedWords, counted, duration, limitWaits, partsReadWords, stageWaitWords, stepShort, type Mode } from "../../app/words.js";
import { modelName, modelNodeLabels, modelProfiles, record } from "./models.js";
import { stageElapsed } from "./StageGraph.js";

/** What the critic's record says, as recorded: its summary and items, and the revision's note when the plan was revised. */
export interface CritiqueRecord { readonly summary: string; readonly items: readonly { readonly blocking: boolean }[]; readonly revision?: { readonly notRevisedCritiqueItemIds?: readonly string[] } }
/** The preflight's record of what the run read. */
export interface PreflightRecord { readonly fileCount?: number; readonly lineCount?: number }

/** Each model step's model and effort in the model's own word, such as "Opus 5.5 · xhigh". */
export function stepModels(overview: RunOverview | null): ReadonlyMap<string, string> {
  return modelNodeLabels(overview?.configuration ?? null);
}

/**
 * One more line under a stage's box: what the project read was, what each finder has read, how many issues the check
 * has answered once it has started, how the review went.
 */
export function stageNotes({ workflow, progress, preflight, critique }: { readonly workflow: WorkflowJson; readonly progress: RunProgress | null; readonly preflight: PreflightRecord | null; readonly critique: CritiqueRecord | null }): ReadonlyMap<string, string> {
  const notes = new Map<string, string>();
  for (const node of workflow.nodes) {
    if (node.kind === "deterministic" && node.id === "preflight" && typeof preflight?.fileCount === "number") notes.set(node.id, counted(preflight.fileCount, "file"));
    const auditor = progress?.auditors.find(({ auditorId }) => auditorId === node.id);
    // Once a finder finished, its record of the units it sent says how many of them answered.
    if (auditor !== undefined && (auditor.partsRead > 0 || auditor.finished)) notes.set(node.id, auditor.coverage !== null ? partsReadWords(auditor.coverage, true)
      : `${counted(auditor.partsRead, "part")} read${auditor.partsDeclined === 0 ? "" : `, ${auditor.partsDeclined} declined`}`);
    // The check's count while it works, or where it stopped; a server older than the count sends none.
    const status = progress?.stages.find(({ nodeId }) => nodeId === node.id)?.status;
    const verification = progress?.verification ?? null;
    if (node.id === "verification" && verification !== null && verification.total > 0 && (status === "running" || status === "stopped" || status === "failed")) notes.set(node.id, checkedWords(verification));
    if (node.id === "critic" && critique !== null) notes.set(node.id, criticWords(critique));
  }
  return notes;
}

/**
 * The stages whose calls wait in place for a model's usage limit to reset, while this arbitra runs the run, each with
 * when they go on: every stage of a role whose calls go to the waiting profile, its own or, once its own ran out, the
 * fallback its work went to (the run's `model_route_switched` events). A finder's box waiting on its own model says
 * so; any other names the model, as a stage's other models' calls go on. Observed live (a real-project audit, November
 * 21, 2026): Sol sat idle two hours under a box that said only "running".
 */
export function stageWaits({ events, configuration, live }: { readonly events: readonly RunEvent[]; readonly configuration: Readonly<Record<string, unknown>> | null; readonly live: boolean }): ReadonlyMap<string, string> {
  const waits = new Map<string, string>();
  const open = live && configuration !== null ? limitWaits(events).filter(({ outcome }) => outcome === null) : [];
  if (configuration === null || open.length === 0) return waits;
  // A profile is out from its switch to its fallback until it is switched back once its limit has reset.
  const out = new Set<string>();
  for (const event of events) if (event.t === "model_route_switched") {
    if (event.reason === "reset" && typeof event.to === "string") out.delete(event.to);
    else if (event.reason !== "reset" && event.from !== undefined) out.add(event.from);
  }
  const fallbacks = record(record(record(configuration["workflow"])["modelExecution"])["fallbacks"]);
  const routeOf = (alias: string): string => {
    let current = alias;
    for (const seen = new Set<string>(); out.has(current) && !seen.has(current);) { seen.add(current); const next = fallbacks[current]; if (typeof next !== "string") break; current = next; }
    return current;
  };
  const profiles = modelProfiles(configuration);
  for (const wait of open) {
    const waiting = profiles.find(({ alias }) => alias === wait.profile);
    const model = waiting === undefined ? wait.profile : modelName(waiting.modelId);
    for (const profile of profiles.filter(({ alias }) => routeOf(alias) === wait.profile)) {
      // The finders are also the reviewers that merge duplicates.
      const nodes = [...profile.roles.map(({ node }) => node), ...(profile.alias.startsWith("auditor-") && configuration["mode"] === "audit" ? ["consensus"] : [])];
      for (const node of nodes) if (!waits.has(node)) waits.set(node, stageWaitWords(node === profile.alias && profile.alias === wait.profile ? null : model, wait.until));
    }
  }
  return waits;
}

/** How the plan review went, in words: it ran and objected, or it was not needed, or no model could do it. */
export function criticWords(critique: CritiqueRecord): string {
  const status = /^critic (not_required|skipped|disabled)/u.exec(critique.summary)?.[1];
  if (status === "not_required") return "not needed for this run";
  // A critic whose allowance was out records why after the status ("critic skipped: <model> limited until <time>").
  const limited = /^critic skipped: (.+)$/su.exec(critique.summary)?.[1];
  if (limited !== undefined) return `skipped: ${limited}`;
  if (status === "skipped") return "skipped: no other model was free to review it";
  if (status === "disabled") return "not in this run";
  if (critique.items.length === 0) return "no objections";
  const unanswered = critique.revision?.notRevisedCritiqueItemIds?.length;
  return `${counted(critique.items.length, "objection")}${unanswered === undefined ? "" : ` · ${critique.items.length - unanswered} answered by the revised plan`}`;
}

/**
 * The critic's record of whether it ran (`critic-result`): reviewed, not required, or skipped for want of an independent
 * model or, with `unavailable` saying why, because its model's allowance was out.
 */
export interface CriticResultRecord { readonly status: "completed" | "not_required" | "skipped"; readonly unavailable?: string }
export interface PlanReview { readonly reviewed: boolean; readonly words: string }

/**
 * Whether the plan was reviewed, from the run's records: the run's graph has a critic only when Review the plan was
 * switched on (off by default since October 25, 2026); `critic-result` says whether it then reviewed the plan, found no
 * review required (runs from before the switch) or was skipped; `critic-feedback` says what it found, and is the only
 * record of a scripted run's review.
 */
export function planReview({ workflow, result, feedback, state }: { readonly workflow: WorkflowJson; readonly result: CriticResultRecord | null; readonly feedback: CritiqueRecord | null; readonly state: string | null }): PlanReview {
  if (!workflow.nodes.some(({ id }) => id === "critic")) return { reviewed: false, words: "no: Review the plan was off for this run" };
  if (result?.status === "not_required") return { reviewed: false, words: "no: not needed for this run" };
  if (result?.status === "skipped") return { reviewed: false, words: result.unavailable === undefined ? "no: no other model was free to review it" : `no: ${result.unavailable}` };
  if (result?.status === "completed") return { reviewed: true, words: feedback === null ? "reviewed" : criticWords(feedback) };
  if (feedback !== null) {
    const words = criticWords(feedback);
    return /^critic (not_required|skipped|disabled)/u.test(feedback.summary) ? { reviewed: false, words: `no: ${words.replace(/^skipped: /u, "")}` } : { reviewed: true, words };
  }
  return { reviewed: false, words: state === "COMPLETED" ? "recorded no review" : isActive(state) ? "not yet" : "not yet: the run stopped before it" };
}

/** The run's working time so far: from its records when they carry times, else from its start to its last record. */
export function runTime(progress: RunProgress | null, overview: RunOverview | null, now: number): { readonly ms: number; readonly recorded: boolean } | null {
  const recorded = progress === null ? null : stageElapsed(progress.run, now);
  if (recorded !== null) return { ms: recorded, recorded: true };
  const started = Date.parse(overview?.createdAt ?? "");
  const ended = progress?.live === true ? now : Date.parse(overview?.updatedAt ?? "");
  return Number.isNaN(started) || Number.isNaN(ended) ? null : { ms: Math.max(0, ended - started), recorded: false };
}

/**
 * How long each step took, as recorded: "finding 53 min, checking 19 min, plan 26 min". Steps that ran side by side
 * (the finders) count once, as the longest of them; steps under a minute are left out. Null when no step's time is
 * recorded or every step took under a minute.
 */
export function stageTimes(workflow: WorkflowJson, mode: Mode, progress: RunProgress | null, now: number): string | null {
  if (progress === null) return null;
  const steps = new Map<string, number>();
  for (const node of workflow.nodes) {
    const stage = progress.stages.find(({ nodeId }) => nodeId === node.id);
    const elapsed = stage === undefined || stage.status === "waiting" || stage.status === "reused" ? null : stageElapsed(stage, now);
    // A step of seconds (reading the project, most of all) says nothing beside steps of minutes.
    if (elapsed === null || elapsed < 60_000) continue;
    const name = stepShort(node, mode);
    steps.set(name, Math.max(steps.get(name) ?? 0, elapsed));
  }
  return steps.size === 0 ? null : [...steps].map(([name, ms]) => `${name} ${duration(ms)}`).join(", ");
}
