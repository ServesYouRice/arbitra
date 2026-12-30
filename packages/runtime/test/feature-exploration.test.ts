import { createHash } from "node:crypto";
import { ModelOutputLimitError, replanOnOutputLimit } from "../src/context-budget.js";
import type { PlannerCompositionPort, PlannerStage } from "../src/planner-context.js";
import { describe, expect, it } from "vitest";
import { exploreWithContext, validateFeatureExploration } from "../src/feature-exploration.js";
import { featureComplexityGate, type RequirementsContract } from "@arbitra/workflow/nodes/requirements/index.js";

const requirements: RequirementsContract = { schemaVersion: 1, featureRequest: "Preferences", assumptions: [{ id: "ASM", statement: "Keep sessions", confidence: "high" }], ambiguities: [], acceptance: [{ id: "ACC", assertion: "Preferences persist" }], outOfScope: [], decision: { mode: "automatic", acceptedDefaults: [] } };
const snapshot = { root: "unused", files: [{ path: "session.ts", lines: ["export const session = true;"], byteLength: 28, lineStartBytes: [0] }] };
function exploration() {
  return { summary: "Session preferences", preflight: { affectedSurfaces: [{ id: "sessions", paths: ["session.ts"], riskCategories: ["security"], relevantTo: ["ACC"] }], securitySensitiveSurfaceCount: 1, migrationInvolvement: false, architectureBreadth: 1, testingComplexity: 1 }, evidence: [{ surfaceId: "sessions", path: "session.ts", startLine: 1, endLine: 1, text: "export const session = true;" }], limitations: [] };
}

describe("grounded Feature exploration", () => {
  it("accepts source-backed surfaces and routes them against recorded requirements", () => {
    const result = validateFeatureExploration(exploration(), requirements, snapshot);
    expect(featureComplexityGate(requirements, result.preflight).targetedSurfaceIds).toEqual(["sessions"]);
  });

  it("rejects invented requirements, out-of-snapshot paths and missing evidence", () => {
    const unknownRequirement = exploration();
    for (const surface of unknownRequirement.preflight.affectedSurfaces) surface.relevantTo = ["INVENTED"];
    expect(() => validateFeatureExploration(unknownRequirement, requirements, snapshot)).toThrow("FEATURE_EXPLORATION_UNKNOWN_REQUIREMENT");
    const unknownPath = exploration();
    for (const surface of unknownPath.preflight.affectedSurfaces) surface.paths = ["../outside.ts"];
    expect(() => validateFeatureExploration(unknownPath, requirements, snapshot)).toThrow("FEATURE_EXPLORATION_UNKNOWN_PATH");
    // A file to be created is steered to the summary, never into limitations.
    expect(() => validateFeatureExploration(unknownPath, requirements, snapshot)).toThrow(/neither a surface nor a limitation/u);
    const noPaths = exploration();
    for (const surface of noPaths.preflight.affectedSurfaces) surface.paths = [];
    expect(() => validateFeatureExploration(noPaths, requirements, snapshot)).toThrow(/neither a surface nor a limitation/u);
    expect(() => validateFeatureExploration({ ...exploration(), evidence: [] }, requirements, snapshot)).toThrow("FEATURE_EXPLORATION_EVIDENCE_MISSING");
  });

  it("re-anchors exact quotations whose stated range is miscounted", () => {
    const result = exploration(); const original = structuredClone(result.evidence);
    result.evidence = result.evidence.map((evidence) => ({ ...evidence, endLine: 2 }));
    expect(validateFeatureExploration(result, requirements, snapshot).evidence).toEqual(original);
  });

  it("takes an exact excerpt near the stated lines as the whole lines it is on, and none far from them", () => {
    const result = exploration(); const original = structuredClone(result.evidence);
    const excerpt = (startLine: number) => ({ ...result, evidence: result.evidence.map((evidence) => ({ ...evidence, startLine, endLine: startLine, text: "const session = true;" })) });
    expect(validateFeatureExploration(excerpt(1), requirements, snapshot).evidence).toEqual(original);
    expect(validateFeatureExploration(excerpt(3), requirements, snapshot).evidence).toEqual(original);
    expect(() => validateFeatureExploration(excerpt(40), requirements, snapshot)).toThrow("FEATURE_EXPLORATION_UNGROUNDED_EVIDENCE");
  });

  it.each([{ text: "fabricated quotation" }, { startLine: 40, endLine: 40 }, { startLine: 2 }, { surfaceId: "unknown" }])("rejects ungrounded citations: %j", (patch) => {
    const result = exploration(); result.evidence = result.evidence.map((evidence) => ({ ...evidence, ...patch }));
    expect(() => validateFeatureExploration(result, requirements, snapshot)).toThrow();
  });

  it.each([{ securitySensitiveSurfaceCount: 2 }, { architectureBreadth: 0.5 }, { testingComplexity: "1" }, { migrationInvolvement: "false" }])("rejects malformed routing metrics: %j", (patch) => {
    const result = exploration();
    expect(() => validateFeatureExploration({ ...result, preflight: { ...result.preflight, ...patch } }, requirements, snapshot)).toThrow();
  });
});

