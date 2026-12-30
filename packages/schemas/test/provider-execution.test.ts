import { describe, expect, it } from "vitest";
import { providerExecutionSchema } from "../src/provider-execution.js";
import { runConfigSchema } from "../src/config.js";
import { readFileSync } from "node:fs";

const valid = {
  endpoints: [{ id: "endpoint", providerId: "provider", transport: "openai-chat", endpoint: "https://provider.example/v1", apiKeyEnvVar: "PROVIDER_KEY" }],
  modelEndpoints: { auditor: "endpoint" }, maximumOutputTokens: 100, timeoutMs: 30_000, maximumRetries: 2,
  maximumTokens: 10_000, rateLimits: { provider: { rpm: 10, tpm: 10_000, maxConcurrent: 2 } },
};

describe("provider execution configuration", () => {
  it("validates model-to-endpoint identity through the public run configuration schema", () => {
    const raw: unknown = JSON.parse(readFileSync(new URL("./golden/run-config.valid.json", import.meta.url), "utf8"));
    const config = runConfigSchema.parse(raw);
    const rawProfile: unknown = JSON.parse(readFileSync(new URL("./golden/model-profile.valid.json", import.meta.url), "utf8"));
    const withModel = runConfigSchema.parse({ ...config, models: { auditor: rawProfile } });
    const model = withModel.models["auditor"];
    if (model === undefined) throw new Error("MISSING_FIXTURE_MODEL");
    const execution = { ...valid, endpoints: [{ ...valid.endpoints[0], providerId: model.provider, transport: model.transport }],
      rateLimits: { [model.provider]: { rpm: 10, tpm: 10_000, maxConcurrent: 2 } } };
    const complete = { ...withModel, workflow: { ...withModel.workflow, modelExecution: execution } };
    expect(runConfigSchema.safeParse(complete).success).toBe(true);
    expect(runConfigSchema.safeParse({ ...complete, models: {} }).success).toBe(false);
    expect(runConfigSchema.safeParse({ ...complete, models: { auditor: { ...model, provider: "different-provider" } } }).success).toBe(false);
    expect(runConfigSchema.safeParse({ ...complete, workflow: { modelExecution: { ...execution, modelEndpoints: {} } } }).success).toBe(false);
  });
  it("accepts explicit operator limits and compatible endpoints without provider-name allowlists", () => {
    // Output repair is opt-in: an omitted limit parses as zero re-asks.
    expect(providerExecutionSchema.parse(valid)).toEqual({ ...valid, maximumOutputRepairs: 0 });
    expect(providerExecutionSchema.safeParse({ ...valid, maximumOutputRepairs: 4 }).success).toBe(false);
  });
  it("accepts an explicit opt-in batch lane and rejects lanes for unbound models or duplicates", () => {
    const lane = { modelProfileId: "auditor", activityGroups: ["semantic-clustering"], pollIntervalMs: 60_000, maximumWaitMs: 86_400_000, maximumItemsPerSubmission: 100, collectWindowMs: 5_000 };
    expect(providerExecutionSchema.parse({ ...valid, batch: { lanes: [lane] } }).batch?.lanes[0]).toEqual({ ...lane, maximumAttempts: 2 });
    for (const invalid of [
      { lanes: [] },
      { lanes: [{ ...lane, modelProfileId: "unbound" }] },
      { lanes: [lane, lane] },
      { lanes: [{ ...lane, activityGroups: ["critic", "critic"] }] },
      { lanes: [{ ...lane, pollIntervalMs: 10 }] },
      { lanes: [{ ...lane, driver: "openai-batch" }] },
    ]) expect(providerExecutionSchema.safeParse({ ...valid, batch: invalid }).success, JSON.stringify(invalid)).toBe(false);
  });
  it("takes each stage's effort in the CLIs' words, for every model of the stage or per profile", () => {
    // Finding issues has its own effort, and xhigh and max reach the configuration (deep finds at xhigh; Luna at max).
    const stageEffort = { discovery: { "auditor-a": "high", "auditor-b": "max" }, clustering: "low", verification: "high", secondOpinion: "medium", critiqueCheck: "medium", planner: "xhigh" };
    expect(providerExecutionSchema.parse({ ...valid, stageEffort }).stageEffort).toEqual(stageEffort);
    for (const invalid of [{ discovery: "ultra" }, { finding: "high" }, { discovery: { "auditor-a": "minimal" } }]) {
      expect(providerExecutionSchema.safeParse({ ...valid, stageEffort: invalid }).success, JSON.stringify(invalid)).toBe(false);
    }
    const raw: unknown = JSON.parse(readFileSync(new URL("./golden/run-config.valid.json", import.meta.url), "utf8"));
    const rawProfile: unknown = JSON.parse(readFileSync(new URL("./golden/model-profile.valid.json", import.meta.url), "utf8"));
    const config = runConfigSchema.parse({ ...(raw as object), models: { auditor: rawProfile } });
    const model = config.models["auditor"]; if (model === undefined) throw new Error("MISSING_FIXTURE_MODEL");
    const execution = { ...valid, endpoints: [{ ...valid.endpoints[0], providerId: model.provider, transport: model.transport }], rateLimits: { [model.provider]: { rpm: 10, tpm: 10_000, maxConcurrent: 2 } } };
    const withEffort = (effort: unknown) => runConfigSchema.safeParse({ ...config, workflow: { modelExecution: { ...execution, stageEffort: effort } } });
    expect(withEffort({ discovery: { auditor: "xhigh" } }).success).toBe(true);
    // A per-profile effort names configured profiles only.
    expect(withEffort({ discovery: { "auditor-z": "xhigh" } }).error?.issues[0]?.path).toEqual(["workflow", "modelExecution", "stageEffort", "discovery", "auditor-z"]);
  });
  it("names the variant searcher and its effort, and takes the variant search switch only as an Audit's true or false", () => {
    const parsed = providerExecutionSchema.parse({ ...valid, roles: { planner: "auditor", verifier: "auditor", variantSearcher: "auditor" }, stageEffort: { variantSearch: "high" } });
    expect([parsed.roles?.variantSearcher, parsed.stageEffort?.variantSearch]).toEqual(["auditor", "high"]);
    const raw: unknown = JSON.parse(readFileSync(new URL("./golden/run-config.valid.json", import.meta.url), "utf8"));
    const config = runConfigSchema.parse(raw);
    const paths = (workflow: Record<string, unknown>, mode = config.mode) => runConfigSchema.safeParse({ ...config, mode, workflow }).error?.issues.map(({ path }) => path.join(".")) ?? [];
    expect(paths({ variantSearch: true })).toEqual([]);
    expect(paths({ variantSearch: false })).toEqual([]);
    expect(paths({ variantSearch: "yes" })).toEqual(["workflow.variantSearch"]);
    // A saved graph decides its own steps, as it decides its critic.
    expect(paths({ variantSearch: true, graph: { id: "saved", version: "a".repeat(64) } })).toEqual(["workflow.variantSearch"]);
    expect(paths({ variantSearch: true }, "feature")).toContain("workflow.variantSearch");
  });
  it("names the answer checker and its effort, and takes the answer check switch only as an Audit's true or false", () => {
    const parsed = providerExecutionSchema.parse({ ...valid, roles: { planner: "auditor", verifier: "auditor", answerChecker: "auditor" }, stageEffort: { answerCheck: "high" } });
    expect([parsed.roles?.answerChecker, parsed.stageEffort?.answerCheck]).toEqual(["auditor", "high"]);
    const config = runConfigSchema.parse(JSON.parse(readFileSync(new URL("./golden/run-config.valid.json", import.meta.url), "utf8")) as unknown);
    const paths = (workflow: Record<string, unknown>, mode = config.mode) => runConfigSchema.safeParse({ ...config, mode, workflow }).error?.issues.map(({ path }) => path.join(".")) ?? [];
    expect(paths({ answerCheck: true })).toEqual([]);
    expect(paths({ answerCheck: false })).toEqual([]);
    expect(paths({ answerCheck: "yes" })).toEqual(["workflow.answerCheck"]);
    expect(paths({ answerCheck: false }, "feature")).toContain("workflow.answerCheck");
  });
  it("takes the run helper's switch for a run only as true or false, in every mode", () => {
    const config = runConfigSchema.parse(JSON.parse(readFileSync(new URL("./golden/run-config.valid.json", import.meta.url), "utf8")) as unknown);
    const paths = (workflow: Record<string, unknown>, mode = config.mode) => runConfigSchema.safeParse({ ...config, mode, workflow }).error?.issues.map(({ path }) => path.join(".")) ?? [];
    expect(paths({ autoResume: false })).toEqual([]);
    expect(paths({ autoResume: true }, "feature")).toEqual([]);
    expect(paths({ autoResume: "no" })).toEqual(["workflow.autoResume"]);
  });
  it.each([
    { modelEndpoints: { auditor: "missing" } },
    { rateLimits: {} },
    { endpoints: [...valid.endpoints, ...valid.endpoints] },
    { maximumTokens: 1 },
    { maximumRetries: -1 },
    { endpoints: [{ ...valid.endpoints[0], endpoint: "https://provider.example/?key=secret" }] },
    { endpoints: [{ ...valid.endpoints[0], apiKeyEnvVar: "a credential value" }] },
  ])("rejects invalid binding or budget %j", (invalid) => {
    expect(providerExecutionSchema.safeParse({ ...valid, ...invalid }).success).toBe(false);
  });
});

