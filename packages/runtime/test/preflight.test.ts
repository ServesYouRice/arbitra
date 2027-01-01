import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runConfigSchema, type RunConfig } from "@arbitra/schemas/config.js";
import { Orchestrator } from "../src/orchestrator.js";
import { orchestratorCore } from "../src/cli-core.js";
import { configurationDiagnostics, environmentDiagnostics, graphForConfiguration, PreflightError, type PreflightDiagnostic } from "../src/preflight.js";
import { DockerTestSandbox, type BoundedProcessResult, type ProcessRequest, type SandboxAvailability } from "../src/test-sandbox.js";
import { smokeProvider, smokeRepository } from "./smoke-provider.js";
import { CLAUDE_ROOM_MODEL, hasUsageRoom } from "../src/usage-windows.js";
import { writeCliStandIn } from "@arbitra/providers/transports/cli/stand-in.js";
import { fileLimitLedger } from "@arbitra/providers/transports/cli/limits.js";
import { probeCliReadiness, type CliProbe, type CliReadiness } from "@arbitra/providers/transports/cli/probe.js";
import { requireCliTransportSupport } from "@arbitra/providers/transports/cli/support.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

async function template(name: string): Promise<RunConfig> {
  return runConfigSchema.parse(JSON.parse(await readFile(new URL(`../../../examples/model-backed/${name}.json`, import.meta.url), "utf8")));
}
const codes = (diagnostics: readonly PreflightDiagnostic[]) => diagnostics.filter(({ severity }) => severity === "error").map(({ code }) => code);
const present = () => "set";
const absent = () => undefined;
const sandbox = (availability: SandboxAvailability) => ({ async inspect() { return availability; } });
type Mutable = Record<string, unknown> & { workflow: Record<string, unknown>; models: Record<string, Record<string, unknown>> };
const mutable = (config: RunConfig): Mutable => structuredClone(config) as unknown as Mutable;
const execution = (config: Mutable) => config.workflow["modelExecution"] as Record<string, unknown>;
const testing = (config: Mutable) => (config.workflow["testing"] as { execution: { authorization: { partitions: { id: string; paths: string[] }[] }; verification: { execution: Record<string, unknown> } } });

