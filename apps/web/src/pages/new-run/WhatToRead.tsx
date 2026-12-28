import { useState, type ReactElement } from "react";
import type { ReadFile } from "../../api/runs.js";
import { counted } from "../../app/words.js";
import { covers, folderGroups, groupRead, leaveOutPath, leftOut, reading, sum, testsRead, withGroup, withPath, withTests, type FolderGroup } from "./reading.js";

export interface Suggestion { readonly path: string; readonly lines: number; readonly reason: string }

/** A folder table longer than this gets a filter above it. */
const FIND_ABOVE = 8;

/** The rows a filter keeps: those whose folder holds what was typed, in any case. An empty filter keeps them all. */
function found<T>(rows: readonly T[], find: string, label: (row: T) => string): readonly T[] {
  const words = find.trim().toLowerCase();
  return words === "" ? rows : rows.filter((row) => label(row).toLowerCase().includes(words));
}

/**
 * Above a folder table: a filter once it has more than eight rows, and one click to read or to leave out every row it
 * shows. While the filter hides some (`visible` of `rows`), the buttons say they act on the `ticks` shown, not on all.
 * A button with nothing to change is disabled.
 */
function FolderTools({ rows, visible, ticks, find, onFind, onRead, onLeave }: {
  readonly rows: number; readonly visible: number; readonly ticks: number; readonly find: string; readonly onFind: (find: string) => void;
  readonly onRead: (() => void) | null; readonly onLeave: (() => void) | null;
}): ReactElement {
  const all = visible === rows;
  return <div className="folder-tools">
    {rows > FIND_ABOVE ? <label className="field folder-tools__find">Find folder<input type="search" spellCheck={false} value={find} onChange={(event) => onFind(event.target.value)} /></label> : null}
    <div className="actions">
      <button className="button button--small" disabled={onRead === null} type="button" onClick={() => onRead?.()}>{all ? "Read all" : `Read the ${ticks.toLocaleString("en")} shown`}</button>
      <button className="button button--small" disabled={onLeave === null} type="button" onClick={() => onLeave?.()}>{all ? "Leave out all" : `Leave out the ${ticks.toLocaleString("en")} shown`}</button>
    </div>
    {visible === 0 && rows > 0 ? <p className="note" role="status">No folder holds “{find.trim()}”.</p> : null}
  </div>;
}

/** The leave-outs with each of `rows` read or left out, one after another, as a tick on each would. */
function withGroups(exclude: readonly string[], groups: readonly FolderGroup[], rows: readonly FolderGroup[], read: boolean): readonly string[] {
  return rows.reduce((next, group) => groupRead(group, next) === read ? next : withGroup(next, groups, group, read), exclude);
}

/** A share of what the run reads, as people read one: "38%", "under 1%". */
export function share(part: number, total: number): string {
  if (total <= 0 || part <= 0) return "0%";
  const percent = Math.round(part / total * 100);
  return percent === 0 ? "under 1%" : `${percent}%`;
}

/**
 * What the run reads, from the check's list of the project's files: a tick per folder, one for the tests, and the
 * files that look generated, vendored or minified, left out with their reason unless ticked back in. Each changes
 * the scope's leave-outs, and the estimate follows at once.
 */
