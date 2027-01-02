import "./new-run.css";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactElement, type ReactNode, type SetStateAction } from "react";
import { useConfigurations, type ConfigurationSummary } from "../../api/configurations.js";
import type { FileSelection, PreflightResult, ReadFile } from "../../api/runs.js";
import { useLoaded } from "../../api/runs.js";
import type { GraphListing } from "../../api/workflows.js";
import { useApis } from "../../app/apis.js";
import { ignoreHeldEnter } from "../../controls/modal.js";
import { recommendedTokenLimit } from "../../app/token-limit.js";
import { Link, useNavigation } from "../../app/router.js";
import { counted } from "../../app/words.js";
import { stableJson } from "../../graph/editor-model.js";
import { modelProfiles, record } from "../run/models.js";
import { withStrongestOffered, type OfferedModels } from "./model-catalog.js";
import { alsoReadOf, invalidLineupField, getIn, instructionsSent, modeOf, placeholders, plainFolder, setIn, suggestedName, withAlsoRead, withGraph, withInstructionsSent, withPlainFolder, type Draft, type Mode } from "./draft.js";
import { DEFAULT_START, SCRIPTED_AUDIT, TEMPLATES } from "./templates.js";
import { isDepthLineup } from "./depth.js";
import { knownFiles, leftOut, reading, withPath, withTests, selectionChanges, selectionOf } from "./reading.js";
import { FolderChooser } from "./FolderChooser.js";
import { chosenTokens, HowThorough, PlanScope, StepsList } from "./HowThorough.js";
import { AlsoRead, OverLimit, SendInstructions, WhatToRead } from "./WhatToRead.js";
import { JustGo } from "./JustGo.js";
import { chooseDepth, chooseLineup, justGoDraft } from "./just-go.js";
import { antigravityState, missingClis, offeredModels, ThisComputer, type DetectedEnvironment } from "./ThisComputer.js";
import type { UsageWindows, WindowsState } from "./windows.js";
import { ChangeModels } from "./ChangeModels.js";
import { droppedLimits, withSyncedFallbacks, withUsageLimitFallbacks, type DroppedLimit } from "./fallback.js";
import { WhenRunOut } from "./WhenRunOut.js";
import { MoreOptions, optionsSummary } from "./MoreOptions.js";
import { FeatureFields, TestingFields } from "./ModeFields.js";

const LEAVE = { title: "unsaved lineup", description: "This lineup has changes that are not saved. Leaving or choosing another lineup discards them." } as const;
const TOKEN_LIMIT = ["workflow", "modelExecution", "maximumTokens"] as const;
/** The check reads the project again this long after the last change, so typing a path does not read every prefix. */
const CHECK_DELAY_MS = 600;
const HEADING: Readonly<Record<Mode, string>> = Object.freeze({ audit: "New audit", feature: "New feature run", testing: "New testing run" });
const START: Readonly<Record<Mode, string>> = Object.freeze({ audit: "Start audit", feature: "Start feature run", testing: "Start testing run" });
/** The lineups the depth cards stand for: one choice there, not two entries in the list. */
const CARD_LINEUPS = new Set(["template:subscription-audit", "template:subscription-audit-gemini"]);

/**
 * The lineup the page started from. `draft` follows what a check sets, so an unedited page stays unedited; `saved` is the
 * lineup as the server keeps it, which a check does not change.
 */
interface Loaded { readonly draft: Draft; readonly name: string; readonly saved: { readonly id: string; readonly draft: Draft } | null; readonly source: string; readonly repository?: string }
/** A check of one lineup against one project; `key` is what it checked, so the page knows when to check again. */
interface Checked { readonly checkedConfig: Draft; readonly result: PreflightResult; readonly key: string; readonly repository: string; readonly draft: Draft; readonly files: readonly ReadFile[] | null }

const excludeOf = (draft: Draft): readonly string[] => { const value = getIn(draft, ["scope", "exclude"]); return Array.isArray(value) ? value.map(String) : []; };
const withExclude = (draft: Draft, exclude: readonly string[]): Draft => setIn(draft, ["scope", "exclude"], exclude.length === 0 ? undefined : [...exclude]);
/** What a check depends on. Leave-outs are counted on the page from the check's list of files, while that list is whole. */
const checkKey = (draft: Draft, repository: string, wholeList: boolean): string => stableJson({ repository, draft: wholeList ? withExclude(draft, []) : draft });
/** The files a check lets a run read with these leave-outs; null when its server lists none, or the list no longer covers them. */
const shownSelection = (check: Checked, draft: Draft, repository: string): FileSelection | null => {
  const { files, result } = check;
  const whole = result.estimate?.read?.complete === true;
  if (files === null || check.repository !== repository || stableJson(getIn(whole ? withExclude(check.draft, []) : check.draft, ["scope"])) !== stableJson(getIn(whole ? withExclude(draft, []) : draft, ["scope"]))) return null;
  const instructions = result.estimate?.agentInstructions;
  return selectionOf(files, instructions === undefined ? null : instructions.sent ? instructions.paths : [], excludeOf(draft));
};
/** Changed files a refused start names before it says how many more there are. */
const CHANGES_NAMED = 5;
const projectName = (path: string): string => path.replace(/[\\/]+$/u, "").split(/[\\/]/u).at(-1) ?? path;

const LAST_STARTS = "arbitra.lastStarts";
function lastStarts(): Readonly<Record<string, unknown>> {
  try { return record(JSON.parse(localStorage.getItem(LAST_STARTS) ?? "{}")); }
  catch { return {}; }
}

/** A display name alone never establishes ownership. Keep older and manually named lineups intact. */
function lastStart(path: string, configurations: readonly ConfigurationSummary[]) {
  const previous = record(lastStarts()[path]);
  const qualified = path.split(/[\\/]+/u).filter(Boolean).slice(-2).join("/");
  // Leave room for a distinguishing suffix within the configuration store's name limit.
  const nameFor = (index: number): string => {
    const suffix = index < 2 ? "" : " · " + String(index);
    const folder = index === 0 ? projectName(path) : qualified;
    return ("last start · " + folder).slice(0, 200 - suffix.length) + suffix;
  };
  const remembered = previous["index"];
  if (typeof remembered === "number" && Number.isSafeInteger(remembered) && remembered >= 0) {
    const name = nameFor(remembered);
    const existing = configurations.find(item => item.id === previous["id"] && item.name === name);
    if (existing !== undefined) return { name, index: remembered, update: existing.id };
  }
  const names = new Set(configurations.map(item => item.name));
  let index = 0;
  while (names.has(nameFor(index))) index += 1;
  return { name: nameFor(index), index, update: null };
}

function rememberStart(path: string, id: string, index: number): void {
  try { localStorage.setItem(LAST_STARTS, JSON.stringify({ ...lastStarts(), [path]: { id, index } })); }
  catch { /* Without storage the next start creates a new record. */ }
}

/**
 * Start a run on one page: the project, how thorough (a card per depth, with what each step uses and what a run will
 * use, from measured runs), the steps, what to read, what goes into the plan, and this computer. The check reads the
 * project as soon as it is chosen and again after each change; nothing runs until Start, which saves the lineup the
 * run starts from.
 */
