import "./runs.css";
import { useEffect, useMemo, useState, type ReactElement } from "react";
import type { RunListItem } from "../api/runs.js";
import { useLoaded } from "../api/runs.js";
import { useApis } from "../app/apis.js";
import { basename, distinctRepositoryLabels, formatTime, isActive, MODE_LABELS, shortRunId } from "../app/format.js";
import { GateVerdict, StateChip } from "../app/marks.js";
import { Link, useNavigation, useScrollMemory, useViewState } from "../app/router.js";
import { counted, duration } from "../app/words.js";

const POLL_MS = 4_000;
/** A running run no process here executes is still watched while its records keep changing. */
const QUIET_MS = 10 * 60_000;

/** The list's status filter, in the words the state chips use; paused is either pause, and every working state is running. */
const STATUSES = ["running", "needs you", "paused", "done", "failed", "cancelled"] as const;
type Status = typeof STATUSES[number];
const STOPPED: Readonly<Record<string, Status>> = Object.freeze({ COMPLETED: "done", FAILED: "failed", BLOCKED: "needs you", CANCELLED: "cancelled", SUSPENDED_BUDGET: "paused", SUSPENDED_RATE_LIMIT: "paused" });
function statusOf(state: string | null): Status | null { return state === null ? null : STOPPED[state] ?? "running"; }

interface Filters { readonly find: string; readonly mode: NonNullable<RunListItem["mode"]> | ""; readonly status: Status | ""; readonly hideScripted: boolean }
const NO_FILTERS: Filters = { find: "", mode: "", status: "", hideScripted: false };
function shown(item: RunListItem, { find, mode, status, hideScripted }: Filters): boolean {
  const words = find.trim().toLowerCase();
  return (words === "" || [item.runId, item.repository ?? ""].some((value) => value.toLowerCase().includes(words)))
    && (mode === "" || item.mode === mode) && (status === "" || statusOf(item.state) === status) && !(hideScripted && item.executor === "scripted");
}

/**
 * Every recorded run, newest first, with where it stands and what it concluded. Runs that
 * wait on the operator are counted first, because they do nothing until someone acts.
 */
