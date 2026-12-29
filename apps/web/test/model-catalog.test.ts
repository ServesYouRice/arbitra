import { modelProfileSchema } from "@arbitra/schemas/model-profile.js";
import { describe, expect, it } from "vitest";
import { effortChoices, optionName, seatOptions, withSeatModel, withThirdFinder } from "../src/pages/new-run/assign.js";
import { withDepth } from "../src/pages/new-run/depth.js";
import { getIn, type Draft } from "../src/pages/new-run/draft.js";
import { fallbackChoices, withFallback, withSyncedFallbacks, withUsageLimitFallbacks } from "../src/pages/new-run/fallback.js";
import { modelAt } from "../src/pages/new-run/lineup.js";
import { choiceName, latestOf, MODEL_CATALOG, modelSettings, notListed, offeredCatalog, otherLimitModel, recommendedModel, withRecommendedModels, withStrongestOffered, type OfferedModels } from "../src/pages/new-run/model-catalog.js";
import { withRoute } from "../src/pages/new-run/routes.js";
import { TEMPLATES } from "../src/pages/new-run/templates.js";

const template = (id: string): Draft => { const found = TEMPLATES.find((item) => item.id === id); if (found === undefined) throw new Error(`no template ${id}`); return found.config; };
const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const listed = (id: string, name: string, description: string, efforts = EFFORTS) => ({ id, name, description, efforts });
// What Claude Code 2.1.354 and Codex 0.179.0 list, as arbitra reads them (December 21, 2026).
const CLAUDE = [listed("claude-sonnet-5-6", "Sonnet 5.6", "Efficient for routine tasks"), listed("claude-fable-5-2", "Fable 5.2", "For your toughest challenges"), listed("claude-opus-5-6", "Opus 5.6", "For complex work and everyday tasks"), listed("claude-haiku-5-5", "Haiku 5.5", "Fastest for quick answers")];
const CODEX = [listed("gpt-6.3-astra", "GPT-6.3-Astra", "Our most capable and intuitive model."), listed("gpt-6.2-sol", "GPT-6.2-Sol", "Fast, go-to model for coding and everyday work."), listed("gpt-6.2-astra", "GPT-6.2-Astra", "Previous generation model for complex coding and professional work."),
  listed("gpt-6.1-terra", "GPT-6.1-Terra", "Efficient model that excels at visual understanding and computer use."), listed("gpt-6.1-sol", "GPT-6.1-Sol", "Previous generation model for coding and everyday work."), listed("gpt-6-astra", "GPT-6-Astra", "Previous generation model for complex coding and professional work."),
  listed("gpt-6-sol", "GPT-6-Sol", "Legacy model for coding and everyday work."), listed("gpt-6-luna", "GPT-6-Luna", "Fast and affordable model for easier tasks."), listed("gpt-5.6-terra", "GPT-5.6-Terra", "Legacy balanced model for agentic coding."), listed("gpt-5.6-luna", "GPT-5.6-Luna", "Legacy fast model for simpler tasks."), listed("gpt-5.5", "GPT-5.5", "Legacy coding model.", EFFORTS.slice(0, 4))];
const OFFERED: OfferedModels = { "claude-code-cli": CLAUDE, "codex-cli": CODEX };
const ids = (transport: string, offered: OfferedModels) => offeredCatalog(transport, offered)?.map(({ modelId }) => modelId);
const without = (...left: readonly string[]): OfferedModels => ({ ...OFFERED, "codex-cli": CODEX.filter(({ id }) => !left.includes(id)) });

