import "./issues.css";
import { Fragment, useEffect, useMemo, type KeyboardEvent, type ReactElement } from "react";
import type { ArtifactDescriptor } from "../../api/artifacts.js";
import type { RunOverview } from "../../api/runs.js";
import { Link, useNavigation, useScrollMemory, useViewState } from "../../app/router.js";
import { counted, SEVERITIES, severityWord, VERDICTS, type Verdict } from "../../app/words.js";
import { describeSuppressionCandidate, describeUnexaminedSurface, type PersistedIssueSet, type PersistedVote } from "../../views/issue-board/model.js";
import { stepModels } from "./facts.js";
import { REVIEW_REJECTION, UNNAMED_CHECK, bySeverity, findText, narrows, NO_FILTER, placeText, shownIssues, useIssues, type IssuesData, type IssueFilter, type IssueView } from "./issues.js";
import { listWords } from "./models.js";

/** How many issues a group shows before "Show N more". */
export const ISSUE_PAGE = 25;
/** How many more each "Show N more" adds, so a group of six hundred stays quick to open and to page through. */
export const ISSUE_STEP = 50;

/** The check began giving its reason on October 25, 2026 (54eb8f9); a run before that recorded none. */
export const NO_REASONS = "This run's check gave no reasons: runs before October 25, 2026 did not ask it for one.";

const GROUP_NOTES: Readonly<Record<Verdict, string>> = Object.freeze({
  confirmed: "Checked against the code and upheld.",
  unsettled: "The check could not settle these from the code alone. The plan checks each one after its tasks and records what it found: on the plans carried out so far, between a third and two thirds of such issues held.",
  rejected: "The reviewers or the verification check rejected these issues.",
  "not checked": "No model checked these: below the plan's bar, or left open. One in a task is checked as that task is carried out.",
});

/**
 * The issues, grouped by what the check decided (confirmed · unsettled · rejected · not checked), most severe first
 * within each group. Each row gives its place in the code, its severity, who found it and who checked it, by model and
 * effort, and says so where models disagreed; the evidence, the check's reason and the record are one click down. The
 * verdict open is part of the address; what the list is narrowed to (severity, disputed, who found it, words) and its
 * order stay as chosen from one verdict to the next.
 */
export function IssuesTab({ runId, overview, artifacts, refreshKey, eventCount, selectedId, onSelect, onOrder }: {
  readonly runId: string; readonly overview: RunOverview | null; readonly artifacts: readonly ArtifactDescriptor[]; readonly refreshKey: unknown; readonly eventCount: number;
  readonly selectedId: string | null; readonly onSelect: (candidateId: string) => void;
  /** Told the candidate IDs the open group lists, in its order, whenever they change: the details panel steps through them. */
  readonly onOrder?: (candidateIds: readonly string[]) => void;
}): ReactElement {
  const { issueSet, views, notices } = useIssues(runId, overview, artifacts, refreshKey, eventCount);
  const { route, navigate } = useNavigation();
  const groups = useMemo(() => VERDICTS.map((verdict) => ({ verdict, views: bySeverity(views.filter((view) => view.verdict === verdict)) })), [views]);
  const [filter, setFilter] = useViewState<IssueFilter>(`run:${runId}:issues:filter`, NO_FILTER);
  useScrollMemory(`run:${runId}:issues`, issueSet.value !== null);
  // Find reads each issue once per reading of the records, not once per keystroke.
  const texts = useMemo(() => new Map(views.map((view) => [view, findText(view)])), [views]);
  // Who found the issues: the same choice under every verdict.
  const finders = useMemo(() => [...new Set(views.flatMap(({ foundBy }) => foundBy))], [views]);
  const selected = views.find(({ issue }) => issue.candidateId === selectedId);
  // The group open: the one in the address, else the selected issue's, else the first that holds any.
  const current = (route.page === "run" ? route.verdict ?? null : null) ?? selected?.verdict ?? groups.find(({ views: members }) => members.length > 0)?.verdict ?? "confirmed";
  const group = groups.find(({ verdict }) => verdict === current) ?? groups[0];
  // The open group's issues as its list shows them, narrowed and in the order chosen: worked out here, and only here.
  const listed = useMemo(() => group === undefined ? [] : shownIssues(group.views, filter, (view) => texts.get(view) ?? findText(view)), [group, filter, texts]);
  // The details panel steps through the issues as listed, past the rows shown too, since a selected issue stays in view.
  const order = listed.map(({ issue }) => issue.candidateId).join("\u0000");
  useEffect(() => { onOrder?.(order === "" ? [] : order.split("\u0000")); }, [order, onOrder]);
  if (issueSet.value === null) return <section aria-label="issues" className="not-yet">
    <p className="state" data-state={issueSet.state === "error" ? "degraded" : "unexamined"} role={issueSet.state === "loading" ? "status" : undefined}>{issueSet.state === "loading" ? "reading the issues" : `The issues could not be read${issueSet.error === null ? "" : ` (${issueSet.error})`}.`}</p>
  </section>;
  // A verdict rewrites the address in place, as a selection does: the back button walks tabs, not verdicts.
  const choose = (verdict: Verdict): void => { if (route.page === "run") navigate({ ...route, verdict }, { replace: true }); };
  const keys = (event: KeyboardEvent<HTMLButtonElement>, index: number): void => {
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (step === 0) return;
    const next = VERDICTS[(index + step + VERDICTS.length) % VERDICTS.length] ?? "confirmed";
    choose(next);
    document.getElementById(tabId(next))?.focus();
  };
  return <section aria-label="issues" className="issues">
    <p className="issues__counts">{counted(views.length, "issue")} · {groups.map(({ verdict, views: members }) => `${members.length.toLocaleString("en")} ${verdict}`).join(" · ")}</p>
    {Object.entries(notices).map(([source, note]) => note === null ? null : <p key={source} className="state" data-state={note.degraded ? "degraded" : "unexamined"} role="status">{note.text}</p>)}
    {/* Only the open group's panel exists, so only its tab names a panel it controls. */}
    <div aria-label="verdict" className="verdict-tabs" role="tablist">{groups.map(({ verdict, views: members }, index) => <button aria-controls={verdict === current ? panelId(verdict) : undefined} aria-selected={verdict === current} className="verdict-tab" data-verdict={verdict}
      id={tabId(verdict)} key={verdict} role="tab" tabIndex={verdict === current ? 0 : -1} type="button" onClick={() => choose(verdict)} onKeyDown={(event) => keys(event, index)}>
      {verdict.charAt(0).toUpperCase()}{verdict.slice(1)} · {members.length.toLocaleString("en")}</button>)}</div>
    {group === undefined ? null : <IssueGroup notices={notices} key={group.verdict} runId={runId} verdict={group.verdict} views={group.views} listed={listed} filter={filter} onFilter={setFilter} finders={finders} selectedId={selectedId} onSelect={onSelect} models={stepModels(overview)} />}
    <Unseen issueSet={issueSet.value} models={stepModels(overview)} />
  </section>;
}

