/**
 * What a saved plan rests on: who audited the project, how much of it they read, what checked the issues and what is
 * still open, from the run's own records. The saved folder travels without the run page, and its instructions used to
 * say that several models had audited the project and checked every finding, also after a run that called no model.
 */
export interface PlanEvidence {
  /** `scripted`: rule-based detectors, no model call. `models`: model-backed. `unknown`: the run does not say. */
  readonly auditor: "models" | "scripted" | "unknown";
  /** The models that looked for issues, by ID. Empty for a scripted run, or a plan that came from no audit. */
  readonly finders: readonly string[];
  /** False for a Feature or Testing plan, which fixes no audited issue. */
  readonly audited: boolean;
  readonly issues: { readonly total: number; readonly confirmed: number; readonly unsettled: number; readonly rejected: number; readonly acceptedUnchecked: number; readonly notChecked: number };
  readonly coverage: { readonly complete: boolean | null; readonly partsNotRead: number };
  readonly blockingQuestions: number;
}

interface EvidenceIssue { readonly disposition: string; readonly verificationOutcome?: string | null }
interface EvidenceSet { readonly issues: readonly EvidenceIssue[]; readonly coverage?: { readonly complete?: boolean; readonly unexaminedSurfaces?: readonly unknown[] } }

/** `confirmed` and the rest are counted as the run page counts them (`confirmed-yield.ts`). */
export function planEvidence(overview: { readonly executor?: "models" | "scripted" | null; readonly configuration?: unknown }, set: EvidenceSet | null, blockingQuestions: number): PlanEvidence {
  const models = (overview.configuration as { models?: Readonly<Record<string, { readonly modelId?: string }>> } | null | undefined)?.models ?? {};
  const auditor = overview.executor === "scripted" || overview.executor === "models" ? overview.executor : "unknown";
  const issues = set?.issues ?? [];
  const count = (test: (issue: EvidenceIssue) => boolean) => issues.filter(test).length;
  const outcome = (issue: EvidenceIssue) => issue.verificationOutcome ?? null;
  // A scripted run's checks compare text, so nothing it accepted was confirmed by a model.
  const confirmed = count((issue) => outcome(issue) === "CONFIRMED" && (issue.disposition === "accepted" || issue.disposition === "verified_single_source"));
  const rejected = count(({ disposition }) => disposition === "rejected");
  const unsettled = count((issue) => issue.disposition !== "rejected" && outcome(issue) === "STILL_NEEDS_VERIFICATION");
  const acceptedUnchecked = count((issue) => issue.disposition === "accepted" && outcome(issue) === null);
  return { auditor, audited: set !== null,
    finders: auditor !== "models" || set === null ? [] : Object.entries(models).filter(([alias]) => alias.startsWith("auditor-")).map(([alias, { modelId }]) => modelId ?? alias),
    issues: { total: issues.length, confirmed, unsettled, rejected, acceptedUnchecked, notChecked: issues.length - confirmed - unsettled - rejected - acceptedUnchecked },
    coverage: { complete: set?.coverage?.complete ?? null, partsNotRead: set?.coverage?.unexaminedSurfaces?.length ?? 0 }, blockingQuestions };
}

export const SCRIPTED_NOTICE = "Scripted example · no model verification";

/** Who looked for the issues, as a sentence's start: "Two models audited the project". */
export function auditedBy({ auditor, finders, audited }: PlanEvidence): string {
  if (!audited) return "No audit came before this plan";
  if (auditor === "scripted") return "Rule-based detectors, not models, scanned the project";
  return finders.length === 0 ? "arbitra audited the project" : finders.length === 1 ? "One model audited the project" : `${["Two", "Three", "Four", "Five"][finders.length - 2] ?? finders.length} models audited the project`;
}

const plural = (count: number, one: string, many = `${one}s`): string => `${count} ${count === 1 ? one : many}`;

/** The evidence as short lines, for the README's head. */
export function evidenceLines(evidence: PlanEvidence): readonly string[] {
  const { auditor, finders, issues, coverage, blockingQuestions, audited } = evidence;
  const questions = blockingQuestions === 0 ? [] : [`Still open: ${plural(blockingQuestions, "blocking question")} only a person can answer.`];
  if (!audited) return ["This plan comes from a request, not from an audit: no reported defect stands behind its tasks.", ...questions];
  const checked = auditor === "scripted"
    ? `Checked: no model checked any of the ${plural(issues.total, "issue")}. A script only compared the quoted line with the file.`
    : `Checked: of ${plural(issues.total, "issue")} reported, a model confirmed ${issues.confirmed} by reading the code, rejected ${issues.rejected} and could not settle ${issues.unsettled}. ${issues.acceptedUnchecked + issues.notChecked} had no such check${issues.acceptedUnchecked === 0 ? "" : `, ${issues.acceptedUnchecked} of them accepted without one`}. A confirmed issue is a reading, not a test.`;
  return [`Found by: ${auditor === "scripted" ? "rule-based detectors. No model read the project." : finders.length === 0 ? "the run does not say which models." : `${finders.join(", ")}.`}`, checked,
    coverage.complete === true && coverage.partsNotRead === 0 ? "Coverage: every part in scope was read." : coverage.complete === null ? "Coverage: not recorded."
      : `Coverage: not complete${coverage.partsNotRead === 0 ? "" : `, ${plural(coverage.partsNotRead, "part")} not read in full`}.`, ...questions];
}

/** One sentence on the folder's origin, for the agent's instructions. */
export function evidenceSentence(evidence: PlanEvidence): string {
  const { auditor, issues, audited } = evidence;
  if (!audited) return "It was written by arbitra from a request, not from an audit.";
  if (auditor === "scripted") return `It was written by arbitra from a scripted example: ${auditedBy(evidence).replace(/^R/u, "r")}, and no model checked any of the ${plural(issues.total, "issue")}. Treat every issue as unproven.`;
  return `It was written by arbitra. ${auditedBy(evidence)}, and a model confirmed ${issues.confirmed} of the ${plural(issues.total, "reported issue")} by reading the code; README.md says what was not checked. Reading is not a test, so prove each defect first.`;
}
