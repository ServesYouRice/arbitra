import { clustersFrom, deterministicClusteringStrategy, find, isLikelyPair, mergeParent, parentFrom, SAME_ANSWER_SIGNAL } from "./deterministic.js";
import type { AmbiguousPair, ClusterOperation, ClusteringMetrics, ClusteringResult, ClusteringStrategy, ClusterRelationship, ValidatedClusterInput } from "./types.js";

/** Null means no usable answer. It is neither a merge nor an instruction to keep separate. */
export interface SemanticClusteringDecision { readonly relationship: ClusterRelationship | null; readonly inputTokens: number | null; readonly outputTokens: number | null; readonly cost: number | null }
export interface SemanticClusteringPair { readonly left: ValidatedClusterInput; readonly right: ValidatedClusterInput; readonly signals: readonly string[] }
export interface SemanticClusteringRuntime { readonly capability: "fast" | "balanced"; classify(pair: SemanticClusteringPair): Promise<SemanticClusteringDecision>;
  /** Optional: classifies several pairs in as few calls as the runtime can. Decisions come back in pair order, with the number of calls made. */
  classifyMany?(pairs: readonly SemanticClusteringPair[]): Promise<{ readonly decisions: readonly SemanticClusteringDecision[]; readonly calls: number }> }
/** The most likely duplicates `escalateLikely` classifies, unless `maximumEscalatedPairs` asks for more. A pair costs
 * little in a batch and a duplicate left in costs a verification question and a task of its own. Observed (the
 * property-management app's run, November 2026): merging took 0.54M tokens and 4 minutes under a ceiling of 300 and
 * left near-duplicates among 634 confirmed issues, and each question after it took 179,000 tokens. At that rate 1,000
 * pairs are about 1.8M; were every one of two files, sent whole, about 4.5M, which 25 merges pay for. */
export const MAXIMUM_LIKELY_PAIRS = 1_000;
/** Pairs two findings of one answer form are classified only while the pairs asked are fewer than this. An auditor
 * lists a defect once, so they are rarely duplicates (one in 332 in the runs counted by November 1, 2026), and there can be many: 50 findings on
 * one line made 1,225 such pairs, about 370,000 output tokens budgeted at 300 a pair. */
export const MAXIMUM_SAME_ANSWER_PAIRS = 300;
/** `escalateLikely`: every likely duplicate (`isLikelyPair`: the structural rule would join the two, they cite
 * overlapping lines or they read alike) is classified too, beyond `maximumEscalatedPairs`, up to `maximumLikelyPairs`
 * (default `MAXIMUM_LIKELY_PAIRS`) in all, and those of one answer up to `MAXIMUM_SAME_ANSWER_PAIRS`. */
export interface ClusterOptions { readonly strategy?: ClusteringStrategy; readonly semantic?: SemanticClusteringRuntime; readonly maximumEscalatedPairs?: number; readonly escalateLikely?: boolean; readonly maximumLikelyPairs?: number }

