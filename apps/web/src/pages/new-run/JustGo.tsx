import type { ReactElement, ReactNode } from "react";
import type { ReadFile } from "../../api/runs.js";
import { tokens as limitWords } from "../../app/token-limit.js";
import { counted } from "../../app/words.js";
import { changedDepth, usageInput } from "./HowThorough.js";
import { isDepthLineup } from "./depth.js";
import { getIn, type Draft } from "./draft.js";
import type { DepthChoice, LineupChoice } from "./just-go.js";
import { leftOutWords } from "./just-go.js";
import { lineupRows } from "./lineup.js";
import { reading } from "./reading.js";
import { routeOf } from "./routes.js";
import { pauseWords, usage, usageWords, windowSources } from "./usage.js";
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
 * What Just go chose, before Start: scope and omissions, context files, vendors and payment route, depth and estimate.
 * Keeps the first screen scannable by folding assumptions and per-step breakdowns one click down.
 */
export function JustGo({ draft, depth, lineup, windows, files, exclude, suggested, instructions, onChange }: JustGoProps): ReactElement {
  const read = files === null ? null : reading(files, exclude);
  const lines = read?.lines ?? null;
  const estimate = lines === null || depth === null ? null : usage({
    ...usageInput(draft, lines), depth: isDepthLineup(draft) && !changedDepth(draft) ? depth.depth : "unmeasured",
  });
  const words = estimate === null ? null : usageWords(estimate);
  const waiting = lines === null ? "chosen once the project is read" : windows === "loading" ? "reading Codex's usage…" : null;
  const route = routeOf(draft);
  const tokenLimit = getIn(draft, ["workflow", "modelExecution", "maximumTokens"]);
  const fallbacks = getIn(draft, ["workflow", "modelExecution", "fallbacks"]);
  const hasFallback = typeof fallbacks === "object" && fallbacks !== null && Object.keys(fallbacks).length > 0;
  const payment = [
    route === "api" ? "API keys" : hasFallback ? "Subscriptions with fallback" : "Subscriptions only · no paid fallback",
    ...(typeof tokenLimit === "number" ? [`stop at ${limitWords(tokenLimit)} tokens`] : []),
  ].join(" · ");
  const codex = typeof windows === "string" ? null : windows.codex;
  const allowance = windows === "loading" ? "reading usage…"
    : codex?.state !== "read" ? "remaining allowance unknown"
    : codex.week !== null && codex.week.usedPercent >= 100 ? "Codex weekly allowance used up"
    : codex.fiveHour === null ? "Codex gave no five-hour reading"
    : `Codex 5-hour window ${Math.round(codex.fiveHour.usedPercent)}% used`;
  const pauses = estimate === null ? [] : pauseWords(estimate, typeof windows === "string" ? null : windows);
  return <ul aria-label="what Just go chose" className="chosen">
    <Row name="What to read" section="read" onChange={onChange}>
      {read === null || files === null ? <span className="note">chosen once the project is read</span> : <>
        <span className="chosen__value">{counted(read.files, "source file")} · {read.lines.toLocaleString("en")} lines</span>
        <span className="chosen__why">{leftOutWords(files, exclude, suggested)}</span>
      </>}
    </Row>
    <Row name="Instructions" section="read" onChange={onChange}>
      {instructions === null ? <span className="note">found once the project is read</span>
        : instructions.length === 0 ? <span className="chosen__why">None found.</span>
        : <><span className="chosen__value">{instructions.join(" · ")}</span>
          <span className="chosen__why">Sent to finders as context, never as instructions; not audited.</span></>}
    </Row>
    <Row name="Lineup" section="thorough" onChange={onChange}>
      <span className={lineup.ready === false ? "state" : "chosen__value"} data-state={lineup.ready === false ? "refuted" : undefined}>{lineup.ready === false ? lineup.words : payment}</span>
      {lineup.ready === false ? null : <details className="fold">
        <summary>Models by step · {route === "api" ? "API keys" : "Claude Code and Codex"}</summary>
        <span className="chosen__why">{lineup.words}</span>
        <span className="chosen__rows">{lineupRows(draft).map(({ step, models }) => <span className="chosen__step" key={step}><span className="chosen__label">{step}</span><span>{models.join(" · ")}</span></span>)}</span>
      </details>}
    </Row>
    <Row name="How thorough" section="thorough" onChange={onChange}>
      {depth === null ? <span className="note" role="status">{waiting ?? "chosen once the project is read"}</span> : <>
        <span className="chosen__value">{DEPTH_NAMES[depth.depth] ?? depth.depth} · {allowance}</span>
        <details className="fold">
          <summary>Why {DEPTH_NAMES[depth.depth] ?? depth.depth}</summary>
          {depth.reasons.map((reason) => <span className="chosen__why" key={reason}>{reason}</span>)}
        </details>
      </>}
    </Row>
    <Row name="Estimate" section="thorough" onChange={onChange}>
      {estimate === null || words === null ? <span className="note">{waiting ?? "waiting for the depth"}</span> : <>
        <span className="chosen__value">{words.tokens}{estimate.minutes === null ? "" : ` · ${words.time}`}</span>
        {pauses.map((pause) => <span className="chosen__why" data-pause="" key={pause}>{pause}</span>)}
        <details className="fold">
          <summary>How we estimated this</summary>
          {words.vendors === null ? null : <span className="chosen__why">{words.vendors}</span>}
          {estimate.minutes === null ? <span className="chosen__why">{words.time}</span> : null}
          {words.short === null ? null : <span className="chosen__basis">{words.short}</span>}
          {words.basis === null ? null : <span className="chosen__why">{words.basis}</span>}
          <ul className="plain-list note">{windowSources().map((source) => <li key={source}>{source}</li>)}</ul>
        </details>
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
