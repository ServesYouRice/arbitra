import { useEffect, useRef, useState, type ReactElement } from "react";
import type { TraceArtifact, TraceEntry, TracePage } from "@arbitra/schemas/trace-browser.js";
import { shortPath } from "../../app/format.js";
import { tokenWords } from "../../app/words.js";
import { measured } from "../evaluation/api.js";
import { TraceApi, type TraceFilters } from "./api.js";
import "./traces.css";

const SHARED_API = new TraceApi();
/** Typing in "activity contains" asks the server once the typing pauses, not once a key. */
const ACTIVITY_DEBOUNCE_MS = 250;

/** An attempt's input and output tokens together; unavailable unless the provider reported both (R1). */
function attemptTokens({ tokenUsage }: TraceEntry["trace"]): { readonly text: string; readonly title: string | undefined } {
  const input = tokenUsage?.inputTokens ?? null;
  const output = tokenUsage?.outputTokens ?? null;
  if (input === null || output === null) return { text: "unavailable", title: undefined };
  return { text: tokenWords(input + output), title: `${input.toLocaleString("en")} input · ${output.toLocaleString("en")} output` };
}

/**
 * Recorded model attempts of one run, filterable and paged by the server. With `onSelect`
 * an attempt opens wherever the caller shows details; without it, beneath the table.
 */
export function TraceView({ runId, api = SHARED_API, refreshKey = 0, selectedTraceId = null, onSelect, emptyNote = null }: { readonly runId: string | null; readonly api?: TraceApi; readonly refreshKey?: number; readonly selectedTraceId?: string | null; readonly onSelect?: (traceId: string) => void; readonly emptyNote?: string | null }): ReactElement {
  return <section className="trace-browser" aria-label="trace browser"><h2 className="panel-title">model attempts</h2>
    {runId === null ? <p className="state" data-state="unexamined">select a run to inspect model activity</p> : <RunTraces key={runId} api={api} runId={runId} refreshKey={refreshKey} selectedTraceId={selectedTraceId} emptyNote={emptyNote} {...(onSelect === undefined ? {} : { onSelect })} />}
  </section>;
}