export function NewRunPage({ from, graph }: { readonly from: string | null; readonly graph: string | null }): ReactElement {
  const apis = useApis();
  const { navigate, setGuard } = useNavigation();
  const { configurations, reload } = useConfigurations(apis.configurations);
  const listing = useLoaded<GraphListing>("workflows", () => apis.workflows.list());
  // A different address renders before its load effect starts. Never use the preceding lineup there.
  const address = JSON.stringify([from, graph]);
  const [source, setLoaded] = useState<(Loaded & { readonly address: string }) | null>(null);
  const [failed, setLoadError] = useState<{ readonly address: string; readonly reason: string } | null>(null);
  const loaded = source?.address === address ? source : null;
  const loadError = failed?.address === address ? failed.reason : null;
  // The lineup, with the dollar limits a change took away: they change together, so none goes without a word.
  const [{ draft, dropped }, setStored] = useState<{ readonly draft: Draft; readonly dropped: readonly DroppedLimit[] }>({ draft: SCRIPTED_AUDIT, dropped: [] });
  // The models this machine's CLIs list, once read: a Gemini model's fallback is one of Antigravity's.
  const offeredRef = useRef<OfferedModels>({});
  // Every change goes through here, so a model's fallback follows the depth, model or effort chosen for it.
  const setDraft = useMemo(() => (next: SetStateAction<Draft>): void => setStored((current) => {
    const changed = withSyncedFallbacks(typeof next === "function" ? next(current.draft) : next, offeredRef.current);
    return { draft: changed, dropped: droppedLimits(current.dropped, current.draft, changed) };
  }), []);
  // Another lineup in its place, loaded or imported, has its own limits: none was taken away.
  const replaceDraft = useMemo(() => (next: Draft): void => setStored({ draft: withSyncedFallbacks(next, offeredRef.current), dropped: [] }), []);
  // The project starts empty: the server's own folder is not a project (inventory, October 25, 2026).
  const [repository, setRepository] = useState("");
  const [check, setCheck] = useState<Checked | null>(null);
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"saving" | "starting" | null>(null);
  const [failure, setFailure] = useState<readonly string[]>([]);
  const [notice, setNotice] = useState<ReactNode>(null);
  const [environment, setEnvironment] = useState<DetectedEnvironment | null>(null);
  const [environmentFailure, setEnvironmentFailure] = useState<string | null>(null);
  const [windows, setWindows] = useState<WindowsState>("loading");
  const [choosing, setChoosing] = useState(false);
  const browseButton = useRef<HTMLButtonElement>(null);
  const [naming, setNaming] = useState<string | null>(null);
  // Suggested leave-outs the person ticked back in: a later check does not leave them out again.
  const readAnyway = useRef(new Set<string>());
  const testsChosen = useRef(false);
  // The leave-outs a check added itself, which go with the project it read; those a person wrote or ticked stay.
  const checkAdded = useRef(new Set<string>());
  // A lineup imported from a file keeps the leave-outs it says, as a saved one does.
  const imported = useRef(false);
  const limitChosen = useRef(false);
  const draftRef = useRef(draft); draftRef.current = draft;
  const loadedRef = useRef(loaded); loadedRef.current = loaded;
  const repositoryRef = useRef(repository); repositoryRef.current = repository;
  // A later visit to the same address also owns a different navigation guard.
  const visit = useRef<object | null>(null);
  useLayoutEffect(() => {
    visit.current = {};
    return () => { visit.current = null; };
  }, [address]);
  const ticket = useRef(0);
  // A discarded check can need a retry even when editing leave-outs did not change the key.
  const [retryTicket, setRetryTicket] = useState<number | null>(null);
  const listed = useRef<{ readonly repository: string; readonly files: readonly ReadFile[] } | null>(null);
  // While Start checks the lineup, a check waiting for typing to pause does not run: it would make Start's stale.
  const starting = useRef(false);
  const deferredCheck = useRef<number | null>(null);
  // New run opens on Just go: the project, what arbitra chose and why, and Start. Changing a choice opens the full form
  // with the choices in it, at the section asked for.
  const [quick, setQuick] = useState(from === null && graph === null);
  const changeAt = useRef<string | null>(null);

  // The lineup is part of the address, so a template, a saved lineup or a rerun is a link.
  useEffect(() => {
    let active = true;
    setQuick(from === null && graph === null);
    ticket.current += 1; setChecking(false); setCheckError(null); setLoaded(null);
    setLoadError(null); setCheck(null); setFailure([]); setNotice(null); setNaming(null); readAnyway.current = new Set(); checkAdded.current = new Set(); testsChosen.current = false; imported.current = false;
    void startingPoint(from, graph, apis).then((value) => { if (!active) return; limitChosen.current = value.saved !== null || from?.startsWith("run:") === true; setLoaded({ ...value, address }); replaceDraft(value.draft); if (value.repository !== undefined) setRepository(value.repository); }, (cause: unknown) => { if (active) setLoadError({ address, reason: message(cause) }); });
    return () => { active = false; };
  }, [from, graph, apis]);

  const dirty = loaded !== null && stableJson(draft) !== stableJson(loaded.draft);
  const loadEnvironment = (refresh: boolean): void => {
    setEnvironmentFailure(null);
    void fetch(`/diagnostics/environment${refresh ? "?refresh=1" : ""}`).then(async (response) => { if (!response.ok) throw new Error(`HTTP ${response.status}`); setEnvironment(await response.json() as DetectedEnvironment); })
      .catch((error: unknown) => setEnvironmentFailure(message(error)));
  };
  useEffect(() => { loadEnvironment(false); }, []);
  // The usage windows take Codex a moment to answer, so they are read apart from the CLIs and shown when they arrive; a
  // reading that fails is "not read", never an error on the page.
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const loadWindows = (refresh: boolean): void => {
    setWindows("loading");
    void fetch(`/diagnostics/usage-windows${refresh ? "?refresh=1" : ""}`).then(async (response) => { if (!response.ok) throw new Error(`HTTP ${response.status}`); if (alive.current) setWindows(await response.json() as UsageWindows); })
      .catch(() => { if (alive.current) setWindows("failed"); });
  };
  useEffect(() => { loadWindows(false); }, []);
  const offered = useMemo(() => offeredModels(environment), [environment]);
  offeredRef.current = offered;
  // A template not yet edited takes the first Gemini this machine's CLI offers (Neon), as it does for the others, with
  // the Gemini model of Antigravity's other usage limit (Argon) to go on with when its own is out.
  useEffect(() => {
    if (loaded === null || dirty || !(from === null || from.startsWith("template:"))) return;
    const upgraded = withUsageLimitFallbacks(withStrongestOffered(loaded.draft, offered), offered);
    if (upgraded !== loaded.draft) { setLoaded({ ...loaded, draft: upgraded }); setDraft(upgraded); }
  }, [offered, loaded, dirty, from]);
  useEffect(() => { setGuard(dirty ? LEAVE : null); }, [dirty, setGuard]);
  useEffect(() => () => setGuard(null), [setGuard]);

  const mode = modeOf(draft);
  const edit = (path: readonly string[], value: unknown): void => {
    if (path.length === TOKEN_LIMIT.length && TOKEN_LIMIT.every((part, index) => path[index] === part)) limitChosen.current = true;
    setDraft((current) => setIn(current, path, value));
  };
  const project = repository.trim();
  // A fresh start leaves the generated files out; a saved lineup or a rerun keeps the leave-outs it has.
  const autoLeaveOut = !(from?.startsWith("config:") === true || from?.startsWith("run:") === true);

  // Saving changes the draft baseline, but only an explicit choice stops automatic sizing.
  const sizedLimit = (current: Draft, lines: number, auditors: number): Draft => {
    const limit = getIn(current, TOKEN_LIMIT);
    if (limitChosen.current || typeof limit !== "number") return current;
    const recommended = recommendedTokenLimit(lines, auditors);
    return recommended === limit ? current : setIn(current, TOKEN_LIMIT, recommended);
  };
  /** The lineup once a check has read the project: generated files left out (unless ticked back in), the stop sized. */
  const applyCheck = (result: PreflightResult, value: Draft): Draft => {
    let exclude = excludeOf(value);
    const automatic = autoLeaveOut && !imported.current;
    if (automatic) for (const { path } of result.estimate?.suggestedLeaveOut ?? []) if (!readAnyway.current.has(path) && !leftOut(exclude, path)) { exclude = withPath(exclude, path, true); checkAdded.current.add(path); }
    const files = result.estimate?.read?.files;
    // An audit of the whole project leaves the tests out until they are ticked in: half of a project's lines on the largest run, for 6 to 15% of the confirmed issues.
    // Only the whole project: a diff lists the files it changes, and a folder of those is not all of the folder. A project
    // of nothing but tests keeps them, since leaving them out would leave nothing to read.
    if (automatic && modeOf(value) === "audit" && getIn(value, ["scope", "kind"]) === "repository" && !testsChosen.current && files !== undefined) {
      const without = withTests(exclude, files, false, result.estimate?.read?.complete === true);
      if (reading(files, without).files > 0) { for (const entry of without) if (!exclude.includes(entry)) checkAdded.current.add(entry); exclude = without; }
    }
    let next = exclude.length === excludeOf(value).length ? value : withExclude(value, exclude);
    const estimate = result.estimate?.estimate;
    if (estimate !== undefined) next = sizedLimit(next, files === undefined ? estimate.lines : reading(files, exclude).lines, estimate.auditors);
    return next;
  };
  const runCheck = async (): Promise<Checked | null> => {
    const path = repositoryRef.current.trim();
    if (path === "" || loadedRef.current === null) return null;
    const value = draftRef.current;
    const current = ++ticket.current;
    const stale = (): boolean => {
      if (current !== ticket.current || loadedRef.current === null) return true;
      if (draftRef.current === value && repositoryRef.current.trim() === path) return false;
      setRetryTicket(current);
      return true;
    };
    setChecking(true); setCheckError(null);
    try {
      const result = await apis.runs.preflight(value, path);
      if (stale()) return null;
      const next = applyCheck(result, value);
      // What the check sets is the lineup's own: it leaves an unedited page unedited.
      const start = loadedRef.current;
      if (next !== value && start !== null && stableJson(value) === stableJson(start.draft)) setLoaded({ ...start, draft: next });
      if (next !== value) { draftRef.current = next; setDraft(next); }
      const read = result.estimate?.read;
      const files = read === undefined ? null : read.complete ? read.files : knownFiles(listed.current?.repository === path ? listed.current.files : [], read.files, excludeOf(value));
      if (files !== null) listed.current = { repository: path, files };
      const checked = { checkedConfig: value, result, key: checkKey(next, path, read?.complete === true), repository: path, draft: next, files };
      setCheck(checked);
      return checked;
    } catch (cause) {
      if (!stale()) { setCheck(null); setCheckError(message(cause)); }
      return null;
    } finally { if (current === ticket.current) setChecking(false); }
  };
  const wholeList = check !== null && check.repository === project && check.result.estimate?.read?.complete === true;
  const key = project === "" || loaded === null ? null : checkKey(draft, project, wholeList);
  useEffect(() => {
    const scheduled = ticket.current;
    if (key === null || (check?.key === key && retryTicket !== scheduled)) return;
    // Starting any newer check consumes this retry. A stale Start schedules its own retry on settlement.
    const timer = setTimeout(() => {
      if (scheduled !== ticket.current) return;
      if (starting.current) deferredCheck.current = scheduled;
      else void runCheck();
    }, CHECK_DELAY_MS);
    return () => clearTimeout(timer);
  }, [key, retryTicket]);

  // A leave-out the person took away is theirs from then on. A project has folders of its own: the `spec` folder of one is
  // not the `spec` of the next, and the next project's tests are left out or ticked in afresh.
  useEffect(() => { for (const entry of checkAdded.current) if (!excludeOf(draft).includes(entry)) checkAdded.current.delete(entry); }, [draft]);
  const lastProject = useRef(project);
  useEffect(() => {
    if (lastProject.current === project) return;
    lastProject.current = project;
    const own = checkAdded.current;
    checkAdded.current = new Set(); readAnyway.current = new Set(); testsChosen.current = false;
    // Reading the ignored files too was chosen for the project Git could not list, never for the next one: it asks Git again.
    const plain = plainFolder(draftRef.current);
    if (own.size === 0 && !plain) return;
    const without = (value: Draft): Draft => withPlainFolder(withExclude(value, excludeOf(value).filter((entry) => !own.has(entry))), false);
    // What a check set is the lineup's own, so an unedited page stays unedited.
    setLoaded((start) => start !== null && stableJson(start.draft) === stableJson(draftRef.current) ? { ...start, draft: without(start.draft) } : start);
    setDraft(without);
  }, [project]);

  const result = check !== null && check.repository === project ? check.result : null;
  const fresh = result !== null && check?.key === key;
  const exclude = excludeOf(draft);
  const files = result === null ? null : check?.files ?? null;
  const read = files === null ? null : reading(files, exclude);
  const lines = read?.lines ?? result?.estimate?.estimate.lines ?? null;
  const open = placeholders(draft);

  // Just go's choices, made in code from the project and this computer: how thorough once the project is read and the
  // usage windows answered, and the lineup from the CLIs signed in. They are the lineup's own, so the page stays unedited.
  const justGo = quick && mode === "audit";
  const chosenDepth = justGo && windows !== "loading" && result?.estimateError === null ? chooseDepth(lines, typeof windows === "string" ? null : windows) : null;
  const lineupChoice = chooseLineup(environment, environmentFailure);
  const depthToSet = chosenDepth?.depth ?? null;
  useEffect(() => {
    if (!justGo || loaded === null || dirty) return;
    const next = withSyncedFallbacks(justGoDraft(loaded.draft, depthToSet, offeredRef.current), offeredRef.current);
    if (stableJson(next) !== stableJson(loaded.draft)) { setLoaded({ ...loaded, draft: next }); setDraft(next); }
  }, [justGo, loaded, dirty, depthToSet]);
  // A choice changed from Just go opens the full form at its section.
  useEffect(() => {
    const section = changeAt.current;
    if (quick || section === null) return;
    changeAt.current = null;
    const target = document.getElementById(section);
    target?.scrollIntoView({ block: "start" }); target?.focus({ preventScroll: true });
  }, [quick]);
  // What the person answers the project's own line with, in Just go, is one of its choices too: the page stays unedited, so
  // how thorough is still chosen once the project is read (else Start waited for that choice, unexplained).
  const changeOwn = (change: (value: Draft) => Draft): void => {
    if (justGo) setLoaded((start) => start !== null && stableJson(start.draft) === stableJson(draftRef.current) ? { ...start, draft: change(start.draft) } : start);
    setDraft(change);
  };
  const changeChoices = (section: string): void => { changeAt.current = section; setQuick(false); };

  const save = async (name: string, target: Draft, update: string | null, owner = visit.current): Promise<string | null> => {
    setBusy("saving"); setFailure([]); setNotice(null);
    try {
      const saved = update !== null ? await apis.configurations.update(update, name, target) : await apis.configurations.save(name, target);
      void reload();
      return saved.id;
    } catch (cause) { if (visit.current === owner) setFailure([message(cause)]); return null; }
    finally { setBusy(null); }
  };
  const saveLineup = async (name: string): Promise<void> => {
    const update = loaded?.saved != null && name === loaded.name ? loaded.saved.id : null;
    const id = await save(name, draft, update);
    if (id === null) return;
    setLoaded({ address, draft, name, saved: { id, draft }, source: `saved lineup ${name}` });
    setNaming(null);
    setNotice(`saved as the lineup “${name}”`);
  };
  const startable = (checked: PreflightResult, value: Draft): boolean => checked.ready && placeholders(value).length === 0 && (checked.estimate?.read === undefined || reading(checked.estimate.read.files, excludeOf(value)).lines > 0);
  const start = async (): Promise<void> => {
    setFailure([]); setNotice(null);
    const owner = visit.current;
    const here = (): boolean => owner !== null && visit.current === owner;
    starting.current = true;
    setBusy("starting");
    // What the page shows now: Start checks the project again, and other files than these are shown before they are sent.
    const shown = check === null ? null : shownSelection(check, draft, project);
    const checked = await runCheck().finally(() => {
      starting.current = false; setBusy(null);
      if (deferredCheck.current === ticket.current) setRetryTicket(ticket.current);
      deferredCheck.current = null;
    });
    if (checked === null || !startable(checked.result, checked.draft)) return;
    const edited = (): boolean => draftRef.current !== checked.draft || repositoryRef.current.trim() !== checked.repository;
    const selection = shownSelection(checked, checked.draft, checked.repository);
    // Nothing was shown for this project and these settings yet (a Start pressed before the check came back): what the
    // run reads is shown first, and the next Start goes on.
    if (shown === null && selection !== null) {
      setFailure([`The page now shows the files this run reads. Press ${START[mode]} again to go on.`]);
      return;
    }
    const changes = shown === null || selection === null ? [] : selectionChanges(shown, selection);
    if (changes.length > 0) {
      setFailure([`The files this run reads changed since the page last read the project: ${changes.slice(0, CHANGES_NAMED).join(", ")}${changes.length > CHANGES_NAMED ? ` and ${changes.length - CHANGES_NAMED} more` : ""}. The page now shows them. Press ${START[mode]} again to go on.`]);
      return;
    }
    // Automatic sizing or exclusions can change the draft after preflight.
    if (stableJson(checked.checkedConfig) !== stableJson(checked.draft)) {
      setFailure([`The settings changed during the check. Press ${START[mode]} again to check them before starting.`]);
      return;
    }
    // A run starts from a saved lineup: the one loaded when what the page shows is what it holds, else this project's last
    // start. A check, or a change of project, may have changed the page without an edit by the person.
    const saved = loaded?.saved ?? null;
    let id: string;
    if (saved !== null && stableJson(checked.draft) === stableJson(saved.draft)) id = saved.id;
    else {
      const { name, index, update } = lastStart(checked.repository, configurations);
      const stored = await save(name, checked.draft, update, owner);
      if (stored === null) return;
      rememberStart(checked.repository, stored, index);
      id = stored;
    }
    // Leaving the page does not cancel an explicit Start. Editing before submission does.
    if (edited()) {
      if (here()) setNotice("The run was not started because the lineup or project changed.");
      return;
    }
    setBusy("starting");
    try {
      const run = await apis.runs.start(id, checked.repository, selection ?? undefined, checked.checkedConfig);
      if (!here()) return;
      if (edited()) {
        setNotice(<>The run started with the earlier choices. <Link to={{ page: "run", runId: run.runId, tab: null, item: null }}>Open started run</Link></>);
        return;
      }
      rememberRepository(checked.repository);
      setGuard(null);
      navigate({ page: "run", runId: run.runId, tab: null, item: null });
    } catch (cause) {
      if (!here()) return;
      const detail = message(cause);
      setFailure(detail.split("\n"));
      if (detail.startsWith("CONFIGURATION_CHANGED:")) {
        const [fresh] = await Promise.all([apis.configurations.load<Draft>(id).catch(() => null), reload()]);
        if (here()) setLoaded((current) => current?.saved?.id === id
          ? { ...current, saved: fresh === null ? null : { id, draft: fresh.config } } : current);
      }
    }
    finally { setBusy(null); }
  };
  // Not left to what had the focus before: WebKit gives a button none when it is clicked.
  const closeChooser = (): void => { setChoosing(false); browseButton.current?.focus(); };
  const importFile = async (file: File): Promise<void> => {
    try {
      const value: unknown = JSON.parse(await file.text());
      const field = invalidLineupField(value);
      if (field !== null) throw new Error(`unexpected format for ${field}`);
      setFailure([]);
      imported.current = true; limitChosen.current = true; checkAdded.current = new Set();
      replaceDraft(value as Draft); setNotice(`imported ${file.name}`);
    } catch (cause) { setFailure([`import failed · ${cause instanceof SyntaxError ? "invalid JSON" : message(cause)}`]); }
  };
  const onSuggestion = (path: string, leave: boolean): void => {
    if (leave) readAnyway.current.delete(path); else readAnyway.current.add(path);
    changeOwn((current) => withExclude(current, withPath(excludeOf(current), path, leave)));
  };

  const startKey = from ?? (graph === null ? DEFAULT_START : "graph");
  const lineupChoiceControl = <LineupChoice startKey={startKey} graph={graph} loaded={loaded} configurations={configurations} onChoose={(key) => navigate({ page: "new-run", from: key, graph: null }, { replace: true })} />;
  const depthLineup = isDepthLineup(draft);
  const scripted = mode === "audit" && Object.keys(record(draft["models"])).length === 0;
  const transports = new Set(modelProfiles(draft).map(({ transport }) => transport));
  const keyVariables = ((getIn(draft, ["workflow", "modelExecution", "endpoints"]) ?? []) as readonly { readonly apiKeyEnvVar?: unknown }[]).flatMap(({ apiKeyEnvVar }) => typeof apiKeyEnvVar === "string" ? [apiKeyEnvVar] : []);
  const auditors = result?.estimate?.estimate.auditors ?? null;
  const parts = partsOf(mode, scripted);
  const part = (id: string): { readonly id: string; readonly number: number; readonly title: string } => { const index = parts.findIndex((entry) => entry.id === id); return { id, number: index + 1, title: parts[index]?.title ?? id }; };
  const has = (id: string): boolean => parts.some((entry) => entry.id === id);
  // What the project reads, as the project's own line says it, and the chosen depth's tokens where runs measured them.
  const estimate = checkError === null && result?.estimateError === null ? result.estimate?.estimate : undefined;
  const summary = project === "" || estimate === undefined ? null
    : [counted(read?.files ?? estimate.files, alsoReadOf(draft).length === 0 ? "source file" : "file"), `${(read?.lines ?? estimate.lines).toLocaleString("en")} lines`, chosenTokens(draft, lines)].filter((words) => words !== null).join(" · ");
  const missing = missingClis(environment, transports);
  const visiblyBlocked = project !== "" && !checking && (checkError !== null || (fresh && result !== null && !startable(result, draft)));
  const recheck = (): void => { loadEnvironment(true); loadWindows(true); void runCheck(); };

  return <div className={justGo ? "new-run new-run--quick" : "new-run"}>
    <div className="page-head"><div className="page-head__text">
      <h1 className="page-title">{HEADING[mode]}</h1>
      <p className="lead">{justGo ? "Pick a project. arbitra reads it, never changes it, and shows scope, route and blockers before Start."
        : mode === "audit" ? "Pick a project and how thorough. arbitra reads the project and never changes it." : "Pick a project and say what to plan. arbitra reads the project and never changes it."}</p>
    </div></div>
    {loadError === null ? null : <p className="state" data-state="degraded" role="alert">The lineup could not be loaded · {loadError}</p>}
    {loaded === null ? <>
      {loadError === null ? <p className="state" data-state="unexamined" role="status">loading the lineup</p> : null}
      {from !== null || graph !== null || loadError !== null ? lineupChoiceControl : null}
    </> : <>
    {justGo ? null : <SectionStrip parts={parts} summary={summary} />}

    <Section {...justGo ? { id: "project", title: "Project" } : part("project")}>
      <div className="repository-row">
        <input aria-label="project folder" className="project-input" list="recent-projects" placeholder="the project's folder" spellCheck={false} value={repository} onChange={(event) => setRepository(event.target.value)} />
        <button aria-haspopup="dialog" className="button" ref={browseButton} type="button" onClick={() => setChoosing(true)} onKeyDown={ignoreHeldEnter}>Browse…</button>
      </div>
      <datalist id="recent-projects">{recentRepositories().map((path) => <option key={path} value={path} />)}</datalist>
      {recentRepositories().length === 0 ? null : <div className="recent"><span className="note">Recent</span>{recentRepositories().map((path) => <button className="button" key={path} title={path} type="button" onClick={() => setRepository(path)}>{projectName(path)}</button>)}</div>}
      <ProjectLine project={project} checking={checking && !fresh} error={checkError} result={result} read={read} sourceOnly={alsoReadOf(draft).length === 0} onLeaveOut={(path) => onSuggestion(path, true)} onPlainFolder={(on) => changeOwn((current) => withPlainFolder(current, on))} />
    </Section>
    {choosing ? <FolderChooser typed={repository} onChoose={(path) => { setRepository(path); closeChooser(); }} onClose={closeChooser} /> : null}

    {justGo ? <Section title="Just go" id="chosen">
      {project === "" ? <p className="note">Choose the project first: the choices are made once it is read.</p>
        : <JustGo draft={draft} depth={chosenDepth} lineup={lineupChoice} windows={windows} files={files} exclude={exclude} suggested={result?.estimate?.suggestedLeaveOut ?? []}
          instructions={result?.estimate?.agentInstructions?.paths ?? null} onChange={changeChoices} />}
    </Section> : <>

    {mode === "audit" ? <Section {...part("thorough")}>
      {scripted ? <div className="lineup-cards"><div className="lineup-card" data-chosen="true">
        <span className="lineup-card__head"><span className="lineup-card__name">Scripted detectors</span><span className="lineup-card__tag">no model calls</span></span>
        <span className="lineup-card__when">Fixed detectors stand in for the finders. Nothing is spent: the run shows the steps work, not what models find.</span>
        <span><button className="button" type="button" onClick={() => navigate({ page: "new-run", from: DEFAULT_START, graph: null }, { replace: true })}>Audit with Claude Code and Codex instead</button></span>
      </div></div>
        : <HowThorough draft={draft} setDraft={setDraft} lines={lines} offered={offered} antigravity={antigravityState(environment)} windows={windows} />}
      {lineupChoiceControl}
      <OpenValues open={open} />
      {scripted ? null : <details className="fold change-disclosure" open={open.length > 0}>
        <summary>Change models: each model's details, and which model does what</summary>
        <ChangeModels draft={draft} edit={edit} offered={offered} />
      </details>}
      {scripted ? null : <WhenRunOut draft={draft} setDraft={setDraft} offered={offered} />}
    </Section> : <Section {...part("what")}>
      {mode === "feature" ? <FeatureFields draft={draft} edit={edit} /> : <TestingFields draft={draft} edit={edit} />}
      {lineupChoiceControl}
      <OpenValues open={open} />
      <details className="fold change-disclosure" open>
        <summary>Models</summary>
        <ChangeModels draft={draft} edit={edit} offered={offered} />
      </details>
      <WhenRunOut draft={draft} setDraft={setDraft} offered={offered} />
    </Section>}

    {has("steps") ? <Section {...part("steps")}>
      <StepsList draft={draft} setDraft={setDraft} offered={offered} />
    </Section> : null}

    <Section {...part("read")}>
      {files === null && result?.folders !== undefined ? <OverLimit folders={result.folders.folders} complete={result.folders.complete} limit={Number(/REPOSITORY_FILE_LIMIT_EXCEEDED:(\d+)/u.exec(result.estimateError ?? "")?.[1] ?? 1_000)}
        exclude={exclude} onExclude={(next) => setDraft((current) => withExclude(current, next))} />
        : files === null ? <p className="note">{project === "" ? "Choose the project to see its folders, its tests and what each holds of the estimate." : result?.estimate == null ? "The folders show once the project is read." : `${counted(result.estimate.estimate.files, "file")} · ${result.estimate.estimate.lines.toLocaleString("en")} lines`}</p>
        : <WhatToRead files={files} complete={result?.estimate?.read?.complete === true} wholeProject={result?.estimate?.read?.complete === true && getIn(draft, ["scope", "kind"]) === "repository"} suggestions={result?.estimate?.suggestedLeaveOut ?? []} exclude={exclude} onExclude={(next) => setDraft((current) => withExclude(current, next))} onSuggestion={onSuggestion} onTestsChosen={() => { testsChosen.current = true; }} />}
      {mode === "testing" ? null : <AlsoRead kinds={alsoReadOf(draft)} onChange={(kind, on) => setDraft((current) => withAlsoRead(current, kind, on))} />}
      {mode !== "audit" || scripted ? null : <SendInstructions on={instructionsSent(draft)} found={result?.estimate?.agentInstructions?.paths ?? null} onChange={(on) => setDraft((current) => withInstructionsSent(current, on))} />}
    </Section>

    {has("plan-scope") ? <Section {...part("plan-scope")}>
      <PlanScope draft={draft} setDraft={setDraft} />
    </Section> : null}
    </>}

    <Section title="This computer" id="computer" aside={<>
      {environment?.checkedAt === undefined ? null : <span className="note">checked {new Date(environment.checkedAt).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}</span>}
      {visiblyBlocked ? null : <button className="button button--small" type="button" onClick={recheck}>Check again</button>}</>}>
      {justGo ? <details className="fold" open={environmentFailure !== null || missing.length > 0}>
        <summary>{environmentFailure !== null ? "CLI check failed · details" : environment === null ? "Checking CLIs on this computer…" : missing.length === 0 ? "CLIs signed in · details" : `${missingWords(missing)} · details`}</summary>
        <ThisComputer environment={environment} failure={environmentFailure} transports={transports} keyVariables={keyVariables} keyChecks={fresh ? result?.apiKeys ?? null : null} subscription={depthLineup} windows={windows} />
      </details>
        : <ThisComputer environment={environment} failure={environmentFailure} transports={transports} keyVariables={keyVariables} keyChecks={fresh ? result?.apiKeys ?? null : null} subscription={depthLineup} windows={windows} />}
    </Section>

    {justGo ? null : <details className="more" id="more">
      <summary>More options · {optionsSummary(draft)}</summary>
      <MoreOptions offered={offered} draft={draft} edit={edit} setDraft={setDraft} listing={listing.value} recommendedLimit={lines === null || auditors === null ? null : recommendedTokenLimit(lines, auditors)}
        onUseLimit={(value) => edit(TOKEN_LIMIT, value)} onImport={(file) => { void importFile(file); }} />
    </details>}

    <section aria-label="start" className="start-bar" id="start" tabIndex={-1}>
      <Readiness project={project} checking={checking || !fresh} error={checkError} result={fresh ? result : null} open={open} fillIn={mode === "audit" ? "thorough" : "what"} lines={read?.lines ?? null} missing={missing} />
      {dropped.length === 0 ? null : <div aria-label="dollar limits removed" className="state" data-state="attention" role="status">{dropped.map(({ alias, model, usd }) => <p key={alias}>
        The ${usd.toLocaleString("en")} limit on {model} ({alias}) was removed: a change took that model off its API key. If a model goes through an API key again, set its limit again under “when a model runs out”.</p>)}</div>}
      <div className="actions">
        {/* While visibly blocked, the primary action re-checks instead of pretending Start can run; Start still validates server-side. */}
        {visiblyBlocked ? <button className="button button--primary" disabled={busy !== null} type="button" onClick={recheck}>Check again</button>
          : <button className="button button--primary" disabled={busy !== null || project === "" || justGo && (chosenDepth === null || draft["auditDepth"] !== chosenDepth.depth)} type="button" onClick={() => { void start(); }}>{busy === "starting" ? "starting" : busy === "saving" && naming === null ? "saving" : START[mode]}</button>}
        {justGo ? <button className="button" disabled={busy !== null} type="button" onClick={() => setQuick(false)}>Change these choices</button>
        : naming === null ? <button className="button" disabled={busy !== null} type="button" onClick={() => setNaming(loaded.saved !== null ? loaded.name : `${project === "" ? "" : `${projectName(project)} · `}${String(draft["auditDepth"] ?? mode)}`)}>{loaded.saved !== null ? `Save changes to “${loaded.name}”` : "Save as a lineup"}</button>
          : <span className="save-as">
            <label className="field">lineup name<input aria-label="lineup name" value={naming} onChange={(event) => setNaming(event.target.value)} /></label>
            <button className="button" disabled={busy !== null || naming.trim() === ""} type="button" onClick={() => { void saveLineup(naming.trim()); }}>save</button>
            <button className="link-button" type="button" onClick={() => setNaming(null)}>cancel</button>
          </span>}
        <span className="note">Nothing runs until you press Start.</span>
      </div>
      {notice === null ? null : <p className="state" data-state="verified" role="status">{notice}</p>}
      {failure.length === 0 ? null : <div className="state" data-state="refuted" role="alert">{failure.map((line) => <p key={line}>{line}</p>)}</div>}
    </section>
    </>}
  </div>;
}

