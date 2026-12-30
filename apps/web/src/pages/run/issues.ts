import { useEffect, useMemo, useState } from "react";
import { placeSpan } from "@arbitra/runtime/line-span.js";
import { findersOf, issueVerdict } from "@arbitra/runtime/short-summary.js";
import type { ArtifactDescriptor } from "../../api/artifacts.js";
import type { Loaded, RunOverview } from "../../api/runs.js";
import { useApis } from "../../app/apis.js";
import { checkMethodWords, SEVERITIES, type Verdict } from "../../app/words.js";
import type { PersistedFinding, PersistedIssue, PersistedIssueSet, PersistedLocation } from "../../views/issue-board/model.js";
import { RUN_ARTIFACT_KINDS, useRunArtifact, type RunArtifact } from "../../views/issue-board/run-artifacts.js";
import type { PersistedPlan } from "../../views/plan/traceability.js";
import type { TraceApi } from "../../views/traces/api.js";
import { stepModels } from "./facts.js";
import { attemptLabel, configuredChecker } from "./models.js";

/**
 * What the check decided about an issue, counted as `confirmed-yield.ts` counts it, so the Issues tab's groups and the
 * Summary's counts agree: confirmed is upheld by the check; rejected is refused, by the check or the reviewers;
 * unsettled is a question the code could not answer; the rest were not checked (below the plan's bar, or left open).
 * The rule is the one the short summary ranks by (packages/runtime/src/short-summary.ts).
 */
export function verdictOf(issue: Pick<PersistedIssue, "disposition" | "verificationOutcome">): Verdict { return issueVerdict(issue); }

/** The finders of an issue: source finding IDs begin with the finder, and peer review's carry `review-<round>` next. */
export { findersOf };

/** A place as a person reads it: `src/a.ts:40`; with its range, `src/a.ts:40–52`. */
export function placeText({ path, startLine }: PersistedLocation): string { return `${path}:${startLine}`; }
export function placeRange(location: PersistedLocation): string { return placeSpan(location.path, location); }

export interface PlaceReport {
  readonly findingId: string;
  readonly finder: string;
  readonly locationId: string;
}

export interface GroupedPlace {
  readonly location: PersistedLocation;
  readonly reports: readonly PlaceReport[];
}

export interface EvidenceReport {
  readonly findingId: string;
  readonly finder: string;
  readonly evidenceId: string;
}

export interface GroupedEvidence {
  readonly id: string;
  readonly text: string;
  readonly places: readonly string[];
  readonly reports: readonly EvidenceReport[];
}

/**
 * Resolve location IDs within each finding first, then group identical path/range locations
 * and identical path/range/text evidence excerpts while keeping expandable provenance and
 * retaining separate conflicting excerpts.
 */
export function groupFindingLocationsAndEvidence(
  linked: readonly PersistedFinding[],
  finderOf: (findingId: string) => string,
): { readonly places: readonly PersistedLocation[]; readonly groupedPlaces: readonly GroupedPlace[]; readonly evidence: readonly GroupedEvidence[] } {
  const allLocated = new Map<string, PersistedLocation>();
  const placeGroups = new Map<string, { readonly location: PersistedLocation; readonly reports: PlaceReport[] }>();
  for (const finding of linked) {
    const finder = finderOf(finding.sourceFindingId);
    for (const location of finding.locations) {
      if (!allLocated.has(location.id)) allLocated.set(location.id, location);
      const key = `${location.path}\u0000${location.startLine}\u0000${location.endLine}`;
      const existing = placeGroups.get(key);
      const report: PlaceReport = { findingId: finding.sourceFindingId, finder, locationId: location.id };
      if (existing === undefined) placeGroups.set(key, { location, reports: [report] });
      else existing.reports.push(report);
    }
  }
  const evidenceGroups = new Map<string, { readonly id: string; readonly text: string; readonly places: readonly string[]; readonly reports: EvidenceReport[] }>();
  for (const finding of linked) {
    const finder = finderOf(finding.sourceFindingId);
    const ownLocated = new Map(finding.locations.map((location) => [location.id, location]));
    for (const item of finding.evidence) {
      const places = [...new Set(item.locationIds.flatMap(locationId => {
        const location = ownLocated.get(locationId) ?? allLocated.get(locationId);
        return location === undefined ? [] : [placeRange(location)];
      }))];
      // Group by the set, but display the order in which the first report cited it.
      const key = JSON.stringify([[...places].sort(), item.text.trim()]);
      const existing = evidenceGroups.get(key);
      const report: EvidenceReport = { findingId: finding.sourceFindingId, finder, evidenceId: item.id };
      if (existing === undefined) evidenceGroups.set(key, { id: `${finding.sourceFindingId}:${item.id}`, text: item.text, places, reports: [report] });
      else existing.reports.push(report);
    }
  }
  const groupedPlaces = [...placeGroups.values()];
  return { places: groupedPlaces.map(({ location }) => location), groupedPlaces, evidence: [...evidenceGroups.values()] };
}