const slug = (verdict: Verdict): string => verdict.replace(/\s+/gu, "-");
const tabId = (verdict: Verdict): string => `verdict-tab-${slug(verdict)}`;
const panelId = (verdict: Verdict): string => `verdict-panel-${slug(verdict)}`;

/**
 * One verdict's issues. Its severity counts narrow the list to those severities; Disputed only, Found by and Find narrow
 * it further, and By file orders it by place. It shows a page, then fifty more, or all of them, on request.
 */
function IssueGroup({ notices, runId, verdict, views, listed, filter, onFilter, finders, selectedId, onSelect, models }: {
  readonly notices: IssuesData["notices"]; readonly runId: string; readonly verdict: Verdict; readonly views: readonly IssueView[]; readonly listed: readonly IssueView[]; readonly filter: IssueFilter; readonly onFilter: (filter: IssueFilter) => void;
  readonly finders: readonly string[]; readonly selectedId: string | null; readonly onSelect: (candidateId: string) => void; readonly models: ReadonlyMap<string, string>;
}): ReactElement {
  const [limit, setLimit] = useViewState<number>(`run:${runId}:issues:limit:${verdict}`, ISSUE_PAGE);
  // A selected issue stays in view even when it sorts past the issues shown.
  const selectedIndex = listed.findIndex(({ issue }) => issue.candidateId === selectedId);
  const shown = listed.slice(0, Math.max(limit, selectedIndex + 1));
  const rest = listed.length - shown.length;
  // A severity chosen under another verdict stays here as a pressed count, at 0, so it can be let go.
  const severities = SEVERITIES.flatMap((severity) => { const count = views.filter(({ issue }) => issue.severity === severity).length; return count === 0 && !filter.severities.includes(severity) ? [] : [{ severity, count }]; });
  const planned = views.filter(({ tasks }) => tasks.length > 0).length;
  // A run before the check gave reasons has none at all: said once here, not on every row.
  const reasoned = views.some(({ issue }) => issue.verificationReason !== undefined);
  const groupNote = verdict === "not checked" && views.some((view) => view.checkStatus === "checked" || view.checkStatus === "unknown") ? null
    : verdict === "rejected" && views.length > 0 && views.every((view) => view.checkStatus === "checked") && !reasoned ? `The check found these are not problems. ${NO_REASONS}`
    : verdict === "unsettled" && views.length > 0 && !reasoned ? `${GROUP_NOTES[verdict]} ${NO_REASONS}` : GROUP_NOTES[verdict];
  const plan = planned === 0 ? null : planned === views.length ? "all in the plan" : `${planned.toLocaleString("en")} in the plan`;
  const toggle = (severity: string): void => onFilter({ ...filter, severities: filter.severities.includes(severity) ? filter.severities.filter((chosen) => chosen !== severity) : [...filter.severities, severity] });
  const finder = filter.finder === null ? "" : filter.finder === "alone" ? "alone" : `model:${filter.finder.model}`;
  const chooseFinder = (value: string): void => onFilter({ ...filter, finder: value === "" ? null : value === "alone" ? "alone" : { model: value.slice("model:".length) } });
  return <section aria-label={`${verdict} issues`} className="issue-group" id={panelId(verdict)} role="tabpanel">
    <div className="issue-group__head">
      <p className="issue-group__counts data">
        {severities.length === 0 ? null : <span aria-label="severity" className="issue-toggles" role="group">{severities.map(({ severity, count }, index) => <Fragment key={severity}>
          {index === 0 ? null : <span aria-hidden="true"> · </span>}
          <button aria-pressed={filter.severities.includes(severity)} className="issue-toggle" type="button" onClick={() => toggle(severity)}>{count.toLocaleString("en")} {severityWord(severity)}</button>
        </Fragment>)}</span>}
        {plan === null ? null : <>{severities.length === 0 ? null : <span aria-hidden="true"> · </span>}<span>{plan}</span></>}
        {severities.length === 0 && plan === null ? "none" : null}
      </p>
      <div className="issue-filters">
        {filter.disputed || views.some(({ issue }) => issue.dissent.length > 0) ? <button aria-pressed={filter.disputed} className="issue-toggle" type="button" onClick={() => onFilter({ ...filter, disputed: !filter.disputed })}>Disputed only</button> : null}
        {finders.length < 2 ? null : <label className="find">Found by<select value={finder} onChange={(event) => chooseFinder(event.target.value)}>
          <option value="">any model</option>{finders.map((name) => <option key={name} value={`model:${name}`}>{name}</option>)}<option value="alone">one model only</option>
        </select></label>}
        <button aria-pressed={filter.order === "file"} className="issue-toggle" type="button" onClick={() => onFilter({ ...filter, order: filter.order === "file" ? "severity" : "file" })}>By file</button>
        <label className="find">Find<input placeholder="file or words" type="search" value={filter.query} onChange={(event) => onFilter({ ...filter, query: event.target.value })} /></label>
      </div>
    </div>
    {groupNote === null ? null : <p className="note">{groupNote}</p>}
    {narrows(filter) ? <p className="data" role="status">{listed.length.toLocaleString("en")} of {views.length.toLocaleString("en")} match</p> : null}
    {shown.length === 0 ? <p className="state" data-state="unexamined">{views.length === 0 ? `No issue is ${verdict}.` : "No issue here matches."}</p>
      : <ol aria-label={`${verdict} issues, ${filter.order === "file" ? "by file" : "most severe first"}`} className="issue-rows">{shown.map((view) => <IssueRow notices={notices} key={view.issue.candidateId} runId={runId} view={view} reasoned={reasoned} selected={view.issue.candidateId === selectedId} onSelect={onSelect} models={models} />)}</ol>}
    {rest === 0 ? null : <div className="issue-more">
      <button className="link-button more-link" type="button" onClick={() => setLimit(shown.length + ISSUE_STEP)}>Show {Math.min(rest, ISSUE_STEP).toLocaleString("en")} more</button>
      {rest > ISSUE_STEP ? <button className="link-button more-link" type="button" onClick={() => setLimit(Number.POSITIVE_INFINITY)}>Show all</button> : null}
    </div>}
  </section>;
}

