/**
 * The short summary of a finished Audit (WORK-REMAINING, "Less work for the user", item 4): the Summary opens with at
 * most three issues to worry about, each in two plain sentences, what can go wrong and who can trigger it, with its
 * evidence one click down in the issue's details.
 *
 * Which three is code, here: most severe first, then what the check decided (confirmed, then unsettled, then not
 * checked), then how many vendors' models found it. Ranking by agreement buries an issue only one model found, which
 * is where a second vendor earns its place, so one of the three places is kept for a confirmed critical or high issue
 * one model found alone. Rejected issues and informational notes are not ranked; they, and every other issue, stay on
 * the Issues tab.
 *
 * The sentences are the one model call (`short-summaries.ts`, on the run helper's model): it is sent the records of the
 * ranked issues only, and its reply is checked here before anything is shown. A reply that names an issue it was not
 * given, leaves one out, or gives anything but one sentence for each part is refused whole, and the titles stand.
 *
 * This module imports nothing, so the web app ranks a run's issues the same way, at once, before any sentence exists.
 */

/** How many issues the Summary opens with, at most. */
export const SHORT_SUMMARY_PLACES = 3;
/** The run artifact that holds a run's short summary. */
export const SHORT_SUMMARY_KIND = "short-summary";
/** The bundled protocol the sentences are written by (packages/protocols/assets/short-summary). */
export const SHORT_SUMMARY_PROTOCOL = Object.freeze({ id: "short-summary", version: "1.0.0" });
/** A sentence is at most this long, as the protocol asks. */
export const SENTENCE_CHARACTERS = 280;

const SEVERITY_ORDER = ["critical", "high", "medium", "low"] as const;
const VERDICT_ORDER = ["confirmed", "unsettled", "not checked"] as const;

/** What the check decided about an issue, as the Issues tab and `confirmed-yield.ts` count it. */
export type IssueVerdict = typeof VERDICT_ORDER[number] | "rejected";

/** The fields of a canonical issue the ranking and the sentences read. */
export interface SummaryIssue {
  readonly candidateId: string;
  readonly severity: string;
  readonly disposition: string;
  readonly verificationOutcome: string | null;
  readonly sourceFindingIds: readonly string[];
  readonly claim: { readonly title: string; readonly description: string };
  readonly verificationReason?: string;
}

/**
 * Confirmed is upheld by the check; rejected is refused, by the check or the reviewers; unsettled is a question the code
 * could not answer; the rest were not checked (below the plan's bar, or left open).
 */
export function issueVerdict(issue: Pick<SummaryIssue, "disposition" | "verificationOutcome">): IssueVerdict {
  if (issue.verificationOutcome === "CONFIRMED" && (issue.disposition === "accepted" || issue.disposition === "verified_single_source")) return "confirmed";
  if (issue.disposition === "rejected") return "rejected";
  if (issue.verificationOutcome === "STILL_NEEDS_VERIFICATION") return "unsettled";
  return "not checked";
}

/**
 * The finders of an issue: source finding IDs begin with the finder, and peer review's carry `review-<round>` next. An
 * issue only peer review added counts its reviewers, as the Issues tab does.
 */
export function findersOf(sourceFindingIds: readonly string[]): readonly string[] {
  const finder = (id: string) => id.split("/")[0] ?? id;
  const discovered = sourceFindingIds.filter((id) => !/^review-\d+$/u.test(id.split("/")[1] ?? ""));
  return [...new Set((discovered.length === 0 ? sourceFindingIds : discovered).map(finder))];
}

/** One of the issues the Summary opens with, and why it is there. */
export interface RankedIssue {
  readonly candidateId: string;
  readonly severity: string;
  readonly verdict: typeof VERDICT_ORDER[number];
  /** How many models found it. */
  readonly finders: number;
  /** How many vendors' models found it. */
  readonly vendors: number;
  /** In the place kept for a confirmed critical or high issue one model found alone, which its rank alone would not reach. */
  readonly reserved: boolean;
}

/**
 * The issues to worry about first, at most SHORT_SUMMARY_PLACES, in order. `vendorOf` names a finder's vendor (the
 * provider of its model profile); a finder it does not know counts as a vendor of its own. Issues of one rank keep the
 * order the run recorded them in.
 */