/** One issue as the Issues tab shows it, joined from the run's records; nothing here is computed that the run did not record. */
export interface IssueView {
  readonly issue: PersistedIssue;
  readonly verdict: Verdict;
  readonly places: readonly PersistedLocation[];
  readonly groupedPlaces: readonly GroupedPlace[];
  readonly evidence: readonly GroupedEvidence[];
  /** Each finder by model and effort (a scripted run's by its detector). */
  readonly foundBy: readonly string[];
  /** Who checked it, by model and effort as its recorded attempt ran, else as the configuration assigns it; null when no checker can be named. */
  readonly checkedBy: string | null;
  /** The check's method when it was not a model's question. */
  readonly method: string | null;
  /** The plan's tasks that fix it. */
  readonly tasks: readonly { readonly id: string; readonly title: string }[];
  readonly checkStatus: "checked" | "reviewers" | "below" | "open" | "unknown";
}

export const REVIEW_REJECTION = "Rejected by the reviewers without a verification check.";
export const UNNAMED_CHECK = "Checked. The record does not name the model.";

interface VerificationOperation { readonly candidateId: string; readonly verification?: { readonly activityId?: string; readonly method?: string } }
interface BelowPlanScope { readonly candidateIds?: readonly string[] }

/** Most severe first; issues of one severity keep the order the run recorded them in. */
export function bySeverity<T extends { readonly issue: { readonly severity: string } }>(views: readonly T[]): readonly T[] {
  return [...views].sort((a, b) => SEVERITIES.indexOf(a.issue.severity as typeof SEVERITIES[number]) - SEVERITIES.indexOf(b.issue.severity as typeof SEVERITIES[number]));
}

/** What Find reads of an issue, in lower case: its ID, title, the finder's words, its places, the check's reason, and who found and checked it. */
export function findText({ issue, places, foundBy, checkedBy }: IssueView): string {
  return [issue.candidateId, issue.claim.title, issue.claim.description, ...places.map(placeRange), issue.verificationReason ?? "", ...foundBy, checkedBy ?? ""].join("\n").toLowerCase();
}

const queryWords = (query: string): readonly string[] => query.toLowerCase().split(/\s+/u).filter((word) => word !== "");

/** Whether an issue's ID, title, the finder's words, a place, the check's reason or who found or checked it contain every word of `query`. */
export function matches(view: IssueView, query: string): boolean {
  const text = findText(view);
  return queryWords(query).every((word) => text.includes(word));
}

/**
 * What the Issues tab narrows a verdict's issues to, and their order. Every part narrows: an issue shows when it is of
 * one of `severities` (any, when none is chosen), disputed when `disputed`, found by `finder` (a model, or `alone`: by
 * one model only), and holds every word of `query`.
 */