const RECENT_REPOSITORIES = "arbitra.recentRepositories";

/** The folders this browser started runs on, newest first; a convenience, so storage that fails is ignored. */
function recentRepositories(): readonly string[] {
  try { const value: unknown = JSON.parse(localStorage.getItem(RECENT_REPOSITORIES) ?? "[]"); return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : []; }
  catch { return []; }
}
function rememberRepository(path: string): void {
  if (path.trim() === "") return;
  try { localStorage.setItem(RECENT_REPOSITORIES, JSON.stringify([path, ...recentRepositories().filter((entry) => entry !== path)].slice(0, 8))); } catch { /* not kept */ }
}

/** A numbered section of the page: its title, and the shorter name the strip under the heading gives it. */
interface Part { readonly id: string; readonly title: string; readonly short: string }

/**
 * The numbered sections the page shows for a lineup, in order. A scripted Audit has no steps and no plan to scope; a
 * Feature or Testing run says what to plan or test where an Audit says how thorough, and has neither either.
 */
function partsOf(mode: Mode, scripted: boolean): readonly Part[] {
  const models = mode === "audit" && !scripted;
  const what = mode === "feature" ? "What to plan" : "What to test";
  return [
    { id: "project", title: "Project", short: "Project" },
    mode === "audit" ? { id: "thorough", title: "How thorough", short: "How thorough" } : { id: "what", title: what, short: what },
    ...models ? [{ id: "steps", title: "Steps", short: "Steps" }] : [],
    { id: "read", title: "What to read", short: "What to read" },
    ...models ? [{ id: "plan-scope", title: "What goes into the plan", short: "Plan" }] : [],
  ];
}

