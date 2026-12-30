import type { RunEvent } from "@arbitra/core/runner/events.js";
import type { RunnerGraph } from "@arbitra/core/runner/workflow-runner.js";
import type { ModelActivityTraceRecord } from "@arbitra/persistence/trace.js";
import { sleptSpans } from "./run-host.js";
import { PROGRESS_SEVERITIES, type AuditorProgress, type FinderCoverage, type FoundIssue, type ProgressSeverity, type ProgressTime, type RunProgress, type StageProgress, type VerificationProgress } from "@arbitra/schemas/run-progress.js";

/** States in which the run is not working: it finished, failed, waits on a person or on a limit. */
const STOPPED = new Set(["COMPLETED", "FAILED", "BLOCKED", "CANCELLED", "SUSPENDED_BUDGET", "SUSPENDED_RATE_LIMIT"]);
/** Model activities recorded under a name of their own that belong to a graph node's work. */
const ACTIVITY_STAGES: Readonly<Record<string, string>> = Object.freeze({ "semantic-clustering": "consensus", "peer-review": "consensus", "peer-conflict": "consensus", "critique-check": "critic", "answer-check": "planner" });
const UNIT_FINDINGS = /^findings-(.+)-((?:scope|window)-[0-9a-f]{24})$/u;
const DECLINED_UNIT = /^discovery-declined-(.+)-((?:scope|window|whole)[0-9a-f-]*)$/u;
const ACTIVITY_TRACE = /^model-activity-[0-9a-f]{64}-trace$/u;
const SCOPES = "discovery-scopes-";
/** A model activity's recorded answer, filed under the activity it answers. */
const ACTIVITY_ANSWER = /^model-activity-[0-9a-f]{64}$/u;
/**
 * One turn of a verification question: an issue's own (`verification/<issue>/question`, asked again at a raised output
 * ceiling as `…/higher-ceiling`, or with whole files after a window as `…/whole-files`) or a group's
 * (`verification/group/<hash>/questions`), and of its repairs. A place of
 * a merged issue asked again, and a second opinion, follow a question already answered.
 */
const QUESTION_TURN = /^(verification\/.+?\/questions?)(?:\/whole-files)?(?:\/higher-ceiling)?(?:\/repair-\d+)?\/turn-\d+$/u;
const OWN_QUESTION = /^verification\/(.+)\/question$/u;
const MERGED = "consensus-state";
const BELOW_PLAN_SCOPE = "verification-below-plan-scope";
const QUESTION_GROUPS = "verification-groups";

export interface ProgressDescriptor { readonly artifactId: string; readonly kind: string; readonly nodeId?: string | null }

/** What one artifact contributes, kept small so a cache of many stays small. Artifacts never change, so neither does this. */
export type ArtifactDigest =
  | { readonly kind: "findings"; readonly items: readonly FoundIssue[] }
  | { readonly kind: "trace"; readonly activityId: string; readonly timedOutAndRetried: boolean }
  | { readonly kind: "units"; readonly coverage: FinderCoverage | null }
  /** The merged issues, or those the check leaves out; null when the record does not list them. */
  | { readonly kind: "candidates"; readonly ids: readonly string[] | null }
  | { readonly kind: "groups"; readonly groups: readonly { readonly activityId: string; readonly candidateIds: readonly string[] }[] }
  /** A turn of a verification question: `answered` when it is the question's last, asking for no tool and declining nothing. */
  | { readonly kind: "turn"; readonly answered: boolean }
  | { readonly kind: "other" };

export interface ProgressInput {
  readonly runId: string;
  readonly state: string;
  readonly live: boolean;
  readonly now: string;
  readonly events: readonly RunEvent[];
  readonly graph: RunnerGraph | undefined;
  readonly configuration: { readonly models?: Readonly<Record<string, { readonly modelId?: string }>>; readonly workflow?: Readonly<Record<string, unknown>>; readonly verification?: Readonly<Record<string, unknown>> } | undefined;
  readonly descriptors: readonly ProgressDescriptor[];
  /**
   * The digest of an artifact this read needs: per-unit and final findings, model activity traces, and while the check
   * works, the merged issues, those it leaves out, its groups of questions and its questions' turns.
   */
  readonly digest: (descriptor: ProgressDescriptor) => Promise<ArtifactDigest>;
  readonly traces: readonly ModelActivityTraceRecord[];
}