export interface IssueFilter {
  readonly query: string;
  readonly severities: readonly string[];
  readonly disputed: boolean;
  readonly finder: { readonly model: string } | "alone" | null;
  /** `severity`: most severe first, as the run recorded them within one; `file`: by the first place's file and line. */
  readonly order: "severity" | "file";
}
export const NO_FILTER: IssueFilter = Object.freeze({ query: "", severities: [], disputed: false, finder: null, order: "severity" });

/** Whether `filter` leaves any issue out; the order leaves none out. */
export function narrows({ query, severities, disputed, finder }: IssueFilter): boolean {
  return queryWords(query).length > 0 || severities.length > 0 || disputed || finder !== null;
}

/**
 * A verdict's issues as the list shows them: those `filter` keeps, in its order. `views` come most severe first; `text`
 * gives each issue's `findText`, so a list read again on every keystroke can keep it from one reading to the next.
 */
export function shownIssues(views: readonly IssueView[], filter: IssueFilter, text: (view: IssueView) => string = findText): readonly IssueView[] {
  const words = queryWords(filter.query);
  const { severities, disputed, finder } = filter;
  const holds = (view: IssueView): boolean => { if (words.length === 0) return true; const read = text(view); return words.every((word) => read.includes(word)); };
  const kept = !narrows(filter) ? views : views.filter((view) => (severities.length === 0 || severities.includes(view.issue.severity))
    && (!disputed || view.issue.dissent.length > 0)
    && (finder === null || (finder === "alone" ? view.foundBy.length === 1 : view.foundBy.includes(finder.model)))
    && holds(view));
  return filter.order === "file" ? byPlace(kept) : kept;
}

/** By the first place's file, then its line; an issue with no place recorded last. A stable sort keeps one place's issues most severe first. */
export function byPlace<T extends { readonly places: readonly PersistedLocation[] }>(views: readonly T[]): readonly T[] {
  const key = ({ places }: T): readonly [string, number] | null => places[0] === undefined ? null : [places[0].path, places[0].startLine];
  return [...views].sort((a, b) => {
    const [left, right] = [key(a), key(b)];
    if (left === null || right === null) return left === right ? 0 : left === null ? 1 : -1;
    return left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : left[1] - right[1];
  });
}

export interface RecordNotice { readonly text: string; readonly degraded: boolean }

export function recordNotice(label: string, artifact: RunArtifact<unknown>): RecordNotice | null {
  if (artifact.state === "loading") return { text: `reading ${label}`, degraded: false };
  if (artifact.state === "error") return { text: `${label} could not be read${artifact.error === null ? "" : " · " + artifact.error}`, degraded: true };
  return null;
}

export interface IssuesData {
  readonly issueSet: RunArtifact<PersistedIssueSet>;
  readonly views: readonly IssueView[];
  readonly notices: Readonly<Record<"findings" | "operations" | "below" | "plan", RecordNotice | null>>;
}

// The join runs above the tab and panel boundaries. Keep malformed records local to those views.
function joinIssues(build: () => readonly IssueView[]): { views: readonly IssueView[]; error: string | null } {
  try {
    return { views: build(), error: null };
  } catch (cause) {
    return { views: [], error: cause instanceof Error ? cause.message : String(cause) };
  }
}

/**
 * The records the Issues tab joins: the issue set, the findings with their places and evidence, the verification
 * operations (which attempt checked each issue), the issues below the plan's bar, the plan's tasks, and the
 * verification stage's model attempts, whose model and effort name the checker each issue actually had.
 */