/**
 * Where each section is, in one line under the heading, then what the project reads once it is read. It scrolls with
 * the page: a strip held over the form would cover its controls.
 */
function SectionStrip({ parts, summary }: { readonly parts: readonly Part[]; readonly summary: string | null }): ReactElement {
  return <nav aria-label="sections" className="section-strip">
    <ol className="section-strip__list">
      {parts.map(({ id, short }, index) => <li key={id}><SectionLink to={id}>{`${index + 1} ${short}`}</SectionLink></li>)}
      <li><SectionLink to="computer">This computer</SectionLink></li>
      <li><SectionLink to="start">Start</SectionLink></li>
    </ol>
    {summary === null ? null : <p className="data section-strip__summary">{summary}</p>}
  </nav>;
}

/**
 * A jump to a section of this page, which takes the focus with it. The address keeps no fragment: the step in the
 * history a fragment adds would ask to discard an edited lineup.
 */
function SectionLink({ to, children }: { readonly to: string; readonly children: ReactNode }): ReactElement {
  return <a href={`#${to}`} onClick={(event) => {
    event.preventDefault();
    const target = document.getElementById(to);
    if (target === null) return;
    target.scrollIntoView({ block: "start" });
    target.focus({ preventScroll: true });
  }}>{children}</a>;
}

