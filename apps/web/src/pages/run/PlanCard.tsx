import { useState, type ReactElement } from "react";
import { useLoaded, type PremiseSummary } from "../../api/runs.js";
import { useApis } from "../../app/apis.js";
import { formatTime } from "../../app/format.js";
import { Link } from "../../app/router.js";
import { counted } from "../../app/words.js";
import { listWords } from "./models.js";
import { CopyButton } from "../../controls/CopyButton.js";
import type { PersistedPlan } from "../../views/plan/traceability.js";

/**
 * The plan's hand-over, on the Summary and the Plan tab: saving it into the project is the place's one primary action;
 * once saved (also after a reload, read from the project), the folder, the next step, what the premise check did not
 * find in the code, and the request to copy. Saved, the save button is gone, so a second click cannot write a second folder.
 */
export function PlanCard({ runId, plan, questions, onPlanTab = false, scripted = false }: { readonly runId: string; readonly plan: PersistedPlan; readonly questions: number; readonly onPlanTab?: boolean; readonly scripted?: boolean }): ReactElement {
  const { runs } = useApis();
  const [version, setVersion] = useState(0);
  const saved = useLoaded(`saved-plans:${runId}`, () => runs.savedPlans(runId), version);
  const [saving, setSaving] = useState<{ readonly busy: boolean; readonly failure: string | null }>({ busy: false, failure: null });
  // A folder a save left with files missing is no plan to carry out: Save stays offered beside it.
  const whole = saved.value?.saved.filter(({ state }) => state !== "incomplete") ?? [];
  const latest = whole[0] ?? null;
  const broken = saved.value?.saved.find(({ state }) => state === "incomplete") ?? null;
  // Until the project has been looked at, a second folder could be written for a plan already saved.
  const looking = saved.loading && saved.value === null;
  const failed = (cause: unknown): string => cause instanceof Error ? cause.message : String(cause);
  const save = (): void => {
    setSaving({ busy: true, failure: null });
    void runs.savePlan(runId).then(() => {
      setSaving({ busy: false, failure: null });
      setVersion((value) => value + 1);
    }, (cause: unknown) => setSaving({ busy: false, failure: failed(cause) }));
  };
  const request = latest === null ? "" : `Work through ${latest.relative}/README.md in this project, one task at a time, as its AGENTS.md says.${questions > 0 ? " Ask me its questions first." : ""}`;
  const read = onPlanTab ? null : <Link className="more-link" to={{ page: "run", runId, tab: "plan", item: null }}>{latest === null ? "Read it first" : "Read the plan"}</Link>;
  return <section aria-labelledby="plan-card-title" className="plan-card" data-saved={latest !== null}>
    <h2 className="plan-card__title" id="plan-card-title">The plan is ready · {counted(plan.tasks.length, "task")} for {counted(plan.acceptedIssueIds.length, "issue")}</h2>
    {/* Its tasks rest on detectors' matches: the saved files say the same. */}
    {scripted ? <p className="state" data-state="degraded">Scripted example · no model verification</p> : null}
    {latest === null ? <>
      <p className="prose">Save it into the project: a folder with one prompt per task, sorted by the model each needs, and a README your coding agent follows.</p>
      <div className="actions">
        <button className="button button--primary" disabled={saving.busy || looking} type="button" onClick={save}>{saving.busy ? "Saving the plan" : "Save the plan into the project"}</button>
        {read}
      </div>
      {saving.failure === null ? <p className="note">{looking ? "Checking whether it was saved before." : "Not saved yet. Nothing in the project changes until you save."}</p>
        : <p className="state" data-state="degraded" role="alert">The plan was not saved: {saving.failure}. Nothing in the project changed.</p>}
      {broken === null ? null : <p className="state" data-state="degraded">An earlier save is incomplete: {broken.relative} lacks {listWords([...broken.missing ?? []].slice(0, 4))}. It is not a plan to carry out; save again for a whole one.</p>}
      <p className="note">{PUBLIC_REPOSITORY}</p>
    </> : <>
      <p className="plan-card__saved"><span>Saved in the project</span> <code>{latest.directory}</code></p>
      <p className="prose">Next: open the project in Claude Code or Codex and ask it to work through <code>{latest.relative}/README.md</code>.{questions > 0 ? ` Answer the ${counted(questions, "question")} it asks first: they are decisions only you can make.` : ""}</p>
      {latest.premises == null ? null : <p className="prose">{premiseWords(latest.premises)}</p>}
      {(latest.changed?.length ?? 0) === 0 ? null : <p className="state" data-state="degraded">Changed since it was saved: {listWords([...latest.changed ?? []].slice(0, 4))}{(latest.changed?.length ?? 0) > 4 ? " and more" : ""}.</p>}
      <div className="actions">
        <CopyButton label="Copy that request" text={request} />
        {read}
      </div>
      <p className="note">Saved {formatTime(latest.savedAt)}.{whole.length > 1 ? ` ${whole.length} copies are in .arbitra/plans; this is the newest.` : ""}</p>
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
