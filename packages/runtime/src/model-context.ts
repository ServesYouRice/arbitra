import { approximateModules } from "@arbitra/core/preflight/modules.js";

type Source = Readonly<Record<string, unknown>> & { readonly content: string };
export interface ModelContextCoverage { readonly fullPaths: readonly string[]; readonly excerptPaths: readonly string[]; readonly omittedPaths: readonly string[] }

export function withinStringBudget(value: unknown, maximumBytes: number): boolean {
  let bytes = 0;
  const pending: unknown[] = [value];
  while (pending.length > 0) {
    const entry = pending.pop();
    if (typeof entry === "string") bytes += Buffer.byteLength(entry);
    else if (Array.isArray(entry)) pending.push(...entry);
    else if (typeof entry === "object" && entry !== null) pending.push(...Object.values(entry));
    if (bytes > maximumBytes) return false;
  }
  return true;
}

/** Lets an allocation add up what each source costs instead of measuring the whole input once per source.
 * `measure` sizes an input, `maximum` is the size that fits, and `of` is what one source adds to it. Observed
 * live (P20 pilot): one measurement compiles the prompt, about 4 ms, and a run made tens of thousands of them. */
export interface SourceSizing { readonly measure: (input: unknown) => number; readonly maximum: number; readonly of: (source: unknown) => number }

/** Which optional source a stage reads: every file as far as it fits (the default), or only the files its input
 * cites. A stage with one narrow question reads the second and asks for anything else with the source tools.
 * Observed live (P20 pilot): a wider scope, the files of the cited files' modules, was 47 of a project's 57 files
 * for every question, because one chain of imports joins most of a project, and 51 questions read 5.3M tokens. */
export type SourceScope = "all" | "cited";
/** `citedPaths` names the files that count as cited under the "cited" scope, in place of every path the input
 * names: a stage whose input lists the files of other work beside its own (a plan task and its neighbours) reads
 * its own. */
export interface SourceOptions { readonly partition?: boolean; readonly sizing?: SourceSizing; readonly scope?: SourceScope; readonly citedPaths?: readonly string[];
  /** A cited file sent as a window instead of whole (source-window.ts): the window's content, lines under their
   * original numbers, with what else its entry says, or undefined for a file sent as it is. Given the lines the input
   * cites in the file. A window that does not fit gives way to the excerpts a whole file that does not fit gets. */
  readonly window?: (path: string, content: string, cited: readonly SourceRange[]) => ({ readonly content: string } & Readonly<Record<string, unknown>>) | undefined }
export interface SourceRange { readonly start: number; readonly end: number }

/** What stands where lines of a file are left out. */
export const omittedLines = (start: number, end: number): string => start === end ? `(line ${start} omitted)` : `(lines ${start} to ${end} omitted)`;

/** The lines of a file that `included` names, each under its original number ("<n>: <text>"). With `markOmitted`,
 * every run of lines left out is named where it was, so two distant lines are not read as neighbours. */
export function numberedLines(lines: readonly string[], included: ReadonlySet<number>, markOmitted = false): string {
  const out: string[] = []; let last = 0;
  for (const line of [...included].sort((a, b) => a - b)) {
    if (markOmitted && line > last + 1) out.push(omittedLines(last + 1, line - 1));
    out.push(`${line}: ${lines[line - 1] ?? ""}`); last = line;
  }
  if (markOmitted && last < lines.length) out.push(omittedLines(last + 1, lines.length));
  return out.join("\n");
}

export interface StageContext { readonly input: unknown; readonly coverage: ModelContextCoverage; readonly reduced: boolean; readonly admittedAsRequired: boolean;
  /** Files the input cites that it carries neither whole nor as an excerpt. */
  readonly citedPathsLeftOut: readonly string[] }

/** Allocates a stage input that has to be sent. Each step is tried only when the one before cannot carry what the
 * stage must read: the input as given; its smaller form, when there is one; then the smallest form with no optional
 * source at all, checked by `admits` (the rate for required input) in place of `fits`. */
