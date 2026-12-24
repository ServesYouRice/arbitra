import { z } from "zod";

export const MODEL_PROFILE_SCHEMA_VERSION = 1 as const;

export const capabilityTierSchema = z.enum(["frontier", "balanced", "fast"]);
/** Effort levels in the subscription CLIs' own words (Claude Code `--effort`, Codex `model_reasoning_effort`). */
export const effortLevelSchema = z.enum(["low", "medium", "high", "xhigh", "max"]);

/**
 * A quirk nothing reads. Templates stopped setting these on December 24, 2026, and a profile saved before still opens
 * and keeps what it says: a recorded call's identity is hashed over its whole profile, in this schema's key order, so
 * dropping or moving one would have a stopped run ask every call again.
 */
const retiredQuirk = z.unknown().optional();

const providerParameterSchema = z.union([z.string(), z.number(), z.boolean()]);

export const modelProfileSchema = z.object({
  schemaVersion: z.literal(MODEL_PROFILE_SCHEMA_VERSION),
  provider: z.string().min(1),
  modelId: z.string().min(1),
  transport: z.string().min(1),
  servedBy: z.string().min(1).nullable(),
  family: z.string().min(1),
  independenceGroup: z.string().min(1),
  capabilityTier: capabilityTierSchema,
  supports: z.object({
    tools: z.boolean(),
    parallelToolCalls: z.boolean(),
    structuredOutput: z.boolean(),
    reasoning: z.boolean(),
    promptCaching: z.boolean(),
    batch: z.boolean(),
    vision: z.boolean(),
  }).strict(),
  limits: z.object({
    contextTokens: z.number().int().positive().nullable(),
    maxOutputTokens: z.number().int().positive().nullable(),
  }).strict(),
  effort: z.object({
    supported: z.array(effortLevelSchema),
    collapse: z.partialRecord(effortLevelSchema, effortLevelSchema),
    params: z.partialRecord(effortLevelSchema, z.record(z.string(), providerParameterSchema)),
  }).strict(),
  quirks: z.object({
    systemPromptSupport: z.enum(["full", "discouraged", "none"]),
    fewShotPolicy: retiredQuirk,
    promptStyle: retiredQuirk,
    documentPlacement: retiredQuirk,
    historyPolicy: retiredQuirk,
    samplingDefaults: retiredQuirk,
    greedyDecodingSafe: retiredQuirk,
    toolLoopLimit: z.number().int().nonnegative(),
    prefillSupported: retiredQuirk,
  }).strict(),
  structuredOutputDialect: z.enum([
    "openai_strict",
    "gemini",
    "anthropic_tool",
    "json_mode",
    "prompt_json",
    "none",
  ]),
}).strict();

export type CapabilityTier = z.infer<typeof capabilityTierSchema>;
export type EffortLevel = z.infer<typeof effortLevelSchema>;
export type ModelProfile = z.infer<typeof modelProfileSchema>;
