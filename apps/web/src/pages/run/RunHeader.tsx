import { useEffect, useRef, useState, type ReactElement } from "react";
import type { RunOverview, RunResource } from "../../api/runs.js";
import { useApis } from "../../app/apis.js";
import { basename, formatTime, isActive } from "../../app/format.js";
import { ownerWords } from "./owner.js";
import { StateChip } from "../../app/marks.js";
import { Link } from "../../app/router.js";
import { raisedTokenLimit, tokens } from "../../app/token-limit.js";
import { failureWords, type Mode } from "../../app/words.js";
import { modelName, modelProfiles, record } from "./models.js";
import { RepositoryChanged, reusesFinishedWork } from "./RepositoryChanged.js";

const MODE_WORDS: Readonly<Record<Mode, string>> = Object.freeze({ audit: "audit", feature: "feature", testing: "testing" });
const NEW_RUN: Readonly<Record<Mode, string>> = Object.freeze({ audit: "New audit with these settings", feature: "New feature run with these settings", testing: "New testing run with these settings" });

/**
 * The run's project and kind, its state in words, and the one lifecycle action its state allows: cancel a working
 * run, resume a stopped one when resuming can help, raise the token limit of one paused on it, or start a new run
 * like a finished one, or like a failed one that resuming cannot help. A blocked run's decisions are in the banner
 * beneath this, with its resume. A resume refused because the project's files changed names them, and for a model
 * Audit offers a new audit of the project as it is now that reuses what the run finished.
 *
 * Cancel asks once more (`Confirm cancel` or `Keep running`): it stops the calls in flight, and the run helper never
 * resumes a cancelled run, so a stray click on a run of hours would leave it stopped until someone noticed (owner's
 * decision, December 11, 2026).
 *
 * A run another computer left owned offers `Take over`, which first warns that work still going on there would be paid
 * for twice (owner's decision, December 22, 2026). It only lets go of the run; Resume then shows as for any stopped one.
 */
