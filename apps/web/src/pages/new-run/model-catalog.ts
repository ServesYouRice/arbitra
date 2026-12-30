import { modelName } from "../run/models.js";
import { setIn, type Draft } from "./draft.js";

/**
 * The models arbitra knows to work on each transport, offered as choices so a model ID cannot be mistyped. Choosing
 * one also sets the profile's family, capability tier, limits and effort words. A model not listed can still be named
 * ("another model ID"), and the full configuration stays editable as JSON. The first entry of each list is the
 * recommended one: the model the benchmark runs used, and Gemini at high thinking (the runs used medium only to
 * shorten them). What the CLIs on this computer list is joined to it (offeredCatalog), so a model newer than this list
 * is a choice too.
 */
export interface CatalogModel {
  /** What its CLI calls it, for a model only the CLI's list has. */
  readonly name?: string;
  readonly modelId: string; readonly family: string; readonly tier: "frontier" | "balanced" | "fast"; readonly note: string;
  readonly limits?: { readonly contextTokens: number; readonly maxOutputTokens: number };
  /** The effort words the model's CLI accepts for it; each level is sent as its own word. None for a model whose
   * words are not known, or whose effort is part of its model ID (Gemini through the Antigravity CLI). */
  readonly efforts?: readonly string[];
}

/** What Claude Code 2.1.354 (`--effort`) and Codex 0.179.0 (`model_reasoning_effort`) accept for these models. The CLIs
 * know more words (`minimal`, `ultra`, `persistent`); arbitra uses none of them (ultra delegates to sub-agents a
 * tool-less call cannot use, persistent works on far past one answer). */
const CLI_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

const CLAUDE: readonly CatalogModel[] = [
  { modelId: "claude-opus-5-5", family: "claude", tier: "frontier", note: "used by the measured runs", limits: { contextTokens: 320_000, maxOutputTokens: 128_000 }, efforts: CLI_EFFORTS },
  // Opus 5.6, Fable 5.2 and Sonnet 5.6 take Opus 5.5's measured window through Claude Code; their API window is 1M, their output 128K.
  { modelId: "claude-opus-5-6", family: "claude", tier: "frontier", note: "newest Opus", limits: { contextTokens: 320_000, maxOutputTokens: 128_000 }, efforts: CLI_EFFORTS },
  { modelId: "claude-fable-5-2", family: "claude", tier: "frontier", note: "most capable, heaviest on usage", limits: { contextTokens: 320_000, maxOutputTokens: 128_000 }, efforts: CLI_EFFORTS },
  { modelId: "claude-sonnet-5-5", family: "claude", tier: "balanced", note: "balanced", efforts: CLI_EFFORTS },
  { modelId: "claude-sonnet-5-6", family: "claude", tier: "balanced", note: "newest Sonnet", limits: { contextTokens: 320_000, maxOutputTokens: 128_000 }, efforts: CLI_EFFORTS },
  { modelId: "claude-haiku-5-5", family: "claude", tier: "fast", note: "fast, light on usage", efforts: CLI_EFFORTS },
  { modelId: "claude-sonnet-5", family: "claude", tier: "balanced", note: "older Sonnet" },
  { modelId: "claude-haiku-4-5-20251001", family: "claude", tier: "fast", note: "previous Haiku" },
];
const OPENAI: readonly CatalogModel[] = [
  { modelId: "gpt-6.1-sol", family: "gpt", tier: "frontier", note: "used by the measured runs", limits: { contextTokens: 312_000, maxOutputTokens: 64_000 }, efforts: CLI_EFFORTS },
  // Codex lists the same windows for both Sols (500,000 tokens, 872,000 at most), so 6.2 takes 6.1's measured limits.
  // It stays second: the measured runs used 6.1.
  { modelId: "gpt-6.2-sol", family: "gpt", tier: "frontier", note: "newest Sol", limits: { contextTokens: 312_000, maxOutputTokens: 64_000 }, efforts: CLI_EFFORTS },
  // The Astras' and Lunas' window is smaller than Sol's: Codex 0.179.0's own catalogue gives each 272,000 tokens and uses
  // 95% of it, 258,400. 240,000 leaves room for what Codex adds to a prompt and for a prompt estimated a little short.
  { modelId: "gpt-6.3-astra", family: "gpt", tier: "frontier", note: "most capable, heaviest on usage", limits: { contextTokens: 240_000, maxOutputTokens: 64_000 }, efforts: CLI_EFFORTS },
  { modelId: "gpt-6.2-astra", family: "gpt", tier: "frontier", note: "previous Astra", limits: { contextTokens: 240_000, maxOutputTokens: 64_000 }, efforts: CLI_EFFORTS },
  { modelId: "gpt-6-luna", family: "gpt", tier: "balanced", note: "faster, lighter on usage", limits: { contextTokens: 240_000, maxOutputTokens: 64_000 }, efforts: CLI_EFFORTS },
  { modelId: "gpt-5.6-luna", family: "gpt", tier: "balanced", note: "previous Luna", limits: { contextTokens: 240_000, maxOutputTokens: 64_000 } },
];
const GEMINI_LIMITS = { contextTokens: 240_000, maxOutputTokens: 65_536 } as const;
const GEMINI_CLI: readonly CatalogModel[] = [
  { modelId: "gemini-3.8-flash-high", family: "gemini", tier: "frontier", note: "high thinking", limits: GEMINI_LIMITS },
  { modelId: "gemini-3.8-flash-medium", family: "gemini", tier: "frontier", note: "medium thinking, faster", limits: GEMINI_LIMITS },
  { modelId: "gemini-3.8-flash-low", family: "gemini", tier: "fast", note: "low thinking, fast but less reliable", limits: GEMINI_LIMITS },
];
const GEMINI_API: readonly CatalogModel[] = [
  { modelId: "gemini-3.8-flash", family: "gemini", tier: "frontier", note: "" },
  { modelId: "gemini-3.5-flash", family: "gemini", tier: "balanced", note: "" },
  { modelId: "gemini-3.1-flash-lite", family: "gemini", tier: "fast", note: "" },
];

