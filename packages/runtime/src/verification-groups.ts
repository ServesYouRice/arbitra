/**
 * Which verification questions share a call, from `targeted-verification` 1.2.0 (`verification.maxQuestionsPerCall` of 2
 * or 3). A question's first call carries the whole files its claim cites, and that call is most of what the question
 * costs. Measured (a property-management app, November 2026; 691 questions): 48 KB of cited files a question, each
 * file sent 5.3 times. Questions that cite the same files can read them once, but only when what they share outweighs
 * what each adds: papers measured lower accuracy when unrelated problems share a prompt (docs/research.md), so a
 * question joins a call only over source it would have read anyway.
 *
 * The rule has no model in it and no clock: the same questions in the same order give the same groups.
 */
export interface GroupableQuestion {
  readonly candidateId: string;
  /** The model profile that answers it; a call has one checker. */
  readonly checker: string;
  readonly locations: readonly { readonly path: string; readonly startLine: number; readonly endLine: number }[];
}

/** The most characters of source a group of verification questions reads by itself: about four of the P20 projects'
 * larger files. A question reads the files its claim cites (two on average there), so a group of three stays near
 * what one question read before questions were grouped. */
export const VERIFICATION_GROUP_SOURCE_CHARACTERS = 60_000;

/** The share of the files two questions would read together that both cite, by size, from which they may share a call. */
export const MINIMUM_SHARED_SHARE = 0.5;

/** The files a question cites, in path order, and the one it cites the most lines of (the first by path among equals). */
export function citedFiles(locations: GroupableQuestion["locations"]): { readonly paths: readonly string[]; readonly primary: string | undefined } {
  const lines = new Map<string, number>();
  for (const { path, startLine, endLine } of locations) lines.set(path, (lines.get(path) ?? 0) + Math.max(1, endLine - startLine + 1));
  const paths = [...lines.keys()].sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
  let primary: string | undefined;
  for (const path of paths) if (primary === undefined || (lines.get(path) ?? 0) > (lines.get(primary) ?? 0)) primary = path;
  return { paths, primary };
}

export interface VerificationGroupOptions<T> {
  /** The most questions one call answers. */
  readonly perCall: number;
  /** A cited file's size; every caller counts alike (characters or bytes). */
  readonly fileSize: (path: string) => number;
  /** What a call carries for these questions' cited files: by default their whole files, each once. */
  readonly sourceSize?: (questions: readonly T[]) => number;
  /** The most a group's source may add up to. A question that alone carries more starts a group all the same, and
   * takes only questions that add nothing to it. */
  readonly maximumSourceSize: number;
  /** Whether a call with these questions can be sent. */
  readonly fits?: (questions: readonly T[]) => Promise<boolean> | boolean;
}

/**
 * The groups, each in the questions' order, in the order of their first question. A group starts with the first
 * question not yet grouped and takes, of the later ones its checker answers, those whose cited files strongly overlap
 * what the call already reads (`MINIMUM_SHARED_SHARE`): a question with the same primary file first, then by how much
 * is shared, then by position. Every question is in exactly one group; one with nothing to share stays alone.
 */
export async function verificationGroups<T extends GroupableQuestion>(questions: readonly T[], options: VerificationGroupOptions<T>): Promise<T[][]> {
  const cited = new Map(questions.map((question) => [question.candidateId, citedFiles(question.locations)]));
  if (cited.size !== questions.length) throw new Error("VERIFICATION_GROUPS_DUPLICATE_QUESTION");
  const pathsOf = (question: T) => cited.get(question.candidateId)?.paths ?? [];
  const sizeOf = (paths: Iterable<string>) => { let sum = 0; for (const path of paths) sum += options.fileSize(path); return sum; };
  const sourceSize = options.sourceSize ?? ((group: readonly T[]) => sizeOf(new Set(group.flatMap(pathsOf))));
  const position = new Map(questions.map((question, index) => [question.candidateId, index]));
  const inOrder = (group: readonly T[]) => [...group].sort((a, b) => (position.get(a.candidateId) ?? 0) - (position.get(b.candidateId) ?? 0));
  const taken = new Set<string>(); const groups: T[][] = [];
  for (const [index, first] of questions.entries()) {
    if (taken.has(first.candidateId)) continue;
    taken.add(first.candidateId);
    const group = [first]; const files = new Set(pathsOf(first));
    const primary = cited.get(first.candidateId)?.primary;
    const bound = Math.max(options.maximumSourceSize, sourceSize(group));
    // Candidates that did not fit this group are not tried for it again: the group only grows.
    const refused = new Set<string>();
    while (group.length < options.perCall && files.size > 0) {
      const candidates = questions.slice(index + 1).flatMap((question) => {
        if (taken.has(question.candidateId) || refused.has(question.candidateId) || question.checker !== first.checker) return [];
        const own = pathsOf(question);
        const shared = sizeOf(own.filter((path) => files.has(path)));
        const union = sizeOf(new Set([...files, ...own]));
        const share = union === 0 ? 0 : shared / union;
        return share >= MINIMUM_SHARED_SHARE ? [{ question, share, samePrimary: cited.get(question.candidateId)?.primary === primary }] : [];
      }).sort((a, b) => Number(b.samePrimary) - Number(a.samePrimary) || b.share - a.share || (position.get(a.question.candidateId) ?? 0) - (position.get(b.question.candidateId) ?? 0));
      let joined: T | undefined;
      for (const { question } of candidates) {
        const widened = inOrder([...group, question]);
        if (sourceSize(widened) <= bound && (options.fits === undefined || await options.fits(widened))) { joined = question; break; }
        refused.add(question.candidateId);
      }
      if (joined === undefined) break;
      group.push(joined); taken.add(joined.candidateId); pathsOf(joined).forEach((path) => files.add(path));
    }
    groups.push(inOrder(group));
  }
  return groups;
}

/** One claim's part of a grouped reply: its own answer, or why it has none and is asked again alone. */
export type GroupedAnswer<A> = { readonly answer: A } | { readonly unanswered: string };

/**
 * A grouped reply read claim by claim. A claim has an answer when the reply gives exactly one under its ID that cites
 * only the evidence of its own question, and some unless it abstains. Any other claim is unanswered, with the reason,
 * and is asked again alone: its answer is never taken from another claim's, and the answers that are valid stand.
 */
export function groupedAnswers<A extends { readonly candidateId: string; readonly outcome: string; readonly evidenceIds: readonly string[] }>(candidateIds: readonly string[], answers: readonly A[], knownEvidence: (candidateId: string) => ReadonlySet<string>): readonly GroupedAnswer<A>[] {
  return candidateIds.map((id): GroupedAnswer<A> => {
    const own = answers.filter(({ candidateId }) => candidateId === id);
    const [answer] = own;
    if (answer === undefined) return { unanswered: "VERIFICATION_GROUP_ANSWER_MISSING: the reply gave no answer for this claim" };
    if (own.length > 1) return { unanswered: `VERIFICATION_GROUP_ANSWER_REPEATED: the reply gave ${own.length} answers for this claim` };
    const known = knownEvidence(id);
    if (answer.evidenceIds.some((evidenceId) => !known.has(evidenceId))) return { unanswered: "INVALID_VERIFICATION_EVIDENCE: the answer cites evidence its own question does not supply" };
    if (answer.outcome !== "STILL_NEEDS_VERIFICATION" && answer.evidenceIds.length === 0) return { unanswered: "INVALID_VERIFICATION_EVIDENCE: the answer cites no evidence" };
    return { answer };
  });
}
