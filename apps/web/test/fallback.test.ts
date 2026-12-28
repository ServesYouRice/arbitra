import { providerExecutionSchema } from "@arbitra/schemas/provider-execution.js";
import { describe, expect, it } from "vitest";
import { formatTime } from "../src/app/format.js";
import { dollars, optionalStepWords, routeSwitchWords } from "../src/app/words.js";
import { isDepthLineup, withDepth } from "../src/pages/new-run/depth.js";
import { getIn, setIn, type Draft } from "../src/pages/new-run/draft.js";
import { seatOptions, withSeatModel, withThirdFinder } from "../src/pages/new-run/assign.js";
import { droppedLimits, fallbackChoices, withoutFallbacks, modelsWithNoWayOn, withCostCap, withFallback, withSyncedFallbacks, withUsageLimitFallbacks } from "../src/pages/new-run/fallback.js";
import { withStrongestOffered } from "../src/pages/new-run/model-catalog.js";
import { routeOf, withRoute } from "../src/pages/new-run/routes.js";
import { TEMPLATES } from "../src/pages/new-run/templates.js";
import { record } from "../src/pages/run/models.js";

const template = (id: string): Draft => { const found = TEMPLATES.find((item) => item.id === id); if (found === undefined) throw new Error(`no template ${id}`); return found.config; };
const execution = (draft: Draft) => record(getIn(draft, ["workflow", "modelExecution"]));
const model = (draft: Draft, alias: string) => record(record(draft["models"])[alias]);