/** Known models by transport; a transport without a list (an OpenAI-compatible endpoint) takes a typed model ID. */
export const MODEL_CATALOG: Readonly<Record<string, readonly CatalogModel[]>> = {
  "claude-code-cli": CLAUDE, "anthropic-messages": CLAUDE,
  "codex-cli": OPENAI, "openai-responses": OPENAI,
  "antigravity-cli": GEMINI_CLI, "gemini-native": GEMINI_API,
};

/** A model a CLI on this machine lists; Claude Code and Codex also say what it is and which efforts it takes. */
export interface OfferedModel { readonly id: string; readonly name: string; readonly description?: string; readonly efforts?: readonly string[] }
/** The models the CLIs on this machine say they offer, by transport; none for a CLI that gave no list. */
export type OfferedModels = Readonly<Record<string, readonly OfferedModel[]>>;
const ORCHESTRATOR = /orchestrator/iu;
const THINKING = ["low", "medium", "high", "xhigh"] as const;
/** A model ID's thinking level by its last word (`-high`), higher first when sorted; an ID without one ranks lowest. */
const thinking = (modelId: string): number => THINKING.indexOf(modelId.slice(modelId.lastIndexOf("-") + 1) as typeof THINKING[number]);

/**
 * Antigravity recommendations put Neon first as promised by the template. Google's Antigravity blog (November
 * 2026, https://antigravity.google/blog/gemini-4-neon-in-google-antigravity/): Gemini 4 Neon brings frontier-level
 * intelligence and "sits between Gemini 4 Carbon for your deepest long-horizon projects and Gemini 4 Hydrogen for rapid
 * everyday execution"; Gemini 4 Argon (September 30, 2026) is the earlier frontier model. Carbon was first offered to the
 * owner's account on agy 1.5.18 (November 26, 2026), at low, medium and high. A Gemini model of none of these families goes last.
 */
const GEMINI_FAMILIES: readonly { readonly pattern: RegExp; readonly tier: CatalogModel["tier"]; readonly note: string }[] = [
  { pattern: /neon/iu, tier: "frontier", note: "frontier, Google's recommended" },
  { pattern: /carbon/iu, tier: "frontier", note: "deepest, for long-horizon work" },
  { pattern: /argon/iu, tier: "frontier", note: "earlier frontier, its own weekly limit" },
  { pattern: /hydrogen/iu, tier: "balanced", note: "fast" },
  { pattern: /flash/iu, tier: "frontier", note: "fast" },
];
const familyOf = (modelId: string): number => { const index = GEMINI_FAMILIES.findIndex(({ pattern }) => pattern.test(modelId)); return index < 0 ? GEMINI_FAMILIES.length : index; };