/** Who voted against the conclusion, as their model, and how. */
export function dissentText({ authorId, disposition, reason }: PersistedVote, models: ReadonlyMap<string, string>): string {
  const did = disposition === "reject" ? "rejected it" : disposition === "accept" ? "upheld it" : "could not decide";
  return `${models.get(authorId) ?? authorId} ${did}: ${reason}`;
}

function IssueRow({ notices, runId, view, reasoned, selected, onSelect, models }: { readonly notices: IssuesData["notices"]; readonly runId: string; readonly view: IssueView; readonly reasoned: boolean; readonly selected: boolean; readonly onSelect: (candidateId: string) => void; readonly models: ReadonlyMap<string, string> }): ReactElement {
  const { issue, verdict, places, groupedPlaces, foundBy, checkedBy } = view;
  const first = places[0];
  const firstReports = groupedPlaces[0]?.reports.length ?? 1;
  const placeSummary = first === undefined ? "no place recorded"
    : places.length > 1 ? `${placeText(first)} · and ${counted(places.length - 1, "more place")}`
    : firstReports > 1 ? `${placeText(first)} · 1 location · ${counted(firstReports, "report")}`
    : placeText(first);
  const reason = view.checkStatus !== "checked" || (verdict !== "rejected" && verdict !== "unsettled") ? null : issue.verificationReason ?? (reasoned && verdict === "rejected" ? "The check recorded no reason for it." : null);
  return <li className="issue-row" data-candidate-id={issue.candidateId} data-selected={selected} data-severity={issue.severity}>
    <div className="issue-row__head">
      <button aria-pressed={selected} className="issue-row__title" type="button" onClick={() => onSelect(issue.candidateId)}>{issue.claim.title}</button>
      <span className="issue-row__severity">{severityWord(issue.severity)}</span>
    </div>
    <p className="issue-row__facts">
      {notices.findings === null ? <span className="issue-row__place">{placeSummary}</span> : null}
      {foundBy.length === 0 ? null : <span>found by {listWords(foundBy)}</span>}
      {notices.operations !== null || view.checkStatus !== "checked" ? null : <span>{checkedBy === null ? UNNAMED_CHECK : `checked by ${checkedBy}`}</span>}
      <button aria-label={`Review evidence: ${issue.claim.title}`} aria-pressed={selected} className="link-button issue-row__action" type="button" onClick={() => onSelect(issue.candidateId)}>Review evidence</button>
    </p>
    {issue.dissent.length === 0 ? null : <p className="issue-row__dissent state" data-state="dissent">disputed · {issue.dissent.map((vote) => dissentText(vote, models)).join(" · ")}</p>}
    {reason === null ? null : <p className="issue-row__reason">{reason}</p>}
    {view.checkStatus === "reviewers" ? <p className="issue-row__reason">{REVIEW_REJECTION}</p> : null}
    {view.checkStatus === "below" || view.checkStatus === "open" ? <p className="issue-row__reason">not checked: {view.checkStatus === "below" ? "below the plan's bar" : "left open"}</p> : null}
    {issue.variantOf === undefined ? null : <p className="issue-row__variant">variant of <Link to={{ page: "run", runId, tab: "issues", item: `issue:${issue.variantOf}` }}>{issue.variantOf}</Link></p>}
  </li>;
}

