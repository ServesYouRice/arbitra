import "./summary.css";
import { useState, type ReactElement, type ReactNode } from "react";
import { committedUsd, leftUsd, type DollarRecord } from "@arbitra/runtime/dollar-limit.js";
import { readFailure } from "@arbitra/runtime/failure-kinds.js";
import type { ArtifactDescriptor } from "../../api/artifacts.js";
import { useLoaded, useNow, type Loaded, type RunOverview, type RunProgress, type RunResource } from "../../api/runs.js";
import type { RunEvent } from "../../api/sse.js";
import { useApis } from "../../app/apis.js";
import { formatTime, gateReasonLabel, isActive } from "../../app/format.js";
import { GateVerdict } from "../../app/marks.js";
import { Link, type RunTab } from "../../app/router.js";
import { tokens as limitWords } from "../../app/token-limit.js";
import { counted, dollars, duration, failureWords, helperWaiting, helperWords, limitWaits, limitWaitWords, optionalStepWords, partsReadWords, routeSwitchWords, routeWord, SEVERITIES, severityWord, sleptSpans, sleptWords, stepDoing, tokenWords, type Mode, type Verdict } from "../../app/words.js";
import { CopyButton } from "../../controls/CopyButton.js";
import { useEvaluationMetrics, type ConfirmedYield } from "../../views/evaluation/api.js";
import { FeatureOutcome, HandoffDownload } from "../../views/feature/FeatureView.js";
import type { PersistedPlan } from "../../views/plan/traceability.js";
import { RUN_ARTIFACT_KINDS, useRunArtifact } from "../../views/issue-board/run-artifacts.js";
import { Handoff, Outcome, Planning, useTestingView } from "../../views/testing/TestingView.js";
import { planReview, runTime, stageNotes, stageTimes, stageWaits, stepModels, type CriticResultRecord, type CritiqueRecord, type PreflightRecord } from "./facts.js";
import { notificationsSupported, useNotifyChoice } from "./notify.js";
import { configuredChecker, modelName, record } from "./models.js";
import { Missed } from "./Missed.js";
import { isDraftPlan, PlanCard } from "./PlanCard.js";
import { RepositoryChanged, reusesFinishedWork } from "./RepositoryChanged.js";
import { reportText } from "./RunReport.js";
import { SendReport } from "./SendReport.js";
import { ShortSummary } from "./ShortSummary.js";
import { StageGraph, stageViews } from "./StageGraph.js";
import { Problem } from "./RunHeader.js";
import { ownerWords } from "./owner.js";

export interface SummaryProps {
  readonly runId: string;
  readonly mode: Mode;
  readonly run: RunResource | null;
  readonly overview: RunOverview | null;
  readonly overviewError: string | null;
  readonly artifacts: readonly ArtifactDescriptor[];
  readonly recordsLoaded: boolean;
  readonly recordsError: string | null;
  readonly progress: Loaded<RunProgress>;
  readonly events: readonly RunEvent[];
  readonly reason: string | null;
  readonly refreshKey: unknown;
  readonly selectedNode: string | null;
  readonly onSelectNode: (id: string) => void;
  /** Opens an issue's details panel: the evidence of an issue to worry about, one click down. */
  readonly onSelectIssue: (candidateId: string) => void;
  /** The run's records changed here (the short summary was asked for), so the page reads them again. */
  readonly onChanged: () => void;
}

/**
 * What a person needs from the run first. While it works: where it stands, the stages and what it has found so far.
 * When it stopped: what happened and what to do, in words. When it is done: an Audit's issues to worry about first, the
 * plan to save into the project, what needs the person, the issues by verdict and how the run went.
 */
export function SummaryTab(props: SummaryProps): ReactElement {
  const state = props.run?.state ?? props.overview?.state ?? null;
  if (state === null) return <p role="status">reading the run</p>;
  const active = isActive(state);
  // A Feature or Testing run's requirements, tests and handoff show once recorded; empty outcome cards stay hidden while pending.
  const own = props.mode === "audit" ? null : <ModeSummary {...props} pending={active} />;
  if (active) return <div className="summary"><WatchView {...props} state={state} />{own}</div>;
  if (state === "COMPLETED") return <div className="summary">{props.mode === "audit" ? <AuditDone {...props} /> : <OtherDone {...props} />}</div>;
  return <div className="summary"><Stopped {...props} state={state} />{own}</div>;
}

function ModeSummary({ runId, mode, run, artifacts, refreshKey, pending = false }: SummaryProps & { readonly pending?: boolean }): ReactElement {
  return mode === "feature" ? <FeatureSummary runId={runId} run={run} artifacts={artifacts} refreshKey={refreshKey} pending={pending} /> : <TestingSummary runId={runId} run={run} artifacts={artifacts} refreshKey={refreshKey} pending={pending} />;
}

function useStageData({ runId, mode, run, overview, progress, events, artifacts, refreshKey }: SummaryProps, now: number) {
  const { artifacts: api } = useApis();
  const preflight = useRunArtifact<PreflightRecord>(api, artifacts.some(({ kind }) => kind === "preflight") ? runId : null, "preflight", refreshKey).value;
  const critique = useRunArtifact<CritiqueRecord>(api, artifacts.some(({ kind }) => kind === RUN_ARTIFACT_KINDS.criticFeedback) ? runId : null, RUN_ARTIFACT_KINDS.criticFeedback, refreshKey).value;
  const criticResult = useRunArtifact<CriticResultRecord>(api, artifacts.some(({ kind }) => kind === RUN_ARTIFACT_KINDS.criticResult) ? runId : null, RUN_ARTIFACT_KINDS.criticResult, refreshKey).value;
  const workflow = run?.workflow ?? null;
  if (workflow === null) return null;
  const notes = stageNotes({ workflow, progress: progress.value, preflight, critique });
  const waits = stageWaits({ events, configuration: overview?.configuration ?? null, live: overview?.live === true });
  return { workflow, preflight, critique, criticResult, stages: stageViews({ workflow, mode, progress: progress.value, events, now, models: stepModels(overview), notes, waits }) };
}

