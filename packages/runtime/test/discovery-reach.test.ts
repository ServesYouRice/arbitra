import { snapshotRepository, type RepositorySnapshot } from "../src/repository.js";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bundledProtocolControlPlane } from "@arbitra/protocols/bundled.js";
import { ProtocolRegistry } from "@arbitra/protocols/registry.js";
import { runConfigSchema } from "@arbitra/schemas/config.js";
import type { HttpClient, HttpRequest } from "@arbitra/providers/transport-contract.js";
import { ModelActivities, type ModelActivityRequest } from "../src/model-activities.js";
import { assertDiscoveryResumable, DISCOVERY_READ_BEYOND_UNIT_BYTES, discoverWithModel } from "../src/model-discovery.js";
import { ModelHarness } from "../src/model-harness.js";
import { AUDIT_PROTOCOL_DEFAULTS, ModelProtocols } from "../src/model-protocols.js";
import { RunStore } from "../src/run-store.js";
import { READ_BUDGET_SPENT, snapshotTools } from "../src/snapshot-tools.js";

/*
 * Discovery reads beyond its unit (docs/research.md, section 12): only 8 of nextra's 97 discovery calls used a tool, 52
 * limitations said a caller was "not supplied", and a client that never sent the operator token its server requires
 * was missed, because no unit held both. The model here is a fake HTTP provider; no model is called.
 */

const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });

function fileOf(path: string, lines: readonly string[]) {
  return { path, lines: [...lines], lineStartBytes: lines.map((_, index) => lines.slice(0, index).reduce((sum, line) => sum + Buffer.byteLength(line) + 1, 0)), byteLength: Buffer.byteLength(lines.join("\n")) };
}
const CLIENT = ["export async function deleteRoom(roomId: string): Promise<Response> {", "  return fetch(`/api/rooms/${roomId}`, { method: \"DELETE\" });", "}"];
const SERVER = ["export function deleteRoomHandler(request: Request): Response {", "  if (request.headers.get(\"x-operator-token\") !== process.env.OPERATOR_TOKEN) return new Response(null, { status: 403 });", "  return new Response(null, { status: 204 });", "}"];
const repository = { root: "fixture", files: [fileOf("client/api.ts", CLIENT), fileOf("server/rooms.ts", SERVER)] };

function finding(namespace: string, locations: readonly { id: string; path: string; line: number; text: string }[]) {
  return { schemaVersion: 1, sourceFindingId: `${namespace}/token`, category: "CORRECTNESS", title: "The client never sends the operator token", severity: "high", status: "needs_verification", confidence: 0.7, productionBlocker: false,
    locations: locations.map(({ id, path, line }) => ({ id, path, startLine: line, endLine: line })), evidence: locations.map(({ id, text }) => ({ id: `E-${id}`, text, locationIds: [id] })),
    problem: "Every delete is refused", productionImpact: "Rooms cannot be deleted", trigger: "Delete a room", recommendedFix: "Send the token", verification: "Delete a room", dependencies: [], relatedRisks: [] };
}

interface Call { readonly paths: readonly string[]; readonly namespace: string; readonly toolOutputs: readonly string[]; readonly payload: { repositoryIndex?: unknown } | null }
type Body = Record<string, unknown>;

