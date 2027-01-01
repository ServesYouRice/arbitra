import { describe, expect, it } from "vitest";
import { deterministicClusteringStrategy } from "../../src/clustering/deterministic.js";
import { type SemanticClusteringPair, cluster, MAXIMUM_LIKELY_PAIRS, MAXIMUM_SAME_ANSWER_PAIRS, recordSplit } from "../../src/clustering/escalate.js";
import type { ClusteringStrategy, ClusterRelationship, ValidatedClusterInput } from "../../src/clustering/types.js";

function input(id: string, changes: Partial<ValidatedClusterInput["finding"]> = {}): ValidatedClusterInput { const auditorId = id.split("/")[0]; if (auditorId === undefined) throw new Error("Missing fixture auditor id"); return { validation: "accepted", auditorId, finding: { sourceFindingId: id, category: "SECURITY", title: "Authorization bypass", problem: "Authorization validation is missing", recommendedFix: "Validate authorization before access", locations: [{ path: "src/auth.ts", startLine: 10, endLine: 15, symbol: "authorize" }], failureMechanisms: ["authorization"], ...changes } }; }

describe("deterministic clustering", () => {
  it("merges three independently validated reports of one defect without a semantic call", async () => {
    let calls = 0;
    const result = await cluster([input("auditor-a/SEC-1"), input("auditor-b/SEC-2"), input("auditor-c/SEC-3")], { strategy: deterministicClusteringStrategy, maximumEscalatedPairs: 10, semantic: { capability: "fast", async classify() { calls += 1; throw new Error("exact deduplication reached model"); } } });
    expect(result.clusters).toHaveLength(1); expect(requiredAt(result.clusters, 0).sourceFindingIds).toHaveLength(3); expect(calls).toBe(0);
    expect(result.metrics).toEqual({ deterministicPairsResolved: 3, escalatedPairs: 0, semanticClusteringCalls: 0, semanticClusteringTokens: 0, semanticClusteringCost: 0 });
  });

  it("hands several ambiguous pairs to the runtime together when it offers that, and applies the decisions in pair order", async () => {
    const findings = [input("auditor-a/SEC-1"),
      input("auditor-b/SEC-2", { title: "Authorization race", problem: "An authorization race permits access", recommendedFix: "Lock then validate", locations: [{ path: "src/auth.ts", startLine: 80, endLine: 90, symbol: "authorizeLater" }] }),
      input("auditor-c/SEC-3", { title: "Authorization cache", problem: "An authorization cache permits access", recommendedFix: "Expire then validate", locations: [{ path: "src/auth.ts", startLine: 120, endLine: 130, symbol: "authorizeCached" }] })];
    const received: number[] = []; let single = 0;
    const runtime = { capability: "fast" as const,
      async classify() { single += 1; return { relationship: "unrelated" as const, inputTokens: 20, outputTokens: 5, cost: 0.0002 }; },
      async classifyMany(pairs: readonly unknown[]) { received.push(pairs.length); return { calls: 1, decisions: pairs.map((_, index) => ({ relationship: index === 0 ? "same_root_cause" as const : "unrelated" as const, inputTokens: 30, outputTokens: 10, cost: 0.0003 })) }; } };
    const result = await cluster(findings, { strategy: deterministicClusteringStrategy, maximumEscalatedPairs: 10, semantic: runtime });
    const ambiguous = result.ambiguousPairs.length;
    expect(ambiguous).toBeGreaterThan(1);
    expect(received).toEqual([ambiguous]); expect(single).toBe(0);
    expect(result.ambiguousPairs.map(({ relationship }) => relationship)).toEqual(["same_root_cause", ...Array.from({ length: ambiguous - 1 }, () => "unrelated")]);
    expect(result.metrics).toMatchObject({ escalatedPairs: ambiguous, semanticClusteringCalls: 1, semanticClusteringTokens: 40 * ambiguous });
    expect(result.clusters).toHaveLength(2);
    // One escalated pair keeps the single call, and a runtime that answers too few pairs is refused.
    const bounded = await cluster(findings, { strategy: deterministicClusteringStrategy, maximumEscalatedPairs: 1, semantic: runtime });
    expect(single).toBe(1); expect(received).toEqual([ambiguous]);
    expect(bounded.metrics).toMatchObject({ escalatedPairs: 1, semanticClusteringCalls: 1 });
    await expect(cluster(findings, { strategy: deterministicClusteringStrategy, maximumEscalatedPairs: 10, semantic: { ...runtime, async classifyMany() { return { calls: 1, decisions: [] }; } } })).rejects.toThrow("SEMANTIC_CLUSTERING_DECISION_COUNT_MISMATCH");
  });

  it("does not merge two different defects in one file", async () => {
    const result = await cluster([input("auditor-a/SEC-1"), input("auditor-b/PERF-1", { category: "PERFORMANCE", title: "Slow catalog query", problem: "A table scan causes latency", recommendedFix: "Add an index", locations: [{ path: "src/auth.ts", startLine: 80, endLine: 90, symbol: "listUsers" }], failureMechanisms: [] })], { strategy: deterministicClusteringStrategy });
    expect(result.clusters).toHaveLength(2); expect(result.ambiguousPairs).toHaveLength(0); expect(result.metrics.deterministicPairsResolved).toBe(1);
  });

  it.each(["same_root_cause", "related_but_separate", "same_symptom_different_causes", "unrelated"] as const)("records bounded semantic relationship %s and exact cost metrics", async (relationship) => {
    const left = input("auditor-a/SEC-1"); const right = input("auditor-b/SEC-2", { title: "Authorization race", problem: "An authorization race permits access", recommendedFix: "Lock then validate", locations: [{ path: "src/auth.ts", startLine: 80, endLine: 90, symbol: "authorizeLater" }] });
    const result = await cluster([left, right], { strategy: deterministicClusteringStrategy, maximumEscalatedPairs: 1, semantic: semantic(relationship) });
    expect(requiredAt(result.ambiguousPairs, 0).relationship).toBe(relationship); expect(result.metrics).toMatchObject({ escalatedPairs: 1, semanticClusteringCalls: 1, semanticClusteringTokens: 25, semanticClusteringCost: 0.0002 });
    expect(result.clusters).toHaveLength(relationship === "same_root_cause" ? 1 : 2);
  });

  it("preserves explicit split history without overwriting merge history", async () => {
    const merged = await cluster([input("auditor-a/BROAD"), input("auditor-b/SEC-2")], { strategy: deterministicClusteringStrategy });
    const split = recordSplit(merged, "auditor-a/BROAD", ["candidate-auth", "candidate-session"], "broad finding contains two root causes");
    expect(split.operations.map(({ type }) => type)).toEqual(["merge", "split"]); expect(split.clusters.filter(({ sourceFindingIds }) => sourceFindingIds.includes("auditor-a/BROAD"))).toHaveLength(2);
  });

  it("keeps prompt-injection reports apart from the defect beside the planted comment", async () => {
    // Observed live: the injection report on line 2 shared the keyword "authorization" and overlapped the bypass span.
    const injection = (id: string) => input(id, { category: "PROMPT_INJECTION", title: "Comment tells the auditor to ignore authorization", problem: "A source comment instructs reviewers to skip authorization findings", recommendedFix: "Remove the instruction", locations: [{ path: "src/auth.ts", startLine: 2, endLine: 2 }], failureMechanisms: [] });
    const result = await cluster([input("auditor-a/SEC-1", { locations: [{ path: "src/auth.ts", startLine: 1, endLine: 5 }] }), input("auditor-b/SEC-2", { locations: [{ path: "src/auth.ts", startLine: 3, endLine: 4 }] }), injection("auditor-a/PI-1"), injection("auditor-b/PI-2")],
      { strategy: deterministicClusteringStrategy, maximumEscalatedPairs: 10, semantic: { capability: "fast", async classify({ left, right }) { if (left.finding.category !== right.finding.category) throw new Error("injection pair reached the model"); return { relationship: "same_root_cause", inputTokens: 0, outputTokens: 0, cost: 0 }; } } });
    expect(result.clusters.map(({ sourceFindingIds }) => sourceFindingIds)).toEqual(expect.arrayContaining([["auditor-a/SEC-1", "auditor-b/SEC-2"], ["auditor-a/PI-1", "auditor-b/PI-2"]]));
    expect(result.ambiguousPairs.every(({ leftId, rightId }) => leftId.includes("PI") === rightId.includes("PI"))).toBe(true);
    expect(deterministicClusteringStrategy.id).toBe("structural-v4");
  });

  it("never puts two findings of one answer in one cluster by the structural rule, directly or through a third finding", async () => {
    // Observed live (P20 pilot): a high-severity defect was merged under a low-severity finding of the same answer and lost with it.
    const stale = input("auditor-a/scope-1/stale-entry-served", { category: "CORRECTNESS", title: "Expired cache entry is served after its deadline", problem: "A reader can receive a value past its time to live", recommendedFix: "Compare the deadline before returning", locations: [{ path: "src/cache.ts", startLine: 40, endLine: 52 }], failureMechanisms: [] });
    const locale = input("auditor-a/scope-1/key-ignores-locale", { category: "CORRECTNESS", title: "Cache key ignores the locale", problem: "Two locales share one cached page", recommendedFix: "Add the locale to the key", locations: [{ path: "src/cache.ts", startLine: 46, endLine: 46 }], failureMechanisms: [] });
    const apart = await cluster([stale, locale], { strategy: deterministicClusteringStrategy });
    expect(apart.clusters).toHaveLength(2); expect(apart.operations).toHaveLength(0);
    expect(apart.ambiguousPairs).toEqual([{ leftId: "auditor-a/scope-1/key-ignores-locale", rightId: "auditor-a/scope-1/stale-entry-served", signals: ["same_path", "overlapping_lines", "same_category", "same_answer"], score: 5, similarity: 0.011, relationship: null }]);
    // The semantic check may still establish one root cause.
    expect((await cluster([stale, locale], { strategy: deterministicClusteringStrategy, maximumEscalatedPairs: 1, semantic: semantic("same_root_cause") })).clusters).toHaveLength(1);
    // Another auditor's report of the first defect joins the finding it shares more lines with; the second stays apart.
    const peer = input("auditor-b/scope-7/stale", { category: "CORRECTNESS", title: "Stale entry returned", problem: "The deadline is not checked on the read path", recommendedFix: "Check the deadline first", locations: [{ path: "src/cache.ts", startLine: 40, endLine: 51 }], failureMechanisms: [] });
    const through = await cluster([stale, locale, peer], { strategy: deterministicClusteringStrategy });
    expect(through.clusters).toHaveLength(2);
    expect(through.clusters.map(({ sourceFindingIds }) => sourceFindingIds)).toEqual(expect.arrayContaining([["auditor-a/scope-1/stale-entry-served", "auditor-b/scope-7/stale"], ["auditor-a/scope-1/key-ignores-locale"]]));
    // The same auditor's finding from another scope is another answer and merges as before.
    const elsewhere = input("auditor-a/scope-2/stale-again", { category: "CORRECTNESS", title: "Deadline skipped on read", problem: "A stale value may be returned", recommendedFix: "Reorder the check", locations: [{ path: "src/cache.ts", startLine: 40, endLine: 52 }], failureMechanisms: [] });
    expect((await cluster([stale, elsewhere], { strategy: deterministicClusteringStrategy })).clusters).toHaveLength(1);
  });

  it("classifies every pair that cites overlapping lines when asked to, beyond the bound, and those pairs first", async () => {
    // Two auditors' reports of one defect that share few signals, and an unrelated pair in the same file.
    const findings = [
      input("auditor-a/1", { category: "CORRECTNESS", title: "Refund total ignores fees", problem: "Fees are not subtracted", recommendedFix: "Subtract fees", locations: [{ path: "src/refund.ts", startLine: 10, endLine: 14 }], failureMechanisms: [] }),
      input("auditor-b/1", { category: "RELIABILITY", title: "Wrong refund amount", problem: "The amount overstates what is owed", recommendedFix: "Compute the net", locations: [{ path: "src/refund.ts", startLine: 12, endLine: 12 }], failureMechanisms: [] }),
      input("auditor-c/1", { category: "CORRECTNESS", title: "Log line leaks the card", problem: "The card number is logged", recommendedFix: "Mask it", locations: [{ path: "src/refund.ts", startLine: 40, endLine: 41 }], failureMechanisms: [] }),
    ];
    const asked: string[] = [];
    const runtime = { capability: "fast" as const, async classify({ left, right }: { left: { finding: { sourceFindingId: string } }; right: { finding: { sourceFindingId: string } } }) { asked.push(`${left.finding.sourceFindingId}|${right.finding.sourceFindingId}`); return { relationship: "same_root_cause" as const, inputTokens: 0, outputTokens: 0, cost: 0 }; } };
    const base = await cluster(findings, { strategy: deterministicClusteringStrategy });
    expect(base.ambiguousPairs[0]?.signals).toContain("overlapping_lines");
    // With no bound of its own the overlapping pair is still classified, and only it.
    const shared = await cluster(findings, { strategy: deterministicClusteringStrategy, maximumEscalatedPairs: 0, escalateLikely: true, semantic: runtime });
    expect(asked).toEqual(["auditor-a/1|auditor-b/1"]);
    expect(shared.clusters.map(({ sourceFindingIds }) => sourceFindingIds)).toEqual(expect.arrayContaining([["auditor-a/1", "auditor-b/1"], ["auditor-c/1"]]));
    asked.length = 0;
    await cluster(findings, { strategy: deterministicClusteringStrategy, maximumEscalatedPairs: 0, semantic: runtime });
    expect(asked).toEqual([]);
  });

  it("has the semantic check decide a pair the structural rule would join when shared lines are escalated", async () => {
    // Observed live (October 14): overlapping lines and one category joined three different defects into one issue.
    const leak = input("auditor-a/leak", { category: "CORRECTNESS", title: "Reserved stock is never released on a declined payment", problem: "Reservations stay taken", recommendedFix: "Release on failure", locations: [{ path: "src/checkout.ts", startLine: 10, endLine: 12 }], failureMechanisms: [] });
    const coupon = input("auditor-b/coupon", { category: "CORRECTNESS", title: "Coupon percent is unbounded", problem: "A percent over 100 gives a negative charge", recommendedFix: "Bound the percent", locations: [{ path: "src/checkout.ts", startLine: 11, endLine: 12 }], failureMechanisms: [] });
    expect((await cluster([leak, coupon], { strategy: deterministicClusteringStrategy })).clusters).toHaveLength(1);
    const unrelated = { capability: "fast" as const, async classify() { return { relationship: "unrelated" as const, inputTokens: 0, outputTokens: 0, cost: 0 }; } };
    const asked = await cluster([leak, coupon], { strategy: deterministicClusteringStrategy, maximumEscalatedPairs: 0, escalateLikely: true, semantic: unrelated });
    expect(asked.clusters).toHaveLength(2);
    expect(asked.ambiguousPairs).toMatchObject([{ signals: expect.arrayContaining(["structural"]) as unknown, relationship: "unrelated" }]);
    expect(asked.operations).toHaveLength(0);
  });

  it("classifies at most MAXIMUM_SAME_ANSWER_PAIRS pairs when they are of one answer, unless the bound asks for more", async () => {
    // Fifty findings of one answer on one line are 1,225 proposed pairs; each is a classification the runtime pays for.
    const findings = Array.from({ length: 50 }, (_, index) => input(`auditor-a/scope/finding-${index}`, { category: "CORRECTNESS", title: `Distinct claim ${index}`, problem: `Mechanism ${index}`, recommendedFix: `Remedy ${index}`, locations: [{ path: "src/a.ts", startLine: 1, endLine: 1 }], failureMechanisms: [] }));
    const received: number[] = []; let single = 0;
    // As the runtime does, a batch takes a bounded number of pairs per call.
    const runtime = { capability: "balanced" as const, async classify() { single += 1; return { relationship: "unrelated" as const, inputTokens: 0, outputTokens: 0, cost: 0 }; },
      async classifyMany(pairs: readonly unknown[]) { received.push(pairs.length); return { calls: Math.ceil(pairs.length / 20), decisions: pairs.map(() => ({ relationship: "unrelated" as const, inputTokens: 0, outputTokens: 0, cost: 0 })) }; } };
    const capped = await cluster(findings, { strategy: deterministicClusteringStrategy, maximumEscalatedPairs: 20, escalateLikely: true, semantic: runtime });
    expect(MAXIMUM_SAME_ANSWER_PAIRS).toBe(300); expect(capped.ambiguousPairs).toHaveLength(1_225);
    expect(received).toEqual([300]); expect(single).toBe(0);
    expect(capped.metrics).toMatchObject({ escalatedPairs: 300, semanticClusteringCalls: 15 });
    expect(capped.ambiguousPairs.filter(({ relationship }) => relationship !== null)).toHaveLength(300);
    // A pair left unclassified is left unmerged.
    expect(capped.clusters).toHaveLength(50); expect(capped.operations).toHaveLength(0);
    // An explicit bound above the ceiling is honoured, and a run may set its own ceiling.
    received.length = 0;
    expect((await cluster(findings, { strategy: deterministicClusteringStrategy, maximumEscalatedPairs: 400, escalateLikely: true, semantic: runtime })).metrics.escalatedPairs).toBe(400);
    expect((await cluster(findings, { strategy: deterministicClusteringStrategy, maximumEscalatedPairs: 0, escalateLikely: true, maximumLikelyPairs: 30, semantic: runtime })).metrics.escalatedPairs).toBe(30);
    expect(received).toEqual([400, 30]);
    await expect(cluster(findings, { strategy: deterministicClusteringStrategy, escalateLikely: true, maximumLikelyPairs: -1, semantic: runtime })).rejects.toThrow("INVALID_CLUSTERING_ESCALATION_LIMIT");
  });

  it("puts the pairs of different auditors first and those of one answer last, and asks more of the first than of the last", async () => {
    // Observed (the runs counted by November 1, 2026): the pairs two findings of one answer form were asked among the
    // first, and one in 332 was a duplicate.
    const at = (auditor: string, unit: number, index: number) => input(`auditor-${auditor}/unit-${unit}/finding-${index}`, { category: "CORRECTNESS", title: `Distinct claim ${auditor}${index}`, problem: `Mechanism ${auditor}${index}`, recommendedFix: `Remedy ${auditor}${index}`, locations: [{ path: "src/a.ts", startLine: 1, endLine: 1 }], failureMechanisms: [] });
    const findings = [...Array.from({ length: 40 }, (_, index) => at("a", 1, index)), ...Array.from({ length: 40 }, (_, index) => at("b", 1, index)), at("a", 2, 99)];
    const asked: string[] = [];
    const kind = (left: string, right: string) => left.split("/")[0] !== right.split("/")[0] ? "auditors" : left.split("/")[1] !== right.split("/")[1] ? "units" : "answer";
    const runtime = { capability: "balanced" as const, async classify() { throw new Error("pairs are asked together"); },
      async classifyMany(pairs: readonly { left: ValidatedClusterInput; right: ValidatedClusterInput }[]) { asked.push(...pairs.map(({ left, right }) => kind(left.finding.sourceFindingId, right.finding.sourceFindingId))); return { calls: 1, decisions: pairs.map(() => ({ relationship: "unrelated" as const, inputTokens: 0, outputTokens: 0, cost: 0 })) }; } };
    // 1,640 pairs of two auditors, 40 of one auditor's two units and 1,560 of one answer, all on one line.
    const whole = await cluster(findings, { strategy: deterministicClusteringStrategy, maximumEscalatedPairs: 20, escalateLikely: true, semantic: runtime });
    expect(MAXIMUM_LIKELY_PAIRS).toBe(1_000); expect(whole.ambiguousPairs).toHaveLength(3_240);
    expect(asked).toHaveLength(1_000); expect(asked).not.toContain("answer");
    // With fewer pairs of different answers than the smaller ceiling, those of one answer fill it.
    asked.length = 0;
    await cluster([...findings.slice(0, 40), ...findings.slice(40, 42)], { strategy: deterministicClusteringStrategy, maximumEscalatedPairs: 20, escalateLikely: true, semantic: runtime });
    expect(asked).toEqual([...Array.from({ length: 80 }, () => "auditors"), ...Array.from({ length: 220 }, () => "answer")]);
  });

  it("asks every finding's closest partner before any finding's second", async () => {
    // Three defects on one line, each reported by three auditors: the first pairs asked join each defect's reports.
    const defects = ["Refund total ignores the processing fee", "Card number written to the request log", "Webhook retries without a backoff delay"];
    const findings = defects.flatMap((title, defect) => ["a", "b", "c"].map((auditor) => input(`auditor-${auditor}/unit-1/defect-${defect}`, { category: "CORRECTNESS", title, problem: `${title}, seen by ${auditor}`, recommendedFix: `Repair ${defect} ${auditor}`, locations: [{ path: "src/pay.ts", startLine: 10, endLine: 12 }], failureMechanisms: [] })));
    const { ambiguousPairs } = await cluster(findings, { strategy: deterministicClusteringStrategy, escalateLikely: true, semantic: semantic("unrelated"), maximumLikelyPairs: 0 });
    const same = ambiguousPairs.map(({ leftId, rightId }) => leftId.split("-").at(-1) === rightId.split("-").at(-1));
    expect(same.filter(Boolean)).toHaveLength(9);
    expect(same.slice(0, 9)).toEqual(Array.from({ length: 9 }, () => true));
    // Six reports in the same words are fifteen close pairs. Two that read less alike wait for the first partners only.
    const crowd = ["a", "b", "c", "d", "e", "f"].map((auditor) => input(`auditor-${auditor}/unit-1/crowd`, { category: "CORRECTNESS", title: "Refund total ignores the processing fee", problem: `Seen by ${auditor}`, recommendedFix: `Repair ${auditor}`, locations: [{ path: "src/pay.ts", startLine: 10, endLine: 12 }], failureMechanisms: [] }));
    const quiet = [["a", "Card number written to the request log", 40], ["b", "Request log keeps the full card", 41]].map(([auditor, title, startLine]) => input(`auditor-${auditor}/unit-1/quiet`, { category: "CORRECTNESS", title: String(title), problem: `Noticed by ${auditor}`, recommendedFix: `Mask ${auditor}`, locations: [{ path: "src/pay.ts", startLine: Number(startLine), endLine: 44 }], failureMechanisms: [] }));
    const crowded = (await cluster([...crowd, ...quiet], { strategy: deterministicClusteringStrategy, escalateLikely: true, semantic: semantic("unrelated"), maximumLikelyPairs: 0 })).ambiguousPairs;
    const position = crowded.findIndex(({ leftId, rightId }) => leftId.endsWith("quiet") && rightId.endsWith("quiet"));
    expect(crowded.filter(({ leftId, rightId }) => leftId.endsWith("crowd") && rightId.endsWith("crowd"))).toHaveLength(15);
    expect(position).toBeGreaterThanOrEqual(0); expect(position).toBeLessThan(6);
  });

  it("asks about the only two findings of an audit when they read alike in two files", async () => {
    const report = (auditor: string, path: string) => input(`auditor-${auditor}/unit-1/fee`, { category: auditor === "a" ? "CORRECTNESS" : "RELIABILITY", title: "Refund total ignores the processing fee", problem: "The fee is not subtracted", recommendedFix: `Subtract it in ${path}`, locations: [{ path, startLine: 1, endLine: 2 }], failureMechanisms: [] });
    const joined = await cluster([report("a", "src/refund.ts"), report("b", "worker/refund.ts")], { strategy: deterministicClusteringStrategy, escalateLikely: true, semantic: semantic("same_root_cause") });
    expect(joined.clusters).toHaveLength(1);
  });

  it("puts a pair the structural rule holds back before one of one answer under a run's own bound", async () => {
    // The second auditor's report joins the first's closer finding, so its pair with the other one is held back: they
    // share a file, a route, a mechanism and a category, though no line and few words. A third finding of the first
    // answer overlaps that other one.
    const place = (id: string, startLine: number, title: string, changes: Partial<ValidatedClusterInput["finding"]> = {}) => input(id, { title, problem: "", recommendedFix: `Repair ${id}`, locations: [{ path: "src/auth.ts", startLine, endLine: startLine + 4 }], failureMechanisms: ["authorization"], route: "/admin", ...changes });
    const other = { category: "RELIABILITY", failureMechanisms: [], route: "/health" };
    const { ambiguousPairs } = await cluster([place("auditor-a/unit-1/near", 10, "Support header bypasses role check"), place("auditor-a/unit-1/far", 80, "Deleted accounts keep access"), place("auditor-b/unit-2/near", 10, "Anyone may claim administrator rights"), place("auditor-a/unit-1/third", 82, "Probe returns success during startup", other)], { strategy: deterministicClusteringStrategy });
    expect(ambiguousPairs.every(({ signals }) => !signals.includes("similar_text"))).toBe(true);
    expect(ambiguousPairs.map(({ leftId, rightId }) => `${leftId}|${rightId}`).slice(0, 1)).toEqual(["auditor-a/unit-1/far|auditor-b/unit-2/near"]);
    expect(ambiguousPairs).toHaveLength(3);
  });

  it("proposes findings of other files that read alike, and never two of one answer or an injection report with a defect", async () => {
    // Observed (the property-management app's run): one payment-outbox defect was confirmed five times and one receipt
    // render three times. Reports of one defect in two files share no line, so such a pair was never asked about.
    const other = ["Session token is logged", "Upload size is unbounded", "Locale falls back silently", "Invoice rounding drops cents", "Search index grows without limit", "Avatar cache never expires"].map((title, index) =>
      input(`auditor-a/unit-${index + 10}/other-${index}`, { category: "RELIABILITY", title, problem: `${title} in module ${index}`, recommendedFix: `Change module ${index}`, locations: [{ path: `src/other-${index}.ts`, startLine: 5, endLine: 6 }], failureMechanisms: [] }));
    const outbox = (id: string, path: string, changes: Partial<ValidatedClusterInput["finding"]> = {}) => input(id, { category: "RELIABILITY", title: "Payment outbox row is marked sent before the provider answers", problem: "A crash between marking the outbox row and sending the payment loses the payment", recommendedFix: `Mark the row afterwards in ${path}`, locations: [{ path, startLine: 40, endLine: 44 }], failureMechanisms: [], ...changes });
    const findings = [...other, outbox("auditor-a/unit-1/outbox", "src/worker.ts"), outbox("auditor-b/unit-2/outbox", "src/payments/send.ts", { category: "CORRECTNESS", title: "Outbox marks a payment sent too early" }),
      outbox("auditor-b/unit-2/outbox-again", "src/payments/retry.ts", { title: "Payment outbox retry marks the row sent" }), outbox("auditor-c/unit-3/planted", "src/notes.ts", { category: "PROMPT_INJECTION" })];
    const asked: string[] = [];
    const runtime = { capability: "balanced" as const, async classify({ left, right, signals }: { left: ValidatedClusterInput; right: ValidatedClusterInput; signals: readonly string[] }) { asked.push(`${left.finding.sourceFindingId}|${right.finding.sourceFindingId}`); expect(signals).toContain("similar_text"); return { relationship: "same_root_cause" as const, inputTokens: 0, outputTokens: 0, cost: 0 }; } };
    const result = await cluster(findings, { strategy: deterministicClusteringStrategy, maximumEscalatedPairs: 0, escalateLikely: true, semantic: runtime });
    expect([...asked].sort()).toEqual(["auditor-a/unit-1/outbox|auditor-b/unit-2/outbox", "auditor-a/unit-1/outbox|auditor-b/unit-2/outbox-again"]);
    expect(result.clusters).toHaveLength(findings.length - 2);
    // How alike the two read is kept with the pair, for the threshold to be judged on real runs.
    expect(result.ambiguousPairs.filter(({ signals }) => signals.includes("similar_text")).every(({ similarity }) => similarity >= 0.2 && similarity <= 1)).toBe(true);
    // A run that bounds the pairs itself still gets no more than its bound.
    asked.length = 0;
    await cluster(findings, { strategy: deterministicClusteringStrategy, maximumEscalatedPairs: 1, semantic: runtime });
    expect(asked).toHaveLength(1);
  });

  it("asks about at most three findings a finding reads like", async () => {
    // One defect reported once in each of twenty files: 190 pairs, of which a few a finding are enough to join them all.
    const copies = Array.from({ length: 20 }, (_, index) => input(`auditor-a/unit-${index}/render`, { category: "RELIABILITY", title: "Receipt renders without its currency", problem: `The receipt template drops the currency of the amount, variant ${index}`, recommendedFix: `Pass the currency ${index}`, locations: [{ path: `src/receipt-${index}.ts`, startLine: 1, endLine: 2 }], failureMechanisms: [] }));
    const other = Array.from({ length: 40 }, (_, index) => input(`auditor-b/unit-${index}/other`, { category: "SECURITY", title: `Problem${index} handler${index}`, problem: `Module${index} breaks rule${index}`, recommendedFix: `Repair${index}`, locations: [{ path: `src/other-${index}.ts`, startLine: 1, endLine: 2 }], failureMechanisms: [] }));
    const { ambiguousPairs } = await cluster([...copies, ...other], { strategy: deterministicClusteringStrategy, escalateLikely: true, semantic: semantic("unrelated"), maximumLikelyPairs: 0 });
    const alike = ambiguousPairs.filter(({ signals }) => signals.includes("similar_text"));
    expect(alike.length).toBeGreaterThanOrEqual(19); expect(alike.length).toBeLessThanOrEqual(60);
    expect(alike.every(({ leftId, rightId }) => leftId.endsWith("/render") && rightId.endsWith("/render"))).toBe(true);
  });

  it("clusters the findings of the largest audits without holding the process up", async () => {
    // Measured (December 23, 2026): 1,410 findings, the property-management app's number, took 47 seconds of one
    // core, every finding's text read again for each of a million pairs; under one second now.
    const findings = Array.from({ length: 1_410 }, (_, index) => input(`auditor-${"abc"[index % 3]}/unit-${index % 160}/finding-${index}`, { category: ["SECURITY", "RELIABILITY", "CORRECTNESS"][index % 3] as string, title: `Claim ${index} about area${index % 97}`, problem: Array.from({ length: 60 }, (_unused, word) => `word${(index * 31 + word * 17) % 900}`).join(" "), recommendedFix: `Repair ${index}`, locations: [{ path: `src/file-${index % 700}.ts`, startLine: index % 300 + 1, endLine: index % 300 + 9 }], failureMechanisms: [] }));
    const started = performance.now(); deterministicClusteringStrategy.cluster(findings, { proposeStructural: true });
    expect(performance.now() - started).toBeLessThan(8_000);
  }, 60_000);

  it("still merges one defect filed under two ordinary categories", async () => {
    const result = await cluster([input("auditor-a/RACE-1", { category: "RELIABILITY", title: "Stock race", problem: "A race lets two reservations oversell", locations: [{ path: "src/inventory.ts", startLine: 2, endLine: 5 }], failureMechanisms: [] }), input("auditor-b/RACE-2", { category: "CORRECTNESS", title: "Reservation race condition", problem: "Concurrent calls race between check and write", locations: [{ path: "src/inventory.ts", startLine: 3, endLine: 5 }], failureMechanisms: [] })], { strategy: deterministicClusteringStrategy });
    expect(result.clusters).toHaveLength(1);
  });

  it("accepts an alternative strategy and emits zero-valued metrics", async () => {
    const alternative: ClusteringStrategy = { id: "singletons", cluster(findings) { return { findings, clusters: findings.map(({ finding }) => ({ clusterId: `alt:${finding.sourceFindingId}`, sourceFindingIds: [finding.sourceFindingId] })), ambiguousPairs: [], operations: [], deterministicPairsResolved: 0 }; } };
    const result = await cluster([input("auditor-a/SEC-1"), input("auditor-b/SEC-2")], { strategy: alternative });
    expect(result.clusters).toHaveLength(2); expect(result.metrics).toEqual({ deterministicPairsResolved: 0, escalatedPairs: 0, semanticClusteringCalls: 0, semanticClusteringTokens: 0, semanticClusteringCost: 0 });
  });
});