/** A model Antigravity offers as a choice: the catalog's entry, or one made from its ID with its family's words. */
export function antigravityModel(modelId: string): CatalogModel {
  const known = GEMINI_CLI.find((model) => model.modelId === modelId);
  if (known !== undefined) return known;
  const family = GEMINI_FAMILIES[familyOf(modelId)];
  return { modelId, family: "gemini", tier: family?.tier ?? "frontier", note: family?.note ?? "offered by your CLI", limits: GEMINI_LIMITS };
}

/**
 * How Claude Code's and Codex's lists are read. Codex's is its whole picker, so a model missing there is one it does not
 * offer. Claude Code's is its `/model` menu, which names the newest model of each line and leaves out earlier ones it
 * still answers with (Opus 5.5, December 21, 2026), so it only adds. The limits are for a model arbitra does not know:
 * the smallest window known of the vendor's current models, less what the CLI itself puts in it.
 */
const CLI_LISTS: Readonly<Record<string, { readonly family: string; readonly whole: boolean; readonly limits: NonNullable<CatalogModel["limits"]> }>> = {
  "claude-code-cli": { family: "claude", whole: false, limits: { contextTokens: 180_000, maxOutputTokens: 64_000 } },
  "codex-cli": { family: "gpt", whole: true, limits: { contextTokens: 240_000, maxOutputTokens: 64_000 } },
};

/** The limits for a model ID typed for a CLI and not known here, so it does not keep the larger window of the model it replaces. */
export const typedLimits = (transport: string): CatalogModel["limits"] => CLI_LISTS[transport]?.limits;

/** Whether this machine's CLI gave its whole list and the model is not in it. */
export function notListed(transport: string, modelId: string, offered: OfferedModels): boolean {
  return CLI_LISTS[transport]?.whole === true && offered[transport]?.some(({ id }) => id === modelId) === false;
}

/** A Claude or GPT model's line and version (`claude-opus-5-6`: opus, 5.6), or null for an ID named another way. */
function versionOf(modelId: string): { readonly line: string; readonly version: number } | null {
  const [, claude, major, minor] = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/u.exec(modelId) ?? [];
  if (claude !== undefined) return { line: claude, version: Number(major) * 100 + Number(minor ?? 0) };
  const [, whole, part, gpt] = /^gpt-(\d+)(?:\.(\d{1,2}))?(?:-([a-z]+))?$/u.exec(modelId) ?? [];
  return whole === undefined ? null : { line: gpt ?? "", version: Number(whole) * 100 + Number(part ?? 0) };
}

/** Whether a later version of the same line is among `modelIds`; a GPT model of no line (`gpt-5.5`) is held against every one. */
function superseded(modelId: string, modelIds: readonly string[]): boolean {
  const own = versionOf(modelId);
  return own !== null && modelIds.some((id) => { const other = versionOf(id); return other !== null && (own.line === "" || other.line === own.line) && other.version > own.version; });
}

/** A CLI's list without the models a later one of the same line replaces: what it offers, in a few names. */
export const latestOf = (models: readonly OfferedModel[]): readonly OfferedModel[] => models.filter(({ id }) => !superseded(id, models.map((model) => model.id)));

function modelTier(id: string): CatalogModel["tier"] {
  const line = versionOf(id)?.line ?? "";
  return /^(?:opus|fable|mythos|sol|astra)$/u.test(line) ? "frontier" : line === "haiku" ? "fast" : "balanced";
}

/** An unlisted model keeps the chosen family but inherits no settings from its predecessor. */
export function typedModel(transport: string, modelId: string, family: string): CatalogModel {
  if (transport === "antigravity-cli" && /gemini|argon/iu.test(modelId)) return { ...antigravityModel(modelId), family };
  const limits = typedLimits(transport);
  return { modelId, family, tier: modelTier(modelId), note: "", ...(limits === undefined ? {} : { limits }) };
}

