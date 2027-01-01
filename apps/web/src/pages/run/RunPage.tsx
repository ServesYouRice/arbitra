import "./run.css";
import "../../views/operator.css";
import { useCallback, useEffect, useRef, useState, type ReactElement } from "react";
import { useArtifactListing } from "../../api/artifacts.js";
import { useLoaded, useProgress, useRehydratedRun } from "../../api/runs.js";
import { useApis } from "../../app/apis.js";
import { basename, isActive, modeOfWorkflow } from "../../app/format.js";
import { Link, useNavigation, type Route, type RunTab } from "../../app/router.js";
import { runTitle, useDocumentTitle } from "../../app/title.js";
import type { Verdict } from "../../app/words.js";
import { ArtifactView } from "../../controls/ArtifactView.js";
import { ViewBoundary } from "../../controls/ViewBoundary.js";
import type { WorkflowNode } from "../../graph/GraphView.js";
import { recordedStages } from "../../graph/recorded-stages.js";
import { EvaluationView } from "../../views/evaluation/EvaluationView.js";
import { FeatureView } from "../../views/feature/FeatureView.js";
import { RUN_ARTIFACT_KINDS, useRunArtifact } from "../../views/issue-board/run-artifacts.js";
import { TraceDetails } from "../../views/plan/TraceDetails.js";
import { TestingView } from "../../views/testing/TestingView.js";
import { AttemptDetails } from "../../views/traces/TraceView.js";
import { ActivityTab, recordLabel } from "./ActivityTab.js";
import { DecisionBanner } from "./DecisionBanner.js";
import { DetailsPanel, type DetailsNavigation } from "./DetailsPanel.js";
import { stepModels, type PreflightRecord } from "./facts.js";
import { HowItRanTab } from "./HowItRanTab.js";
import { IssuePanel } from "./IssuePanel.js";
import { useIssues } from "./issues.js";
import { IssuesTab } from "./IssuesTab.js";
import { NodeDetails } from "./NodeDetails.js";
import { useNoticeOnStop } from "./notify.js";
import { PlanTab, RecordedPlan } from "./PlanTab.js";
import { ResultsTab } from "./ResultsTab.js";
import { Problem, RunHeader } from "./RunHeader.js";
import { parseSelection, selectionItem, type Selection } from "./selection.js";
import { SummaryTab } from "./SummaryTab.js";
import { placesFor, RECORD_TABS, TAB_LABELS, tabsFor } from "./tabs.js";
import { TaskPanel } from "./TaskPanel.js";

/**
 * One run: what and where in the header, anything it waits on in the banner, then its tabs. Summary leads; the
 * records (Activity, Evaluation) are one click down from How it ran. The tab and the selected item are part of the
 * address; the run's state streams in over its event stream, every stop re-reads its durable record, and while this
 * arbitra executes the run its progress is read again every few seconds.
 */
