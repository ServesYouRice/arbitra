import "./plan-tab.css";
import { useEffect, useMemo, useState, type MouseEvent, type ReactElement, type ReactNode } from "react";
import type { ArtifactDescriptor } from "../../api/artifacts.js";
import { useLoaded, type PlanOutline, type PlanResultRecord, type RunOverview } from "../../api/runs.js";
import { useApis } from "../../app/apis.js";
import { Link, useScrollMemory, useViewState } from "../../app/router.js";
import { counted, severityWord, tierWord } from "../../app/words.js";
import { RUN_ARTIFACT_KINDS, useRunArtifact } from "../../views/issue-board/run-artifacts.js";
import { PlanView } from "../../views/plan/PlanView.js";
import type { PersistedPlan, TraceLevel } from "../../views/plan/traceability.js";
import { criticWords, type CritiqueRecord } from "./facts.js";
import { holdsWords } from "./find.js";
import { modelsOfTier } from "./models.js";
import { firstIncompleteTaskId, taskExecutionState } from "./plan-progress.js";
import { isDraftPlan, PlanCard } from "./PlanCard.js";
import { TaskLinks, type PlanTask } from "./TaskPanel.js";

/** How many tasks the list shows first, and how many more each "Show 50 more" adds: a plan can hold 480. */
export const TASK_PAGE = 20;
export const TASK_STEP = 50;

type Tier = PlanOutline["tasks"][number]["tier"];

/** The plan review's record: its objections, and which of them the revised plan left unanswered. */
interface PlanReview extends CritiqueRecord { readonly items: readonly { readonly id: string; readonly blocking: boolean; readonly summary: string }[] }

/** The strengths a task can need, strongest first, with a model of each for "such as …" when the lineup has none. */
const TIERS = [{ tier: "frontier", name: "Strongest model", otherwise: "Claude Opus" }, { tier: "balanced", name: "Mid model", otherwise: "Claude Sonnet" }, { tier: "fast", name: "Light model", otherwise: "Claude Haiku" }] as const;

/**
 * The plan as its saved folder has it: the hand-over first (save it, or where it was saved and what next), then the
 * questions only the person can answer, the tasks in the order of work with the model each needs and what it waits
 * for, the issues the audit could not settle (part of the work, after the tasks), and the plan's review folded. The
 * order of work is the export's own (`GET /handoff/runs/:id/outline`), so the page and the README never disagree.
 * The tasks can be narrowed to the models they need and by Find; each task a row waits for opens one click down.
 */
export function PlanTab({ runId, overview, artifacts, refreshKey, selectedTask, onSelectTask, onOrder }: {
  readonly runId: string; readonly overview: RunOverview | null; readonly artifacts: readonly ArtifactDescriptor[]; readonly refreshKey: unknown;
  readonly selectedTask: string | null; readonly onSelectTask: (taskId: string) => void;
  /** Told the task IDs the list shows, in its order, whenever they change: the details panel steps through them. */
  readonly onOrder?: (taskIds: readonly string[]) => void;
}): ReactElement {
  const { runs, artifacts: api } = useApis();
  const plan = useRunArtifact<PersistedPlan>(api, runId, RUN_ARTIFACT_KINDS.plan, refreshKey);
  const outline = useLoaded(`plan-outline:${runId}`, () => runs.planOutline(runId), refreshKey);
  const [version, setVersion] = useState(0);
  const resultsKey = useMemo(() => [refreshKey, version], [refreshKey, version]);
  const results = useLoaded(`plan-results:${runId}`, () => runs.planResults(runId), resultsKey);
  const critique = useRunArtifact<PlanReview>(api, artifacts.some(({ kind }) => kind === RUN_ARTIFACT_KINDS.criticFeedback) ? runId : null, RUN_ARTIFACT_KINDS.criticFeedback, refreshKey).value;
  // The decision banner asks the plan's questions only while the run is blocked on them; the run's own record says
  // which checkpoint blocks it, read again each time the overview is (a recorded answer reads it again).
  const blocked = useLoaded(overview?.state === "BLOCKED" ? `blocked-on:${runId}` : null, () => runs.status(runId), overview);
  const asking = blocked.value?.checkpoints.some((checkpoint) => checkpoint.kind === "plan-questions" && checkpoint.status === "pending") === true;
  useScrollMemory(`run:${runId}:plan`, plan.value !== null && outline.value !== null);
  if (plan.value === null) return <p className="state" data-state={plan.state === "error" ? "degraded" : "unexamined"} role={plan.state === "loading" ? "status" : undefined}>{plan.state === "loading" ? "reading the plan" : `The plan could not be read${plan.error === null ? "" : ` (${plan.error})`}.`}</p>;
  return <div className="summary plan-tab">
    <TabPlanCard runId={runId} plan={plan.value} overview={overview} />
    {results.error === null ? null : <p className="state" data-state="degraded" role="alert">
      The results could not be read. {results.value === null ? "Progress is unknown." : "Progress below is from the last successful read."} ({results.error})
    </p>}
    <button className="button" disabled={results.loading} type="button" onClick={() => setVersion((value) => value + 1)}>Read results again</button>
    {outline.value === null ? <p className="state" data-state={outline.error === null ? "unexamined" : "degraded"} role={outline.error === null ? "status" : undefined}>{outline.error === null ? "reading the order of work" : `The order of work could not be read (${outline.error}).`}</p>
      : <Work runId={runId} outline={outline.value} tasks={plan.value.tasks} results={results.value?.results ?? null} configuration={overview?.configuration ?? null} asking={asking} selectedTask={selectedTask} onSelectTask={onSelectTask} onOrder={onOrder} />}
    {critique === null || critique.items.length === 0 ? null : <details className="disclosure plan-review">
      <summary>Review of the plan · {criticWords(critique)}</summary>
      <ul className="plain-list">{critique.items.map((item) => <li className="state" data-state={item.blocking && critique.revision?.notRevisedCritiqueItemIds?.includes(item.id) === true ? "refuted" : "dissent"} key={item.id}>{item.summary}</li>)}</ul>
    </details>}
  </div>;
}