/** A provider answering each turn from what it was sent; every request is kept. */
async function harness(reply: (call: Call) => Body, source: RepositorySnapshot = repository) {
  const root = await mkdtemp(join(tmpdir(), "arbitra-discovery-reach-")); directories.push(root);
  const example = runConfigSchema.parse(JSON.parse(await readFile(new URL("../../../examples/audit-balanced.json", import.meta.url), "utf8")));
  const profile = example.models["auditor-a"];
  if (profile === undefined) throw new Error("FIXTURE_PROFILE_ABSENT");
  const config = runConfigSchema.parse({ ...example, models: { "auditor-a": profile }, workflow: { modelExecution: {
    endpoints: [{ id: "primary", providerId: "openai", transport: "openai-responses", endpoint: "https://fixture.example/v1", apiKeyEnvVar: "FIXTURE_KEY" }],
    modelEndpoints: { "auditor-a": "primary" }, maximumOutputTokens: 500, maximumTokens: 1_000_000, timeoutMs: 1_000, maximumRetries: 0, maximumOutputRepairs: 0,
    rateLimits: { openai: { rpm: 1_000, tpm: 10_000_000, maxConcurrent: 4 } },
  } } });
  const store = new RunStore(root, "run-1");
  const requests: HttpRequest[] = [];
  const send = vi.fn<HttpClient["send"]>(async (request) => {
    requests.push(request);
    const input = (request.body as { input: { role?: string; content?: string; type?: string; output?: string }[] }).input;
    const system = input.filter(({ role }) => role === "system").map(({ content }) => content ?? "").join("\n");
    const user = input.find(({ role }) => role === "user")?.content ?? "";
    // A compiled prompt (with a protocol) is not JSON; the unit's own request is.
    const parsed = (): { files?: { path: string }[]; repositoryIndex?: unknown } | null => { try { return JSON.parse(user) as { files?: { path: string }[] }; } catch { return null; } };
    const payload = parsed();
    const namespace = /Every sourceFindingId must start with (\S+?)\/ and be unique/u.exec(`${system}\n${user}`)?.[1] ?? "";
    return { status: 200, headers: {}, body: { usage: { input_tokens: 10, output_tokens: 10 }, ...reply({ paths: payload?.files?.map(({ path }) => path) ?? [], namespace, payload, toolOutputs: input.filter(({ type }) => type === "function_call_output").map(({ output }) => output ?? "") }) } };
  });
  const model = new ModelHarness(new ModelActivities(store, config, { client: { send }, credential: () => "fixture-credential" }), config, source, store);
  return { root, store, requests, model, config };
}
const answer = (findings: readonly unknown[]): Body => ({ output_text: JSON.stringify({ findings, truncated: false, unexaminedDueToBudget: [], limitations: [] }) });
const read = (path: string, call = "call-1"): Body => ({ output: [{ type: "function_call", call_id: call, name: "repo_read_file", arguments: JSON.stringify({ path }) }] });
/** One file a unit: each unit counts 10,000 tokens a file against a budget of 15,000. */
const perFile = (model: ModelHarness) => ({ invoke: <T>(request: ModelActivityRequest<T>) => model.invoke(request), readsBeyondSource: (activityId: string) => model.readsBeyondSource(activityId),
  estimateInitialTokens: (request: ModelActivityRequest<unknown>) => 10_000 * ((JSON.parse(request.messages.find(({ role }) => role === "user")?.content ?? "{}") as { files?: unknown[] }).files?.length ?? 0) });
async function artifact(store: RunStore, kind: string) {
  const descriptor = (await store.listArtifacts()).find((entry) => entry.kind === kind);
  if (descriptor === undefined) throw new Error(`ARTIFACT_ABSENT:${kind}`);
  return JSON.parse((await store.readArtifact(descriptor.artifactId)).content) as Record<string, unknown>;
}
async function unitScope(store: RunStore, path: string): Promise<string> {
  const { scopes } = await artifact(store, "discovery-scopes-auditor-a") as { scopes: { scopeId: string; paths: string[] }[] };
  const scope = scopes.find(({ paths }) => paths.length === 1 && paths[0] === path);
  if (scope === undefined) throw new Error(`UNIT_ABSENT:${path}`);
  return scope.scopeId;
}

