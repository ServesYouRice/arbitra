import type { HelperModel } from "./settings.js";
import { useEffect, useRef, useState } from "react";
import type { FolderListing, FolderPlaces, FolderPlacesRequest, FolderRequest } from "@arbitra/schemas/repository-folders.js";
import type { RunProgress } from "@arbitra/schemas/run-progress.js";
import type { RunEvent } from "./sse.js";
import type { WorkflowJson } from "../graph/layout.js";

export type { FolderListing, FolderPlace, FolderRequest } from "@arbitra/schemas/repository-folders.js";
export type { RunProgress } from "@arbitra/schemas/run-progress.js";
/** What a plan's premise check found when it was saved: the things its prompts name, how many the code lacked, and in how many prompts. */
export interface PremiseSummary { readonly named: number; readonly notFound: number; readonly prompts: number }
/** A folder a run's plan was saved to in its project (`GET /handoff/runs/:id`); `premises` is null for a folder saved before plans carried the check. */
/**
 * A folder the plan was saved to. `incomplete`: files are missing, so it is no plan to carry out; `changed`: saved files
 * differ from what was saved; `legacy`: saved before plans had a manifest. A server before these states sends none.
 */
export interface SavedPlan {
  readonly currency?: "current" | "earlier" | "unknown";
  readonly directory: string; readonly relative: string; readonly savedAt: string; readonly premises?: PremiseSummary | null;
  readonly state?: "complete" | "changed" | "incomplete" | "legacy"; readonly missing?: readonly string[]; readonly changed?: readonly string[];
}
/** The order of work a saved plan follows, as its README gives it (`GET /handoff/runs/:id/outline`). */
export interface PlanOutline {
  readonly questions: readonly { readonly id: string; readonly question: string; readonly blocking: boolean }[];
  readonly tasks: readonly { readonly id: string; readonly title: string; readonly tier: "frontier" | "balanced" | "fast"; readonly folder: string; readonly after: readonly string[]; readonly sameFilesAs: readonly string[]; readonly issues: readonly string[] }[];
  readonly checks: readonly { readonly candidateId: string; readonly title: string; readonly severity: string }[];
  readonly checksFolder: string;
  readonly alsoFound: number;
  readonly unverified: number;
}
/**
 * What the executing agent wrote in the saved plan's results.json, entry by entry (`GET /handoff/runs/:id/results`). An
 * issue's entry with `counted` false breaks the plan's rules, names an issue the plan does not hold or repeats one.
 */
export interface PlanResultRecord {
  readonly directory: string; readonly relative: string; readonly modifiedAt: string;
  readonly summary: { readonly issues: number; readonly reported: number; readonly results: Readonly<Record<string, number>>; readonly provenByFailingTest: number; readonly notProvenByTest: number; readonly checkedEndToEnd: number; readonly foundWhileFixing: { readonly reported: number; readonly provenByFailingTest: number }; readonly invalid?: number };
  readonly issues: readonly { readonly issue: string; readonly title: string | null; readonly severity: string | null; readonly task: string | null; readonly result: string | null; readonly failedBefore: boolean | null; readonly test: string | null; readonly proof: string | null; readonly checkedEndToEnd: boolean | null; readonly counted?: boolean }[];
  readonly foundWhileFixing: readonly { readonly title: string; readonly severity: string | null; readonly where: string | null; readonly result: string | null; readonly failedBefore: boolean | null; readonly test: string | null; readonly proof: string | null }[];
  /** Entries that break the rules the plan's `check-results.mjs` applies, each with what is wrong. Absent from an older server. */
  readonly invalid?: readonly { readonly entry: string; readonly problems: readonly string[] }[];
}
/** How often a working run's progress is read again: a stage's parts land every few minutes, its clock every second. */
export const PROGRESS_POLL_MS = 5_000;