function TabPlanCard({ runId, plan, overview }: { readonly runId: string; readonly plan: PersistedPlan; readonly overview: RunOverview | null }): ReactElement {
  const questions = plan.unresolvedQuestions.filter(({ blocking }) => blocking).length;
  const draft = isDraftPlan({ state: overview?.state ?? null, questions, reasons: overview?.gate?.reasons ?? [] });
  return <PlanCard runId={runId} plan={plan} questions={questions} draft={draft} onPlanTab scripted={overview?.executor === "scripted"} />;
}

/** A Feature or Testing run's plan: the same hand-over card, then the plan as recorded, with its traceability. */
export function RecordedPlan({ runId, overview, refreshKey, selected, onSelect }: { readonly runId: string; readonly overview: RunOverview | null; readonly refreshKey: unknown; readonly selected: { readonly level: TraceLevel; readonly id: string } | null; readonly onSelect: (level: TraceLevel, id: string) => void }): ReactElement {
  const { artifacts: api } = useApis();
  const plan = useRunArtifact<PersistedPlan>(api, runId, RUN_ARTIFACT_KINDS.plan, refreshKey).value;
  return <div className="summary plan-tab">
    {plan === null ? null : <TabPlanCard runId={runId} plan={plan} overview={overview} />}
    <PlanView api={api} runId={runId} refreshKey={refreshKey} selected={selected} onSelect={onSelect} />
  </div>;
}

/**
 * "Answer first" while the decision banner asks the questions: it moves there, and focus with it, as a link within the
 * page does, without the step in the address a fragment would add (the run page keeps its state in the query).
 */
function toHeading(id: string): (event: MouseEvent<HTMLAnchorElement>) => void {
  return (event: MouseEvent<HTMLAnchorElement>): void => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const title = document.getElementById(id);
    if (title === null) return;
    event.preventDefault();
    if (!title.hasAttribute("tabindex")) title.setAttribute("tabindex", "-1");
    title.scrollIntoView?.({ block: "nearest" });
    title.focus();
  };
}
const toDecision = toHeading("decision-title");
const toQuestions = toHeading("plan-questions-title");

