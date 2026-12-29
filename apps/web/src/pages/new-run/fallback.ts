import { modelName, PLACEHOLDER_PREFIX, record } from "../run/models.js";
import { getIn, setIn, type Draft } from "./draft.js";
import { antigravityModel, notListed, otherLimitModel, usageGroup, type OfferedModels } from "./model-catalog.js";
import { equivalentModel, fallbackAliases, fallbackOnlyAliases, profileFor, vendorOf, withEndpoint, withoutUnboundEndpoints, type Route } from "./routes.js";

/**
 * When a model runs out: its work can go on with the same model by the other route, through the API key when the
 * subscription's window is out for longer than the run waits, or through the subscription when the API credit is out
 * or its dollar cap is reached (`workflow.modelExecution.fallbacks`, `maximumCostUsd`). A Gemini model through
 * Antigravity can also go on with a Gemini model of Antigravity's other usage limit (model-catalog.ts, `usageGroup`):
 * observed live (November 21, 2026), Gemini 4 Argon met its own weekly limit after 34 minutes and the finder was left
 * out while the other Gemini models had all of theirs. The fallback is a profile of its own, `fallback-<alias>` (not
 * `auditor-…`, which would make it a finder), that follows its model: a depth or model chosen for the lineup is chosen for it too.
 * Observed live (memoria, November 10–11, 2026): the API credit ran out before the plan, and the plan could run on the
 * owner's Claude subscription only by a resume made by hand.
 */
const EXECUTION = ["workflow", "modelExecution"] as const;
export const FALLBACK_PREFIX = "fallback-";

/** How a fallback goes on: the same model by the other route, or another model by the same route. */
export type FallbackKind = "route" | "model";

export interface FallbackChoice {
  readonly alias: string;
  /** "Opus 5.5". */
  readonly model: string;
  readonly route: Route;
  /** Its transport now. */
  readonly transport: string;
  /** The transport of the same model by the other route, or null when that route does not offer it. */
  readonly other: string | null;
  /** The model of the other usage limit by the same route (a Gemini model through Antigravity), or null when there is none. */
  readonly sameRoute: { readonly modelId: string; readonly model: string } | null;
  /** The saved target can differ from the models offered for a new choice. */
  readonly configured: { readonly modelId: string; readonly model: string; readonly transport: string; readonly unlisted: boolean } | null;
  /** The fallback's alias when one is set. */
  readonly fallback: string | null;
  /** How the fallback set goes on, or null when none is set. */
  readonly kind: FallbackKind | null;
  /** Whether the run goes on without the model when it runs out and has no fallback: a finder the run can do without
   * (two others stay, and it holds no role but the variant search), which the run leaves out rather than pause for. */
  readonly optional: boolean;
  /** Whether it can take a dollar cap: a model through an API key whose tokens arbitra prices (Claude's, for now). */
  readonly cappable: boolean;
  /** The dollar cap, for a model through an API key. */
  readonly capUsd: number | null;
  /**
   * When its fallback goes through an API key, which is paid: whether arbitra prices it, so it can take a dollar limit,
   * and the limit set. Null when it has no fallback, or one that is not paid.
   */
  readonly paidFallback: { readonly cappable: boolean; readonly capUsd: number | null } | null;
}

const fallbacksOf = (draft: Draft): Readonly<Record<string, unknown>> => record(getIn(draft, [...EXECUTION, "fallbacks"]));
const capsOf = (draft: Draft): Readonly<Record<string, unknown>> => record(getIn(draft, [...EXECUTION, "maximumCostUsd"]));
const profileOf = (draft: Draft, alias: string): Readonly<Record<string, unknown>> => record(record(draft["models"])[alias]);

/**
 * The model `alias` goes on with by the same route when its usage limit is out: the first of the other limit's group
 * the CLI lists, else (the list not read yet) the fallback it has, while that is still of the other group.
 */
function sameRouteTarget(draft: Draft, alias: string, offered: OfferedModels): string | undefined {
  const profile = profileOf(draft, alias);
  const transport = String(profile["transport"] ?? ""); const modelId = String(profile["modelId"] ?? "");
  const listed = otherLimitModel(transport, modelId, offered)?.modelId;
  if (listed !== undefined || offered[transport] !== undefined) return listed;
  const existing = fallbacksOf(draft)[alias];
  const fallback = typeof existing === "string" ? profileOf(draft, existing) : {};
  return fallback["transport"] === transport && transport === "antigravity-cli" && typeof fallback["modelId"] === "string" && usageGroup(fallback["modelId"]) !== usageGroup(modelId) ? fallback["modelId"] : undefined;
}