describe("configuration preflight", () => {
  it.each(["audit-mixed-providers", "audit-compatible-chat", "feature-interactive", "feature-automatic", "testing-plan", "testing-execute",
    "subscription-audit", "subscription-audit-gemini", "subscription-feature-automatic", "subscription-feature-interactive", "subscription-testing-plan", "subscription-testing-execute"])("accepts the shipped %s template", async (name) => {
    expect(codes(configurationDiagnostics(await template(name)))).toEqual([]);
  });

  it.each(["subscription-audit", "subscription-audit-gemini"])("has %s send Claude Code and Codex an effort word at every stage", async (name) => {
    // The templates' profiles sent no effort words, so a model named in them by hand ran at the CLI's own default.
    expect(configurationDiagnostics(await template(name)).filter(({ code }) => code.startsWith("MODEL_EFFORT"))).toEqual([]);
  });

  it("says when a fallback is another model, and refuses a dollar cap on a model with no known price", async () => {
    const config = mutable(await template("audit-mixed-providers"));
    const bound = execution(config)["modelEndpoints"] as Record<string, string>;
    const endpoints = execution(config)["endpoints"] as { id: string; apiKeyEnvVar?: string }[];
    const api = Object.keys(bound).filter((id) => endpoints.find((endpoint) => endpoint.id === bound[id])?.apiKeyEnvVar !== undefined);
    const [first, second] = api;
    if (first === undefined || second === undefined) throw new Error("FIXTURE_PROFILES_ABSENT");
    const model = (id: string) => { const profile = config.models[id]; if (profile === undefined) throw new Error("FIXTURE_PROFILE_ABSENT"); return profile; };
    execution(config)["fallbacks"] = { [first]: second };
    model(first)["modelId"] = "claude-opus-5-5"; model(second)["modelId"] = "claude-sonnet-5-5";
    const said = (code: string) => configurationDiagnostics(config as unknown as RunConfig).filter((diagnostic) => diagnostic.code === code).map(({ severity, path }) => `${severity} ${path}`);
    expect(said("FALLBACK_IS_ANOTHER_MODEL")).toEqual([`warning workflow.modelExecution.fallbacks.${first}`]);
    model(second)["modelId"] = "claude-opus-5-5";
    expect(said("FALLBACK_IS_ANOTHER_MODEL")).toEqual([]);
    execution(config)["maximumCostUsd"] = { [first]: 50 };
    expect(said("COST_CAP_UNPRICED")).toEqual([]);
    model(first)["modelId"] = "claude-unreleased";
    expect(said("COST_CAP_UNPRICED")).toEqual([`error workflow.modelExecution.maximumCostUsd.${first}`]);
  });

  it("names missing Audit roles and the preset's auditor profiles", async () => {
    const config = mutable(await template("audit-mixed-providers"));
    delete execution(config)["roles"];
    expect(codes(configurationDiagnostics(config as unknown as RunConfig))).toEqual(["MODEL_EXECUTION_ROLES_REQUIRED"]);
    execution(config)["roles"] = { planner: "auditor-a", verifier: "auditor-b" };
    // A critic is needed only when it is switched on.
    expect(configurationDiagnostics(config as unknown as RunConfig)).toEqual([]);
    config.workflow["critic"] = true;
    const critic = configurationDiagnostics(config as unknown as RunConfig);
    expect(critic).toEqual([expect.objectContaining({ code: "MODEL_CRITIC_PROFILE_REQUIRED", path: "workflow.modelExecution.roles.critic" })]);
    const balanced = mutable(await template("audit-compatible-chat"));
    // The three-finder preset's earlier name still runs three finders.
    balanced.workflow["preset"] = "audit-deep";
    execution(balanced)["roles"] = { planner: "auditor-a", verifier: "auditor-b", critic: "auditor-b" };
    expect(configurationDiagnostics(balanced as unknown as RunConfig)).toEqual([expect.objectContaining({ code: "MODEL_PROFILE_REQUIRED:auditor-c", path: "models.auditor-c" })]);
    delete balanced.workflow["modelExecution"];
    expect(codes(configurationDiagnostics(balanced as unknown as RunConfig))).toEqual(["RUNTIME_MODEL_EXECUTION_CONFIGURATION_REQUIRED"]);
  });

  it("reviews the plan only when the critic is switched on, whatever roles the configuration names", async () => {
    const nodes = (config: Mutable | RunConfig) => graphForConfiguration(config as unknown as RunConfig).nodes.map(({ id }) => id);
    // A critic role no longer switches the critic on; the template names one so that the switch alone turns it on.
    const config = mutable(await template("subscription-audit"));
    delete config.workflow["critic"];
    expect((execution(config)["roles"] as { critic?: string }).critic).toBeDefined();
    expect(nodes(config)).toEqual(["preflight", "auditor-a", "auditor-b", "consensus", "verification", "planner"]);
    config.workflow["critic"] = true;
    expect(nodes(config)).toEqual(["preflight", "auditor-a", "auditor-b", "consensus", "verification", "planner", "critic"]);
    for (const preset of ["diff-review", "diff-fast"]) expect(nodes({ ...config, workflow: { ...config.workflow, preset } })).toContain("critic");
    // Switched off, a preset that names a critic node leaves it out.
    const deep = mutable(await template("audit-mixed-providers"));
    deep.workflow["critic"] = false;
    expect(nodes(deep)).not.toContain("critic");
    expect(codes(configurationDiagnostics(deep as unknown as RunConfig))).toEqual([]);
    // The switch is an Audit setting, and a saved graph decides its own critic.
    expect(runConfigSchema.safeParse({ ...config, workflow: { ...config.workflow, critic: "yes" } }).success).toBe(false);
    expect(runConfigSchema.safeParse({ ...config, workflow: { graph: { id: "saved", version: "a".repeat(64) }, critic: true } }).error?.issues.map(({ path }) => path.join("."))).toEqual(["workflow.critic"]);
    expect(runConfigSchema.safeParse({ ...(await template("feature-automatic")), workflow: { ...(await template("feature-automatic")).workflow, critic: true } }).error?.issues.map(({ path }) => path.join("."))).toEqual(["workflow.critic"]);
  });

  it("searches for variants only when switched on, between verification and the planner, with a searcher named for it", async () => {
    const graph = (config: Mutable | RunConfig) => graphForConfiguration(config as unknown as RunConfig);
    const nodes = (config: Mutable | RunConfig) => graph(config).nodes.map(({ id }) => id);
    const edges = (config: Mutable | RunConfig) => graph(config).edges.map(({ from, to }) => `${from}>${to}`);
    const config = mutable(await template("subscription-audit"));
    // Off by default at every depth: the template says so, and a configuration that leaves it out runs as before.
    expect(config.workflow["variantSearch"]).toBe(false);
    expect(nodes(config)).not.toContain("variant-search");
    delete config.workflow["variantSearch"];
    expect(nodes(config)).toEqual(["preflight", "auditor-a", "auditor-b", "consensus", "verification", "planner"]);
    config.workflow["variantSearch"] = true;
    expect(nodes(config)).toEqual(["preflight", "auditor-a", "auditor-b", "consensus", "verification", "variant-search", "planner"]);
    expect(graph(config).nodes.find(({ id }) => id === "variant-search")).toMatchObject({ kind: "model", label: "Searching for variants" });
    expect(edges(config)).toEqual(expect.arrayContaining(["verification>variant-search", "variant-search>planner"]));
    expect(edges(config)).not.toContain("verification>planner");
    // With the critic on as well, the critic still follows the planner; every audit preset can search.
    config.workflow["critic"] = true;
    expect(nodes(config).slice(-3)).toEqual(["variant-search", "planner", "critic"]);
    for (const preset of ["diff-review", "diff-fast", "audit-three-finders"]) expect(nodes({ ...config, workflow: { ...config.workflow, preset } })).toContain("variant-search");
    // A searcher is needed only when the search is switched on, and its effort is checked against it like any stage's.
    expect(configurationDiagnostics(config as unknown as RunConfig)).toEqual([expect.objectContaining({ code: "MODEL_VARIANT_SEARCHER_PROFILE_REQUIRED", path: "workflow.modelExecution.roles.variantSearcher" })]);
    config.models["searcher"] = { ...config.models["auditor-a"], effort: { supported: ["low", "medium", "high"], collapse: {}, params: { low: { effort: "low" }, medium: { effort: "medium" }, high: { effort: "high" } } } };
    (execution(config)["modelEndpoints"] as Record<string, string>)["searcher"] = "claude-code";
    execution(config)["roles"] = { ...(execution(config)["roles"] as object), variantSearcher: "searcher" };
    execution(config)["stageEffort"] = { ...(execution(config)["stageEffort"] as object), variantSearch: "high" };
    expect(codes(configurationDiagnostics(config as unknown as RunConfig))).toEqual([]);
    execution(config)["stageEffort"] = { ...(execution(config)["stageEffort"] as object), variantSearch: "max" };
    expect(codes(configurationDiagnostics(config as unknown as RunConfig))).toEqual(["MODEL_EFFORT_UNSUPPORTED:searcher"]);
    // A scripted audit makes no model calls, so it has no search to run.
    const scripted = runConfigSchema.parse({ ...config, models: {}, workflow: { variantSearch: true } });
    expect(codes(configurationDiagnostics(scripted))).toEqual(["VARIANT_SEARCH_REQUIRES_MODEL_AUDIT"]);
  });

  it("checks each stage's effort against the profile it calls, and warns when a CLI would be sent no effort", async () => {
    const config = mutable(await template("subscription-audit"));
    const bare = { supported: ["low", "medium", "high"], collapse: { xhigh: "high" }, params: {} };
    const words = { supported: ["low", "medium", "high", "xhigh", "max"], collapse: {}, params: Object.fromEntries(["low", "medium", "high", "xhigh", "max"].map((level) => [level, { effort: level }])) };
    (config.models["auditor-a"] as Record<string, unknown>)["effort"] = bare;
    (config.models["auditor-b"] as Record<string, unknown>)["effort"] = { ...bare, params: { high: { effort: "high" } } };
    execution(config)["stageEffort"] = { discovery: { "auditor-a": "high", "auditor-b": "max" }, verification: "high", planner: "high" };
    const diagnostics = configurationDiagnostics(config as unknown as RunConfig);
    // auditor-b finds issues at max, which it neither supports nor collapses; the depth's level would have passed.
    expect(codes(diagnostics)).toEqual(["MODEL_EFFORT_UNSUPPORTED:auditor-b"]);
    expect(diagnostics.find(({ code }) => code === "MODEL_EFFORT_UNSUPPORTED:auditor-b")?.message).toContain("Stage discovery requests effort \"max\"");
    // auditor-a supports high but sends Claude Code nothing for it, so the CLI would run its own default.
    expect(diagnostics.filter(({ code }) => code.startsWith("MODEL_EFFORT_NOT_SENT")).map(({ code, path }) => [code, path])).toEqual([["MODEL_EFFORT_NOT_SENT:auditor-a", "models.auditor-a.effort.params"]]);
    (config.models["auditor-a"] as Record<string, unknown>)["effort"] = words;
    (config.models["auditor-b"] as Record<string, unknown>)["effort"] = words;
    expect(configurationDiagnostics(config as unknown as RunConfig).filter(({ code }) => code.startsWith("MODEL_EFFORT"))).toEqual([]);
  });

  it("warns about a missing second model only when severe rejection checks are enabled", async () => {
    const config = mutable(await template("subscription-audit"));
    const roles = execution(config)["roles"] as Record<string, string>;
    roles["secondOpinion"] = roles["verifier"] ?? "";
    const diagnostics = (secondOpinion: string) => configurationDiagnostics(runConfigSchema.parse({ ...config, verification: { ...config["verification"] as object, secondOpinion } }));
    expect(diagnostics("off").some(({ code }) => code === "MODEL_SECOND_OPINION_UNAVAILABLE")).toBe(false);
    const enabled = diagnostics("severe_rejections");
    expect(codes(enabled)).toEqual([]);
    expect(enabled.find(({ code }) => code === "MODEL_SECOND_OPINION_UNAVAILABLE")).toMatchObject({ severity: "warning", message: expect.stringContaining("verifier") });
  });

  it("checks the answer checker's effort, and warns when no model of another vendor can answer the plan's questions", async () => {
    const config = mutable(await template("subscription-audit"));
    // The planner is Claude, and the critic (Codex) answers the plan's questions too, at the effort it is set.
    (config.models["auditor-b"] as Record<string, unknown>)["effort"] = { supported: ["low", "medium", "high"], collapse: {}, params: { low: { effort: "low" }, medium: { effort: "medium" }, high: { effort: "high" } } };
    execution(config)["stageEffort"] = { answerCheck: "xhigh" };
    expect(codes(configurationDiagnostics(config as unknown as RunConfig))).toEqual(["MODEL_EFFORT_UNSUPPORTED:auditor-b"]);
    execution(config)["stageEffort"] = {};
    const answerCodes = () => configurationDiagnostics(config as unknown as RunConfig).filter(({ code }) => code.startsWith("MODEL_ANSWER_CHECK")).map(({ code, severity }) => [code, severity]);
    expect(answerCodes()).toEqual([]);
    // A named checker of the planner's vendor is no second opinion.
    execution(config)["roles"] = { ...(execution(config)["roles"] as object), answerChecker: "auditor-a" };
    expect(answerCodes()).toEqual([["MODEL_ANSWER_CHECKER_SAME_VENDOR", "warning"]]);
    // A lineup of one vendor has none, which the run only says when the check is asked for by name.
    execution(config)["roles"] = { planner: "auditor-a", verifier: "auditor-a" };
    (config.models["auditor-b"] as Record<string, unknown>)["provider"] = "anthropic";
    expect(answerCodes()).toEqual([]);
    config.workflow["answerCheck"] = true;
    expect(answerCodes()).toEqual([["MODEL_ANSWER_CHECK_NO_OTHER_VENDOR", "warning"]]);
    config.workflow["answerCheck"] = false;
    expect(answerCodes()).toEqual([]);
  });

  it("warns when the medium verifier outranks the verifier, which checks the critical and high issues", async () => {
    const config = mutable(await template("subscription-audit"));
    (config.models["auditor-a"] as Record<string, unknown>)["capabilityTier"] = "balanced";
    execution(config)["roles"] = { ...(execution(config)["roles"] as object), verifier: "auditor-a", mediumVerifier: "auditor-b" };
    const warned = configurationDiagnostics(config as unknown as RunConfig).filter(({ code }) => code === "MODEL_VERIFIER_WEAKER_THAN_MEDIUM_VERIFIER");
    expect(warned).toEqual([expect.objectContaining({ severity: "warning", path: "workflow.modelExecution.roles.verifier" })]);
    execution(config)["roles"] = { ...(execution(config)["roles"] as object), verifier: "auditor-b", mediumVerifier: "auditor-a" };
    expect(configurationDiagnostics(config as unknown as RunConfig).map(({ code }) => code)).not.toContain("MODEL_VERIFIER_WEAKER_THAN_MEDIUM_VERIFIER");
  });

  it("refuses a spend limit the runtime would ignore and flags other unenforced sections", async () => {
    const config = mutable(await template("audit-mixed-providers"));
    config["budgets"] = { maximumCostUsd: 5 };
    config["security"] = { excludeGlobs: ["secrets/**"] };
    config["contextPolicies"] = { discovery: "independent" };
    const diagnostics = configurationDiagnostics(config as unknown as RunConfig);
    expect(codes(diagnostics)).toEqual(["BUDGETS_NOT_ENFORCED"]);
    expect(diagnostics.find(({ code }) => code === "BUDGETS_NOT_ENFORCED")?.message).toContain("workflow.modelExecution.maximumTokens");
    // The dollar limit that is kept: the refusal said none existed.
    expect(diagnostics.find(({ code }) => code === "BUDGETS_NOT_ENFORCED")?.message).toContain("workflow.modelExecution.maximumCostUsd");
    expect(diagnostics.filter(({ severity }) => severity === "warning").map(({ code, path }) => [code, path])).toEqual(expect.arrayContaining([
      ["SECURITY_SETTINGS_NOT_ENFORCED", "security"], ["CONTEXT_POLICIES_NOT_ENFORCED", "contextPolicies"],
    ]));
    // A scripted Audit makes no model calls, so an ignored cap there is a warning, not a refusal.
    const scripted = runConfigSchema.parse(JSON.parse(await readFile(new URL("../../../examples/audit-balanced.json", import.meta.url), "utf8")));
    const warned = configurationDiagnostics({ ...scripted, models: {}, budgets: { maximumCostUsd: 5 } });
    expect(codes(warned)).toEqual([]);
    expect(warned.map(({ code }) => code)).toContain("BUDGETS_NOT_ENFORCED");
  });

  it("rejects native harness mode where no native stage is supported, with the canonical alternative", async () => {
    const config = mutable(await template("feature-automatic"));
    config["harness"] = { mode: "native" };
    const [diagnostic] = configurationDiagnostics(config as unknown as RunConfig);
    expect(diagnostic).toMatchObject({ code: "NATIVE_HARNESS_MODE_UNSUPPORTED", path: "harness.mode" });
    expect(diagnostic?.message).toContain("canonical");
  });

  it("reports missing capabilities: frontier analyst, writer tools and tier, unsupported effort", async () => {
    const config = mutable(await template("testing-execute"));
    const analyst = config.models["analyst"]; const writer = config.models["writer"];
    if (analyst === undefined || writer === undefined) throw new Error("TEMPLATE_PROFILE_ABSENT");
    analyst["capabilityTier"] = "balanced";
    writer["supports"] = { ...(writer["supports"] as object), tools: false };
    writer["capabilityTier"] = "fast";
    writer["effort"] = { supported: ["medium"], collapse: {}, params: {} };
    analyst["effort"] = { supported: ["medium"], collapse: {}, params: {} };
    const diagnostics = configurationDiagnostics(config as unknown as RunConfig);
    expect(codes(diagnostics)).toEqual(expect.arrayContaining(["TESTING_FRONTIER_ANALYST_REQUIRED", "TESTING_TASK_MODEL_CONFIGURATION_INVALID", "MODEL_EFFORT_UNSUPPORTED:analyst"]));
    // Writer effort follows the plan's routing, so an unsupported level is only a warning.
    expect(diagnostics).toContainEqual(expect.objectContaining({ code: "MODEL_EFFORT_UNSUPPORTED:writer", severity: "warning", path: "models.writer.effort" }));
    expect(diagnostics.find(({ message }) => message.includes("supports.tools"))?.path).toBe("workflow.testing.execution.models.fast");
    expect(diagnostics.some(({ code, path }) => code === "TESTING_TASK_MODEL_CONFIGURATION_INVALID" && path === "workflow.testing.execution.models.balanced")).toBe(true);
  });

  it("requires independent Feature reviewers and critic", async () => {
    const config = mutable(await template("feature-interactive"));
    const reviewer = config.models["reviewer-gemini"]; if (reviewer === undefined) throw new Error("TEMPLATE_PROFILE_ABSENT");
    reviewer["independenceGroup"] = "anthropic";
    (config.workflow["feature"] as { roles: Record<string, unknown> }).roles["critic"] = "planner";
    expect(codes(configurationDiagnostics(config as unknown as RunConfig))).toEqual(["FEATURE_REVIEW_INDEPENDENCE_REQUIRED", "FEATURE_CRITIC_INDEPENDENCE_REQUIRED"]);
  });

  it("refuses write grants that are not exact, verifiable test paths", async () => {
    const config = mutable(await template("testing-execute"));
    testing(config).execution.authorization.partitions[0] = { id: "tests", paths: ["test/**", ".git/config", "test/other.test.ts"] };
    const diagnostics = configurationDiagnostics(config as unknown as RunConfig);
    expect(codes(diagnostics).filter((code) => code === "TESTING_WRITE_PATH_INVALID")).toHaveLength(2);
    expect(diagnostics.some(({ message }) => message.startsWith("CONTROL_PLANE_WRITE_FORBIDDEN"))).toBe(true);
    expect(diagnostics.filter(({ code }) => code === "TESTING_WRITE_WITHOUT_VERIFICATION_CHECK").map(({ message }) => message.split(" ")[0])).toEqual(["test/**", ".git/config", "test/other.test.ts"]);
  });

  it("explains an unpinned sandbox image and absent execution authority through the schema", async () => {
    const config = mutable(await template("testing-execute"));
    testing(config).execution.verification.execution["image"] = "node:22";
    const unpinned = runConfigSchema.safeParse(config);
    expect(unpinned.success).toBe(false);
    expect(unpinned.error?.issues.map(({ message }) => message).join()).toContain("pinned by digest");
    const withoutAuthority = mutable(await template("testing-execute"));
    delete (withoutAuthority.workflow["testing"] as Record<string, unknown>)["execution"];
    expect(runConfigSchema.safeParse(withoutAuthority).error?.issues.some(({ path }) => path.join(".") === "workflow.testing.execution")).toBe(true);
  });
});

