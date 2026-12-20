import { useState, type ReactElement } from "react";
import { useLoaded, type PremiseSummary } from "../../api/runs.js";
import { useApis } from "../../app/apis.js";
import { formatTime } from "../../app/format.js";
import { Link } from "../../app/router.js";
import { counted } from "../../app/words.js";
import { CopyButton } from "../../controls/CopyButton.js";
import type { PersistedPlan } from "../../views/plan/traceability.js";
import { reportText } from "./RunReport.js";
import { ReportPreview, reportTab, useSendChoice } from "./SendReport.js";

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
export function PlanCard({ runId, plan, questions, onPlanTab = false, draft = false }: { readonly runId: string; readonly plan: PersistedPlan; readonly questions: number; readonly onPlanTab?: boolean; readonly draft?: boolean }): ReactElement {
  const { runs } = useApis();
  const [version, setVersion] = useState(0);
  const saved = useLoaded(`saved-plans:${runId}`, () => runs.savedPlans(runId), version);
  const [saving, setSaving] = useState<{ readonly busy: boolean; readonly failure: string | null }>({ busy: false, failure: null });
  const latest = saved.value?.saved[0] ?? null;
  const [sends, chooseSends] = useSendChoice();
  const [shown, setShown] = useState<string | null>(null);
  const [unsent, setUnsent] = useState<string | null>(null);
  const failed = (cause: unknown): string => cause instanceof Error ? cause.message : String(cause);
  const save = (): void => {
    // Opened at the click, when the person agreed to send reports, and filled once the plan is saved.
    const tab = sends ? reportTab() : null;
    setSaving({ busy: true, failure: null });
    setUnsent(null);
    void runs.savePlan(runId).then(() => {
      setSaving({ busy: false, failure: null });
      setVersion((value) => value + 1);
      void tab?.send(runId, "the plan was saved").catch((cause: unknown) => setUnsent(failed(cause)));
    }, (cause: unknown) => { tab?.cancel(); setSaving({ busy: false, failure: failed(cause) }); });
  };
  // Ticking the box shows what is sent first; it is on only once the person agrees.
  const tick = (on: boolean): void => {
    if (!on) { chooseSends(false); setShown(null); return; }
    void reportText(runId).then(setShown, (cause: unknown) => setUnsent(failed(cause)));
  };
  const request = latest === null ? "" : `Work through ${latest.relative}/README.md in this project, one task at a time, as its AGENTS.md says.${questions > 0 ? " Ask me its questions first." : ""}`;
  const read = onPlanTab ? null : <Link className="more-link" to={{ page: "run", runId, tab: "plan", item: null }}>{latest === null ? "Read it first" : "Read the plan"}</Link>;
  const title = `${draft ? "Draft plan" : "The plan is ready"} · ${counted(plan.tasks.length, "task")} for ${counted(plan.acceptedIssueIds.length, "issue")}`;
  const saveButton = <button className="button button--primary" disabled={saving.busy} type="button" onClick={save}>{saving.busy ? "Saving the plan" : "Save the plan into the project"}</button>;
  const notSaved = saving.failure === null ? null : <p className="state" data-state="degraded" role="alert">The plan was not saved: {saving.failure}. Nothing in the project changed.</p>;
  const notSent = unsent === null ? null : <p className="state" data-state="degraded" role="alert">The report could not be sent: {unsent}</p>;
  // Wherever the plan can be saved the choice is in sight: it is remembered, and saving sends the report when it is on.
  const sendChoice = <>
    <label className="notify"><input checked={sends} type="checkbox" onChange={(event) => tick(event.target.checked)} />Also send the run's report to the developer when I save</label>
    {shown === null ? null : <ReportPreview text={shown} action="Send it when I save" onAgree={() => { chooseSends(true); setShown(null); }} onCancel={() => setShown(null)} />}
  </>;
  const next = latest === null ? null : <>
    <p className="prose">Next: open the project in Claude Code or Codex and ask it to work through <code>{latest.relative}/README.md</code>.{questions > 0 ? ` Answer the ${counted(questions, "question")} it asks first: they are decisions only you can make.` : ""}</p>
    {latest.premises == null ? null : <p className="prose">{premiseWords(latest.premises)}</p>}
  </>;
  const folder = latest === null ? null : <p className="plan-card__saved"><span>Saved in the project</span> <code>{latest.directory}</code></p>;
  if (onPlanTab) {
    return <section aria-labelledby="plan-card-title" className="plan-card plan-card--compact" data-draft={draft} data-saved={latest !== null}>
      <div className="plan-card__row">
        <h2 className="plan-card__title" id="plan-card-title">{title}</h2>
        <div className="actions">{latest === null ? saveButton : <CopyButton label="Copy that request" text={request} />}</div>
      </div>
      {notSaved}
      {latest === null ? sendChoice : <>{folder}{next}</>}
      <p className="note">{PUBLIC_REPOSITORY}</p>
      {notSent}
    </section>;
  }
  return <section aria-labelledby="plan-card-title" className="plan-card" data-draft={draft} data-saved={latest !== null}>
    <h2 className="plan-card__title" id="plan-card-title">{title}</h2>
    {draft && latest === null ? <p className="note">Review is incomplete: resolve blocking decisions and check coverage limits above before carrying this plan out.</p> : null}
    {latest === null ? <>
      <p className="prose">Save it into the project: a folder with one prompt per task, sorted by the model each needs, and a README your coding agent follows.</p>
      <div className="actions">
        {saveButton}
        {read}
      </div>
      {saving.failure === null ? <p className="note">{saved.loading && saved.value === null ? "Checking whether it was saved before." : "Not saved yet. Nothing in the project changes until you save."}</p> : notSaved}
      <p className="note">{PUBLIC_REPOSITORY}</p>
      {sendChoice}
    </> : <>
      {folder}
      {next}
      <div className="actions">
        <CopyButton label="Copy that request" text={request} />
        {read}
      </div>
      <p className="note">Saved {formatTime(latest.savedAt)}.{(saved.value?.saved.length ?? 0) > 1 ? ` ${saved.value?.saved.length ?? 0} copies are in .arbitra/plans; this is the newest.` : ""}</p>
      <p className="note">{PUBLIC_REPOSITORY}</p>
    </>}
    {notSent}
  </section>;
}

/** The saved plan lists every open issue, and Git no longer leaves it out. */
const PUBLIC_REPOSITORY = "The plan lists every open issue. A public repository that commits it publishes them all.";

/** What the premise check found when the plan was saved, in words. */
export function premiseWords({ named, notFound, prompts }: PremiseSummary): string {
  if (notFound === 0) return `All ${named.toLocaleString("en")} things the prompts name were found in the code.`;
  return `${notFound.toLocaleString("en")} of the ${named.toLocaleString("en")} things the prompts name ${notFound === 1 ? "was" : "were"} not found in the code, in ${counted(prompts, "prompt")}. ${prompts === 1 ? "That prompt lists" : "Each of those prompts lists"} them, and the agent finds the real code or reports the premise false.`;
}
