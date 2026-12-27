import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runConfigSchema } from "@arbitra/schemas/config.js";
import type { HttpRequest, HttpResponse } from "@arbitra/providers/transport-contract.js";
import type { AuditFinding } from "../src/auditors.js";
import { ModelAuditPipeline } from "../src/model-pipeline.js";
import { snapshotRepository } from "../src/repository.js";
import { RunStore } from "../src/run-store.js";

/*
 * Which findings a model audit asks to merge and how it packs the pairs into calls. The merging model is a fake HTTP
 * provider that joins two findings when their titles name the same defect; no model is called. Each of twelve defects
 * is reported once by each of two auditors, in two files, so no two reports share a file, let alone a line.
 */

const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });

const DEFECTS = ["outbox payment", "receipt currency", "webhook backoff", "session logout", "invoice rounding", "avatar quota", "locale fallback", "search pagination", "coupon percentage", "calendar timezone", "export encoding", "booking overlap"] as const;
type Finding = { title: string; locations: { path: string }[] };

async function setup(options: { readonly contextTokens: number; readonly lineLength: number; readonly parallel?: number; readonly maximumClusteringPairs?: number }) {
  const directory = await mkdtemp(join(tmpdir(), "arbitra-clustering-pairs-")); directories.push(directory);
  const places = DEFECTS.flatMap((defect, index) => (["auditor-a", "auditor-b"] as const).map((auditorId) => ({ defect, index, auditorId, path: `${auditorId === "auditor-a" ? "src" : "worker"}/${defect.replace(" ", "-")}.ts` })));
  await mkdir(join(directory, "src")); await mkdir(join(directory, "worker"));
  // One long line, as a bundled file has, so an excerpt of it is as large as the file.
  for (const { path, defect } of places) await writeFile(join(directory, path), `export const text = "${defect} ${"x".repeat(options.lineLength)}";\n`, "utf8");
  const example = runConfigSchema.parse(JSON.parse(await readFile(new URL("../../../examples/audit-balanced.json", import.meta.url), "utf8")));
  const template = example.models["auditor-a"]; if (template === undefined) throw new Error("FIXTURE_PROFILE_ABSENT");
  const ids = ["auditor-a", "auditor-b"];
  const config = runConfigSchema.parse({ ...example, maxConsensusRounds: 0, models: Object.fromEntries(ids.map((id) => [id, { ...template, independenceGroup: id, modelId: id }])),
    workflow: { preset: "audit-two-finders", critic: false, modelExecution: {
      endpoints: ids.map((id) => ({ id, providerId: "openai", transport: "openai-responses", endpoint: `https://${id}.example/v1`, apiKeyEnvVar: "FIXTURE_KEY" })), modelEndpoints: Object.fromEntries(ids.map((id) => [id, id])),
      roles: { planner: "auditor-a", verifier: "auditor-b" }, maximumOutputTokens: 1_500, maximumContextTokens: options.contextTokens, maximumTokens: 20_000_000, timeoutMs: 30_000, maximumRetries: 0, maximumParallelCalls: options.parallel ?? 1,
      ...(options.maximumClusteringPairs === undefined ? {} : { maximumClusteringPairs: options.maximumClusteringPairs }), rateLimits: { openai: { rpm: 1000, tpm: 100_000_000, maxConcurrent: 8 } },
    } } });
  const findings = Object.fromEntries(ids.map((id) => [id, places.filter(({ auditorId }) => auditorId === id).map(({ defect, index, path }): AuditFinding => ({ sourceFindingId: `${id}/unit-${index}/1`, category: id === "auditor-a" ? "CORRECTNESS" : "RELIABILITY", title: `${defect} ${id === "auditor-a" ? "breaks" : "goes wrong"}`, severity: "medium", productionBlocker: false,
    locations: [{ id: "L1", path, startLine: 1, endLine: 1 }], evidence: [{ id: "E1", text: `export const text = "${defect} `, locationIds: ["L1"] }], problem: `The ${defect} is handled wrongly`, recommendedFix: `Repair the ${defect} in ${path}` }))]));
  const calls: { findings: Finding[]; pairs: number; repository: string[] }[] = []; const flight = { now: 0, most: 0 };
  // A slow machine may take more than a timer tick to prepare the next pair.
  // Hold the first parallel call for its peer, with a bound so serial execution still fails.
  let releaseFirst: (() => void) | undefined;
  const send = async (request: HttpRequest): Promise<HttpResponse> => {
    const user = (request.body as { input: { role?: string; content?: string }[] }).input.find(({ role }) => role === "user")?.content ?? "{}";
    // The prompt comes in layers, the call's own input framed as repository content in one of them.
    const framed = user.split("\n").map((line) => JSON.parse(line) as { value: { artifacts?: string[] } }).flatMap(({ value }) => value.artifacts ?? [])[0] ?? "";
    const content = (/-->\n([\s\S]*)\n<\/repository_content>$/u.exec(framed)?.[1] ?? "{}").replaceAll("&quot;", '"').replaceAll("&apos;", "'").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
    const input = JSON.parse(content) as { left?: Finding; right?: Finding; findings?: Record<string, Finding>; pairs?: { pairId: string; left: string; right: string }[]; repository: { path: string }[] };
    flight.now += 1; flight.most = Math.max(flight.most, flight.now);
    if ((options.parallel ?? 1) > 1 && calls.length === 0 && flight.now === 1) {
      await new Promise<void>((resolve) => {
        const timeout = setTimeout(resolve, 3000);
        releaseFirst = () => { clearTimeout(timeout); resolve(); };
      });
    } else {
      releaseFirst?.();
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    flight.now -= 1;
    const judge = (left: Finding | undefined, right: Finding | undefined) => ({ relationship: left?.title.split(" ")[0] === right?.title.split(" ")[0] ? "same_root_cause" : "unrelated", rationale: "Fixture judgement" });
    calls.push({ findings: input.findings === undefined ? [input.left, input.right].filter((value) => value !== undefined) : Object.values(input.findings), pairs: input.pairs?.length ?? 1, repository: input.repository.map(({ path }) => path) });
    const output = input.pairs === undefined ? judge(input.left, input.right) : { decisions: input.pairs.map(({ pairId, left, right }) => ({ pairId, ...judge(input.findings?.[left], input.findings?.[right]) })) };
    return { status: 200, headers: {}, body: { output_text: JSON.stringify(output), usage: { input_tokens: 10, output_tokens: 20 } } };
  };
  const converge = async () => {
    const store = new RunStore(join(directory, ".runs"), "run-pairs");
    // What discovery leaves for the later stages: none of its replies was rejected.
    for (const id of ids) await store.publish(`discovery-validation-${id}`, { rejectedCount: 0 });
    const pipeline = new ModelAuditPipeline({ snapshot: await snapshotRepository(directory), store, auditors: ids.map((auditorId) => ({ auditorId, independenceGroup: auditorId, ruleIds: [] })), auditorKind: "model_auditors",
      policy: { name: "risk_weighted", quorum: 2, minimumIndependentGroupsForHighRisk: 2 }, maximumRounds: 0, criticEnabled: false }, config, { client: { send }, credential: () => "fixture-credential" });
    try { return await pipeline.converge(findings, new AbortController().signal); } finally { await pipeline.close(); }
  };
  return { converge, calls, flight };
}
const cited = ({ findings }: { findings: Finding[] }) => [...new Set(findings.flatMap(({ locations }) => locations.map(({ path }) => path)))].sort();

describe("the pairs a model audit asks to merge", () => {
  it("joins a defect two auditors reported in two files, in calls that run side by side", async () => {
    const { converge, calls, flight } = await setup({ contextTokens: 400_000, lineLength: 200, parallel: 3 });
    const { board } = await converge();
    expect(Object.values(board.candidates).map(({ sourceFindingIds }) => sourceFindingIds.length)).toEqual(DEFECTS.map(() => 2));
    // Five decisions fit one answer of 1,500 tokens.
    expect(calls.every(({ pairs }) => pairs <= 5)).toBe(true); expect(calls.length).toBeGreaterThan(1);
    expect(flight.most).toBeGreaterThan(1); expect(flight.most).toBeLessThanOrEqual(3);
    for (const call of calls) expect([...call.repository].sort()).toEqual(cited(call));
  });

  it("asks fewer pairs in a call rather than leave out a file they cite", async () => {
    const { converge, calls } = await setup({ contextTokens: 90_000, lineLength: 15_000 });
    const { board } = await converge();
    expect(Object.values(board.candidates)).toHaveLength(DEFECTS.length);
    // Five pairs cite ten files of 15,000 characters, more than a call carries.
    expect(calls.some(({ pairs }) => pairs > 1)).toBe(true);
    for (const call of calls) expect([...call.repository].sort()).toEqual(cited(call));
  });

  it("keeps the bound a run sets on the pairs", async () => {
    const { converge, calls } = await setup({ contextTokens: 400_000, lineLength: 200, maximumClusteringPairs: 4 });
    const { board } = await converge();
    expect(calls.map(({ pairs }) => pairs)).toEqual([4]);
    expect(Object.values(board.candidates)).toHaveLength(2 * DEFECTS.length - 4);
  });
});
