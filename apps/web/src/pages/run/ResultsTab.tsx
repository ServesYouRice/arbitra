import "./results.css";
import { Fragment, useMemo, useState, type ReactElement } from "react";
import { useLoaded, type PlanOutline, type PlanResultRecord } from "../../api/runs.js";
import { useApis } from "../../app/apis.js";
import { formatTime } from "../../app/format.js";
import { Link, useScrollMemory, useViewState } from "../../app/router.js";
import { counted, RESULT_WORDS, severityWord } from "../../app/words.js";
import { holdsWords } from "./find.js";
import { bySeverity } from "./issues.js";
import { firstIncompleteTaskId, isCounted } from "./plan-progress.js";

type Entry = PlanResultRecord["issues"][number];
type Found = PlanResultRecord["foundWhileFixing"][number];
/** The issues and tasks the run's plan holds, by ID: an entry's issue and task link to them only when they are its own. */
interface Known { readonly issues: ReadonlySet<string>; readonly tasks: ReadonlySet<string> }

/**
 * What came of carrying out the plan, from the `results.json` the coding agent writes into the saved plan's folder:
 * the counts first, the entries that break the file's rules (folded), then each issue under what the agent recorded
 * (fixed, no change needed, not reproducible, blocked, or a result in its own words), whether a test failed before the
 * fix and whether the fix was checked end to end, and the defects it found while fixing. The proofs are one click down.
 * Each issue links to its record and each task to the plan's; Find and "Not proven by test" narrow the entries.
 * Until the file exists the tab says so and how it comes to exist; "Read results again" reads the folder afresh.
 */
export function ResultsTab({ runId, planned }: { readonly runId: string; readonly planned: boolean }): ReactElement {
  const { runs } = useApis();
  const [version, setVersion] = useState(0);
  const read = useLoaded(planned ? `plan-results:${runId}` : null, () => runs.planResults(runId), version);
  const outline = useLoaded(planned ? `plan-outline:${runId}` : null, () => runs.planOutline(runId)).value;
  const known = useMemo(() => knownOf(outline), [outline]);
  useScrollMemory(`run:${runId}:results`, read.value !== null);
  const again = <button className="button" disabled={read.loading} type="button" onClick={() => setVersion((value) => value + 1)}>Read results again</button>;
  if (!planned) return <section aria-label="results" className="summary"><p className="state" data-state="unexamined">This run has no plan, so there is nothing to carry out.</p></section>;
  if (read.value === null && read.error === null) return <section aria-label="results" className="summary"><p role="status">reading the results</p></section>;
  const warning = read.error === null ? null : <div className="state" data-state="degraded" role="alert">
    The results could not be read. {read.value === null ? "Progress is unknown." : "The results below are from the last successful read."}
    <details className="disclosure"><summary>What arbitra recorded</summary><p className="data">{read.error}</p></details>
  </div>;
  if (read.value === null) return <section aria-label="results" className="summary">{warning}{again}</section>;
  const record = read.value.results;
  if (record === null) return <section aria-label="results" className="summary">
    {warning}
    <div className="summary-section">
      <h2 className="panel-title">Not carried out yet</h2>
      <p className="prose">The plan has not been carried out yet, or its results are not written down. Save the plan into the project from the <Link to={{ page: "run", runId, tab: null, item: null }}>Summary</Link>, then ask your coding agent to work through it: it records each issue's result in <code>results.json</code> in the plan's folder, which this tab reads.</p>
      <div className="actions">{again}</div>
    </div>
  </section>;
  return <section aria-label="results" className="summary">{warning}<Carried runId={runId} record={record} outline={outline} known={known} again={again} /></section>;
}

/**
 * The plan's own tasks and the issues they fix or check after them, from its order of work. Until it is read (or when
 * it cannot be) nothing links: an entry the executing agent wrote that names no issue or task of the plan, or names a
 * check (`check 01`) rather than a task, never leads to a record that does not exist.
 */
function knownOf(outline: PlanOutline | null): Known {
  if (outline === null) return { issues: new Set(), tasks: new Set() };
  return { issues: new Set([...outline.tasks.flatMap(({ issues }) => issues), ...outline.checks.map(({ candidateId }) => candidateId)]), tasks: new Set(outline.tasks.map(({ id }) => id)) };
}

/** The groups an entry falls in, in this order; a result the agent wrote in its own words keeps its words. */
const GROUPS = ["fixed", "no_change_needed", "not_reproducible", "blocked"] as const;