const SECURITY_WORDS: Readonly<Record<string, string>> = Object.freeze({
  source_snapshot_only_no_runtime_or_deployment_security_evidence: "It read the source only, not how the project runs or is deployed, so it cannot see security issues that depend on those.",
});

/** What bounds what the issues can mean, folded below them: what was not read in full, and the run's own notes. */
function Unseen({ issueSet, models }: { readonly issueSet: PersistedIssueSet; readonly models: ReadonlyMap<string, string> }): ReactElement {
  const { coverage, limitations } = issueSet;
  const security = coverage.securityCoverage;
  const unexamined = coverage.unexaminedSurfaces.map((entry) => {
    const fields = typeof entry === "object" && entry !== null ? entry as Readonly<Record<string, unknown>> : {};
    const module = typeof fields["surface"] === "string" ? /^module_joint_context:(.+)$/u.exec(fields["surface"])?.[1] : undefined;
    const who = typeof fields["auditorId"] === "string" ? models.get(fields["auditorId"]) ?? fields["auditorId"] : "a finder";
    return module === undefined ? describeUnexaminedSurface(entry) : `${who} did not read ${module} as a whole within its budget`;
  });
  return <details className="disclosure unseen">
    <summary>What the audit could not see</summary>
    <ul className="plain-list unseen__list">
      {coverage.complete ? null : <li>Not every part was read in full, so the issues may not cover everything in scope.</li>}
      {security.degraded ? <li>{SECURITY_WORDS[security.reason ?? ""] ?? `Its view of security is limited${security.reason === null ? "" : ` (${security.reason})`}.`}</li> : null}
      {unexamined.length === 0 ? null : <li>{counted(unexamined.length, "part")} not read in full:<ul className="plain-list">{unexamined.map((line, index) => <li className="data" key={index}>{line}</li>)}</ul></li>}
      {coverage.suppressionCandidates.length === 0 ? null : <li>{counted(coverage.suppressionCandidates.length, "file")} read like instructions to a model, and no issue cites them:<ul className="plain-list">{coverage.suppressionCandidates.map((entry, index) => <li className="data" key={index}>{describeSuppressionCandidate(entry)}</li>)}</ul></li>}
      {coverage.complete && !security.degraded && unexamined.length === 0 && coverage.suppressionCandidates.length === 0 ? <li>Nothing: every part in scope was read.</li> : null}
    </ul>
    {limitations.length === 0 ? null : <details className="disclosure"><summary>The run's notes · {limitations.length.toLocaleString("en")}</summary><ul className="plain-list data">{limitations.map((line, index) => <li key={index}>{line}</li>)}</ul></details>}
  </details>;
}