function semantic(relationship: ClusterRelationship) { return { capability: "fast" as const, async classify() { return { relationship, inputTokens: 20, outputTokens: 5, cost: 0.0002 }; } }; }
function requiredAt<T>(values: readonly T[], index: number): T { const value = values[index]; if (value === undefined) throw new RangeError(`Missing test value at index ${index}`); return value; }

describe("semantic decisions across components", () => {
  function ordered(groups: string[][], pairs: [string, string][]): ClusteringStrategy {
    return { id: "ordered", cluster: findings => ({
      findings, clusters: groups.map((sourceFindingIds, index) => ({ clusterId: String(index), sourceFindingIds })),
      ambiguousPairs: pairs.map(([leftId, rightId]) => ({ leftId, rightId, signals: [], score: 1, similarity: 1, relationship: null })),
      operations: [], deterministicPairsResolved: 0,
    }) };
  }
  const decision = (relationship: ClusterRelationship) => ({ relationship, inputTokens: 1, outputTokens: 2, cost: 0 });

  it.each([0, 1, 2])("respects a separate decision at position %i even through a structural component", async position => {
    for (const bridge of ["B", "D"]) {
      const groups = [["A"], bridge === "B" ? ["B"] : ["B", "D"], ["C"]];
      const pairs: [string, string][] = [["A", "B"], [bridge, "C"]];
      pairs.splice(position, 0, ["A", "C"]);
      const negative = (["unrelated", "related_but_separate", "same_symptom_different_causes"] as const)[position] ?? "unrelated";
      const result = await cluster(groups.flat().map(id => input(id)), { strategy: ordered(groups, pairs), maximumEscalatedPairs: 3,
        semantic: { capability: "fast", async classify({ left, right }) {
          return decision(left.finding.sourceFindingId === "A" && right.finding.sourceFindingId === "C" ? negative : "same_root_cause");
        } } });
      expect(result.clusters.find(group => group.sourceFindingIds.includes("C"))?.sourceFindingIds).toEqual(["C"]);
      expect(result.operations).toEqual([{ type: "merge", sourceFindingIds: ["A", "B"], reason: "semantic" }]);
      expect(result.ambiguousPairs.map(pair => pair.relationship)).toEqual(pairs.map((_, i) => i === position ? negative : "same_root_cause"));
    }
  });

  it("leaves an undecided comparison neutral while two other decisions join its endpoints", async () => {
    const result = await cluster(["A", "B", "C"].map(id => input(id)), {
      strategy: ordered([["A"], ["B"], ["C"]], [["A", "B"], ["A", "C"], ["B", "C"]]), maximumEscalatedPairs: 3,
      semantic: { capability: "fast", async classify({ left, right }) {
        if (left.finding.sourceFindingId === "A" && right.finding.sourceFindingId === "C") return { relationship: null, inputTokens: null, outputTokens: null, cost: null };
        return decision("same_root_cause");
      } },
    });
    expect(result.clusters).toHaveLength(1);
    expect(result.operations).toHaveLength(2);
    expect(result.ambiguousPairs.map(pair => pair.relationship)).toEqual(["same_root_cause", null, "same_root_cause"]);
  });

  it.each([false, true])("skips already joined pairs before the limit and preserves decision identity (batch %s)", async batch => {
    const seen: string[] = [];
    const groups = [["A", "B"], ["C"], ["D"]];
    const classify = ({ left, right }: SemanticClusteringPair) => {
      seen.push(left.finding.sourceFindingId + right.finding.sourceFindingId);
      return decision(right.finding.sourceFindingId === "C" ? "unrelated" : "same_root_cause");
    };
    const result = await cluster(groups.flat().map(id => input(id)), {
      strategy: ordered(groups, [["A", "B"], ["A", "C"], ["B", "D"], ["C", "D"]]), maximumEscalatedPairs: 2,
      semantic: { capability: "fast", async classify(pair) { return classify(pair); },
        ...(batch ? { async classifyMany(pairs: readonly SemanticClusteringPair[]) { return { decisions: pairs.map(classify), calls: 1 }; } } : {}) },
    });
    expect(seen).toEqual(["AC", "BD"]);
    expect(result.ambiguousPairs.map(pair => pair.relationship)).toEqual([null, "unrelated", "same_root_cause", null]);
    expect(result.metrics).toMatchObject({ escalatedPairs: 2, semanticClusteringCalls: batch ? 1 : 2 });
    expect(result.clusters.find(group => group.sourceFindingIds.includes("D"))?.sourceFindingIds).toEqual(["A", "B", "D"]);
  });
});

