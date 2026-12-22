import { readFile, stat } from "node:fs/promises";
import { join, relative } from "node:path";
import { redactSecrets } from "@arbitra/security/redaction";
import { RESULT_VALUES, RESULTS_FILE } from "./plan-export.js";
import { readPlanFolder, runPlanFolders } from "./plan-folder.js";
import { resultsKit, type ResultsList } from "./results-check.js";

// The rules check-results.mjs holds the file to, so arbitra reads it as the executing agent's check did.
const rules = resultsKit();

/** What the executor of a saved plan reported, read back from the plan's `results.json`. */
export interface PlanResults {
  readonly directory: string;
  readonly issues: number;
  readonly reported: number;
  readonly results: Readonly<Record<(typeof RESULT_VALUES)[number], number>>;
  /**
   * Issues whose test, the agent reports, failed on the unchanged code for the issue's reason. arbitra does not run the
   * test again, so this is the agent's report, not a failure arbitra saw.
   */
  readonly provenByFailingTest: number;
  /** Issues no test could be made to fail for. */
  readonly notProvenByTest: number;
  /** Issues whose fix was also checked by a browser or integration test or a run of the app, not only by unit tests. */
  readonly checkedEndToEnd: number;
  /** Defects no issue named that the executor found while fixing, and how many of them a failing test proved. */
  readonly foundWhileFixing: { readonly reported: number; readonly provenByFailingTest: number };
  /**
   * Entries, of either list, that break the rules `check-results.mjs` applies, name an issue the plan does not hold, or
   * repeat one (`InvalidResultEntry`). None of them is in the counts above, but for `foundWhileFixing.reported`.
   */
  readonly invalid: number;
}

/** One issue's entry as the executor wrote it; a field missing or of the wrong type is null, and a result arbitra does not know is kept as written. */
export interface PlanResultEntry {
  readonly issue: string; readonly title: string | null; readonly severity: string | null; readonly task: string | null; readonly result: string | null;
  readonly failedBefore: boolean | null; readonly test: string | null; readonly proof: string | null; readonly checkedEndToEnd: boolean | null;
  /** Whether the summary counts it: within the rules, of an issue the plan holds, and the first for it. Any other is listed under `invalid`. */
  readonly counted: boolean;
}
/** A defect the executor found while fixing that no issue named. */
export interface FoundWhileFixingEntry {
  readonly title: string; readonly severity: string | null; readonly where: string | null; readonly result: string | null;
  readonly failedBefore: boolean | null; readonly test: string | null; readonly proof: string | null;
}
/**
 * An entry that breaks the rules `check-results.mjs` applies (`results-check.ts`), with what is wrong: a field of the
 * wrong type (read as not recorded, never trusted), a result arbitra does not know, a recorded result without what it
 * needs, or a proof that only points elsewhere.
 */
export interface InvalidResultEntry {
  /** The entry as the script names it: `issues[3] C-12 (TASK-012)` or `foundWhileFixing[0] "its title"`. */
  readonly entry: string;
  readonly problems: readonly string[];
}
/** The newest readable `results.json` of a run's saved plan, entry by entry, with the counts `planResults` gives. */
export interface PlanResultRecord {
  readonly directory: string;
  /** The folder as a path in the project. */
  readonly relative: string;
  /** When the executor last wrote the file. */
  readonly modifiedAt: string;
  readonly summary: PlanResults;
  readonly issues: readonly PlanResultEntry[];
  readonly foundWhileFixing: readonly FoundWhileFixingEntry[];
  readonly invalid: readonly InvalidResultEntry[];
}

type Entry = Record<string, unknown>;
interface ReadResults {
  readonly directory: string; readonly modified: number; readonly entries: readonly Entry[]; readonly found: readonly Entry[]; readonly invalid: readonly InvalidResultEntry[];
  /** The entries of either list that are counted: within the rules, of an issue the plan holds, and the first for it. */
  readonly counted: ReadonlySet<Entry>;
  /** How many issues the plan asked a result for, by its manifest; null for a folder saved before plans had one. */
  readonly planned: number | null;
}

/** Each entry of a list that breaks the script's rules, with its errors; its warnings (a field nothing reads) are left out. */
function invalidEntries(list: unknown, name: ResultsList): InvalidResultEntry[] {
  return (Array.isArray(list) ? list as readonly unknown[] : []).flatMap((entry, index) => {
    const problems = rules.entryFindings(entry, name, index).filter(({ level }) => level === "error").map(({ message }) => message);
    return problems.length === 0 ? [] : [{ entry: rules.label(name, index, entry), problems }];
  });
}

/**
 * The newest of a run's saved plan folders under `.arbitra/plans/` whose `results.json` parses, or null when the plan
 * was never saved or nothing is readable. The file is written by a coding agent, so only entries that are objects are
 * kept, a defect found while fixing needs a title, and each entry that breaks the rules the plan's script applies is
 * listed with what is wrong.
 */