/** How many entries a group shows before "Show all". */
export const RESULT_PAGE = 10;

/**
 * What came of one kind of work, in a line: the tasks' issues ("125 fixed, 1 recorded in the agent's own words; none
 * turned out wrong"), or the issues checked after the tasks ("5 held and were fixed, 15 did not hold"). The saved
 * plan names a check's entry `check 01`, a task's `TASK-001`.
 */
function workLine(entries: readonly Entry[], checks: boolean): string | null {
  if (entries.length === 0) return null;
  const count = (result: string) => entries.filter((entry) => entry.result === result).length;
  const own = entries.filter(({ result }) => result !== null && !(GROUPS as readonly string[]).includes(result)).length;
  const wrong = count("no_change_needed") + count("not_reproducible");
  const parts = [
    ...count("fixed") === 0 ? [] : [checks ? `${count("fixed")} held and ${count("fixed") === 1 ? "was" : "were"} fixed` : `${count("fixed")} fixed`],
    ...checks ? wrong === 0 ? [] : [`${wrong} did not hold`]
      : [...count("no_change_needed") === 0 ? [] : [`${count("no_change_needed")} needed no change`], ...count("not_reproducible") === 0 ? [] : [`${count("not_reproducible")} could not be reproduced`]],
    ...count("blocked") === 0 ? [] : [`${count("blocked")} blocked`],
    ...own === 0 ? [] : [`${own} recorded in the agent's own words`],
    ...entries.filter(({ result }) => result === null).length === 0 ? [] : [`${entries.filter(({ result }) => result === null).length} not reported yet`],
  ];
  const head = checks ? `${counted(entries.length, "issue")} checked after the tasks` : `The tasks' ${counted(entries.length, "issue")}`;
  return `${head}: ${parts.join(", ")}${!checks && wrong === 0 ? "; none turned out wrong" : ""}.`;
}

/** Whether an entry holds every word of Find in its issue, title, task, result, test or proof, and lacks a test's proof when only those are asked for. */
function kept(entry: Entry | Found, query: string, unproven: boolean): boolean {
  return (!unproven || entry.failedBefore !== true) && holdsWords("issue" in entry ? [entry.issue, entry.title, entry.task, entry.result, entry.test, entry.proof] : [entry.title, entry.where, entry.result, entry.test, entry.proof], query);
}

function rejectedEntries(record: PlanResultRecord): NonNullable<PlanResultRecord["invalid"]> {
  const invalid = [...record.invalid ?? []];
  // The server can omit malformed rows from issues, so its original indexes may have gaps.
  const reasons = new Map<string, number>();
  for (const { entry } of invalid) {
    const label = entry.replace(/^issues\[\d+\] /u, "");
    reasons.set(label, (reasons.get(label) ?? 0) + 1);
  }
  record.issues.forEach((entry, index) => {
    if (isCounted(entry)) return;
    const label = entry.issue + (entry.task === null ? "" : ` (${entry.task})`);
    const remaining = reasons.get(label) ?? 0;
    if (remaining > 0) reasons.set(label, remaining - 1);
    else invalid.push({ entry: `Row ${index + 1} · ${label}`, problems: ["Not counted by the server."] });
  });
  return invalid;
}