export function useIssues(runId: string | null, overview: RunOverview | null, artifacts: readonly ArtifactDescriptor[], refreshKey: unknown, eventCount: number): IssuesData {
  const { artifacts: api, traces } = useApis();
  const has = (kind: string) => runId !== null && artifacts.some((artifact) => artifact.kind === kind) ? runId : null;
  const issueSet = useRunArtifact<PersistedIssueSet>(api, runId, RUN_ARTIFACT_KINDS.canonicalIssues, refreshKey);
  const findings = useRunArtifact<readonly PersistedFinding[]>(api, has(RUN_ARTIFACT_KINDS.sourceFindings), RUN_ARTIFACT_KINDS.sourceFindings, refreshKey);
  const operations = useRunArtifact<readonly VerificationOperation[]>(api, has("verification-operations"), "verification-operations", refreshKey);
  const below = useRunArtifact<BelowPlanScope>(api, has("verification-below-plan-scope"), "verification-below-plan-scope", refreshKey);
  const plan = useRunArtifact<PersistedPlan>(api, has(RUN_ARTIFACT_KINDS.plan), RUN_ARTIFACT_KINDS.plan, refreshKey);
  const attempts = useCheckAttempts(traces, overview?.executor === "models" ? runId : null, eventCount);
  const configuration = overview?.configuration ?? null;
  const { views, error } = useMemo(() => joinIssues(() => {
    if (issueSet.value === null) return [];
    const byFinding = new Map((findings.value ?? []).map((finding) => [finding.sourceFindingId, finding]));
    const activities = new Map((operations.value ?? []).map(({ candidateId, verification }) => [candidateId, verification]));
    const belowBar = new Set(below.value?.candidateIds ?? []);
    const tasksByIssue = new Map<string, { id: string; title: string }[]>();
    for (const { id, title, addresses } of plan.value?.tasks ?? []) {
      for (const candidateId of new Set(addresses.issues)) {
        const tasks = tasksByIssue.get(candidateId);
        if (tasks === undefined) tasksByIssue.set(candidateId, [{ id, title }]);
        else tasks.push({ id, title });
      }
    }
    const models = stepModels(overview);
    const scripted = overview?.executor === "scripted";
    return issueSet.value.issues.map((issue): IssueView => {
      const linked = issue.sourceFindingIds.flatMap((id) => byFinding.get(id) ?? []);
      const finderLabel = (findingId: string): string => {
        if (scripted) return "scripted detectors";
        const finder = findersOf([findingId])[0];
        return finder === undefined ? findingId : models.get(finder) ?? finder;
      };
      const { places, groupedPlaces, evidence } = groupFindingLocationsAndEvidence(linked, finderLabel);
      const verdict = verdictOf(issue);
      const verification = activities.get(issue.candidateId);
      const method = verification?.method ?? null;
      const recorded = verification?.activityId === undefined ? undefined : attempts.value?.get(verification.activityId);
      const checkedBy = issue.verificationOutcome === null && verification === undefined ? null
        : method !== null && method !== "single_model_question" ? checkMethodWords(method) ?? method
        : recorded !== undefined ? attemptLabel(configuration, recorded.modelId, recorded.level) : configuredChecker(configuration, issue.severity);
      return {
        issue, verdict, places, groupedPlaces, evidence,
        foundBy: scripted ? ["scripted detectors"] : [...new Set(findersOf(issue.sourceFindingIds).map((finder) => models.get(finder) ?? finder))],
        checkedBy, method: method === "single_model_question" ? null : method,
        tasks: tasksByIssue.get(issue.candidateId) ?? [],
        checkStatus: issue.verificationOutcome !== null || checkedBy !== null ? "checked"
          : operations.state === "loading" || operations.state === "error" ? "unknown"
          : issue.disposition === "rejected" ? "reviewers"
          : below.state === "loading" || below.state === "error" ? "unknown"
          : belowBar.has(issue.candidateId) ? "below" : "open",
      };
    });
  }), [issueSet.value, findings.value, operations.value, operations.state, below.value, below.state, plan.value, attempts.value, overview, configuration]);
  const notices = {
    findings: recordNotice("the places and evidence", findings),
    operations: recordNotice("who checked each issue", operations),
    below: recordNotice("the plan's scope", below),
    plan: recordNotice("the plan's tasks", plan),
  };
  return { issueSet: error === null ? issueSet : { value: null, state: "error", error }, views, notices };
}