/** A generic human checkpoint; answer its current `version`, then resume the run. */
export interface HumanCheckpointResource { readonly kind: "human"; readonly checkpointId: string; readonly version: string; readonly mode: "interactive" | "automatic"; readonly status: "pending" | "approved" | "rejected"; readonly prompt: string; readonly decisions: readonly ("approve" | "reject")[]; readonly nodeId?: string }
export interface RequirementsCheckpointResource { readonly kind: "requirements"; readonly artifactId: string; readonly pendingAmbiguityIds: readonly string[]; readonly revisionProposalArtifactId?: string }
/**
 * An interactive Audit's blocking plan questions; answer every one for the current `version`, then resume. A question
 * the planner suggested an answer for lists the answers to choose from (`choices`, the suggestion first), what a model
 * of another vendor answered on its own (`check`), and whether "accept all suggested" may take it (`acceptable`).
 * `check` on the record says whether that model was asked, or why not. Checkpoints made before suggestions have none.
 */
export interface PlanQuestionsCheckpointResource { readonly kind: "plan-questions"; readonly checkpointId: "plan-questions"; readonly version: string; readonly status: "pending" | "answered"; readonly questions: readonly PlanQuestion[];
  readonly check?: { readonly status: "answered" | "off" | "no_other_vendor" | "nothing_to_check" | "skipped"; readonly profile?: string; readonly reason?: string } }
export interface PlanQuestion {
  readonly id: string; readonly question: string; readonly blastRadius: string;
  readonly suggestion?: { readonly answer: string; readonly reason: string }; readonly choices?: readonly string[];
  readonly check?: { readonly answer: string; readonly reason: string; readonly choice: number; readonly blastRadius: string; readonly agrees: boolean; readonly profile?: string };
  readonly acceptable?: boolean;
}
/** One answer: one of the question's `choices` by index, or written out. */
export type PlanQuestionAnswer = { readonly questionId: string; readonly choice: number } | { readonly questionId: string; readonly answer: string };
export type CheckpointResource = HumanCheckpointResource | RequirementsCheckpointResource | PlanQuestionsCheckpointResource;
/** The live arbitra process that owns a run when it is not the one serving this page: the run is read here, not resumed. */
export interface RunOwner { readonly pid: number; readonly host: string; readonly since: string; readonly computer: "this" | "another" }
export interface RunResource { readonly runId: string; readonly state: string; readonly resumable: boolean; readonly owner?: RunOwner; readonly checkpoints: readonly CheckpointResource[]; readonly eventsCursor?: string; readonly preservedArtifacts?: number; readonly workflow?: WorkflowJson; /** Present when the run executes a saved operator-authored graph. */ readonly workflowGraph?: { readonly id: string; readonly version: string; readonly executedVersion: string } }
export interface EstimateResource { readonly estimate: { readonly files: number; readonly lines: number; readonly nodes: number; readonly auditors: number; readonly variantSearch?: boolean; readonly providerCalls: number | null; readonly costUsd: number | null; readonly currency: string | null; readonly basis: string };
  /** Every file the scope reads before its leave-outs: its lines, whether it is a test, and whether the scope leaves it
   * out. `complete` is false when the scope without its leave-outs is more than a run reads; only the files read are
   * listed then. Absent from an older server. */
  readonly read?: { readonly complete: boolean; readonly files: readonly ReadFile[] };
  /** How the files were chosen: by Git's listing, in a folder of no Git project (`none`), or without asking Git (`off`). Absent from an older server. */
  readonly listing?: "listed" | "none" | "off";
  /** Files that look generated, vendored or minified, each with its reason: suggestions for the scope's leave-outs. */
  readonly suggestedLeaveOut?: readonly { readonly path: string; readonly lines: number; readonly reason: string }[];
  /** The project's instructions for coding agents, found whether or not the scope sends them (`sent`). Absent from an older server. */
  readonly agentInstructions?: { readonly sent: boolean; readonly paths: readonly string[] }; readonly gate: string }
/** The files a check said a run reads, by path, and the project's instruction files it said are sent. */
export interface FileSelection { readonly files: readonly string[]; readonly instructions?: readonly string[] }
export interface ReadFile { readonly path: string; readonly lines: number; readonly test: boolean; readonly leftOut: boolean }

