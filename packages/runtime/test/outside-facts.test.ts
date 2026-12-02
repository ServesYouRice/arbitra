import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runConfigSchema } from "@arbitra/schemas/config.js";
import { featureReviewSchema } from "@arbitra/schemas/feature-review.js";
import type { PlanIR } from "@arbitra/schemas/plan.js";
import { featureExplorationSchema } from "@arbitra/schemas/requirements.js";
import { SOURCE_READ_BYTES, wholeProjectReadBytes } from "../src/context-budget.js";
import { FACTS_TO_VERIFY_RULE, limitationsRule, mergeOutsideFacts, notLimitationsRule, outsideFactsOutputSchema, outsideFactsRule, withFactsToVerify } from "../src/outside-facts.js";
import { LIMITATIONS_DEFINITION } from "../src/prompt-conventions.js";
import { featureFixture } from "./feature-fixture.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });
async function fixture(options: Parameters<typeof featureFixture>[1] = {}) {
  const root = await mkdtemp(join(tmpdir(), "outside-facts-")); roots.push(root);
  return { root, ...await featureFixture(root, options) };
}
type Core = ReturnType<Awaited<ReturnType<typeof fixture>>["orchestrator"]>;
async function read<T>(core: Core, runId: string, kind: string): Promise<T> {
  const found = (await core.artifacts(runId)).filter((artifact) => artifact.kind === kind).at(-1);
  if (found === undefined) throw new Error(`ARTIFACT_ABSENT:${kind}`);
  return JSON.parse((await core.artifact(runId, found.artifactId) as { content: string }).content) as T;
}
const QUESTION = { id: "Q-001", question: "Which roles may delegate?", blocking: false, blastRadius: "medium" };
const FACTS = [
  QUESTION,
  { id: "outside-fact-001", question: "Verify before relying on it: The provider's current price (bears on acceptance)", blocking: false, blastRadius: "medium" },
  { id: "outside-fact-002", question: "Verify before relying on it: Whether the server exists (bears on acceptance)", blocking: false, blastRadius: "medium" },
];

describe("facts no file settles", () => {
  it.each([["exploration", featureExplorationSchema], ["review", featureReviewSchema]])("asks a %s for them from protocol 1.1.0 and sends a run pinned at 1.0.0 the schema it was sent", (_, schema) => {
    const whole = schema.toJSONSchema() as { properties: Record<string, unknown>; required: string[] };
    const before = outsideFactsOutputSchema(whole, "1.0.0") as typeof whole;
    expect(Object.keys(before.properties)).toEqual(Object.keys(whole.properties).filter((key) => key !== "outsideFacts"));
    expect(before.required).toEqual(whole.required);
    expect(before.required).not.toContain("outsideFacts");
    const asked = outsideFactsOutputSchema(whole, "1.1.0") as typeof whole;
    expect(asked.required).toEqual([...whole.required, "outsideFacts"]);
    expect(asked.properties["outsideFacts"]).toEqual(whole.properties["outsideFacts"]);
  });

  it("says from 1.2.0 that line numbers and masked values are no limitation, and sends an earlier pin what it was sent", () => {
    for (const voting of [true, false]) {
      expect(limitationsRule("1.0.0", voting)).toBe(LIMITATIONS_DEFINITION);
      expect(limitationsRule("1.1.0", voting)).toBe(`${LIMITATIONS_DEFINITION} ${outsideFactsRule(voting)}`);
      expect(limitationsRule("1.2.0", voting)).toBe(`${LIMITATIONS_DEFINITION} ${outsideFactsRule(voting)} ${notLimitationsRule(voting)}`);
    }
  });

  it("merges a fact recorded twice and puts each into the plan once, whatever the planner did with it", () => {
    const facts = mergeOutsideFacts([{ toVerify: "Price", requirementIds: ["A"] }], undefined, [{ toVerify: "Price", requirementIds: ["A", "B"] }, { toVerify: "Server", requirementIds: ["C"] }]);
    expect(facts).toEqual([{ toVerify: "Price", requirementIds: ["A", "B"] }, { toVerify: "Server", requirementIds: ["C"] }]);
    const question = { id: "decision", question: "Choose", blocking: true, blastRadius: "high" as const };
    const plan = { unresolvedQuestions: [question] } as unknown as PlanIR;
    const once = withFactsToVerify(plan, facts);
    expect(once.unresolvedQuestions.map(({ id }) => id)).toEqual(["decision", "outside-fact-001", "outside-fact-002"]);
    const reworded = { ...once, unresolvedQuestions: once.unresolvedQuestions.map((entry) => ({ ...entry, question: `${entry.question}!` })) };
    expect(withFactsToVerify(reworded, facts).unresolvedQuestions.slice(1)).toEqual(once.unresolvedQuestions.slice(1));
    expect(withFactsToVerify(plan, [])).toBe(plan);
  });

  it("goes on with them open, tells the planner, and lists each in the plan as a question that does not block", async () => {
    const f = await fixture({ highRisk: true, outsideFacts: true }); const core = f.orchestrator();
    const result = await core.run(f.config);
    expect(result.state).toBe("COMPLETED");
    expect(await core.gate(result.runId)).toEqual({ gateStatus: "passed", reasons: [] });
    expect((await read<PlanIR>(core, result.runId, "plan-ir")).unresolvedQuestions).toEqual(FACTS);
    const sent = (stage: string) => f.calls.filter((call) => call.stage === stage);
    expect(sent("exploration").every(({ system }) => system.includes(outsideFactsRule(false)))).toBe(true);
    expect(sent("exploration").every(({ system }) => system.includes(notLimitationsRule(false)))).toBe(true);
    expect(sent("review").every(({ system }) => system.includes(notLimitationsRule(true)))).toBe(true);
    expect(sent("review")).toHaveLength(2);
    expect(sent("review").every(({ system }) => system.includes(outsideFactsRule(true)) && system.includes('"outsideFacts"'))).toBe(true);
    expect(sent("planner").every(({ system }) => system.includes(FACTS_TO_VERIFY_RULE))).toBe(true);
    expect(JSON.stringify(sent("planner")[0]?.input)).toContain("Whether the server exists");
    expect(await read<{ protocolVersion: string }>(core, result.runId, "model-protocol-feature-review")).toMatchObject({ protocolVersion: "1.3.0" });
  });

  it("keeps them through a plan revision that drops them", async () => {
    const f = await fixture({ highRisk: true, outsideFacts: true, criticBlocking: true }); const core = f.orchestrator();
    const result = await core.run(f.config);
    expect(f.calls.some(({ stage }) => stage === "revision")).toBe(true);
    expect((await read<PlanIR>(core, result.runId, "plan-ir")).unresolvedQuestions).toEqual(FACTS);
  });

  it("still withholds the handoff for a limitation", async () => {
    const f = await fixture({ highRisk: true, outsideFacts: true, limited: true }); const core = f.orchestrator();
    const result = await core.run(f.config);
    expect(await core.gate(result.runId)).toMatchObject({ gateStatus: "failed", reasons: expect.arrayContaining(["limited_feature_exploration"]) });
  });

  it("asks for none and reads as it did when the run selects protocol 1.0.0", async () => {
    const f = await fixture({ highRisk: true }); const core = f.orchestrator();
    const result = await core.run(runConfigSchema.parse({ ...f.config, protocols: { "feature-exploration": "1.0.0", "feature-review": "1.0.0" } }));
    expect(result.state).toBe("COMPLETED");
    expect(f.calls.some(({ system }) => system.includes("outsideFacts") || system.includes("factsToVerify"))).toBe(false);
    expect((await read<PlanIR>(core, result.runId, "plan-ir")).unresolvedQuestions).toEqual([QUESTION]);
  });
});