describe("discovery reads beyond its unit", () => {
  it.each(["diff", "module", "cut"])("explains snapshot limits in the compiled finder prompt for %s", async kind => {
    const root = await mkdtemp(join(tmpdir(), "arbitra-index-")); directories.push(root);
    await mkdir(join(root, "src"));
    await writeFile(join(root, "src/a.ts"), "export const a = 1;");
    await writeFile(join(root, "other.ts"), "export const b = 2;");
    const snapshot = kind === "cut" ? { root, files: Array.from({ length: 40 }, (_, i) => fileOf(`src/${"x".repeat(120)}${i}.ts`, ["export {};"])) }
      : await snapshotRepository(root, 10, kind === "module" ? { scope: { kind: "module", modules: ["src"], plainFolder: true } }
        : { scope: { kind: "diff", diffMode: "working_tree" }, git: { run: async (_, args) => args[0] === "diff" ? "src/a.ts" : "" } });
    const { store, model, requests } = await harness(() => answer([]), snapshot);
    const protocol = await new ModelProtocols(store, {}, undefined, AUDIT_PROTOCOL_DEFAULTS).resolve("production-audit");
    await discoverWithModel({ auditorId: "auditor-a", modelProfileId: "auditor-a", snapshot, activities: { ...perFile(model), estimateInitialTokens: () => 10_000 }, store, signal: new AbortController().signal, maximumInputTokens: 15_000, protocol });
    const prompt = JSON.stringify(requests[0]?.body);
    expect(prompt).not.toMatch(/(?:lists )?every file (?:of the repository|with its line count)/iu);
    expect(prompt).toContain("files this audit reads");
    expect(prompt).toContain("may still exist");
    if (kind === "cut") expect(prompt).toMatch(/omittedFiles[^a-z]{1,15}:[1-9]/u);
    else expect(prompt).not.toContain("other.ts");
  });

  it("reads the server a client unit calls, cites both sides, and the finding passes validation", async () => {
    const { store, requests, model } = await harness(({ paths, namespace, toolOutputs }) => {
      if (paths[0] !== "client/api.ts") return answer([]);
      if (toolOutputs.length === 0) return read("server/rooms.ts");
      return answer([finding(namespace, [{ id: "L1", path: "client/api.ts", line: 2, text: CLIENT[1] ?? "" }, { id: "L2", path: "server/rooms.ts", line: 2, text: SERVER[1] ?? "" }])]);
    });
    const result = await discoverWithModel({ auditorId: "auditor-a", modelProfileId: "auditor-a", snapshot: repository, activities: perFile(model), store, signal: new AbortController().signal, maximumInputTokens: 15_000 });
    expect(result).toHaveLength(1);
    expect(result[0]?.locations.map(({ path, startLine }) => [path, startLine])).toEqual([["client/api.ts", 2], ["server/rooms.ts", 2]]);
    // The read was delivered, not refused as outside the call.
    const delivered = requests.flatMap(({ body }) => (body as { input: { type?: string; output?: string }[] }).input).filter(({ type }) => type === "function_call_output").map(({ output }) => output ?? "");
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).not.toContain("PATH_OUTSIDE_THIS_CALL");
    expect(delivered[0]).toContain("x-operator-token");
    // Every unit carries the snapshot index, ahead of its own files.
    const first = (requests[0]?.body as { input: { role?: string; content?: string }[] }).input.find(({ role }) => role === "user")?.content ?? "";
    expect(Object.keys(JSON.parse(first) as object)).toEqual(["trust", "repositoryIndex", "files"]);
    expect((JSON.parse(first) as { repositoryIndex: { directories: unknown } }).repositoryIndex.directories).toEqual({ client: ["api.ts 3: deleteRoom"], server: ["rooms.ts 4: deleteRoomHandler"] });
    // What the unit read beyond itself is recorded with the unit, and summed for the auditor.
    expect(await artifact(store, `discovery-validation-auditor-a-${await unitScope(store, "client/api.ts")}`)).toMatchObject({ acceptedCount: 1, rejectedCount: 0,
      readBeyondUnit: { maximumBytes: DISCOVERY_READ_BEYOND_UNIT_BYTES, refusedReads: 0, files: [{ path: "server/rooms.ts", lines: [[1, 4]] }], findingsCitingBeyondUnit: 1 } });
    expect(await artifact(store, `discovery-validation-auditor-a-${await unitScope(store, "server/rooms.ts")}`)).toMatchObject({ readBeyondUnit: { bytes: 0, files: [], findingsCitingBeyondUnit: 0 } });
    expect(await artifact(store, "discovery-validation-auditor-a")).toMatchObject({ acceptedCount: 1, readsBeyondUnits: { units: 2, unitsReading: 1, paths: ["server/rooms.ts"], findingsCitingBeyondUnit: 1, refusedReads: 0 } });
  });

  it("refuses a citation of another file's lines that the unit never read", async () => {
    const { store, model } = await harness(({ paths, namespace }) => paths[0] !== "client/api.ts" ? answer([])
      : answer([finding(namespace, [{ id: "L1", path: "client/api.ts", line: 2, text: CLIENT[1] ?? "" }, { id: "L2", path: "server/rooms.ts", line: 2, text: SERVER[1] ?? "" }])]));
    expect(await discoverWithModel({ auditorId: "auditor-a", modelProfileId: "auditor-a", snapshot: repository, activities: perFile(model), store, signal: new AbortController().signal, maximumInputTokens: 15_000 })).toEqual([]);
    const rejection = (await store.listArtifacts()).find(({ kind }) => kind.startsWith("discovery-rejection-auditor-a-"));
    expect(JSON.parse((await store.readArtifact(rejection?.artifactId ?? "")).content)).toMatchObject({ reasons: [{ code: "evidence_outside_exposure" }] });
  });

  it("masks a secret in a file read outside the unit, in what the model is sent and what the run stores, and grounds its masked quotation", async () => {
    const source = { root: "fixture", files: [fileOf("src/app.ts", ["import { loadSettings } from \"./settings.js\";", "export const ready = loadSettings();"]), fileOf("config/settings.py", ["API_URL = \"https://example.test\"", "password = \"hunter2isNotSecret\""])] };
    const { root, store, requests, model } = await harness(({ paths, namespace, toolOutputs }) => {
      if (paths[0] !== "src/app.ts") return answer([]);
      if (toolOutputs.length === 0) return read("config/settings.py");
      return answer([{ ...finding(namespace, [{ id: "L1", path: "config/settings.py", line: 2, text: "password = \"[REDACTED:assigned_secret]\"" }]), category: "SECURITY", title: "A password in source" }]);
    }, source);
    const result = await discoverWithModel({ auditorId: "auditor-a", modelProfileId: "auditor-a", snapshot: source, activities: perFile(model), store, signal: new AbortController().signal, maximumInputTokens: 15_000 });
    const toolOutput = requests.flatMap(({ body }) => (body as { input: { type?: string; output?: string }[] }).input).find(({ type }) => type === "function_call_output")?.output ?? "";
    expect(toolOutput).toContain("[REDACTED:assigned_secret]");
    expect(toolOutput).toContain("API_URL");
    expect(result.map(({ locations }) => locations[0]?.path)).toEqual(["config/settings.py"]);
    const stored = await Promise.all((await readdir(root, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile()).map((entry) => readFile(join(entry.parentPath, entry.name), "utf8")));
    for (const text of [JSON.stringify(requests.map(({ body }) => body)), ...stored]) expect(text).not.toContain("hunter2isNotSecret");
  });

  it("stops reads beyond the unit at the call's byte budget, never reads of the unit itself", async () => {
    const root = await mkdtemp(join(tmpdir(), "arbitra-discovery-budget-")); directories.push(root);
    const store = new RunStore(root, "run-1");
    const lines = (name: string) => Array.from({ length: 20 }, (_, index) => `export const ${name}${String(index).padStart(2, "0")} = ${index};`.padEnd(29, " "));
    const source = { root: "fixture", files: [fileOf("unit.ts", lines("own")), ...["a", "b", "c"].map((name) => fileOf(`other/${name}.ts`, lines(name)))] };
    const { runtime, readsBeyondUnit } = snapshotTools(source, store, "auditor-a/discovery", undefined, undefined, { unitPaths: new Set(["unit.ts"]), maximumBytes: 1_000 });
    const context = { nodeId: "auditor-a/discovery", protect: (content: string) => content };
    const whole = await runtime.invoke("repo_read_file", { path: "other/a.ts" }, context);
    expect(whole).toMatchObject({ ok: true, truncated: false });
    // 600 bytes are read; the next read is cut at whole lines to what is left.
    const cut = await runtime.invoke("repo_read_file", { path: "other/b.ts" }, context);
    expect(cut).toMatchObject({ ok: true, truncated: true });
    expect(cut.content.endsWith("\n")).toBe(true);
    expect(await runtime.invoke("repo_read_file", { path: "other/c.ts" }, context)).toMatchObject({ ok: false, error: { code: READ_BUDGET_SPENT } });
    expect(await runtime.invoke("repo_read_file", { path: "unit.ts" }, context)).toMatchObject({ ok: true, truncated: false });
    expect(await runtime.invoke("repo_search", { query: "c19" }, context)).toMatchObject({ ok: true });
    const reads = readsBeyondUnit();
    expect(reads).toMatchObject({ maximumBytes: 1_000, refused: 1, reads: [{ path: "other/a.ts", startLine: 1, endLine: 20, bytes: 599 }, { path: "other/b.ts", startLine: 1, endLine: 13 }] });
    expect(reads?.bytes).toBeLessThanOrEqual(1_000);
  });

  it("starts every unit's prompt with the same text through the index, so a provider can read it from its cache", async () => {
    const protocol = await new ProtocolRegistry(bundledProtocolControlPlane()).resolve("production-audit", "2.0.0");
    const { store, model } = await harness(() => answer([]));
    await discoverWithModel({ auditorId: "auditor-a", modelProfileId: "auditor-a", snapshot: repository, activities: perFile(model), store, signal: new AbortController().signal, maximumInputTokens: 15_000, protocol });
    const prompts = await Promise.all(["client/api.ts", "server/rooms.ts"].map(async (path) => (await artifact(store, `compiled-prompt-${createHash("sha256").update(`auditor-a/${await unitScope(store, path)}/discovery`).digest("hex")}`))["text"] as string));
    const [left = "", right = ""] = prompts;
    let shared = 0; while (shared < left.length && left[shared] === right[shared]) shared += 1;
    const files = left.indexOf("\\\"files\\\"");
    // Existing pins retain the original instruction and header for byte-identical reuse.
    expect(left).toContain("repositoryIndex lists every file of the repository");
    expect(left).toContain("Every file of the repository, by directory");
    expect(left.indexOf("repositoryIndex")).toBeGreaterThan(0);
    expect(files).toBeGreaterThan(left.indexOf("rooms.ts 4: deleteRoomHandler"));
    expect(shared).toBeGreaterThanOrEqual(files);
  });
});