const bound = { ...valid, modelEndpoints: { "auditor-a": "endpoint", other: "endpoint" } };
it.each([
  { "auditor-a": 2, "auditor-a ": 90 },
  { "auditor-a ": 90, "auditor-a": 2 },
  { "auditor-a": 2, "auditor-a ": 2 },
  { "auditor-a ": 2, "auditor-a": 2 },
])("refuses ambiguous spending limits %j", maximumCostUsd => {
  const parsed = providerExecutionSchema.safeParse({ ...bound, maximumCostUsd });
  expect(parsed.success).toBe(false);
  expect(parsed.error?.issues).toContainEqual(expect.objectContaining({ path: ["maximumCostUsd"], message: expect.stringContaining("auditor-a") }));
});

it("keeps single padded caps and rejects unbound profiles", () => {
  expect(providerExecutionSchema.parse({ ...bound, maximumCostUsd: { " auditor-a ": 2 } }).maximumCostUsd).toEqual({ "auditor-a": 2 });
  expect(providerExecutionSchema.safeParse({ ...bound, maximumCostUsd: { unknown: 2 } }).success).toBe(false);
});

it.each([
  { modelEndpoints: { auditor: "endpoint", " auditor": "endpoint" } },
  { rateLimits: { provider: valid.rateLimits.provider, " provider": valid.rateLimits.provider } },
  { discoveryOutputReserveTokens: { "auditor-a": 4, "auditor-a ": 5 } },
  { fallbacks: { "auditor-a": "other", "auditor-a ": "other" } },
  { stageEffort: { discovery: { "auditor-a": "high", " auditor-a": "low" } } },
])("refuses colliding provider identifiers in %j", override => {
  expect(providerExecutionSchema.safeParse({ ...bound, ...override }).success).toBe(false);
});