it.each(["output", "input", "full", "singleton"] as const)("reconstructs exploration batches from durable stops: %s", async (mode) => {
  const ids = ["ASM", ...Array.from({ length: mode === "singleton" ? 1 : 7 }, (_, i) => "ACC-" + i)];
  const contract = { ...requirements, acceptance: ids.slice(1).map((id) => ({ id, assertion: id })) };
  const full = "exploration/full";
  const batchId = (batch: string[]) => "exploration/batch/" + createHash("sha256").update(JSON.stringify(batch)).digest("hex").slice(0, 24);
  const stopped = new Set<string>();
  const completed = new Map<string, unknown>();
  const sent: [string, string[]][] = [];
  const plans: unknown[] = [];
  const records = (stage: PlannerStage) => {
    const scoped = (stage.input as { requirements: RequirementsContract }).requirements;
    return [...scoped.assumptions, ...scoped.acceptance].map(({ id }) => id);
  };
  const run = () => {
    const port: PlannerCompositionPort = {
      async outputLimited(stage) { return stopped.has(stage.activityId); },
      async fits(stage) { return !stopped.has(stage.activityId) && (mode === "singleton" ? records(stage).length === 1 : mode !== "input" || records(stage).length <= 3); },
      async publish(kind, value) { if (kind === "exploration-batches") plans.push(value); },
      async call(stage) {
        const id = stage.activityId;
        if (completed.has(id)) return completed.get(id);
        const batch = records(stage);
        sent.push([id, batch]);
        if (mode === "singleton" || mode === "output" && batch.length > 2) {
          stopped.add(id);
          throw new ModelOutputLimitError(id);
        }
        const result = exploration();
        for (const surface of result.preflight.affectedSurfaces) surface.relevantTo = batch;
        completed.set(id, result);
        return result;
      },
    };
    return replanOnOutputLimit(() => exploreWithContext(contract, snapshot, port, 8));
  };
  if (mode === "singleton") {
    await expect(run()).rejects.toThrow("FEATURE_EXPLORATION_REQUIREMENT_CONTEXT_EXCEEDED:ASM");
    expect(sent).toEqual([[batchId(["ASM"]), ["ASM"]]]);
    return;
  }
  const result = await run();
  const expected = mode === "input" ? [[0, 3], [3, 6], [6, 8]] : mode === "full" ? [] : [[0, 4], [0, 2], [2, 4], [4, 8], [4, 6], [6, 8]];
  const calls = [...(mode === "input" ? [] : [[full, ids]]), ...expected.map(([start, end]) => {
    const batch = ids.slice(start, end);
    return [batchId(batch), batch];
  })];
  expect(sent).toEqual(calls);
  expect(result.preflight.affectedSurfaces[0]?.relevantTo).toEqual(ids);
  const last = plans.at(-1);
  expect(await run()).toEqual(result);
  expect(plans.at(-1)).toEqual(last);
  expect(sent).toEqual(calls);
});
