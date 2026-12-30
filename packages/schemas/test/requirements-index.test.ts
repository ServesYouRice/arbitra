import { expect, it } from "vitest";
import { requirementsDraftSchema, requirementsIndexSchema } from "../src/requirements.js";

const draft = {
  assumptions: [{ id: "a", statement: "Keep sessions", confidence: "high" }],
  ambiguities: [{ id: "b", question: "Migrate?", proposedDefault: "No", blastRadius: "low" }],
  acceptance: [{ id: "c", assertion: "Sessions survive" }],
  outOfScope: [],
};
const kinds = { assumptions: "assumption", ambiguities: "ambiguity", acceptance: "acceptance" } as const;
const requirements = Object.entries(kinds).map(([id, kind]) => ({ id, kind, title: kind }));

it.each(Object.entries(kinds))("matches the draft when %s are absent", (key, kind) => {
  const expected = requirementsDraftSchema.safeParse({ ...draft, [key]: [] });
  const actual = requirementsIndexSchema.safeParse({ requirements: requirements.filter((item) => item.kind !== kind), outOfScope: [] });
  expect(actual.success).toBe(expected.success);
  if (!expected.success) expect(actual.error?.message).toContain(kind);
});

it("reports both missing kinds and still enforces unique IDs", () => {
  const index = { requirements, outOfScope: [] };
  expect(requirementsIndexSchema.parse(index)).toEqual(index);
  const incomplete = requirementsIndexSchema.safeParse({ ...index, requirements: requirements.filter(({ kind }) => kind === "ambiguity") });
  expect(incomplete.error?.issues.map(({ message }) => message)).toEqual(expect.arrayContaining([expect.stringContaining("assumption"), expect.stringContaining("acceptance")]));
  expect(() => requirementsIndexSchema.parse({ ...index, requirements: [...requirements, ...requirements] })).toThrow("Duplicate requirements identifier");
});
