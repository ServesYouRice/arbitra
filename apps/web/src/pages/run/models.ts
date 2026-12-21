/**
 * The model profiles a configuration binds and the roles each one plays, read from the
 * configuration alone. `node` names the workflow node a role runs in, so a node's details
 * can show the models bound to it.
 */
export interface RoleBinding { readonly label: string; readonly node: string; /** The effort stage, where it is not the node's own. */ readonly stage?: string }
export interface ModelProfileSummary {
  readonly alias: string;
  readonly provider: string;
  readonly modelId: string;
  readonly family: string;
  readonly transport: string;
  readonly capabilityTier: string;
  readonly independenceGroup: string;
  readonly roles: readonly RoleBinding[];
  /** The templates ship placeholder identities that preflight refuses (`MODEL_IDENTITY_PLACEHOLDER`). */
  readonly placeholder: boolean;
}

export const PLACEHOLDER_PREFIX = "replace-with-";

export function modelProfiles(config: Readonly<Record<string, unknown>>): readonly ModelProfileSummary[] {
  const models = record(config["models"]);
  const workflow = record(config["workflow"]);
  const roles = new Map<string, RoleBinding[]>();
  const bind = (alias: unknown, binding: RoleBinding): void => { if (typeof alias === "string") roles.set(alias, [...(roles.get(alias) ?? []), binding]); };
  if (config["mode"] === "audit") {
    for (const alias of Object.keys(models)) if (alias.startsWith("auditor-")) bind(alias, { label: `auditor ${alias.slice("auditor-".length)}`, node: alias });
    const audit = record(record(workflow["modelExecution"])["roles"]);
    bind(audit["merger"] ?? audit["verifier"], { label: "merger", node: "consensus", stage: "clustering" });
    bind(audit["verifier"], { label: "verifier", node: "verification" });
    bind(audit["mediumVerifier"], { label: "medium verifier", node: "verification" });
    bind(audit["secondOpinion"], { label: "second opinion", node: "verification", stage: "secondOpinion" });
    bind(audit["planner"], { label: "planner", node: "planner" });
    bind(audit["critic"], { label: "critic", node: "critic" });
    bind(audit["critiqueChecker"], { label: "critique check", node: "critic", stage: "critiqueCheck" });
    bind(audit["variantSearcher"], { label: "variant searcher", node: "variant-search", stage: "variantSearch" });
  }
  if (config["mode"] === "feature") {
    const feature = record(record(workflow["feature"])["roles"]);
    for (const role of ["requirements", "exploration", "planner", "critic"]) bind(feature[role], { label: role, node: "feature" });
    for (const reviewer of Array.isArray(feature["reviewers"]) ? feature["reviewers"] : []) bind(reviewer, { label: "reviewer", node: "feature" });
  }
  if (config["mode"] === "testing") {
    const testing = record(workflow["testing"]);
    const testingRoles = record(testing["roles"]);
    bind(testingRoles["analyst"], { label: "analyst", node: "testing" });
    bind(testingRoles["planner"], { label: "planner", node: "testing" });
    const writers = record(record(testing["execution"])["models"]);
    for (const tier of ["fast", "balanced", "frontier"]) bind(writers[tier], { label: `${tier} writer`, node: "execute" });
  }
  return Object.freeze(Object.entries(models).map(([alias, value]) => {
    const profile = record(value);
    const text = (key: string): string => typeof profile[key] === "string" ? profile[key] as string : "unavailable";
    return Object.freeze({ alias, provider: text("provider"), modelId: text("modelId"), family: text("family"), transport: text("transport"), capabilityTier: text("capabilityTier"),
      independenceGroup: text("independenceGroup"), roles: Object.freeze(roles.get(alias) ?? []), placeholder: text("modelId").startsWith(PLACEHOLDER_PREFIX) || text("family").startsWith(PLACEHOLDER_PREFIX) });
  }));
}