describe("what the CLIs on this computer offer", () => {
  it("offers the newest Claude and GPT models with or without a list, and the measured ones first", () => {
    for (const offered of [{}, OFFERED]) {
      expect(ids("claude-code-cli", offered)).toEqual(["claude-opus-5-5", "claude-opus-5-6", "claude-fable-5-2", "claude-sonnet-5-5", "claude-sonnet-5-6", "claude-haiku-5-5", "claude-sonnet-5", "claude-haiku-4-5-20251001"]);
      expect(ids("codex-cli", offered)?.slice(0, 6)).toEqual(["gpt-6.1-sol", "gpt-6.2-sol", "gpt-6.3-astra", "gpt-6.2-astra", "gpt-6-luna", "gpt-5.6-luna"]);
      expect([recommendedModel("claude-code-cli", offered)?.modelId, recommendedModel("codex-cli", offered)?.modelId]).toEqual(["claude-opus-5-5", "gpt-6.1-sol"]);
    }
    // The Astras' and Lunas' window is smaller than Sol's: Codex 0.179.0 uses 258,400 tokens of theirs.
    for (const modelId of ["gpt-6.3-astra", "gpt-6.2-astra", "gpt-6-luna", "gpt-5.6-luna"]) expect(MODEL_CATALOG["codex-cli"]?.find((model) => model.modelId === modelId)?.limits?.contextTokens, modelId).toBeLessThan(258_400);
    // An API key's choices are arbitra's own: no CLI speaks for it.
    expect(offeredCatalog("openai-responses", OFFERED)).toBe(MODEL_CATALOG["openai-responses"]);
  });

  it("adds a model only the CLI knows, in its words and at its efforts, and none a later one of its line replaces", () => {
    // Of GPT-6.1 Terra, 6 Astra, 6 Sol, 5.6 Terra and 5.5, which arbitra does not know, only Terra 6.1 is current.
    expect(ids("codex-cli", OFFERED)?.slice(6)).toEqual(["gpt-6.1-terra"]);
    const terra = offeredCatalog("codex-cli", OFFERED)?.at(-1);
    expect(terra).toEqual({ modelId: "gpt-6.1-terra", name: "GPT-6.1-Terra", family: "gpt", tier: "balanced", note: "Efficient model that excels at visual understanding and computer use", limits: { contextTokens: 240_000, maxOutputTokens: 64_000 }, efforts: EFFORTS });
    expect(terra === undefined ? "" : optionName("codex-cli", terra)).toBe("GPT-6.1 Terra (Efficient model that excels at visual understanding and computer use, not measured)");
    // Next month's models, with no release of arbitra.
    const next: OfferedModels = { "claude-code-cli": [...CLAUDE, listed("claude-opus-6", "Opus 6", "Newest"), { id: "claude-nova-1-preview", name: "Nova 1" }, listed("claude-opus-5", "Opus 5", "Legacy")], "codex-cli": [...CODEX, listed("gpt-7-sol", "GPT-7-Sol", ""), { id: "codex-next", name: "Codex Next" }] };
    const added = (transport: string) => offeredCatalog(transport, next)?.filter(({ name }) => name !== undefined).map((model) => [choiceName(model), model.family, model.tier, model.note, model.efforts?.length]);
    expect(added("claude-code-cli")).toEqual([["Opus 6", "claude", "frontier", "Newest", 5], ["Nova 1", "claude", "balanced", "", undefined]]);
    expect(added("codex-cli")).toEqual([["GPT-6.1 Terra", "gpt", "balanced", "Efficient model that excels at visual understanding and computer use", 5], ["GPT-7 Sol", "gpt", "frontier", "", 5], ["Codex Next", "gpt", "balanced", "", undefined]]);
    // A level a model does not take is sent as the nearest it does: a profile must support or collapse every level (packages/providers, effort.ts).
    const effort = (efforts: readonly string[]) => modelSettings({ modelId: "gpt-7-sol", family: "gpt", tier: "frontier", note: "", efforts }).find(([path]) => path.join(".") === "effort")?.[1];
    expect([effort(["low", "medium", "high"]), effort(["high"]), effort(EFFORTS)]).toMatchObject([{ supported: ["low", "medium", "high"], collapse: { xhigh: "high", max: "high" }, params: { high: { effort: "high" } } }, { supported: ["high"], collapse: { low: "high", medium: "high", xhigh: "high", max: "high" } }, { supported: EFFORTS, collapse: {} }]);
    // A model whose efforts the CLI does not say is asked for none.
    const nova = offeredCatalog("claude-code-cli", next)?.at(-1);
    expect(nova === undefined ? null : Object.fromEntries(modelSettings(nova).map(([path, value]) => [path.join("."), value]))).toMatchObject({ limits: { contextTokens: 180_000, maxOutputTokens: 64_000 }, "effort.params": {} });
  });

  it("leaves out a known model Codex does not list, and none for Claude Code, whose list names only the newest", () => {
    const old = without("gpt-6.3-astra", "gpt-6.1-sol");
    expect(ids("codex-cli", old)).toEqual(["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6-luna", "gpt-5.6-luna", "gpt-6.1-terra"]);
    expect([notListed("codex-cli", "gpt-6.3-astra", old), notListed("codex-cli", "gpt-6.2-sol", old), notListed("codex-cli", "gpt-6.3-astra", {}), notListed("claude-code-cli", "claude-opus-5-5", OFFERED)]).toEqual([true, false, false, false]);
    // No other model was measured, so none is recommended in its place.
    expect(recommendedModel("codex-cli", old)).toBeUndefined();
    // Codex lists GPT-6 Sol, which the choices leave out as older: that is not "not offered".
    expect(notListed("codex-cli", "gpt-6-sol", OFFERED)).toBe(false);
  });

  it("says in a few names what a CLI offers", () => {
    expect(latestOf(CODEX).map(({ id }) => id)).toEqual(["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna"]);
    expect(latestOf(CLAUDE)).toEqual(CLAUDE);
  });
});