describe("how much of a project a Feature stage may read", () => {
  it("is what its model's context holds, up to the project's size and never below what any call may", async () => {
    const { config } = await fixture();
    const sized = (contextTokens: number, execution: Record<string, unknown>) => {
      const profile = config.models["reviewer"];
      if (profile === undefined) throw new Error("FIXTURE_PROFILE_ABSENT");
      return runConfigSchema.parse({ ...config, models: { ...config.models, reviewer: { ...profile, limits: { ...profile.limits, contextTokens } } }, workflow: { ...config.workflow, modelExecution: { ...config.workflow["modelExecution"] as object, ...execution } } });
    };
    const wide = sized(300_000, { maximumContextTokens: 320_000, estimatedBytesPerToken: 2 });
    expect(wholeProjectReadBytes(wide, "reviewer", 1_000_000)).toBe(600_000);
    expect(wholeProjectReadBytes(wide, "reviewer", 400_000)).toBe(400_000);
    expect(wholeProjectReadBytes(wide, "reviewer", 10)).toBe(SOURCE_READ_BYTES);
    expect(wholeProjectReadBytes(sized(60_000, {}), "reviewer", 1_000_000)).toBe(SOURCE_READ_BYTES);
  });
});

describe("a review past the output ceiling", () => {
  it("goes on in halves and still decides every requirement once", async () => {
    // 12 requirements at 4 a call: whole, then in halves of 6, then of 3. Dropping one a call would take eight calls more.
    const f = await fixture({ highRisk: true, extraAssumptions: 9, reviewOutputLimit: 4 }); const core = f.orchestrator();
    const result = await core.run(f.config);
    expect(result.state).toBe("COMPLETED");
    const sizes = (anthropic: boolean) => f.calls.filter(({ stage, url }) => stage === "review" && url.includes("anthropic.fixture") === anthropic).map(({ input }) => {
      const { assumptions, ambiguities, acceptance } = (input as { requirements: Record<"assumptions" | "ambiguities" | "acceptance", unknown[]> }).requirements;
      return assumptions.length + ambiguities.length + acceptance.length;
    });
    for (const anthropic of [true, false]) expect(sizes(anthropic)).toEqual([12, 6, 3, 3, 6, 3, 3]);
    const { consensus } = await read<{ consensus: { decisions: { requirementId: string }[]; blockingRequirementIds: string[] } }>(core, result.runId, "feature-review-consensus");
    expect(new Set(consensus.decisions.map(({ requirementId }) => requirementId)).size).toBe(12);
    expect(consensus.blockingRequirementIds).toEqual([]);
  });
});