export function allocateStageContext(value: unknown, options: { readonly smaller?: unknown; readonly fits: (input: unknown) => boolean; readonly admits?: (input: unknown) => boolean; readonly preferredPaths?: readonly string[] } & SourceOptions): StageContext {
  const scope: SourceOptions = { ...(options.scope === undefined ? {} : { scope: options.scope }), ...(options.citedPaths === undefined ? {} : { citedPaths: options.citedPaths }), ...(options.window === undefined ? {} : { window: options.window }) };
  const source: SourceOptions = { ...(options.sizing === undefined ? {} : { sizing: options.sizing }), ...scope };
  const steps: (() => StageContext)[] = [() => ({ ...allocateModelContext(value, options.fits, options.preferredPaths, options.fits, source), reduced: false, admittedAsRequired: false })];
  if (options.smaller !== undefined) steps.push(() => ({ ...allocateModelContext(options.smaller, options.fits, options.preferredPaths, options.fits, source), reduced: true, admittedAsRequired: false }));
  const admits = options.admits;
  if (admits !== undefined) steps.push(() => ({ ...allocateModelContext(options.smaller ?? value, () => false, options.preferredPaths, admits, scope), reduced: options.smaller !== undefined, admittedAsRequired: true }));
  for (const [index, step] of steps.entries()) {
    try { return step(); }
    catch (error) { if (index === steps.length - 1 || !(error instanceof Error) || error.message !== "MODEL_REQUIRED_CONTEXT_LIMIT_EXCEEDED") throw error; }
  }
  throw new Error("MODEL_REQUIRED_CONTEXT_LIMIT_EXCEEDED");
}

/** Charge optional sources individually, keeping the caller's exact whole-request check. */
export function allocateSizedContext(value: unknown, sizing: SourceSizing, withinBudget?: (input: unknown) => boolean, options: Pick<SourceOptions, "partition"> = {}) {
  // The mandatory payload must pass the same cheap byte check used in a batch probe.
  const measure = (input: unknown) => withinBudget?.(input) === false ? Number.POSITIVE_INFINITY : sizing.measure(input);
  const fits = (input: unknown) => measure(input) <= sizing.maximum;
  return allocateModelContext(value, fits, [], fits, { sizing: { ...sizing, measure }, ...options });
}

/** Even a request carrying no source names every omitted path. Keep probes and allocation identical. */
export function minimumSourceContext(record: Record<string, unknown>, key: string, allPaths: readonly string[]) {
  return { ...record, [key]: [], contextCoverage: { complete: false, fullPaths: [], excerptPaths: [], omittedPaths: allPaths } };
}

/** Bound optional source material while preserving the entire decision/evidence input. `required` judges the
 * part that cannot be left out, and is `fits` unless a caller admits that part by another measure. */
