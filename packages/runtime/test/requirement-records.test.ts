import { expect, it } from "vitest";
import { requirementsContractSchema, featureExplorationSchema } from "@arbitra/schemas/requirements.js";
import { featurePlannerRecords } from "../src/requirement-records.js";

const requirements = requirementsContractSchema.parse({
  schemaVersion: 1, featureRequest: "Store preferences",
  assumptions: [{ id: "A", statement: "Keep sessions", confidence: "high" }],
  ambiguities: [{ id: "B", question: "Where?", proposedDefault: "Local", blastRadius: "low" }],
  acceptance: [{ id: "C", assertion: "Preferences persist" }], outOfScope: [],
  decision: { mode: "automatic", acceptedDefaults: [{ ambiguityId: "B", value: "Local", acceptedBy: "automatic_mode" }] },
});
const links = [["B"], ["B", "A"], ["A"], ["C"]];
const affectedSurfaces = links.map((relevantTo) => ({ id: relevantTo.join(""), paths: ["src.ts"], relevantTo, riskCategories: [] }));
const evidence = affectedSurfaces.map(({ id }, i) => ({ surfaceId: id, path: "src.ts", text: "exact quote " + id, startLine: i + 1, endLine: i + 1 }));
const exploration = featureExplorationSchema.parse({ summary: "Storage", limitations: [], evidence,
  preflight: { affectedSurfaces, securitySensitiveSurfaceCount: 0, migrationInvolvement: false, architectureBreadth: 1, testingComplexity: 1 } });
const refinements = links.map((requirementIds) => ({ requirementIds, mustAlsoHold: requirementIds.join("") }));
const records = featurePlannerRecords(requirements, exploration, undefined, [], refinements);

it.each([
  { selected: ["A"], keep: [0, 1, 2] },
  { selected: ["C"], keep: [0, 3] },
  { selected: [], keep: [0] },
])("supplies global ambiguity evidence and refinements with $selected", ({ selected, keep }) => {
  expect(records.ids).toEqual(["A", "C"]);
  const context = records.scoped(selected).projectContext;
  expect.soft(context).toMatchObject({ requirements: { ambiguities: requirements.ambiguities },
    context: { exploration: { preflight: { affectedSurfaces: keep.map((i) => affectedSurfaces[i]) }, evidence: keep.map((i) => evidence[i]) } } });
  expect.soft(context).toMatchObject({ refinements: keep.map((i) => refinements[i]) });
});