export function RunPage({ runId, tab, item }: { readonly runId: string; readonly tab: RunTab | null; readonly item: string | null }): ReactElement {
  const apis = useApis();
  const { navigate, route, readViewState, writeViewState } = useNavigation();
  const [version, setVersion] = useState(0);
  const { resource, events, reason, error } = useRehydratedRun(apis.runs, runId, version);
  const state = resource?.state ?? null;
  const overview = useLoaded(`overview:${runId}`, () => apis.runs.overview(runId), `${state ?? ""}:${version}`);
  const eventCount = events.length;
  const refreshKey = `${eventCount}:${version}`;
  const listing = useArtifactListing(apis.artifacts, runId, refreshKey);
  const artifacts = listing.artifacts;
  const working = isActive(state ?? overview.value?.state ?? null);
  const progress = useProgress(apis.runs, runId, `${eventCount}:${state ?? ""}:${version}`, working && overview.value?.live === true);
  const preflight = useRunArtifact<PreflightRecord>(apis.artifacts, artifacts.some(({ kind }) => kind === "preflight") ? runId : null, "preflight", refreshKey).value;
  const refresh = useCallback(() => setVersion((value) => value + 1), []);
  const mode = overview.value?.mode ?? modeOfWorkflow(resource?.workflow?.id);
  const tabs = tabsFor(mode);
  const places = placesFor(mode);
  const known = resource !== null;
  const project = overview.value?.repository == null ? runId : basename(overview.value.repository);
  useNoticeOnStop(state, project);
  // The tab strip says whose move it is: `needs you · veritra · arbitra`.
  useDocumentTitle(runTitle(state ?? overview.value?.state ?? null, project));
  // The header fills in from the overview, so the tab waits for it too: content that rendered
  // first was pushed down when the header grew, and a click aimed at a row landed on
  // whatever moved into its place.
  const settled = known && (overview.value !== null || overview.error !== null);
  const current: RunTab = tab !== null && places.includes(tab) ? tab : "summary";
  // A link naming a tab this run's mode does not have (an old link, say) lands on the Summary.
  const stray = known && overview.value !== null && tab !== null && !places.includes(tab);
  useEffect(() => { if (stray) navigate({ page: "run", runId, tab: null, item: null }, { replace: true }); }, [stray, navigate, runId]);
  const selection = parseSelection(item);
  // The Issues tab's verdict stays in the address as an issue is opened and closed.
  const verdict = current === "issues" && route.page === "run" ? route.verdict ?? null : null;
  // Remember each tab's open selection (and Issues verdict) so returning to the tab restores it.
  useEffect(() => {
    writeViewState<TabMemory>(`run:${runId}:tab:${current}`, { item, verdict });
  }, [runId, current, item, verdict, writeViewState]);
  const tabRoute = useCallback((key: RunTab): Route => {
    const remembered = key === current ? undefined : readViewState<TabMemory>(`run:${runId}:tab:${key}`);
    return {
      page: "run",
      runId,
      tab: key === "summary" ? null : key,
      item: remembered?.item ?? null,
      ...(key === "issues" && remembered?.verdict != null ? { verdict: remembered.verdict } : {}),
    };
  }, [runId, current, readViewState]);
  const select = useCallback((next: Selection | null): void => {
    navigate({ page: "run", runId, tab: current === "summary" ? null : current, item: next === null ? null : selectionItem(next), verdict }, { replace: true });
  }, [navigate, runId, current, verdict]);
  const selectNode = useCallback((id: string) => select({ kind: "node", id }), [select]);
  // The list the open tab shows, in its order (the Issues tab's candidate IDs, the Plan tab's task IDs), so the details
  // panel steps through it in place.
  const [order, setOrder] = useState<{ readonly tab: RunTab; readonly ids: readonly string[] } | null>(null);
  const issueOrder = useCallback((ids: readonly string[]) => setOrder({ tab: "issues", ids }), []);
  const taskOrder = useCallback((ids: readonly string[]) => setOrder({ tab: "plan", ids }), []);

  const needsIssues = settled && (current === "issues" || selection?.kind === "issue");
  const issues = useIssues(needsIssues ? runId : null, overview.value, artifacts, refreshKey, eventCount);

  if (!known && error !== null) return <section className="surface run-missing">
    <h1 className="page-title">This run could not be opened</h1>
    <p className="prose">{/RUN_ABSENT|_404\b/u.test(error) ? "No run with this ID is recorded by this arbitra. It may have been started by another copy of arbitra, or its folder was removed." : "arbitra could not read this run's records just now. Reload the page to try again."}</p>
    <details className="disclosure"><summary>Details</summary><p className="data">{runId} · {error}</p></details>
    <p><Link to={{ page: "runs" }}>Back to all runs</Link></p>
  </section>;

  const has = (kind: string): boolean => artifacts.some((artifact) => artifact.kind === kind);
  const selectedNode = selection?.kind === "node" ? selection.id : null;
  const required = current === "issues" ? RUN_ARTIFACT_KINDS.canonicalIssues : current === "plan" ? RUN_ARTIFACT_KINDS.plan : null;
  const content = !settled ? <p role="status">loading the run</p>
    : required !== null && !has(required) && listing.error !== null ? <section>
      <Problem detail={listing.error}>The run’s records could not be read.</Problem>
      <button type="button" className="button" onClick={refresh}>Retry</button>
    </section>
    : current === "summary" ? <SummaryTab overviewError={overview.error} recordsLoaded={listing.loaded} recordsError={listing.error} runId={runId} mode={mode} run={resource} overview={overview.value} artifacts={artifacts} progress={progress} events={events} reason={reason} refreshKey={refreshKey} selectedNode={selectedNode} onSelectNode={selectNode} onSelectIssue={(id) => select({ kind: "issue", id })} onChanged={refresh} />
    : current === "issues" ? listing.loaded && !has(RUN_ARTIFACT_KINDS.canonicalIssues) ? <NotYet runId={runId} state={state ?? overview.value?.state ?? null} what="issues" />
      : <IssuesTab issues={issues} runId={runId} overview={overview.value} selectedId={selection?.kind === "issue" ? selection.id : null} onSelect={(id) => select({ kind: "issue", id })} onOrder={issueOrder} />
    : current === "plan" ? listing.loaded && !has(RUN_ARTIFACT_KINDS.plan) ? <NotYet runId={runId} state={state ?? overview.value?.state ?? null} what="plan" />
      : mode === "audit" ? <PlanTab runId={runId} overview={overview.value} artifacts={artifacts} refreshKey={refreshKey} selectedTask={selection?.kind === "trace" && selection.level === "task" ? selection.id : null} onSelectTask={(id) => select({ kind: "trace", level: "task", id })} onOrder={taskOrder} />
      : <RecordedPlan runId={runId} overview={overview.value} refreshKey={refreshKey} selected={selection?.kind === "trace" ? selection : null} onSelect={(level, id) => select({ kind: "trace", level, id })} />
    : current === "results" ? <ResultsTab runId={runId} planned={has(RUN_ARTIFACT_KINDS.plan)} />
    : current === "how-it-ran" ? <HowItRanTab runId={runId} mode={mode} run={resource} overviewRead={overview} onRetry={refresh} progress={progress} events={events} artifacts={artifacts} refreshKey={refreshKey} selectedNode={selectedNode} onSelectNode={selectNode} />
    : current === "requirements" ? <FeatureView api={apis.requirements} artifactApi={apis.artifacts} runId={runId} run={resource} artifacts={artifacts} refreshKey={refreshKey} onDecided={refresh} />
    : current === "execution" ? <TestingView api={apis.testing} artifactApi={apis.artifacts} runId={runId} run={resource} artifacts={artifacts} refreshKey={refreshKey} />
    : <Records runId={runId} current={current}>{current === "activity" ? <ActivityTab runId={runId} mode={mode} run={resource} events={events} artifacts={artifacts} overview={overview.value} selection={selection} onSelect={select} /> : <EvaluationView api={apis.evaluation} runId={runId} />}</Records>;

  const details = selection === null || !settled ? null : (() => {
    const resetKey = selectionItem(selection);
    const close = (): void => select(null);
    // Where the selected item stands in the list its tab shows; none when it was opened from elsewhere or that list leaves it out.
    const steps = (tab: RunTab, as: (id: string) => Selection): DetailsNavigation | null => {
      const ids = order !== null && order.tab === tab && current === tab ? order.ids : [];
      const index = ids.indexOf(selection.id);
      if (index < 0) return null;
      const go = (to: number): void => { const id = ids[to]; if (id !== undefined) select(as(id)); };
      return { position: index + 1, total: ids.length, onPrevious: () => go(index - 1), onNext: () => go(index + 1) };
    };
    if (selection.kind === "node") {
      const node = findNode(resource, artifacts, selection.id);
      return <DetailsPanel resetKey={resetKey} title={node === null ? `node ${selection.id}` : recordLabel(node, mode, stepModels(overview.value))} onClose={close}>
        {node === null ? <p className="state" data-state="unexamined">node {selection.id} is not in this run's graph</p> : <NodeDetails key={node.id} runId={runId} node={node} overview={overview.value} events={events} artifacts={artifacts} onSelect={select} />}
      </DetailsPanel>;
    }
    if (selection.kind === "issue") return <DetailsPanel resetKey={resetKey} title={`issue ${selection.id}`} onClose={close} navigation={steps("issues", (id) => ({ kind: "issue", id }))}><IssuePanel issues={issues} eventCount={eventCount} key={selection.id} runId={runId} candidateId={selection.id} overview={overview.value} artifacts={artifacts} refreshKey={refreshKey} /></DetailsPanel>;
    // An Audit's task opens in plain words; the traceability chain stays for Feature and Testing plans, and old links.
    if (selection.kind === "trace" && selection.level === "task" && mode === "audit") return <DetailsPanel resetKey={resetKey} title={`task ${selection.id}`} onClose={close} navigation={steps("plan", (id) => ({ kind: "trace", level: "task", id }))}><TaskPanel key={selection.id} runId={runId} taskId={selection.id} refreshKey={refreshKey} /></DetailsPanel>;
    if (selection.kind === "trace") return <DetailsPanel resetKey={resetKey} title={`${selection.level} ${selection.id}`} onClose={close}><TraceDetails api={apis.artifacts} runId={runId} level={selection.level} id={selection.id} refreshKey={refreshKey} onSelect={(level, id) => select({ kind: "trace", level, id })} /></DetailsPanel>;
    if (selection.kind === "attempt") return <DetailsPanel resetKey={resetKey} title={`model attempt ${selection.id}`} onClose={close}><AttemptDetails key={selection.id} api={apis.traces} runId={runId} traceId={selection.id} /></DetailsPanel>;
    return <DetailsPanel resetKey={resetKey} title="artifact" onClose={close}><ArtifactView key={selection.id} api={apis.artifacts} runId={runId} artifactId={selection.id} /></DetailsPanel>;
  })();

  return <div className="run-page">
    <RunHeader runId={runId} mode={mode} resource={resource} overview={overview.value} overviewError={overview.error} errorInTab={current === "how-it-ran"} reason={reason} streamError={error}
      files={typeof preflight?.fileCount === "number" ? { files: preflight.fileCount, lines: typeof preflight.lineCount === "number" ? preflight.lineCount : null } : null} onChanged={refresh} />
    <DecisionBanner runId={runId} run={resource} mode={mode} overview={overview.value} onChanged={refresh} />
    <RunTabs tabs={tabs} current={current} tabRoute={tabRoute} />
    <div className="run-body" data-details={details !== null}>
      <div className="run-main"><ViewBoundary resetKey={current} label={`the ${TAB_LABELS[current]} tab`}>{content}</ViewBoundary></div>
      {details}
    </div>
  </div>;
}

interface TabMemory { readonly item: string | null; readonly verdict: Verdict | null }

/** The width of an overflow cue laid over an end of the tabs (`.tabs-cue`), in CSS pixels. */
const CUE_WIDTH = 32;

/** Brings a tab link fully inside its horizontal scroll container, clear of the overflow cues, without animation. */
function bringTabIntoView(scroller: HTMLElement | null, tab: HTMLElement | null): void {
  if (scroller === null || tab === null) return;
  const box = scroller.getBoundingClientRect();
  const item = tab.getBoundingClientRect();
  const measured = box.width > 0 && item.width > 0;
  const left = measured ? item.left - box.left + scroller.scrollLeft : tab.offsetLeft;
  const right = left + (measured ? item.width : tab.offsetWidth);
  const width = scroller.clientWidth;
  if (left - CUE_WIDTH < scroller.scrollLeft) scroller.scrollLeft = Math.max(0, left - CUE_WIDTH);
  else if (width > 0 && right + CUE_WIDTH > scroller.scrollLeft + width) scroller.scrollLeft = Math.min(Math.max(0, scroller.scrollWidth - width), right + CUE_WIDTH - width);
}

/**
 * The run's tab bar: keeps the active and keyboard-focused tab fully scrolled into view at narrow widths
 * (including 320 px), and shows hairline cues when tabs extend past the left or right edge.
 */
function RunTabs({ tabs, current, tabRoute }: { readonly tabs: readonly RunTab[]; readonly current: RunTab; readonly tabRoute: (key: RunTab) => Route }): ReactElement {
  const navRef = useRef<HTMLElement>(null);
  const [overflow, setOverflow] = useState<{ readonly left: boolean; readonly right: boolean }>({ left: false, right: false });
  // The tabs as one value: a new but equal array, as each re-read of the run gives, must not scroll them again.
  const shape = tabs.join(" ");
  const activeKey: RunTab = RECORD_TABS.includes(current) ? "how-it-ran" : current;
  const syncOverflow = useCallback((): void => {
    const scroller = navRef.current;
    if (scroller === null) return;
    const left = scroller.scrollLeft > 1;
    const right = scroller.scrollLeft + scroller.clientWidth < scroller.scrollWidth - 1;
    setOverflow((previous) => previous.left === left && previous.right === right ? previous : { left, right });
  }, []);
  useEffect(() => {
    const scroller = navRef.current;
    if (scroller === null) return;
    const active = scroller.querySelector<HTMLElement>('[aria-current="page"]');
    bringTabIntoView(scroller, active);
    syncOverflow();
  }, [activeKey, shape, syncOverflow]);
  useEffect(() => {
    const scroller = navRef.current;
    if (scroller === null) return;
    const onScroll = (): void => syncOverflow();
    scroller.addEventListener("scroll", onScroll, { passive: true });
    // Only a real change of width brings the active tab back: the person's own scrolling and focus stay as they are.
    // The tabs' own width counts too: a font that loads after the first layout, or a wider one on another computer,
    // widens the labels, and a tab scrolled into view before that would end past the edge.
    let width = scroller.clientWidth;
    let content = scroller.scrollWidth;
    const onResize = (): void => {
      if (scroller.clientWidth !== width || scroller.scrollWidth !== content) {
        width = scroller.clientWidth;
        content = scroller.scrollWidth;
        bringTabIntoView(scroller, scroller.querySelector<HTMLElement>('[aria-current="page"]'));
      }
      syncOverflow();
    };
    window.addEventListener("resize", onResize);
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(onResize);
    observer?.observe(scroller);
    for (const tab of scroller.querySelectorAll("a")) observer?.observe(tab);
    return () => {
      scroller.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onResize);
      observer?.disconnect();
    };
  }, [shape, syncOverflow]);
  const nudge = (direction: -1 | 1): void => {
    const scroller = navRef.current;
    if (scroller === null) return;
    const step = Math.max(120, Math.round(scroller.clientWidth * 0.7));
    scroller.scrollLeft += direction * step;
    syncOverflow();
  };
  return <div className="tabs-bar" data-overflow-left={overflow.left} data-overflow-right={overflow.right}>
    {overflow.left ? <button aria-label="more tabs to the left" className="tabs-cue tabs-cue--left" tabIndex={-1} type="button" onClick={() => nudge(-1)}>←</button> : null}
    <nav aria-label="run views" className="tabs" ref={navRef}>
      {tabs.map((key) => <Link
        aria-current={key === activeKey ? "page" : undefined}
        key={key}
        to={tabRoute(key)}
        onFocus={(event) => { bringTabIntoView(navRef.current, event.currentTarget); syncOverflow(); }}
      >{TAB_LABELS[key]}</Link>)}
    </nav>
    {overflow.right ? <button aria-label="more tabs to the right" className="tabs-cue tabs-cue--right" tabIndex={-1} type="button" onClick={() => nudge(1)}>→</button> : null}
  </div>;
}