/** The artifacts whose content the progress read needs; every other artifact is counted by its kind alone. */
export function needsDigest(kind: string, nodeId: string | null = null): boolean {
  return kind.startsWith("findings-") || ACTIVITY_TRACE.test(kind) || kind.startsWith(SCOPES) || kind === MERGED || kind === BELOW_PLAN_SCOPE || kind === QUESTION_GROUPS
    || ACTIVITY_ANSWER.test(kind) && QUESTION_TURN.test(nodeId ?? "");
}

/** Read the parts of an artifact the progress needs from its parsed content. */
export function digestArtifact(kind: string, content: unknown, nodeId: string | null): ArtifactDigest {
  if (kind === MERGED || kind === BELOW_PLAN_SCOPE) {
    // The merged issues are the consensus's candidates, each put to the verifier; the ones left out are listed by ID.
    const listed = kind === MERGED ? record(record(content)["consensus"])["candidates"] : record(content)["candidateIds"];
    if (!Array.isArray(listed)) return { kind: "candidates", ids: null };
    return { kind: "candidates", ids: listed.flatMap((entry: unknown) => { const id = kind === MERGED ? record(entry)["candidateId"] : entry; return typeof id === "string" ? [id] : []; }) };
  }
  if (kind === QUESTION_GROUPS) {
    const groups = Array.isArray(content) ? content.map(record) : [];
    return { kind: "groups", groups: groups.flatMap((group) => typeof group["activityId"] === "string" && Array.isArray(group["candidateIds"])
      ? [{ activityId: group["activityId"], candidateIds: group["candidateIds"].filter((id: unknown): id is string => typeof id === "string") }] : []) };
  }
  if (ACTIVITY_ANSWER.test(kind)) {
    // A question's last turn is its answer: the model asks to read nothing more and declines nothing.
    const value = record(record(content)["value"]);
    return { kind: "turn", answered: Array.isArray(value["toolCalls"]) && value["toolCalls"].length === 0 && (value["refusal"] ?? null) === null && typeof value["text"] === "string" && value["text"].trim() !== "" };
  }
  if (ACTIVITY_TRACE.test(kind)) {
    const value = record(content);
    const attempts = Array.isArray(value["attempts"]) ? value["attempts"].map(record) : [];
    // An attempt the computer's sleep cut was sent again for the sleep, not for running past its time limit.
    return { kind: "trace", activityId: typeof value["activityId"] === "string" ? value["activityId"] : nodeId ?? kind,
      timedOutAndRetried: attempts.some((attempt) => attempt["outcome"] === "retry" && attempt["errorCode"] === "TIMEOUT" && attempt["suspended"] === undefined) };
  }
  if (kind.startsWith(SCOPES)) {
    // Each unit sent is one scope; a unit left unexamined says why (`declined`), and every other one answered.
    const scopes = record(content)["scopes"];
    if (!Array.isArray(scopes)) return { kind: "units", coverage: null };
    const notExamined: Record<string, number> = {};
    for (const scope of scopes.map(record)) if (typeof scope["declined"] === "string") notExamined[scope["declined"]] = (notExamined[scope["declined"]] ?? 0) + 1;
    return { kind: "units", coverage: { units: scopes.length, answered: scopes.length - Object.values(notExamined).reduce((sum, count) => sum + count, 0), notExamined } };
  }
  if (kind.startsWith("findings-") && Array.isArray(content)) {
    const auditorId = nodeId ?? kind.slice("findings-".length);
    return { kind: "findings", items: content.map(record).map((finding): FoundIssue => {
      const location = Array.isArray(finding["locations"]) ? record(finding["locations"][0]) : {};
      const severity = PROGRESS_SEVERITIES.includes(finding["severity"] as ProgressSeverity) ? finding["severity"] as ProgressSeverity : "informational";
      return { title: typeof finding["title"] === "string" ? finding["title"] : "untitled", severity, path: typeof location["path"] === "string" ? location["path"] : null,
        line: typeof location["startLine"] === "number" ? location["startLine"] : null, auditorId };
    }) };
  }
  return { kind: "other" };
}

