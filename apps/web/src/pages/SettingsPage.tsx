import { useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import type { HelperModel, HelperSettings } from "../api/settings.js";
import { useApis } from "../app/apis.js";
import { THEMES, useTheme } from "../app/theme.js";
import { choiceText, runsThrough } from "./new-run/ChangeModels.js";
import { MODEL_CATALOG, notListed, offeredCatalog, recommendedModel } from "./new-run/model-catalog.js";
import { offeredModels, type DetectedEnvironment } from "./new-run/ThisComputer.js";
import { modelName } from "./run/models.js";

/**
 * This computer's settings: what the run helper does (`helper.autoResume`, `helper.model` in `<state>/settings.json`),
 * read and saved through the server's settings route (apps/server/src/settings.ts). A change is saved as it is made,
 * and counts without a restart: the helper reads the file at each decision. The appearance is this browser's own
 * (theme.ts), kept in its local storage.
 */
export function SettingsPage(): ReactElement {
  const apis = useApis();
  const [helper, setHelper] = useState<HelperSettings | null>(null);
  const [loadFailure, setLoadFailure] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [outcome, setOutcome] = useState<{ readonly saved: true } | { readonly saved: false; readonly failure: string } | null>(null);
  const [environment, setEnvironment] = useState<DetectedEnvironment | null>(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => {
    apis.settings.load().then(({ helper: loaded }) => { if (alive.current) setHelper(loaded); }, (error: unknown) => { if (alive.current) setLoadFailure(message(error)); });
    // What the CLIs on this computer offer joins their lists, as on New run; without it the lists are arbitra's own.
    fetch("/diagnostics/environment").then(async (response) => response.ok ? await response.json() as DetectedEnvironment : null)
      .then((found) => { if (alive.current) setEnvironment(found); }, () => undefined);
  }, [apis.settings]);
  // A control shows its change at once, and goes back to what was saved when the save fails.
  const save = (change: Partial<HelperSettings>): void => {
    if (helper === null) return;
    const before = helper;
    setHelper({ ...before, ...change }); setSaving(true); setOutcome(null);
    apis.settings.save(change)
      .then(({ helper: saved }) => { if (alive.current) { setHelper(saved); setOutcome({ saved: true }); } }, (error: unknown) => { if (alive.current) { setHelper(before); setOutcome({ saved: false, failure: message(error) }); } })
      .finally(() => { if (alive.current) setSaving(false); });
  };
  return <>
    <div className="page-head"><div className="page-head__text">
      <h1 className="page-title">Settings</h1>
      <p className="lead">How arbitra works on this computer. The run helper's settings are saved in settings.json in its runs folder, the appearance in this browser; a change counts at once, with no restart.</p>
    </div></div>
    {loadFailure === null ? null : <p className="state" data-state="degraded" role="alert">The settings could not be read · {loadFailure}</p>}
    {helper === null ? loadFailure === null ? <p className="state" data-state="unexamined" role="status">reading the settings</p> : null
      : <section aria-labelledby="helper-title" className="surface surface-stack">
        <h2 className="panel-title" id="helper-title">run helper</h2>
        <p className="prose">When a run stops on a usage limit, a time-out or a provider failure, the helper waits and resumes it: a minute after the limit resets, or a few minutes later. In a wait of more than about an hour it looks every hour whether a Claude or Codex limit reset early; for Claude that is a one-word question to its cheapest model, with nothing of your project in it. After a usage limit it resumes the run each time the limit resets, until twice in a row no model call is answered after the resume; after a time-out or a provider failure, at most twice. It never resumes a run you cancelled, and each thing it does shows on the run's page.</p>
        <label className="tick"><input checked={helper.autoResume} disabled={saving} type="checkbox" onChange={(event) => save({ autoResume: event.target.checked })} />
          <span>resume stopped runs<span className="field__hint">Off, every stop waits for you. A lineup can also turn it off for its own runs (<code>workflow.autoResume: false</code> in its configuration).</span></span></label>
        <HelperModelChoice model={helper.model} disabled={saving} environment={environment} onChoose={(model) => save({ model })} />
      </section>}
    {outcome === null ? null : outcome.saved ? <p className="state" data-state="verified" role="status">saved</p>
      : <p className="state" data-state="degraded" role="alert">Not saved · {outcome.failure}</p>}
    <Appearance />
  </>;
}

/** Light, dark, or as the system is set: this browser's choice, shown at once and kept in this browser only. */
function Appearance(): ReactElement {
  const [theme, choose] = useTheme();
  return <section aria-labelledby="appearance-title" className="surface surface-stack">
    <h2 className="panel-title" id="appearance-title">appearance</h2>
    <p className="prose">This browser's choice: it is kept here, not in settings.json, and another browser keeps its own.</p>
    <div aria-labelledby="appearance-title" className="tick-list" role="radiogroup">
      {THEMES.map((value) => <label className="tick" key={value}><input checked={theme === value} name="theme" type="radio" value={value} onChange={() => choose(value)} />
        <span>{value}{value === "system" ? <span className="field__hint">light or dark, as this computer is set</span> : null}</span></label>)}
    </div>
  </section>;
}

/**
 * The helper's model, chosen as Change models chooses a profile's: from the models known to work through each CLI or
 * API a lineup can use, with what the CLIs on this computer offer. A model the file names that no list has stays as
 * its own choice.
 */
function HelperModelChoice({ model, disabled, environment, onChoose }: { readonly model: HelperModel; readonly disabled: boolean; readonly environment: DetectedEnvironment | null; readonly onChoose: (model: HelperModel) => void }): ReactElement {
  const offered = useMemo(() => offeredModels(environment), [environment]);
  const groups = useMemo(() => Object.keys(MODEL_CATALOG).map((transport) => ({ transport, models: offeredCatalog(transport, offered) ?? [], recommended: recommendedModel(transport, offered) })), [offered]);
  const listed = groups.some(({ transport, models }) => transport === model.transport && models.some(({ modelId }) => modelId === model.modelId));
  const choose = (value: string): void => {
    const split = value.indexOf("|");
    onChoose({ transport: value.slice(0, split), modelId: value.slice(split + 1) });
  };
  return <><label className="field clips-select">helper's model
    <select disabled={disabled} value={valueOf(model)} onChange={(event) => choose(event.target.value)}>
      {listed ? null : <option value={valueOf(model)}>{modelName(model.modelId)} through {runsThrough(model.transport)}{notListed(model.transport, model.modelId, offered) ? ", which does not offer it" : ""} (as settings.json names it)</option>}
      {groups.map(({ transport, models, recommended }) => <optgroup key={transport} label={`through ${runsThrough(transport)}`}>
        {models.map((choice) => <option key={choice.modelId} value={valueOf({ transport, modelId: choice.modelId })}>{choiceText(choice, recommended)}</option>)}
      </optgroup>)}
    </select></label>
    <p className="field__hint">Writes a finished Audit's short summary, automatically when its vendor already received the project on an official route, or when you ask on the Summary tab. A frontier model is the default.</p>
  </>;
}

const valueOf = ({ transport, modelId }: HelperModel): string => `${transport}|${modelId}`;
const message = (error: unknown): string => error instanceof Error ? error.message : String(error);