/** Whether the run leaves `alias` out rather than pause for it: a finder with no role but the variant search, two others staying. */
function optionalFinder(draft: Draft, alias: string): boolean {
  const finders = Object.keys(record(draft["models"])).filter((name) => name.startsWith("auditor-"));
  const held = Object.entries(record(getIn(draft, [...EXECUTION, "roles"]))).some(([role, named]) => named === alias && role !== "variantSearcher");
  return alias.startsWith("auditor-") && !held && finders.length >= 3;
}

function costLimit(transport: unknown, cap: unknown): Pick<FallbackChoice, "cappable" | "capUsd"> {
  const vendor = vendorOf(transport);
  const cappable = vendor?.provider === "anthropic" && transport === vendor.api;
  return { cappable, capUsd: cappable && typeof cap === "number" ? cap : null };
}

/** The lineup's models that another route or another usage limit offers, each with its fallback and cap as set. */
export function fallbackChoices(draft: Draft, offered: OfferedModels = {}): readonly FallbackChoice[] {
  const fallbacks = fallbacksOf(draft); const caps = capsOf(draft); const extra = fallbackAliases(draft);
  return Object.entries(record(draft["models"])).flatMap(([alias, value]) => {
    if (extra.has(alias)) return [];
    const profile = record(value);
    const transport = String(profile["transport"] ?? ""); const vendor = vendorOf(transport);
    if (vendor === undefined) return [];
    const route: Route = vendor.cli === transport ? "cli" : "api";
    const otherTransport = route === "cli" ? vendor.api : vendor.cli;
    const modelId = String(profile["modelId"] ?? "");
    const fallback = typeof fallbacks[alias] === "string" ? fallbacks[alias] as string : null;
    const saved = fallback === null ? undefined : profileOf(draft, fallback);
    const fallbackTransport = String(saved?.["transport"] ?? "");
    const savedId = String(saved?.["modelId"] ?? "");
    const unlisted = fallbackTransport === "antigravity-cli"
      ? offered[fallbackTransport]?.some(({ id }) => id === savedId) === false
      : notListed(fallbackTransport, savedId, offered);
    const configured = fallback === null ? null : { transport: fallbackTransport, modelId: savedId, model: modelName(savedId) || fallback, unlisted };
    const kind: FallbackKind | null = fallbackTransport === transport ? "model" : fallbackTransport === otherTransport ? "route" : null;
    // The saved choice is shown separately even when the CLI no longer offers it.
    const other = equivalentModel(modelId, otherTransport) === undefined || notListed(otherTransport, modelId, offered) ? null : otherTransport;
    const target = sameRouteTarget(draft, alias, offered);
    if (configured === null && other === null && target === undefined) return [];
    // A subscription's fallback through the API key is paid: its limit is set beside the choice that adds it.
    const paid = fallback !== null && kind === "route" && route === "cli";
    const fallbackCap = fallback === null ? undefined : caps[fallback];
    const paidFallback = !paid ? null : { cappable: vendor.provider === "anthropic", capUsd: vendor.provider === "anthropic" && typeof fallbackCap === "number" ? fallbackCap : null };
    return [{ alias, model: modelName(modelId), route, transport, other, sameRoute: target === undefined ? null : { modelId: target, model: modelName(target) }, fallback, configured, kind,
      optional: optionalFinder(draft, alias), ...costLimit(transport, caps[alias]), paidFallback }];
  });
}

/** The lineup's models with no other route and no other usage limit arbitra knows (one newer than its own list), and whether the run goes on without each. */
export function modelsWithNoWayOn(draft: Draft, offered: OfferedModels = {}): readonly Pick<FallbackChoice, "alias" | "model" | "optional" | "cappable" | "capUsd">[] {
  const choices = fallbackChoices(draft, offered); const caps = capsOf(draft); const extra = fallbackAliases(draft);
  return Object.entries(record(draft["models"])).flatMap(([alias, value]) => {
    const { transport, modelId } = record(value);
    if (extra.has(alias) || vendorOf(transport) === undefined || typeof modelId !== "string" || modelId === "" || modelId.startsWith(PLACEHOLDER_PREFIX) || choices.some((choice) => choice.alias === alias)) return [];
    return [{ alias, model: modelName(modelId), optional: optionalFinder(draft, alias), ...costLimit(transport, caps[alias]) }];
  });
}

/** Only a private leaf belongs to the source. A target may itself lead to another model. */
function exclusiveTarget(draft: Draft, source: string, target: string): boolean {
  return !target.startsWith("auditor-") && fallbackOnlyAliases(draft).has(target)
    && !Object.entries(fallbacksOf(draft)).some(([from, to]) => from === target || (from !== source && to === target));
}

