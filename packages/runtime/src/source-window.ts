import { fileDefinitions } from "@arbitra/tools/repo/symbol-index.js";
import { numberedLines, type SourceRange } from "./model-context.js";

/** Whether a run's questions may carry windows: unless it says `verification.sourceWindow: "off"` (the default since
 * December 26, 2026: over 42 questions asked again, windows lost no confirmed issue and saved 21 to 25%). */
export function windowsOn(verification: Readonly<Record<string, unknown>>): boolean {
  return verification["sourceWindow"] !== "off";
}

/** A cited file larger than this may go to a verification question as a window (`verification.sourceWindow`).
 * Measured on two finished runs (December 11, 2026; 691 and 305 questions): the files a question cites came to 38 KB
 * and 36 KB of its first call, and each was sent 3.8 and 3.3 times. */
export const WINDOW_FILE_BYTES = 16_384;
/** Lines kept either side of every cited span: the first margin of an excerpt (model-context.ts), so a window never
 * holds less than the excerpt a file too large for its call gets. */
export const WINDOW_MARGIN_LINES = 20;
/** Lines kept above an enclosing definition: its decorators, attributes or the end of its comment. */
const ABOVE_DEFINITION_LINES = 3;
/** How far down a file its header (imports, includes, the package line) is looked for. */
const HEADER_LINES = 120;
/** A window is sent only when it is at most this share of its file; a smaller saving is not worth a file with holes. */
const MAXIMUM_SHARE = 0.75;
/** The most definitions an outline lists; past that the longest are kept. */
const OUTLINE_ENTRIES = 150;

const IMPORT = /^\s*(?:import\b|from\s+\S+\s+import\b|export\s+(?:\*|\{[^}]*\}|type\s+\{[^}]*\})\s+from\b|(?:const|let|var)\s+[^=]+=\s*(?:await\s+)?(?:require|import)\(|require\b|require_relative\b|use\s|using\s|#include\b|#import\b|package\s|alias\s|@import\b|extern\s+crate\b|namespace\s|library\s|part\s)/u;

/** The last line of a file's header: the last import-like line near its top, with the lines that close it. */
function headerEnd(lines: readonly string[]): number {
  let last = 0;
  for (let index = 0; index < Math.min(lines.length, HEADER_LINES); index += 1) if (IMPORT.test(lines[index] ?? "")) last = index + 1;
  if (last === 0) return 0;
  // An import written over several lines is kept to the line its brackets close on.
  let open = 0;
  for (let index = last - 1; index < Math.min(lines.length, last + 40); index += 1) {
    for (const character of lines[index] ?? "") { if (character === "{" || character === "(") open += 1; else if (character === "}" || character === ")") open -= 1; }
    if (open <= 0) return index + 1;
  }
  return last;
}

export type SourceWindow = {
  /** The window's lines under their original numbers, each run of lines left out marked where it was. */
  readonly content: string;
  readonly window: { readonly lines: number; readonly note: string;
    /** The file's definitions that span more than a line, as "<startLine>-<endLine> <name>" ("+" after a range whose body runs on). */
    readonly outline: readonly string[]; readonly outlineLeftOut?: number };
};

/**
 * A large cited file as a window: its header, every cited span whole with `WINDOW_MARGIN_LINES` either side and the
 * innermost definition that encloses it (as the symbol index finds definitions and where their bodies end), and an
 * outline of the file's definitions. Undefined for a file that is sent whole: one within `WINDOW_FILE_BYTES`, one the
 * input cites no lines of, or one whose window would save less than a quarter of it.
 */
export function sourceWindow(path: string, content: string, cited: readonly SourceRange[]): SourceWindow | undefined {
  const size = Buffer.byteLength(content);
  if (size <= WINDOW_FILE_BYTES || cited.length === 0) return undefined;
  const lines = content.split("\n");
  const definitions = fileDefinitions(path, lines);
  const included = new Set<number>();
  const keep = (start: number, end: number) => { for (let line = Math.max(1, start); line <= Math.min(lines.length, end); line += 1) included.add(line); };
  keep(1, headerEnd(lines));
  for (const { start, end } of cited) {
    keep(start - WINDOW_MARGIN_LINES, end + WINDOW_MARGIN_LINES);
    // The innermost definition with a body that holds the whole span. One whose end was not found is no enclosure.
    const [enclosing] = definitions.filter((definition) => !definition.cut && definition.endLine > definition.startLine && definition.startLine <= start && definition.endLine >= Math.min(end, lines.length))
      .sort((a, b) => (a.endLine - a.startLine) - (b.endLine - b.startLine) || a.startLine - b.startLine);
    if (enclosing !== undefined) keep(enclosing.startLine - ABOVE_DEFINITION_LINES, enclosing.endLine);
  }
  const bodies = definitions.filter(({ startLine, endLine }) => endLine > startLine);
  const listed = bodies.length <= OUTLINE_ENTRIES ? bodies : [...bodies].sort((a, b) => (b.endLine - b.startLine) - (a.endLine - a.startLine) || a.startLine - b.startLine).slice(0, OUTLINE_ENTRIES).sort((a, b) => a.startLine - b.startLine);
  const outline = listed.map(({ name, startLine, endLine, cut }) => `${startLine}-${endLine}${cut ? "+" : ""} ${name}`);
  const text = numberedLines(lines, included, true);
  if (Buffer.byteLength(text) + Buffer.byteLength(JSON.stringify(outline)) > size * MAXIMUM_SHARE) return undefined;
  return { content: text, window: { lines: lines.length, note: "A window of a larger file. Lines left out are marked where they were; read them with the source tools before relying on them.",
    outline, ...(listed.length === bodies.length ? {} : { outlineLeftOut: bodies.length - listed.length }) } };
}

/** What a question that carries a window is told, after its instruction. */
export const WINDOW_RULE = " A large file may be supplied as a window (its entry then says `window`): the file's first lines, every cited span with the code around it, and an outline of the file's definitions with their line ranges, all under the file's own line numbers, with each run of lines left out marked where it was, as \"(lines 120 to 480 omitted)\". Lines left out are not evidence either way: do not confirm or reject on what they might hold. Read them with the source tools first, and answer STILL_NEEDS_VERIFICATION, naming the lines, when you could not.";