/** The status line, the stages and what discovery has found so far: the run page while a run works. */
function WatchView(props: SummaryProps & { readonly state: string }): ReactElement {
  const { runId, mode, overview, progress, selectedNode, onSelectNode } = props;
  const live = overview?.live === true;
  const now = useNow(live);
  const data = useStageData(props, now);
  const value = progress.value;
  const running = data?.stages.filter(({ status }) => status === "running") ?? [];
  const first = running[0];
  const node = first === undefined ? undefined : data?.workflow.nodes.find(({ id }) => id === first.id);
  const time = runTime(value, overview, now);
  const stageTime = first?.elapsedMs ?? null;
  const doing = node === undefined ? data?.stages.some(({ status }) => status === "done") === true ? "Between stages" : "Starting" : stepDoing(node, mode);
  const parts = value?.auditors.reduce((total, { partsRead }) => total + partsRead, 0) ?? 0;
  const { spend, recorded } = useApiSpend(runId, props.artifacts, props.refreshKey);
  const facts = [
    ...(value !== null && value.auditors.length > 0 && parts > 0 ? [`${counted(parts, "part")} read`] : []),
    ...(value !== null && value.auditors.length > 0 ? [`${counted(value.found.total, "issue")} found, not checked yet`] : []),
    ...(value === null ? [] : [`${tokenWords(value.tokens.used)}${value.tokens.limit === null ? "" : ` of ${limitWords(value.tokens.limit)}`} tokens`]),
    ...(spend === null ? [] : [`${dollars(spend.total)} through API keys`]),
  ];
  const caps = record(record(record(overview?.configuration?.["workflow"])["modelExecution"])["maximumCostUsd"]);
  const remaining = [
    ...(value !== null && value.tokens.limit !== null ? [`${tokenWords(Math.max(0, value.tokens.limit - value.tokens.used))} tokens remaining`] : []),
    ...Object.entries(caps).flatMap(([alias, cap]) => {
      if (typeof cap !== "number") return [];
      // Calls in progress and calls of unknown cost count too, as they do when the run decides whether it may send another.
      const unsettled = committedUsd(recorded, alias) - (recorded.spentUsd?.[alias] ?? 0);
      return [`${dollars(leftUsd(recorded, alias, cap))} of ${dollars(cap)} remaining (${profileOf(overview, alias).model})${unsettled < 0.005 ? "" : `, with up to ${dollars(unsettled)} held for calls in progress or of unknown cost`}`];
    }),
  ];
  const lastSuccess = lastSuccessfulActivity(props.events, value, overview);
  const openWaits = live ? limitWaits(props.events).filter(({ outcome }) => outcome === null) : [];
  const waitingStageIds = openWaits.length === 0 ? new Set<string>() : new Set(stageWaits({ events: props.events, configuration: overview?.configuration ?? null, live }).keys());
  const runningFinders = (data?.stages ?? []).filter(({ id, status }) => id.startsWith("auditor-") && status === "running");
  const activeFinders = runningFinders.filter(({ id }) => !waitingStageIds.has(id));
  const pendingDecisions = overview?.pendingDecisions ?? 0;
  return <>
    {live ? null : props.run?.owner !== undefined ? <p className="state" data-state="degraded">{ownerWords(props.run.owner)}</p> : <p className="state" data-state="degraded">This arbitra is not running this run. Another arbitra, such as the command line, may be running it, or it stopped when its process ended. Resume it from the header only if nothing else is running it.</p>}
    <section aria-label="now" className="watch-now">
      <div className="watch-now__active" data-watch="active">
        <p className="watch-now__line">{doing}{stageTime !== null ? ` · ${duration(stageTime)} so far` : time === null ? "" : ` · ${duration(time.ms)} so far`}</p>
        {facts.length === 0 ? null : <p className="watch-now__facts">{facts.join(" · ")}</p>}
        {remaining.length === 0 && lastSuccess === null ? null : <p className="note watch-now__meta">{[...remaining, ...(lastSuccess === null ? [] : [lastSuccess])].join(" · ")}</p>}
      </div>
      {openWaits.length === 0 ? null : <div aria-label="provider wait" className="state watch-wait" data-state="degraded" data-watch="provider-wait" role="group">
        <p className="watch-wait__title">Provider wait</p>
        <ul className="plain-list">{openWaits.map((wait) => {
          const profile = profileOf(overview, wait.profile);
          return <li key={wait.profile}>{limitWaitWords(wait, profile.model, profile.route, live, now)}</li>;
        })}</ul>
        {runningFinders.length === 0 ? null : <p className="note">{activeFinders.length > 0 ? `Still working: ${activeFinders.map((stage) => stage.model ?? stage.name).join(", ")}.` : "No other finder is working right now."}</p>}
      </div>}
      {pendingDecisions === 0 ? null : <p className="state" data-state="attention" data-watch="decision" role="status">Waiting for your decision · {counted(pendingDecisions, "pending decision")}.</p>}
      {progress.error === null ? null : <p className="note">The run's progress could not be read just now, so the stages below follow its live events and show no times. The page tries again by itself.</p>}
      <SleptNote events={props.events} />
      <HelperNote events={props.events} stopped={false} mode={props.mode} />
      <RouteNotes events={props.events} overview={overview} excludeOpenWaits={openWaits.length > 0} />
    </section>
    <section aria-labelledby="stages-title" className="summary-section">
      <h2 className="panel-title" id="stages-title">Stages</h2>
      {data === null ? <p className="note">The run's stages are not recorded yet.</p> : <StageGraph stages={data.stages} workflow={data.workflow} selectedId={selectedNode} onSelect={onSelectNode} />}
      {value === null || value.restarted.afterTimeout === 0 ? null : <Restarted restarted={value.restarted} />}
    </section>
    {value === null || value.auditors.length === 0 || value.found.total === 0 ? null : <FoundSoFar found={value.found} />}
    <div className="watch-foot">
      <NotifyToggle />
      <Link className="more-link" to={{ page: "run", runId, tab: "activity", item: null }}>Records</Link>
    </div>
  </>;
}

/** The newest completed step or recorded call activity time while a run works; null before any work has landed. */
function lastSuccessfulActivity(events: readonly RunEvent[], progress: RunProgress | null, overview: RunOverview | null): string | null {
  let completedAt: number | null = null;
  let completedIso: string | null = null;
  const consider = (iso: string | null | undefined): void => {
    if (iso == null) return;
    const ms = Date.parse(iso);
    if (Number.isFinite(ms) && (completedAt === null || ms > completedAt)) { completedAt = ms; completedIso = iso; }
  };
  for (const event of events) if (event.t === "node_completed") consider(event.at);
  for (const stage of progress?.stages ?? []) if (stage.status === "done") consider(stage.endedAt);
  const hasCalls = (progress?.stages.some(({ calls }) => calls > 0) ?? false) || (progress?.auditors.some(({ partsRead }) => partsRead > 0) ?? false);
  if (hasCalls && overview?.updatedAt != null) {
    const updatedMs = Date.parse(overview.updatedAt);
    if (Number.isFinite(updatedMs) && (completedAt === null || updatedMs > completedAt)) return `last call recorded ${formatTime(overview.updatedAt)}`;
  }
  return completedIso === null ? null : `last completed step ${formatTime(completedIso)}`;
}

/**
 * When the computer slept during the run, from its recorded suspends. Observed live (October 26, 2026, macOS): nothing
 * in a run said the Mac had slept, and finding it took `pmset -g log`.
 */
function SleptNote({ events }: { readonly events: readonly RunEvent[] }): ReactElement | null {
  const words = sleptWords(sleptSpans(events));
  return words === null ? null : <p className="note" data-slept="true">{words}</p>;
}

/** How often a wait's "in 14 min" is read again: it is said in whole minutes. */
const WAIT_TICK_MS = 15_000;

/** What the run helper did: "Resumed by the helper at 26 Oct, 14:02, because …", and while the run is stopped, what it waits for. */
function HelperNote({ events, stopped, mode }: { readonly events: readonly RunEvent[]; readonly stopped: boolean; readonly mode: Mode }): ReactElement | null {
  // How long until the helper resumes the run counts down while it waits.
  const now = useNow(stopped && helperWaiting(events), WAIT_TICK_MS);
  const lines = helperWords(events, stopped, mode, now);
  return lines.length === 0 ? null : <>{lines.map((line, index) => <p className="note" data-helper="true" key={index}>{line}</p>)}</>;
}

/** The profile a recorded switch names, as the run's configuration has it: its model and how it is reached. */
function profileOf(overview: RunOverview | null, id: string): { readonly model: string; readonly route: string } {
  const profile = record(record(overview?.configuration?.["models"])[id]);
  const modelId = typeof profile["modelId"] === "string" ? profile["modelId"] : id;
  return { model: modelName(modelId), route: routeWord(typeof profile["transport"] === "string" ? profile["transport"] : "") };
}

/**
 * Each time a model's work went to its fallback, or the run paused with none, in a line: "Switched Opus 5.5 · xhigh
 * from API key to Claude Code at 11 Nov, 08:14, credit out ($182 spent)." Observed live (memoria, November 10–11,
 * 2026): the API credit ran out before the plan, and the switch to the subscription was made by hand. Beside them,
 * each optional step that went to another model, or was left out, when its model's allowance was out, and each wait of
 * a model's calls for its subscription's limit to reset: "Codex's limit for GPT-6.1 Sol resets at 21 Nov, 12:27; GPT-6.1
 * Sol waits and goes on at 21 Nov, 12:28, while the rest of the run goes on."
 */
export function RouteNotes({ events, overview, excludeOpenWaits = false }: { readonly events: readonly RunEvent[]; readonly overview: RunOverview | null; readonly excludeOpenWaits?: boolean }): ReactElement | null {
  const caps = record(record(record(overview?.configuration?.["workflow"])["modelExecution"])["maximumCostUsd"]);
  const lines = events.flatMap((event) => {
    if (event.t === "optional_step_limited" && event.step !== undefined && event.from !== undefined && event.to !== undefined) {
      return [optionalStepWords({ step: event.step, model: profileOf(overview, event.from).model, toModel: event.to === null ? null : profileOf(overview, event.to).model, at: event.at ?? null, resetsAt: event.resetsAt ?? null })];
    }
    if (event.t !== "model_route_switched" || event.from === undefined || event.to === undefined) return [];
    const from = profileOf(overview, event.from); const to = event.to === null ? null : profileOf(overview, event.to);
    const subject = event.reason === "reset" && to !== null ? to : from;
    const cap = caps[event.from];
    return [routeSwitchWords({ model: subject.model, effort: event.effort ?? null, from: from.route, to: to?.route ?? null, toModel: to?.model ?? null, at: event.at ?? null,
      reason: event.reason ?? "", spentUsd: typeof event.spentUsd === "number" ? event.spentUsd : null, capUsd: typeof cap === "number" ? cap : null, resetsAt: event.resetsAt ?? null })];
  });
  // A model's calls waiting in place for its subscription's usage limit to reset, while the rest of the run goes on,
  // with how long until the reset counting down.
  const recorded = limitWaits(events).filter((wait) => !(excludeOpenWaits && wait.outcome === null));
  const live = overview?.live === true;
  const now = useNow(live && recorded.some(({ outcome }) => outcome === null), WAIT_TICK_MS);
  const waits = recorded.map((wait) => { const profile = profileOf(overview, wait.profile); return limitWaitWords(wait, profile.model, profile.route, live, now); });
  lines.push(...waits);
  return lines.length === 0 ? null : <ul aria-label="model switches" className="plain-list note" data-switches="">{lines.map((line, index) => <li key={`${index}:${line}`}>{line}</li>)}</ul>;
}

/** What the run's priced API profiles have spent, may have been charged and hold (the `model-routes` artifact); `spend` is null before any has spent. */
interface RouteRecord extends DollarRecord { readonly pricesAsOf?: string; readonly unpricedCalls?: Readonly<Record<string, number>> }
interface ApiSpend { readonly total: number; readonly byProfile: readonly (readonly [string, number])[]; readonly pricesAsOf: string | null; readonly unpriced: number; readonly uncertain: number }
function dollarAmounts(amounts: Readonly<Record<string, number>> | undefined): Record<string, number> {
  return Object.fromEntries(Object.entries(amounts ?? {}).filter(([, usd]) => Number.isFinite(usd)));
}
/** `uncertain`: dollars that may have been charged and are not known (model-routes.ts), each call at the most it could cost. */
function useApiSpend(runId: string, artifacts: readonly ArtifactDescriptor[] | null, refreshKey: unknown): { readonly spend: ApiSpend | null; readonly recorded: DollarRecord } {
  const { artifacts: api } = useApis();
  const present = artifacts === null || artifacts.some(({ kind }) => kind === "model-routes");
  const routes = useRunArtifact<RouteRecord>(api, present ? runId : null, "model-routes", refreshKey).value;
  // Historical artifacts can contain malformed amounts. Filter before using the shared cap arithmetic.
  const recorded = { spentUsd: dollarAmounts(routes?.spentUsd), uncertainUsd: dollarAmounts(routes?.uncertainUsd), reservedUsd: dollarAmounts(routes?.reservedUsd) };
  const byProfile = Object.entries(recorded.spentUsd).filter(([, usd]) => usd > 0);
  const uncertain = Object.values(recorded.uncertainUsd).reduce((sum, usd) => sum + usd, 0);
  if (byProfile.length === 0 && uncertain <= 0) return { spend: null, recorded };
  return { recorded, spend: { total: byProfile.reduce((sum, [, usd]) => sum + usd, 0), byProfile, pricesAsOf: routes?.pricesAsOf ?? null, unpriced: Object.values(routes?.unpricedCalls ?? {}).reduce((sum, count) => sum + count, 0), uncertain } };
}

function Restarted({ restarted }: { readonly restarted: RunProgress["restarted"] }): ReactElement {
  const limit = restarted.timeoutMs === null ? "their time limit" : duration(restarted.timeoutMs);
  return <details className="disclosure restarted">
    <summary>{restarted.afterTimeout === 1 ? "1 model call" : `${restarted.afterTimeout} model calls`} ran past {limit} and {restarted.afterTimeout === 1 ? "was" : "were"} started again. Which</summary>
    <ul className="plain-list data">{restarted.activities.map((activity) => <li key={activity}>{activity.replace(/[0-9a-f]{16,}/gu, (hash) => `${hash.slice(0, 8)}…`)}</li>)}</ul>
  </details>;
}

/** How many of the issues found so far show at first, and how many more each step shows. */
const FOUND_FIRST = 4;
const FOUND_STEP = 20;

/**
 * Discovery's findings as each part is read, most severe first: not merged and not checked, and said so. A long list
 * opens twenty at a time, or all at once, staying open as more are found, and closes again: a live run finds hundreds.
 */
function FoundSoFar({ found }: { readonly found: RunProgress["found"] }): ReactElement {
  const [count, setCount] = useState(FOUND_FIRST);
  const shown = found.items.slice(0, count);
  const left = found.items.length - shown.length;
  const counts = SEVERITIES.filter((severity) => found.bySeverity[severity] > 0).map((severity) => `${found.bySeverity[severity]} ${severityWord(severity)}`).join(" · ");
  return <section aria-labelledby="found-title" className="summary-section">
    <div className="summary-section__head">
      <h2 className="panel-title" id="found-title">Found so far · not checked yet</h2>
      {counts === "" ? null : <span className="data">{counts}</span>}
    </div>
    {found.total === 0 ? <p className="note">Nothing found yet. Issues appear here as each part of the project is read.</p> : <>
      <ul aria-label="issues found so far" className="found-list">{shown.map((item, index) => <li className="found-item" data-severity={item.severity} key={`${index}:${item.title}`}>
        <span className="found-item__title"><strong>{severityWord(item.severity)}</strong> · <span>{item.title}</span></span>
        <span className="found-item__place">{item.path === null ? "no place recorded" : `${item.path}${item.line === null ? "" : `:${item.line}`}`}</span>
      </li>)}</ul>
      {left === 0 && shown.length <= FOUND_FIRST ? null : <div className="actions">
        {left > FOUND_STEP ? <button className="link-button more-link" type="button" onClick={() => setCount(count + FOUND_STEP)}>Show {FOUND_STEP} more</button> : null}
        {left > 0 ? <button className="link-button more-link" type="button" onClick={() => setCount(Number.POSITIVE_INFINITY)}>All {found.total.toLocaleString("en")}, not checked yet</button> : null}
        {shown.length > FOUND_FIRST ? <button className="link-button more-link" type="button" onClick={() => setCount(FOUND_FIRST)}>Show fewer</button> : null}
      </div>}
    </>}
  </section>;
}

function NotifyToggle(): ReactElement | null {
  const [on, choose] = useNotifyChoice();
  if (!notificationsSupported()) return null;
  return <label className="notify"><input checked={on} type="checkbox" onChange={(event) => choose(event.target.checked)} />Tell me when it ends, pauses or needs me</label>;
}

/** A run that stopped before it was done: what happened and what to do, then where it stopped. */
function Stopped(props: SummaryProps & { readonly state: string }): ReactElement {
  const { runId, state, overview, progress, reason, selectedNode, onSelectNode } = props;
  const data = useStageData(props, Date.now());
  const why = reason ?? overview?.reason ?? null;
  const limit = record(record(overview?.configuration?.["workflow"])["modelExecution"])["maximumTokens"];
  const note: ReactNode = state === "FAILED" ? <FailureNote runId={runId} reason={why} mode={props.mode} reuse={reusesFinishedWork(props.mode, overview)} />
    : state === "SUSPENDED_RATE_LIMIT" ? <UsageLimitPause reason={why} helper={helperWaiting(props.events)} />
    : state === "SUSPENDED_BUDGET" && /MODEL_COST_CAP_REACHED/u.test(why ?? "") ? <Alert title="Paused at its dollar cap"><p className="prose">{failureWords(why).what}</p><p className="prose">{failureWords(why).todo}</p></Alert>
    : state === "SUSPENDED_BUDGET" ? <Alert title="Paused at its token limit">The run reached its limit{typeof limit === "number" ? ` of ${limitWords(limit)} tokens` : ""}, with everything it has done kept. Raise the limit in the header to go on from where it stopped.</Alert>
    : state === "CANCELLED" ? <Alert title="Cancelled">The run was cancelled. What it finished is kept: resume it from the header to go on from where it stopped.</Alert>
    : state === "BLOCKED" ? <Alert title="Needs you" tone="attention">The run waits on the decisions above. Each is recorded at once; the run goes on when you resume it.</Alert>
    : <Alert title="Stopped">The run is not working and its state is not one this page knows.</Alert>;
  return <>
    {note}
    <HelperNote events={props.events} stopped mode={props.mode} />
    <SleptNote events={props.events} />
    <RouteNotes events={props.events} overview={overview} />
    {data === null ? null : <section aria-labelledby="stages-title" className="summary-section">
      <h2 className="panel-title" id="stages-title">Where it stopped</h2>
      <StageGraph stages={data.stages} workflow={data.workflow} selectedId={selectedNode} onSelect={onSelectNode} />
    </section>}
    {progress.value === null || progress.value.found.total === 0 || props.artifacts.some(({ kind }) => kind === RUN_ARTIFACT_KINDS.canonicalIssues) ? null : <FoundSoFar found={progress.value.found} />}
    {props.mode === "audit" && props.artifacts.some(({ kind }) => kind === RUN_ARTIFACT_KINDS.canonicalIssues) ? <IssueCounts runId={runId} /> : null}
  </>;
}

function Alert({ title, tone = "degraded", children }: { readonly title: string; readonly tone?: "degraded" | "refuted" | "attention"; readonly children: ReactNode }): ReactElement {
  return <section aria-label={title} className="summary-alert" data-tone={tone}>
    <h2 className="summary-alert__title">{title}</h2>
    <div className="summary-alert__body">{children}</div>
  </section>;
}

/** What failed and what to do, plainly; the recorded reason one click down, and the report to send the developer. */
function FailureNote({ runId, reason, mode, reuse }: { readonly runId: string; readonly reason: string | null; readonly mode: Mode; readonly reuse: boolean }): ReactElement {
  const words = failureWords(reason, mode);
  return <Alert title="The run failed" tone="refuted">
    {/RUN_REPOSITORY_CHANGED/u.test(reason ?? "") ? <RepositoryChanged runId={runId} mode={mode} detail={reason ?? ""} reuse={reuse} framed={false} /> : <>
      <p className="prose">{words.what}</p>
      <p className="prose">{words.todo}</p>
    </>}
    <details className="disclosure"><summary>What the run recorded</summary><pre className="artifact__content">{reason ?? "no reason recorded"}</pre></details>
    <div className="summary-links">
      <SendReport runId={runId} />
      <CopyButton className="link-button more-link" label="Copy a report to send" read={() => reportText(runId)} />
    </div>
  </Alert>;
}

/** Which allowance ran out and, when the provider said, when it resets; `helper`: the run helper waits to resume it (its note says when). */
export function UsageLimitPause({ reason, helper = false }: { readonly reason: string | null; readonly helper?: boolean }): ReactElement {
  const reading = readFailure(reason);
  const until = reading.rule === "usage-limit" ? reading.resetsAt ?? undefined : undefined;
  const who = reading.rule === "usage-limit" ? reading.cli ?? reading.provider ?? undefined : undefined;
  return <Alert title="Paused for usage">
    <p className="prose">The run paused because {who === undefined ? "a model's" : `${who}'s`} usage limit was reached. Everything it has done is kept.{" "}
      {until === undefined ? helper ? "" : "Resume it from the header once the limit has reset." : <>The limit resets at {formatTime(until)}{helper ? "." : "; resume it from the header then."}</>}</p>
  </Alert>;
}

/**
 * A finished Audit: the issues to worry about first, at most three in two sentences each, then the plan to save, what
 * needs the person, the issues by verdict, how many were probably missed, and how it ran.
 */
function AuditDone(props: SummaryProps): ReactElement {
  const { runId, artifacts, overview, progress, refreshKey } = props;
  const { artifacts: api, evaluation } = useApis();
  const plan = useRunArtifact<PersistedPlan>(api, artifacts.some(({ kind }) => kind === RUN_ARTIFACT_KINDS.plan) ? runId : null, RUN_ARTIFACT_KINDS.plan, refreshKey);
  const metrics = useEvaluationMetrics(evaluation, runId);
  const confirmed = metrics.metrics?.confirmedYield ?? null;
  const data = useStageData(props, Date.now());
  const questions = plan.value?.unresolvedQuestions.filter(({ blocking }) => blocking).length ?? 0;
  // A refresh can retain the overview from before the run completed.
  const failed = props.overviewError !== null || overview?.problem != null;
  const reasons = !failed && overview?.state === "COMPLETED" ? overview.gate?.reasons : undefined;
  const draft = questions > 0 ? true : reasons === undefined ? null : isDraftPlan({ state: "COMPLETED", questions, reasons });
  const unknownTitle = failed ? "The completion check could not be read"
    : overview?.state === "COMPLETED" ? "The completion check was not recorded" : "Reading the completion check";
  // Blocking decisions and coverage gaps appear above Save so the operator sees them before exporting.
  const attentionFirst = questions > 0 || reasons?.some((code) => code === "blocking_critic_feedback" || code === "degraded_coverage" || code === "degraded_critic_coverage" || !KNOWN_GATE_REASONS.has(code));
  const planner = props.run?.workflow?.nodes.some(({ id }) => id === "planner");
  const noPlan = planner === true ? "This run wrote no plan: it found no issue that needs one."
    : planner === false ? "This run’s steps did not include writing a plan." : "This run wrote no plan.";
  const planSection = <>
    {props.recordsError === null ? null : <div>
      <Problem detail={props.recordsError}>The run’s records could not be read.</Problem>
      <button className="button" type="button" onClick={props.onChanged}>Retry records</button>
    </div>}
    {plan.value !== null ? <PlanCard runId={runId} plan={plan.value} questions={questions} draft={draft} unknownTitle={unknownTitle} scripted={overview?.executor === "scripted"} />
      : props.recordsError !== null ? null
      : !props.recordsLoaded ? <p className="state" role="status">reading the run’s records</p>
      : plan.state === "error" ? <Problem detail={plan.error}>The plan could not be read.</Problem>
      : <p className="state" data-state="unexamined">{plan.state === "loading" ? "reading the plan" : noPlan}</p>}
  </>;
  const needsSection = <NeedsYou runId={runId} questions={questions} confirmed={confirmed} reasons={reasons} />;
  return <>
    <ShortSummary recordsReady={props.recordsLoaded && props.recordsError === null} runId={runId} overview={overview} artifacts={artifacts} events={props.events} refreshKey={refreshKey} onSelectIssue={props.onSelectIssue} onChanged={props.onChanged} />
    {attentionFirst ? <>{needsSection}{planSection}</> : <>{planSection}{needsSection}</>}
    <IssueCounts runId={runId} />
    <Missed confirmed={confirmed} />
    <RanFacts runId={runId} mode="audit" overview={overview} progress={progress.value} confirmed={confirmed} critique={data?.critique ?? null} criticResult={data?.criticResult ?? null} workflow={props.run?.workflow ?? null} />
    <SleptNote events={props.events} />
    <HelperNote events={props.events} stopped={false} mode="audit" />
    <RouteNotes events={props.events} overview={overview} />
  </>;
}

/** Gate reasons the Summary says in its own words: work for the person, and what a source-only audit cannot see. */
const KNOWN_GATE_REASONS = new Set(["unresolved_issues", "blocking_plan_questions", "blocking_critic_feedback", "degraded_coverage", "degraded_critic_coverage"]);

/** What only the person can do now, plus coverage gaps, each a link to where it is handled. */
function NeedsYou({ runId, questions, confirmed, reasons }: { readonly runId: string; readonly questions: number; readonly confirmed: ConfirmedYield | null; readonly reasons: readonly string[] | undefined }): ReactElement {
  const items: { readonly text: string; readonly tab: RunTab; readonly action: string; readonly verdict?: Verdict }[] = [
    ...(questions > 0 ? [{ text: `${counted(questions, "question")} only you can answer, before the tasks`, tab: "plan" as const, action: "Answer" }] : []),
    // The saved plan checks each after its tasks, as part of the work, and records its result (plan-export.ts).
    ...(confirmed !== null && confirmed.unsettled > 0 ? [{ text: `${counted(confirmed.unsettled, "issue")} the check could not settle: the plan checks them after its tasks`, tab: "issues" as const, action: "See them", verdict: "unsettled" as const }] : []),
    ...(reasons?.includes("blocking_critic_feedback") ? [{ text: "An objection to the plan that its revision does not answer", tab: "plan" as const, action: "Read it" }] : []),
    ...(reasons?.includes("degraded_coverage") ? [{ text: "Coverage is incomplete: not every part in scope was read in full", tab: "issues" as const, action: "See limits" }] : []),
    ...(reasons?.includes("degraded_critic_coverage") ? [{ text: "The plan review could not cover the whole plan", tab: "plan" as const, action: "Read it" }] : []),
    // Any other reason the gate failed is not work the plan names: it is said as recorded, in words.
    ...(reasons?.filter((code) => !KNOWN_GATE_REASONS.has(code)).map((code) => ({ text: `The gate did not pass: ${gateReasonLabel(code)}`, tab: "how-it-ran" as const, action: "See how it ran" })) ?? []),
  ];
  return <section aria-labelledby="needs-title" className="summary-section">
    <h2 className="panel-title" id="needs-title">Needs you</h2>
    {items.length === 0 ? <p className="note">Nothing needs you before the plan is carried out.</p>
      : <ul className="needs-list">{items.map(({ text, tab, action, verdict }) => <li key={text}><Link to={{ page: "run", runId, tab, item: null, verdict: verdict ?? null }}><span>{text}</span><span aria-hidden="true">{action} →</span></Link></li>)}</ul>}
  </section>;
}

/** The issues by what the check decided: confirmed · unsettled · rejected · not checked. */
function IssueCounts({ runId }: { readonly runId: string }): ReactElement {
  const { evaluation } = useApis();
  const metrics = useEvaluationMetrics(evaluation, runId);
  const value = metrics.metrics?.confirmedYield ?? null;
  const severities = value === null ? "" : SEVERITIES.flatMap((severity) => (value.confirmedBySeverity[severity] ?? 0) > 0 ? [`${value.confirmedBySeverity[severity] ?? 0} ${severityWord(severity)}`] : []).join(", ");
  return <section aria-labelledby="issues-title" className="summary-section">
    <h2 className="panel-title" id="issues-title">Issues{value === null ? "" : ` · ${counted(value.candidates, "found", "found")}`}</h2>
    {value === null ? <p className="state" data-state={metrics.state === "error" ? "degraded" : "unexamined"}>{metrics.state === "error" ? `The issue counts could not be read (${metrics.error ?? "error"}).` : metrics.state === "loading" ? "reading the issues" : "No issue was recorded."}</p> : <>
      <div className="verdicts">
        <VerdictCount runId={runId} count={value.confirmed} verdict="confirmed" detail={severities} />
        <VerdictCount runId={runId} count={value.unsettled} verdict="unsettled" detail="the check could not settle them" />
        <VerdictCount runId={runId} count={value.rejected} verdict="rejected" detail="each with its reason" />
        <VerdictCount runId={runId} count={value.notChecked + value.acceptedUnchecked} verdict="not checked" detail={value.acceptedUnchecked === 0 ? "below the plan's bar, or left open" : `${value.acceptedUnchecked} of them accepted by the reviewers without a check`} />
      </div>
      <Link className="more-link" to={{ page: "run", runId, tab: "issues", item: null }}>Open the issues</Link>
    </>}
  </section>;
}

/** One verdict's count, a link to those issues on the Issues tab. */
function VerdictCount({ runId, count, verdict, detail }: { readonly runId: string; readonly count: number; readonly verdict: Verdict; readonly detail: string }): ReactElement {
  return <Link className="verdict" data-verdict={verdict} to={{ page: "run", runId, tab: "issues", item: null, verdict }}><span className="verdict__count">{count.toLocaleString("en")}</span><span className="verdict__words"><span className="verdict__word">{verdict}</span>{detail === "" ? "" : ` · ${detail}`}</span></Link>;
}

/** How the run went, in a few facts: time, tokens, which model did each step at what effort, and whether the plan was reviewed. */
export function RanFacts({ runId, mode, overview, progress, confirmed, critique, criticResult = null, workflow, full = false }: {
  readonly runId: string; readonly mode: Mode; readonly overview: RunOverview | null; readonly progress: RunProgress | null; readonly confirmed: ConfirmedYield | null;
  readonly critique: CritiqueRecord | null; readonly criticResult?: CriticResultRecord | null; readonly workflow: RunResource["workflow"] | null; readonly full?: boolean;
}): ReactElement {
  const now = Date.now();
  const time = runTime(progress, overview, now);
  const perStage = workflow === null || workflow === undefined ? null : stageTimes(workflow, mode, progress, now);
  const models = stepModels(overview);
  // Each finder with how much of the project it read, once its record says: one at 5 of 32 parts is not a third opinion.
  const auditors = [...models].filter(([id]) => id.startsWith("auditor-")).map(([id, label]) => {
    const coverage = progress?.auditors.find(({ auditorId }) => auditorId === id)?.coverage ?? null;
    return coverage === null ? label : `${label} · ${partsReadWords(coverage)}`;
  });
  const covered = progress?.auditors.some(({ coverage }) => coverage !== null) === true;
  const { spend } = useApiSpend(runId, null, overview?.state ?? null);
  const scripted = overview?.executor === "scripted";
  const tokensUsed = progress?.tokens.used ?? confirmed?.tokens ?? null;
  // Every Audit with a planner says whether its plan was reviewed, also when Review the plan was off (the default).
  const review = mode !== "audit" || workflow == null || !workflow.nodes.some(({ id }) => id === "planner") ? null
    : planReview({ workflow, result: criticResult, feedback: critique, state: overview?.state ?? null });
  const reviewed = review === null ? null : <div><dt>reviewed the plan</dt><dd>{[review.reviewed && !scripted ? models.get("critic") : null, review.words].filter(Boolean).join(" · ")}</dd></div>;
  return <section aria-labelledby={full ? "ran-facts-title" : "ran-title"} className="summary-section">
    {full ? <h2 className="panel-title" id="ran-facts-title">Time, tokens and models</h2> : <h2 className="panel-title" id="ran-title">How it ran</h2>}
    <dl className="facts ran-facts">
      <div><dt>time</dt><dd>{time === null ? "not recorded" : `${duration(time.ms)}${perStage === null ? time.recorded ? "" : " from its start to its last record" : ` · ${perStage}`}`}</dd></div>
      {spend === null ? null : <div><dt>API spend</dt><dd>{dollars(spend.total)}{spend.byProfile.length === 0 ? "" : ` · ${spend.byProfile.map(([id, usd]) => `${dollars(usd)} ${modelName(String(record(record(overview?.configuration?.["models"])[id])["modelId"] ?? id))} (${id})`).join(", ")}`}{spend.unpriced > 0 ? ` · ${counted(spend.unpriced, "call")} reported no usage${spend.uncertain > 0 ? "" : ` and ${spend.unpriced === 1 ? "is" : "are"} not counted`}` : ""}{spend.uncertain > 0 ? ` · up to ${dollars(spend.uncertain)} more may have been charged` : ""}{spend.pricesAsOf === null ? "" : ` · priced as of ${spend.pricesAsOf}`}</dd></div>}
      <div><dt>tokens</dt><dd>{scripted ? "none: scripted detectors call no model" : tokensUsed === null ? "not recorded" : `${tokenWords(tokensUsed)}${confirmed?.tokensPerConfirmed == null ? "" : ` · ${tokenWords(confirmed.tokensPerConfirmed)} per confirmed issue`}${(progress?.tokens.callsWithoutUsage ?? 0) > 0 ? ` · ${counted(progress?.tokens.callsWithoutUsage ?? 0, "call")} reported none` : ""}`}</dd></div>
      {mode !== "audit" ? null : scripted ? <><div><dt>found issues</dt><dd>scripted detectors, no model calls</dd></div>{reviewed}</> : <>
        {auditors.length === 0 ? null : <div><dt>found issues</dt><dd>{covered ? <ul aria-label="finders" className="plain-list">{auditors.map((finder) => <li key={finder}>{finder}</li>)}</ul> : auditors.join(", ")}</dd></div>}
        {models.has("verification") ? <div><dt>checked them</dt><dd>{checkers(overview)}</dd></div> : null}
        {models.has("planner") ? <div><dt>wrote the plan</dt><dd>{models.get("planner")}</dd></div> : null}
        {reviewed}
      </>}
    </dl>
    {full ? null : <div className="summary-links">
      <SendReport runId={runId} />
      <CopyButton className="link-button more-link" label="Copy a report to send" read={() => reportText(runId)} />
      <Link className="more-link" to={{ page: "run", runId, tab: "how-it-ran", item: null }}>How it ran, in full</Link>
    </div>}
  </section>;
}

/** Who checks the issues: one model, or (with `roles.mediumVerifier`) the strong one for the severe issues and another for the rest. */
function checkers(overview: RunOverview | null): string {
  const configuration = overview?.configuration ?? null;
  const severe = configuredChecker(configuration, "critical");
  const rest = configuredChecker(configuration, "medium");
  return severe === rest || rest === null ? severe ?? "not recorded" : `${severe ?? "not recorded"} for critical and high issues, ${rest} for the rest`;
}

/** A finished Feature or Testing run: what it produced, as today, and how it ran. */
function OtherDone(props: SummaryProps): ReactElement {
  const { runId, mode, run, overview, progress } = props;
  return <>
    {overview?.gate == null ? null : <section aria-label="How it ended" className="summary-section"><GateVerdict gate={overview.gate} /></section>}
    <ModeSummary {...props} />
    <RanFacts runId={runId} mode={mode} overview={overview} progress={progress.value} confirmed={null} critique={null} workflow={run?.workflow ?? null} />
    <SleptNote events={props.events} />
    <RouteNotes events={props.events} overview={overview} />
  </>;
}

function FeatureSummary({ runId, run, artifacts, refreshKey, pending = false }: { readonly runId: string; readonly run: RunResource | null; readonly artifacts: readonly ArtifactDescriptor[]; readonly refreshKey: unknown; readonly pending?: boolean }): ReactElement | null {
  const apis = useApis();
  const contract = useLoaded(`requirements:${runId}`, () => apis.requirements.current(runId), refreshKey);
  const outcome = artifacts.find(({ kind }) => kind === "feature-outcome");
  const handoff = artifacts.find(({ kind }) => kind === "implementation");
  if (pending && contract.error === null && contract.value === null && outcome === undefined && handoff === undefined) return null;
  return <section aria-labelledby="feature-summary-title" className="summary-section">
    <h2 className="panel-title" id="feature-summary-title">Requirements and handoff</h2>
    {contract.error !== null ? <p className="state" data-state="degraded">The requirements could not be read ({contract.error}).</p>
      : contract.value === null ? pending ? null : <p className="state" data-state="unexamined">{contract.loading ? "reading the requirements" : "No requirements were recorded."}</p>
      : <>
        <p className="prose">{contract.value.contract.featureRequest}</p>
        <p className="data">{contract.value.contract.ambiguities.length} ambiguities · {contract.value.contract.acceptance.length} acceptance assertions</p>
        {contract.value.pendingAmbiguityIds.length === 0 ? null : <p className="state" data-state="attention">{counted(contract.value.pendingAmbiguityIds.length, "proposed default")} wait for your approval</p>}
      </>}
    {outcome === undefined ? pending ? null : <p className="state" data-state="unexamined">No outcome was recorded.</p> : <FeatureOutcome api={apis.artifacts} runId={runId} artifactId={outcome.artifactId} />}
    {pending && handoff === undefined ? null : <HandoffDownload api={apis.artifacts} runId={runId} handoff={handoff} />}
    {run === null ? null : <Link className="more-link" to={{ page: "run", runId, tab: "requirements", item: null }}>Open the requirements</Link>}
  </section>;
}

function TestingSummary({ runId, run, artifacts, refreshKey, pending = false }: { readonly runId: string; readonly run: RunResource | null; readonly artifacts: readonly ArtifactDescriptor[]; readonly refreshKey: unknown; readonly pending?: boolean }): ReactElement | null {
  const apis = useApis();
  const { view, error } = useTestingView(apis.testing, runId, run, refreshKey);
  const planHandoff = artifacts.find(({ kind }) => kind === "implementation");
  const hasHandoff = view !== null && (view.handoff.planArtifactId !== null || view.handoff.verifiedChangeSet !== null || planHandoff !== undefined);
  if (pending && error === null && (view === null || (view.planning === null && view.execution === null && !hasHandoff))) return null;
  return <section aria-labelledby="testing-summary-title" className="summary-section operator-view">
    <h2 className="panel-title" id="testing-summary-title">Tests</h2>
    {error !== null ? <p className="state" data-state="degraded">The testing result could not be read ({error}).</p> : view === null ? <p role="status">reading the testing result</p> : <>
      <p className="prose">{view.configuration.goal}</p>
      {pending && view.planning === null ? null : <Planning view={view} />}
      {view.configuration.mode === "execute" && !view.noWork && (!pending || view.execution !== null) ? <Outcome view={view} /> : null}
      {pending && !hasHandoff ? null : <Handoff view={view} api={apis.testing} runId={runId} planHandoff={planHandoff} artifactApi={apis.artifacts} />}
      <Link className="more-link" to={{ page: "run", runId, tab: "execution", item: null }}>Open the execution record</Link>
    </>}
  </section>;
}