/** A model Claude Code or Codex lists and arbitra does not know, in the CLI's own words, with limits any current model of the vendor holds. */
function listedModel({ id, name, description, efforts }: OfferedModel, { family, limits }: { readonly family: string; readonly limits: NonNullable<CatalogModel["limits"]> }): CatalogModel {
  return { modelId: id, name, family, tier: modelTier(id), note: (description ?? "").replace(/\.$/u, ""), limits, ...(efforts === undefined ? {} : { efforts }) };
}

/** What a choice is called: as people say its ID, else what its CLI calls it. */
export function choiceName({ modelId, name }: Pick<CatalogModel, "modelId" | "name">): string {
  const said = modelName(modelId);
  return said === modelId ? name ?? said : said;
}

/**
 * A transport's choices with the models its CLI offers added.
 *
 * Claude Code's and Codex's: the models arbitra knows first, in its order, then those only the CLI lists, unless a
 * later one of the same line is offered. A known model Codex does not list is left out.
 *
 * Antigravity's: only Gemini models are added, as it also serves other vendors' models, whose findings would not be
 * independent of the Claude and GPT auditors. They are ranked by family (Neon, Carbon, Argon, Hydrogen, Flash) and each
 * at its highest thinking first, so the first, Neon where it is offered, is the recommended choice.
 */
export function offeredCatalog(transport: string, offered: OfferedModels): readonly CatalogModel[] | undefined {
  const base = MODEL_CATALOG[transport];
  const listed = offered[transport];
  if (base === undefined || listed === undefined) return base;
  const list = CLI_LISTS[transport];
  if (list !== undefined) {
    const known = base.filter(({ modelId }) => !notListed(transport, modelId, offered)).map((model) => {
      const reported = listed.find(({ id }) => id === model.modelId)?.efforts;
      if (reported === undefined) return model;
      const efforts = CLI_EFFORTS.filter((level) => reported.includes(level));
      const choice = { ...model };
      if (efforts.length === 0) delete choice.efforts;
      else choice.efforts = efforts;
      return choice;
    });
    const every = [...known.map(({ modelId }) => modelId), ...listed.map(({ id }) => id)];
    return [...known, ...listed.filter(({ id }) => !base.some(({ modelId }) => modelId === id) && !superseded(id, every)).map((model) => listedModel(model, list))];
  }
  if (transport !== "antigravity-cli") return base;
  // An orchestrator ("Orchestrator (Argon)") hands work to other models, so its findings are not one model's; a model at
  // several thinking levels (`gemini-4-neon-low` to `-xhigh`) is offered at its highest first.
  const extra = listed.filter(({ id }) => /gemini|argon/iu.test(id) && !ORCHESTRATOR.test(id) && !base.some(({ modelId }) => modelId === id)).map(({ id }) => antigravityModel(id));
  return [...extra, ...base].sort((a, b) => familyOf(a.modelId) - familyOf(b.modelId) || thinking(b.modelId) - thinking(a.modelId));
}

/**
 * The recommended choice of a transport: the first Antigravity offers, and for any other the catalog's first, the model
 * the measured runs used; undefined when the CLI does not offer that one, since no other was measured.
 */
export function recommendedModel(transport: string, offered: OfferedModels): CatalogModel | undefined {
  const choices = offeredCatalog(transport, offered);
  if (transport === "antigravity-cli") {
    const listed = offered[transport];
    // Static entries remain available by hand, but a reported list bounds automatic choices.
    return listed === undefined ? choices?.[0] : choices?.find(model => listed.some(({ id }) => id === model.modelId));
  }
  return choices?.find(({ modelId }) => modelId === MODEL_CATALOG[transport]?.[0]?.modelId);
}

/**
 * Antigravity's usage limits are per group of models, not per account. Observed live (November 21, 2026, agy 1.5.14):
 * Gemini 4 Argon High met a weekly limit of its own after 34 minutes of a finder ("Individual quota reached ... Resets in
 * 167h"), while the other Gemini models (Neon, Hydrogen, Flash), which share a five-hour and a weekly limit, had all of
 * theirs left. Keep the historical grouping for saved choices. Only known groups qualify for a new fallback.
 */