export async function summariseProgress(input: ProgressInput): Promise<RunProgress> {
  const nodeIds = input.graph?.nodes.map(({ id }) => id) ?? [];
  const auditorIds = (input.graph?.nodes ?? []).filter(({ id, kind }) => kind === "model" && id.startsWith("auditor-")).map(({ id }) => id);
  const { run, stages } = timeline(input.events, nodeIds, input.state, input.live);
  const byStage = new Map<string, { calls: number; tokens: number }>();
  let used = 0; let withoutUsage = 0;
  for (const trace of input.traces) {
    const stage = nodeIds.includes(trace.nodeId) ? trace.nodeId : ACTIVITY_STAGES[trace.nodeId] ?? trace.nodeId;
    const entry = byStage.get(stage) ?? { calls: 0, tokens: 0 };
    const tokens = trace.tokenUsage === null ? null : (trace.tokenUsage.inputTokens ?? 0) + (trace.tokenUsage.outputTokens ?? 0);
    entry.calls += 1; entry.tokens += tokens ?? 0;
    byStage.set(stage, entry);
    if (tokens === null) withoutUsage += 1; else used += tokens;
  }

  const auditors: AuditorProgress[] = [];
  const items: FoundIssue[] = [];
  for (const auditorId of auditorIds) {
    const final = input.descriptors.findLast(({ kind }) => kind === `findings-${auditorId}`);
    const units = input.descriptors.filter(({ kind }) => UNIT_FINDINGS.exec(kind)?.[1] === auditorId);
    const declined = input.descriptors.filter(({ kind }) => DECLINED_UNIT.exec(kind)?.[1] === auditorId).length;
    // The auditor's final record holds every unit's findings and its follow-ups; until it exists, the units' do.
    const sources = final === undefined ? units : [final];
    const found = (await Promise.all(sources.map(async (descriptor) => { const digest = await input.digest(descriptor); return digest.kind === "findings" ? digest.items : []; }))).flat()
      .map((item) => ({ ...item, auditorId }));
    items.push(...found);
    // The record of the units is final once the auditor finished: a whole-snapshot audit writes it before its one call.
    const scopes = final === undefined ? undefined : input.descriptors.findLast(({ kind }) => kind === `${SCOPES}${auditorId}`);
    const sent = scopes === undefined ? null : await input.digest(scopes);
    const coverage = sent?.kind === "units" ? sent.coverage : null;
    // Older runs can lack coverage. A refused follow-up window says nothing about the primary answer.
    const answered = coverage === null
      ? !input.descriptors.some(({ kind }) => kind === `discovery-declined-${auditorId}-whole`)
      : coverage.answered > 0;
    auditors.push({ auditorId, modelId: input.configuration?.models?.[auditorId]?.modelId ?? null, partsRead: units.length === 0 && final !== undefined && answered ? 1 : units.length, partsDeclined: declined,
      findings: found.length, finished: final !== undefined, coverage });
  }
  const rank = (severity: ProgressSeverity): number => PROGRESS_SEVERITIES.indexOf(severity);
  const ordered = items.map((item, index) => ({ item, index })).sort((a, b) => rank(a.item.severity) - rank(b.item.severity) || a.index - b.index).map(({ item }) => item);
  const bySeverity = Object.fromEntries(PROGRESS_SEVERITIES.map((severity) => [severity, items.filter((item) => item.severity === severity).length])) as Record<ProgressSeverity, number>;

  const retried = new Set<string>();
  for (const descriptor of input.descriptors.filter(({ kind }) => ACTIVITY_TRACE.test(kind))) {
    const digest = await input.digest(descriptor);
    if (digest.kind === "trace" && digest.timedOutAndRetried) retried.add(digest.activityId);
  }
  const execution = record(input.configuration?.workflow?.["modelExecution"]);
  const verification = input.configuration === undefined ? null : await checkProgress(input, execution);
  return Object.freeze({
    runId: input.runId, state: input.state, live: input.live, readAt: input.now, run,
    stages: Object.freeze(stages.map((stage) => Object.freeze({ ...stage, calls: byStage.get(stage.nodeId)?.calls ?? 0, tokens: byStage.get(stage.nodeId)?.tokens ?? 0 }))),
    auditors: Object.freeze(auditors),
    found: Object.freeze({ total: items.length, bySeverity: Object.freeze(bySeverity), items: Object.freeze(ordered) }),
    tokens: Object.freeze({ used, callsWithoutUsage: withoutUsage, limit: typeof execution["maximumTokens"] === "number" ? execution["maximumTokens"] : null }),
    restarted: Object.freeze({ afterTimeout: retried.size, timeoutMs: typeof execution["timeoutMs"] === "number" ? execution["timeoutMs"] : null, activities: Object.freeze([...retried].sort()) }),
    verification: verification === null ? null : Object.freeze(verification),
  });
}