/** One run in the run list, as the orchestrator read it from the run's own records. */
export interface RunListItem {
  readonly runId: string;
  /** Null only when the run's records cannot be read; `problem` then says why. */
  readonly state: string | null;
  readonly reason: string | null;
  readonly mode: "audit" | "feature" | "testing" | null;
  readonly workflowId: string | null;
  readonly repository: string | null;
  readonly executor: "models" | "scripted" | null;
  readonly createdAt: string | null;
  readonly updatedAt: string | null;
  /** Whether this control plane is executing the run; false for a run executed elsewhere or interrupted. */
  readonly live: boolean;
  readonly replayOf: string | null;
  readonly pendingDecisions: number;
  readonly gate: { readonly status: "passed" | "failed"; readonly reasons: readonly string[] } | null;
  readonly problem: string | null;
  /** How long a stopped run worked, summed over its starts and resumes; null while it works or when not recorded, absent from an older server. */
  readonly elapsedMs?: number | null;
  /** A completed Audit's confirmed issues; null for every other run, absent from an older server. */
  readonly confirmedIssues?: number | null;
}
/** A run's list entry plus the settings it was created with. */
export interface RunOverview extends RunListItem {
  readonly scope: { readonly kind: string; readonly [key: string]: unknown };
  readonly consensusPolicy: string;
  readonly maximumRounds: number;
  readonly criticEnabled: boolean;
  readonly checkpointMode: "interactive" | "automatic" | null;
  readonly workflowGraph: { readonly id: string; readonly version: string } | null;
  /** The configuration a model-backed run executes; a scripted Audit stores none. */
  readonly configuration: Readonly<Record<string, unknown>> | null;
}
export interface PreflightDiagnostic { readonly code: string; readonly severity: "error" | "warning"; readonly scope: "configuration" | "environment"; readonly path: string; readonly message: string }
/** The orchestrator's preflight of an unsaved configuration, with the estimate when it is valid. */
export interface PreflightResult {
  readonly valid: boolean;
  readonly ready: boolean;
  readonly mode: string | null;
  readonly preset: string | null;
  readonly modelBacked: boolean | null;
  readonly diagnostics: readonly PreflightDiagnostic[];
  readonly repository: string;
  readonly estimate: EstimateResource | null;
  readonly estimateError: string | null;
  /** For a scope over the file limit: how many source files each folder at its top holds, before its leave-outs. */
  readonly folders?: { readonly complete: boolean; readonly folders: readonly { readonly path: string; readonly files: number }[] };
  /** Each API key endpoint, as its provider answered before the run (asked on its models route, no model call). */
  readonly apiKeys?: readonly ApiKeyCheck[];
}

/** One API key endpoint's check: `accepted` or `refused` by the provider, `missing` (not set), or `unchecked`. */
export interface ApiKeyCheck {
  readonly endpointId: string;
  readonly providerId: string;
  readonly variable: string;
  readonly state: "accepted" | "refused" | "missing" | "unchecked";
  readonly models: readonly { readonly profiles: readonly string[]; readonly modelId: string; readonly known: boolean | null }[];
  readonly detail: string | null;
  readonly cost: "models_route" | "none";
}

