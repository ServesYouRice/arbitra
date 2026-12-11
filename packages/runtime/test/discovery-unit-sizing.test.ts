import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PinnedProtocol } from "@arbitra/protocols/registry.js";
import { runConfigSchema, type RunConfig } from "@arbitra/schemas/config.js";
import type { HttpClient, HttpRequest } from "@arbitra/providers/transport-contract.js";
import { DISCOVERY_OUTPUT_RESERVE_TOKENS, discoveryOutputReserve } from "../src/context-budget.js";
import { ModelActivities, type ModelActivityRequest } from "../src/model-activities.js";
import { discoverWithModel, discoveryUnitSizing } from "../src/model-discovery.js";
import { ModelHarness } from "../src/model-harness.js";
import { AUDIT_PROTOCOL_DEFAULTS, ModelProtocols } from "../src/model-protocols.js";
import { RunStore } from "../src/run-store.js";

/*
 * The size of a discovery unit (December 11, 2026). It reserved its model's whole output ceiling, so on a
 * property-management app Opus 5.5 (ceiling 128,000) had 162 units and GPT Sol (64,000) 96, though no discovery call of
 * three real-project runs came near its ceiling. From production-audit 2.2.0 it reserves what discovery writes. The two
 * models here have those limits; the provider is a fake HTTP one, and no model is called.
 */

const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });

function fileOf(path: string, lines: readonly string[]) {
  return { path, lines: [...lines], lineStartBytes: lines.map((_, index) => lines.slice(0, index).reduce((sum, line) => sum + Buffer.byteLength(line) + 1, 0)), byteLength: Buffer.byteLength(lines.join("\n")) };
}
/** Sixty files no import joins, about 12,000 bytes of prompt each. */
const repository = { root: "fixture", files: Array.from({ length: 60 }, (_, file) => fileOf(`src/part${String(file).padStart(2, "0")}.ts`, Array.from({ length: 100 }, (_, line) => `export const part${file}value${line} = ${"1".repeat(40)};`))) };

const OPUS = { contextTokens: 320_000, maxOutputTokens: 128_000 };
const SOL = { contextTokens: 312_000, maxOutputTokens: 64_000 };

async function configured(execution: Record<string, unknown> = { estimatedBytesPerToken: 2 }): Promise<RunConfig> {
  const example = runConfigSchema.parse(JSON.parse(await readFile(new URL("../../../examples/audit-balanced.json", import.meta.url), "utf8")));
  const profile = example.models["auditor-a"];
  if (profile === undefined) throw new Error("FIXTURE_PROFILE_ABSENT");
  return runConfigSchema.parse({ ...example, protocols: {}, models: { "auditor-a": { ...profile, limits: OPUS }, "auditor-b": { ...profile, limits: SOL } }, workflow: { modelExecution: {
    endpoints: [{ id: "primary", providerId: "openai", transport: "openai-responses", endpoint: "https://fixture.example/v1", apiKeyEnvVar: "FIXTURE_KEY" }],
    modelEndpoints: { "auditor-a": "primary", "auditor-b": "primary" }, maximumOutputTokens: 128_000, maximumContextTokens: 1_000_000, maximumTokens: 1_000_000_000, timeoutMs: 5_000, maximumRetries: 0, maximumOutputRepairs: 0,
    rateLimits: { openai: { rpm: 100_000, tpm: 1_000_000_000, maxConcurrent: 4 } }, ...execution,
  } } });
}

type Body = Record<string, unknown>;
const ANSWER: Body = { output_text: JSON.stringify({ findings: [], truncated: false, unexaminedDueToBudget: [], limitations: [] }) };
const STOPPED_AT_CEILING: Body = { status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output_text: "" };