function Work({ runId, outline, tasks, results, configuration, asking, selectedTask, onSelectTask, onOrder }: {
  readonly runId: string; readonly outline: PlanOutline; readonly tasks: readonly PlanTask[]; readonly results: PlanResultRecord | null; readonly configuration: Readonly<Record<string, unknown>> | null; readonly asking: boolean;
  readonly selectedTask: string | null; readonly onSelectTask: (taskId: string) => void; readonly onOrder: ((taskIds: readonly string[]) => void) | undefined;
}): ReactElement {
  const [limit, setLimit] = useViewState<number>(`run:${runId}:plan:limit`, TASK_PAGE);
  const [tiers, setTiers] = useViewState<readonly Tier[]>(`run:${runId}:plan:tiers`, []);
  const [query, setQuery] = useViewState<string>(`run:${runId}:plan:query`, "");
  const blocking = outline.questions.filter(({ blocking: isBlocking }) => isBlocking);
  const open = outline.questions.length - blocking.length;
  const known = useMemo(() => new Set(outline.tasks.map(({ id }) => id)), [outline]);
  const invalidCount = results?.invalid?.length ?? 0;
  const firstIncomplete = useMemo(() => firstIncompleteTaskId(outline, results), [outline, results]);
  const continueAt = (taskId: string): void => {
    // Clear active filters if the next incomplete task is hidden by them so it comes straight into view.
    setTiers([]);
    setQuery("");
    const index = outline.tasks.findIndex(({ id }) => id === taskId);
    if (index >= 0) setLimit((current) => Math.max(current, index + 1));
    onSelectTask(taskId);
    setTimeout(() => {
      const target = [...document.querySelectorAll<HTMLElement>(".plan-task")].find((element) => element.dataset["taskId"] === taskId);
      target?.scrollIntoView?.({ block: "nearest" });
    }, 0);
  };
  // The tasks the list holds, in the order of work, each with its number in that order: those of the models pressed
  // (none pressed is all of them) whose ID, title or likely files hold what Find has. The pages below cut it short.
  const found = useMemo(() => {
    const files = new Map(tasks.map((task) => [task.id, task.scope?.likelyFiles ?? []]));
    return outline.tasks.map((task, index) => ({ task, number: index + 1 }))
      .filter(({ task }) => (tiers.length === 0 || tiers.includes(task.tier)) && holdsWords([task.id, task.title, ...files.get(task.id) ?? []], query));
  }, [outline, tasks, tiers, query]);
  // The details panel steps through the tasks as listed, past the rows shown too, since a selected task stays in view.
  const order = found.map(({ task }) => task.id).join("\u0000");
  useEffect(() => { onOrder?.(order === "" ? [] : order.split("\u0000")); }, [order, onOrder]);
  const filtering = tiers.length > 0 || query.trim() !== "";
  // A selected task stays in view even when it is past the pages shown.
  const selectedIndex = found.findIndex(({ task }) => task.id === selectedTask);
  const shown = found.slice(0, Math.max(limit, selectedIndex + 1));
  const rest = found.length - shown.length;
  let step = 0;
  const heading = (words: ReactNode): ReactNode => <>{step += 1} · {words}</>;
  const hasStateAction = invalidCount > 0 || asking || (blocking.length > 0 && results === null) || firstIncomplete !== null;
  return <>
    {!hasStateAction ? null : <div aria-label="next step" className="actions plan-next" role="region">
      {invalidCount > 0 ? <Link className="button" to={{ page: "run", runId, tab: "results", item: null }}>Review invalid result</Link> : null}
      {asking ? <a className="button" href="#decision-title" onClick={toDecision}>Answer question</a>
        : blocking.length > 0 && results === null ? <a className="button" href="#plan-questions-title" onClick={toQuestions}>Answer question</a> : null}
      {firstIncomplete === null ? null : <button className="button" type="button" onClick={() => continueAt(firstIncomplete)}>Continue at first incomplete task</button>}
    </div>}
    {outline.questions.length === 0 ? null : <section aria-labelledby="plan-questions-title" className="summary-section">
      <h2 className="panel-title" id="plan-questions-title">{heading(<>{asking ? <a href="#decision-title" onClick={toDecision}>Answer first</a> : "Answer first"} · {counted(blocking.length, "question")}</>)}</h2>
      {blocking.length === 0 ? <p className="note">No question blocks the tasks.</p>
        : <ul className="plan-questions">{blocking.map(({ id, question }) => <li className="prose" key={id}>{question}</li>)}</ul>}
      {open === 0 ? null : <details className="disclosure">
        <summary>{counted(open, "more question")} the plan went ahead on with a default</summary>
        <ul className="plain-list plan-questions--open">{outline.questions.filter(({ blocking: isBlocking }) => !isBlocking).map(({ id, question }) => <li className="prose" key={id}>{question}</li>)}</ul>
      </details>}
    </section>}
    <section aria-labelledby="plan-tasks-title" className="summary-section">
      <h2 className="panel-title" id="plan-tasks-title">{heading(`Fix, in this order · ${counted(outline.tasks.length, "task")}`)}</h2>
      <ul aria-label="tasks by the model they need" className="tiers">{TIERS.map(({ tier, name, otherwise }) => {
        const count = outline.tasks.filter((task) => task.tier === tier).length;
        const folder = outline.tasks.find((task) => task.tier === tier)?.folder;
        const own = modelsOfTier(configuration, tier);
        // Each strength is a filter: pressed, the list holds only its tasks.
        return <li key={tier}><button aria-pressed={tiers.includes(tier)} className="tier" disabled={count === 0} type="button"
          onClick={() => setTiers((current) => current.includes(tier) ? current.filter((other) => other !== tier) : [...current, tier])}>
          <span className="tier__name">{name} · {count.toLocaleString("en")}</span><span className="tier__hint">such as {own.length === 0 ? otherwise : own.join(" or ")}{folder === undefined ? "" : ` · prompts/${folder}`}</span>
        </button></li>;
      })}</ul>
      <p className="note">"After" means a task builds on that one's change. "Same files as" only means both edit a file: such tasks can be done side by side and merged one after the other.</p>
      <div className="plan-find">
        <label className="plan-find__words">Find<input placeholder="task, title or file" type="search" value={query} onChange={(event) => setQuery(event.target.value)} /></label>
        {filtering ? <p className="data" role="status">{found.length.toLocaleString("en")} of {outline.tasks.length.toLocaleString("en")} match</p> : null}
      </div>
      {found.length === 0 ? <p className="state" data-state="unexamined">{filtering ? "No task matches." : "The plan has no task."}</p>
        : <ol className="plan-tasks-list">{shown.map(({ task, number }) => {
          const execution = results === null ? null : taskExecutionState(task, results);
          return <li className="plan-task" data-execution={execution ?? undefined} data-selected={task.id === selectedTask} data-task-id={task.id} key={task.id}>
            <span className="plan-task__n">{number}</span>
            <span className="plan-task__id">{task.id}</span>
            <button aria-pressed={task.id === selectedTask} className="plan-task__title" type="button" onClick={() => onSelectTask(task.id)}>{task.title}</button>
            <span className="plan-task__facts">{tierWord(task.tier)}{execution === null ? null : ` · ${execution}`}{task.after.length === 0 ? null : <> · after <TaskLinks runId={runId} ids={task.after} known={known} /></>}{task.sameFilesAs.length === 0 ? null : <> · same files as <TaskLinks runId={runId} ids={task.sameFilesAs} known={known} /></>}</span>
          </li>;
        })}</ol>}
      {rest === 0 ? null : <div className="actions">
        <button className="link-button more-link" type="button" onClick={() => setLimit(shown.length + TASK_STEP)}>Show {Math.min(rest, TASK_STEP).toLocaleString("en")} more</button>
        {rest > TASK_STEP ? <button className="link-button more-link" type="button" onClick={() => setLimit(Number.POSITIVE_INFINITY)}>Show all {counted(found.length, "task")}</button> : null}
      </div>}
    </section>
    {outline.checks.length === 0 ? null : <section aria-labelledby="plan-checks-title" className="summary-section">
      <h2 className="panel-title" id="plan-checks-title">{heading(`Check after the tasks · ${counted(outline.checks.length, "issue")}`)}</h2>
      <p className="note">The audit could not settle these. They are part of the work, after the tasks, which are surer and may change the same code; on the plans carried out so far, between a third and two thirds of such issues held. Each prompt in prompts/{outline.checksFolder} asks your strongest model to decide whether the defect is real, to fix it only once a test or a run shows it, and to record the result either way.</p>
      <ul className="plan-checks">{outline.checks.map(({ candidateId, title, severity }) => <li data-severity={severity} key={candidateId}>
        <span className="plan-checks__severity">{severityWord(severity)}</span>
        <Link to={{ page: "run", runId, tab: "issues", item: `issue:${candidateId}` }}>{title}</Link>
      </li>)}</ul>
    </section>}
    {outline.alsoFound === 0 && outline.unverified === 0 ? null : <p className="note">{[
      ...outline.alsoFound === 0 ? [] : [`${counted(outline.alsoFound, "more issue")} the check confirmed ${outline.alsoFound === 1 ? "has" : "have"} no task; the saved folder lists ${outline.alsoFound === 1 ? "it" : "them"} in also-found.md.`],
      ...outline.unverified === 0 ? [] : [`${counted(outline.unverified, "lower-severity issue")} ${outline.unverified === 1 ? "was" : "were"} not checked and ${outline.unverified === 1 ? "is" : "are"} not planned.`]].join(" ")}</p>}
  </>;
}