export async function cluster(findings: readonly ValidatedClusterInput[], options: ClusterOptions = {}): Promise<ClusteringResult> {
  const strategy = options.strategy ?? deterministicClusteringStrategy;
  // With the likely pairs escalated, the structural rule proposes its pairs to the semantic check instead of joining them.
  const base = strategy.cluster(findings, { proposeStructural: options.escalateLikely === true && options.semantic !== undefined }); const bound = options.maximumEscalatedPairs ?? 0;
  const ceiling = options.maximumLikelyPairs ?? MAXIMUM_LIKELY_PAIRS;
  if (!Number.isSafeInteger(bound) || bound < 0 || !Number.isSafeInteger(ceiling) || ceiling < 0) throw new Error("INVALID_CLUSTERING_ESCALATION_LIMIT");
  // The likely pairs come first, those of one answer after the others, each most promising first, so a ceiling leaves
  // out the weakest. A pair left out is not merged: its findings reach verification as separate candidates. No stage
  // after verification merges accepted issues by the lines they cite; only a peer review round, where the run has one,
  // may still join them.
  const parent = parentFrom(base.clusters);
  const eligible = options.semantic === undefined ? [] : base.ambiguousPairs.filter(pair => find(parent, pair.leftId) !== find(parent, pair.rightId));
  const leading = (counts: (pair: AmbiguousPair) => boolean): number => { const end = eligible.findIndex((pair) => !counts(pair)); return end < 0 ? eligible.length : end; };
  const maximum = options.escalateLikely === true
    ? Math.max(bound, Math.min(ceiling, leading((pair) => isLikelyPair(pair) && !pair.signals.includes(SAME_ANSWER_SIGNAL))), Math.min(ceiling, MAXIMUM_SAME_ANSWER_PAIRS, leading(isLikelyPair)))
    : bound;
  const byId = new Map(base.findings.map((finding) => [finding.finding.sourceFindingId, finding])); const operations: ClusterOperation[] = [...base.operations]; const pairs: AmbiguousPair[] = [];
  // Keep the original pair objects so skipped rows cannot shift a decision to a different pair.
  const selected = eligible.slice(0, maximum);
  const escalated: SemanticClusteringPair[] = [];
  for (const pair of selected) {
    const left = byId.get(pair.leftId);
    const right = byId.get(pair.rightId);
    if (left === undefined || right === undefined) throw new Error(`AMBIGUOUS_PAIR_FINDING_MISSING:${pair.leftId}:${pair.rightId}`);
    escalated.push({ left, right, signals: pair.signals });
  }
  let decisions: readonly SemanticClusteringDecision[] = []; let calls = 0;
  if (options.semantic?.classifyMany !== undefined && escalated.length > 1) {
    const many = await options.semantic.classifyMany(escalated);
    if (many.decisions.length !== escalated.length) throw new Error("SEMANTIC_CLUSTERING_DECISION_COUNT_MISMATCH");
    decisions = many.decisions; calls = many.calls;
  } else if (options.semantic !== undefined) {
    const single: SemanticClusteringDecision[] = [];
    for (const pair of escalated) { single.push(await options.semantic.classify(pair)); calls += 1; }
    decisions = single;
  }
  let tokens: number | null = 0; let cost: number | null = 0;
  const byPair = new Map(selected.map((pair, index) => [pair, decisions[index]]));
  const separate = selected.filter(pair => {
    const relationship = byPair.get(pair)?.relationship;
    return relationship != null && relationship !== "same_root_cause";
  });
  // Read both roots again after every union. A later positive decision may bridge a negative pair indirectly.
  const canJoin = (left: string, right: string) => left !== right && !separate.some(pair => {
    const a = find(parent, pair.leftId);
    const b = find(parent, pair.rightId);
    return a === left && b === right || a === right && b === left;
  });
  for (const pair of base.ambiguousPairs) {
    const decision = byPair.get(pair);
    if (decision === undefined) { pairs.push(pair); continue; }
    tokens = tokens === null || decision.inputTokens === null || decision.outputTokens === null ? null : tokens + decision.inputTokens + decision.outputTokens; cost = cost === null || decision.cost === null ? null : cost + decision.cost;
    pairs.push(Object.freeze({ ...pair, relationship: decision.relationship }));
    if (decision.relationship === "same_root_cause" && canJoin(find(parent, pair.leftId), find(parent, pair.rightId))) { mergeParent(parent, pair.leftId, pair.rightId); operations.push(Object.freeze({ type: "merge", sourceFindingIds: Object.freeze([pair.leftId, pair.rightId]), reason: "semantic" })); }
  }
  const metrics: ClusteringMetrics = Object.freeze({ deterministicPairsResolved: base.deterministicPairsResolved, escalatedPairs: decisions.length, semanticClusteringCalls: calls, semanticClusteringTokens: tokens, semanticClusteringCost: cost === null ? null : Math.round(cost * 1_000_000) / 1_000_000 });
  return Object.freeze({ clusters: clustersFrom(parent), ambiguousPairs: Object.freeze(pairs), operations: Object.freeze(operations), metrics });
}

export function recordSplit(result: ClusteringResult, sourceFindingId: string, candidateIds: readonly string[], reason: string): ClusteringResult {
  if (candidateIds.length < 2 || new Set(candidateIds).size !== candidateIds.length) throw new Error("INVALID_CLUSTER_SPLIT");
  const containing = result.clusters.find(({ sourceFindingIds }) => sourceFindingIds.includes(sourceFindingId)); if (containing === undefined) throw new Error(`UNKNOWN_CLUSTER_FINDING:${sourceFindingId}`);
  const remaining = containing.sourceFindingIds.filter((id) => id !== sourceFindingId); const replacements = candidateIds.map((candidateId) => Object.freeze({ clusterId: candidateId, sourceFindingIds: Object.freeze([sourceFindingId]) }));
  const clusters = [...result.clusters.filter((cluster) => cluster !== containing), ...(remaining.length === 0 ? [] : [Object.freeze({ ...containing, sourceFindingIds: Object.freeze(remaining) })]), ...replacements];
  return Object.freeze({ ...result, clusters: Object.freeze(clusters), operations: Object.freeze([...result.operations, Object.freeze({ type: "split" as const, sourceFindingId, candidateIds: Object.freeze([...candidateIds]), reason })]) });
}