export class RunApi {
  constructor(private readonly baseUrl = "") {}
  list(): Promise<readonly RunListItem[]> { return this.request("/runs"); }
  overview(runId: string): Promise<RunOverview> { return this.request(`/runs/${encodeURIComponent(runId)}/overview`); }
  /** What the run has done so far, read from its records: the watch line's data. */
  progress(runId: string, signal?: AbortSignal): Promise<RunProgress> { return this.request(`/runs/${encodeURIComponent(runId)}/progress`, signal ? { signal } : {}); }
  /** Where this run's plan was saved in its project, newest first. */
  savedPlans(runId: string): Promise<{ readonly saved: readonly SavedPlan[] }> { return this.request(`/handoff/runs/${encodeURIComponent(runId)}`); }
  /** Writes the plan into the project as prompts, on the operator's request only; a run never writes to it. */
  savePlan(runId: string): Promise<{ readonly directory: string; readonly files: readonly string[]; readonly premises?: PremiseSummary }> { return this.request(`/handoff/runs/${encodeURIComponent(runId)}`, { method: "POST" }); }
  /** The plan's order of work as its saved folder follows it, read from the run's records. */
  planOutline(runId: string): Promise<PlanOutline> { return this.request(`/handoff/runs/${encodeURIComponent(runId)}/outline`); }
  /** What the executing agent recorded in the saved plan's results.json; null until it has. */
  /** Asks the run helper's model for the short summary's sentences (`POST /helper/runs/:id/short-summary`); they arrive as the run's `short-summary` artifact. */
  writeShortSummary(runId: string, recipient: HelperModel): Promise<{ readonly status: "writing" }> { return this.request(`/helper/runs/${encodeURIComponent(runId)}/short-summary`, { method: "POST", body: JSON.stringify({ recipient }) }); }
  planResults(runId: string): Promise<{ readonly results: PlanResultRecord | null }> { return this.request(`/handoff/runs/${encodeURIComponent(runId)}/results`); }
  selectedRepository(): Promise<{ readonly repository: string }> { return this.request("/repositories/selected"); }
  /** The folders inside one folder of this computer, for the folder chooser; without a path, those where it opens. */
  folders(request: FolderRequest): Promise<FolderListing> { return this.request("/repositories/folders", { method: "POST", body: JSON.stringify(request) }); }
  /** Where else the folder chooser can start from: the person's own folder and the drives. */
  folderPlaces(request: FolderPlacesRequest): Promise<FolderPlaces> { return this.request("/repositories/places", { method: "POST", body: JSON.stringify(request) }); }
  selectRepository(path: string): Promise<unknown> { return this.request("/repositories/select", { method: "POST", body: JSON.stringify({ path }) }); }
  preflight(config: unknown, repository = ""): Promise<PreflightResult> { return this.request("/preflight", { method: "POST", body: JSON.stringify(repository.trim() === "" ? { config } : { config, repository }) }); }
  estimate(configurationId: string, repository = ""): Promise<EstimateResource> { return this.request("/estimate", { method: "POST", body: JSON.stringify(runBody(configurationId, repository)) }); }
  /** `selection` is what the check showed; the server refuses to start a run that would read other files. */
  start(configurationId: string, repository = "", selection?: FileSelection, checkedConfig?: unknown): Promise<RunResource> { return this.request("/runs", { method: "POST", body: JSON.stringify({ ...runBody(configurationId, repository), checkedConfig, ...(selection === undefined ? {} : { selection }) }) }); }
  status(runId: string): Promise<RunResource> { return this.request(`/runs/${encodeURIComponent(runId)}`); }
  /** `maximumTokens` raises the run's token limit before it resumes (a run paused on its budget). */
  resume(runId: string, maximumTokens?: number): Promise<RunResource> { return this.request(`/runs/${encodeURIComponent(runId)}/resume`, { method: "POST", ...(maximumTokens === undefined ? {} : { body: JSON.stringify({ maximumTokens }) }) }); }
  /** Frees a run another computer left owned; `owner` is the one the person was shown, so no other is freed. */
  takeOver(runId: string, { pid, host, since }: RunOwner): Promise<RunResource> { return this.request(`/runs/${encodeURIComponent(runId)}/take-over`, { method: "POST", body: JSON.stringify({ pid, host, since }) }); }
  cancel(runId: string): Promise<RunResource> { return this.request(`/runs/${encodeURIComponent(runId)}/cancel`, { method: "POST" }); }
  /** A new audit of the run's project as it is now, with the run's own settings and the run as its incremental base: it reuses what the run finished. */
  startIncremental(baseRunId: string): Promise<RunResource> { return this.request(`/runs/${encodeURIComponent(baseRunId)}/incremental`, { method: "POST" }); }
  respondCheckpoint(runId: string, checkpointId: string, version: string, decision: "approve" | "reject"): Promise<{ readonly accepted: true }> { return this.request(`/runs/${encodeURIComponent(runId)}/checkpoints/${encodeURIComponent(checkpointId)}`, { method: "POST", body: JSON.stringify({ version, decision }) }); }
  /** `acceptSuggested` takes the suggestion of every question marked acceptable that `answers` leaves out. */
  answerPlanQuestions(runId: string, version: string, answers: readonly PlanQuestionAnswer[], acceptSuggested = false): Promise<{ readonly accepted: true }> { return this.request(`/runs/${encodeURIComponent(runId)}/checkpoints/plan-questions`, { method: "POST", body: JSON.stringify({ version, answers, ...(acceptSuggested ? { acceptSuggested: true } : {}) }) }); }
  eventsUrl(runId: string): string { return `${this.baseUrl}/runs/${encodeURIComponent(runId)}/events`; }
  // Bodiless POSTs (resume, cancel) must not declare a JSON body: the server rejects an empty
  // `application/json` body with 400, which the browser QA found silently broke both controls.
  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const response = await fetch(`${this.baseUrl}${path}`, { ...init, headers: { ...(init.body === undefined ? {} : { "content-type": "application/json" }), ...init.headers } });
    if (!response.ok) throw new Error(await failureText(response, `RUN_API_${response.status}`));
    return await response.json() as T;
  }
}