function Carried({ runId, record, outline, known, again }: { readonly runId: string; readonly record: PlanResultRecord; readonly outline: PlanOutline | null; readonly known: Known; readonly again: ReactElement }): ReactElement {
  const [query, setQuery] = useViewState<string>(`run:${runId}:results:query`, "");
  const [unproven, setUnproven] = useViewState<boolean>(`run:${runId}:results:unproven`, false);
  const [showInvalid, setShowInvalid] = useState(false);
  const { summary } = record;
  const accepted = useMemo(() => record.issues.filter(isCounted), [record]);
  const filtering = query.trim() !== "" || unproven;
  const entries = filtering ? accepted.filter((entry) => kept(entry, query, unproven)) : accepted;
  const found = filtering ? record.foundWhileFixing.filter((entry) => kept(entry, query, unproven)) : record.foundWhileFixing;
  const own = (list: readonly Entry[]) => list.filter(({ result }) => result !== null && !(GROUPS as readonly string[]).includes(result));
  const unreported = (list: readonly Entry[]) => list.filter(({ result }) => result === null);
  const checks = accepted.filter(({ task }) => /^check\b/u.test(task ?? ""));
  const lines = [workLine(accepted.filter((entry) => !checks.includes(entry)), false), workLine(checks, true)].filter((line) => line !== null);
  const total = accepted.length + record.foundWhileFixing.length;
  const invalidEntries = useMemo(() => rejectedEntries(record), [record]);
  const firstIncomplete = useMemo(() => firstIncompleteTaskId(outline, record), [outline, record]);
  const reviewInvalid = (): void => {
    setShowInvalid(true);
    setTimeout(() => {
      const target = document.getElementById("results-invalid-title");
      if (target === null) return;
      if (!target.hasAttribute("tabindex")) target.setAttribute("tabindex", "-1");
      target.scrollIntoView?.({ block: "nearest" });
      target.focus();
    }, 0);
  };
  const group = (title: string, of: (list: readonly Entry[]) => readonly Entry[], ownWords = false) =>
    <ResultGroup key={title} runId={runId} known={known} title={title} entries={of(entries)} total={filtering ? of(accepted).length : null} ownWords={ownWords} />;
  return <>
    <div className="summary-section">
      <div className="summary-section__head">
        <h2 className="panel-title">Results · {counted(summary.reported, "issue")} reported of {summary.issues}</h2>
        <div className="actions">
          {invalidEntries.length === 0 ? null : <button className="button" type="button" onClick={reviewInvalid}>Review invalid result</button>}
          {firstIncomplete === null ? null : <Link className="button" to={{ page: "run", runId, tab: "plan", item: `trace:task:${firstIncomplete}` }}>Continue at first incomplete task</Link>}
          {again}
        </div>
      </div>
      <p className="data">From <code>{record.relative}/results.json</code> · last written {formatTime(record.modifiedAt)}</p>
      <div className="verdicts">
        <div className="verdict"><span className="verdict__count">{summary.results["fixed"] ?? 0}</span><span className="verdict__words">fixed, of {summary.issues}</span></div>
        <div className="verdict"><span className="verdict__count">{summary.provenByFailingTest}</span><span className="verdict__words">failed first, as the agent reports</span></div>
        <div className="verdict"><span className="verdict__count">{summary.results["no_change_needed"] ?? 0}</span><span className="verdict__words">no change needed</span></div>
        <div className="verdict"><span className="verdict__count">{summary.foundWhileFixing.reported}</span><span className="verdict__words">more defects found while fixing</span></div>
      </div>
      <p className="data">{summary.results["not_reproducible"] ?? 0} not reproducible · {summary.results["blocked"] ?? 0} blocked · {summary.notProvenByTest} no test could show · {summary.checkedEndToEnd} checked end to end</p>
      {lines.map((line) => <p className="prose" key={line}>{line}</p>)}
    </div>
    <Invalid entries={invalidEntries} open={showInvalid} onToggle={setShowInvalid} />
    {total === 0 ? null : <div className="results-find">
      <label className="results-find__words">Find<input placeholder="issue, task or words" type="search" value={query} onChange={(event) => setQuery(event.target.value)} /></label>
      <button aria-pressed={unproven} className="button results-find__toggle" type="button" onClick={() => setUnproven((value) => !value)}>Not proven by test</button>
      {filtering ? <p className="data" role="status">{(entries.length + found.length).toLocaleString("en")} of {total.toLocaleString("en")} match</p> : null}
    </div>}
    {filtering && entries.length + found.length === 0 ? <p className="state" data-state="unexamined">No entry matches.</p> : null}
    {GROUPS.map((result) => group(RESULT_WORDS[result] ?? result, (list) => list.filter((entry) => entry.result === result)))}
    {group("As the agent wrote it", own, true)}
    {group("Not reported yet", unreported)}
    {found.length === 0 ? null : <section aria-labelledby="found-fixing-title" className="summary-section">
      <h2 className="panel-title" id="found-fixing-title">Found while fixing · {counts(found.length, filtering ? record.foundWhileFixing.length : null)}</h2>
      <ul className="result-list">{found.map((entry, index) => <li data-severity={entry.severity ?? undefined} key={index}>
        <span className="result-list__title">{entry.title}</span>
        <span className="result-list__facts">{[entry.severity === null ? null : severityWord(entry.severity), entry.where, entry.result === null ? null : RESULT_WORDS[entry.result]?.toLowerCase() ?? entry.result, proven(entry.failedBefore)].filter((part) => part !== null).join(" · ")}</span>
        <Proof test={entry.test} proof={entry.proof} />
      </li>)}</ul>
    </section>}
  </>;
}

