/**
 * How alike texts read: the cosine of their TF-IDF word vectors, from 0 (no word in common that tells them apart) to
 * 1. A word counts by how often its text uses it and by how few of the texts do; the texts are counted as one more than
 * they are, so that of two texts alike in every word the words still count. Called with a text's index, the
 * result gives that text's similarity to every text. It reads the words, so it finds a defect reported twice in much
 * the same words, not one described in entirely different ones.
 */
export function textSimilarities(texts: readonly string[]): (index: number) => Float64Array {
  const words = texts.map((text) => text.toLowerCase().match(/[a-z][a-z0-9_]{2,}/gu) ?? []);
  const vectors = words.map((list) => { const counts = new Map<string, number>(); for (const word of list) counts.set(word, (counts.get(word) ?? 0) + 1); return counts; });
  const frequency = new Map<string, number>();
  for (const vector of vectors) for (const word of vector.keys()) frequency.set(word, (frequency.get(word) ?? 0) + 1);
  // By word, the texts that use it with its weight in each, so a text is compared only on the words it has.
  const uses = new Map<string, { readonly text: number; readonly weight: number }[]>();
  for (const [text, vector] of vectors.entries()) {
    for (const [word, count] of vector) vector.set(word, count * Math.log((texts.length + 1) / (frequency.get(word) ?? 1)));
    const norm = Math.sqrt([...vector.values()].reduce((sum, weight) => sum + weight * weight, 0));
    for (const [word, weight] of vector) {
      vector.set(word, weight / norm);
      const list = uses.get(word); const use = { text, weight: weight / norm };
      if (list === undefined) uses.set(word, [use]); else list.push(use);
    }
  }
  return (index) => {
    const scores = new Float64Array(texts.length);
    for (const [word, weight] of vectors[index] ?? []) for (const use of uses.get(word) ?? []) scores[use.text] = (scores[use.text] ?? 0) + weight * use.weight;
    return scores;
  };
}