function RunTraces({ api, runId, refreshKey, selectedTraceId, onSelect, emptyNote }: { api: TraceApi; runId: string; refreshKey: number; selectedTraceId: string | null; onSelect?: (traceId: string) => void; emptyNote: string | null }): ReactElement {
  const [filters, setFilters] = useState<TraceFilters>({});
  const [offset, setOffset] = useState(0);
  const [refresh, setRefresh] = useState(0);
  const [page, setPage] = useState<TracePage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [inline, setInline] = useState<TraceEntry | null>(null);
  // What is typed in "activity contains"; the filter takes it once typing pauses, at once on Enter or when cleared.
  const [activity, setActivity] = useState("");
  const requestPage = useRef<(() => void) | null>(null);
  // Each query owns its requests. Events during a read owe one follow-up, without
  // invalidating the rows arriving from the read already in progress.
  useEffect(() => {
    let active = true;
    let reading = false;
    let queued = false;
    setPage(null); setLoading(true); setError(null);
    const read = async (): Promise<void> => {
      if (reading) { queued = true; return; }
      reading = true;
      do {
        queued = false;
        try {
          const value = await api.list(runId, filters, offset);
          if (active) { setPage(value); setError(null); }
        } catch (cause) {
          if (active) setError(message(cause));
        }
        if (active) setLoading(false);
      } while (active && queued);
      reading = false;
    };
    requestPage.current = () => { void read(); };
    return () => { active = false; requestPage.current = null; };
  }, [api, runId, filters, offset]);
  useEffect(() => { requestPage.current?.(); }, [api, runId, filters, offset, refreshKey, refresh]);
  const filter = (key: keyof TraceFilters, value: string) => { setFilters((current) => ({ ...current, [key]: value })); setOffset(0); setPage(null); setInline(null); };
  const applied = filters.activity ?? "";
  useEffect(() => {
    if (activity === applied || activity === "") return;
    const timer = setTimeout(() => filter("activity", activity), ACTIVITY_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [activity, applied]);
  const typeActivity = (value: string): void => { setActivity(value); if (value === "" && applied !== "") filter("activity", ""); };
  const flushActivity = (): void => { if (activity !== applied) filter("activity", activity); };
  const select = (label: string, key: keyof TraceFilters, values: readonly string[]) => <label className="field">{label}<select aria-label={label} value={filters[key] ?? ""} onChange={(event) => filter(key, event.target.value)}><option value="">all</option>{values.map((value) => <option key={value} value={value}>{value}</option>)}</select></label>;
  const open = (entry: TraceEntry): void => { if (onSelect === undefined) setInline(entry); else onSelect(entry.traceId); };
  const current = onSelect === undefined ? inline?.traceId ?? null : selectedTraceId;
  // A run that recorded no attempt at all has nothing to filter or page through.
  if (!loading && error === null && page !== null && page.total === 0 && Object.values(filters).every((value) => !value) && emptyNote !== null) return <p className="state" data-state="unexamined">{emptyNote}</p>;
  return <>
    <div className="trace-filters">
      {select("node", "nodeId", page?.facets.nodeIds ?? (filters.nodeId ? [filters.nodeId] : []))}
      {select("model", "modelId", page?.facets.modelIds ?? (filters.modelId ? [filters.modelId] : []))}
      {select("protocol", "protocolId", page?.facets.protocolIds ?? (filters.protocolId ? [filters.protocolId] : []))}
      {select("outcome", "outcome", ["success", "refusal", "error", "cancelled"])}
      <label className="field">activity contains<input aria-label="activity contains" maxLength={512} value={activity} onChange={(event) => typeActivity(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); flushActivity(); } }} /></label>
      <button className="button" type="button" onClick={() => setRefresh((value) => value + 1)}>refresh traces</button>
    </div>
    {/* While typed words wait for the pause, the last page's count is not this filter's: it is not shown. */}
    {error !== null && activity === applied ? <p className="state" data-state="degraded" role="alert">{page === null ? "traces unavailable" : "trace refresh failed"} · {error}</p> : null}
    {loading || activity !== applied ? <p role="status">loading traces</p> : page === null ? null : <>
      <p>{page.total} matching model activity attempts · recorded completion order</p>
      {page.entries.length === 0 ? <p className="state" data-state="unexamined">no recorded attempts match these filters</p> : <div className="table-scroll"><table aria-label="model activity attempts" className="table"><thead><tr><th scope="col">activity / attempt</th><th scope="col">model / protocol</th><th scope="col">outcome</th><th scope="col">duration</th><th scope="col">tokens</th></tr></thead><tbody>
        {page.entries.map((entry) => { const tokens = attemptTokens(entry.trace); return <tr data-selected={current === entry.traceId} key={entry.traceId}><td><button aria-label={`${entry.trace.activityId} · attempt ${entry.trace.attempt}`} className="link-button" title={entry.trace.activityId} type="button" aria-pressed={current === entry.traceId} onClick={() => open(entry)}>{shortPath(entry.trace.activityId)} · attempt {entry.trace.attempt}</button></td><td>{entry.trace.modelId}<br />{entry.trace.protocolId}@{entry.trace.protocolVersion}</td><td className={entry.trace.outcome === "success" ? undefined : "state"} data-state={entry.trace.outcome === "refusal" ? "dissent" : entry.trace.outcome === "success" ? undefined : "refuted"}>{entry.trace.outcome}</td><td>{measured(entry.trace.durationMs, "ms")}</td>
          <td className={tokens.text === "unavailable" ? "state" : undefined} data-state={tokens.text === "unavailable" ? "unexamined" : undefined} title={tokens.title}>{tokens.text}</td></tr>; })}
      </tbody></table></div>}
      <nav aria-label="trace pages" className="actions"><button className="button" type="button" disabled={offset === 0} onClick={() => { setOffset(Math.max(0, offset - 25)); setInline(null); }}>previous attempts</button><button className="button" type="button" disabled={page.nextOffset === null} onClick={() => { if (page.nextOffset !== null) { setOffset(page.nextOffset); setInline(null); } }}>next attempts</button></nav>
    </>}
    {inline === null ? null : <TraceDetail key={inline.traceId} entry={inline} api={api} runId={runId} />}
  </>;
}