/**
 * The entries that break the rules the plan's `check-results.mjs` holds the file to, folded: arbitra read a field of the
 * wrong type as not recorded rather than trust it, and the agent can run the script to see and correct the same list.
 */
function Invalid({ entries, open, onToggle }: { readonly entries: NonNullable<PlanResultRecord["invalid"]>; readonly open: boolean; readonly onToggle: (open: boolean) => void }): ReactElement | null {
  if (entries.length === 0) return null;
  return <section aria-labelledby="results-invalid-title" className="summary-section">
    <h2 className="panel-title" id="results-invalid-title">Not as results.json asks · {entries.length.toLocaleString("en")}</h2>
    <p className="prose">These entries break the rules of the plan's <code>check-results.mjs</code>. A field of the wrong type is read as not recorded, so a sentence where true or false belongs proves nothing here. Ask the coding agent to run the script and correct them.</p>
    <details className="disclosure" open={open} onToggle={(event) => onToggle((event.currentTarget as HTMLDetailsElement).open)}>
      <summary>What is wrong with each</summary>
      <ul className="result-list">{entries.map(({ entry, problems }) => <li key={entry}>
        <span className="result-list__title">{entry}</span>
        <span className="result-list__facts">{problems.join(" · ")}</span>
      </li>)}</ul>
    </details>
  </section>;
}

function proven(failedBefore: boolean | null): string | null { return failedBefore === true ? "a test failed first" : failedBefore === false ? "no test could show it" : null; }

/** A count, or while Find or the filter narrows the entries, how many of how many. */
function counts(shown: number, total: number | null): string { return total === null ? shown.toLocaleString("en") : `${shown.toLocaleString("en")} of ${total.toLocaleString("en")}`; }

/**
 * One result's entries, most severe first, the first ten until "Show all" is asked for. Each issue links to its record
 * and its task to the plan's, where the plan holds them; `total` is the group's count before Find narrowed it.
 */
function ResultGroup({ runId, known, title, entries, total, ownWords = false }: { readonly runId: string; readonly known: Known; readonly title: string; readonly entries: readonly Entry[]; readonly total: number | null; readonly ownWords?: boolean }): ReactElement | null {
  const [all, setAll] = useState(false);
  if (entries.length === 0) return null;
  const id = `results-${title.toLowerCase().replace(/\W+/gu, "-")}`;
  const sorted = bySeverity(entries.map((entry) => ({ issue: { severity: entry.severity ?? "informational" }, entry }))).map(({ entry }) => entry);
  const shown = all ? sorted : sorted.slice(0, RESULT_PAGE);
  return <section aria-labelledby={id} className="summary-section">
    <h2 className="panel-title" id={id}>{title} · {counts(entries.length, total)}</h2>
    <ul className="result-list">{shown.map((entry) => <li data-severity={entry.severity ?? undefined} key={`${entry.issue}:${entry.task ?? ""}`}>
      {known.issues.has(entry.issue) ? <Link className="result-list__title" to={{ page: "run", runId, tab: "issues", item: `issue:${entry.issue}` }}>{entry.title ?? entry.issue}</Link>
        : <span className="result-list__title">{entry.title ?? entry.issue}</span>}
      <span className="result-list__facts">{[entry.severity === null ? null : severityWord(entry.severity), entry.task === null ? null : known.tasks.has(entry.task) ? <Link to={{ page: "run", runId, tab: "plan", item: `trace:task:${entry.task}` }}>{entry.task}</Link> : entry.task,
        ownWords ? entry.result : null, proven(entry.failedBefore), entry.checkedEndToEnd === true ? "checked end to end" : null].filter((part) => part !== null).map((part, index) => <Fragment key={index}>{index === 0 ? "" : " · "}{part}</Fragment>)}</span>
      <Proof test={entry.test} proof={entry.proof} />
    </li>)}</ul>
    {shown.length < sorted.length ? <button className="link-button more-link" type="button" onClick={() => setAll(true)}>Show all {sorted.length.toLocaleString("en")}</button> : null}
  </section>;
}

function Proof({ test, proof }: { readonly test: string | null; readonly proof: string | null }): ReactElement | null {
  if (test === null && proof === null) return null;
  return <details className="disclosure result-list__proof">
    <summary>Proof</summary>
    {test === null ? null : <p className="data">test · {test}</p>}
    {proof === null ? null : <p className="prose">{proof}</p>}
  </details>;
}