/** The server's own explanation when it gave one, with the status for reference. */
export async function failureText(response: Response, fallback: string): Promise<string> {
  try {
    const body = await response.json() as { message?: unknown };
    return typeof body.message === "string" && body.message !== "" ? `${body.message} (${fallback})` : fallback;
  } catch { return fallback; }
}

export interface RehydratedRun {
  readonly resource: RunResource | null;
  readonly events: readonly RunEvent[];
  /** The reason recorded with the latest state transition, such as why the run failed. */
  readonly reason: string | null;
  readonly error: string | null;
}

export function useRehydratedRun(api: RunApi, runId: string | null, refreshKey: unknown = null): RehydratedRun {
  const [resource, setResource] = useState<RunResource | null>(null);
  const [events, setEvents] = useState<readonly RunEvent[]>([]);
  const [reason, setReason] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const subscribed = useRef<string | null>(null);
  const [letGo, setLetGo] = useState(0);
  const [statusError, setStatusError] = useState<string | null>(null);
  useEffect(() => {
    // Re-subscribing to the same run (after a decision, a cancel or a resume) keeps its last
    // known state on screen until the new read answers, so the page does not blank and lose
    // what the operator was looking at. The event stream replays from the start, so the
    // event list starts over either way.
    const same = subscribed.current === runId;
    subscribed.current = runId;
    if (!same) { setResource(null); setReason(null); setStatusError(null); }
    setEvents([]); setError(null);
    if (runId === null) return;
    let active = true;
    let source: EventSource | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    // What this subscription has received, and the run's state as it last heard it. A stream opened again replays the
    // run's events from the start, and an event's position is its identity, so the ones already here are skipped.
    const received: RunEvent[] = [];
    let state: string | undefined;
    let transitionReason: string | null = null;
    let pending = false;
    let dirty = false;
    let retry: ReturnType<typeof setTimeout> | null = null;
    let retryMs = QUIET_FIRST_MS;
    let ownership: ReturnType<typeof setInterval> | null = null;
    let checkingWait = false;
    let quiet = 0;
    let failures = 0;
    const listen = (): void => {
      let ended = false;
      let position = 0;
      const before = received.length;
      let stream: EventSource;
      try { stream = new EventSource(api.eventsUrl(runId)); }
      catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); return; }
      source = stream;
      stream.onopen = () => { if (active && !ended) setError(null); };
      stream.onmessage = ({ data }) => {
        if (!active || ended) return;
        try {
          const event: unknown = JSON.parse(data as string);
          if (!isRunEvent(event) || event.runId !== runId) throw new Error("INVALID_RUN_EVENT");
          setError(null);
          position += 1;
          if (position <= received.length) return;
          failures = 0;
          received.push(event);
          setEvents((current) => Object.freeze([...current, event]));
          if (event.t === "run_transition" && event.state !== undefined) {
            // Replay drives the listening schedule, but only status can establish the current state.
            state = event.state;
            transitionReason = event.reason ?? null;
            refresh();
          }
        } catch (cause) { ended = true; setError(cause instanceof Error ? cause.message : String(cause)); stream.close(); }
      };
      // The stream ends once the run is not working. The run helper may still move it on (see `listenAgainIn`), so the
      // page listens again then, instead of showing that only after a reload.
      stream.addEventListener?.("end", () => {
        if (!active || ended) return;
        ended = true; stream.close();
        failures = 0;
        setError(null);
        const now = Date.now();
        // A stream scheduled during a wait uses none of the quick checks after the deadline.
        quiet = checkingWait || received.length > before ? 0 : quiet + 1;
        checkingWait = helperWaitUntil(received) > now;
        const wait = listenAgainIn(state, received, quiet, now);
        if (wait !== null) timer = setTimeout(() => { timer = null; if (active) listen(); }, wait);
      });
      stream.onerror = () => {
        if (!active || ended) return;
        ended = true;
        stream.close();
        setError("RUN_EVENT_STREAM_UNAVAILABLE");
        // Reopening alone is not progress. A server may repeatedly drop the same replay.
        const wait = Math.min(QUIET_FIRST_MS * 2 ** failures, QUIET_MOST_MS);
        failures++;
        timer = setTimeout(() => { timer = null; if (active) listen(); }, wait);
      };
    };
    const refresh = () => {
      if (!active || retry !== null) return;
      if (pending) { dirty = true; return; }
      pending = true;
      dirty = false;
      void api.status(runId).then(latest => {
        if (!active) return;
        pending = false;
        retryMs = QUIET_FIRST_MS;
        if (dirty) { refresh(); return; }
        setStatusError(null);
        setResource(latest);
        setReason(latest.state === state ? transitionReason : null);
        // Ownership can change without an event. Poll through the same queue, then subscribe afresh.
        if (ownership !== null && latest.owner === undefined) {
          clearInterval(ownership);
          ownership = null;
          setLetGo(count => count + 1);
          return;
        }
        if (ownership === null && latest.owner !== undefined) {
          ownership = setInterval(() => { if (!pending) refresh(); }, OWNER_ASKED_MS);
        }
        if (source === null) { state = latest.state; listen(); }
      }, (cause: unknown) => {
        if (!active) return;
        pending = false;
        setStatusError(cause instanceof Error ? cause.message : String(cause));
        retry = setTimeout(() => { retry = null; refresh(); }, retryMs);
        retryMs = Math.min(retryMs * 2, QUIET_MOST_MS);
      });
    };
    refresh();
    return () => {
      active = false;
      source?.close();
      if (timer !== null) clearTimeout(timer);
      if (retry !== null) clearTimeout(retry);
      if (ownership !== null) clearInterval(ownership);
    };
  }, [api, runId, refreshKey, letGo]);
  return { resource, events, reason, error: statusError ?? error };
}