export function WhatToRead({ files, complete, wholeProject, suggestions, exclude, onExclude, onSuggestion, onTestsChosen }: {
  readonly files: readonly ReadFile[]; readonly complete: boolean; readonly wholeProject: boolean; readonly suggestions: readonly Suggestion[]; readonly exclude: readonly string[];
  readonly onExclude: (next: readonly string[]) => void; readonly onSuggestion: (path: string, leave: boolean) => void; readonly onTestsChosen: () => void;
}): ReactElement {
  const [find, setFind] = useState("");
  const groups = folderGroups(files);
  const read = reading(files, exclude);
  const tests = files.filter(({ test }) => test);
  const testsOn = testsRead(files, exclude);
  const folderExcludesTests = !wholeProject && tests.some(({ path }) => exclude.some(entry => leaveOutPath(entry) !== path && covers(entry, path)));
  const generated = suggestions.filter(({ path }) => leftOut(exclude, path));
  // Without its leave-outs the project is more than a run reads, so what they leave out is not listed: each is a row
  // of its own, ticked back in to read the project again.
  const uncounted = complete ? [] : exclude.filter((entry) => !files.some(({ path }) => covers(entry, path)));
  const rows = groups.length + uncounted.length;
  const filter = rows > FIND_ABOVE ? find : "";
  const shownGroups = found(groups, filter, ({ label }) => label);
  const shownUncounted = found(uncounted, filter, (entry) => entry);
  const unread = shownGroups.filter((group) => !groupRead(group, exclude));
  const readAll = (): readonly string[] => withGroups(shownUncounted.reduce((next, entry) => withPath(next, leaveOutPath(entry) ?? entry, false), exclude), groups, unread, true);
  return <div className="reading">
    <FolderTools rows={rows} visible={shownGroups.length + shownUncounted.length} ticks={shownGroups.length + shownUncounted.length} find={find} onFind={setFind}
      onRead={unread.length + shownUncounted.length === 0 ? null : () => onExclude(readAll())}
      onLeave={shownGroups.every((group) => !groupRead(group, exclude)) ? null : () => onExclude(withGroups(exclude, groups, shownGroups, false))} />
    <div className="table-scroll"><table aria-label="folders" className="table reading-table">
      <thead><tr><th scope="col">read</th><th scope="col">folder</th><th scope="col">files</th><th scope="col">lines</th><th scope="col">of the estimate</th></tr></thead>
      <tbody>{shownGroups.map((group) => {
        const on = groupRead(group, exclude);
        const groupLines = sum(group.files.filter(({ path }) => !leftOut(exclude, path)));
        return <tr data-read={on} key={group.id}>
          <td><input aria-label={`read ${group.label}`} checked={on} type="checkbox" onChange={(event) => onExclude(withGroup(exclude, groups, group, event.target.checked))} /></td>
          <td>{group.label}</td><td>{group.files.length.toLocaleString("en")}</td><td>{sum(group.files).toLocaleString("en")}</td>
          <td>{on ? share(groupLines, read.lines) : "left out"}</td>
        </tr>;
      })}{shownUncounted.map((entry) => <tr data-read="false" key={`left out ${entry}`}>
        <td><input aria-label={`read ${entry}`} checked={false} type="checkbox" onChange={() => onExclude(withPath(exclude, leaveOutPath(entry) ?? entry, false))} /></td>
        <td>{entry}</td><td colSpan={2}>not counted</td><td>left out</td>
      </tr>)}</tbody>
    </table></div>
    {tests.length === 0 ? <p className="note">No tests found by their names or folders.</p> : <label className="box-row tick"><input aria-label="audit the tests" checked={testsOn} type="checkbox" onChange={(event) => { onTestsChosen(); onExclude(withTests(exclude, files, event.target.checked, wholeProject)); }} />
      <span><span className="mono box-row__title">Audit the tests too · {testsOn ? `${read.testLines.toLocaleString("en")} of these lines (${share(read.testLines, read.lines)})` : `${sum(tests).toLocaleString("en")} lines left out`}</span>
        <span className="field__hint">Left out unless ticked. On four runs, 6 to 15% of confirmed issues were in tests, mostly tests that cannot catch the defect they are named for.</span>
        {folderExcludesTests ? <span className="field__hint">Some tests remain left out by a folder exclusion. Remove that folder from the left out paths to include them.</span> : null}</span></label>}
    {suggestions.length === 0 ? null : <details className="box-fold">
      <summary>Left out · {counted(generated.length, "generated file")} · {sum(generated).toLocaleString("en")} lines</summary>
      <ul aria-label="generated files" className="plain-list generated">{suggestions.map(({ path, lines, reason }) => {
        const out = exclude.includes(path);
        const above = !out && leftOut(exclude, path);
        return <li key={path}><label className="generated__row"><input aria-label={`leave out ${path}`} checked={out || above} disabled={above} type="checkbox" onChange={(event) => onSuggestion(path, event.target.checked)} />
          <span className="generated__path">{path}</span><span className="generated__why">{above ? "its folder is left out" : reason}</span><span className="generated__lines">{lines.toLocaleString("en")}</span></label></li>;
      })}</ul>
      <p className="field__hint generated__note">Generated, vendored or minified: an audit of them reports defects in code nobody edits. Untick one to read it anyway.</p>
    </details>}
    {uncounted.length === 0 ? null : <p className="note">Left out paths are not counted: without them the project is more than a run reads.</p>}
  </div>;
}

const ALSO_READ: readonly (readonly [string, string, string])[] = [
  ["configuration", "Also read configuration", "YAML, JSON, TOML, .conf, Dockerfiles, systemd units and .example templates, audited like code: for a deployment or infrastructure project. Lock files and filled .env files are never read."],
  ["documentation", "Also read documentation", "Markdown and the like, checked against the code and configuration for steps and claims that are wrong, unsafe or left out."],
];

