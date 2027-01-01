import type { ModelProfile } from "@arbitra/schemas/model-profile.js";
import type { ProviderExecution } from "@arbitra/schemas/provider-execution.js";

export type AuditRoles = NonNullable<ProviderExecution["roles"]>;

/** Who answers a severe rejection a second time: the configured role, else the critic, else another auditor. */
export function secondOpinionProfile(roles: AuditRoles, auditorIds: readonly string[], models: Readonly<Record<string, Pick<ModelProfile, "provider" | "transport">>>): { profile: string } | { profile: undefined; unavailable: string } {
  const { verifier } = roles;
  const chosen = roles.secondOpinion ?? [roles.critic, ...auditorIds].find(id => {
    if (id === undefined || id === verifier || !Object.hasOwn(models, id)) return false;
    const model = models[id];
    return model !== undefined && !isGemini(model);
  });
  if (chosen === verifier) return { profile: undefined, unavailable: "the selected second model is the verifier itself" };
  if (chosen === undefined) return { profile: undefined, unavailable: "no second model is available besides the verifier" };
  return { profile: chosen };
}

/** Who decides whether two findings are one issue: the merger, else the verifier. */
export function mergerProfile(roles: AuditRoles): string { return roles.merger ?? roles.verifier; }

/**
 * Who checks an issue against the code: a critical or high one always the verifier, the strongest checker; one below
 * high the medium verifier when the run names one (a cheap audit checks medium issues with Sonnet), else the verifier.
 */
export function checkerProfile(roles: AuditRoles, severity: string): string {
  return severity === "critical" || severity === "high" ? roles.verifier : roles.mediumVerifier ?? roles.verifier;
}

/** Google's transports, as the new-run page tells a Gemini profile apart: through Antigravity, the Gemini CLI or Gemini's API. */
const GEMINI_TRANSPORTS: ReadonlySet<string> = new Set(["antigravity-cli", "gemini-cli", "gemini-native"]);
/**
 * Whether a profile is a Gemini model: by its vendor or by the transport that reaches it. By the owner's rule Gemini
 * only does optional work (a third finder, the variant search) and is not trusted with checking, merging or planning,
 * so no role is handed to it by default.
 */
export const isGemini = (model: Pick<ModelProfile, "provider" | "transport">): boolean => model.provider === "google" || GEMINI_TRANSPORTS.has(model.transport);

/**
 * Who answers the plan's blocking questions on its own (`workflow.answerCheck`): a model of another vendor than the
 * planner's, its vendor being the profile's `provider`. The configured role, else the critic, else the second opinion,
 * else a finder, whichever is first of another vendor and not Gemini (answering the plan's questions is planning);
 * undefined when the lineup has none, or when the configured role is the planner's vendor. A role the operator names
 * is taken as named, Gemini or not.
 */
export function answerCheckerProfile(roles: AuditRoles, auditorIds: readonly string[], models: Readonly<Record<string, Pick<ModelProfile, "provider" | "transport">>>): string | undefined {
  const profile = (id: string | undefined) => id === undefined || !Object.hasOwn(models, id) ? undefined : models[id];
  const planner = profile(roles.planner)?.provider;
  const other = (id: string | undefined): id is string => { const model = profile(id); return model !== undefined && model.provider !== planner; };
  if (roles.answerChecker !== undefined) return other(roles.answerChecker) ? roles.answerChecker : undefined;
  return [roles.critic, secondOpinionProfile(roles, auditorIds, models).profile, ...auditorIds].find((id): id is string => { const model = profile(id); return model !== undefined && other(id) && !isGemini(model); });
}
