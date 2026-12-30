import { createHash } from "node:crypto";
import { canonicalJson } from "@arbitra/core/config/config-store.js";
import type { RunConfig } from "@arbitra/schemas/config.js";

/** Match ModelActivities: routing and spending limits may change on resume.
 * Only the identity copy omits them. Execution still enforces the supplied settings. */
function identityConfig(config: RunConfig) {
  const execution = config.workflow["modelExecution"];
  if (typeof execution !== "object" || execution === null || Array.isArray(execution)) return config;
  const settings = { ...execution } as Record<string, unknown>;
  for (const key of ["maximumTokens", "maximumCostUsd", "fallbacks", "fallbackWaitMs"]) delete settings[key];
  return { ...config, workflow: { ...config.workflow, modelExecution: settings } };
}

export function testingBinding(config: RunConfig, inputs: Record<string, unknown>) {
  const digest = (value: unknown) => createHash("sha256").update(canonicalJson({ ...inputs, config: value })).digest("hex");
  const fingerprint = digest(identityConfig(config));
  // Older records can be matched only against the exact original configuration.
  return { fingerprint, matches: (saved: string) => saved === fingerprint || saved === digest(config) };
}
