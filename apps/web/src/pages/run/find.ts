/**
 * Whether the texts hold every word of `query`, in any case and in any order: how the Plan and Results tabs' Find
 * reads what is typed. An empty query holds everywhere.
 */
export function holdsWords(texts: readonly (string | null | undefined)[], query: string): boolean {
  const text = texts.filter((part) => typeof part === "string").join("\n").toLowerCase();
  return query.toLowerCase().split(/\s+/u).filter((word) => word !== "").every((word) => text.includes(word));
}