/** A run's store, and a process over it: a harness whose provider answers each unit from its scope's name. */
async function run(config: RunConfig, runId: string) {
  const root = await mkdtemp(join(tmpdir(), "arbitra-unit-sizing-")); directories.push(root);
  const store = new RunStore(root, runId);
  const requests: HttpRequest[] = [];
  const process = (reply: (unit: string) => Body = () => ANSWER) => {
    const send = vi.fn<HttpClient["send"]>(async (request) => {
      requests.push(request);
      const text = (request.body as { input: { content?: string }[] }).input.map(({ content }) => content ?? "").join("\n");
      return { status: 200, headers: {}, body: { usage: { input_tokens: 10, output_tokens: 10 }, ...reply(/Every sourceFindingId must start with (\S+?)\/ and be unique/u.exec(text)?.[1] ?? "") } };
    });
    return new ModelHarness(new ModelActivities(store, config, { client: { send }, credential: () => "fixture-credential" }), config, repository, store);
  };
  const discover = (model: ModelHarness, auditorId: "auditor-a" | "auditor-b", protocol: PinnedProtocol, sizing: ReturnType<typeof discoveryUnitSizing>) => discoverWithModel({ auditorId, modelProfileId: auditorId, snapshot: repository, store, signal: new AbortController().signal, protocol,
    activities: { invoke: <T>(request: ModelActivityRequest<T>) => model.invoke(request), estimateInitialTokens: sizing.estimateInitialTokens },
    maximumInputTokens: Math.floor((auditorId === "auditor-a" ? OPUS : SOL).contextTokens * 0.8), ...(sizing.outputReserveTokens === undefined ? {} : { outputReserveTokens: sizing.outputReserveTokens }) });
  const units = async (auditorId: string) => {
    const descriptor = (await store.listArtifacts()).find((entry) => entry.kind === `discovery-scopes-${auditorId}`);
    if (descriptor === undefined) throw new Error("UNITS_ABSENT");
    return JSON.parse((await store.readArtifact(descriptor.artifactId)).content) as { scopes: { scopeId: string; paths: string[]; estimatedTokens: number }[]; maximumEstimatedTokens: number; outputReserveTokens?: number; outputLimitSplits?: { scopeId: string; into: string[] }[] };
  };
  return { store, requests, process, discover, units };
}

/** The pin a run makes at its start: this build's default, or the default of the build before it. */
const pin = (store: RunStore, version?: string) => new ModelProtocols(store, {}, undefined, version === undefined ? AUDIT_PROTOCOL_DEFAULTS : { ...AUDIT_PROTOCOL_DEFAULTS, "production-audit": version }).resolve("production-audit");

describe("what the size of a discovery unit reserves for its answer", () => {
  it("is what discovery was measured to write, the run's own figure when it sets one, and never more than the model may write", async () => {
    const config = await configured();
    expect(DISCOVERY_OUTPUT_RESERVE_TOKENS).toBe(72_000);
    expect(discoveryOutputReserve(config, "auditor-a")).toBe(72_000);
    expect(discoveryOutputReserve(config, "auditor-b")).toBe(64_000);
    expect(discoveryOutputReserve(await configured({ discoveryOutputReserveTokens: 40_000 }), "auditor-b")).toBe(40_000);
    const perProfile = await configured({ discoveryOutputReserveTokens: { "auditor-b": 32_000 } });
    expect([discoveryOutputReserve(perProfile, "auditor-a"), discoveryOutputReserve(perProfile, "auditor-b")]).toEqual([72_000, 32_000]);
    expect(discoveryOutputReserve(await configured({ discoveryOutputReserveTokens: 500_000 }), "auditor-a")).toBe(128_000);
    await expect(configured({ discoveryOutputReserveTokens: 0 })).rejects.toThrow();
  });

  it("counts a unit's prompt at one byte a token with the reserve, and never below what any call is admitted by", async () => {
    const request = (bytes: number): ModelActivityRequest<unknown> => ({ activityId: "auditor-a/scope-fixture/discovery", modelProfileId: "auditor-a", protocol: "fixture@1", signal: new AbortController().signal, schema: { parse: (value) => value },
      messages: [{ role: "user", content: "x".repeat(bytes) }] });
    const twoBytes = (await run(await configured(), "run-estimate")).process();
    for (const size of [20_000, 150_000]) {
      // What an earlier build counted: the prompt at one byte a token and the whole ceiling.
      const prompt = twoBytes.estimateInitialTokens(request(size), 1) - 128_000;
      expect(prompt).toBeGreaterThan(size);
      expect(twoBytes.estimateDiscoveryTokens(request(size), 72_000)).toBe(Math.max(prompt + 72_000, Math.ceil(prompt / 2) + 128_000));
      // A reserve above the ceiling is the ceiling.
      expect(twoBytes.estimateDiscoveryTokens(request(size), 500_000)).toBe(prompt + 128_000);
    }
    // The larger prompt is counted with the reserve, the smaller as any call is: at the run's two bytes a token with its whole ceiling.
    expect(twoBytes.estimateDiscoveryTokens(request(150_000), 72_000)).toBe(twoBytes.estimateInitialTokens(request(150_000), 1) - 56_000);
    expect(twoBytes.estimateDiscoveryTokens(request(20_000), 72_000)).toBe(twoBytes.estimateInitialTokens(request(20_000)));
    // A run that counts one byte a token admits every call with its whole ceiling, and a unit is no exception.
    const oneByte = (await run(await configured({}), "run-estimate-one")).process();
    expect(oneByte.estimateDiscoveryTokens(request(150_000), 72_000)).toBe(oneByte.estimateInitialTokens(request(150_000), 1));
  });
});