/** How often a run another process owns is asked about, while its page is open. */
export const OWNER_ASKED_MS = 10_000;

/** The states the run helper acts on (packages/runtime/src/run-helper.ts): a failed run, and one paused for usage. */
const HELPER_STOPS = new Set(["FAILED", "SUSPENDED_RATE_LIMIT"]);
/** The helper decides on a stop as soon as the run's stream ends, reading a usage window at most; none comes later. */
export const HELPER_DECIDES_MS = 2 * 60_000;
/** A stream is opened again this long after the time the helper waits for, so its resume is there to read. */
export const AFTER_HELPER_WAIT_MS = 5_000;
/** Streams opened again in a row that bring nothing new before the page stops listening; each waits twice as long. */
const QUIET_LISTENS = 6;
const QUIET_FIRST_MS = 2_000;
const QUIET_MOST_MS = 30_000;
const LONGEST_TIMER_MS = 2_147_483_647;
/** The helper may discover an early reset. Each look replays the event log. */
const HELPER_WAIT_CHECK_MS = 60_000;

function helperWaitUntil(events: readonly RunEvent[]): number {
  const last = events.findLast(event => event.t === "helper_action" || event.t === "run_transition");
  return last?.t === "helper_action" && last.action === "wait" ? Date.parse(last.until ?? "") : NaN;
}