/** The run's records, one click down from How it ran. */
function Records({ runId, current, children }: { readonly runId: string; readonly current: RunTab; readonly children: ReactElement }): ReactElement {
  return <div className="records">
    <nav aria-label="records" className="records-nav">
      <Link to={{ page: "run", runId, tab: "how-it-ran", item: null }}>← How it ran</Link>
      <span className="panel-title">Records</span>
      {RECORD_TABS.map((key) => <Link aria-current={key === current ? "page" : undefined} key={key} to={{ page: "run", runId, tab: key, item: null }}>{TAB_LABELS[key]}</Link>)}
    </nav>
    {children}
  </div>;
}

/** What a tab will hold and when, before the run has recorded it. */
function NotYet({ runId, state, what }: { readonly runId: string; readonly state: string | null; readonly what: "issues" | "plan" }): ReactElement {
  const summary = <Link to={{ page: "run", runId, tab: null, item: null }}>Summary</Link>;
  const working = isActive(state);
  if (what === "issues") return <section aria-label="issues" className="not-yet">
    <h2 className="panel-title">Issues</h2>
    <p className="prose">{working ? <>No issue is checked yet. The issues appear here once the run has merged duplicates and checked each one; what it has found so far is on the {summary}.</>
      : state === "COMPLETED" ? <>This run recorded no issues to list.</>
      : <>This run stopped before it checked any issue, so it has none to list. What it found before it stopped is on the {summary}.</>}</p>
  </section>;
  return <section aria-label="plan" className="not-yet">
    <h2 className="panel-title">Plan</h2>
    <p className="prose">{working ? <>No plan yet. The run writes it once every issue is checked; the {summary} shows how far it has got.</>
      : state === "COMPLETED" ? <>This run wrote no plan: it found no issue that needs one.</>
      : <>This run stopped before it wrote a plan. The {summary} says why and what to do.</>}</p>
  </section>;
}

/** A graph node, or a recorded Feature/Testing stage that exists only once its artifacts do. */
function findNode(run: { readonly workflow?: { readonly id: string; readonly nodes: readonly WorkflowNode[]; readonly edges: readonly { readonly id: string; readonly from: string; readonly to: string }[] } } | null, artifacts: readonly { readonly kind: string }[], id: string): WorkflowNode | null {
  const workflow = run?.workflow;
  if (workflow === undefined) return null;
  const node = workflow.nodes.find((candidate) => candidate.id === id);
  if (node !== undefined) return node;
  for (const stages of recordedStages(workflow, artifacts).values()) {
    const stage = stages.find((candidate) => candidate.id === id);
    if (stage !== undefined) return { id: stage.id, kind: stage.kind, label: stage.label, config: { recordedStage: true, parentId: stage.parentId, artifactKinds: [...stage.artifactKinds] } };
  }
  return null;
}