// Observed live (memoria, November 10–11, 2026): Opus through an API key spent its $200 credit before the plan, and the
// plan went on through Claude Code only by a resume made by hand.
describe("when a model runs out", () => {
  it("keeps a dollar cap on a priced API model without a fallback route", () => {
    const api = setIn(withRoute(template("subscription-audit"), "api"), ["models", "auditor-a", "modelId"], "claude-opus-4-6");
    const synced = withSyncedFallbacks(withCostCap(api, "auditor-a", 25));
    expect(execution(synced)["maximumCostUsd"]).toEqual({ "auditor-a": 25 });
    expect(modelsWithNoWayOn(synced)).toContainEqual(expect.objectContaining({ alias: "auditor-a", cappable: true, capUsd: 25 }));
    expect(fallbackChoices(synced).some(({ alias }) => alias === "auditor-a")).toBe(false);
  });

  it("gives a model the same model by the other route as its fallback, and keeps the lineup's route and depth cards", () => {
    const api = withRoute(template("subscription-audit"), "api");
    expect(routeOf(api)).toBe("api");
    const choices = fallbackChoices(api);
    expect(choices.map(({ alias, route, other, cappable }) => ({ alias, route, other, cappable }))).toEqual(expect.arrayContaining([
      { alias: "auditor-a", route: "api", other: "claude-code-cli", cappable: true }, { alias: "auditor-b", route: "api", other: "codex-cli", cappable: false }]));
    const withOne = withCostCap(withFallback(api, "auditor-a", true), "auditor-a", 150);
    expect(execution(withOne)["fallbacks"]).toEqual({ "auditor-a": "fallback-auditor-a" });
    expect(execution(withOne)["maximumCostUsd"]).toEqual({ "auditor-a": 150 });
    expect(model(withOne, "fallback-auditor-a")).toMatchObject({ transport: "claude-code-cli", modelId: model(api, "auditor-a")["modelId"] });
    const bound = String(record(execution(withOne)["modelEndpoints"])["fallback-auditor-a"]);
    expect((execution(withOne)["endpoints"] as readonly { id: string; transport: string }[]).find(({ id }) => id === bound)?.transport).toBe("claude-code-cli");
    // The fallback takes the other route by design: the lineup still takes the API, and is not a mixed one.
    expect(routeOf(withOne)).toBe("api");
    expect(fallbackChoices(withOne).find(({ alias }) => alias === "auditor-a")).toMatchObject({ fallback: "fallback-auditor-a", capUsd: 150 });
    expect(fallbackChoices(withOne).some(({ alias }) => alias === "fallback-auditor-a")).toBe(false);
  });

  it("removes the fallback, its profile and its endpoint when the run is to pause instead", () => {
    const api = withRoute(template("subscription-audit"), "api");
    const off = withFallback(withFallback(api, "auditor-a", true), "auditor-a", false);
    expect(execution(off)["fallbacks"]).toBeUndefined();
    expect(model(off, "fallback-auditor-a")).toEqual({});
    expect(execution(off)["endpoints"]).toEqual(execution(api)["endpoints"]);
    expect(execution(withCostCap(withCostCap(api, "auditor-a", 10), "auditor-a", null))["maximumCostUsd"]).toBeUndefined();
  });

  it("names the dollar limit a changed model took with it, not one a person cleared or one its model kept", () => {
    const api = withCostCap(withRoute(template("subscription-audit"), "api"), "auditor-a", 150);
    // Another model for the seat, reached through a CLI: no API key, so no dollar limit.
    const changed = withSyncedFallbacks({ ...api, models: { ...record(api["models"]), "auditor-a": { ...model(api, "auditor-a"), transport: "codex-cli", modelId: "gpt-6.1-sol" } } });
    expect(execution(changed)["maximumCostUsd"]).toBeUndefined();
    const dropped = droppedLimits([], api, changed);
    expect(dropped).toEqual([{ alias: "auditor-a", model: "Opus 5.5", usd: 150 }]);
    expect(droppedLimits(dropped, changed, withDepth(changed, "cheap"))).toBe(dropped);
    expect(droppedLimits(dropped, changed, api)).toEqual([]);
    expect(droppedLimits([], api, withDepth(api, "cheap"))).toEqual([]);
    expect(droppedLimits([], api, withCostCap(api, "auditor-a", null))).toEqual([]);
  });

  it("makes a fallback follow the depth chosen for its model, and drops fallbacks and caps when the route changes", () => {
    const api = withCostCap(withFallback(withRoute(template("subscription-audit"), "api"), "auditor-a", true), "auditor-a", 150);
    const cheap = withSyncedFallbacks(withDepth(api, "cheap"));
    expect(model(cheap, "fallback-auditor-a")["modelId"]).toBe(model(cheap, "auditor-a")["modelId"]);
    expect(model(cheap, "fallback-auditor-a")["transport"]).toBe("claude-code-cli");
    expect(withSyncedFallbacks(cheap)).toBe(cheap);
    const cli = withRoute(api, "cli");
    expect(routeOf(cli)).toBe("cli");
    expect(execution(cli)["fallbacks"]).toBeUndefined();
    expect(execution(cli)["maximumCostUsd"]).toBeUndefined();
    expect(model(cli, "fallback-auditor-a")).toEqual({});
    // Through the CLIs, the fallback is the API key, and the subscription takes no cap.
    const back = withFallback(cli, "auditor-a", true);
    expect(model(back, "fallback-auditor-a")["transport"]).toBe("anthropic-messages");
    expect(fallbackChoices(back).find(({ alias }) => alias === "auditor-a")).toMatchObject({ route: "cli", cappable: false, capUsd: null });
  });

  // Review of December 12, 2026 (finding 6): a subscription's paid fallback through the API key had no dollar limit to
  // set, and a limit stayed behind when its fallback was taken away.
  it("offers a dollar limit for a paid fallback beside the choice that adds it, keeps it as the lineup changes, and drops it with the fallback", () => {
    const cli = template("subscription-audit");
    const paid = withFallback(cli, "auditor-a", true);
    expect(fallbackChoices(paid).find(({ alias }) => alias === "auditor-a")).toMatchObject({ fallback: "fallback-auditor-a", paidFallback: { cappable: true, capUsd: null } });
    const limited = withCostCap(paid, "fallback-auditor-a", 20);
    expect(execution(limited)["maximumCostUsd"]).toEqual({ "fallback-auditor-a": 20 });
    expect(fallbackChoices(limited).find(({ alias }) => alias === "auditor-a")?.paidFallback).toEqual({ cappable: true, capUsd: 20 });
    // A depth chosen makes the fallback again: its limit stays.
    expect(execution(withSyncedFallbacks(withDepth(limited, "cheap")))["maximumCostUsd"]).toEqual({ "fallback-auditor-a": 20 });
    expect(execution(withFallback(limited, "auditor-a", false))["maximumCostUsd"]).toBeUndefined();
    // Codex's fallback through OpenAI's API has no price here, so it is paid with no limit, and says so.
    expect(fallbackChoices(withFallback(cli, "auditor-b", true)).find(({ alias }) => alias === "auditor-b")?.paidFallback).toEqual({ cappable: false, capUsd: null });
    expect(fallbackChoices(cli).find(({ alias }) => alias === "auditor-a")?.paidFallback).toBeNull();
  });

  // Observed live (November 21, 2026, agy 1.5.14): Gemini 4 Argon High met a weekly limit of its own after 34 minutes and
  // the finder was left out, while the other Gemini models, which share theirs, had all of it.
  it("gives a Gemini finder through Antigravity the Gemini model of the other usage limit as its fallback, on the same endpoint", () => {
    const offered = { "antigravity-cli": [{ id: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" }, { id: "gemini-4-argon-medium", name: "Gemini 4 Argon (Medium)" },
      { id: "gemini-4-argon-high", name: "Gemini 4 Argon (High)" }, { id: "gemini-pro-orchestrator-g1-pro", name: "Orchestrator (Argon)" }, { id: "gemini-3.8-flash-high", name: "Gemini 3.8 Flash (High)" }] };
    const base = template("subscription-audit-gemini");
    const neon = withUsageLimitFallbacks(withStrongestOffered(base, offered), offered);
    expect([model(neon, "auditor-c")["modelId"], execution(neon)["fallbacks"]]).toEqual(["gemini-4-neon-high", { "auditor-c": "fallback-auditor-c" }]);
    expect(model(neon, "fallback-auditor-c")).toMatchObject({ transport: "antigravity-cli", modelId: "gemini-4-argon-high", family: "gemini" });
    const bindings = record(execution(neon)["modelEndpoints"]);
    expect(bindings["fallback-auditor-c"]).toBe(bindings["auditor-c"]);
    expect(execution(neon)["endpoints"]).toEqual(execution(base)["endpoints"]);
    // Still a lineup through the CLIs, with its depth cards; Neon has no API equivalent, so the same model is the only way on.
    expect(routeOf(neon)).toBe("cli");
    expect(fallbackChoices(neon, offered).find(({ alias }) => alias === "auditor-c")).toMatchObject({ other: null, sameRoute: { modelId: "gemini-4-argon-high", model: "Gemini 4 Argon high" },
      fallback: "fallback-auditor-c", kind: "model", optional: true, cappable: false });
    expect(fallbackChoices(neon, offered).find(({ alias }) => alias === "auditor-a")).toMatchObject({ sameRoute: null, kind: null, optional: false });
    // Added once: a lineup that has it, or one whose person took it away, is not given it again.
    expect(withUsageLimitFallbacks(neon, offered)).toBe(neon);
    const paused = withFallback(neon, "auditor-c", false, offered);
    expect([execution(paused)["fallbacks"], model(paused, "fallback-auditor-c"), execution(paused)["endpoints"]]).toEqual([undefined, {}, execution(base)["endpoints"]]);
    expect(withFallback(paused, "auditor-c", "model", offered)).toEqual(neon);
    // Kept while the CLI's list is not read yet, and moved to Neon when the finder takes Argon.
    expect(withSyncedFallbacks(neon)).toBe(neon);
    expect(withSyncedFallbacks(neon, offered)).toBe(neon);
    const argon = withSyncedFallbacks(withThirdFinder(neon, { transport: "antigravity-cli", modelId: "gemini-4-argon-high" }, offered), offered);
    expect([model(argon, "auditor-c")["modelId"], model(argon, "fallback-auditor-c")["modelId"]]).toEqual(["gemini-4-argon-high", "gemini-4-neon-high"]);
    // A CLI that lists one usage limit's models only offers no other to go on with.
    const flashOnly = { "antigravity-cli": [{ id: "gemini-3.8-flash-high", name: "Gemini 3.8 Flash (High)" }] };
    expect(withUsageLimitFallbacks(base, flashOnly)).toBe(base);
    expect(fallbackChoices(base, flashOnly).find(({ alias }) => alias === "auditor-c")).toMatchObject({ other: "gemini-native", sameRoute: null });
    expect(execution(withSyncedFallbacks(neon, flashOnly))["fallbacks"]).toBeUndefined();
  });

  it("starts a third finder through Antigravity with the other usage limit's model, and takes both away with it", () => {
    const offered = { "antigravity-cli": [{ id: "gemini-3.8-flash-high", name: "Gemini 3.8 Flash (High)" }, { id: "gemini-4-argon", name: "Gemini 4 Argon" }] };
    const two = template("subscription-audit");
    const three = withThirdFinder(two, "default", offered);
    expect([model(three, "auditor-c")["modelId"], model(three, "fallback-auditor-c")["modelId"], execution(three)["fallbacks"]]).toEqual(["gemini-3.8-flash-high", "gemini-4-argon", { "auditor-c": "fallback-auditor-c" }]);
    // A finder already there keeps what its person chose.
    const kept = withThirdFinder(withFallback(three, "auditor-c", false, offered), { transport: "antigravity-cli", modelId: "gemini-4-argon" }, offered);
    expect(execution(kept)["fallbacks"]).toBeUndefined();
    const removed = withThirdFinder(three, null, offered);
    expect([model(removed, "auditor-c"), model(removed, "fallback-auditor-c"), execution(removed)["fallbacks"], execution(removed)["endpoints"]]).toEqual([{}, {}, undefined, execution(two)["endpoints"]]);
  });

  it("says a switch, a pause at the cap and a return in one line each", () => {
    const base = { model: "Opus 5.5", effort: "xhigh", toModel: "Opus 5.5", at: null, spentUsd: 182.4, capUsd: null, resetsAt: null };
    expect(routeSwitchWords({ ...base, from: "API key", to: "Claude Code", reason: "credit_out" })).toBe("Switched Opus 5.5 · xhigh from API key to Claude Code, credit out ($182 spent).");
    expect(routeSwitchWords({ ...base, from: "API key", to: null, reason: "cost_cap", capUsd: 150, spentUsd: 150.2 })).toBe("Opus 5.5 · xhigh through API key stopped: its $150 cap reached ($150 spent). No fallback is set, so the run paused.");
    expect(routeSwitchWords({ ...base, from: "API key", to: "Claude Code", reason: "reset", spentUsd: null })).toBe("Went back to Opus 5.5 · xhigh through Claude Code: its limit has reset.");
    // A switch to another model by the same route says the route once, and a model whose ID carries its thinking no effort.
    expect(routeSwitchWords({ model: "Gemini 4 Argon high", effort: "high", from: "Antigravity", to: "Antigravity", toModel: "Gemini 4 Neon high", at: null, reason: "usage_limit",
      spentUsd: null, capUsd: null, resetsAt: null })).toBe("Switched Gemini 4 Argon high through Antigravity to Gemini 4 Neon high, usage limit reached.");
    expect([dollars(182.4), dollars(3.4), dollars(0.001)]).toEqual(["$182", "$3.40", "under $0.01"]);
  });

  it("says an optional step that went to another model, or on without one, in one line with what that leaves", () => {
    // Observed live (November 11, 2026): one second opinion waited 3 h 04 on Codex's window, and nothing said why.
    const base = { model: "GPT-6.1 Sol", at: "2026-11-11T09:13:00.000Z", resetsAt: "2026-11-11T12:17:00.000Z" };
    const when = `at ${formatTime(base.at)}: usage limit reached, until ${formatTime(base.resetsAt)}.`;
    expect(optionalStepWords({ ...base, step: "secondOpinion", toModel: "Opus 5.5" })).toBe(`The second opinion went from GPT-6.1 Sol to Opus 5.5 ${when}`);
    expect(optionalStepWords({ ...base, step: "secondOpinion", toModel: null })).toBe(`The second opinion on GPT-6.1 Sol was left out ${when} The severe issues it would have checked stay open, not rejected.`);
    expect(optionalStepWords({ ...base, step: "critic", toModel: null, resetsAt: null, at: null })).toBe("The plan review on GPT-6.1 Sol was left out: usage limit reached. The plan went on unreviewed.");
    expect(optionalStepWords({ ...base, step: "finder", toModel: null, at: null })).toMatch(/^The finder on GPT-6\.1 Sol was left out: .* Its answered parts stand, and the other finders went on\.$/u);
    expect(optionalStepWords({ ...base, step: "variantSearch", toModel: null, at: null })).toMatch(/^The variant search on GPT-6\.1 Sol was left out: .* The issues it had left to search stand without it\.$/u);
  });
});

it.each([0, -5])("keeps a $%s cap invalid through fallback synchronization until explicitly cleared", (amount) => {
  const draft = template("subscription-audit");
  for (const [source, alias] of [[withRoute(draft, "api"), "auditor-a"], [withFallback(draft, "auditor-a", true), "fallback-auditor-a"]] as const) {
    const limited = withCostCap(source, alias, 25);
    expect(execution(limited)["maximumCostUsd"]).toEqual({ [alias]: 25 });
    for (const start of [source, limited]) {
      const invalid = withSyncedFallbacks(withCostCap(start, alias, amount));
      expect(execution(invalid)["maximumCostUsd"]).toEqual({ [alias]: amount });
      const parsed = providerExecutionSchema.safeParse(execution(invalid));
      expect(parsed.error?.issues.some(({ path }) => path.join(".") === "maximumCostUsd." + alias)).toBe(true);
      expect(execution(withCostCap(invalid, alias, null))["maximumCostUsd"]).toBeUndefined();
    }
  }
});

describe("ordinary roles and fallback profiles", () => {
  const seat = { kind: "role", role: "planner" } as const;
  const target = "fallback-auditor-a";
  const initial = withSyncedFallbacks(withFallback(template("subscription-audit"), "auditor-a", true));
  const shared = setIn(initial, ["workflow", "modelExecution", "roles", "planner"], target);
  function checkRoles(draft: Draft): void {
    const endpoints = execution(draft)["endpoints"] as readonly { id: string; transport: string }[];
    for (const role of Object.values(record(execution(draft)["roles"]))) {
      const bound = record(execution(draft)["modelEndpoints"])[String(role)];
      expect(bound).toBeTypeOf("string");
      expect(endpoints.find(({ id }) => id === bound)?.transport).toBe(model(draft, String(role))["transport"]);
      expect(model(draft, String(role))["transport"]).toBeTruthy();
    }
  }

  it("keeps every offered planner model on the depth lineup route", () => {
    const groups = seatOptions(initial, seat, {});
    expect(groups.length).toBeGreaterThan(0);
    expect(groups.map(group => group.transport)).not.toContain("anthropic-messages");
    for (const { transport, models } of groups) for (const { modelId } of models) {
      const placed = withSyncedFallbacks(withSeatModel(initial, seat, transport, modelId, {}));
      expect(isDepthLineup(placed)).toBe(true);
      checkRoles(placed);
    }
    expect(seatOptions(shared, seat, {}).map(group => group.transport)).toContain("anthropic-messages");
  });

  it("keeps the planner off a generated fallback even when a legacy role already uses it", () => {
    const legacy = setIn(initial, ["workflow", "modelExecution", "roles", "critic"], target);
    const id = String(model(legacy, target)["modelId"]);
    const placed = withSyncedFallbacks(withSeatModel(legacy, seat, "anthropic-messages", id, {}));
    const planner = String(record(execution(placed)["roles"])["planner"]);
    expect(planner).not.toBe(target);
    const changed = withSyncedFallbacks(withSeatModel(placed, { kind: "finder", alias: "auditor-a" }, "claude-code-cli", "claude-sonnet-5-5", {}));
    for (const draft of [placed, changed, withSyncedFallbacks(withFallback(changed, "auditor-a", false))]) {
      expect(record(execution(draft)["roles"])["planner"]).toBe(planner);
      expect(model(draft, planner)).toMatchObject({ transport: "anthropic-messages", modelId: id });
      checkRoles(draft);
    }
  });

  it("reuses an operator-named fallback profile for two ordinary roles", () => {
    const custom = "backup";
    let draft = setIn(initial, ["models", custom], model(initial, target));
    draft = setIn(draft, ["workflow", "modelExecution", "modelEndpoints", custom], record(execution(initial)["modelEndpoints"])[target]);
    draft = setIn(draft, ["workflow", "modelExecution", "fallbacks", "auditor-a"], custom);
    draft = setIn(setIn(draft, ["models", target], undefined), ["workflow", "modelExecution", "modelEndpoints", target], undefined);
    for (const role of ["planner", "critic"] as const) {
      draft = withSeatModel(draft, { kind: "role", role }, "anthropic-messages", String(model(initial, target)["modelId"]), {});
      expect(record(execution(draft)["roles"])[role]).toBe(custom);
    }
  });

  it("places a primary role on its own profile even when the fallback matches", () => {
    const id = String(model(initial, target)["modelId"]);
    const placed = withSyncedFallbacks(withSeatModel(initial, seat, "anthropic-messages", id, {}));
    expect(record(execution(placed)["roles"])["planner"]).not.toBe(target);
    checkRoles(withSyncedFallbacks(withFallback(placed, "auditor-a", false)));
  });

  it.each(["remove", "switch"])("keeps existing shared roles bound after %s", action => {
    const next = withSyncedFallbacks(action === "remove" ? withFallback(shared, "auditor-a", false) : withRoute(shared, "api"));
    checkRoles(next);
    expect(model(next, target)["transport"]).toBe("anthropic-messages");
  });
});

it("retains a fallback profile already assigned to a Feature reviewer", () => {
  const draft = template("subscription-feature-interactive");
  const source = String(getIn(draft, ["workflow", "feature", "roles", "planner"]));
  const configured = withFallback(draft, source, true);
  const target = String(record(execution(configured)["fallbacks"])[source]);
  expect(model(configured, target)["transport"]).toBeTruthy();
  const shared = setIn(configured, ["workflow", "feature", "roles", "reviewers"], [target]);
  expect(model(withFallback(shared, source, false), target)).toEqual(model(configured, target));
});

describe("synchronizing managed fallbacks", () => {
  it.each([["claude-code-cli", "claude-opus-5-5"], ["codex-cli", "gpt-6.1-sol"]] as const)("never converts a free fallback to paid on %s", (transport, modelId) => {
    const offered = { "antigravity-cli": [{ id: "gemini-4-argon-high", name: "Argon" }, { id: "gemini-4-neon-high", name: "Neon" }] };
    const start = withUsageLimitFallbacks(withStrongestOffered(template("subscription-audit-gemini"), offered), offered);
    expect(model(start, "fallback-auditor-c")["transport"]).toBe("antigravity-cli");
    const next = withSyncedFallbacks(withThirdFinder(start, { transport, modelId }, offered), offered);
    expect(model(next, "auditor-c")["transport"]).toBe(transport);
    expect(execution(next)["fallbacks"]).toBeUndefined();
    expect(next["models"]).not.toHaveProperty("fallback-auditor-c");
    expect(execution(next)["modelEndpoints"]).not.toHaveProperty("fallback-auditor-c");
    expect(routeOf(next)).toBe("cli");
    expect(execution(next)["endpoints"]).not.toContainEqual(expect.objectContaining({ transport: expect.stringMatching(/messages|responses/u) }));
  });

  const source = setIn(withRoute(template("subscription-audit"), "api"), ["models", "auditor-b", "modelId"], "gpt-6.1-sol");
  const start = withFallback(source, "auditor-b", "route");
  const changed = setIn(start, ["models", "auditor-b", "modelId"], "gpt-6.2-sol");
  const listed = { "codex-cli": [{ id: "gpt-6.2-sol", name: "Sol" }] };
  it("drops the Codex fallback when the replacement is missing from the read list", () => {
    const next = withSyncedFallbacks(changed, { "codex-cli": [{ id: "gpt-6.1-sol", name: "Sol" }] });
    expect(execution(next)["fallbacks"]).toBeUndefined();
    expect(next["models"]).not.toHaveProperty("fallback-auditor-b");
  });

  it("keeps a saved unlisted Codex fallback on unrelated edits and follows listed or unread changes", () => {
    const edit = setIn(start, ["scope", "exclude"], ["vendor"]);
    expect(withSyncedFallbacks(edit, listed)).toBe(edit);
    for (const offered of [listed, {}]) {
      expect(model(withSyncedFallbacks(changed, offered), "fallback-auditor-b")["modelId"]).toBe("gpt-6.2-sol");
    }
  });

  it("preserves an operator-named target across vendors", () => {
    const custom = setIn(source, ["workflow", "modelExecution", "fallbacks", "auditor-b"], "auditor-a");
    expect(withSyncedFallbacks(custom)).toBe(custom);
  });
});

describe("fallback profile ownership", () => {
  const source = "auditor-a";
  const target = "fallback-auditor-a";
  const base = template("subscription-audit");
  const paid = withCostCap(withFallback(base, source, true), target, 50);
  const links = (draft: Draft, map: Record<string, string>) => setIn(draft, ["workflow", "modelExecution", "fallbacks"], map);
  const custom = JSON.parse(JSON.stringify(paid).replaceAll(target, "opus-api")) as Draft;
  const shared = links(paid, { [source]: target, "auditor-b": target });
  const held = setIn(paid, ["workflow", "modelExecution", "roles", "planner"], target);
  const finder = JSON.parse(JSON.stringify(paid).replaceAll(target, "auditor-extra")) as Draft;
  const chain = withFallback(paid, target, true);
  const changed = (draft: Draft) => setIn(draft, ["models", source, "modelId"], "claude-sonnet-5-5");

  it.each([custom, shared, held, finder, chain])("keeps saved references on unrelated edits (%#)", draft => {
    const edited = setIn(draft, ["scope", "exclude"], ["vendor"]);
    expect(withSyncedFallbacks(edited)).toBe(edited);
    expect(withSyncedFallbacks(withSyncedFallbacks(edited))).toBe(edited);
  });

  it.each([shared, held, chain])("does not regenerate or delete another user's profile (%#)", draft => {
    const edited = changed(draft);
    expect(withSyncedFallbacks(edited)).toBe(edited);
    const off = withFallback(draft, source, false);
    expect(model(off, target)).toEqual(model(draft, target));
    expect(execution(off)["modelEndpoints"]).toEqual(execution(draft)["modelEndpoints"]);
    expect(execution(off)["maximumCostUsd"]).toEqual({ [target]: 50 });
    const replaced = withFallback(edited, source, true);
    const alias = String(record(execution(replaced)["fallbacks"])[source]);
    expect(alias).not.toBe(target);
    expect(model(replaced, target)).toEqual(model(draft, target));
    expect(execution(replaced)["maximumCostUsd"]).toEqual({ [target]: 50, [alias]: 50 });
    expect(withSyncedFallbacks(replaced)).toBe(replaced);
  });

  it("preserves the remaining link and binding when detaching a shared target", () => {
    const off = withFallback(shared, source, false);
    expect(execution(off)["fallbacks"]).toEqual({ "auditor-b": target });
    expect(execution(off)["modelEndpoints"]).toEqual(execution(shared)["modelEndpoints"]);
    expect(off["models"]).toEqual(shared["models"]);
    expect(withSyncedFallbacks(off)).toBe(off);
  });

  it("keeps an active finder and role when links are removed", () => {
    for (const [draft, alias] of [[finder, "auditor-extra"], [held, target]] as const) {
      for (const next of [withFallback(draft, source, false), withoutFallbacks(draft)]) {
        expect(model(next, alias)).toEqual(model(draft, alias));
        expect(execution(next)["modelEndpoints"]).toEqual(execution(draft)["modelEndpoints"]);
      }
    }
  });

  it("moves a custom paid limit to its replacement and removes unused targets", () => {
    const next = withFallback(custom, source, true);
    expect(execution(next)["maximumCostUsd"]).toEqual({ [target]: 50 });
    expect(next["models"]).not.toHaveProperty("opus-api");
    expect(execution(next)["modelEndpoints"]).not.toHaveProperty("opus-api");
    const missing = withSyncedFallbacks(setIn(custom, ["models", source], undefined));
    expect(execution(missing)["fallbacks"]).toBeUndefined();
    expect(missing["models"]).not.toHaveProperty("opus-api");
    expect(execution(missing)["maximumCostUsd"]).toBeUndefined();
    expect(withSyncedFallbacks(missing)).toBe(missing);
  });

  it("cleans up both hops together, and still refreshes an exclusive generated fallback", () => {
    const off = withoutFallbacks(chain);
    expect(off["models"]).toEqual(base["models"]);
    expect(execution(off)["modelEndpoints"]).toEqual(execution(base)["modelEndpoints"]);
    expect(execution(off)["fallbacks"]).toBeUndefined();
    const next = withSyncedFallbacks(withDepth(paid, "cheap"));
    expect(model(next, target)["modelId"]).toBe(model(next, source)["modelId"]);
    expect(execution(next)["maximumCostUsd"]).toEqual({ [target]: 50 });
    expect(withSyncedFallbacks(next)).toBe(next);
  });
});