/**
 * When to listen to a run's events again after its stream ended, in milliseconds from `now`; null when nothing will move
 * the run on but the person on this page (whose resume, decision or cancel subscribes afresh).
 *
 * The run helper acts on a failed run and one paused for usage once its stream ends: it leaves the stop to the person,
 * or waits until a time and then resumes it, and says so in a `helper_action` event. So the page listens again in a
 * moment while the helper decides on a fresh stop, just after a resume or deadline, and at least once a minute during
 * an announced wait. It stops for a cancelled, blocked or budget-paused run, a stop the helper left, or an old one
 * it never decided on. A finished run is listened to again while its short summary is being written (`short_summary`
 * events), and in the moments after it finished, before the helper has started writing it. `quiet` counts the streams in
 * a row that brought nothing new: after a few, the page stops listening, except while a summary is being written.
 */
export function listenAgainIn(state: string | undefined, events: readonly RunEvent[], quiet: number, now: number): number | null {
  if (state === "COMPLETED") return summaryListen(events, quiet, now);
  if (state === undefined || !HELPER_STOPS.has(state)) return null;
  const stop = events.findLastIndex(({ t }) => t === "run_transition");
  const decision = events.slice(stop + 1).findLast(({ t }) => t === "helper_action");
  const soon = quiet < QUIET_LISTENS ? Math.min(QUIET_FIRST_MS * 2 ** quiet, QUIET_MOST_MS) : null;
  if (decision === undefined) {
    const stopped = Date.parse(events[stop]?.at ?? "");
    return Number.isFinite(stopped) && now - stopped < HELPER_DECIDES_MS ? soon : null;
  }
  if (decision.action === "wait") {
    const until = helperWaitUntil(events);
    return Number.isFinite(until) && until > now ? Math.min(until - now + AFTER_HELPER_WAIT_MS, HELPER_WAIT_CHECK_MS, LONGEST_TIMER_MS) : soon;
  }
  return decision.action === "resume" ? soon : null;
}

/** A summary being written is listened for this often at most, as long as it is written. */
const SUMMARY_LISTEN_MS = 10_000;
/**
 * A summary still being written after this long is taken to have stopped with the process that wrote it: the helper's
 * call and its one retry take ten minutes each at most (HELPER_CALL_TIMEOUT_MS).
 */
export const SUMMARY_WRITES_MS = 25 * 60_000;

/** When to listen again to a finished run for its short summary's sentences; null when none is coming. */
function summaryListen(events: readonly RunEvent[], quiet: number, now: number): number | null {
  const summary = events.findLast(({ t }) => t === "short_summary");
  if (summary?.status === "writing") {
    const started = Date.parse(summary.at ?? "");
    return Number.isFinite(started) && now - started < SUMMARY_WRITES_MS ? Math.min(QUIET_FIRST_MS * 2 ** quiet, SUMMARY_LISTEN_MS) : null;
  }
  if (summary !== undefined || quiet >= QUIET_LISTENS) return null;
  const finished = Date.parse(events.findLast(({ t, state }) => t === "run_transition" && state === "COMPLETED")?.at ?? "");
  return Number.isFinite(finished) && now - finished < HELPER_DECIDES_MS ? Math.min(QUIET_FIRST_MS * 2 ** quiet, QUIET_MOST_MS) : null;
}