export type CheckAttempts = ReadonlyMap<string, { readonly modelId: string; readonly level: string | null; readonly attempt: number }>;
type AttemptState = Loaded<CheckAttempts>;
interface AttemptRead {
  readonly controller: AbortController;
  readonly listeners: Set<(state: AttemptState) => void>;
  state: AttemptState;
  refreshKey: unknown;
  queued: boolean;
}

const attemptCaches = new WeakMap<TraceApi, Map<string, AttemptRead>>();
const idle: AttemptState = { value: null, error: null, loading: false };

function publish(read: AttemptRead, state: AttemptState): void {
  read.state = state;
  for (const notify of read.listeners) notify(state);
}

// A burst during a scan needs just one more pass, starting after the newest event.
async function refreshAttempts(traces: TraceApi, runId: string, read: AttemptRead): Promise<void> {
  if (read.state.loading) { read.queued = true; return; }
  const { signal } = read.controller;
  do {
    read.queued = false;
    publish(read, { value: read.state.value, error: null, loading: true });
    try {
      const value = await readCheckAttempts(traces, runId, signal);
      if (signal.aborted) return;
      publish(read, { value, error: null, loading: false });
    } catch (cause) {
      if (signal.aborted) return;
      publish(read, { value: read.state.value, error: cause instanceof Error ? cause.message : String(cause), loading: false });
    }
  } while (read.queued && !signal.aborted);
}

/** The verification stage's recorded attempts: for each activity, the model and effort level of its last attempt. */
export function useCheckAttempts(traces: TraceApi, runId: string | null, refreshKey: unknown): AttemptState {
  const [current, setCurrent] = useState<{ traces: TraceApi; runId: string; state: AttemptState } | null>(null);
  // A new event must not tear down the subscription or abort its current page.
  useEffect(() => {
    if (runId === null) { setCurrent(null); return; }
    const runs = attemptCaches.get(traces) ?? new Map<string, AttemptRead>();
    attemptCaches.set(traces, runs);
    const read: AttemptRead = runs.get(runId) ?? {
      controller: new AbortController(), listeners: new Set(), state: idle, refreshKey: Symbol(), queued: false,
    };
    runs.set(runId, read);
    const notify = (state: AttemptState): void => setCurrent({ traces, runId, state });
    read.listeners.add(notify);
    notify(read.state);
    return () => {
      read.listeners.delete(notify);
      if (read.listeners.size === 0) {
        runs.delete(runId);
        read.controller.abort();
      }
    };
  }, [traces, runId]);
  useEffect(() => {
    if (runId === null) return;
    const read = attemptCaches.get(traces)?.get(runId);
    if (read === undefined || Object.is(read.refreshKey, refreshKey)) return;
    read.refreshKey = refreshKey;
    void refreshAttempts(traces, runId, read);
  }, [traces, runId, refreshKey]);
  if (runId === null) return idle;
  return current?.traces === traces && current.runId === runId ? current.state : { ...idle, loading: true };
}

async function readCheckAttempts(traces: TraceApi, runId: string, signal: AbortSignal): Promise<CheckAttempts> {
  const attempts = new Map<string, { readonly modelId: string; readonly level: string | null; readonly attempt: number }>();
  // A run checks a few hundred issues; the pages stop at fifty, well past any run recorded.
  for (let offset: number | null = 0, page = 0; !signal.aborted && offset !== null && page < 50; page += 1) {
    const read = await traces.list(runId, { nodeId: "verification" }, offset, 100, signal);
    for (const { trace } of read.entries) {
      // An attempt's activity carries its turn (`…/question/turn-0`); the operation names the activity.
      const activity = trace.activityId.replace(/\/turn-\d+$/u, "");
      const known = attempts.get(activity);
      if (known === undefined || trace.attempt >= known.attempt) attempts.set(activity, { modelId: trace.modelId, level: trace.effortResolved, attempt: trace.attempt });
    }
    offset = read.nextOffset;
  }
  return attempts;
}