/**
 * How many of the issues put to the check have an answer, read while the check works: the merged issues less those a
 * run with `verification.belowPlanScope: "skip"` leaves to the peer vote, and of them, each whose own question, or the
 * group of questions it was asked in, has its last turn recorded. An answer from an earlier attempt, or reused from the
 * run a new run reuses, is recorded in this run too. Null where the records cannot say it: a scripted run (the caller),
 * before the merged issues are recorded, once the check's results are, and while a run that leaves issues out has not
 * yet recorded which, when every merged issue would be a total the check does not have.
 */
async function checkProgress(input: ProgressInput, execution: Readonly<Record<string, unknown>>): Promise<VerificationProgress | null> {
  const latest = (kind: string) => input.descriptors.findLast((descriptor) => descriptor.kind === kind);
  const merged = latest(MERGED);
  if (merged === undefined || latest("verification-results") !== undefined) return null;
  const candidates = await input.digest(merged);
  if (candidates.kind !== "candidates" || candidates.ids === null) return null;
  // The check leaves issues out only when the run says so and its plan has a minimum severity (ModelAuditPipeline.verify).
  const leavesOut = record(input.configuration?.verification)["belowPlanScope"] === "skip" && typeof record(execution["planScope"])["minimumSeverity"] === "string";
  const below = latest(BELOW_PLAN_SCOPE);
  if (leavesOut && below === undefined) return null;
  const skipped = below === undefined ? undefined : await input.digest(below);
  const left = new Set(skipped?.kind === "candidates" ? skipped.ids ?? [] : []);
  const asked = new Set(candidates.ids.filter((id) => !left.has(id)));
  const groups = latest(QUESTION_GROUPS);
  const recordedGroups = groups === undefined ? undefined : await input.digest(groups);
  const grouped = new Map(recordedGroups?.kind === "groups" ? recordedGroups.groups.map(({ activityId, candidateIds }) => [activityId, candidateIds] as const) : []);
  const checked = new Set<string>();
  for (const descriptor of input.descriptors) {
    const question = ACTIVITY_ANSWER.test(descriptor.kind) ? QUESTION_TURN.exec(descriptor.nodeId ?? "")?.[1] : undefined;
    if (question === undefined) continue;
    const own = OWN_QUESTION.exec(question)?.[1];
    // A turn of a question already answered, or about no issue of this check (a variant's), is not read.
    const issues = (grouped.get(question) ?? (own === undefined ? [] : [own])).filter((id) => asked.has(id) && !checked.has(id));
    if (issues.length === 0) continue;
    const turn = await input.digest(descriptor);
    if (turn.kind === "turn" && turn.answered) for (const id of issues) checked.add(id);
  }
  return { checked: checked.size, total: asked.size };
}

interface Clock { elapsed: number | null; open: string | null; startedAt: string | null; endedAt: string | null }
const newClock = (): Clock => ({ elapsed: 0, open: null, startedAt: null, endedAt: null });

