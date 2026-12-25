import { z } from "zod";

import { modelProfileSchema } from "./model-profile.js";
import { providerExecutionSchema } from "./provider-execution.js";
import { verificationExecutionSchema } from "./verification-execution.js";
import { featureExecutionSchema } from "./feature-execution.js";
import { testingExecutionSchema } from "./testing.js";
import { checkpointPolicySchema } from "./checkpoint-policy.js";
import { nativeHarnessConfigSchema } from "./native-harness.js";
import { incrementalAuditSchema } from "./incremental.js";
import { workflowGraphReferenceSchema } from "./workflow-graphs.js";

export const RUN_CONFIG_SCHEMA_VERSION = 1 as const;

const jsonObjectSchema = z.record(z.string(), z.json());

export const runScopeSchema = z.object({
  kind: z.enum(["repository", "module", "diff"]),
  modules: z.array(z.string().min(1)).optional(),
  base: z.string().min(1).optional(),
  head: z.string().min(1).optional(),
  revisionRange: z.string().min(1).optional(),
  diffMode: z.enum(["staged", "working_tree", "range"]).optional(),
  /** Repository-relative path prefixes removed from the snapshot, whatever the scope kind. */
  exclude: z.array(z.string().min(1)).optional(),
  /**
   * Files besides source the snapshot also reads: `configuration` (YAML, JSON, TOML, `.conf`, Dockerfiles, systemd
   * units, `.example` templates) and `documentation` (Markdown and the like). Left out, a snapshot reads source only:
   * a deployment repository of Kubernetes manifests and a handbook in Markdown (November 26, 2026) read 11 of their
   * 453 files, the shell and Python scripts.
   */
  alsoRead: z.array(z.enum(["configuration", "documentation"])).min(1).refine((kinds) => new Set(kinds).size === kinds.length, "each kind once").optional(),
  /**
   * Sends the project's own instructions for coding agents (`AGENTS.md`, `CLAUDE.md`, `.cursorrules`, Copilot's
   * instruction files; names in any case) to each finder as untrusted context. They are not audited and never followed
   * (packages/runtime/src/agent-instructions.ts). Left out, nothing of them is sent.
   */
  agentInstructions: z.boolean().optional(),
  /**
   * Reads the folder as it is, without asking Git which files it ignores: the explicit way on for a Git project whose
   * files Git cannot list (no Git on the computer, a damaged repository), which is refused otherwise. Ignored files are then read too.
   */
  plainFolder: z.boolean().optional(),
}).strict();