export function RunsPage(): ReactElement {
  const { runs } = useApis();
  const { navigate } = useNavigation();
  const [tick, setTick] = useState(0);
  const [filters, setFilters] = useViewState<Filters>("runs:filters", NO_FILTERS);
  const listed = useLoaded("runs", () => runs.list(), tick);
  const [lastError, setLastError] = useState<string | null>(null);
  useEffect(() => {
    if (!listed.loading) setLastError(listed.error);
  }, [listed.loading, listed.error]);
  const error = listed.loading ? lastError : listed.error;
  useScrollMemory("runs", listed.value !== null);
  const repository = useLoaded("repository", () => runs.selectedRepository(), null);
  const items = listed.value ?? [];
  const active = items.some(({ state, live, updatedAt }) => isActive(state) && (live || (updatedAt !== null && Date.now() - Date.parse(updatedAt) < QUIET_MS)));
  useEffect(() => {
    if (!active || listed.loading) return;
    const timer = setTimeout(() => setTick((value) => value + 1), POLL_MS);
    return () => clearTimeout(timer);
  }, [active, listed.loading, tick]);
  const waiting = items.filter(({ state }) => state === "BLOCKED");
  const empty = listed.value !== null && items.length === 0;
  const repositories = useMemo(() => distinctRepositoryLabels(items.map(({ repository: repo }) => repo)), [items]);
  const projectName = ({ repository: repo }: RunListItem): string => repo === null ? "unavailable" : repositories.get(repo) ?? basename(repo);
  const filtering = filters.find.trim() !== "" || filters.mode !== "" || filters.status !== "" || filters.hideScripted;
  const found = filtering ? items.filter((item) => shown(item, filters)) : items;
  const filter = (next: Partial<Filters>): void => setFilters((current) => ({ ...current, ...next }));
  return <>
    <div className="page-head">
      <div className="page-head__text">
        <h1 className="page-title">Runs</h1>
        <p className="note">{repository.value === null ? "Runs read the repository the control plane was started in unless a run names another." : <>Runs read <code title={repository.value.repository}>{repository.value.repository}</code> unless a run names another.</>}</p>
      </div>
      <div className="actions">
        <button className="button" type="button" onClick={() => setTick((value) => value + 1)}>refresh</button>
        {empty ? null : <Link className="button button--primary run-list__new" to={{ page: "new-run", from: null, graph: null }}>New run</Link>}
      </div>
    </div>
    {error === null ? null : <div className="state" data-state="degraded" role="alert"><p>The control plane did not answer · {error}</p><p className="note">Start arbitra: open the arbitra app, or <code>arbitra.cmd</code> or <code>arbitra.command</code> from the zip; in a checkout, run <code>node apps/server/dist/src/serve.js</code> after <code>pnpm build</code>. Then refresh.</p></div>}
    {waiting.length === 0 ? null : <div className="run-list__waiting">
      <p className="state" data-state="attention" role="status">{waiting.length === 1 ? "1 run is" : `${waiting.length} runs are`} waiting for your decision.</p>
      {waiting.length === 1 && waiting[0] !== undefined ? <Link to={{ page: "run", runId: waiting[0].runId, tab: null, item: null }}>Open it</Link>
        : filters.status === "needs you" ? null : <button className="link-button" type="button" onClick={() => filter({ status: "needs you" })}>Show waiting runs</button>}
    </div>}
    {listed.value === null && error === null ? <p role="status">loading runs</p> : null}
    {empty ? <section className="surface empty-state">
      <h2 className="panel-title">no runs yet</h2>
      <p className="prose">A run audits a repository with independent auditors (Audit), plans a feature against a requirements contract (Feature), or plans and optionally writes tests in an isolated sandbox (Testing). The repository itself is never modified.</p>
      <div className="actions">
        <Link className="button button--primary" to={{ page: "new-run", from: null, graph: null }}>Choose a project</Link>
        <Link className="button" to={{ page: "new-run", from: "template:scripted-audit", graph: null }}>Try a scripted example</Link>
      </div>
    </section> : null}
    {items.length < 2 ? null : <div aria-label="filter runs" className="run-filters" role="search">
      <label className="field run-filters__find">Find<input placeholder="project or run" type="search" value={filters.find} onChange={(event) => filter({ find: event.target.value })} /></label>
      <label className="field">Mode<select value={filters.mode} onChange={(event) => filter({ mode: event.target.value as Filters["mode"] })}><option value="">all</option>{(["audit", "feature", "testing"] as const).map((mode) => <option key={mode} value={mode}>{MODE_LABELS[mode]}</option>)}</select></label>
      <label className="field">Status<select value={filters.status} onChange={(event) => filter({ status: event.target.value as Filters["status"] })}><option value="">all</option>{STATUSES.map((status) => <option key={status} value={status}>{status}</option>)}</select></label>
      <label className="tick run-filters__tick"><input checked={filters.hideScripted} type="checkbox" onChange={(event) => filter({ hideScripted: event.target.checked })} /><span>Hide scripted runs</span></label>
      {filtering ? <span className="run-filters__count"><span className="data" role="status">{found.length.toLocaleString("en")} of {items.length.toLocaleString("en")} match</span><button className="link-button" type="button" onClick={() => setFilters(NO_FILTERS)}>Clear</button></span> : null}
    </div>}
    {items.length > 0 && found.length === 0 ? <p className="state" data-state="unexamined">No run matches.</p> : null}
    {found.length === 0 ? null : <div className="table-scroll surface run-list">
      <table aria-label="runs" className="table">
        <thead><tr><th scope="col">repository</th><th scope="col">status</th><th scope="col">what ran</th><th scope="col">result</th><th scope="col">started</th></tr></thead>
        <tbody>{found.map((item) => <tr key={item.runId} data-state={item.state ?? "unreadable"} onClick={(event) => { if (!(event.target instanceof Element && event.target.closest("a, button"))) navigate({ page: "run", runId: item.runId, tab: null, item: null }); }}>
          <td className="run-list__project"><span className="run-list__what">
            <Link aria-label={`${projectName(item)}, open run ${item.runId}`} className="run-list__repo" title={item.repository ?? undefined} to={{ page: "run", runId: item.runId, tab: null, item: null }}>{projectName(item)}</Link>
            <span className="note run-list__id">{shortRunId(item.runId)}</span>
          </span></td>
          <td><StateChip state={item.state} /></td>
          <td>{whatRan(item)}</td>
          <td className="run-list__result"><Result item={item} /></td>
          <td className="nowrap"><span className="run-list__when"><span title={item.updatedAt === null ? undefined : `last activity ${formatTime(item.updatedAt)}`}>{formatTime(item.createdAt)}</span>{item.elapsedMs == null ? null : <span className="note">worked {duration(item.elapsedMs)}</span>}</span></td>
        </tr>)}</tbody>
      </table>
    </div>}
  </>;
}

function whatRan(item: RunListItem): ReactElement {
  const mode = item.mode === null ? "unknown mode" : MODE_LABELS[item.mode];
  const executor = item.executor === "scripted" ? "scripted detectors, no model calls" : item.executor === "models" ? "models" : "unavailable";
  return <span className="run-list__what"><span>{mode}{item.workflowId === null ? null : <> · <span className="nowrap">{item.workflowId}</span></>}</span><span className="note">{executor}{item.replayOf === null ? "" : ` · replay of ${shortRunId(item.replayOf)}`}</span></span>;
}

function Result({ item }: { readonly item: RunListItem }): ReactElement {
  if (item.problem !== null) return <p className="state" data-state="degraded">records unreadable · {item.problem}</p>;
  if (item.state === "BLOCKED") return <p className="state" data-state="attention">needs you · {item.pendingDecisions === 1 ? "1 decision" : `${item.pendingDecisions} decisions`}</p>;
  // A completed Audit's confirmed count is read from its issue set; an older server, or a run with none, sends none.
  if (item.gate !== null) return item.confirmedIssues == null ? <GateVerdict gate={item.gate} /> : <span className="run-list__what"><GateVerdict gate={item.gate} /><span className="note">{counted(item.confirmedIssues, "confirmed issue")}</span></span>;
  if (item.state === "FAILED") return <p className="state" data-state="refuted">failed · {item.reason ?? "no reason recorded"}</p>;
  if (item.state === "CANCELLED" || item.state?.startsWith("SUSPENDED") === true) return <p className="note">can be resumed</p>;
  if (!item.live) return <p className="state" data-state="degraded">not executed by this control plane · running elsewhere or interrupted</p>;
  return <p className="note">in progress</p>;
}