/** A model ID as people say it: `claude-opus-5-5` → `Opus 5.5`, `gpt-6.1-sol` → `GPT-6.1 Sol`. Unknown IDs stay as they are. */
export function modelName(modelId: string): string {
  const claude = /^claude-(opus|sonnet|haiku|fable|mythos)-(\d+)(?:-(\d+))?/u.exec(modelId);
  if (claude !== null) return `${capitalise(claude[1] ?? "")} ${claude[2]}${claude[3] === undefined || claude[3].length > 2 ? "" : `.${claude[3]}`}`;
  const gpt = /^gpt-([\d.]+)(?:-([a-z]+))?$/u.exec(modelId);
  if (gpt !== null) return `GPT-${gpt[1]}${gpt[2] === undefined ? "" : ` ${capitalise(gpt[2])}`}`;
  const gemini = /^gemini-([\d.]+)-([a-z]+)(?:-([a-z]+))?$/u.exec(modelId);
  if (gemini !== null) return `Gemini ${gemini[1]} ${capitalise(gemini[2] ?? "")}${gemini[3] === undefined ? "" : ` ${gemini[3]}`}`;
  return modelId;
}
function capitalise(word: string): string { return word.charAt(0).toUpperCase() + word.slice(1); }

type EffortStage = "discovery" | "clustering" | "peerReview" | "verification" | "secondOpinion" | "critiqueCheck" | "variantSearch" | "planner" | "critic" | "revision";
/**
 * The effort a stage asks of a profile, in the vendor's own word: the stage's `stageEffort` (one level, or one per
 * profile), else verification's for the second opinion and the critique check, else the audit depth's (fast low,
 * deep high, otherwise medium), as the profile's `effort.params` sends it (a stored run's profile may send Opus
 * "xhigh" for "high"), or as the level the profile sends for it when the model does not take it (`effort.collapse`). A
 * model whose ID carries its effort (`gemini-3.8-flash-medium`) shows the level.
 */
export function effortFor(config: Readonly<Record<string, unknown>>, alias: string, stage: EffortStage): string {
  const depth = config["auditDepth"];
  const byDepth = depth === "fast" ? "low" : depth === "deep" ? "high" : "medium";
  const stages = record(record(record(config["workflow"])["modelExecution"])["stageEffort"]);
  const levelOf = (name: string): string | undefined => { const value = stages[name]; const own = typeof value === "string" ? value : record(value)[alias]; return typeof own === "string" ? own : undefined; };
  const asked = levelOf(stage) ?? (stage === "secondOpinion" || stage === "critiqueCheck" ? levelOf("verification") : undefined) ?? byDepth;
  const effort = record(record(record(config["models"])[alias])["effort"]);
  const level = Array.isArray(effort["supported"]) && !effort["supported"].includes(asked) ? String(record(effort["collapse"])[asked] ?? asked) : asked;
  const params = record(effort["params"])[level];
  const vendor = record(params)["effort"] ?? record(params)["reasoning_effort"];
  if (typeof vendor === "string") return vendor;
  const slug = /-(low|medium|high|xhigh|max)$/u.exec(String(record(record(config["models"])[alias])["modelId"] ?? ""))?.[1];
  return slug ?? level;
}

const ROLE_STAGES: readonly string[] = ["discovery", "clustering", "verification", "secondOpinion", "critiqueCheck", "variantSearch", "planner", "critic"];
/** The effort a role runs at (an auditor at finding's effort, a later stage at its own), or null for another role. */
export function roleEffort(config: Readonly<Record<string, unknown>>, alias: string, node: string): string | null {
  const stage = node.startsWith("auditor-") ? "discovery" : node;
  return ROLE_STAGES.includes(stage) ? effortFor(config, alias, stage as EffortStage) : null;
}

/** Each model node's label as the model that ran it and its effort, such as `Opus 5.5 · xhigh`, for graphs. */
const LEVEL_IN_ID = /-(low|medium|high|xhigh|max)$/u;

