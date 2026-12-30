import type { ReactElement } from "react";
import type { ArtifactDescriptor } from "../../api/artifacts.js";
import type { RunOverview } from "../../api/runs.js";
import { useApis } from "../../app/apis.js";
import { Link } from "../../app/router.js";
import { counted, severityWord } from "../../app/words.js";
import { CopyButton } from "../../controls/CopyButton.js";
import { useRunArtifact } from "../../views/issue-board/run-artifacts.js";
import { stepModels } from "./facts.js";
import { placeRange, placeText, REVIEW_REJECTION, UNNAMED_CHECK, recordNotice, type RecordNotice, type IssuesData, useCheckAttempts, type IssueView } from "./issues.js";
import { dissentText, NO_REASONS } from "./IssuesTab.js";
import { attemptLabel, listWords, profileLabel } from "./models.js";

/**
 * What the second model asked before a severe issue was rejected answered (`verification-second-opinion-<id>`): the model
 * that answered, the one it stood in for when that one's allowance was out (`askedFor`), or why none could (`unavailable`).
 */
interface SecondOpinion { readonly modelProfileId: string; readonly askedFor?: string; readonly unavailable?: string; readonly second?: { readonly activityId?: string; readonly outcome?: string } | null }

const OUTCOME_WORDS: Readonly<Record<string, string>> = Object.freeze({ CONFIRMED: "confirmed", REJECTED: "rejected", STILL_NEEDS_VERIFICATION: "unsettled" });

/**
 * One issue one click down, from the run's own records: where models disagreed first (R5), then what the finder
 * reported in its own words (untrusted, shown as text), its evidence, who checked it and why, a second opinion asked
 * before rejecting it, who found it, the task that fixes it, and the recorded codes last.
 */
export function IssuePanel({ issues, runId, candidateId, overview, artifacts, refreshKey, eventCount }: {
  readonly issues: IssuesData; readonly runId: string; readonly candidateId: string; readonly overview: RunOverview | null; readonly artifacts: readonly ArtifactDescriptor[]; readonly refreshKey: unknown; readonly eventCount: number;
}): ReactElement {
  const { issueSet, views, notices } = issues;
  if (issueSet.value === null) return <p className="state" data-state={issueSet.state === "error" ? "degraded" : "unexamined"} role={issueSet.state === "loading" ? "status" : undefined}>{issueSet.state === "loading" ? "reading the issue" : "The issues could not be read."}</p>;
  const view = views.find(({ issue }) => issue.candidateId === candidateId);
  if (view === undefined) return <p className="state" data-state="unexamined">This run recorded no issue {candidateId}.</p>;
  return <IssueRecord notices={notices} eventCount={eventCount} runId={runId} view={view} reasoned={views.some(({ issue }) => issue.verificationReason !== undefined)} overview={overview} artifacts={artifacts} refreshKey={refreshKey} />;
}

function notice(record: RecordNotice | null): ReactElement | null {
  return record === null ? null : <span className="state" data-state={record.degraded ? "degraded" : "unexamined"} role="status">{record.text}</span>;
}