export interface Loaded<T> { readonly value: T | null; readonly error: string | null; readonly loading: boolean }

/**
 * Loads the value named by `key`, again whenever `refreshKey` changes. A reload of the same
 * key keeps showing the previous value until the new one arrives, and keeps it (with the
 * error) when the reload fails; a new key starts empty, and a null key loads nothing.
 */
export function useLoaded<T>(key: string | null, load: () => Promise<T>, refreshKey: unknown = null): Loaded<T> {
  const loader = useRef(load);
  loader.current = load;
  const [state, setState] = useState<Loaded<T> & { readonly key: string | null }>({ key: null, value: null, error: null, loading: false });
  useEffect(() => {
    if (key === null) { setState({ key, value: null, error: null, loading: false }); return; }
    let active = true;
    setState((current) => ({ key, value: current.key === key ? current.value : null, error: null, loading: true }));
    void loader.current().then(
      (value) => { if (active) setState({ key, value, error: null, loading: false }); },
      (cause: unknown) => { if (active) setState((current) => ({ key, value: current.key === key ? current.value : null, error: cause instanceof Error ? cause.message : String(cause), loading: false })); });
    return () => { active = false; };
  }, [key, refreshKey]);
  return state.key === key ? state : { value: null, error: null, loading: key !== null };
}

/**
 * The run's progress, read again on every run event and, while `poll` is set (this control plane is executing the
 * run), every few seconds: discovery records parts for an hour between two events.
 */
export function useProgress(api: RunApi, runId: string, refreshKey: unknown, poll: boolean): Loaded<RunProgress> {
  const [state, setState] = useState<Loaded<RunProgress> & { runId: string } | null>(null);
  const request = useRef<(event: boolean) => void>(() => {});
  useEffect(() => {
    let pending: AbortController | undefined;
    let timeout: ReturnType<typeof setTimeout>;
    let trailing = false;
    function read(event: boolean): void {
      if (pending) { if (event) trailing = true; return; }
      const controller = new AbortController();
      pending = controller;
      setState((old) => ({ runId, value: old?.runId === runId ? old.value : null, loading: true, error: null }));
      function settle(value: RunProgress | null, error: string | null): void {
        if (pending !== controller) return;
        clearTimeout(timeout);
        pending = undefined;
        setState((old) => ({ runId, value: value ?? old?.value ?? null, loading: false, error }));
        if (trailing) { trailing = false; read(false); }
      }
      // A transport can ignore cancellation. Release the slot even if its promise never settles.
      timeout = setTimeout(() => {
        controller.abort();
        settle(null, "Progress request timed out");
      }, 6 * PROGRESS_POLL_MS);
      void api.progress(runId, controller.signal).then(
        (value) => settle(value, null),
        (cause: unknown) => settle(null, cause instanceof Error ? cause.message : String(cause)),
      );
    }
    request.current = read;
    return () => { clearTimeout(timeout); pending?.abort(); pending = undefined; };
  }, [api, runId]);
  useEffect(() => { request.current(true); }, [api, runId, refreshKey]);
  useEffect(() => {
    if (!poll) return;
    const timer = setInterval(() => request.current(false), PROGRESS_POLL_MS);
    return () => clearInterval(timer);
  }, [poll]);
  return state?.runId === runId ? state : { value: null, error: null, loading: true };
}

/** The current time, moved on every `interval` while `running`, so an elapsed time on screen counts on. */
export function useNow(running: boolean, interval = 1_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), interval);
    return () => clearInterval(timer);
  }, [running, interval]);
  return now;
}

function runBody(configurationId: string, repository: string): { configurationId: string; repository?: string } {
  return repository.trim() === "" ? { configurationId } : { configurationId, repository };
}
function isRunEvent(value: unknown): value is RunEvent {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const event = value as Record<string, unknown>;
  if (typeof event["t"] !== "string" || typeof event["runId"] !== "string") return false;
  if (event["t"] === "run_transition" && typeof event["state"] !== "string") return false;
  return true;
}
