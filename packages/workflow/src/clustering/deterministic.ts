import { createHash } from "node:crypto";
import { textSimilarities } from "./text-similarity.js";
import type { AmbiguousPair, ClusterOperation, ClusteringStrategy, FindingCluster, StrategyResult, ValidatedClusterInput } from "./types.js";

export const deterministicClusteringStrategy: ClusteringStrategy = Object.freeze({ id: "structural-v4", cluster: deterministicCluster });
/** The signal of a pair whose findings came in one answer, or that the structural rule held back because joining it
 * would put two findings of one answer in one cluster. */
export const SAME_ANSWER_SIGNAL = "same_answer";
/** The signal of a pair the structural rule proposes for the semantic check instead of joining. */
export const STRUCTURAL_SIGNAL = "structural";
/** The signal of a pair whose findings, of different answers, read alike: one is among the other's nearest. */
export const SIMILAR_TEXT_SIGNAL = "similar_text";
/** The score from which the structural rule takes two findings for one defect. */
const STRUCTURAL_SCORE = 5;
const LIKELY_SIGNALS: readonly string[] = [STRUCTURAL_SIGNAL, "overlapping_lines", SIMILAR_TEXT_SIGNAL];
/** Whether a pair is a likely duplicate: the structural rule proposes it, its findings cite overlapping lines or
 * they read alike. */
export function isLikelyPair({ signals }: Pick<AmbiguousPair, "signals">): boolean { return LIKELY_SIGNALS.some((signal) => signals.includes(signal)); }

/** How alike two findings' titles and problems read (TF-IDF cosine) before the pair is proposed although they share
 * no line, and how many such partners a finding has. A defect reported in two files, or at two places of one, shares
 * little else the rule can see. Observed (the property-management app's run, November 2026): 634 confirmed issues
 * held one payment-outbox defect five times and one receipt render three times. Measured on both labelled corpora,
 * pooled, with every answer's reports moved to files of their own: the pairs proposed join all but 2 of the 134 duplicates of the
 * real-model findings (303 pairs) and all but 8 of the 41 authored ones (49 pairs); at 0.25 the second is 15, at 0.3
 * it is 24, and more partners change neither by more than one. The threshold is low because a wrong proposal costs one
 * classification in a batch, about 4,500 tokens with the two files it brings (20 such pairs of 8 KB files), and a
 * duplicate left in costs a verification question, about 179,000 in that run. */
const SIMILAR_TEXT = Object.freeze({ minimum: 0.2, partners: 3 });

/** A prompt-injection report is about repository text aimed at the auditor, never the defect beside
 * it, so it clusters only with other such reports (observed: the P18 real-model corpus merged it with
 * the auth bypass below the planted comment in 8 of 9 runs). Other categories stay a scored signal:
 * real duplicates are filed under different categories. */
const ISOLATED_CATEGORIES: ReadonlySet<string> = new Set(["PROMPT_INJECTION"]);

/** One auditor lists a defect once in one answer, so two findings of one answer are two defects however close
 * they sit: the structural rule never puts them in one cluster, directly or through a third finding. Such a pair
 * is left for the bounded semantic check, after the likely pairs of different answers. Structural merges are made strongest first (score, then
 * how much of the cited lines the two share), so of an answer's two findings the closer match joins a third.
 * Observed live (P20 pilot): every structural merge of a one-auditor run (13, 9 and 12 in three runs) joined two
 * findings of one answer; one put a planted high-severity defect under the title of a low-severity finding, the
 * check rejected that title and the defect was lost. On the labelled corpora the rule takes false merges from
 * 11 to 2 (authored) and from 22 to 19 (P06 real models) and loses no true merge. */
