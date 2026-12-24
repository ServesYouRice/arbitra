export interface ProviderQuirks {
  readonly systemPromptSupport: "full" | "discouraged" | "none";
  readonly toolLoopLimit: number;
}

/** Quirks nothing reads, still accepted in a profile saved while the templates set them (see `retiredQuirk` in the schema). */
const RETIRED = ["fewShotPolicy", "promptStyle", "documentPlacement", "historyPolicy", "samplingDefaults", "greedyDecodingSafe", "prefillSupported"] as const;

export function parseProviderQuirks(value: unknown): ProviderQuirks {
  const input = record(value, "quirks");
  exactKeys(input, ["systemPromptSupport", "toolLoopLimit", ...RETIRED], "quirks");
  return Object.freeze({
    systemPromptSupport: enumValue(input["systemPromptSupport"], ["full", "discouraged", "none"], "quirks.systemPromptSupport"),
    toolLoopLimit: positiveInteger(input["toolLoopLimit"], "quirks.toolLoopLimit"),
  });
}

export function record(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`INVALID_PROFILE:${path}: expected object`);
  return value as Record<string, unknown>;
}
export function exactKeys(value: Record<string, unknown>, keys: readonly string[], path: string): void {
  const allowed = new Set(keys);
  const unknown = Object.keys(value).filter((key) => !allowed.has(key));
  if (unknown.length > 0) throw new Error(`INVALID_PROFILE:${path}: unknown fields ${unknown.join(",")}`);
}
export function enumValue<const T extends string>(value: unknown, values: readonly T[], path: string): T {
  if (typeof value !== "string" || !(values as readonly string[]).includes(value)) throw new Error(`INVALID_PROFILE:${path}: expected ${values.join("|")}`);
  return value as T;
}
export function booleanValue(value: unknown, path: string): boolean {
  if (typeof value !== "boolean") throw new Error(`INVALID_PROFILE:${path}: expected boolean`);
  return value;
}
export function positiveInteger(value: unknown, path: string): number {
  if (!Number.isSafeInteger(value) || (value as number) <= 0) throw new Error(`INVALID_PROFILE:${path}: expected positive safe integer`);
  return value as number;
}