describe("environment preflight", () => {
  it("names each unset credential variable without reading or echoing values", async () => {
    const config = await template("audit-mixed-providers");
    const seen: string[] = [];
    const diagnostics = await environmentDiagnostics(config, { credential: (name) => { seen.push(name); return name === "ARBITRA_OPENAI_API_KEY" ? "value-never-reported" : undefined; } });
    expect(codes(diagnostics)).toEqual(["PROVIDER_CREDENTIAL_MISSING:anthropic", "PROVIDER_CREDENTIAL_MISSING:gemini"]);
    expect(diagnostics[0]?.message).toContain("ARBITRA_ANTHROPIC_API_KEY");
    expect(JSON.stringify(diagnostics)).not.toContain("value-never-reported");
    expect(seen.sort()).toEqual(["ARBITRA_ANTHROPIC_API_KEY", "ARBITRA_GEMINI_API_KEY", "ARBITRA_OPENAI_API_KEY"]);
  });

  it.each(["five_hour", "seven_day_opus"])("checks another Claude model after a %s refusal during resume", async (rateLimitType) => {
    const config = await template("subscription-audit-gemini");
    const root = await mkdtemp(join(tmpdir(), "arbitra-window-")); roots.push(root);
    const script = await writeCliStandIn(root, { vendor: "claude-code", replies: [{ kind: "usage_limit", rateLimitType }], reportFile: join(root, "report") });
    const lookup = (name: string) => name === "ARBITRA_CLAUDE_CODE_EXECUTABLE" ? script : name === "HOME" || name === "USERPROFILE" ? root : undefined;
    const limits = fileLimitLedger(join(root, "limits.json"));
    expect(await hasUsageRoom("claude", { lookup, limits })).toBe(false);
    const diagnostics = await environmentDiagnostics(config, { credential: absent, cliProbe: async (transport, options) => {
      if (transport === "claude-code-cli") return probeCliReadiness(transport, { ...options, lookup, limits });
      return { support: requireCliTransportSupport(transport), version: "1.0.0", versionSupported: true, auth: "logged_in", authDetail: null,
        usageLimit: null, installations: [], executable: { found: true, executable: { command: script, prefixArguments: [], path: script, source: "path" } } };
    } });
    const notice = diagnostics.find(({ code }) => code === "SUBSCRIPTION_CLI_USAGE_LIMIT_REACHED:claude-code");
    if (rateLimitType === "five_hour") {
      const entry = await limits.current("claude-code-cli", Date.now());
      expect(notice?.message).toContain("shared by all models until " + new Date(entry?.resetsAt ?? 0).toISOString());
    } else {
      expect(await limits.current("claude-code-cli", Date.now(), CLAUDE_ROOM_MODEL)).not.toBeNull();
      expect(notice).toBeUndefined();
    }
  });

  it("reports each subscription CLI state with the command that fixes it, without a model call", async () => {
    const config = await template("subscription-audit-gemini");
    const state = (transport: string, changes: Partial<CliReadiness>): CliReadiness => ({ support: requireCliTransportSupport(transport), version: "1.0.0", versionSupported: true, auth: "logged_in", authDetail: null, usageLimit: null, installations: [],
      executable: { found: true, executable: { command: "/bin/cli", prefixArguments: [], path: "/bin/cli", source: "path" } }, ...changes });
    const probe = (states: Record<string, Partial<CliReadiness>>): CliProbe => async (transport) => state(transport, states[transport] ?? {});
    const run = async (states: Record<string, Partial<CliReadiness>>) => environmentDiagnostics(config, { credential: absent, cliProbe: probe(states) });
    expect(codes(await run({}))).toEqual([]);
    const shared = { transport: "claude-code-cli", observedAt: 0, resetsAt: Date.parse("2099-01-01T00:00:00Z"), shared: true, message: "limit" };
    const claudeLimit = await run({ "claude-code-cli": { usageLimit: shared } });
    expect(claudeLimit.find(({ code }) => code === "SUBSCRIPTION_CLI_USAGE_LIMIT_REACHED:claude-code")?.message)
      .toContain("shared by all models until 2099-01-01T00:00:00.000Z");
    const mixed = await run({ "claude-code-cli": { usageLimit: shared, modelLimits: [{ ...shared, shared: false, modelId: "other" }] } });
    expect(JSON.stringify(mixed)).toContain("shared by all models");
    expect(JSON.stringify(mixed)).not.toContain("other models have their own");
    const diagnostics = await run({
      "claude-code-cli": { executable: { found: false, reason: "not_found", detail: "claude was not found" }, version: null, versionSupported: null, auth: null },
      "codex-cli": { auth: "not_logged_in", version: "0.100.0", versionSupported: false, usageLimit: { transport: "codex-cli", observedAt: 0, resetsAt: Date.parse("2099-01-01T00:00:00Z"), message: "limit" } },
      "antigravity-cli": { auth: "not_logged_in" },
    });
    expect(codes(diagnostics)).toEqual(["SUBSCRIPTION_CLI_NOT_INSTALLED:claude-code", "SUBSCRIPTION_CLI_VERSION_UNSUPPORTED:codex", "SUBSCRIPTION_CLI_NOT_LOGGED_IN:codex",
      "SUBSCRIPTION_CLI_USAGE_LIMIT_REACHED:codex", "SUBSCRIPTION_CLI_NOT_LOGGED_IN:antigravity"]);
    const message = (code: string) => diagnostics.find((diagnostic) => diagnostic.code === code)?.message ?? "";
    expect(message("SUBSCRIPTION_CLI_NOT_INSTALLED:claude-code")).toContain("ARBITRA_CLAUDE_CODE_EXECUTABLE");
    expect(message("SUBSCRIPTION_CLI_NOT_LOGGED_IN:codex")).toContain("codex login");
    expect(diagnostics.find(({ code }) => code === "SUBSCRIPTION_CLI_USAGE_LIMIT_REACHED:codex")).toMatchObject({ severity: "error", message: expect.stringContaining("2099-01-01T00:00:00.000Z") });
    expect(message("SUBSCRIPTION_CLI_NOT_LOGGED_IN:antigravity")).toContain("Run `agy` once");
    const warnings = (await run({ "antigravity-cli": { auth: "unverified" } })).filter(({ severity }) => severity === "warning").map(({ code }) => code);
    expect(warnings).toEqual(["SUBSCRIPTION_CLI_AUTH_UNVERIFIED:antigravity"]);
    // The versions are kept, so a resume can tell that a CLI updated itself while the run was paused.
    const versions = new Map<string, string | null>();
    await environmentDiagnostics(config, { credential: absent, cliProbe: probe({ "codex-cli": { version: "0.130.0" }, "antigravity-cli": { version: null, versionSupported: null } }), cliVersions: versions });
    expect(Object.fromEntries(versions)).toEqual({ "claude-code": "1.0.0", codex: "0.130.0", antigravity: null });
    // Observed live (October 26, 2026, macOS): the ChatGPT app's Codex CLI 0.158.0 did not know GPT-6.1 Sol, and the run
    // failed at its first call, blaming the subscription. Preflight now refuses it and names the fix.
    const execution = config.workflow["modelExecution"] as { endpoints: { id: string; transport: string }[]; modelEndpoints: Record<string, string> };
    const codexProfile = Object.entries(execution.modelEndpoints).find(([, endpoint]) => execution.endpoints.find(({ id }) => id === endpoint)?.transport === "codex-cli")?.[0] ?? "";
    const sol = { ...config, models: { ...config.models, [codexProfile]: { ...config.models[codexProfile], modelId: "gpt-6.1-sol" } } } as RunConfig;
    const tooOld = await environmentDiagnostics(sol, { credential: absent, cliProbe: probe({ "codex-cli": { version: "0.158.0" } }) });
    expect(codes(tooOld)).toEqual(["SUBSCRIPTION_CLI_TOO_OLD_FOR_MODEL:codex"]);
    expect(tooOld.find(({ severity }) => severity === "error")?.message).toContain("does not know gpt-6.1-sol, which needs 0.162.0 or later. Install the current Codex CLI (`npm install -g @openai/codex`)");
    expect(codes(await environmentDiagnostics(sol, { credential: absent, cliProbe: probe({ "codex-cli": { version: "0.164.0" } }) }))).toEqual([]);
    // The Antigravity CLI's limits are per model. Observed live (November 21, 2026, agy 1.5.14): Gemini 4 Argon met a
    // weekly limit of its own while the other Gemini models had all of theirs, and a limit kept for the whole CLI would
    // have refused for a week a run whose Argon finder falls back to Neon. A model at its limit is said; the run is
    // refused only when every model it calls through the CLI is out until a known time.
    const geminiProfile = Object.entries(execution.modelEndpoints).find(([, endpoint]) => execution.endpoints.find(({ id }) => id === endpoint)?.transport === "antigravity-cli")?.[0] ?? "";
    const argon = { ...config, models: { ...config.models, [geminiProfile]: { ...config.models[geminiProfile], modelId: "gemini-4-argon-high" }, "fallback-gemini": { ...config.models[geminiProfile], modelId: "gemini-4-neon-xhigh" } },
      workflow: { ...config.workflow, modelExecution: { ...execution, modelEndpoints: { ...execution.modelEndpoints, "fallback-gemini": execution.modelEndpoints[geminiProfile] }, fallbacks: { [geminiProfile]: "fallback-gemini" } } } } as RunConfig;
    const asked: (readonly string[] | undefined)[] = [];
    const limit = (modelId: string) => ({ transport: "antigravity-cli", modelId, observedAt: 0, resetsAt: Date.parse("2099-01-01T00:00:00Z"), message: "Individual quota reached" });
    const limited = (changes: Partial<CliReadiness>) => environmentDiagnostics(argon, { credential: absent, cliProbe: async (transport, options) => {
      if (transport === "antigravity-cli") asked.push(options.modelIds);
      return state(transport, transport === "antigravity-cli" ? changes : {});
    } });
    const argonOut = await limited({ modelLimits: [limit("gemini-4-argon-high")] });
    expect(asked[0]).toEqual(["gemini-4-argon-high", "gemini-4-neon-xhigh"]);
    expect(argonOut.map(({ code, severity }) => `${severity} ${code}`)).toEqual(["warning SUBSCRIPTION_CLI_USAGE_LIMIT_REACHED:antigravity"]);
    expect(argonOut[0]?.message).toContain("gemini-4-argon-high until 2099-01-01T00:00:00.000Z");
    expect((await limited({ modelLimits: [limit("gemini-4-argon-high"), limit("gemini-4-neon-xhigh")] })).map(({ code, severity }) => `${severity} ${code}`)).toEqual(["error SUBSCRIPTION_CLI_USAGE_LIMIT_REACHED:antigravity"]);
    // A limit an earlier build recorded for the whole CLI does not say which model is out.
    expect((await limited({ usageLimit: { transport: "antigravity-cli", observedAt: 0, resetsAt: Date.parse("2099-01-01T00:00:00Z"), message: "limit" } })).map(({ code, severity }) => `${severity} ${code}`))
      .toEqual(["warning SUBSCRIPTION_CLI_USAGE_LIMIT_REACHED:antigravity"]);
  });

  it("refuses live dispatch of template placeholder model identities", async () => {
    const config = await template("testing-plan");
    expect(codes(await environmentDiagnostics(config, { credential: present, liveDispatch: true }))).toEqual(["MODEL_IDENTITY_PLACEHOLDER:analyst", "MODEL_IDENTITY_PLACEHOLDER:planner"]);
    expect(codes(await environmentDiagnostics(config, { credential: present, liveDispatch: false }))).toEqual([]);
  });

  it("requires the Docker engine and pinned image for Testing execution but only warns for Audit checks", async () => {
    const execute = await template("testing-execute");
    expect(codes(await environmentDiagnostics(execute, { credential: present, sandbox: sandbox({ engine: "unavailable", image: "unknown", detail: "docker executable not found on PATH" }) }))).toEqual(["SANDBOX_ENGINE_UNAVAILABLE"]);
    const missing = await environmentDiagnostics(execute, { credential: present, sandbox: sandbox({ engine: "available", image: "absent", detail: null }) });
    expect(codes(missing)).toEqual([`SANDBOX_IMAGE_UNAVAILABLE:replace-with-your-local-test-image@sha256:${"0".repeat(64)}`]);
    expect(missing[0]?.message).toContain("never pulls");
    const audit = mutable(await template("audit-compatible-chat"));
    audit["verification"] = { execution: { driver: "docker", image: `local/node@sha256:${"a".repeat(64)}`, checks: [{ id: "unit", sourcePaths: ["src/session.ts"], executable: "/usr/local/bin/node", arguments: ["--test"] }] } };
    const unavailable = sandbox({ engine: "unavailable", image: "unknown", detail: null });
    const warnings = await environmentDiagnostics(audit as unknown as RunConfig, { credential: present, sandbox: unavailable });
    expect(warnings).toEqual([expect.objectContaining({ code: "SANDBOX_ENGINE_UNAVAILABLE", severity: "warning" })]);
    expect(await environmentDiagnostics(audit as unknown as RunConfig, { credential: present, sandbox: unavailable, includeWarnings: false })).toEqual([]);
  });

  it("inspects only the local Docker image store, never pulling", async () => {
    const image = `local/node@sha256:${"a".repeat(64)}`;
    const requests: ProcessRequest[] = [];
    const result = (value: Partial<BoundedProcessResult>): BoundedProcessResult => ({ exitCode: 0, stdout: "", stderr: "", stopped: null, ...value });
    const probe = (image: "present" | "absent") => new DockerTestSandbox({ async run(request) {
      requests.push(request);
      if (request.arguments[2] === "info") return result({ stdout: "linux\n" });
      return image === "present" ? result({ stdout: "sha256:abc" }) : result({ exitCode: 1, stderr: `Error: No such image: ${String(request.arguments.at(-1))}\n` });
    } });
    await expect(probe("present").inspect(image, new AbortController().signal)).resolves.toEqual({ engine: "available", image: "present", detail: null });
    await expect(probe("absent").inspect(image, new AbortController().signal)).resolves.toMatchObject({ engine: "available", image: "absent", detail: expect.stringContaining("No such image") });
    expect(requests.map(({ arguments: args }) => args.slice(2))).toEqual([["info", "--format", "{{.OSType}}"], ["image", "inspect", "--format", "{{.Id}}", image], ["info", "--format", "{{.OSType}}"], ["image", "inspect", "--format", "{{.Id}}", image]]);
    expect(requests.every(({ arguments: args, environment }) => !args.includes("pull") && !("DOCKER_HOST" in environment))).toBe(true);
    const missing = new DockerTestSandbox({ async run() { return result({ exitCode: null, stopped: "spawn_error" }); } });
    await expect(missing.inspect(image, new AbortController().signal)).resolves.toEqual({ engine: "unavailable", image: "unknown", detail: "docker executable not found on PATH" });
    await expect(missing.inspect("node:22", new AbortController().signal)).rejects.toThrow();
  });
});

