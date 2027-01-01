import { peerReviewBatches, reviewPartition, segmentedPair, type PeerReviewBatch } from "../src/peer-review-batches.js";
import { readFile } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import { planIRSchema, type PlanIR } from "@arbitra/schemas/plan.js";
import { type CriticContextPart, criticContextParts, criticPartIdentity } from "../src/critic-context.js";

async function plan() {
  const original = planIRSchema.parse(JSON.parse(await readFile(new URL("../../schemas/test/golden/plan-ir.valid.json", import.meta.url), "utf8")));
  const task = original.tasks[0]; if (task === undefined) throw new Error("FIXTURE_TASK_ABSENT");
  return { ...original, tasks: [task, { ...task, id: "TASK-002" }, { ...task, id: "TASK-003" }] };
}

describe("critic context partitioning", () => {
  it.each(["missing", "unknown", "duplicate"])("rejects %s revision resolutions before allocating review context", async (mode) => {
    const resolutions = mode === "missing" ? [] : mode === "unknown" ? [{ critiqueItemId: "unknown", resolution: "Claim" }] : [{ critiqueItemId: "feedback-1", resolution: "Claim" }, { critiqueItemId: "feedback-1", resolution: "Duplicate" }];
    let allocations = 0;
    await expect(criticContextParts(await plan(), [], [], async () => { allocations += 1; return true; }, {
      priorCritique: { summary: "Prior review", items: [{ id: "feedback-1", category: "weak_verification", blocking: true, summary: "Missing regression", taskIds: ["TASK-001"], issueIds: [] }] }, proposedResolutions: resolutions,
    })).rejects.toThrow("INVALID_CRITIC_REVISION_CONTEXT");
    expect(allocations).toBe(0);
  });

  it("keeps each prior critique paired with its resolution and covers every current record", async () => {
    const original = await plan();
    const revisionContext = { priorCritique: { summary: "Initial critique", items: [{ id: "feedback-1", category: "weak_verification" as const, blocking: true, summary: "Missing regression", taskIds: ["TASK-001"], issueIds: [] }] }, proposedResolutions: [{ critiqueItemId: "feedback-1", resolution: "Added regression coverage" }] };
    const parts = await criticContextParts(original, [], [], async ({ recordIds }) => recordIds.length <= 2, revisionContext);
    const primary = parts.filter(({ kind }) => kind === "review").flatMap(({ recordIds }) => recordIds);
    expect(primary).toContain("revision-summary"); expect(primary).toContain("revision:feedback-1");
    for (const id of primary) expect(parts.some(({ recordIds }) => recordIds.includes(id) && recordIds.includes("revision:feedback-1"))).toBe(true);
    for (const part of parts) {
      const context = (part.input as { revisionContext: typeof revisionContext }).revisionContext;
      if (part.recordIds.includes("revision:feedback-1")) {
        expect(context.priorCritique.items).toEqual(revisionContext.priorCritique.items);
        expect(context.proposedResolutions).toEqual(revisionContext.proposedResolutions);
      } else { expect(context.priorCritique.items).toEqual([]); expect(context.proposedResolutions).toEqual([]); }
    }
  });

  it("keeps complete records and global relationships with exhaustive pair coverage", async () => {
    const original = await plan();
    const parts = await criticContextParts(original, [], [], async ({ recordIds }) => recordIds.length <= 2);
    const records = parts.filter(({ kind }) => kind === "review").flatMap(({ recordIds }) => recordIds);
    expect(records).toEqual(["task:TASK-001", "task:TASK-002", "task:TASK-003", "validation:VAL-001"]);
    for (const left of records) for (const right of records) expect(parts.some(({ recordIds }) => recordIds.includes(left) && recordIds.includes(right))).toBe(true);
    for (const part of parts) {
      const input = part.input as { plan: PlanIR; reviewScope: { completePlan: boolean; globalIndex: { tasks: unknown[] } } };
      expect(input.reviewScope.completePlan).toBe(false);
      expect(input.reviewScope.globalIndex.tasks).toHaveLength(3);
      expect(input.plan.traceability).toEqual(original.traceability);
      expect(input.plan.taskGraph).toEqual(original.taskGraph);
      for (const task of input.plan.tasks) expect(task).toEqual(original.tasks.find(({ id }) => id === task.id));
    }
  });

  it("reviews supplemental requirement records and segments a pair of records that cannot share a context", async () => {
    const original = await plan();
    const requirements = [{ id: "acc-1", assertion: "A".repeat(1_800) }, { id: "acc-2", assertion: "B".repeat(1_800) }];
    const size = (part: { input: unknown }) => JSON.stringify(part.input).length;
    const base = size({ input: (await criticContextParts(original, [], [], async () => true, null, 1, {}))[0]?.input });
    const parts = await criticContextParts(original, [], [], async (part) => part.kind !== "full" && size(part) <= base + 2_000, null, 20, { requirements });
    const reviewed = parts.filter(({ kind }) => kind === "review").flatMap(({ recordIds }) => recordIds);
    expect(reviewed).toEqual(expect.arrayContaining(["requirements:acc-1", "requirements:acc-2"]));
    for (const left of reviewed) for (const right of reviewed) expect(parts.some(({ recordIds }) => recordIds.includes(left) && recordIds.includes(right))).toBe(true);
    const segments = parts.filter(({ segment, recordIds }) => segment !== undefined && recordIds.includes("requirements:acc-1") && recordIds.includes("requirements:acc-2"));
    expect(segments.length).toBeGreaterThan(1);
    const record = segments[0]?.segment?.candidateId;
    const other = record === "requirements:acc-1" ? requirements[1] : requirements[0];
    const text = segments.map(({ input }) => (input as { segmentedRecord: { exactJsonText: string } }).segmentedRecord.exactJsonText).join("");
    expect(text).toBe(JSON.stringify(requirements.find(({ id }) => `requirements:${id}` === record)));
    for (const { input } of segments) expect((input as { requirements: unknown[] }).requirements).toEqual([other]);
  });

  it("packs cross-batch pair checks into as few calls as fit, covering each pair exactly once", async () => {
    // Observed live: a revised plan's review split into 2 batches and 152 one-pair checks.
    const original = await plan(); const task = original.tasks[0]; if (task === undefined) throw new Error("FIXTURE_TASK_ABSENT");
    const six = { ...original, tasks: Array.from({ length: 6 }, (_, index) => ({ ...task, id: `TASK-00${index + 1}` })) };
    const fits = async ({ recordIds }: { recordIds: readonly string[] }) => recordIds.length <= 4;
    const parts = await criticContextParts(six, [], [], fits);
    const [a, b] = parts.filter(({ kind }) => kind === "review").map(({ recordIds }) => recordIds);
    if (a === undefined || b === undefined) throw new Error("EXPECTED_TWO_REVIEW_BATCHES");
    const checks = parts.filter(({ kind }) => kind === "pair_check");
    const coveredPairs = checks.flatMap((part) => part.pairs ?? [part.recordIds as readonly [string, string]]).map((pair) => JSON.stringify(pair)).sort();
    expect(coveredPairs).toEqual(a.flatMap((left) => b.map((right) => JSON.stringify([left, right]))).sort());
    expect(checks.length).toBeLessThan(a.length * b.length);
    expect(checks.every(({ recordIds }) => recordIds.length <= 4)).toBe(true);
    expect(new Set(parts.map((part) => criticPartIdentity(part))).size).toBe(parts.length);
    const single = checks.find(({ pairs }) => pairs === undefined);
    if (single !== undefined) expect(criticPartIdentity(single)).toBe(JSON.stringify(["pair_check", single.recordIds]));
    expect((await criticContextParts(six, [], [], fits)).map((part) => criticPartIdentity(part))).toEqual(parts.map((part) => criticPartIdentity(part)));
  });

  it("gives a batch the plan-wide notes that name its records or none, its own tasks' routing, and not the planner's reasoning", async () => {
    // Observed live (veritra): beside one task of a 227-task plan, the rest of the plan was 370 KB, and no batch fit.
    const original = await plan(); const route = original.routingRecommendations[0]; if (route === undefined) throw new Error("FIXTURE_ROUTE_ABSENT");
    const noted = { ...original, implementationStrategy: ["Fix TASK-001 first.", "Fix TASK-003 last.", "Keep the public API."], rolloutConcerns: ["TASK-002 changes the ABI."],
      unresolvedQuestions: [{ id: "Q-1", question: "Does TASK-003 need a migration?", blocking: false, blastRadius: "low" as const }],
      routingRecommendations: original.tasks.map(({ id }) => ({ ...route, taskId: id })) };
    const parts = await criticContextParts(noted, [], [], async ({ recordIds }) => recordIds.length <= 1, null, 20, {}, undefined, false);
    const planOf = (taskId: string) => (parts.find(({ recordIds }) => recordIds.includes(`task:${taskId}`))?.input as { plan: PlanIR }).plan;
    expect(planOf("TASK-001")).toMatchObject({ implementationStrategy: ["Fix TASK-001 first.", "Keep the public API."], rolloutConcerns: [], unresolvedQuestions: [] });
    expect(planOf("TASK-001").routingRecommendations.map(({ taskId }) => taskId)).toEqual(["TASK-001"]);
    expect(planOf("TASK-001").reasoningOutcome).not.toBe(noted.reasoningOutcome);
    expect(planOf("TASK-003").unresolvedQuestions).toEqual(noted.unresolvedQuestions);
  });

  it("retains the one-call path when the plan fits", async () => {
    const original = await plan();
    const parts = await criticContextParts(original, [], [], async () => true);
    expect(parts).toHaveLength(1); expect(parts[0]?.kind).toBe("full");
    expect(parts[0]?.input).toMatchObject({ plan: original });
  });

  it("fails explicitly when required global context cannot fit", async () => {
    await expect(criticContextParts(await plan(), [], [], async () => false)).rejects.toThrow("CONTEXT_LIMIT_EXCEEDED");
  });
});