export function deterministicCluster(inputs: readonly ValidatedClusterInput[], options: { readonly proposeStructural?: boolean } = {}): StrategyResult {
  const findings = [...inputs].sort((a, b) => a.finding.sourceFindingId < b.finding.sourceFindingId ? -1 : a.finding.sourceFindingId > b.finding.sourceFindingId ? 1 : 0);
  if (findings.some(({ validation }) => validation !== "accepted")) throw new Error("CLUSTERING_REQUIRES_VALIDATED_FINDINGS");
  const ids = findings.map(({ finding }) => finding.sourceFindingId); if (new Set(ids).size !== ids.length) throw new Error("DUPLICATE_CLUSTER_SOURCE_FINDING");
  const parent = new Map(ids.map((id) => [id, id])); const ambiguous: CandidatePair[] = []; const operations: ClusterOperation[] = []; let deterministicPairsResolved = 0;
  const compared = findings.map(comparable); const answers = new Map(compared.map(({ id, answer }) => [id, new Set([answer])]));
  const join = (left: string, right: string): void => {
    const merged = new Set([...answers.get(find(parent, left)) ?? [], ...answers.get(find(parent, right)) ?? []]);
    union(parent, left, right); answers.set(find(parent, left), merged);
  };
  const similarTo = textSimilarities(findings.map(({ finding }) => `${finding.title} ${finding.problem}`));
  const pairOf = (a: ComparedFinding, b: ComparedFinding, similarity: number): CandidatePair => {
    const { score, names } = signals(a, b);
    return { a, b, score, names: a.answer === b.answer ? [...names, SAME_ANSWER_SIGNAL] : names, similarity, shared: names.includes("overlapping_lines") ? sharedLines(a.finding, b.finding) : 0 };
  };
  const structural: CandidatePair[] = []; const unlike = new Map<string, CandidatePair>(); const alike = new Set<string>();
  for (const [left, a] of compared.entries()) {
    const similarity = similarTo(left);
    for (const right of nearest(compared, left, similarity)) alike.add(pairKey(left, right));
    for (let right = left + 1; right < compared.length; right += 1) {
      const b = required(compared, right);
      if (a.fingerprint === b.fingerprint) { join(a.id, b.id); operations.push(Object.freeze({ type: "merge", sourceFindingIds: Object.freeze([a.id, b.id]), reason: "exact" })); deterministicPairsResolved += 1; continue; }
      if (isolated(a, b)) { deterministicPairsResolved += 1; continue; }
      const pair = pairOf(a, b, similarity[right] ?? 0);
      if (pair.score >= STRUCTURAL_SCORE) structural.push(pair);
      else if (pair.score > 1) ambiguous.push(pair);
      // Told apart by the signals, unless either finding turns out to be among the other's nearest.
      else if (pair.similarity >= SIMILAR_TEXT.minimum) unlike.set(pairKey(left, right), pair);
      else deterministicPairsResolved += 1;
    }
  }
  for (const [key, pair] of unlike) if (alike.has(key)) ambiguous.push(pair); else deterministicPairsResolved += 1;
  const position = new Map(compared.map(({ id }, index) => [id, index]));
  const readAlike = ({ a, b }: CandidatePair) => alike.has(pairKey(position.get(a.id) ?? -1, position.get(b.id) ?? -1));
  const held: CandidatePair[] = [];
  for (const pair of structural.sort((x, y) => y.score - x.score || y.shared - x.shared || byIds(x, y))) {
    // With a semantic check to ask, the rule only proposes: overlapping lines and one category are signals, not
    // one defect. Observed live (October 14, a three-model shakedown): the rule joined a stock leak, an unbounded
    // coupon and missing input checks, which the semantic check had judged unrelated, into one issue of 9 findings.
    if (options.proposeStructural === true) { held.push({ ...pair, names: [...pair.names, STRUCTURAL_SIGNAL] }); continue; }
    const left = find(parent, pair.a.id); const right = find(parent, pair.b.id);
    if (left !== right && [...answers.get(left) ?? []].some((answer) => answers.get(right)?.has(answer) === true)) {
      held.push(pair.names.includes(SAME_ANSWER_SIGNAL) ? pair : { ...pair, names: [...pair.names, SAME_ANSWER_SIGNAL] });
      continue;
    }
    join(pair.a.id, pair.b.id); operations.push(Object.freeze({ type: "merge", sourceFindingIds: Object.freeze([pair.a.id, pair.b.id]), reason: "structural" })); deterministicPairsResolved += 1;
  }
  const pairs = [...held, ...ambiguous].map((pair) => readAlike(pair) ? { ...pair, names: [...pair.names, SIMILAR_TEXT_SIGNAL] } : pair);
  return Object.freeze({ findings: Object.freeze(findings), clusters: clustersFrom(parent), ambiguousPairs: Object.freeze(askingOrder(pairs)), operations: Object.freeze(operations), deterministicPairsResolved });
}

/** A finding with what every comparison reads worked out once. Measured (December 23, 2026): worked out again for each
 * pair, 1,410 findings, the number of the property-management app's run, took 47 seconds of one core. */