export function RunHeader({ runId, mode, resource, overview, overviewError = null, errorInTab = false, reason, streamError, files, onChanged }: {
  readonly runId: string;
  readonly mode: Mode;
  readonly resource: RunResource | null;
  readonly overview: RunOverview | null;
  /** Why the run's recorded settings could not be read, when they could not. */
  readonly errorInTab?: boolean;
  readonly overviewError?: string | null;
  readonly reason: string | null;
  readonly streamError: string | null;
  /** How much of the project the run read, from its preflight record, once known. */
  readonly files?: { readonly files: number; readonly lines: number | null } | null;
  readonly onChanged: () => void;
}): ReactElement {
  const { runs } = useApis();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const state = resource?.state ?? overview?.state ?? null;
  const act = async (operation: () => Promise<unknown>): Promise<void> => {
    setBusy(true); setFailure(null);
    try { await operation(); onChanged(); }
    catch (cause) { setFailure(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  };
  // A working state that this arbitra is not executing: run elsewhere (such as the CLI) or interrupted when its
  // process stopped. Cancel cannot reach it; resume is the way on, and the Summary says why.
  const live = overview?.live ?? null;
  const elsewhere = isActive(state) && live === false;
  const cancellable = isActive(state) && live === true;
  const [confirming, setConfirming] = useState(false);
  const keep = useRef<HTMLButtonElement>(null);
  // A cancel asked for and not confirmed does not outlive the working state it was asked in.
  useEffect(() => { if (!cancellable) setConfirming(false); }, [cancellable]);
  // The safe choice takes the focus, so a second Enter keeps the run going.
  useEffect(() => { if (confirming) keep.current?.focus(); }, [confirming]);
  // A run another computer left owned: this one cannot tell whether that arbitra still works on it, so a person says so.
  const held = resource?.owner?.computer === "another" && state !== "COMPLETED" ? resource.owner : null;
  // A take-over asked for one owner is not carried to the next, nor past the run being let go: the owner it was asked
  // for is kept, not a flag an effect resets, which could undo a click made the moment the button showed.
  const holder = held === null ? null : `${held.host}:${held.pid}:${held.since}`;
  const [takingFrom, setTakingFrom] = useState<string | null>(null);
  const taking = holder !== null && takingFrom === holder;
  const leave = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (taking) leave.current?.focus(); }, [taking]);
  // The server says `resumable` of every run that is not done; whether resuming a failed one can help is in its reason.
  const helps = state !== "FAILED" || failureWords(reason ?? overview?.reason ?? null, mode).resumable;
  const resumable = resource?.resumable === true && state !== null && helps &&
    (elsewhere || (state === "SUSPENDED_BUDGET" && overview !== null) || ["CANCELLED", "FAILED", "SUSPENDED_RATE_LIMIT"].includes(state));
  // A finished run, or a failed one that a resume would only repeat, goes on as a new run with its settings.
  const again = state === "COMPLETED" || (state === "FAILED" && !helps);
  // A run paused on its token budget goes on only with a higher limit; everything it has charged stays charged.
  const limit = record(record(overview?.configuration?.["workflow"])["modelExecution"])["maximumTokens"];
  const [raised, setRaised] = useState(0);
  useEffect(() => { if (typeof limit === "number") setRaised(raisedTokenLimit(limit)); }, [limit]);
  const project = overview?.repository == null ? runId : basename(overview.repository);
  const facts = overview === null ? [] : [`started ${formatTime(overview.createdAt)}`, executorText(overview),
    ...(files == null ? [] : [`${files.files.toLocaleString("en")} files${files.lines === null ? "" : `, ${files.lines.toLocaleString("en")} lines`}`])];
  return <header className="run-header">
    <Link className="run-header__back" to={{ page: "runs" }}>← Runs</Link>
    <div className="run-header__title">
      <h1 className="page-title">{project} · {MODE_WORDS[mode]}</h1>
      <StateChip state={state} />
      <div className="actions">
        {!cancellable ? null : confirming ? <>
          <button className="button" disabled={busy} type="button" onClick={() => { void act(() => runs.cancel(runId)).then(() => setConfirming(false)); }}>Confirm cancel</button>
          <button className="button" disabled={busy} ref={keep} type="button" onClick={() => setConfirming(false)}>Keep running</button>
        </> : <button className="button" disabled={busy} type="button" onClick={() => setConfirming(true)}>Cancel</button>}
        {held === null || taking ? null : <button className="button" disabled={busy} type="button" onClick={() => setTakingFrom(holder)}>Take over</button>}
        {state === "SUSPENDED_BUDGET" && overview === null ? <span role="status">
          {overviewError === null ? "Reading the token limit before resuming…" : "Could not read the token limit. Retry settings to resume."}
        </span> : null}
        {resumable && state === "SUSPENDED_BUDGET" && typeof limit === "number" ? <form className="raise-limit" onSubmit={(event) => { event.preventDefault(); void act(() => runs.resume(runId, raised)); }}>
          <label className="field">token limit · now {tokens(limit)}<input aria-label="new token limit" min={limit + 1} step={1_000_000} type="number" value={raised} onChange={(event) => setRaised(Number(event.target.value))} /></label>
          <button className="button button--primary" disabled={busy || !(raised > limit)} type="submit">Raise to {tokens(raised)} and resume</button>
        </form>
          : resumable ? <button className="button button--primary" disabled={busy} type="button" onClick={() => { void act(() => runs.resume(runId)); }}>Resume</button> : null}
        {again ? <Link className="more-link" to={{ page: "new-run", from: `run:${runId}`, graph: null }}>{NEW_RUN[mode]}</Link> : null}
      </div>
    </div>
    {facts.length === 0 ? overviewError === null ? <p className="run-header__meta" role="status">reading the run's settings</p> : null : <p className="run-header__meta">{facts.join(" · ")}</p>}
    {resource?.owner === undefined ? null : <p className="run-header__meta" data-owner={resource.owner.computer}>{ownerWords(resource.owner)}</p>}
    {held === null || !taking ? null : <div aria-label="take over this run" className="state take-over" data-state="degraded" role="group">
      <p>First make sure arbitra has stopped on {held.host}. This computer cannot check that. If it is still working there, you could pay twice for the same work and the run's records could be damaged.</p>
      <div className="actions">
        <button className="button" disabled={busy} type="button" onClick={() => { void act(() => runs.takeOver(runId, held)).then(() => setTakingFrom(null)); }}>It has stopped, take over</button>
        <button className="button" disabled={busy} ref={leave} type="button" onClick={() => setTakingFrom(null)}>Leave it</button>
      </div>
    </div>}
    {!errorInTab && overview === null && overviewError !== null ? <div>
      <Problem detail={overviewError}>The run's settings could not be read, so its project, models and times are missing here.</Problem>
      <button className="button" type="button" onClick={onChanged}>Retry settings</button>
    </div> : null}
    {streamError === null ? null : <Problem detail={streamError}>{streamError === "RUN_EVENT_STREAM_UNAVAILABLE"
      ? "Live updates stopped. Reconnecting automatically…"
      : "Live updates stopped, so this page may be behind the run. Reload it to see where the run stands."}</Problem>}
    {failure === null ? null : /RUN_REPOSITORY_CHANGED/u.test(failure) ? <RepositoryChanged runId={runId} mode={mode} detail={failure} reuse={reusesFinishedWork(mode, overview)} />
      : <Problem detail={failure}>That did not go through, and the run is as it was. Try again, or reload the page to see where it stands.</Problem>}
  </header>;
}

/** A problem in words first; what the server recorded one click down. */
export function Problem({ detail, children }: { readonly detail: string | null; readonly children: string }): ReactElement {
  return <div className="state problem" data-state="degraded" role="alert">
    <p>{children}</p>
    {detail === null ? null : <details><summary>Details</summary><code>{detail}</code></details>}
  </div>;
}

/** The models that ran the run, by name, or that scripted detectors did. */
export function executorText(overview: RunOverview): string {
  if (overview.executor === "scripted") return "scripted detectors, no model calls";
  const profiles = overview.configuration === null ? [] : modelProfiles(overview.configuration);
  return profiles.length === 0 ? "no models recorded" : [...new Set(profiles.map(({ modelId }) => modelName(modelId)))].join(" · ");
}