describe("a lineup and the CLIs' lists", () => {
  it("keeps every template, depth and finder on the models it has, whatever Claude Code and Codex list", () => {
    for (const { id, config } of TEMPLATES) {
      expect(withUsageLimitFallbacks(withStrongestOffered(config, OFFERED), OFFERED), id).toBe(config);
      expect(withSyncedFallbacks(config, OFFERED), id).toBe(config);
    }
    // The models the measured runs used, which the depths write (depth.test.ts), are still what an open lineup is given.
    const open = withRecommendedModels({ models: Object.fromEntries(Object.keys(MODEL_CATALOG).map((transport) => [transport, { transport, modelId: "replace-with-model" }])) }, (modelId) => modelId.startsWith("replace-with-"));
    expect(Object.keys(MODEL_CATALOG).map((transport) => getIn(open, ["models", transport, "modelId"]))).toEqual(["claude-opus-5-5", "claude-opus-5-5", "gpt-6.1-sol", "gpt-6.1-sol", "gemini-3.8-flash-high", "gemini-3.8-flash"]);
    const audit = template("subscription-audit");
    expect(withThirdFinder(audit, "default", OFFERED)).toEqual(withThirdFinder(audit, "default", {}));
    for (const alias of ["auditor-a", "auditor-b"]) expect(fallbackChoices(audit, OFFERED).find((choice) => choice.alias === alias)?.sameRoute, alias).toBeNull();
  });

  it("puts a step on a model only the CLI knows, at the effort it had, and keeps what is known of it on the other route", () => {
    const critic = { kind: "role", role: "critic" } as const;
    expect(seatOptions(template("subscription-audit"), critic, OFFERED).map(({ models }) => models.at(-1)?.modelId)).toEqual(["claude-haiku-4-5-20251001", "gpt-6.1-terra"]);
    const terra = withSeatModel(template("subscription-audit"), { kind: "finder", alias: "auditor-b" }, "codex-cli", "gpt-6.1-terra", OFFERED);
    expect(getIn(terra, ["models", "auditor-b"])).toMatchObject({ transport: "codex-cli", modelId: "gpt-6.1-terra", family: "gpt", capabilityTier: "balanced", limits: { contextTokens: 240_000, maxOutputTokens: 64_000 } });
    expect([effortChoices(terra, "auditor-b", {}), modelAt(terra, "auditor-b", "discovery")]).toEqual([EFFORTS, "GPT-6.1 Terra · xhigh"]);
    // No API is known to have it, so none is offered to go on with, and the card says so.
    expect(fallbackChoices(terra, OFFERED).some(({ alias }) => alias === "auditor-b")).toBe(false);
    const api = withRoute(terra, "api");
    expect(modelAt(api, "auditor-b", "discovery")).toBe("GPT-6.1 Terra · not known to work through an API key");
    expect(getIn(withRoute(api, "cli"), ["models", "auditor-b"])).toEqual(getIn(terra, ["models", "auditor-b"]));
  });

  it("does not offer to go on through Codex with a model it does not list, and keeps such a fallback a person set", () => {
    const api = withRoute(withDepth(template("subscription-audit"), "deep"), "api");
    const other = (draft: Draft, offered: OfferedModels) => fallbackChoices(draft, offered).find(({ alias }) => alias === "auditor-b")?.other;
    expect([other(api, {}), other(api, OFFERED), other(api, without("gpt-6.1-sol"))]).toEqual(["codex-cli", "codex-cli", undefined]);
    const set = withFallback(api, "auditor-b", true);
    expect(withSyncedFallbacks(set, without("gpt-6.1-sol"))).toBe(set);
  });
});

