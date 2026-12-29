import { useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { rankIssues, SHORT_SUMMARY_KIND, type RankedIssue, type ShortSummaryRecord } from "@arbitra/runtime/short-summary.js";
import type { ArtifactDescriptor } from "../../api/artifacts.js";
import { SUMMARY_WRITES_MS, useLoaded, useNow, type RunOverview } from "../../api/runs.js";
import type { RunEvent } from "../../api/sse.js";
import { useApis } from "../../app/apis.js";
import { formatTime } from "../../app/format.js";
import { Link } from "../../app/router.js";
import { counted, routeWord, severityWord } from "../../app/words.js";
import type { PersistedIssueSet } from "../../views/issue-board/model.js";
import { RUN_ARTIFACT_KINDS, useRunArtifact, type RunArtifactState } from "../../views/issue-board/run-artifacts.js";
import { modelName, record } from "./models.js";

/**
 * The issues to worry about first: at most three, ranked by code from the run's issues (`rankIssues`, shared with the
 * server), each its title, a link to its details and evidence, and, once the run helper's model has written them and
 * the code has checked them, two plain sentences: what can go wrong and who can trigger it. The titles show at once;
 * the sentences are added when the run's `short-summary` record has them for this issue set, and say which model wrote
 * them. Every other issue, rejected ones too, is on the Issues tab.
 */
export function ShortSummary({ recordsReady, runId, overview, artifacts, events, refreshKey, onSelectIssue, onChanged }: {
  readonly recordsReady: boolean; readonly runId: string; readonly overview: RunOverview | null; readonly artifacts: readonly ArtifactDescriptor[]; readonly events: readonly RunEvent[];
  readonly refreshKey: unknown; readonly onSelectIssue: (candidateId: string) => void; readonly onChanged: () => void;
}): ReactElement | null {
  const { artifacts: api } = useApis();
  const issueSet = useRunArtifact<PersistedIssueSet>(api, runId, RUN_ARTIFACT_KINDS.canonicalIssues, refreshKey);
  const recorded = artifacts.some(({ kind }) => kind === SHORT_SUMMARY_KIND);
  const summary = useRunArtifact<ShortSummaryRecord>(api, recorded ? runId : null, SHORT_SUMMARY_KIND, refreshKey);
  const issueSetId = artifacts.find(({ kind }) => kind === RUN_ARTIFACT_KINDS.canonicalIssues)?.artifactId ?? null;
  const scripted = overview?.executor === "scripted";
  const places = useMemo(() => {
    const profiles = record(overview?.configuration?.["models"]);
    const vendorOf = (finder: string): string => { const provider = record(profiles[finder])["provider"]; return typeof provider === "string" ? provider : finder; };
    return issueSet.value === null ? null : rankIssues(issueSet.value.issues, vendorOf);
  }, [issueSet.value, overview]);
  if (places === null) return issueSet.state === "error" ? <p className="state" data-state="degraded">The issues could not be read ({issueSet.error ?? "error"}).</p> : null;
  const total = issueSet.value?.issues.length ?? 0;
  const finders = issueSet.value?.summary.auditorCount ?? null;
  // Sentences show only beside the issues of the set they were written from.
  const readState = !recordsReady ? "pending-list"
    : recorded && (summary.state === "absent" || summary.state === "loaded" && summary.value === null) ? "error"
    : summary.state;
  const current = summary.value !== null && summary.value.issueSetId === issueSetId ? summary.value : null;
  const sentences = new Map(current?.outcome.status === "written" ? current.outcome.sentences.map((entry) => [entry.issueId, entry]) : []);
  const titles = new Map((issueSet.value?.issues ?? []).map(({ candidateId, claim }) => [candidateId, claim.title]));
  return <section aria-labelledby="worry-title" className="summary-section worry">
    <h2 className="panel-title" id="worry-title">Worry about first</h2>
    {places.length === 0 ? <p className="note">No issue to worry about: every issue was rejected by the check or is a note. They are all on the Issues tab.</p> : <>
      <ol aria-label="issues to worry about first" className="worry-list">{places.map((place) => {
        const written = sentences.get(place.candidateId);
        return <li className="worry-item" data-severity={place.severity} key={place.candidateId}>
          <button className="link-button worry-item__title" type="button" onClick={() => onSelectIssue(place.candidateId)}>{titles.get(place.candidateId) ?? place.candidateId}</button>
          {written === undefined ? null : <p className="prose worry-item__sentences" data-sentences="">{written.whatCanGoWrong} {written.whoCanTrigger}</p>}
          <p className="worry-item__facts">{placeFacts(place, finders, scripted).join(" · ")}</p>
        </li>;
      })}</ol>
      <Sentences readState={readState} runId={runId} record={current} places={places.length} events={events} onChanged={onChanged} />
    </>}
    <Link className="more-link" to={{ page: "run", runId, tab: "issues", item: null }}>All {counted(total, "issue")}, rejected ones too</Link>
  </section>;
}

/** What the code ranked an issue by, in words: `high · confirmed · found by 1 of 3 models · …`. */
function placeFacts(place: RankedIssue, finders: number | null, scripted: boolean): readonly string[] {
  const [one, many] = scripted ? ["scripted detector", "scripted detectors"] : ["model", "models"];
  const found = finders === null ? counted(place.finders, one, many) : `${place.finders} of ${counted(finders, one, many)}`;
  return [severityWord(place.severity), place.verdict, `found by ${found}`,
    ...(place.reserved ? ["kept a place: one model alone found it, and the check confirmed it"] : [])];
}

/**
 * Where the sentences stand: who wrote them, being written, why they could not be, or a button that asks for them,
 * naming the model that will receive these issues' records first.
 */
function Sentences({ readState, runId, record: written, places, events, onChanged }: { readonly readState: RunArtifactState | "pending-list"; readonly runId: string; readonly record: ShortSummaryRecord | null; readonly places: number; readonly events: readonly RunEvent[]; readonly onChanged: () => void }): ReactElement {
  const apis = useApis();
  const [revision, setRevision] = useState(0);
  const settings = useLoaded(`summary-helper:${revision}`, () => apis.settings.load());
  const [asking, setAsking] = useState<"idle" | "asking" | { readonly error: string }>("idle");
  const [askedAt, setAskedAt] = useState<number | null>(null);
  const beforeAsk = useRef(0);
  const summaryEvents = events.filter(({ t }) => t === "short_summary");
  const last = summaryEvents.at(-1);
  const at = Date.parse(last?.at ?? "");
  const now = useNow(asking === "asking" || last?.status === "writing", 30_000);
  // Keep a local request pending through the event replay, until its terminal event or the interrupted-write deadline.
  useEffect(() => {
    if (asking !== "asking") return;
    if ((summaryEvents.length > beforeAsk.current && last?.status !== "writing") || (askedAt !== null && now - askedAt >= SUMMARY_WRITES_MS)) setAsking("idle");
  }, [asking, askedAt, now, last?.status, summaryEvents.length]);
  const writing = asking === "asking" || last?.status === "writing" && Number.isFinite(at) && now - at < SUMMARY_WRITES_MS;
  const helper = settings.loading || settings.error !== null ? null : settings.value?.helper.model ?? null;
  const by = (model: { readonly transport: string; readonly modelId: string } | null | undefined): string => model == null ? "the run helper's model" : `${modelName(model.modelId)} through ${routeWord(model.transport)}`;
  const ask = (): void => {
    if (helper === null || writing) return;
    beforeAsk.current = summaryEvents.length;
    setAskedAt(Date.now());
    setAsking("asking");
    void apis.runs.writeShortSummary(runId, helper).then(() => { onChanged(); }, (cause: unknown) => {
      const error = cause instanceof Error ? cause.message : String(cause);
      if (error.startsWith("SHORT_SUMMARY_RECIPIENT_CHANGED")) {
        setRevision((value) => value + 1);
        setAsking({ error: "The helper model changed. Check the recipient and ask again." });
      } else setAsking({ error });
    });
  };
  const button = (label: string) => <button className="link-button more-link" type="button" disabled={writing || helper === null} onClick={ask}>{label}</button>;
  const sends = helper !== null
    ? <>It sends the records of {places === 1 ? "this issue" : `these ${places} issues`}, not the project's code, to {by(helper)}, the run helper's model in Settings.</>
    : settings.loading ? "Loading the helper model…" : <>Could not load the helper model. <button className="link-button" type="button" onClick={() => setRevision((value) => value + 1)}>Retry</button></>;
  const refused = typeof asking === "object" ? <p className="state" data-state="degraded">The sentences could not be asked for ({asking.error}).</p> : null;
  if (writing) return <p className="note" role="status">{by(helper ?? written?.model)} is writing two sentences for each, from their records; the titles stand until then.</p>;
  if (readState === "pending-list") return <></>;
  if (readState === "loading") return <p className="note" role="status">Reading the short summary…</p>;
  if (readState === "error") return <p className="state" data-state="degraded">The short summary could not be read. <button className="link-button" type="button" onClick={onChanged}>Read it again</button></p>;
  if (written?.outcome.status === "written") return <p className="note worry-note">Each issue's two sentences are {by(written.model)}'s reading of its record, written {formatTime(written.at)} and checked by arbitra to name only these issues; the evidence is in the issue.</p>;
  if (written?.outcome.status === "failed") return <div className="worry-note">
    <p className="note">The sentences could not be written, so the titles stand: {failureWords(written.outcome.code)}.</p>
    <details className="disclosure"><summary>What was recorded</summary><p className="data">{written.outcome.code} · {written.outcome.detail}</p></details>
    <p className="note">{button("Write them again")} {sends}</p>
    {refused}
  </div>;
  return <div className="worry-note">
    <p className="note">{button("Write two sentences for each")} {sends}</p>
    {refused}
  </div>;
}

/** Why the sentences could not be written, from the recorded code. */
export function failureWords(code: string): string {
  if (code === "HELPER_CALL_USAGE_LIMIT") return "the model's usage limit was reached";
  if (code.startsWith("HELPER_CALL_FAILED")) return "the call to the model failed";
  if (code === "HELPER_CALL_REFUSED") return "the model declined";
  if (code === "HELPER_CALL_SETUP") return "the model could not be reached from this computer";
  if (code === "HELPER_CALL_NOT_JSON" || code.startsWith("SHORT_SUMMARY_")) return "the model's reply did not pass arbitra's check";
  return "it stopped before they were written";
}