export function rankIssues(issues: readonly SummaryIssue[], vendorOf: (finder: string) => string = (finder) => finder): readonly RankedIssue[] {
  const ranked = issues.flatMap((issue, index) => {
    const verdict = issueVerdict(issue);
    const severity = SEVERITY_ORDER.indexOf(issue.severity as typeof SEVERITY_ORDER[number]);
    if (verdict === "rejected" || severity < 0) return [];
    const finders = findersOf(issue.sourceFindingIds);
    return [{ index, severity, verdictRank: VERDICT_ORDER.indexOf(verdict), place: { candidateId: issue.candidateId, severity: issue.severity, verdict, finders: finders.length, vendors: new Set(finders.map(vendorOf)).size, reserved: false } }];
  }).sort((a, b) => a.severity - b.severity || a.verdictRank - b.verdictRank || b.place.vendors - a.place.vendors || a.index - b.index);
  const top = ranked.slice(0, SHORT_SUMMARY_PLACES).map(({ place }) => place);
  const alone = ranked.find(({ place }) => place.verdict === "confirmed" && (place.severity === "critical" || place.severity === "high") && place.finders === 1);
  if (alone === undefined || top.length < SHORT_SUMMARY_PLACES || top.some(({ candidateId }) => candidateId === alone.place.candidateId)) return Object.freeze(top.map((place) => Object.freeze(place)));
  return Object.freeze([...top.slice(0, SHORT_SUMMARY_PLACES - 1), { ...alone.place, reserved: true }].map((place) => Object.freeze(place)));
}

/** The two sentences for one issue, as the model wrote them and the code accepted them. */
export interface IssueSentences { readonly issueId: string; readonly whatCanGoWrong: string; readonly whoCanTrigger: string }

/** The reply the model is asked for. */
export const SHORT_SUMMARY_SCHEMA = Object.freeze({
  type: "object", additionalProperties: false, required: ["issues"],
  properties: { issues: { type: "array", items: { type: "object", additionalProperties: false, required: ["issueId", "whatCanGoWrong", "whoCanTrigger"],
    properties: { issueId: { type: "string" }, whatCanGoWrong: { type: "string" }, whoCanTrigger: { type: "string" } } } } },
});

/** A place an issue cites, as its source findings record it. */
export interface SummaryPlace { readonly path: string; readonly startLine: number; readonly endLine: number }
/** At most this many places of an issue are sent: enough to say where it is reached from. */
const PLACES_SENT = 5;

/**
 * What the model is sent: the ranked issues' records and nothing else, no source and no other issue. The places come
 * from the issue's source findings, when the run recorded them.
 */
export function shortSummaryInput(places: readonly RankedIssue[], issues: readonly SummaryIssue[], placesOf: (issue: SummaryIssue) => readonly SummaryPlace[] = () => []): unknown {
  const byId = new Map(issues.map((issue) => [issue.candidateId, issue]));
  return {
    issues: places.flatMap(({ candidateId, severity, verdict, finders }) => {
      const issue = byId.get(candidateId);
      if (issue === undefined) return [];
      return [{ issueId: candidateId, title: issue.claim.title, description: issue.claim.description, severity, verdict, foundByModels: finders,
        ...(issue.verificationReason === undefined ? {} : { checkReason: issue.verificationReason }),
        places: [...new Set(placesOf(issue).map(({ path, startLine, endLine }) => startLine === endLine ? `${path}:${startLine}` : `${path}:${startLine}-${endLine}`))].slice(0, PLACES_SENT) }];
    }),
  };
}

/** Why a reply was refused, in the code recorded with the failure. */
export class ShortSummaryRejected extends Error {
  constructor(readonly code: string, message: string) { super(`${code}: ${message}`); this.name = "ShortSummaryRejected"; }
}

/**
 * The model's reply, checked: one entry for each issue it was given, by ID, and none for another; each part one plain
 * sentence. Anything else refuses the whole reply, so no sentence is shown that the check did not pass.
 */