function Section({ number, title, id, aside, children }: { readonly number?: number; readonly title: string; readonly id: string; readonly aside?: ReactNode; readonly children: ReactNode }): ReactElement {
  const heading = <h2 className="panel-title" id={`${id}-title`}>{number === undefined ? title : `${number} · ${title}`}</h2>;
  return <section aria-labelledby={`${id}-title`} className="form-section" id={id} tabIndex={-1}>{aside === undefined ? heading : <div className="form-section__head">{heading}{aside}</div>}{children}</section>;
}

/** The project in one line once it is read: how much the run reads, or what stopped the reading, in words. */
function ProjectLine({ project, checking, error, result, read, sourceOnly, onLeaveOut, onPlainFolder }: { readonly project: string; readonly checking: boolean; readonly error: string | null; readonly result: PreflightResult | null; readonly read: ReturnType<typeof reading> | null; readonly sourceOnly: boolean; readonly onLeaveOut: (path: string) => void; readonly onPlainFolder: (on: boolean) => void }): ReactElement | null {
  if (project === "") return null;
  if (error !== null) return <Problem words={readFailure(error, project)} code={error} />;
  if (result === null) return <p className="note" role="status">{checking ? "reading the project…" : ""}</p>;
  if (result.estimateError !== null) {
    const large = tooLarge(result.estimateError);
    return <Problem words={readFailure(result.estimateError, project)} code={result.estimateError}>{large === null ? null : <button className="button button--small" type="button" onClick={() => onLeaveOut(large)}>Leave it out</button>}
      {unlisted(result.estimateError) === null ? null : <button className="button button--small" type="button" onClick={() => onPlainFolder(true)}>Read ignored files too</button>}</Problem>;
  }
  const estimate = result.estimate?.estimate;
  if (estimate === undefined) return <p className="note">{checking ? "reading the project…" : "Read once the lineup is valid."}</p>;
  const files = read?.files ?? estimate.files; const lines = read?.lines ?? estimate.lines;
  const line = <p className="data project-line" role="status">{counted(files, sourceOnly ? "source file" : "file")} · {lines.toLocaleString("en")} lines{read === null || read.testLines === 0 ? "" : `, ${read.testLines.toLocaleString("en")} of them tests`}{checking ? " · reading again…" : ""}</p>;
  if (result.estimate?.listing === "none") return <>{line}<p className="note">This folder is not a Git project, so no file is left out as ignored.</p></>;
  if (result.estimate?.listing !== "off") return line;
  return <>{line}<div className="state problem-line" data-state="attention"><p>Files that Git ignores are read too, because Git is not asked.</p><button className="button button--small" type="button" onClick={() => onPlainFolder(false)}>Leave ignored files out</button></div></>;
}