describe("public runtime preflight", () => {
  async function repository() {
    const root = await mkdtemp(join(tmpdir(), "arbitra-preflight-")); roots.push(root);
    await smokeRepository(root);
    return root;
  }

  it.each([
    ["http://192.168.1.20:8000/v1", false],
    ["http://localhost.example.com", false],
    ["http://127.0.0.1.example.com", false],
    ["http://0.0.0.0:8000", false],
    ["http://localhost:8000", true],
    ["http://127.0.0.1:8000/v1", true],
    ["http://127.90.11.2", true],
    ["http://[::1]:8000", true],
    ["https://example.com/v1", true],
  ] as const)("opens saved endpoint %s and checks it before a run", async (url, allowed) => {
    const config = mutable(await template("audit-compatible-chat"));
    for (const endpoint of execution(config)["endpoints"] as { endpoint: string }[]) endpoint.endpoint = url;
    const saved = runConfigSchema.parse(JSON.parse(JSON.stringify(config)));
    expect(codes(configurationDiagnostics(saved)).includes("PROVIDER_HTTPS_REQUIRED")).toBe(!allowed);
    if (allowed) return;
    const root = await repository();
    const calls: string[] = [];
    const client = { send: async ({ url: target }: { url: string }) => { calls.push(target); return { status: 403, headers: {}, body: {} }; } };
    const core = new Orchestrator({ repository: root, stateDirectory: join(root, ".runs"), providerOptions: { client, credential: present }, keyCheckClient: client });
    expect((await core.preflight(saved)).valid).toBe(false);
    await expect(core.start(saved)).rejects.toThrow("PROVIDER_HTTPS_REQUIRED");
    expect(calls).toEqual([]);
  });

  it("fails before creating a run when a credential is missing, and dispatches nothing", async () => {
    const root = await repository();
    const provider = await smokeProvider();
    const core = new Orchestrator({ repository: root, stateDirectory: join(root, ".runs"), providerOptions: { ...provider.providerOptions, credential: absent }, testSandbox: provider.sandbox });
    const failure = await core.start(await template("feature-automatic")).catch((caught: unknown) => caught);
    expect(failure).toBeInstanceOf(PreflightError);
    expect((failure as PreflightError).statusCode).toBe(400);
    expect((failure as Error).message).toContain("PROVIDER_CREDENTIAL_MISSING:anthropic at workflow.modelExecution.endpoints.0.apiKeyEnvVar");
    expect(provider.calls).toHaveLength(0);
    await expect(readdir(join(root, ".runs", "runs"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("refuses a live run of an unedited template before any network request", async () => {
    const root = await repository();
    // No injected client: this is the production HTTP path, which must not be reached.
    const core = new Orchestrator({ repository: root, stateDirectory: join(root, ".runs"), providerOptions: { credential: present } });
    await expect(core.start(await template("testing-plan"))).rejects.toThrow("MODEL_IDENTITY_PLACEHOLDER:analyst");
  });

  it("reports configuration validity and environment readiness separately through the CLI core", async () => {
    const root = await repository();
    const core = orchestratorCore(new Orchestrator({ repository: root, stateDirectory: join(root, ".runs"), providerOptions: { credential: absent }, testSandbox: { ...(await smokeProvider()).sandbox, ...sandbox({ engine: "available", image: "absent", detail: null }) } }));
    const path = join(root, "execute.json");
    await writeFile(path, await readFile(new URL("../../../examples/model-backed/testing-execute.json", import.meta.url), "utf8"));
    const validation = await core.validate(path);
    expect(validation).toMatchObject({ disposition: "passed", reasons: [], value: { valid: true, ready: false, mode: "testing", preset: "testing-execute", modelBacked: true } });
    expect(codes((validation.value as { diagnostics: PreflightDiagnostic[] }).diagnostics)).toEqual(expect.arrayContaining(["MODEL_IDENTITY_PLACEHOLDER:analyst", "PROVIDER_CREDENTIAL_MISSING:anthropic", "PROVIDER_CREDENTIAL_MISSING:openai", `SANDBOX_IMAGE_UNAVAILABLE:replace-with-your-local-test-image@sha256:${"0".repeat(64)}`]));
    const run = await core.run(path);
    expect(run.disposition).toBe("system_failure");
    expect(run.reasons).toEqual(expect.arrayContaining(["preflight_failed", "PROVIDER_CREDENTIAL_MISSING:openai"]));
    const native = join(root, "native.json");
    await writeFile(native, JSON.stringify({ ...JSON.parse(await readFile(path, "utf8")) as object, harness: { mode: "native" } }));
    expect(await core.validate(native)).toMatchObject({ disposition: "failed", reasons: ["invalid_configuration", "NATIVE_HARNESS_CONFIGURATION_REQUIRED"], value: { valid: false } });
    const secret = join(root, "secret.json");
    await writeFile(secret, JSON.stringify({ ...JSON.parse(await readFile(path, "utf8")) as object, budgets: { apiKey: "not-a-real-key" } }));
    const rejected = await core.validate(secret);
    expect(rejected).toMatchObject({ disposition: "failed", value: { valid: false, diagnostics: [{ code: "RESOLVED_CREDENTIAL_FORBIDDEN" }] } });
    expect(JSON.stringify(rejected)).not.toContain("not-a-real-key");
  });

  it("classifies a scripted Audit as not model-backed and needing no credentials", async () => {
    const root = await repository();
    const report = await new Orchestrator({ repository: root, providerOptions: { credential: absent } }).preflight(JSON.parse(await readFile(new URL("../../../examples/audit-balanced.json", import.meta.url), "utf8")) as unknown);
    // The schema-only examples declare placeholder profiles but no modelExecution.
    expect(report).toMatchObject({ valid: false, modelBacked: true });
    expect(codes(report.diagnostics)).toContain("RUNTIME_MODEL_EXECUTION_CONFIGURATION_REQUIRED");
    const scripted = await new Orchestrator({ repository: root, providerOptions: { credential: absent } }).preflight({ ...(JSON.parse(await readFile(new URL("../../../examples/audit-balanced.json", import.meta.url), "utf8")) as object), models: {} });
    expect(scripted).toMatchObject({ valid: true, ready: true, modelBacked: false, diagnostics: [] });
  });

  it("asks each API key endpoint before Start whether it takes the key and knows the model, and is not ready when it does not", async () => {
    // Observed live (memoria, November 2026): only starting the run showed the Anthropic API route refused every call.
    const root = await repository();
    const config = mutable(await template("audit-mixed-providers"));
    for (const [id, modelId] of [["auditor-a", "gpt-5.5"], ["auditor-b", "claude-opus-9"], ["auditor-c", "gemini-3-pro"]] as const) (config.models as Record<string, { modelId: string; family: string }>)[id] = { ...(config.models as Record<string, { modelId: string; family: string }>)[id] as { modelId: string; family: string }, modelId, family: modelId };
    const asked: string[] = [];
    const keyCheckClient = { send: async ({ url }: { url: string }) => { asked.push(url); return url.includes("anthropic") ? { status: 404, headers: {}, body: { type: "error", error: { type: "not_found_error", message: "model: claude-opus-9" } } } : url.includes("openai") ? { status: 200, headers: {}, body: { data: [{ id: "gpt-5.5" }] } } : { status: 200, headers: {}, body: {} }; } };
    const report = await new Orchestrator({ repository: root, providerOptions: { credential: present }, keyCheckClient }).preflight(config);
    expect(asked.sort()).toEqual(["https://api.anthropic.com/v1/models/claude-opus-9", "https://api.openai.com/v1/models", "https://generativelanguage.googleapis.com/v1beta/models/gemini-3-pro"]);
    expect(report).toMatchObject({ valid: true, ready: false });
    expect(codes(report.diagnostics)).toEqual(["PROVIDER_MODEL_UNKNOWN:auditor-b"]);
    expect(report.apiKeys?.map(({ endpointId, state, models }) => ({ endpointId, state, known: models.map(({ known }) => known) }))).toEqual([
      { endpointId: "anthropic", state: "accepted", known: [false] }, { endpointId: "gemini", state: "accepted", known: [true] }, { endpointId: "openai", state: "accepted", known: [true] }]);
  });

  it("keeps preflight ready when only models metadata is forbidden", async () => {
    const root = await repository();
    const config = mutable(await template("audit-mixed-providers"));
    for (const [id, modelId] of [["auditor-a", "gpt-5.5"], ["auditor-b", "claude-opus-9"], ["auditor-c", "gemini-3-pro"]] as const) {
      Object.assign((config.models as Record<string, object>)[id] ?? {}, { modelId, family: modelId });
    }
    const keyCheckClient = { send: async () => ({ status: 403, headers: {}, body: {} }) };
    const report = await new Orchestrator({ repository: root, providerOptions: { credential: () => "metadata-only-fixture" }, keyCheckClient }).preflight(config);
    expect(report).toMatchObject({ valid: true, ready: true });
    expect(report.diagnostics.map(({ code, severity }) => [code.split(":")[0], severity])).toEqual(Array(3).fill(["PROVIDER_KEY_UNCHECKED", "warning"]));
  });
});

describe("advisor preflight", () => {
  it("reports advisor tiers that name under-tier or unbound profiles", async () => {
    const config = mutable(await template("testing-execute"));
    const execute = config.workflow["testing"] as { execution: Record<string, unknown> };
    const policy = { maximumUsesPerTask: 1, maximumContextTokens: 4000, maximumOutputTokens: 500, maximumTokensPerTask: 8000 };
    execute.execution["advisors"] = { ...policy, models: { frontier: "writer" } };
    expect(configurationDiagnostics(config as unknown as RunConfig)).toContainEqual(expect.objectContaining({ code: "ADVISOR_MODEL_CONFIGURATION_INVALID", path: "workflow.testing.execution.advisors" }));
    const analyst = config.models["analyst"]; if (analyst === undefined) throw new Error("TEMPLATE_PROFILE_ABSENT");
    config.models["advisor"] = { ...analyst };
    execute.execution["advisors"] = { ...policy, models: { frontier: "advisor" } };
    expect(configurationDiagnostics(config as unknown as RunConfig)).toContainEqual(expect.objectContaining({ code: "ADVISOR_MODEL_ENDPOINT_ABSENT:advisor", path: "workflow.testing.execution.advisors.models.frontier" }));
    delete config.models["advisor"];
    execute.execution["advisors"] = { ...policy, models: { frontier: "analyst" } };
    expect(codes(configurationDiagnostics(runConfigSchema.parse(config)))).toEqual([]);
  });
});

it.each([
  ["subscription-audit", "auditor-a", "max", "discovery"],
  ["feature-automatic", "planner", "high", "requirements"],
  ["testing-plan", "analyst", "high", "risk analysis"],
] as const)("refuses unsupported fallback efforts before spending in %s", async (name, id, level, stage) => {
  const config = mutable(await template(name));
  const settings = execution(config);
  const endpoints = settings["modelEndpoints"] as Record<string, string>;
  const all = ["low", "medium", "high", "xhigh", "max"];
  const primary = { ...config.models[id], effort: { supported: all, collapse: {}, params: {} } };
  config.models[id] = primary;
  config.models["middle"] = primary;
  endpoints["middle"] = endpoints[id] ?? "";
  endpoints["backup"] = endpoints[id] ?? "";
  settings["fallbacks"] = { [id]: "middle", middle: "backup", backup: id };
  if (level === "max") settings["stageEffort"] = { discovery: { [id]: level }, verification: level };
  const check = (collapse: Record<string, string>) => {
    config.models["backup"] = { ...primary, effort: { supported: all.filter((word) => word !== level), collapse, params: {} } };
    return configurationDiagnostics(config as unknown as RunConfig).filter(({ code }) => code.startsWith("FALLBACK_EFFORT_UNSUPPORTED:backup"));
  };
  const problems = check({});
  expect(problems).toHaveLength(1);
  expect(problems[0]?.severity).toBe("error");
  for (const term of [stage, level, id, "backup"]) expect(problems[0]?.message).toContain(term);
  expect(check({ [level]: "medium" })).toEqual([]);
});