function removeTarget(draft: Draft, target: string): Draft {
  const next = setIn(setIn(draft, ["models", target], undefined), [...EXECUTION, "modelEndpoints", target], undefined);
  return capsOf(next)[target] === undefined ? next : withCostCap(next, target, null);
}

function paidRoute(draft: Draft, alias: string): boolean {
  const transport = profileOf(draft, alias)["transport"];
  return typeof transport === "string" && vendorOf(transport)?.api === transport;
}

/**
 * The lineup with `alias` going on by the other route ("route", or true), with the model of the other usage limit by
 * the same route ("model"), or with no fallback (false), so the run pauses for it or leaves an optional finder out.
 */
export function withFallback(draft: Draft, alias: string, how: FallbackKind | boolean, offered: OfferedModels = {}): Draft {
  const kind: FallbackKind | null = how === true ? "route" : how === false ? null : how;
  // Chosen before the fallback it has goes: without the CLI's list, that fallback is the one kept.
  const target = kind === "model" ? sameRouteTarget(draft, alias, offered) : undefined;
  const existing = fallbacksOf(draft)[alias];
  if (kind === null && existing === undefined) return draft;
  const cap = typeof existing === "string" && paidRoute(draft, existing) ? capsOf(draft)[existing] : undefined;
  let next = setIn(draft, [...EXECUTION, "fallbacks", alias], undefined);
  if (Object.keys(fallbacksOf(next)).length === 0) next = setIn(next, [...EXECUTION, "fallbacks"], undefined);
  if (typeof existing === "string" && exclusiveTarget(draft, alias, existing)) next = removeTarget(next, existing);
  if (kind === "route") next = withFallbackProfile(next, alias, offered);
  if (kind === "model" && target !== undefined) next = withSameRouteProfile(next, alias, target);
  const replacement = fallbacksOf(next)[alias];
  if (typeof cap === "number" && typeof replacement === "string" && paidRoute(next, replacement)) next = withCostCap(next, replacement, cap);
  return withoutUnboundEndpoints(next);
}

/**
 * The lineup with each Gemini model through Antigravity (of `aliases`, or all) given the model of the other usage limit
 * as its fallback, where the CLI lists one and the model has no fallback yet. A template and a third finder start with
 * it; a person can take it away under "when a model runs out".
 */
export function withUsageLimitFallbacks(draft: Draft, offered: OfferedModels, aliases?: readonly string[]): Draft {
  let next = draft;
  for (const choice of fallbackChoices(draft, offered)) {
    if (choice.fallback === null && choice.sameRoute !== null && (aliases === undefined || aliases.includes(choice.alias))) next = withFallback(next, choice.alias, "model", offered);
  }
  return next;
}

/** A dollar limit for a model through an API key, or for a fallback through one (by its alias); null removes it. */
export function withCostCap(draft: Draft, alias: string, usd: number | null): Draft {
  const next = setIn(draft, [...EXECUTION, "maximumCostUsd", alias], usd ?? undefined);
  return Object.keys(capsOf(next)).length === 0 ? setIn(next, [...EXECUTION, "maximumCostUsd"], undefined) : next;
}

/** A dollar limit a change removed with the model it was on, or with that model's way through an API key. */
export interface DroppedLimit { readonly alias: string; readonly model: string; readonly usd: number }

/**
 * The dollar limits `after` no longer has although nobody cleared them: their model now goes another way than through
 * the API key it had in `before`, or is gone. A limit still in `dropped` stays until its model has one again; one a
 * person clears, on a model that stays where it was, is not among them.
 */
export function droppedLimits(dropped: readonly DroppedLimit[], before: Draft, after: Draft): readonly DroppedLimit[] {
  const kept = capsOf(after);
  const now = Object.entries(capsOf(before)).flatMap(([alias, usd]) => {
    const profile = profileOf(before, alias);
    return typeof usd !== "number" || kept[alias] !== undefined || profileOf(after, alias)["transport"] === profile["transport"] ? []
      : [{ alias, model: modelName(String(profile["modelId"] ?? alias)), usd }];
  });
  const waiting = dropped.filter(({ alias }) => kept[alias] === undefined && !now.some((entry) => entry.alias === alias));
  return now.length === 0 && waiting.length === dropped.length ? dropped : [...waiting, ...now];
}