/** What the check found in words, with the recorded code one click down. */
function Problem({ words, code, tone = "refuted", children }: { readonly words: string; readonly code: string; readonly tone?: string; readonly children?: ReactNode }): ReactElement {
  return <div className="state problem-line" data-state={tone}><p>{words}</p>{children}<details><summary>recorded code</summary><code>{code}</code></details></div>;
}

/** The file a read refused for its size; New run leaves it out with one click. The code ends with its path, which may hold spaces. */
function tooLarge(code: string): string | null { return /REPOSITORY_FILE_TOO_LARGE:(.+)$/su.exec(code)?.[1] ?? null; }

/** The project whose files Git could not list, "." for the whole one, and what Git said. */
function unlisted(code: string): { readonly folder: string; readonly reason: string } | null {
  const match = /REPOSITORY_GIT_LISTING_FAILED:(.+?): .*?so nothing was read: (.*)$/su.exec(code);
  return match === null ? null : { folder: match[1] ?? ".", reason: match[2] ?? "" };
}

/** Why the project could not be read, and what to do: the snapshot's refusals in words. */
export function readFailure(code: string, project: string): string {
  const files = /REPOSITORY_FILE_LIMIT_EXCEEDED:(\d+)/u.exec(code);
  if (files !== null) return `The project has more than ${Number(files[1]).toLocaleString("en")} source files, more than one run reads. Leave out folders under What to read, or read some folders only under More options.`;
  const large = tooLarge(code);
  if (large !== null) return `${large} is larger than 512 KB, more than a run reads in one file.`;
  const git = unlisted(code);
  if (git !== null) return `Git could not say which files ${git.folder === "." ? "this project" : git.folder} ignores, so nothing was read. ${/not found on this computer/u.test(git.reason) ? "Install Git" : "Repair the project in Git"}${git.folder === "." ? "" : ", or leave that folder out"}, then check again. Reading ignored files too can send private or generated files to the models.`;
  if (/REPOSITORY_NOT_FOUND/u.test(code)) return `There is no folder at ${project}.`;
  if (/REPOSITORY_NOT_DIRECTORY/u.test(code)) return `${project} is a file, not a folder.`;
  if (/SCOPE_EXCLUSION_COVERS_REPOSITORY/u.test(code)) return "The leave-outs cover the whole project, so there is nothing to read.";
  const outside = /SCOPE_EXCLUSION_NOT_IN_REPOSITORY:(.*)$/su.exec(code);
  if (outside !== null) return `The leave-out "${outside[1] ?? ""}" is not a path inside the project. Write it from the project's folder, such as docs or src/generated, under More options.`;
  if (/MODULE_SCOPE_EMPTY|MODULE_SCOPE_REQUIRED/u.test(code)) return "The folders to read hold no source file a run reads. Name others under More options.";
  if (/DIFF_REVISIONS_REQUIRED|INVALID_DIFF/u.test(code)) return "The diff needs a base and a head revision, under More options.";
  return "The project could not be read.";
}