export const usageGroup = (modelId: string): "argon" | "gemini" => /argon/iu.test(modelId) ? "argon" : "gemini";

/**
 * The model a Gemini profile through Antigravity goes on with when its own usage limit is out: the first in the ranking
 * of the other group, among the models the CLI lists (Argon for Neon, Hydrogen or Flash; Neon for Argon). Undefined
 * for any other transport, or when the CLI lists none.
 */
export function otherLimitModel(transport: string, modelId: string, offered: OfferedModels): CatalogModel | undefined {
  const listed = offered[transport];
  if (transport !== "antigravity-cli" || listed === undefined || !/gemini|argon/iu.test(modelId)) return undefined;
  const knownGroup = (id: string) => /argon|neon|hydrogen|flash/iu.test(id) ? usageGroup(id) : undefined;
  const source = knownGroup(modelId);
  if (source === undefined) return undefined;
  const other = source === "argon" ? "gemini" : "argon";
  return offeredCatalog(transport, offered)?.find(model => knownGroup(model.modelId) === other && listed.some(({ id }) => id === model.modelId));
}

/** A template's Gemini auditor moved from the default to the first model this machine's CLI offers (Neon, where offered). */
export function withStrongestOffered(config: Draft, offered: OfferedModels): Draft {
  const models = config["models"];
  const strongest = recommendedModel("antigravity-cli", offered);
  const fallback = MODEL_CATALOG["antigravity-cli"]?.[0];
  if (typeof models !== "object" || models === null || strongest === undefined || fallback === undefined || strongest.modelId === fallback.modelId) return config;
  let result = config;
  for (const [alias, profile] of Object.entries(models as Record<string, { modelId?: unknown; transport?: unknown }>)) {
    if (profile.transport !== "antigravity-cli" || profile.modelId !== fallback.modelId) continue;
    for (const [path, value] of modelSettings(strongest)) result = setIn(result, ["models", alias, ...path], value);
  }
  return result;
}

/** The level a model runs at when asked for one it does not take: the highest it takes below it, else its lowest. */
function collapsed(efforts: readonly string[]): Readonly<Record<string, string>> {
  const taken = CLI_EFFORTS.filter((level) => efforts.includes(level));
  return Object.fromEntries(CLI_EFFORTS.filter((level) => !efforts.includes(level)).flatMap((level) => { const below = taken.filter((other) => CLI_EFFORTS.indexOf(other) < CLI_EFFORTS.indexOf(level)).at(-1) ?? taken[0]; return below === undefined ? [] : [[level, below]]; }));
}

/**
 * What choosing a model writes into its profile. A model with known effort words supports each of them and sends each
 * as itself, so a stage at "high" reaches the CLI as `high`; a level it does not take (a CLI may list fewer) is sent as
 * the nearest it does. A model without known limits or effort words resets them:
 * it keeps the levels the profile declares and sends no effort (preflight warns that the CLI's default applies).
 */
export function modelSettings(model: CatalogModel): readonly (readonly [readonly string[], unknown])[] {
  const effort: readonly [readonly string[], unknown] = model.efforts === undefined ? [["effort", "params"], {}]
    : [["effort"], { supported: [...model.efforts], collapse: collapsed(model.efforts), params: Object.fromEntries(model.efforts.map((word) => [word, { effort: word }])) }];
  return [[["modelId"], model.modelId], [["family"], model.family], [["capabilityTier"], model.tier],
    [["limits"], model.limits ?? { contextTokens: null, maxOutputTokens: null }], effort];
}

/** A configuration with the recommended model in every profile that still holds a placeholder model ID. */
export function withRecommendedModels(config: Draft, placeholder: (modelId: string) => boolean, offered: OfferedModels = {}): Draft {
  const models = config["models"];
  if (typeof models !== "object" || models === null) return config;
  let result = config;
  for (const [alias, profile] of Object.entries(models as Record<string, { modelId?: unknown; transport?: unknown }>)) {
    const model = typeof profile.transport === "string" ? recommendedModel(profile.transport, offered) : undefined;
    if (model === undefined || typeof profile.modelId !== "string" || !placeholder(profile.modelId)) continue;
    for (const [path, value] of modelSettings(model)) result = setIn(result, ["models", alias, ...path], value);
  }
  return result;
}