/** Detach all links together so a former middle hop is not retained by an already removed link. */
export function withoutFallbacks(draft: Draft): Draft {
  let next = setIn(draft, [...EXECUTION, "fallbacks"], undefined);
  for (const target of fallbackOnlyAliases(draft)) {
    if (!target.startsWith("auditor-")) next = removeTarget(next, target);
  }
  return withoutUnboundEndpoints(next);
}

/**
 * Each exclusive generated fallback follows its model as the lineup has it now, so a depth, model or effort chosen for the
 * lineup holds for its fallback too, and a Gemini model's fallback stays one of the other usage limit. A model the
 * other route, or the other limit, no longer offers loses its fallback; a cap on a model no longer reached through an
 * API key is removed.
 */
export function withSyncedFallbacks(draft: Draft, offered: OfferedModels = {}): Draft {
  let next = draft;
  for (const [alias, fallback] of Object.entries(fallbacksOf(draft))) {
    if (typeof fallback !== "string") continue;
    const models = record(next["models"]);
    if (!Object.hasOwn(models, alias) || !Object.hasOwn(models, fallback)) {
      if (!Object.hasOwn(models, alias)) next = setIn(next, [...EXECUTION, "modelEndpoints", alias], undefined);
      next = withFallback(next, alias, false);
    }
  }
  // Check ownership after all stale links are gone, independent of their order in the file.
  for (const [alias, fallback] of Object.entries(fallbacksOf(next))) {
    // Named profiles, shared seats and chains retain the operator's configuration.
    if (fallback !== `${FALLBACK_PREFIX}${alias}` || !exclusiveTarget(next, alias, fallback) || fallbackAliases(next).has(alias)) continue;
    const profile = profileOf(next, alias);
    const target = profileOf(next, fallback);
    const transport = profile["transport"];
    const vendor = vendorOf(transport);
    let kept: FallbackKind | false = false;
    if (vendor !== undefined && target["transport"] === transport) {
      if (sameRouteTarget(next, alias, offered) !== undefined) kept = "model";
    } else if (vendor !== undefined) {
      // A fallback from a previous vendor is not consent to use this vendor's API key.
      const other = vendor.cli === transport ? vendor.api : vendor.cli;
      if (target["transport"] === other) {
        const model = routeModel(profile, other, offered);
        if (model !== undefined && model.modelId === target["modelId"]) continue;
        if (model !== undefined && !notListed(other, model.modelId, offered)) kept = "route";
      }
    }
    next = withFallback(next, alias, kept, offered);
  }
  for (const alias of Object.keys(capsOf(next))) {
    if (!paidRoute(next, alias)) next = withCostCap(next, alias, null);
  }
  return next === draft || JSON.stringify(next) === JSON.stringify(draft) ? draft : next;
}

function routeModel(profile: Draft, other: string, offered: OfferedModels) {
  const modelId = String(profile["modelId"] ?? "");
  const level = /-(low|medium|high)$/u.exec(modelId)?.[1] ?? "high";
  return equivalentModel(modelId, other, level, offered);
}

function withFallbackProfile(draft: Draft, alias: string, offered: OfferedModels): Draft {
  const profile = profileOf(draft, alias);
  const transport = String(profile["transport"] ?? ""); const vendor = vendorOf(transport);
  if (vendor === undefined) return draft;
  const other = vendor.cli === transport ? vendor.api : vendor.cli;
  const model = routeModel(profile, other, offered);
  if (model === undefined) return draft;
  const added = withEndpoint(draft, other);
  if (added === undefined) return draft;
  return withFallbackOn(added.draft, alias, profileFor(other, model, profile), added.endpoint);
}

/** The fallback on another model through the same CLI and endpoint as `alias`: its own usage limit, the same login. */
function withSameRouteProfile(draft: Draft, alias: string, modelId: string): Draft {
  const transport = String(profileOf(draft, alias)["transport"] ?? "");
  const endpoint = getIn(draft, [...EXECUTION, "modelEndpoints", alias]);
  if (typeof endpoint !== "string") return draft;
  return withFallbackOn(draft, alias, profileFor(transport, antigravityModel(modelId), profileOf(draft, alias)), endpoint);
}

function withFallbackOn(draft: Draft, alias: string, profile: Draft, endpoint: string): Draft {
  const base = `${FALLBACK_PREFIX}${alias}`;
  let fallback = base;
  for (let suffix = 2; Object.hasOwn(record(draft["models"]), fallback); suffix += 1) fallback = `${base}-${suffix}`;
  const next = setIn(setIn(draft, ["models", fallback], profile), [...EXECUTION, "modelEndpoints", fallback], endpoint);
  return setIn(next, [...EXECUTION, "fallbacks", alias], fallback);
}