/** The values a template leaves to fill in, by path: the check refuses a placeholder model. */
function OpenValues({ open }: { readonly open: readonly string[] }): ReactElement | null {
  if (open.length === 0) return null;
  return <div className="state" data-state="attention"><p>{open.length === 1 ? "1 value still needs filling in:" : `${open.length} values still need filling in:`}</p>
    <ul aria-label="placeholders to fill in" className="plain-list">{open.map((path) => <li key={path}><code>{path}</code></li>)}</ul></div>;
}

/** The CLIs a lineup needs that this computer lacks, as one clause: "Claude Code and Codex CLI are not installed". */
function missingWords(missing: readonly { readonly name: string; readonly state: string }[]): string {
  const byState = new Map<string, string[]>();
  for (const { name, state } of missing) byState.set(state, [...(byState.get(state) ?? []), name]);
  return [...byState].map(([state, names]) => `${names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`} ${names.length === 1 ? "is" : "are"} ${state}`).join("; ");
}

/**
 * Whether the run can start, said once beside Start in one line: what is missing, with a link up to where it shows
 * (`fillIn` is the section that lists the values still to fill in). This computer's problems are not repeated; the
 * lineup's own are listed one line each; every recorded code, and the notes the check adds, are one click down.
 */
function Readiness({ project, checking, error, result, open, fillIn, lines, missing }: { readonly project: string; readonly checking: boolean; readonly error: string | null; readonly result: PreflightResult | null; readonly open: readonly string[]; readonly fillIn: string; readonly lines: number | null; readonly missing: readonly { readonly name: string; readonly state: string }[] }): ReactElement {
  const unread = <>Not ready: <SectionLink to="project">the project could not be read</SectionLink> (above).</>;
  if (project === "") return <p className="note">Choose the project first.</p>;
  if (error !== null) return <p className="state" data-state="refuted">{unread}</p>;
  if (result === null) return <p className="note" role="status">{checking ? "checking…" : ""}</p>;
  const errors = result.diagnostics.filter(({ severity }) => severity === "error");
  const warnings = result.diagnostics.filter(({ severity }) => severity === "warning");
  const computer = errors.filter(({ scope, code }) => scope === "environment" && code.startsWith("SUBSCRIPTION_CLI_"));
  const others = errors.filter((item) => !computer.includes(item));
  const ready = result.ready && open.length === 0 && lines !== 0;
  const headline: ReactNode = ready ? "Ready to start." : result.estimateError !== null ? unread
    : lines === 0 ? <>Not ready: <SectionLink to="read">everything is left out</SectionLink>.</>
    : computer.length > 0 ? <>Not ready: {missing.length === 0 ? `${counted(computer.length, "problem")} with the CLIs on this computer` : missingWords(missing)}; see <SectionLink to="computer">This computer</SectionLink> above.</>
    : !result.valid ? `Not ready: ${counted(errors.length, "problem")} in the lineup.`
    : errors.length > 0 ? <>Not ready: <SectionLink to="computer">{counted(errors.length, "problem")} on this computer</SectionLink>.</>
    : <>Not ready: <SectionLink to={fillIn}>{counted(open.length, "value")} still to fill in</SectionLink>.</>;
  return <div aria-label="check result" className="readiness" role="region">
    <p className="state" data-state={ready ? "verified" : "refuted"}>{headline}{result.modelBacked === false ? " It calls no model: scripted detectors." : ""}</p>
    {others.length === 0 ? null : <ul aria-label="problems" className="plain-list diagnostics">{others.map((item, index) => <li className="diagnostic__words" key={`${item.code}-${index}`}>{item.message}</li>)}</ul>}
    {errors.length + warnings.length === 0 ? null : <details className="fold"><summary>{warnings.length === 0 ? "recorded codes" : `recorded codes, and ${counted(warnings.length, "note")} from the check`}</summary>
      <ul className="plain-list diagnostics">{[...errors, ...warnings].map((item, index) => <li key={`${item.code}-${item.path}-${index}`}><code>{item.code}</code> · {item.scope === "environment" ? "this computer" : <code>{item.path}</code>}
        {item.severity === "warning" ? <span className="diagnostic__words"> {item.message}</span> : null}</li>)}</ul>
    </details>}
  </div>;
}

/** Another lineup: a saved one, the settings of a run, or a template for another way to run. */
function LineupChoice({ startKey, graph, loaded, configurations, onChoose }: { readonly startKey: string; readonly graph: string | null; readonly loaded: Loaded | null; readonly configurations: readonly { readonly id: string; readonly name: string }[]; readonly onChoose: (key: string) => void }): ReactElement {
  const cards = CARD_LINEUPS.has(startKey);
  const template = TEMPLATES.find(({ id }) => startKey === `template:${id}`);
  const selectedLabel = startKey === "graph" ? `the saved graph ${graph ?? ""}`
    : startKey.startsWith("run:") ? `the settings of run ${startKey.slice(4)}`
    : cards ? "Claude Code and Codex, at the depth chosen above"
    : configurations.find(({ id }) => `config:${id}` === startKey)?.name ?? template?.label ?? startKey;
  return <div className="lineup-choice">
    <label className="field">lineup
      <span className="lineup-choice__control">
        <select aria-label="lineup" title={selectedLabel} value={cards ? "template:subscription-audit" : startKey} onChange={(event) => onChoose(event.target.value)}>
          {startKey === "graph" ? <option value="graph">the saved graph {graph}</option> : null}
          {startKey.startsWith("run:") ? <option value={startKey}>the settings of run {startKey.slice(4)}</option> : null}
          <option value="template:subscription-audit">Claude Code and Codex, at the depth chosen above</option>
          {configurations.length === 0 ? null : <optgroup label="saved lineups">{configurations.map(({ id, name }) => <option key={id} value={`config:${id}`}>{name}</option>)}</optgroup>}
          <optgroup label="other lineups">{TEMPLATES.filter(({ id }) => !CARD_LINEUPS.has(`template:${id}`)).map(({ id, label }) => <option key={id} value={`template:${id}`}>{label}</option>)}</optgroup>
        </select>
      </span>
    </label>
    {cards ? null : <p className="field__hint">{template?.description ?? (loaded === null ? null : startKey.startsWith("config:") ? `The saved lineup “${loaded.name}”.` : `Starting from ${loaded.source}.`)}</p>}
  </div>;
}

/** Load a lineup named by the address: a template, a saved lineup, a past run or a saved graph. */
async function startingPoint(from: string | null, graph: string | null, apis: ReturnType<typeof useApis>): Promise<Loaded> {
  if (from?.startsWith("config:") === true) {
    const stored = await apis.configurations.load<Draft>(from.slice("config:".length));
    return { draft: stored.config, name: stored.name, saved: { id: stored.id, draft: stored.config }, source: `saved lineup ${stored.name}` };
  }
  if (from?.startsWith("run:") === true) {
    const runId = from.slice("run:".length);
    const overview = await apis.runs.overview(runId);
    // A scripted Audit stores no configuration; its preset, scope and review settings are enough to repeat it.
    const draft = overview.configuration ?? { ...SCRIPTED_AUDIT, scope: overview.scope, consensusPolicy: overview.consensusPolicy, maxConsensusRounds: overview.maximumRounds,
      workflow: overview.workflowGraph === null ? { preset: overview.workflowId ?? "audit-three-finders" } : { graph: overview.workflowGraph, ...(overview.checkpointMode === null ? {} : { checkpoints: { mode: overview.checkpointMode } }) } };
    // A rerun reads the project its run read.
    return { draft, name: `rerun of ${runId.slice(0, 12)}`, saved: null, source: `the settings run ${runId} was created with`, ...(overview.repository === null ? {} : { repository: overview.repository }) };
  }
  if (from === null && graph !== null) {
    const [id, version] = graph.split("@");
    if (id === undefined || version === undefined || id === "" || version === "") throw new Error(`GRAPH_REFERENCE_INVALID:${graph}`);
    const draft = withGraph(setIn(SCRIPTED_AUDIT, ["workflow", "checkpoints"], { mode: "interactive" }), { id, version });
    return { draft, name: suggestedName("graph", draft), saved: null, source: `the saved graph ${id} @ ${version}` };
  }
  const template = TEMPLATES.find(({ id }) => `template:${id}` === (from ?? DEFAULT_START)) ?? TEMPLATES[0];
  if (template === undefined) throw new Error("NO_TEMPLATES");
  return { draft: template.config, name: suggestedName(template.id, template.config), saved: null, source: template.label };
}

function message(cause: unknown): string { return cause instanceof Error ? cause.message : String(cause); }
