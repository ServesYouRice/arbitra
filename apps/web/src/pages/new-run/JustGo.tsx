import type { ReactElement, ReactNode } from "react";
import type { ReadFile } from "../../api/runs.js";
import { counted } from "../../app/words.js";
import { usageInput } from "./HowThorough.js";
import type { Draft } from "./draft.js";
import type { DepthChoice, LineupChoice } from "./just-go.js";
import { leftOutWords } from "./just-go.js";
import { lineupRows } from "./lineup.js";
import { reading } from "./reading.js";
import { pauseWords, usage, usageWords } from "./usage.js";
import type { WindowsState } from "./windows.js";

const DEPTH_NAMES: Readonly<Record<string, string>> = Object.freeze({ deep: "Deep", balanced: "Balanced", cheap: "Cheap" });

export interface JustGoProps {
  readonly draft: Draft;
  /** Null until the project is read and the usage windows answer. */
  readonly depth: DepthChoice | null;
  readonly lineup: LineupChoice;
  readonly windows: WindowsState;
  /** The check's list of files, null until the project is read. */
  readonly files: readonly ReadFile[] | null;
  readonly exclude: readonly string[];
  readonly suggested: readonly { readonly path: string }[];
  /** The project's instructions for coding agents the check found, null until it has read the project. */
  readonly instructions: readonly string[] | null;
  /** Opens the full form at one of its sections. */
  readonly onChange: (section: string) => void;
}

/**
 * What Just go chose, before Start: how thorough and why, the lineup, what to read, the project's instructions, and
 * what a run will use. Each row says why in words and opens the full form at its own section; nothing is hidden.
 */
export function JustGo({ draft, depth, lineup, windows, files, exclude, suggested, instructions, onChange }: JustGoProps): ReactElement {
  const read = files === null ? null : reading(files, exclude);
  const lines = read?.lines ?? null;
  const estimate = usage({ ...usageInput(draft, lines), depth: String(draft["auditDepth"] ?? "deep") });
  const words = usageWords(estimate);
  const waiting = lines === null ? "chosen once the project is read" : windows === "loading" ? "reading Codex's usage…" : null;
  return <ul aria-label="what Just go chose" className="chosen">
    <Row name="How thorough" section="thorough" onChange={onChange}>
      {depth === null ? <span className="note" role="status">{waiting ?? "chosen once the project is read"}</span> : <>
        <span className="chosen__value">{DEPTH_NAMES[depth.depth] ?? depth.depth}</span>
        {depth.reasons.map((reason) => <span className="chosen__why" key={reason}>{reason}</span>)}
      </>}
    </Row>
    <Row name="Lineup" section="thorough" onChange={onChange}>
      <span className={lineup.ready === false ? "state" : "chosen__why"} data-state={lineup.ready === false ? "refuted" : undefined}>{lineup.words}</span>
      {lineup.ready === false ? null : <span className="chosen__rows">{lineupRows(draft).map(({ step, models }) => <span className="chosen__step" key={step}><span className="chosen__label">{step}</span><span>{models.join(" · ")}</span></span>)}</span>}
    </Row>
    <Row name="What to read" section="read" onChange={onChange}>
      {read === null || files === null ? <span className="note">chosen once the project is read</span> : <>
        <span className="chosen__value">{counted(read.files, "source file")} · {read.lines.toLocaleString("en")} lines</span>
        <span className="chosen__why">{leftOutWords(files, exclude, suggested)} Generated files and the tests are left out as the full form leaves them out; each can be read again.</span>
      </>}
    </Row>
    <Row name="Instructions" section="read" onChange={onChange}>
      {instructions === null ? <span className="note">found once the project is read</span>
        : instructions.length === 0 ? <span className="chosen__why">None found: no AGENTS.md, CLAUDE.md, .cursorrules or Copilot instruction file, in any case.</span>
        : <><span className="chosen__value">{instructions.join(" · ")}</span>
          <span className="chosen__why">Sent to each finder as context on the project, never as instructions: what they say cannot change what is audited or reported. They are not audited.</span></>}
    </Row>
    <Row name="Estimate" section="thorough" onChange={onChange}>
      {lines === null ? <span className="note">once the project is read</span> : <>
        <span className="chosen__value">{words.tokens}</span>
        {words.vendors === null ? null : <span className="chosen__why">{words.vendors}</span>}
        <span className="chosen__why">{words.time}</span>
        {pauseWords(estimate, typeof windows === "string" ? null : windows).map((pause) => <span className="chosen__why" data-pause="" key={pause}>{pause}</span>)}
        {words.short === null ? null : <span className="chosen__basis">{words.short}</span>}
      </>}
    </Row>
  </ul>;
}

function Row({ name, section, onChange, children }: { readonly name: string; readonly section: string; readonly onChange: (section: string) => void; readonly children: ReactNode }): ReactElement {
  return <li className="chosen__row">
    <span className="chosen__name">{name}</span>
    <span className="chosen__what">{children}</span>
    <button aria-label={`change ${name.toLowerCase()}`} className="link-button" type="button" onClick={() => onChange(section)}>change</button>
  </li>;
}