export function modelNodeLabels(config: Readonly<Record<string, unknown>> | null): ReadonlyMap<string, string> {
  if (config === null || config["mode"] !== "audit") return new Map();
  const profiles = modelProfiles(config);
  const name = (alias: unknown) => typeof alias === "string" ? profiles.find((profile) => profile.alias === alias) : undefined;
  const roles = record(record(record(config["workflow"])["modelExecution"])["roles"]);
  const labels = new Map<string, string>();
  // A model whose ID names its thinking level (Gemini 3.8 Flash high) already says its effort.
  const label = (profile: ModelProfileSummary, stage: EffortStage) => LEVEL_IN_ID.test(profile.modelId) ? modelName(profile.modelId) : `${modelName(profile.modelId)} · ${effortFor(config, profile.alias, stage)}`;
  for (const profile of profiles) if (profile.alias.startsWith("auditor-")) labels.set(profile.alias, label(profile, "discovery"));
  for (const [node, role, stage] of [["planner", "planner", "planner"], ["verification", "verifier", "verification"], ["critic", "critic", "critic"], ["variant-search", "variantSearcher", "variantSearch"]] as const) {
    const profile = name(roles[role]);
    if (profile !== undefined) labels.set(node, label(profile, stage));
  }
  return labels;
}

/** A profile's model at a stage's effort, such as `GPT-6.1 Sol · high`; null for an alias the configuration does not bind. */
export function profileLabel(config: Readonly<Record<string, unknown>> | null, alias: string, stage: EffortStage): string | null {
  const profile = config === null ? undefined : modelProfiles(config).find((candidate) => candidate.alias === alias);
  if (config === null || profile === undefined) return null;
  return LEVEL_IN_ID.test(profile.modelId) ? modelName(profile.modelId) : `${modelName(profile.modelId)} · ${effortFor(config, alias, stage)}`;
}

/**
 * A recorded model attempt's model and effort in the model's own word: the level arbitra applied (`effortResolved`) as
 * the run's profile for that model sends it, so a stored profile that sends Opus "xhigh" for "high" reads "xhigh".
 */
export function attemptLabel(config: Readonly<Record<string, unknown>> | null, modelId: string, level: string | null): string {
  if (LEVEL_IN_ID.test(modelId) || level === null) return modelName(modelId);
  const profile = Object.values(record(config?.["models"])).map(record).find((candidate) => candidate["modelId"] === modelId);
  const params = record(record(record(profile?.["effort"])["params"])[level]);
  const vendor = params["effort"] ?? params["reasoning_effort"];
  return `${modelName(modelId)} · ${typeof vendor === "string" ? vendor : level}`;
}

/** Who the configuration has check an issue of this severity: the verifier a critical or high one, the medium verifier (when named) the others. */
export function configuredChecker(config: Readonly<Record<string, unknown>> | null, severity: string): string | null {
  const roles = record(record(record(config?.["workflow"])["modelExecution"])["roles"]);
  const alias = severity === "critical" || severity === "high" ? roles["verifier"] : roles["mediumVerifier"] ?? roles["verifier"];
  return typeof alias === "string" ? profileLabel(config, alias, "verification") : null;
}

/**
 * The lineup's models of one strength (`frontier`, `balanced`, `fast`) that the run trusted with checking, merging,
 * planning or reviewing, by name, for "such as …". A model that only found issues is left out: the owner keeps
 * Gemini to optional finding and does not trust it with the core roles (October 25, 2026).
 */
export function modelsOfTier(config: Readonly<Record<string, unknown>> | null, tier: string): readonly string[] {
  return config === null ? [] : [...new Set(modelProfiles(config).filter(({ capabilityTier, placeholder, roles }) => capabilityTier === tier && !placeholder && roles.some(({ node }) => !node.startsWith("auditor-")))
    .map(({ modelId }) => modelName(modelId)))];
}

/** Names as a sentence lists them: "A", "A and B", "A, B and C". */
export function listWords(names: readonly string[]): string {
  return names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1) ?? ""}`;
}

export function record(value: unknown): Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
