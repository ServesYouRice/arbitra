/**
 * How many real issues a run's finders probably missed, from how far their lists overlap: the count that wildlife
 * surveys make from animals caught twice (capture–recapture). Finders who mostly find the same issues have found most
 * of what there is; finders whose lists hardly meet have each seen a small part of it.
 *
 * With `a_i` the confirmed issues finder i alone found and `m_ij` those that i and j found and no other did, the issues
 * nobody found number about `Σ a_i·a_j / (1 + Σ m_ij)` over the pairs of finders. For two finders this is Chapman's
 * estimator (1951), and it holds however unequal the finders are.
 *
 * It is a rough number, wrong in two known ways. Issues that every model finds hard hardly show in it, so it is likely
 * too low: on simulated projects whose issues differ widely in how hard they are it gave about a third of the truth,
 * and the truth itself where they do not differ. So no range is given: one for chance alone left the truth out there.
 * And an issue that merging left as two counts as found alone twice, which makes it too high: a property-management
 * app's 634 confirmed issues (November 2026), only 49 of them shared and several standing more than once, give 1,500
 * missed. A run that seems to have missed more than it found is therefore given no number.
 *
 * Finders that share nothing with the others, not even through a third, say nothing about what those missed. The count
 * is then made from the group that shares the most, and what the rest found is taken off it, as an issue a later step
 * found is. Where they found more than the group is said to have missed, the count is wrong, and no number is given.
 *
 * On the audits of October 21 to November 11, 2026 the found issues come to 74 to 91% of the total by this count on
 * seven projects, and to 65 and 60% on two (docs/qa/real-runs.md).
 *
 * This module imports nothing, so the web app says it in the same words.
 */

/** With fewer issues than this found by more than one finder the count is not dependable (Robson and Regier, 1964). */
export const MINIMUM_SHARED = 7;

export type MissedEstimate =
  /** `missed` real issues more, where `shared` were found by more than one finder. */
  | { readonly status: "estimated"; readonly missed: number; readonly shared: number }
  /** By this count more were missed than found, where it is too unsure for a number. */
  | { readonly status: "mostly_missed"; readonly shared: number }
  | { readonly status: "too_few_shared"; readonly shared: number }
  /** Some finders share no issue with the others, and what they found does not fit the others' overlap. */
  | { readonly status: "unconnected"; readonly shared: number }
  /** Fewer than two finders found a confirmed issue, so there is nothing to compare. */
  | { readonly status: "one_finder" };

/**
 * `finders` holds, for each confirmed issue, the finders that reported it on their own, in discovery. An empty entry is
 * an issue a later step added (peer review, the variant search): the finders missed it, and the run found it all the same.
 */
export function missedEstimate(finders: readonly (readonly string[])[]): MissedEstimate {
  const found = finders.map((ids) => [...new Set(ids)]).filter((ids) => ids.length > 0);
  if (new Set(found.flat()).size < 2) return Object.freeze({ status: "one_finder" });
  const shared = found.filter((ids) => ids.length > 1).length;
  if (shared < MINIMUM_SHARED) return Object.freeze({ status: "too_few_shared", shared });
  const group = mostSharing(found);
  const grouped = found.filter(([finder]) => finder !== undefined && group.has(finder));
  if (grouped.filter((ids) => ids.length > 1).length < MINIMUM_SHARED) return Object.freeze({ status: "unconnected", shared });
  const alone = new Map<string, number>();
  for (const [finder, ...others] of grouped) if (finder !== undefined && others.length === 0) alone.set(finder, (alone.get(finder) ?? 0) + 1);
  const counts = [...alone.values()];
  const total = counts.reduce((sum, count) => sum + count, 0);
  // The sum of a_i·a_j over the pairs, from the square of the whole.
  const products = (total ** 2 - counts.reduce((sum, count) => sum + count ** 2, 0)) / 2;
  const unseen = products / (1 + grouped.filter((ids) => ids.length === 2).length);
  if (Math.round(unseen) < found.length - grouped.length) return Object.freeze({ status: "unconnected", shared });
  const missed = Math.max(0, Math.round(unseen - (finders.length - grouped.length)));
  return Object.freeze(missed > finders.length ? { status: "mostly_missed", shared } : { status: "estimated", missed, shared });
}

/** Of the groups of finders that share issues, directly or through another finder, the one that shares the most. */
function mostSharing(found: readonly (readonly string[])[]): ReadonlySet<string> {
  let groups: { readonly finders: ReadonlySet<string>; readonly shared: number }[] = [];
  for (const ids of found) {
    const met = groups.filter(({ finders }) => ids.some((id) => finders.has(id)));
    const joined = { finders: new Set([...ids, ...met.flatMap(({ finders }) => [...finders])]), shared: met.reduce((sum, { shared }) => sum + shared, ids.length > 1 ? 1 : 0) };
    groups = [...groups.filter((group) => !met.includes(group)), joined];
  }
  return groups.reduce((most, group) => group.shared > most.shared ? group : most, { finders: new Set<string>(), shared: 0 }).finders;
}

/** The estimate as the Summary, the Evaluation tab and the text report say it, for a run that confirmed `confirmed` issues. */
export function missedWords(estimate: MissedEstimate, confirmed: number): { readonly headline: string; readonly note: string } {
  if (estimate.status === "one_finder") return { headline: "No estimate for this run", note: "It compares the confirmed issues of at least two models, and this run has those of fewer." };
  const { shared } = estimate;
  const overlap = `${shared === 0 ? "none" : shared.toLocaleString("en")} of the ${confirmed.toLocaleString("en")} confirmed issues ${shared === 1 ? "was" : "were"} found by more than one model`;
  if (estimate.status === "too_few_shared") return { headline: "No estimate for this run", note: `It compares what the models found, and ${overlap}. It takes ${MINIMUM_SHARED} to tell.` };
  if (estimate.status === "unconnected") return { headline: "No estimate for this run", note: "It compares what the models found, and here some of them share no confirmed issue with the others, so there is too little to compare." };
  if (estimate.status === "mostly_missed") return { headline: "Perhaps more were missed than found", note: `Only ${overlap}, too few to put a number on the rest. Either much is still hidden, or some issues are listed twice.` };
  const headline = estimate.missed === 0 ? "By this count, none was missed" : `About ${roughly(estimate.missed)} more ${estimate.missed === 1 ? "was" : "were"} probably missed`;
  return { headline, note: `A rough count from how far the models' lists overlap: ${overlap}. The true number may be much higher, because an issue every model overlooks leaves no trace.` };
}

/** 8, 45, 190: no more digits than the count can bear. */
export function roughly(count: number): string {
  if (count < 10) return String(count);
  const step = count < 100 ? 5 : 10 ** (Math.floor(Math.log10(count)) - 1);
  return (Math.round(count / step) * step).toLocaleString("en");
}