export const runConfigSchema = z.object({
  schemaVersion: z.literal(RUN_CONFIG_SCHEMA_VERSION),
  mode: z.enum(["audit", "feature", "testing"]),
  scope: runScopeSchema,
  /** The depth preset a configuration was written at: deep, balanced or cheap differ only in models and efforts (New
   * run writes them). A stage without its own `stageEffort` runs at the depth's level: deep high, fast low, otherwise
   * medium. `fast`, the earlier low-effort depth, is still read so stored runs and saved configurations load. */
  auditDepth: z.enum(["fast", "cheap", "balanced", "deep"]),
  consensusPolicy: z.enum(["full", "risk_weighted", "minimal"]),
  maxConsensusRounds: z.number().int().min(0).max(3),
  verification: jsonObjectSchema.superRefine((verification, context) => {
    if (verification["execution"] !== undefined) {
      const result = verificationExecutionSchema.safeParse(verification["execution"]);
      if (!result.success) for (const issue of result.error.issues) context.addIssue({ ...issue, path: ["execution", ...issue.path] });
    }
    const maximum = verification["maxModelQuestionsPerRound"];
    if (maximum !== undefined && (typeof maximum !== "number" || !Number.isSafeInteger(maximum) || maximum < 0)) {
      context.addIssue({ code: "custom", path: ["maxModelQuestionsPerRound"], message: "Expected a nonnegative safe integer" });
    }
    const perCall = verification["maxQuestionsPerCall"];
    if (perCall !== undefined && (typeof perCall !== "number" || !Number.isSafeInteger(perCall) || perCall < 1)) {
      context.addIssue({ code: "custom", path: ["maxQuestionsPerCall"], message: "Expected a positive safe integer" });
    }
    // `belowPlanScope: "skip"` leaves issues below the plan's minimum severity to the peer vote; `reaskMergedPlaces`
    // re-asks a rejected merged issue place by place only when its places are in different files (`"across_files"`, the
    // default) or at every place (`"always"`); `secondOpinion: "severe_rejections"` asks a second model before a
    // critical or high issue a reviewer backed is rejected, and leaves it open when the two disagree;
    // `sourceWindow: "large_files"` sends a question about an issue below high a window of each large file it cites in
    // place of the whole file (`"off"`, the default, sends whole files).
    for (const [key, allowed] of [["belowPlanScope", ["verify", "skip"]], ["reaskMergedPlaces", ["always", "across_files"]], ["secondOpinion", ["off", "severe_rejections"]], ["sourceWindow", ["off", "large_files"]]] as const) {
      const value = verification[key];
      if (value !== undefined && (typeof value !== "string" || !(allowed as readonly string[]).includes(value))) context.addIssue({ code: "custom", path: [key], message: `Expected one of ${allowed.join(", ")}` });
    }
  }),
  models: z.record(z.string(), modelProfileSchema),
  harness: z.object({
    mode: z.enum(["canonical", "native"]),
    profileId: z.string().min(1).optional(),
    native: nativeHarnessConfigSchema.optional(),
  }).strict().refine((harness) => harness.native === undefined || harness.mode === "native", { path: ["native"], message: "harness.native requires harness.mode \"native\"" }),
  workflow: jsonObjectSchema.superRefine((workflow, context) => {
    if (workflow["testing"] !== undefined) {
      const testing = testingExecutionSchema.safeParse(workflow["testing"]);
      if (!testing.success) for (const issue of testing.error.issues) context.addIssue({ ...issue, path: ["testing", ...issue.path] });
    }
    if (workflow["feature"] !== undefined) {
      const feature = featureExecutionSchema.safeParse(workflow["feature"]);
      if (!feature.success) for (const issue of feature.error.issues) context.addIssue({ ...issue, path: ["feature", ...issue.path] });
    }
    if (workflow["incremental"] !== undefined) {
      const incremental = incrementalAuditSchema.safeParse(workflow["incremental"]);
      if (!incremental.success) for (const issue of incremental.error.issues) context.addIssue({ ...issue, path: ["incremental", ...issue.path] });
    }
    if (workflow["checkpoints"] !== undefined) {
      const checkpoints = checkpointPolicySchema.safeParse(workflow["checkpoints"]);
      if (!checkpoints.success) for (const issue of checkpoints.error.issues) context.addIssue({ ...issue, path: ["checkpoints", ...issue.path] });
    }
    if (workflow["graph"] !== undefined) {
      const graph = workflowGraphReferenceSchema.safeParse(workflow["graph"]);
      if (!graph.success) for (const issue of graph.error.issues) context.addIssue({ ...issue, path: ["graph", ...issue.path] });
      if (workflow["preset"] !== undefined) context.addIssue({ code: "custom", path: ["graph"], message: "A saved workflow graph and a preset are exclusive" });
    }
    // `critic: true` reviews an Audit's plan with the critic after the planner; off unless set, at every depth.
    if (workflow["critic"] !== undefined) {
      if (typeof workflow["critic"] !== "boolean") context.addIssue({ code: "custom", path: ["critic"], message: "Expected true or false" });
      else if (workflow["graph"] !== undefined) context.addIssue({ code: "custom", path: ["critic"], message: "A saved workflow graph decides its own critic" });
    }
    // `variantSearch: true` looks for the confirmed issues' variants after verification, before planning; off unless set.
    if (workflow["variantSearch"] !== undefined) {
      if (typeof workflow["variantSearch"] !== "boolean") context.addIssue({ code: "custom", path: ["variantSearch"], message: "Expected true or false" });
      else if (workflow["graph"] !== undefined) context.addIssue({ code: "custom", path: ["variantSearch"], message: "A saved workflow graph decides its own steps" });
    }
    // `autoResume: false` keeps the run helper from resuming this run by itself (packages/runtime/src/run-helper.ts); on unless set.
    if (workflow["autoResume"] !== undefined && typeof workflow["autoResume"] !== "boolean") context.addIssue({ code: "custom", path: ["autoResume"], message: "Expected true or false" });
    // `answerCheck` has a model of another vendor answer the plan's blocking questions on its own; unless set, on when
    // the lineup has a model of another vendor than the planner's (packages/runtime/src/answer-check.ts).
    if (workflow["answerCheck"] !== undefined && typeof workflow["answerCheck"] !== "boolean") context.addIssue({ code: "custom", path: ["answerCheck"], message: "Expected true or false" });
    if (workflow["modelExecution"] === undefined) return;
    const result = providerExecutionSchema.safeParse(workflow["modelExecution"]);
    if (!result.success) for (const issue of result.error.issues) context.addIssue({ ...issue, path: ["modelExecution", ...issue.path] });
  }),
  budgets: jsonObjectSchema,
  security: jsonObjectSchema,
  protocols: jsonObjectSchema,
  promptOverrides: jsonObjectSchema,
  contextPolicies: jsonObjectSchema,
}).strict().superRefine((config, context) => {
  if (config.workflow["incremental"] !== undefined && config.mode !== "audit") context.addIssue({ code: "custom", path: ["workflow", "incremental"], message: "Incremental reuse applies only to Audit runs" });
  // Operator-authored graphs dispatch through the Audit executors; Feature and Testing keep their presets.
  if (config.workflow["graph"] !== undefined && config.mode !== "audit") context.addIssue({ code: "custom", path: ["workflow", "graph"], message: "Saved workflow graphs require audit mode" });
  if (config.workflow["critic"] !== undefined && config.mode !== "audit") context.addIssue({ code: "custom", path: ["workflow", "critic"], message: "The plan critic switch applies only to Audit runs; a Feature names its critic in workflow.feature.roles" });
  if (config.workflow["variantSearch"] !== undefined && config.mode !== "audit") context.addIssue({ code: "custom", path: ["workflow", "variantSearch"], message: "The variant search applies only to Audit runs" });
  if (config.workflow["answerCheck"] !== undefined && config.mode !== "audit") context.addIssue({ code: "custom", path: ["workflow", "answerCheck"], message: "The answer check applies only to Audit plans' questions" });
  if (config.workflow["testing"] !== undefined) {
    const testing = testingExecutionSchema.safeParse(config.workflow["testing"]);
    if (config.mode !== "testing") context.addIssue({ code: "custom", path: ["workflow", "testing"], message: "Testing settings require testing mode" });
    if (testing.success) for (const id of Object.values(testing.data.roles)) if (!Object.hasOwn(config.models, id)) context.addIssue({ code: "custom", path: ["workflow", "testing", "roles"], message: `Unknown Testing model profile: ${id}` });
    if (testing.success && testing.data.mode === "execute") for (const id of Object.values(testing.data.execution.models)) if (!Object.hasOwn(config.models, id)) context.addIssue({ code: "custom", path: ["workflow", "testing", "execution", "models"], message: `Unknown Testing writer profile: ${id}` });
  }
  if (config.workflow["feature"] !== undefined) {
    const feature = featureExecutionSchema.safeParse(config.workflow["feature"]);
    if (config.mode !== "feature") context.addIssue({ code: "custom", path: ["workflow", "feature"], message: "Feature settings require feature mode" });
    if (feature.success) for (const id of [feature.data.roles.requirements, feature.data.roles.exploration, feature.data.roles.planner, feature.data.roles.critic, ...feature.data.roles.reviewers]) {
      if (id !== undefined && !Object.hasOwn(config.models, id)) context.addIssue({ code: "custom", path: ["workflow", "feature", "roles"], message: `Unknown Feature model profile: ${id}` });
    }
  }
  if (config.workflow["modelExecution"] === undefined) return;
  const result = providerExecutionSchema.safeParse(config.workflow["modelExecution"]);
  if (!result.success) return;
  const execution = result.data;
  const endpoints = new Map(execution.endpoints.map((endpoint) => [endpoint.id, endpoint]));
  for (const [role, id] of Object.entries(execution.roles ?? {})) {
    if (id !== undefined && !Object.hasOwn(config.models, id)) context.addIssue({ code: "custom", path: ["workflow", "modelExecution", "roles", role], message: "Unknown model profile" });
  }
  for (const [stage, value] of Object.entries(execution.stageEffort ?? {})) {
    if (typeof value === "object") for (const id of Object.keys(value)) if (!Object.hasOwn(config.models, id)) context.addIssue({ code: "custom", path: ["workflow", "modelExecution", "stageEffort", stage, id], message: "Unknown model profile" });
  }
  for (const [id, model] of Object.entries(config.models)) {
    const endpointId = Object.hasOwn(execution.modelEndpoints, id) ? execution.modelEndpoints[id] : undefined;
    const endpoint = endpointId === undefined ? undefined : endpoints.get(endpointId);
    if (endpoint === undefined || endpoint.providerId !== model.provider || endpoint.transport !== model.transport) {
      context.addIssue({ code: "custom", path: ["workflow", "modelExecution", "modelEndpoints", id], message: "Model requires an endpoint with matching provider and transport" });
    }
  }
  for (const id of Object.keys(execution.modelEndpoints)) {
    if (!Object.hasOwn(config.models, id)) context.addIssue({ code: "custom", path: ["workflow", "modelExecution", "modelEndpoints", id], message: "Unknown model profile" });
  }
});

export const RUN_CONFIG_FIELD_INVENTORY = [
  "mode",
  "scope",
  "auditDepth",
  "consensusPolicy",
  "maxConsensusRounds",
  "verification",
  "models",
  "harness",
  "workflow",
  "budgets",
  "security",
  "protocols",
  "promptOverrides",
  "contextPolicies",
] as const;

export type RunScope = z.infer<typeof runScopeSchema>;
export type RunConfig = z.infer<typeof runConfigSchema>;
export type RunConfigField = typeof RUN_CONFIG_FIELD_INVENTORY[number];