// The original scan-based packer is the ordering oracle for both sets of durable requests.
async function referenceBatches(candidateIds: readonly string[], fits: (batch: PeerReviewBatch) => Promise<boolean>, maximumCandidates = 20, maximumPackedCandidates = maximumCandidates, admits?: (batch: PeerReviewBatch) => Promise<boolean>, mergeChecks = true): Promise<readonly PeerReviewBatch[]> {
  const primary = await reviewPartition(candidateIds, (ids) => fits({ kind: "review", candidateIds: ids }), maximumCandidates, admits === undefined ? undefined : (ids) => admits({ kind: "review", candidateIds: ids }));
  const result: PeerReviewBatch[] = primary.map((ids): PeerReviewBatch => ({ kind: "review", candidateIds: ids }));
  // Without merge checks a reviewer still merges within a batch; candidates of different batches are not compared.
  // Observed live (P20 pilot): 18 of a round's 25 calls were these checks, and the round applied one merge.
  if (!mergeChecks) return result;
  const rank = new Map(candidateIds.map((id, position) => [id, position]));
  const key = (left: string, right: string) => JSON.stringify([left, right]);
  const pending = new Map<string, readonly [string, string]>();
  for (let a = 0; a < primary.length; a += 1) for (const right of primary.slice(a + 1)) for (const leftId of primary[a] ?? []) for (const rightId of right) pending.set(key(leftId, rightId), [leftId, rightId]);
  const covered = (members: ReadonlySet<string>) => [...pending.values()].filter(([left, right]) => members.has(left) && members.has(right));
  // A check of one pair keeps its earlier shape, so its durable identity is unchanged.
  const packed = (members: ReadonlySet<string>): PeerReviewBatch => {
    const pairs = covered(members); const [only] = pairs;
    return pairs.length === 1 && only !== undefined ? { kind: "merge_check", candidateIds: only } : { kind: "merge_check", candidateIds: [...members].sort((a, b) => (rank.get(a) ?? 0) - (rank.get(b) ?? 0)), pairs };
  };
  while (pending.size > 0) {
    const [first] = pending.values(); if (first === undefined) break;
    const [leftId, rightId] = first;
    if (!await fits({ kind: "merge_check", candidateIds: [leftId, rightId] })) {
      const segmented = await segmentedPair(leftId, rightId, fits);
      if (segmented === null) throw new Error(`PEER_PAIR_CONTEXT_LIMIT_EXCEEDED:${leftId}:${rightId}`);
      result.push(...segmented);
      pending.delete(key(leftId, rightId)); continue;
    }
    // Grow the call by the candidate that adds the most uncovered pairs, while the call still fits.
    const members = new Set([leftId, rightId]); const tried = new Set<string>();
    while (members.size < Math.max(2, maximumPackedCandidates)) {
      let best: string | undefined; let bestGain = 0;
      for (const id of candidateIds) {
        if (members.has(id) || tried.has(id)) continue;
        const gain = [...members].filter((member) => pending.has(key(id, member)) || pending.has(key(member, id))).length;
        if (gain > bestGain) { best = id; bestGain = gain; }
      }
      if (best === undefined) break;
      tried.add(best);
      if (await fits(packed(new Set([...members, best])))) members.add(best);
    }
    result.push(packed(members));
    for (const [left, right] of covered(members)) pending.delete(key(left, right));
  }
  return result;
}