describe("a new run, on production-audit 2.2.0", () => {
  it("gives the model with the larger output ceiling units as large as the other's, not smaller ones", async () => {
    const config = await configured();
    // The build before this one: each model's whole ceiling.
    const earlier = await run(config, "run-earlier");
    const before = await pin(earlier.store, "2.1.0");
    for (const auditorId of ["auditor-a", "auditor-b"] as const) { const model = earlier.process(); await earlier.discover(model, auditorId, before, discoveryUnitSizing(model, config, auditorId, before)); }
    const current = await run(config, "run-new");
    const pinned = await pin(current.store);
    expect(pinned.protocolVersion).toBe("2.2.0");
    for (const auditorId of ["auditor-a", "auditor-b"] as const) { const model = current.process(); await current.discover(model, auditorId, pinned, discoveryUnitSizing(model, config, auditorId, pinned)); }
    const count = async (from: typeof current, auditorId: string) => (await from.units(auditorId)).scopes.length;
    const [opusBefore, solBefore, opus, sol] = [await count(earlier, "auditor-a"), await count(earlier, "auditor-b"), await count(current, "auditor-a"), await count(current, "auditor-b")];
    // 128,000 bytes of prompt against 185,600 before; 184,000 against 185,600 now.
    expect(opusBefore).toBeGreaterThan(solBefore);
    expect(opus).toBeLessThan(opusBefore);
    expect(opus).toBe(sol);
    // Sol's ceiling is below the measured figure, so it reserves what it always did and keeps its units.
    expect(sol).toBe(solBefore);
    expect((await current.units("auditor-b")).scopes.map(({ scopeId }) => scopeId)).toEqual((await earlier.units("auditor-b")).scopes.map(({ scopeId }) => scopeId));
    const recorded = await current.units("auditor-a");
    expect(recorded).toMatchObject({ maximumEstimatedTokens: 256_000, outputReserveTokens: 72_000 });
    expect((await current.units("auditor-b")).outputReserveTokens).toBe(64_000);
    expect((await earlier.units("auditor-a")).outputReserveTokens).toBeUndefined();
    expect(recorded.scopes.every(({ estimatedTokens }) => estimatedTokens <= 256_000)).toBe(true);
    // Every file is still in exactly one unit.
    expect(recorded.scopes.flatMap(({ paths }) => paths).sort()).toEqual(repository.files.map(({ path }) => path).sort());
    // The reserve sizes the unit only: each call still asks for its model's whole ceiling.
    const ceilings = new Set(current.requests.map(({ body }) => `${(body as { max_output_tokens: number }).max_output_tokens}`));
    expect([...ceilings].sort()).toEqual(["128000", "64000"]);
  }, 120_000);

  it("sizes by the run's own reserve for one finder", async () => {
    const config = await configured({ estimatedBytesPerToken: 2, discoveryOutputReserveTokens: { "auditor-a": 128_000 } });
    const own = await run(config, "run-own-reserve");
    const pinned = await pin(own.store);
    const model = own.process();
    await own.discover(model, "auditor-a", pinned, discoveryUnitSizing(model, config, "auditor-a", pinned));
    const earlier = await run(config, "run-own-earlier");
    const before = await pin(earlier.store, "2.1.0");
    const old = earlier.process();
    await earlier.discover(old, "auditor-a", before, discoveryUnitSizing(old, config, "auditor-a", before));
    // Reserving the whole ceiling again gives the units of the build before.
    expect((await own.units("auditor-a")).scopes.map(({ paths }) => paths)).toEqual((await earlier.units("auditor-a")).scopes.map(({ paths }) => paths));
    expect((await own.units("auditor-a")).outputReserveTokens).toBe(128_000);
  }, 120_000);

  it("splits a unit whose call stops at its output ceiling, as before, and takes an answer longer than the reserve", async () => {
    const config = await configured();
    const current = await run(config, "run-ceiling");
    const pinned = await pin(current.store);
    let stopped: string | undefined;
    const model = current.process((unit) => {
      stopped ??= unit;
      // The first unit stops at its ceiling; its parts and every other unit answer, one of them at length.
      return unit === stopped ? STOPPED_AT_CEILING : { ...ANSWER, usage: { input_tokens: 10, output_tokens: 100_000 } };
    });
    await expect(current.discover(model, "auditor-a", pinned, discoveryUnitSizing(model, config, "auditor-a", pinned))).resolves.toEqual([]);
    const recorded = await current.units("auditor-a");
    expect(recorded.outputLimitSplits).toHaveLength(1);
    const [split] = recorded.outputLimitSplits ?? [];
    expect(`auditor-a/${split?.scopeId}`).toBe(stopped);
    // Whole files packed into parts of at most half the unit's bytes.
    expect(split?.into.length).toBeGreaterThanOrEqual(2);
    // The parts took the unit's place, and no file was left out.
    expect(recorded.scopes.map(({ scopeId }) => scopeId)).toEqual(expect.arrayContaining(split?.into ?? []));
    expect(recorded.scopes.some(({ scopeId }) => scopeId === split?.scopeId)).toBe(false);
    expect(recorded.scopes.flatMap(({ paths }) => paths).sort()).toEqual(repository.files.map(({ path }) => path).sort());
    // A resume splits the same way without sending the stopped call again.
    const calls = current.requests.length;
    const resumed = current.process(() => { throw new Error("NO_CALL_EXPECTED"); });
    await expect(current.discover(resumed, "auditor-a", pinned, discoveryUnitSizing(resumed, config, "auditor-a", pinned))).resolves.toEqual([]);
    expect(current.requests.length).toBe(calls);
  }, 120_000);
});