export function allocateModelContext(value: unknown, fits: (input: unknown) => boolean, preferredPaths: readonly string[] = [], required: (input: unknown) => boolean = fits, options: SourceOptions = {}): { input: unknown; coverage: ModelContextCoverage; citedPathsLeftOut: readonly string[] } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    if (!required(value)) throw new Error("MODEL_REQUIRED_CONTEXT_LIMIT_EXCEEDED");
    return { input: value, coverage: { fullPaths: [], excerptPaths: [], omittedPaths: [] }, citedPathsLeftOut: [] };
  }
  const record = value as Record<string, unknown>;
  const key = ["repository", "repositoryContext", "necessaryContext"].find((name) => Array.isArray(record[name]));
  if (key === undefined) {
    if (!required(value)) throw new Error("MODEL_REQUIRED_CONTEXT_LIMIT_EXCEEDED");
    return { input: value, coverage: { fullPaths: [], excerptPaths: [], omittedPaths: [] }, citedPathsLeftOut: [] };
  }
  const sources = (record[key] as unknown[]).map((entry): Source => {
    if (typeof entry !== "object" || entry === null || !("content" in entry) || typeof entry.content !== "string") throw new Error("INVALID_MODEL_SOURCE_CONTEXT");
    return entry as Source;
  });
  const pathOf = (entry: Source): string => {
    const path = entry["path"] ?? entry["ref"];
    if (typeof path !== "string") throw new Error("MODEL_SOURCE_PATH_REQUIRED");
    return path;
  };
  const allPaths = sources.map(pathOf);
  if (new Set(allPaths).size !== allPaths.length) throw new Error("DUPLICATE_MODEL_CONTEXT_PATH");
  // Say so when nothing is left out: models told that context "may be excerpted" otherwise
  // assume it was (observed live: a planner raised a blocking question about callers outside
  // a snapshot that held the whole repository).
  const note = options.partition ? "All partition files in full. Run inventory holds more files." : "Every file in the run's repository scope is included in full.";
  const complete = { ...record, contextCoverage: { complete: !options.partition, note, fullPaths: allPaths, excerptPaths: [], omittedPaths: [] } };
  const scoped = options.scope === "cited";
  if (!scoped && fits(complete)) return { input: complete, coverage: { fullPaths: allPaths, excerptPaths: [], omittedPaths: [] }, citedPathsLeftOut: [] };
  const mandatory = { ...record, [key]: [] };
  const known = new Set(allPaths); const named = scoped && options.citedPaths !== undefined;
  const cited = new Set((named ? options.citedPaths ?? [] : preferredPaths).filter((path) => known.has(path)));
  const ranges = new Map<string, { start: number; end: number }[]>();
  const collect = (entry: unknown): void => {
    if (typeof entry === "string" && known.has(entry)) { if (!named) cited.add(entry); }
    else if (Array.isArray(entry)) entry.forEach(collect);
    else if (typeof entry === "object" && entry !== null) {
      const object = entry as Record<string, unknown>; const path = object["path"];
      if (typeof path === "string" && known.has(path) && Number.isSafeInteger(object["startLine"]) && Number.isSafeInteger(object["endLine"])) {
        const start = object["startLine"] as number; const end = object["endLine"] as number;
        if (start > 0 && end >= start) ranges.set(path, [...(ranges.get(path) ?? []), { start, end }]);
      }
      Object.values(object).forEach(collect);
    }
  };
  collect(mandatory);
  const related = scoped ? new Set<string>() : new Set(approximateModules(sources.map((entry) => ({ path: pathOf(entry), content: entry.content }))).filter(({ files }) => files.some((path) => cited.has(path))).flatMap(({ files }) => files));
  const priority = (path: string) => cited.has(path) ? 0 : related.has(path) ? 1 : 2;
  const selected: Source[] = [];
  const carried = new Set<string>();
  const add = (entry: Source) => { selected.push(entry); carried.add(pathOf(entry)); };
  const trim = (length: number) => {
    for (const entry of selected.splice(length)) carried.delete(pathOf(entry));
  };
  const coverage = (): ModelContextCoverage => ({ fullPaths: selected.filter((entry) => entry["excerpted"] !== true).map(pathOf), excerptPaths: selected.filter((entry) => entry["excerpted"] === true).map(pathOf), omittedPaths: allPaths.filter((path) => !carried.has(path)) });
  const assembled = () => ({ ...mandatory, [key]: [...selected], contextCoverage: { complete: false, ...coverage() } });
  const sizing = options.sizing;
  // With sizing, the input without source is measured once and each source is added by what it costs.
  const minimum = minimumSourceContext(record, key, allPaths);
  let used = sizing?.measure(minimum);
  if ((sizing === undefined || used === undefined || used > sizing.maximum) && !required(minimum)) throw new Error("MODEL_REQUIRED_CONTEXT_LIMIT_EXCEEDED");
  const take = (entry: Source): boolean => {
    if (sizing === undefined || used === undefined) { add(entry); if (fits(assembled())) return true; trim(selected.length - 1); return false; }
    const cost = sizing.of(entry);
    if (used + cost > sizing.maximum) return false;
    add(entry); used += cost; return true;
  };
  const excerpt = (source: Source, citedRanges: readonly { start: number; end: number }[], margin: number): Source => {
    const lines = source.content.split("\n");
    const included = new Set<number>();
    for (const range of citedRanges) for (let line = Math.max(1, range.start - margin); line <= Math.min(lines.length, range.end + margin); line += 1) included.add(line);
    return { ...source, content: numberedLines(lines, included), excerpted: true, lineNumbers: "original_source" };
  };
  for (const source of [...sources].sort((a, b) => priority(pathOf(a)) - priority(pathOf(b)) || pathOf(a).localeCompare(pathOf(b)))) {
    if (scoped && priority(pathOf(source)) !== 0) continue;
    const windowed = options.window === undefined || priority(pathOf(source)) !== 0 ? undefined : options.window(pathOf(source), source.content, ranges.get(pathOf(source)) ?? []);
    if (take(windowed === undefined ? source : { ...source, ...windowed, excerpted: true, lineNumbers: "original_source" })) continue;
    const citedRanges = ranges.get(pathOf(source));
    if (citedRanges === undefined) continue;
    for (const margin of [20, 5, 0]) if (take(excerpt(source, citedRanges, margin))) break;
  }
  // If the estimate was low, find a fitting prefix without recompiling the prompt
  // once per discarded file. Only a prefix that passed the exact check can win.
  if (sizing !== undefined && !fits(assembled())) {
    const candidates = [...selected];
    trim(0);
    if (!required(assembled())) throw new Error("MODEL_REQUIRED_CONTEXT_LIMIT_EXCEEDED");
    let low = 0; let high = candidates.length;
    const prefix = (count: number) => {
      trim(count);
      for (const entry of candidates.slice(selected.length, count)) add(entry);
    };
    while (high - low > 1) {
      const mid = Math.floor((high + low) / 2);
      prefix(mid);
      if (fits(assembled())) low = mid;
      else high = mid;
    }
    prefix(low);
  }
  return { input: assembled(), coverage: coverage(), citedPathsLeftOut: [...cited].filter((path) => !carried.has(path)).sort() };
}