/**
 * Each node's status and working time, and the run's, from the event sequence. A node works from its dispatch to its
 * completion, or to the run's stop when the run paused, failed or was cancelled first. A dispatch whose completion is
 * a replay of an earlier attempt adds no time. A run works from each start or resume to its next stop. What the
 * computer slept in between is no working time: an interval still open that lived through a sleep has its awake part so
 * far in `elapsedMs` and goes on from the wake.
 */
export function timeline(events: readonly RunEvent[], nodeIds: readonly string[], state: string, live: boolean): { readonly run: ProgressTime; readonly stages: readonly Omit<StageProgress, "calls" | "tokens">[] } {
  const sleeps = sleptSpans(events).map(({ from, to }) => ({ from: Date.parse(from), to: Date.parse(to) }));
  const awake = (from: number, to: number): number => sleeps.reduce((ms, sleep) => ms - Math.max(0, Math.min(to, sleep.to) - Math.max(from, sleep.from)), Math.max(0, to - from));
  const add = (clock: Clock, from: string | null, to: string | undefined): void => {
    if (clock.elapsed === null) return;
    const span = from === null || to === undefined ? Number.NaN : awake(Date.parse(from), Date.parse(to));
    clock.elapsed = Number.isFinite(span) ? clock.elapsed + span : null;
  };
  const run = newClock();
  const nodes = new Map(nodeIds.map((id) => [id, { clock: newClock(), completed: false, replayedOnly: true, interrupted: false }]));
  // An open interval's start is its event's time, or "" when that event has none.
  const close = (at: string | undefined): void => {
    if (run.open !== null) { add(run, run.open || null, at); run.open = null; run.endedAt = at ?? null; }
    for (const node of nodes.values()) if (node.clock.open !== null) {
      node.clock.startedAt ??= node.clock.open || null;
      add(node.clock, node.clock.open || null, at);
      node.clock.open = null; node.interrupted = true;
    }
  };
  let lastAt: string | undefined;
  for (const event of events) {
    if (event.t === "run_transition" && event.state === "CREATED") {
      // A run whose process ended without recording a stop worked until its last recorded event.
      close(lastAt);
      run.open = event.at ?? ""; run.startedAt ??= event.at ?? null;
    } else if (event.t === "run_transition") {
      if (STOPPED.has(event.state)) close(event.at);
    } else if (event.t === "node_dispatched" || event.t === "node_completed") {
      const node = nodes.get(event.nodeId);
      if (node !== undefined && event.t === "node_dispatched") { node.clock.open = event.at ?? ""; node.interrupted = false; }
      else if (node !== undefined && event.t === "node_completed") {
        if (!event.replayed) { node.clock.startedAt ??= node.clock.open || null; add(node.clock, node.clock.open || null, event.at); node.clock.endedAt = event.at ?? null; node.replayedOnly = false; }
        node.clock.open = null; node.completed = true; node.interrupted = false;
      }
    }
    lastAt = event.at ?? lastAt;
  }
  const working = !STOPPED.has(state);
  const time = (clock: Clock): ProgressTime => {
    const open = clock.open === null || clock.open === "" ? null : clock.open;
    const runs = live && working && open !== null;
    const woke = runs ? sleeps.findLast(({ to }) => to > Date.parse(open))?.to : undefined;
    // An interval still open without its start time leaves the total unknown.
    return { elapsedMs: clock.open === "" || clock.elapsed === null ? null : clock.elapsed + (woke === undefined || open === null ? 0 : awake(Date.parse(open), woke)),
      runningSince: !runs ? null : woke === undefined ? open : new Date(woke).toISOString(), startedAt: clock.startedAt ?? open, endedAt: clock.open === null ? clock.endedAt : null };
  };
  return {
    run: time(run),
    stages: [...nodes].map(([nodeId, node]) => {
      const open = node.clock.open !== null;
      const status: StageProgress["status"] = open && working ? "running" : node.completed ? node.replayedOnly ? "reused" : "done"
        : working ? "waiting" : node.interrupted || open ? state === "FAILED" ? "failed" : "stopped" : "waiting";
      return { nodeId, status, ...time(node.clock) };
    }),
  };
}

function record(value: unknown): Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