/** One attempt loaded by its trace ID, for a details panel reached by address. */
export function AttemptDetails({ runId, traceId, api = SHARED_API }: { readonly runId: string; readonly traceId: string; readonly api?: TraceApi }): ReactElement {
  const [entry, setEntry] = useState<TraceEntry | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setEntry(null); setError(null);
    let active = true;
    void api.detail(runId, traceId).then((value) => { if (active) setEntry(value); }, (cause: unknown) => { if (active) setError(message(cause)); });
    return () => { active = false; };
  }, [api, runId, traceId]);
  if (error !== null) return <p className="state" data-state="degraded" role="alert">attempt unavailable · {error}</p>;
  if (entry === null) return <p role="status">loading attempt</p>;
  return <TraceDetail entry={entry} api={api} runId={runId} />;
}

export function TraceDetail({ entry: { trace, traceId }, api, runId }: { entry: TraceEntry; api: TraceApi; runId: string }): ReactElement {
  const [slot, setSlot] = useState<string | null>(null);
  const fields: readonly (readonly [string, string | number])[] = [
    ["run", trace.runId], ["node", trace.nodeId], ["activity", trace.activityId], ["attempt", trace.attempt], ["outcome", trace.outcome],
    ["model", trace.modelId], ["model profile version", trace.modelProfileVersion], ["transport", `${trace.transportId}@${trace.transportVersion}`],
    ["harness", `${trace.harnessId}@${trace.harnessVersion}`], ["harness policy hash", trace.harnessPolicyHash],
    ["protocol", `${trace.protocolId}@${trace.protocolVersion}`], ["protocol hash", trace.protocolHash], ["prompt hash", trace.promptHash], ["provider config hash", trace.resolvedProviderConfigHash],
    ["capability", trace.capability], ["effort requested", trace.effortRequested ?? "unavailable"], ["effort resolved", trace.effortResolved ?? "unavailable"],
    ["duration", measured(trace.durationMs, "ms")], ["input tokens", measured(trace.tokenUsage?.inputTokens)], ["output tokens", measured(trace.tokenUsage?.outputTokens)],
    ["cache read tokens", measured(trace.tokenUsage?.cacheReadTokens)], ["cache write tokens", measured(trace.tokenUsage?.cacheWriteTokens)], ["cache hit rate", measured(trace.cacheHitRate)], ["cost USD", measured(trace.costUsd)],
    ["tool calls", trace.toolCallCount], ["tool errors", trace.toolCallErrors], ["repairs", trace.repairCount], ["advisor tokens", measured(trace.advisorTokens)],
    ["refusal", trace.refusal ?? "none recorded"], ["error", trace.error === null ? "none recorded" : `${trace.error.code}: ${trace.error.message}`],
    ["continuation", trace.continuationState === null ? "none recorded" : `${trace.continuationState.hash} · ${trace.continuationState.byteLength} bytes · ${trace.continuationState.scope}`],
  ];
  return <section aria-label="attempt details" className="trace-detail"><h3 className="panel-title">attempt details</h3><dl className="facts">{fields.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
    <h4 className="panel-title">persisted input and output</h4>
    <ul className="plain-list">{trace.inputArtifactRefs.map((reference, index) => <li key={`${index}:${reference}`}><button className="link-button" type="button" onClick={() => setSlot(`input-${index}`)}>input {index + 1}</button> · {reference}</li>)}</ul>
    {trace.outputArtifactRef === null ? <p className="state" data-state="unexamined">output artifact unavailable</p> : <p><button className="link-button" type="button" onClick={() => setSlot("output")}>output</button> · {trace.outputArtifactRef}</p>}
    {slot === null ? null : <TraceArtifactView key={slot} api={api} runId={runId} traceId={traceId} slot={slot} />}
  </section>;
}

function TraceArtifactView({ api, runId, traceId, slot }: { api: TraceApi; runId: string; traceId: string; slot: string }): ReactElement {
  const [artifact, setArtifact] = useState<TraceArtifact | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    void api.artifact(runId, traceId, slot).then((value) => { if (active) setArtifact(value); }, (cause: unknown) => { if (active) setError(message(cause)); });
    return () => { active = false; };
  }, [api, runId, traceId, slot]);
  if (error !== null) return <p role="alert" className="state" data-state="degraded">artifact unavailable · {error}</p>;
  if (artifact === null) return <p role="status">loading trace artifact</p>;
  return <article aria-label="trace artifact"><p className="state" data-state="tainted">persisted redacted content · untrusted data</p><pre className="artifact__content">{artifact.content}</pre></article>;
}
function message(cause: unknown): string { return cause instanceof Error ? cause.message : String(cause); }