async function readResults(repository: string, runId: string): Promise<ReadResults | null> {
  const candidates = await Promise.all((await runPlanFolders(repository, runId)).map(async (directory) => {
    const path = join(directory, RESULTS_FILE);
    const modified = await stat(path).then(({ mtimeMs }) => mtimeMs, () => null);
    return { directory, path, modified };
  }));
  for (const candidate of candidates.filter(({ modified }) => modified !== null).sort((a, b) => (b.modified ?? 0) - (a.modified ?? 0))) {
    const read = await readFile(candidate.path, "utf8").then((text) => rules.parse(text), () => null);
    const parsed = read !== null && "value" in read ? read.value : null;
    const entries = typeof parsed === "object" && parsed !== null && Array.isArray((parsed as { issues?: unknown }).issues) ? (parsed as { issues: unknown[] }).issues : null;
    if (entries === null) continue;
    const listed = (parsed as { foundWhileFixing?: unknown }).foundWhileFixing;
    const objects = (list: unknown) => Array.isArray(list) ? list.filter((entry): entry is Entry => typeof entry === "object" && entry !== null) : [];
    const found = objects(listed).filter((entry) => typeof entry["title"] === "string" && entry["title"].trim() !== "");
    const invalid = [...invalidEntries(entries, "issues"), ...invalidEntries(listed, "foundWhileFixing")];
    // The issues the plan asked a result for, by its manifest: an entry for another issue, or a second entry for one,
    // is listed with what is wrong and not counted.
    const manifest = (await readPlanFolder(candidate.directory)).manifest;
    const planned = manifest === null || manifest.results.entries.length === 0 ? null : new Set(manifest.results.entries.map(({ issue }) => issue));
    const broken = (name: ResultsList, list: unknown) => new Set((Array.isArray(list) ? list as readonly unknown[] : []).flatMap((entry, index) => rules.entryFindings(entry, name, index).some(({ level }) => level === "error") ? [entry] : []));
    const counted = new Set<Entry>(); const seen = new Set<string>(); const brokenIssues = broken("issues", entries);
    entries.forEach((entry, index) => {
      if (typeof entry !== "object" || entry === null || brokenIssues.has(entry)) return;
      const issue = (entry as Entry)["issue"];
      const problem = planned !== null && (typeof issue !== "string" || !planned.has(issue)) ? `names ${JSON.stringify(issue)}, which is not an issue of this plan.` : typeof issue === "string" && seen.has(issue) ? `repeats ${issue}: only its first entry is counted.` : null;
      if (typeof issue === "string") seen.add(issue);
      if (problem === null) counted.add(entry as Entry); else invalid.push({ entry: rules.label("issues", index, entry), problems: [problem] });
    });
    const brokenFound = broken("foundWhileFixing", listed);
    for (const entry of found) if (!brokenFound.has(entry)) counted.add(entry);
    return { directory: candidate.directory, modified: candidate.modified ?? 0, entries: objects(entries), found, invalid, counted, planned: planned?.size ?? null };
  }
  return null;
}

function summarise({ directory, entries, found, invalid, counted, planned }: ReadResults): PlanResults {
  const valid = entries.filter((entry) => counted.has(entry));
  const result = (entry: Entry) => RESULT_VALUES.find((value) => value === entry["result"]);
  const results = Object.fromEntries(RESULT_VALUES.map((value) => [value, valid.filter((entry) => result(entry) === value).length])) as PlanResults["results"];
  return Object.freeze({ directory, issues: planned ?? entries.length, reported: valid.filter((entry) => result(entry) !== undefined).length, results: Object.freeze(results),
    provenByFailingTest: valid.filter((entry) => entry["failedBefore"] === true).length, notProvenByTest: valid.filter((entry) => entry["failedBefore"] === false).length,
    checkedEndToEnd: valid.filter((entry) => entry["checkedEndToEnd"] === true).length,
    foundWhileFixing: Object.freeze({ reported: found.length, provenByFailingTest: found.filter((entry) => counted.has(entry) && entry["failedBefore"] === true).length }),
    invalid: invalid.length });
}

/**
 * The executor's results for a run's saved plan, counted: from the newest of its folders whose `results.json` parses,
 * or null when the plan was never saved or nothing is readable. Every field is checked and anything else is ignored.
 */
export async function planResults(repository: string, runId: string): Promise<PlanResults | null> {
  const read = await readResults(repository, runId);
  return read === null ? null : summarise(read);
}

/**
 * The same results entry by entry, for the run page to show what came of each issue. The text is the executing
 * agent's, read from the project, so each string passes the secret redactor before it leaves (a proof can quote a log
 * that printed a credential); so do the problems of an invalid entry, which quote what it holds.
 */
export async function planResultRecord(repository: string, runId: string): Promise<PlanResultRecord | null> {
  const read = await readResults(repository, runId);
  if (read === null) return null;
  const text = (value: unknown): string | null => typeof value === "string" && value.trim() !== "" ? redactSecrets(value).text : null;
  const flag = (value: unknown): boolean | null => typeof value === "boolean" ? value : null;
  return Object.freeze({
    directory: read.directory, relative: relative(repository, read.directory).replaceAll("\\", "/"), modifiedAt: new Date(read.modified).toISOString(),
    summary: summarise(read),
    issues: Object.freeze(read.entries.filter((entry) => typeof entry["issue"] === "string").map((entry): PlanResultEntry => Object.freeze({
      issue: String(entry["issue"]), title: text(entry["title"]), severity: text(entry["severity"]), task: text(entry["task"]), result: text(entry["result"]),
      failedBefore: flag(entry["failedBefore"]), test: text(entry["test"]), proof: text(entry["proof"]), checkedEndToEnd: flag(entry["checkedEndToEnd"]), counted: read.counted.has(entry) }))),
    foundWhileFixing: Object.freeze(read.found.map((entry): FoundWhileFixingEntry => Object.freeze({
      title: text(entry["title"]) ?? "", severity: text(entry["severity"]), where: text(entry["where"]), result: text(entry["result"]),
      failedBefore: flag(entry["failedBefore"]), test: text(entry["test"]), proof: text(entry["proof"]) }))),
    invalid: Object.freeze(read.invalid.map(({ entry, problems }): InvalidResultEntry => Object.freeze({ entry: redactSecrets(entry).text, problems: Object.freeze(problems.map((problem) => redactSecrets(problem).text)) }))),
  });
}