function IssueRecord({ notices, runId, view, reasoned, overview, artifacts, refreshKey, eventCount }: {
  readonly notices: IssuesData["notices"]; readonly runId: string; readonly view: IssueView; readonly reasoned: boolean; readonly overview: RunOverview | null; readonly artifacts: readonly ArtifactDescriptor[]; readonly refreshKey: unknown; readonly eventCount: number;
}): ReactElement {
  const { artifacts: api, traces } = useApis();
  const { issue, verdict, places, groupedPlaces, evidence, foundBy, checkedBy, tasks } = view;
  const kind = `verification-second-opinion-${issue.candidateId}`;
  const opinion = useRunArtifact<SecondOpinion>(api, artifacts.some((artifact) => artifact.kind === kind) ? runId : null, kind, refreshKey);
  const second = opinion.value;
  const attempts = useCheckAttempts(traces, second === null || overview?.executor !== "models" ? null : runId, eventCount).value;
  const models = stepModels(overview);
  const configuration = overview?.configuration ?? null;
  const first = places[0];
  const checked = view.checkStatus === "unknown" ? null
    : view.checkStatus === "reviewers" ? REVIEW_REJECTION
    : view.checkStatus !== "checked" ? `Not checked: ${view.checkStatus === "below" ? "below the plan's bar" : "left open"}.`
    : checkedBy === null ? UNNAMED_CHECK
    : `Checked by ${checkedBy}${view.method === null ? " against the code" : ""}: ${verdict === "not checked" ? OUTCOME_WORDS[issue.verificationOutcome ?? ""] ?? "no outcome recorded" : verdict}.`;
  const recorded = second?.second?.activityId === undefined ? undefined : attempts?.get(second.second.activityId);
  const secondModel = second === null ? null : recorded !== undefined ? attemptLabel(configuration, recorded.modelId, recorded.level) : profileLabel(configuration, second.modelProfileId, "secondOpinion") ?? second.modelProfileId;
  const secondSaid = second?.second?.outcome === "REJECTED" ? "also rejected it" : second?.second?.outcome === "CONFIRMED" ? "upheld it" : "could not settle it";
  return <div className="details-stack issue-panel" data-candidate-id={issue.candidateId}>
    <h3 className="issue-panel__title">{issue.claim.title}</h3>
    <p className="data">{severityWord(issue.severity)} · {verdict}{first === undefined ? null : <> · {placeRange(first)} <CopyButton className="link-button" label="Copy the place" text={placeText(first)} /></>}</p>
    {issue.dissent.length === 0 && issue.counterEvidence.length === 0 ? null : <section aria-label="disputed" className="details-section">
      <h4 className="panel-title">Disputed</h4>
      <ul className="plain-list">{issue.dissent.map((vote) => <li className="state" data-state="dissent" key={vote.authorId}>{dissentText(vote, models)}</li>)}
        {issue.counterEvidence.map(({ id, text }) => <li className="state" data-state="dissent" key={id}>against it: {text}</li>)}</ul>
    </section>}
    <section aria-label="what was found" className="details-section">
      <h4 className="panel-title">What was found</h4>
      <p className="state prose issue-panel__words" data-state="tainted">{issue.claim.description}</p>
      <p className="note">In the words of the model that found it.</p>
    </section>
    <section aria-label="evidence" className="details-section">
      <h4 className="panel-title">Evidence</h4>
      {notices.findings !== null ? notice(notices.findings) : evidence.length === 0 ? <p className="state" data-state="unexamined">No evidence was recorded with it.</p>
        : <ul className="plain-list issue-panel__evidence">{evidence.map(({ id, text, places, reports }) => <li key={id}>
          {places.length === 0 ? null : <span className="data">
            {places.length === 1 ? places[0] : `Cited places · ${places.join(", ")}`}
            {reports.length > 1 ? ` · ${counted(places.length, "location")} · ${counted(reports.length, "report")}` : null}
          </span>}
          <pre className="issue-panel__quote">{text}</pre>
          {reports.length <= 1 ? null : <details className="disclosure">
            <summary>Provenance · {counted(reports.length, "report")}</summary>
            <ul className="plain-list data">{reports.map((report) => <li key={`${report.findingId}:${report.evidenceId}`}>{report.finder} · <code>{report.findingId}</code> · <code>{report.evidenceId}</code></li>)}</ul>
          </details>}
        </li>)}</ul>}
    </section>
    <section aria-label="the check" className="details-section">
      <h4 className="panel-title">The check</h4>
      {notice(notices.operations)}
      {notices.operations !== null && issue.verificationOutcome !== null ? <p>Recorded outcome: {OUTCOME_WORDS[issue.verificationOutcome] ?? issue.verificationOutcome}.</p> : null}
      {notice(notices.below)}
      {notices.operations === null && checked !== null ? <p>{checked}</p> : null}
      {issue.verificationReason === undefined ? view.checkStatus !== "checked" ? null : <p className="note">{reasoned ? "The check recorded no reason for it." : NO_REASONS}</p> : <p className="prose">{issue.verificationReason}</p>}
      {notice(recordNotice("the second opinion", opinion))}
      {second === null ? null : second.unavailable !== undefined ? <p>No second model could be asked before rejecting it, so it stays open: {second.unavailable}.</p>
        : <p>Asked a second model before rejecting it: {secondModel} {secondSaid}.{second.askedFor === undefined ? null : ` It stood in for ${profileLabel(configuration, second.askedFor, "secondOpinion") ?? second.askedFor}, whose allowance was out.`}</p>}
    </section>
    <dl className="facts">
      <div><dt>found by</dt><dd>{listWords(foundBy) || "not recorded"}</dd></div>
      <div><dt>places</dt><dd>{notices.findings !== null ? notice(notices.findings) : groupedPlaces.length === 0 ? "none recorded" : <ul className="plain-list">{groupedPlaces.map(({ location, reports }) => <li key={`${location.path}:${location.startLine}:${location.endLine}`}>
        <code>{placeRange(location)}</code>{reports.length > 1 ? <span className="note"> · {groupedPlaces.length === 1 ? `1 location · ${counted(reports.length, "report")}` : counted(reports.length, "report")}</span> : null}
        {reports.length <= 1 ? null : <details className="disclosure">
          <summary>Provenance</summary>
          <ul className="plain-list data">{reports.map((report) => <li key={`${report.findingId}:${report.locationId}`}>{report.finder} · <code>{report.findingId}</code> · <code>{report.locationId}</code></li>)}</ul>
        </details>}
      </li>)}</ul>}</dd></div>
      <div><dt>included in task</dt><dd>{notices.plan !== null ? notice(notices.plan) : tasks.length > 0 ? <ul className="plain-list">{tasks.map(({ id, title }) => <li key={id}><Link to={{ page: "run", runId, tab: "plan", item: `trace:task:${id}` }}>{id} {title}</Link></li>)}</ul>
        : verdict === "unsettled" ? "a check after the plan's tasks, when it is in the plan's scope" : "no task in the plan"}</dd></div>
      {issue.variantOf === undefined ? null : <div><dt>variant of</dt><dd><Link to={{ page: "run", runId, tab: "issues", item: `issue:${issue.variantOf}` }}>{issue.variantOf}</Link></dd></div>}
    </dl>
    <details className="disclosure">
      <summary>Recorded codes</summary>
      <dl className="facts">
        <div><dt>issue</dt><dd><code>{issue.candidateId}</code></dd></div>
        <div><dt>disposition</dt><dd><code>{issue.disposition}</code></dd></div>
        <div><dt>verification</dt><dd><code>{issue.verificationOutcome ?? "none"}</code>{view.method === null ? "" : <> · <code>{view.method}</code></>}</dd></div>
        <div><dt>reviewed by</dt><dd>{issue.coverage.reviewedBy.join(", ") || "no review round"}</dd></div>
        <div><dt>recorded as</dt><dd><ul className="plain-list">{issue.sourceFindingIds.map((id) => <li key={id}><code>{id}</code></li>)}</ul></dd></div>
      </dl>
    </details>
  </div>;
}