describe("the prompt cache of a finder on Anthropic's API", () => {
  it("marks every unit's first call at the end of the index, the same bytes in each unit, with the unit's own files after it", async () => {
    // Observed live (November 11, 2026): none of 98 first discovery calls read the index from the cache, though every
    // unit's prompt began with it, because only the end of a request was marked.
    const root = await mkdtemp(join(tmpdir(), "arbitra-discovery-cache-")); directories.push(root);
    const example = runConfigSchema.parse(JSON.parse(await readFile(new URL("../../../examples/audit-balanced.json", import.meta.url), "utf8")));
    const profile = example.models["auditor-a"];
    if (profile === undefined) throw new Error("FIXTURE_PROFILE_ABSENT");
    const config = runConfigSchema.parse({ ...example, models: { "auditor-a": { ...profile, provider: "anthropic", transport: "anthropic-messages", structuredOutputDialect: "anthropic_tool" } }, workflow: { modelExecution: {
      endpoints: [{ id: "anthropic", providerId: "anthropic", transport: "anthropic-messages", endpoint: "https://anthropic.fixture.example/v1", apiKeyEnvVar: "FIXTURE_KEY" }],
      modelEndpoints: { "auditor-a": "anthropic" }, maximumOutputTokens: 500, maximumTokens: 1_000_000, timeoutMs: 1_000, maximumRetries: 0, maximumOutputRepairs: 0,
      rateLimits: { anthropic: { rpm: 1_000, tpm: 10_000_000, maxConcurrent: 4 } },
    } } });
    const store = new RunStore(root, "run-1");
    const requests: HttpRequest[] = [];
    const send = vi.fn<HttpClient["send"]>(async (request) => {
      requests.push(request);
      return { status: 200, headers: {}, body: { content: [{ type: "text", text: JSON.stringify({ findings: [], truncated: false, unexaminedDueToBudget: [], limitations: [] }) }], stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 10 } } };
    });
    const model = new ModelHarness(new ModelActivities(store, config, { client: { send }, credential: () => "fixture-credential" }), config, repository, store);
    // The protocol a new run pins.
    const protocol = await new ModelProtocols(store, {}, undefined, AUDIT_PROTOCOL_DEFAULTS).resolve("production-audit");
    await discoverWithModel({ auditorId: "auditor-a", modelProfileId: "auditor-a", snapshot: repository, activities: perFile(model), store, signal: new AbortController().signal, maximumInputTokens: 15_000, protocol });
    type Block = { type: string; text: string; cache_control?: unknown };
    const bodies = requests.map(({ body }) => body as { tools: unknown; system?: unknown; messages: { content: Block[] }[] });
    expect(bodies).toHaveLength(2);
    const units = ["client/api.ts", "server/rooms.ts"];
    const starts = bodies.map((body) => {
      // The shared start and the request's end: two marks, of the four a request may carry.
      expect(JSON.stringify(body).match(/"cache_control"/gu)).toHaveLength(2);
      expect(body.system).toBeUndefined();
      const [start, rest, ...more] = body.messages[0]?.content ?? [];
      expect(more).toEqual([]);
      expect(start?.cache_control).toEqual({ type: "ephemeral" });
      expect(rest?.cache_control).toBeUndefined();
      // The start ends where the index does; the unit's own files are after it. The text is the prompt as compiled.
      expect(start?.text).toContain("\\\"repositoryIndex\\\":");
      expect(start?.text.endsWith("rooms.ts 4: deleteRoomHandler\\\"]}}")).toBe(true);
      expect(start?.text).not.toContain("\\\"files\\\":");
      expect(rest?.text.startsWith(",\\\"files\\\":[")).toBe(true);
      return { start: start?.text ?? "", rest: rest?.text ?? "", tools: JSON.stringify(body.tools) };
    });
    const [left, right] = starts;
    expect(left?.start).toBe(right?.start);
    expect(left?.tools).toBe(right?.tools);
    expect(units.map((path) => starts.findIndex(({ rest }) => rest.includes(`\\"path\\":\\"${path}\\"`)))).toEqual(expect.arrayContaining([0, 1]));
    // The prompt keeps the start's length and hash, and what a call is recorded as sending carries no mark.
    for (const path of units) {
      const key = createHash("sha256").update(`auditor-a/${await unitScope(store, path)}/discovery`).digest("hex");
      const compiled = await artifact(store, `compiled-prompt-${key}`) as { text: string; sharedStart: { length: number; hash: string } };
      expect(compiled.sharedStart).toEqual({ length: left?.start.length, hash: createHash("sha256").update(left?.start ?? "").digest("hex") });
      expect(`${compiled.text.slice(0, compiled.sharedStart.length)}`).toBe(left?.start);
    }
    const recorded = (await store.listArtifacts()).filter(({ kind }) => kind.startsWith("model-activity-") && kind.endsWith("-input"));
    expect(recorded).toHaveLength(2);
    for (const { artifactId } of recorded) expect((await store.readArtifact(artifactId)).content).not.toContain("sharedStart");
  });
});