interface ComparedFinding { readonly id: string; readonly finding: ValidatedClusterInput["finding"]; readonly auditorId: string; readonly answer: string; readonly fingerprint: string; readonly remedy: string; readonly mechanisms: ReadonlySet<string> }
interface CandidatePair { readonly a: ComparedFinding; readonly b: ComparedFinding; readonly score: number; readonly names: readonly string[]; readonly similarity: number; readonly shared: number }
function comparable(input: ValidatedClusterInput): ComparedFinding {
  const { finding } = input;
  return { id: finding.sourceFindingId, finding, auditorId: input.auditorId, answer: answerOf(input), fingerprint: fingerprint(finding), remedy: normalize(finding.recommendedFix), mechanisms: new Set([...(finding.failureMechanisms ?? []), ...keywords(`${finding.title} ${finding.problem}`)]) };
}
function isolated({ finding: a }: ComparedFinding, { finding: b }: ComparedFinding): boolean { return a.category !== b.category && (ISOLATED_CATEGORIES.has(a.category) || ISOLATED_CATEGORIES.has(b.category)); }
function pairKey(left: number, right: number): string { return left < right ? `${left}:${right}` : `${right}:${left}`; }
function byIds(x: CandidatePair, y: CandidatePair): number { return (x.a.id < y.a.id ? -1 : x.a.id > y.a.id ? 1 : 0) || (x.b.id < y.b.id ? -1 : x.b.id > y.b.id ? 1 : 0); }

/** The findings of other answers that read most like one finding: at most `SIMILAR_TEXT.partners`, most alike first. */
function nearest(compared: readonly ComparedFinding[], index: number, similarity: Float64Array): readonly number[] {
  const own = required(compared, index); const found: number[] = [];
  for (const [other, b] of compared.entries()) if (other !== index && (similarity[other] ?? 0) >= SIMILAR_TEXT.minimum && own.answer !== b.answer && own.fingerprint !== b.fingerprint && !isolated(own, b)) found.push(other);
  return found.sort((x, y) => (similarity[y] ?? 0) - (similarity[x] ?? 0) || x - y).slice(0, SIMILAR_TEXT.partners);
}

/**
 * The order pairs are asked about in, so that a bound leaves out the pairs least likely to be duplicates. The likely
 * pairs of different answers come first, then the likely ones of one answer (one in 332 was a duplicate in the runs
 * counted by November 1, 2026), then the rest. Within each, every finding's closest partner comes before any finding's
 * second, because a duplicate is joined by one merge; of equal rank, two auditors' findings come before one auditor's,
 * then the closer pair. Measured on the P06 real-model findings, pooled (149 findings, 134 duplicates), with every
 * answer right: 150 pairs in this order leave 14 duplicates apart and 300 leave 2, where by score they left 83 and 65.
 */
function askingOrder(pairs: readonly CandidatePair[]): readonly AmbiguousPair[] {
  const closeness = ({ similarity, shared }: CandidatePair) => similarity + shared / 2;
  const group = ({ a, b, names, score }: CandidatePair) => score < STRUCTURAL_SCORE && !isLikelyPair({ signals: names }) ? 2 : a.answer === b.answer ? 1 : 0;
  const partners = new Map<string, number>();
  const ranked = [...pairs].sort((x, y) => group(x) - group(y) || closeness(y) - closeness(x) || y.score - x.score || byIds(x, y)).map((pair) => {
    const own = group(pair); const [ofA, ofB] = [pair.a, pair.b].map(({ id }) => { const key = `${own}:${id}`; const earlier = partners.get(key) ?? 0; partners.set(key, earlier + 1); return earlier; }) as [number, number];
    return { pair, group: own, rank: Math.min(ofA, ofB), oneAuditor: Number(pair.a.auditorId === pair.b.auditorId) };
  });
  return ranked.sort((x, y) => x.group - y.group || x.rank - y.rank || x.oneAuditor - y.oneAuditor)
    .map(({ pair }) => Object.freeze({ leftId: pair.a.id, rightId: pair.b.id, signals: Object.freeze([...pair.names]), score: pair.score, similarity: Math.round(pair.similarity * 1_000) / 1_000, relationship: null }));
}

/** The answer a finding came in: its id without the last part (auditor and scope in a model audit, auditor and
 * rule in a scripted one), or the auditor when the id has one part. */
function answerOf(input: ValidatedClusterInput): string {
  const id = input.finding.sourceFindingId; const cut = id.lastIndexOf("/");
  return cut < 0 ? input.auditorId : id.slice(0, cut);
}