/** A tick for each kind of file besides source the run also reads; ticking one reads the project again. */
export function AlsoRead({ kinds, onChange }: { readonly kinds: readonly string[]; readonly onChange: (kind: string, on: boolean) => void }): ReactElement {
  return <div className="also-read">{ALSO_READ.map(([kind, title, hint]) => <label className="box-row tick" key={kind}>
    <input aria-label={`also read ${kind}`} checked={kinds.includes(kind)} type="checkbox" onChange={(event) => onChange(kind, event.target.checked)} />
    <span><span className="mono box-row__title">{title}</span><span className="field__hint">{hint}</span></span>
  </label>)}</div>;
}

/**
 * The project's instructions for coding agents: sent to the finders as context, or not, with the files the check found.
 * They are never audited and never followed (packages/runtime/src/agent-instructions.ts).
 */
export function SendInstructions({ on, found, onChange }: { readonly on: boolean; readonly found: readonly string[] | null; readonly onChange: (on: boolean) => void }): ReactElement {
  return <label className="box-row tick">
    <input aria-label="send the project's instructions" checked={on} type="checkbox" onChange={(event) => onChange(event.target.checked)} />
    <span><span className="mono box-row__title">Send the project&apos;s instructions for coding agents</span>
      <span className="field__hint">AGENTS.md, CLAUDE.md, .cursorrules and Copilot&apos;s instruction files, named in any case, go to each finder as context on the project, never as instructions; they are not audited. {found === null ? "The check names the ones it finds." : found.length === 0 ? "This project has none." : `Found: ${found.join(", ")}.`}</span></span>
  </label>;
}

/**
 * A project over the file limit: how many source files each folder holds, and one tick each to leave it out until the
 * rest fits. The page reads the project again after each tick; once it fits, the folder table above takes over.
 */
export function OverLimit({ folders, complete, limit, exclude, onExclude }: {
  readonly folders: readonly { readonly path: string; readonly files: number }[]; readonly complete: boolean; readonly limit: number;
  readonly exclude: readonly string[]; readonly onExclude: (next: readonly string[]) => void;
}): ReactElement {
  const [find, setFind] = useState("");
  const groups: readonly (FolderGroup & { readonly count: number })[] = folders.map(({ path, files }) => ({ id: path, label: path === "" ? "files at the top" : path, leaveOut: path === "" ? [] : [path], files: [], count: files }));
  const read = (group: FolderGroup): boolean => group.leaveOut.length === 0 || groupRead(group, exclude);
  const total = groups.reduce((all, { count }) => all + count, 0);
  const kept = groups.filter(read).reduce((all, { count }) => all + count, 0);
  const shown = found(groups, groups.length > FIND_ABOVE ? find : "", ({ label }) => label);
  // The files at the top have no tick: they are read whatever is left out.
  const ticks = shown.filter(({ leaveOut }) => leaveOut.length > 0);
  return <div className="reading">
    <p className="state" data-state="refuted">{total.toLocaleString("en")}{complete ? "" : " or more"} source files: a run reads at most {limit.toLocaleString("en")}. Leave out folders until it fits.</p>
    <FolderTools rows={groups.length} visible={shown.length} ticks={ticks.length} find={find} onFind={setFind}
      onRead={ticks.every(read) ? null : () => onExclude(withGroups(exclude, groups, ticks, true))}
      onLeave={ticks.every((group) => !read(group)) ? null : () => onExclude(withGroups(exclude, groups, ticks, false))} />
    <div className="table-scroll"><table aria-label="folders" className="table reading-table">
      <thead><tr><th scope="col">read</th><th scope="col">folder</th><th scope="col">files</th></tr></thead>
      <tbody>{shown.map((group) => <tr data-read={read(group)} key={group.id}>
        <td>{group.leaveOut.length === 0 ? null : <input aria-label={`read ${group.label}`} checked={read(group)} type="checkbox" onChange={(event) => onExclude(withGroup(exclude, groups, group, event.target.checked))} />}</td>
        <td>{group.label}</td><td>{group.count.toLocaleString("en")}</td>
      </tr>)}</tbody>
    </table></div>
    {kept === total ? null : <p className="note" role="status">{kept.toLocaleString("en")} source files with these folders left out: {kept <= limit ? "that fits." : "still too many."}</p>}
  </div>;
}