describe("a run whose discovery was pinned before production-audit 2.0.0", () => {
  it("is refused when its discovery would go on, and resumes once every auditor has its findings", async () => {
    const root = await mkdtemp(join(tmpdir(), "arbitra-discovery-retired-")); directories.push(root);
    const store = new RunStore(root, "run-old");
    const old = await new ProtocolRegistry(bundledProtocolControlPlane()).resolve("production-audit", "1.0.0");
    const activities = { invoke: vi.fn(async () => { throw new Error("NO_CALL_EXPECTED"); }) };
    await expect(discoverWithModel({ auditorId: "auditor-a", modelProfileId: "model", snapshot: repository, activities, store, signal: new AbortController().signal, protocol: old }))
      .rejects.toThrow(/^DISCOVERY_PROTOCOL_RETIRED:production-audit@1\.0\.0: .*start a new run on this build/u);
    expect(activities.invoke).not.toHaveBeenCalled();
    // A resumed run keeps the pin it made; the build's default is only for a run that has none.
    await store.publish("model-protocol-production-audit", old);
    expect((await new ModelProtocols(store, {}, undefined, AUDIT_PROTOCOL_DEFAULTS).resolve("production-audit")).protocolVersion).toBe("1.0.0");
    await expect(assertDiscoveryResumable(store, ["auditor-a", "auditor-b"])).rejects.toThrow("DISCOVERY_PROTOCOL_RETIRED:production-audit@1.0.0");
    await store.publish("findings-auditor-a", [], "auditor-a");
    await expect(assertDiscoveryResumable(store, ["auditor-a", "auditor-b"])).rejects.toThrow("DISCOVERY_PROTOCOL_RETIRED");
    await store.publish("findings-auditor-b", [], "auditor-b");
    await expect(assertDiscoveryResumable(store, ["auditor-a", "auditor-b"])).resolves.toBeUndefined();
  });

  it("is not a new run's: a new run pins 2.2.1 and its discovery proceeds", async () => {
    const root = await mkdtemp(join(tmpdir(), "arbitra-discovery-current-")); directories.push(root);
    const store = new RunStore(root, "run-new");
    const pinned = await new ModelProtocols(store, {}, undefined, AUDIT_PROTOCOL_DEFAULTS).resolve("production-audit");
    expect(pinned.protocolVersion).toBe("2.2.1");
    expect(pinned.content).toContain("Read before concluding");
    await expect(assertDiscoveryResumable(store, ["auditor-a"])).resolves.toBeUndefined();
  });
});