export function parseShortSummary(value: unknown, issueIds: readonly string[]): readonly IssueSentences[] {
  const entries = recordOf(value)?.["issues"];
  if (!Array.isArray(entries)) throw new ShortSummaryRejected("SHORT_SUMMARY_MALFORMED", "the reply is not an object with an issues list");
  const given = new Set(issueIds);
  const seen = new Set<string>();
  const sentences = entries.map((entry: unknown, index): IssueSentences => {
    const fields = recordOf(entry);
    const issueId = fields?.["issueId"];
    if (fields === null || typeof issueId !== "string") throw new ShortSummaryRejected("SHORT_SUMMARY_MALFORMED", `entry ${index + 1} names no issueId`);
    if (!given.has(issueId)) throw new ShortSummaryRejected("SHORT_SUMMARY_ISSUE_UNKNOWN", `${issueId} is not one of the issues supplied`);
    if (seen.has(issueId)) throw new ShortSummaryRejected("SHORT_SUMMARY_ISSUE_REPEATED", `${issueId} is described more than once`);
    seen.add(issueId);
    return Object.freeze({ issueId, whatCanGoWrong: sentence(fields["whatCanGoWrong"], `${issueId} whatCanGoWrong`), whoCanTrigger: sentence(fields["whoCanTrigger"], `${issueId} whoCanTrigger`) });
  });
  const missing = issueIds.filter((id) => !seen.has(id));
  if (missing.length > 0) throw new ShortSummaryRejected("SHORT_SUMMARY_INCOMPLETE", `no sentences for ${missing.join(", ")}`);
  return Object.freeze(sentences);
}

/**
 * One plain sentence, trimmed: some words, no line break or other control character, at most SENTENCE_CHARACTERS, ending
 * in a full stop, question or exclamation mark (a closing quote or bracket may follow), and no second sentence before
 * it ends: a stop followed by a space and a capital letter.
 */
export function sentence(value: unknown, field: string): string {
  if (typeof value !== "string") throw new ShortSummaryRejected("SHORT_SUMMARY_MALFORMED", `${field} is not text`);
  const text = value.trim();
  // eslint-disable-next-line no-control-regex -- a control character in a sentence is what this refuses
  if (/[\u0000-\u001f\u007f\u2028\u2029]/u.test(text)) throw new ShortSummaryRejected("SHORT_SUMMARY_NOT_A_SENTENCE", `${field} has a line break or a control character`);
  if (text.length < 12 || text.length > SENTENCE_CHARACTERS) throw new ShortSummaryRejected("SHORT_SUMMARY_NOT_A_SENTENCE", `${field} is ${text.length} characters; a sentence here is 12 to ${SENTENCE_CHARACTERS}`);
  if (!/[.!?]["'’”)\]]?$/u.test(text)) throw new ShortSummaryRejected("SHORT_SUMMARY_NOT_A_SENTENCE", `${field} does not end a sentence`);
  // Common abbreviations and ellipses can precede a capital inside one sentence. Ignore their stops only for this
  // heuristic; keep the original text and the terminal punctuation/length checks above.
  const boundaries = text.replace(/\b(?:e\.g|i\.e|vs|etc|U\.S|No)\.|\.{2,}/giu, (part) => part.replaceAll(".", ""));
  if (/[.!?]["'’”)\]]?\s+["'‘“([]?\p{Lu}/u.test(boundaries)) throw new ShortSummaryRejected("SHORT_SUMMARY_NOT_A_SENTENCE", `${field} holds more than one sentence`);
  return text;
}

/** A run's short summary, as the `short-summary` artifact keeps it. */
export interface ShortSummaryRecord {
  readonly schemaVersion: 1;
  /** The issue set the ranking read (its artifact ID): sentences are shown only beside the issues of that set. */
  readonly issueSetId: string;
  readonly places: readonly RankedIssue[];
  /** Why it was written: the run completed, or a person asked on the Summary. */
  readonly trigger: "completed" | "asked";
  readonly at: string;
  readonly outcome:
    | { readonly status: "written"; readonly sentences: readonly IssueSentences[] }
    /** No issue to worry about, so no call was made. */
    | { readonly status: "nothing_to_describe" }
    /** The call failed or its reply was refused: the titles stand. `code` is the recorded code, `detail` what happened. */
    | { readonly status: "failed"; readonly code: string; readonly detail: string };
  /** The model that was asked, by the route that reaches it; absent when no call was made. */
  readonly model?: { readonly transport: string; readonly modelId: string };
  readonly protocol?: { readonly protocolId: string; readonly protocolVersion: string; readonly protocolHash: string };
  /** What the call reported it used; null when it reported nothing. */
  readonly usage?: { readonly inputTokens: number | null; readonly outputTokens: number | null } | null;
}

function recordOf(value: unknown): Readonly<Record<string, unknown>> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Readonly<Record<string, unknown>> : null;
}