describe("Antigravity automatic choices", () => {
  const cli = "antigravity-cli";
  const neon = "gemini-4-neon-high";
  const carbon = "gemini-4-carbon-high";
  const argon = "gemini-4-argon-high";
  const flash = "gemini-3.8-flash-medium";
  const high = "gemini-3.8-flash-high";
  const audit = template("subscription-audit-gemini");
  const list = (...ids: string[]) => ({ [cli]: ids.map(id => ({ id, name: id })) });

  it.each([
    { ids: [carbon, neon], choice: neon, backup: neon },
    { ids: [neon], choice: neon, backup: neon },
    { ids: [carbon], choice: carbon, backup: undefined },
    { ids: ["gemini-3.8-flash-low", flash], choice: flash, backup: flash },
    { ids: ["orchestrator-argon", "claude-opus"], choice: undefined, backup: undefined },
    { ids: [], choice: undefined, backup: undefined },
  ])("uses only listed models for $ids", ({ ids, choice, backup }) => {
    const offered = list(...ids);
    expect(recommendedModel(cli, offered)?.modelId).toBe(choice);
    expect(otherLimitModel(cli, argon, offered)?.modelId).toBe(backup);
    const upgraded = withStrongestOffered(audit, offered);
    if (choice === undefined) expect(upgraded).toBe(audit);
    expect(getIn(upgraded, ["models", "auditor-c", "modelId"])).toBe(choice ?? high);
    expect(offeredCatalog(cli, offered)?.map(model => model.modelId)).toContain(high);
  });

  it("keeps the static choice before discovery and does not infer an unknown limit group", () => {
    expect(recommendedModel(cli, {})?.modelId).toBe(high);
    expect(withStrongestOffered(audit, {})).toBe(audit);
    expect(otherLimitModel(cli, carbon, list(argon))).toBeUndefined();
    expect(offeredCatalog(cli, list(neon, carbon))?.map(model => model.modelId)).toContain(carbon);
  });
});

describe("reported effort for catalog models", () => {
  const sol = "gpt-6.1-sol";
  const offered = { "codex-cli": [listed(sol, "Sol", "", ["high", "low", "ultra"]), listed("gpt-5.6-luna", "Luna", "", ["medium"])] };
  const expected = { supported: ["low", "high"], collapse: { medium: "low", xhigh: "high", max: "high" },
    params: { low: { effort: "low" }, high: { effort: "high" } } };
  const audit = template("subscription-audit");
  const finder = { kind: "finder", alias: "auditor-b" } as const;
  it("writes the CLI levels on manual selection without mutating defaults", () => {
    const luna = withSeatModel(audit, finder, "codex-cli", "gpt-5.6-luna", offered);
    const profile = modelProfileSchema.parse(getIn(luna, ["models", finder.alias]));
    expect(profile.effort.supported).toEqual(["medium"]);
    expect(profile.effort.params).toEqual({ medium: { effort: "medium" } });
    expect(recommendedModel("codex-cli", offered)).toEqual({ ...MODEL_CATALOG["codex-cli"]?.[0], efforts: ["low", "high"] });
    expect(recommendedModel("codex-cli", { "codex-cli": [{ id: sol, name: "Sol" }] })?.efforts).toEqual(EFFORTS);
    expect(recommendedModel("codex-cli", { "codex-cli": [listed(sol, "Sol", "", ["ultra"])] })?.efforts).toBeUndefined();
    expect(MODEL_CATALOG["codex-cli"]?.[0]?.efforts).toEqual(EFFORTS);
  });
  it("uses the same effort for recommended models, depth, route switches and fallback", () => {
    const api = withRoute(audit, "api");
    const fallback = withFallback(api, finder.alias, true, offered);
    const target = String(getIn(fallback, ["workflow", "modelExecution", "fallbacks", finder.alias]));
    expect.soft(getIn(fallback, ["models", target, "effort"])).toEqual(expected);
    for (const draft of [withRecommendedModels(audit, (id) => id === sol, offered), withDepth(audit, "deep", offered),
      withRoute(api, "cli", offered), withSeatModel(audit, finder, "codex-cli", sol, offered)]) {
      expect.soft(modelProfileSchema.parse(getIn(draft, ["models", finder.alias])).effort).toEqual(expected);
    }
  });
});