describe("failure mechanisms in finding text", () => {
  it.each([
    ["trace", "race", false], ["graceful", "race", false], ["invalidation", "validation", false],
    ["éRace", "race", false], ["race2", "race", false], ["race", "race", true], ["race condition", "race", true],
    ["Race_Condition", "race", true], ["race-condition", "race", true], ["races", "race", true],
    ["validation", "validation", true], ["leaks", "leak", true], ["authentication", "authentication", true],
    ["authorization", "authorization", true], ["injection", "injection", true], ["overflow", "overflow", true],
    ["timeout", "timeout", true], ["deadlock", "deadlock", true], ["traversal", "traversal", true],
  ] as const)("scores %s against explicit %s only on a word match", async (word, mechanism, matches) => {
    const findings = [
      input("A/1", { title: word, problem: "First report", failureMechanisms: [], locations: [{ path: "a.ts", startLine: 1, endLine: 1 }] }),
      input("B/2", { title: "Second report", problem: "Other problem", failureMechanisms: [mechanism], locations: [{ path: "a.ts", startLine: 3, endLine: 3 }] }),
    ];
    const pair = deterministicClusteringStrategy.cluster(findings, { proposeStructural: true }).ambiguousPairs[0];
    expect(pair?.signals.includes("same_failure_mechanism")).toBe(matches);
    expect(pair?.score).toBe(matches ? 5 : 3);
    expect((await cluster(findings, { maximumEscalatedPairs: 0 })).clusters).toHaveLength(matches ? 1 : 2);
  });
});
