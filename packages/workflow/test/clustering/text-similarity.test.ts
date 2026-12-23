import { describe, expect, it } from "vitest";
import { textSimilarities } from "../../src/clustering/text-similarity.js";

describe("text similarity", () => {
  const texts = ["Payment outbox marks the row sent", "The outbox marks a payment row sent too early", "Avatar cache never expires", "Locale falls back silently"];

  it("scores a text against every text, one for itself and nothing where no telling word is shared", () => {
    const similarTo = textSimilarities(texts); const first = similarTo(0);
    expect(first).toHaveLength(4); expect(first[0]).toBeCloseTo(1, 10);
    expect(first[1]).toBeGreaterThan(0.5); expect(first[2]).toBe(0); expect(first[3]).toBe(0);
    expect(similarTo(1)[0]).toBeCloseTo(first[1] as number, 10);
  });

  it("weighs a word by how few of the texts use it, and still tells two texts alike when they are all there is", () => {
    const [, common, rare] = textSimilarities(["handler drops receipts", "handler drops nothing", "handler prints receipts", "handler drops locales", "handler drops cookies"])(0);
    expect(rare).toBeGreaterThan(common as number);
    for (const score of textSimilarities(["Handler drops receipts", "handler drops receipts"])(0)) expect(score).toBeCloseTo(1, 10);
  });

  it("answers texts without words, and none at all", () => {
    expect([...textSimilarities(["", "a 1", "cache expires"])(0)]).toEqual([0, 0, 0]);
    expect([...textSimilarities([])(0)]).toEqual([]);
  });
});
