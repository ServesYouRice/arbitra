import { useEffect, useMemo, useState, type ReactElement } from "react";
import { useLoaded, type PremiseSummary } from "../../api/runs.js";
import { useApis } from "../../app/apis.js";
import { formatTime } from "../../app/format.js";
import { Link } from "../../app/router.js";
import { counted } from "../../app/words.js";
import { listWords } from "./models.js";
import { CopyButton } from "../../controls/CopyButton.js";
import type { PersistedPlan } from "../../views/plan/traceability.js";

/**
 * Whether a plan is a draft: the run did not complete, a question or an objection still blocks it, or its review was cut
 * short. Incomplete coverage and unsettled issues alone do not make it one: nearly every audit has some, "Needs you"
 * names them, and the plan itself checks the unsettled issues after its tasks.
 */
export function isDraftPlan({ state, questions, reasons }: { readonly state: string | null; readonly questions: number; readonly reasons: readonly string[] }): boolean {
  if (state !== null && state !== "COMPLETED") return true;
  if (questions > 0) return true;
  return reasons.some((code) => code === "blocking_plan_questions" || code === "blocking_critic_feedback" || code === "degraded_critic_coverage");
}

/**
 * The plan's hand-over, on the Summary and the Plan tab: saving it into the project is the place's one primary action;
 * once saved (also after a reload, read from the project), the folder, the next step, what the premise check did not
 * find in the code, and the request to copy. On the Plan tab it renders as a compact action row so the first task stays
 * above the fold. Saved, the save button is gone, so a second click cannot write a second folder.
 */