it.each(["unseen", "read", "widen", "boundaries", "whole", "extra"])("grounds same-file evidence against actual window exposure: %s", async mode => {
  const path = "a.ts";
  const repeated = "return duplicated;";
  const lines = ["// 日本語", "first();", repeated, "last();", "outside();", repeated];
  const source = { root: "fixture", files: [fileOf(path, lines)] };
  const { store, model } = await harness(({ namespace, toolOutputs, payload }) => {
    const unit = payload as { files: { lineWindow?: { startLine: number } }[] };
    if (mode !== "whole" && unit.files[0]?.lineWindow?.startLine !== 3) return answer([]);
    if (mode === "read" && toolOutputs.length === 0) return read(path);
    const cite = (line: number, text: string) => ({ id: "L" + line, path, line, text });
    if (mode === "extra") {
      const claim = finding(namespace, [cite(3, repeated), cite(4, "last();"), cite(6, repeated)]);
      return answer([{ ...claim, evidence: claim.evidence.slice(0, 1) }]);
    }
    return answer([finding(namespace, mode === "boundaries" ? [cite(3, repeated), cite(4, "last();")]
      : mode === "widen" ? [cite(4, "outside();")] : [cite(6, repeated)])]);
  }, source);
  const activities = { ...perFile(model), estimateInitialTokens: (request: ModelActivityRequest<unknown>) => {
    const payload = JSON.parse(request.messages[1]?.content ?? "") as { files: { lines: unknown[] }[] };
    return (payload.files[0]?.lines.length ?? 0) * 1000;
  } };
  const result = await discoverWithModel({ auditorId: "auditor-a", modelProfileId: "auditor-a", snapshot: source, activities, store,
    signal: new AbortController().signal, maximumInputTokens: mode === "whole" ? 10000 : 2000 });
  expect(result).toHaveLength(mode === "unseen" || mode === "widen" ? 0 : 1);
  if (mode === "extra") expect(result[0]?.locations.map(location => location.startLine)).toEqual([3, 4]);
  if (mode === "unseen") {
    const rejection = (await store.listArtifacts()).find(item => item.kind.startsWith("discovery-rejection-"));
    expect(await artifact(store, rejection?.kind ?? "")).toMatchObject({ reasons: [expect.objectContaining({ code: "evidence_outside_exposure" })] });
  }
});

it("records only fully delivered same-file lines without spending the outside allowance", async () => {
  const source = { root: "fixture", files: [fileOf("own.ts", ["first", "x".repeat(100)])] };
  const { store } = await harness(() => answer([]), source);
  const { runtime, readsBeyondUnit } = snapshotTools(source, store, "window", 32, undefined, { unitPaths: new Set(["own.ts"]), maximumBytes: 1 });
  const result = await runtime.invoke("repo_read_file", { path: "own.ts" }, { nodeId: "window", protect: text => text });
  expect(result).toMatchObject({ ok: true, truncated: true });
  expect(readsBeyondUnit()).toMatchObject({ bytes: 0, reads: [], unitReads: [{ path: "own.ts", startLine: 1, endLine: 1 }] });
});