describe("a run started on an earlier build and resumed on this one", () => {
  it("keeps the pin it made and allocates the units it recorded, so no unit is audited again", async () => {
    const config = await configured();
    const earlier = await run(config, "run-resumed");
    const before = await pin(earlier.store, "2.1.0");
    // As the earlier build sized them: the prompt at one byte a token and the model's whole ceiling.
    const first = earlier.process();
    await earlier.discover(first, "auditor-a", before, { estimateInitialTokens: (request) => first.estimateInitialTokens(request, 1) });
    const recorded = await earlier.units("auditor-a");
    const calls = earlier.requests.length;
    expect(calls).toBe(recorded.scopes.length);
    // This build's default is 2.2.0, and the run's pin is read back instead.
    const pinned = await pin(earlier.store);
    expect(pinned.protocolVersion).toBe("2.1.0");
    const resumed = earlier.process(() => { throw new Error("NO_CALL_EXPECTED"); });
    const sizing = discoveryUnitSizing(resumed, config, "auditor-a", pinned);
    expect(sizing.outputReserveTokens).toBeUndefined();
    await expect(earlier.discover(resumed, "auditor-a", pinned, sizing)).resolves.toEqual([]);
    expect(earlier.requests.length).toBe(calls);
    expect((await earlier.units("auditor-a")).scopes).toEqual(recorded.scopes);
  }, 120_000);
});