export function PlanCard({ runId, plan, questions, onPlanTab = false, draft, unknownTitle, scripted }: { readonly runId: string; readonly plan: PersistedPlan; readonly questions: number; readonly onPlanTab?: boolean; readonly draft: boolean | null; readonly unknownTitle?: string; readonly scripted: boolean }): ReactElement {
  const { runs } = useApis();
  const [version, setVersion] = useState(0);
  // An event may reload the same plan as a fresh object. Only a content change invalidates the folder choice.
  const key = useMemo(() => JSON.stringify([runId, plan]), [runId, plan]);
  const saved = useLoaded(key, () => runs.savedPlans(runId), version);
  const [saving, setSaving] = useState<{ readonly busy: boolean; readonly failure: string | null }>({ busy: false, failure: null });
  // A folder a save left with files missing is no plan to carry out: Save stays offered beside it.
  const whole = saved.value?.saved.filter(({ state }) => state !== "incomplete") ?? [];
  const newest = whole[0];
  const latest = whole.find(({ currency }) => currency === "current") ?? (newest?.currency === "earlier" ? null : newest ?? null);
  // A completed write is authoritative even while the listing still shows the old folders.
  const [writtenKey, setWrittenKey] = useState<string | null>(null);
  const confirming = writtenKey === key && latest === null;
  useEffect(() => {
    if (latest !== null) setWrittenKey(null);
  }, [latest]);
  const revised = !confirming && latest === null && newest?.currency === "earlier" ? <p className="state" data-state="degraded">
    The plan has changed since it was saved. The earlier plan is in <code>{newest.directory}</code>. Save again to keep the revised plan in a new folder.
  </p> : null;
  const broken = saved.value?.saved.find(({ state }) => state === "incomplete") ?? null;
  // Until the project has been looked at, a second folder could be written for a plan already saved.
  const looking = saved.loading && saved.value === null;
  const failed = (cause: unknown): string => cause instanceof Error ? cause.message : String(cause);
  const save = (): void => {
    if (saving.busy || confirming) return;
    setSaving({ busy: true, failure: null });
    void runs.savePlan(runId).then(() => {
      setWrittenKey(key);
      setSaving({ busy: false, failure: null });
      setVersion((value) => value + 1);
    }, (cause: unknown) => setSaving({ busy: false, failure: failed(cause) }));
  };
  const request = latest === null ? "" : `Work through ${latest.relative}/README.md in this project, one task at a time, as its AGENTS.md says.${questions > 0 ? " Ask me its questions first." : ""}`;
  const read = onPlanTab ? null : <Link className="more-link" to={{ page: "run", runId, tab: "plan", item: null }}>{latest === null ? "Read it first" : "Read the plan"}</Link>;
  const title = `${draft === null ? unknownTitle ?? "Plan" : draft ? "Draft plan" : "The plan is ready"} · ${counted(plan.tasks.length, "task")} for ${counted(plan.acceptedIssueIds.length, "issue")}`;
  const saveButton = confirming ? <>
    {saved.loading ? <p className="state" role="status">Plan saved. Confirming the folder.</p> : <>
      {saved.error === null ? <p className="state" role="status">Plan saved. Its folder is not listed yet.</p>
        : <p className="state" data-state="degraded" role="alert">Plan saved, but the list could not be read. {saved.error}</p>}
      <button className="button" type="button" onClick={() => setVersion((value) => value + 1)}>Check saved plans again</button>
    </>}
  </> : <button className="button button--primary" disabled={saving.busy || looking} type="button" onClick={save}>{saving.busy ? "Saving the plan" : "Save the plan into the project"}</button>;
  const notSaved = saving.failure === null ? null : <p className="state" data-state="degraded" role="alert">The plan was not saved: {saving.failure}. Nothing in the project changed.</p>;
  // Its tasks rest on detectors' matches: the saved files say the same.
  const example = scripted ? <p className="state" data-state="degraded">Scripted example · no model verification</p> : null;
  const incomplete = confirming || broken === null ? null : <p className="state" data-state="degraded">An earlier save is incomplete: {broken.relative} lacks {listWords([...broken.missing ?? []].slice(0, 4))}. It is not a plan to carry out; save again for a whole one.</p>;
  const next = latest === null ? null : <>
    <p className="prose">Next: open the project in Claude Code or Codex and ask it to work through <code>{latest.relative}/README.md</code>.{questions > 0 ? ` Answer the ${counted(questions, "question")} it asks first: they are decisions only you can make.` : ""}</p>
    {latest.premises == null ? null : <p className="prose">{premiseWords(latest.premises)}</p>}
    {(latest.changed?.length ?? 0) === 0 ? null : <p className="state" data-state="degraded">Changed since it was saved: {listWords([...latest.changed ?? []].slice(0, 4))}{(latest.changed?.length ?? 0) > 4 ? " and more" : ""}.</p>}
  </>;
  const folder = latest === null ? null : <p className="plan-card__saved"><span>Saved in the project</span> <code>{latest.directory}</code></p>;
  if (onPlanTab) {
    return <section aria-labelledby="plan-card-title" className="plan-card plan-card--compact" data-draft={draft} data-saved={latest !== null}>
      <div className="plan-card__row">
        <h2 className="plan-card__title" id="plan-card-title">{title}</h2>
        <div className="actions">{latest === null ? saveButton : <CopyButton label="Copy that request" text={request} />}</div>
      </div>
      {example}
      {notSaved}
      {revised}
      {latest === null ? incomplete : <>{folder}{next}</>}
      <p className="note">{PUBLIC_REPOSITORY}</p>
    </section>;
  }
  return <section aria-labelledby="plan-card-title" className="plan-card" data-draft={draft} data-saved={latest !== null}>
    <h2 className="plan-card__title" id="plan-card-title">{title}</h2>
    {example}
    {draft && latest === null ? <p className="note">Review is incomplete: resolve blocking decisions and check coverage limits above before carrying this plan out.</p> : null}
    {latest === null ? <>
      {confirming ? null : <p className="prose">Save it into the project: a folder with one prompt per task, sorted by the model each needs, and a README your coding agent follows.</p>}
      <div className="actions">
        {saveButton}
        {read}
      </div>
      {revised}
      {saving.failure === null ? confirming || revised !== null ? null : <p className="note">{looking ? "Checking whether it was saved before." : "Not saved yet. Nothing in the project changes until you save."}</p> : notSaved}
      {incomplete}
      <p className="note">{PUBLIC_REPOSITORY}</p>
    </> : <>
      {folder}
      {next}
      <div className="actions">
        <CopyButton label="Copy that request" text={request} />
        {read}
      </div>
      <p className="note">Saved {formatTime(latest.savedAt)}.{whole.length > 1 ? ` ${whole.length} copies are in .arbitra/plans${latest === newest ? "; this is the newest" : ""}.` : ""}</p>
      <p className="note">{PUBLIC_REPOSITORY}</p>
    </>}
  </section>;
}

/** The saved plan lists every open issue, and Git no longer leaves it out. */
const PUBLIC_REPOSITORY = "The plan lists every open issue. A public repository that commits it publishes them all.";

/** What the premise check found when the plan was saved, in words. */
export function premiseWords({ named, notFound, prompts }: PremiseSummary): string {
  if (notFound === 0) return `All ${named.toLocaleString("en")} things the prompts name were found in the code.`;
  return `${notFound.toLocaleString("en")} of the ${named.toLocaleString("en")} things the prompts name ${notFound === 1 ? "was" : "were"} not found in the code, in ${counted(prompts, "prompt")}. ${prompts === 1 ? "That prompt lists" : "Each of those prompts lists"} them, and the agent finds the real code or reports the premise false.`;
}