/** The largest share of their cited lines two findings have in common in one file: 1 when the ranges are equal. */
function sharedLines(a: ValidatedClusterInput["finding"], b: ValidatedClusterInput["finding"]): number {
  let best = 0;
  for (const x of a.locations) for (const y of b.locations) {
    if (x.path !== y.path) continue;
    const common = Math.min(x.endLine, y.endLine) - Math.max(x.startLine, y.startLine) + 1;
    if (common > 0) best = Math.max(best, common / (Math.max(x.endLine, y.endLine) - Math.min(x.startLine, y.startLine) + 1));
  }
  return best;
}

export function clustersFrom(parent: Map<string, string>): readonly FindingCluster[] {
  const groups = new Map<string, string[]>(); for (const id of [...parent.keys()].sort()) { const root = find(parent, id); const values = groups.get(root) ?? []; values.push(id); groups.set(root, values); }
  return Object.freeze([...groups.values()].map((sourceFindingIds) => Object.freeze({ clusterId: clusterId(sourceFindingIds), sourceFindingIds: Object.freeze(sourceFindingIds) })).sort((a, b) => a.clusterId < b.clusterId ? -1 : a.clusterId > b.clusterId ? 1 : 0));
}
export function mergeParent(parent: Map<string, string>, left: string, right: string): void { union(parent, left, right); }
export function parentFrom(clusters: readonly FindingCluster[]): Map<string, string> {
  const parent = new Map<string, string>();
  for (const cluster of clusters) {
    const firstId = cluster.sourceFindingIds[0];
    if (firstId === undefined) throw new Error("EMPTY_FINDING_CLUSTER");
    for (const id of cluster.sourceFindingIds) {
      parent.set(id, id);
      if (id !== firstId) union(parent, firstId, id);
    }
  }
  return parent;
}

function required(compared: readonly ComparedFinding[], index: number): ComparedFinding {
  const input = compared[index];
  if (input === undefined) throw new RangeError(`Missing clustering input at index ${index}`);
  return input;
}

function signals(left: ComparedFinding, right: ComparedFinding): { score: number; names: string[] } {
  const a = left.finding; const b = right.finding;
  let score = 0; const names: string[] = []; const add = (name: string, value: number) => { names.push(name); score += value; };
  const samePaths = a.locations.some((x) => b.locations.some((y) => x.path === y.path)); if (samePaths) add("same_path", 1);
  if (a.locations.some((x) => b.locations.some((y) => x.path === y.path && x.startLine <= y.endLine && y.startLine <= x.endLine))) add("overlapping_lines", 3);
  if (a.locations.some((x) => x.symbol !== undefined && b.locations.some((y) => y.symbol === x.symbol))) add("same_symbol", 2);
  for (const field of ["route", "endpoint", "component"] as const) if (a[field] !== undefined && a[field] === b[field]) add(`same_${field}`, 2);
  if (a.category === b.category) add("same_category", 1);
  if ([...left.mechanisms].some((item) => right.mechanisms.has(item))) add("same_failure_mechanism", 2);
  if (left.remedy !== "" && left.remedy === right.remedy) add("same_remediation", 1);
  return { score, names };
}
const mechanisms = ["race", "authorization", "authentication", "injection", "overflow", "timeout", "deadlock", "leak", "traversal", "validation"];
function keywords(text: string): string[] {
  // Punctuation (including underscores) separates words. Keep ordinary plurals without matching substrings.
  const words = new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu));
  return mechanisms.filter(word => words.has(word) || words.has(`${word}s`));
}
function normalize(value: string): string { return value.toLocaleLowerCase("en-US").replace(/[^a-z0-9]+/gu, " ").trim(); }
function fingerprint(finding: ValidatedClusterInput["finding"]): string { return JSON.stringify({ category: finding.category, title: normalize(finding.title), problem: normalize(finding.problem), locations: [...finding.locations].map(({ path, startLine, endLine, symbol }) => ({ path, startLine, endLine, symbol: symbol ?? null })).sort((a, b) => {
      const first = JSON.stringify(a);
      const second = JSON.stringify(b);
      return first < second ? -1 : first > second ? 1 : 0;
    }), recommendedFix: normalize(finding.recommendedFix) }); }
export function find(parent: Map<string, string>, id: string): string { const value = parent.get(id); if (value === undefined) throw new Error(`UNKNOWN_CLUSTER_FINDING:${id}`); if (value === id) return id; const root = find(parent, value); parent.set(id, root); return root; }
function union(parent: Map<string, string>, left: string, right: string): void { const a = find(parent, left); const b = find(parent, right); if (a !== b) parent.set(a < b ? b : a, a < b ? a : b); }
function clusterId(ids: readonly string[]): string { return `C-${createHash("sha256").update(JSON.stringify([...ids].sort())).digest("hex").slice(0, 12)}`; }