function asBatch({ kind, recordIds, pairs, segment }: CriticContextPart): PeerReviewBatch {
  return { kind: kind === "review" ? "review" : "merge_check", candidateIds: recordIds,
    ...(pairs === undefined ? {} : { pairs }), ...(segment === undefined ? {} : { segment }) };
}

describe("cross-batch pair order", () => {
  it.each([[4, 2, 1], [7, 4, 2], [9, 6, 3], [6, 3, 0]] as const)("matches the scan for %i records, limit %i and fit %i", async (count, limit, fit) => {
    const original = await plan();
    const [task] = original.tasks; if (task === undefined) throw new Error("FIXTURE_TASK_ABSENT");
    const tasks = Array.from({ length: count - 1 }, (_, index) => ({ ...task, id: `TASK-00${index + 1}` }));
    const ids = [...tasks.map(({ id }) => `task:${id}`), "validation:VAL-001"];
    const probes: PeerReviewBatch[][] = [[], [], []];
    const check = (index: number) => async (batch: PeerReviewBatch) => {
      probes[index]?.push(batch);
      return batch.kind === "review" ? batch.candidateIds.length <= Math.max(1, fit)
        : fit === 0 ? batch.segment !== undefined : batch.candidateIds.length <= fit + 2;
    };
    const expected = await referenceBatches(ids, check(0), limit);
    expect(await peerReviewBatches(ids, check(1), limit)).toEqual(expected);
    const parts = await criticContextParts({ ...original, tasks }, [], [], part => check(2)(asBatch(part)), null, limit);
    expect(parts.map(asBatch)).toEqual(expected);
    expect(probes[1]).toEqual(probes[0]);
    expect(probes[2]).toEqual(probes[0]);
  });

  it.each(["critic", "peer"])("bounds pending pair inspections at limit two for %s", async (kind) => {
    const original = await plan();
    const [task] = original.tasks; if (task === undefined) throw new Error("FIXTURE_TASK_ABSENT");
    const tasks = Array.from({ length: 15 }, (_, index) => ({ ...task, id: `TASK-${index}` }));
    const ids = [...tasks.map(({ id }) => `task:${id}`), "validation:VAL-001"];
    const lastKey = JSON.stringify(ids.slice(-2));
    let inspected = 0;
    const values = Map.prototype.values;
    const spy = vi.spyOn(Map.prototype, "values").mockImplementation(function (this: Map<unknown, unknown>) {
      const iterator = values.call(this);
      if (this.has(lastKey)) {
        const next = iterator.next.bind(iterator);
        iterator.next = () => { inspected += 1; return next(); };
      }
      return iterator;
    });
    try {
      if (kind === "critic") await criticContextParts({ ...original, tasks }, [], [], async part => part.kind !== "review" || part.recordIds.length === 1, null, 2);
      else await peerReviewBatches(ids, async batch => batch.kind !== "review" || batch.candidateIds.length === 1, 2);
    } finally { spy.mockRestore(); }
    expect(inspected).toBeGreaterThan(0);
    expect(inspected).toBeLessThanOrEqual(ids.length * (ids.length - 1));
  });
});
