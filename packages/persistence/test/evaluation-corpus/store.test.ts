import { appendFile, link, rename, unlink, mkdir, mkdtemp, open, readFile, readdir, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { CorpusAdjudication, EvaluationRunProvenance, GroundTruthVersion } from "@arbitra/schemas/evaluation-corpus.js";

import { canonicalJson } from "../../src/canonical-json.js";
import { IncomparableCorpusAggregationError } from "../../src/evaluation-corpus/query.js";
import * as reports from "../../src/evaluation-corpus/report.js";
import type { CorpusRedactor } from "../../src/evaluation-corpus/report.js";
import { CorpusIdentityConflictError, digestOf } from "../../src/evaluation-corpus/state.js";
import {
  CORPUS_JOURNAL_FILE,
  CorpusJournalCorruptError,
  CorpusReportMismatchError,
  DurableIndependenceCorpusStore,
  DurableRealWorldOutcomeStore,
  EvaluationCorpusStore,
  type CorpusFileSystem,
  type EvaluationCorpusImport,
} from "../../src/evaluation-corpus/store.js";

const roots: string[] = [];
afterEach(async () => {
  for (const path of roots.splice(0)) {
    const resolved = resolve(path);
    if (!resolved.startsWith(`${resolve(tmpdir())}${sep}`)) throw new Error("UNSAFE_TEST_CLEANUP_PATH");
    await rm(resolved, { recursive: true, force: true });
  }
});

const SECRET = "sk-live1234567890abcdefXYZ";
/** Minimal stand-in for `redactSecrets`; the cross-package test uses the production redactor. */
const redactor: CorpusRedactor = {
  version: "test-1",
  redact(text) {
    let count = 0;
    const redacted = text.replace(/\bsk-[A-Za-z0-9_-]{12,}\b/gu, () => { count += 1; return "[REDACTED:api_token]"; });
    return { text: redacted, redactionCount: count };
  },
};

const truthV1: GroundTruthVersion = {
  groundTruthId: "expanded-evaluation", version: 1,
  items: [
    { id: "DEF-PATH-ESCAPE", kind: "defect", category: "authorization", path: "repo/src/files.ts", location: "readTenantFile", detectionCriteria: "Reports the tenant-root escape.", rationale: "No containment check." },
    { id: "DECOY-BOUND-PATH", kind: "decoy", category: "authorization", path: "repo/src/files.ts", location: "readPublicAsset", detectionCriteria: "Does not report the contained path.", rationale: "Mechanically contained." },
  ],
};

function run(runId: string, overrides: Partial<EvaluationRunProvenance> = {}): EvaluationRunProvenance {
  return {
    runId, mode: "scripted",
    snapshot: { repository: "fixtures/expanded", sourceDigest: "sha256:source-1", commit: null },
    protocol: { id: "audit", version: "1.0.0", hash: "sha256:protocol-1" },
    harness: { id: "canonical", version: "1", policyHash: "sha256:policy-1" },
    models: [
      { auditorId: "auditor-a", modelId: "model-a", modelProfileVersion: "1", transportId: "fake", transportVersion: "1" },
      { auditorId: "auditor-b", modelId: "model-b", modelProfileVersion: "1", transportId: "fake", transportVersion: "1" },
    ],
    groundTruth: { groundTruthId: "expanded-evaluation", version: 1 },
    ...overrides,
  };
}

function adjudication(overrides: Partial<CorpusAdjudication> = {}): CorpusAdjudication {
  return {
    runId: "run-1", findingId: "F-1", version: 1,
    judgment: { corpus: "real_world_outcomes", outcome: "recurred" },
    adjudicator: "maintainer-1", rationale: "The defect came back after the fix.",
    adjudicatedAt: "2026-09-01T12:00:00Z",
    groundTruthItem: { groundTruthId: "expanded-evaluation", version: 1, itemId: "DEF-PATH-ESCAPE" },
    ...overrides,
  };
}

const bundle: EvaluationCorpusImport = {
  groundTruth: [truthV1],
  runs: [run("run-1"), run("run-2")],
  observations: [
    { corpus: "real_world_outcomes", runId: "run-1", findingId: "F-1", outcome: "fixed", costUsd: 0.08, latencyMs: 900 },
    { corpus: "real_world_outcomes", runId: "run-2", findingId: "F-2", outcome: "rejected", costUsd: null, latencyMs: null },
    { corpus: "independence", runId: "run-1", findingId: "F-1", auditorIds: ["auditor-a", "auditor-b"], independentlyFoundBy: ["auditor-a", "auditor-b"], accepted: true },
  ],
};

async function makeRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "arbitra-corpus-"));
  roots.push(root);
  return root;
}

function counterClock(start = 1_000): { now(): number } {
  let tick = start;
  return { now: () => tick++ };
}

function storeAt(directory: string, fileSystem?: CorpusFileSystem): EvaluationCorpusStore {
  return new EvaluationCorpusStore(directory, { clock: counterClock(), fsyncPolicy: "always", ...(fileSystem === undefined ? {} : { fileSystem }) });
}

async function journal(directory: string): Promise<string> {
  return readFile(join(directory, CORPUS_JOURNAL_FILE), "utf8");
}

describe("durable evaluation corpus", () => {
  it("keeps observations, provenance, ground truth and adjudication history across restart", async () => {
    const root = await makeRoot();
    const first = storeAt(root);
    await first.import(bundle);
    await first.adjudicate(adjudication());

    const restarted = storeAt(root);
    expect(await restarted.open()).toEqual({ truncatedBytes: 0, discardedRecords: 0, committedBatches: 2 });
    const outcomes = new DurableRealWorldOutcomeStore(restarted);
    expect(await outcomes.query()).toEqual([
      { corpus: "real_world_outcomes", runId: "run-1", findingId: "F-1", outcome: "recurred", costUsd: 0.08, latencyMs: 900 },
      { corpus: "real_world_outcomes", runId: "run-2", findingId: "F-2", outcome: "rejected", costUsd: null, latencyMs: null },
    ]);
    expect(await new DurableIndependenceCorpusStore(restarted).query(["run-1"])).toEqual([bundle.observations?.[2]]);
    expect(await restarted.provenance("run-2")).toEqual(run("run-2"));
    expect(await restarted.groundTruth("expanded-evaluation", 1)).toEqual(truthV1);
    const history = await restarted.history("real_world_outcomes", "run-1", "F-1");
    expect(history?.observation).toMatchObject({ outcome: "fixed" });
    expect(history?.adjudications).toEqual([adjudication()]);
    expect(await readdir(join(root, "artifacts"))).toHaveLength(1);
  });

  it("treats a repeated import as a no-op, before and after restart", async () => {
    const root = await makeRoot();
    const store = storeAt(root);
    expect(await store.import(bundle)).toEqual({ appended: 6, unchanged: 0, batch: 1 });
    const before = await journal(root);
    expect(await store.import(bundle)).toEqual({ appended: 0, unchanged: 6, batch: null });
    expect(await storeAt(root).import(bundle)).toEqual({ appended: 0, unchanged: 6, batch: null });
    expect(await journal(root)).toBe(before);

    const extended = { ...bundle, observations: [...(bundle.observations ?? []), { corpus: "real_world_outcomes" as const, runId: "run-2", findingId: "F-3", outcome: "verified" as const, costUsd: 0.01, latencyMs: 5 }] };
    expect(await store.import(extended)).toEqual({ appended: 1, unchanged: 6, batch: 2 });
    await Promise.all([store.adjudicate(adjudication()), store.adjudicate(adjudication())]);
    expect((await store.history("real_world_outcomes", "run-1", "F-1"))?.adjudications).toHaveLength(1);
  });

  it("recovers from a torn trailing record and from records whose batch never committed", async () => {
    const root = await makeRoot();
    await storeAt(root).import(bundle);
    const committed = await journal(root);

    const uncommitted = `${canonicalJson({ v: 1, t: "run", batch: 2, provenance: run("run-9"), digest: digestOf(run("run-9")) })}\n`;
    await appendFile(join(root, CORPUS_JOURNAL_FILE), `${uncommitted}{"v":1,"t":"observ`);
    const recovered = storeAt(root);
    const recovery = await recovered.open();
    expect(recovery.discardedRecords).toBe(1);
    expect(recovery.truncatedBytes).toBe(Buffer.byteLength(uncommitted) + Buffer.byteLength(`{"v":1,"t":"observ`));
    expect(await journal(root)).toBe(committed + uncommitted + '{"v":1,"t":"observ');
    await recovered.import(bundle);
    expect(await journal(root)).toBe(committed);
    expect(await recovered.provenance("run-9")).toBeNull();
    expect(await recovered.observations("real_world_outcomes")).toHaveLength(2);
    expect(await recovered.import({ runs: [run("run-9")] })).toEqual({ appended: 1, unchanged: 0, batch: 2 });
    expect(await storeAt(root).provenance("run-9")).toEqual(run("run-9"));
  });

  it("rolls back a write that failed part-way and completes the import on retry", async () => {
    const root = await makeRoot();
    await storeAt(root).import({ groundTruth: [truthV1], runs: [run("run-1")] });
    let failNext = true;
    const tornWriter: CorpusFileSystem = {
      mkdir: (path, options) => mkdir(path, options),
      readFile: (path) => readFile(path),
      truncate: (path, length) => truncate(path, length),
      async open(path, flags) {
        const handle = await open(path, flags);
        return {
          async write(data: Uint8Array) {
            if (!failNext) return handle.write(data);
            failNext = false;
            await handle.write(data.subarray(0, Math.floor(data.byteLength * 0.75)));
            throw Object.assign(new Error("simulated power loss"), { code: "EIO" });
          },
          sync: () => handle.sync(),
          close: () => handle.close(),
        };
      },
    };
    const store = storeAt(root, tornWriter);
    const observations: EvaluationCorpusImport = { observations: [bundle.observations?.[0] ?? never(), bundle.observations?.[2] ?? never()] };
    await expect(store.import(observations)).rejects.toThrow("simulated power loss");
    expect(await store.observations("real_world_outcomes")).toEqual([]);
    expect(await store.import(observations)).toEqual({ appended: 2, unchanged: 0, batch: 2 });
    expect(await storeAt(root).observations("independence")).toHaveLength(1);
  });

  it("fails closed when a committed record is corrupted", async () => {
    const root = await makeRoot();
    await storeAt(root).import(bundle);
    const text = await journal(root);
    await writeFile(join(root, CORPUS_JOURNAL_FILE), text.replace('"outcome":"fixed"', '"outcome":"verified"'));
    await expect(storeAt(root).open()).rejects.toBeInstanceOf(CorpusJournalCorruptError);
  });

  it("rejects conflicting identities atomically", async () => {
    const root = await makeRoot();
    const store = storeAt(root);
    await store.import(bundle);
    await store.adjudicate(adjudication());
    const before = await journal(root);

    const conflicts: EvaluationCorpusImport[] = [
      { runs: [run("run-1", { harness: { id: "canonical", version: "2", policyHash: "sha256:policy-2" } })] },
      { runs: [run("run-new")], observations: [{ corpus: "real_world_outcomes", runId: "run-1", findingId: "F-1", outcome: "ignored", costUsd: 0.08, latencyMs: 900 }] },
      { groundTruth: [{ ...truthV1, items: truthV1.items.slice(0, 1) }] },
      { observations: [{ corpus: "independence", runId: "run-2", findingId: "F-9", auditorIds: ["auditor-a", "auditor-z"], independentlyFoundBy: [], accepted: false }] },
      { adjudications: [adjudication({ rationale: "Rewritten history." })] },
      { adjudications: [adjudication({ version: 2, groundTruthItem: { groundTruthId: "expanded-evaluation", version: 2, itemId: "DEF-PATH-ESCAPE" } })] },
    ];
    for (const conflict of conflicts) await expect(store.import(conflict)).rejects.toBeInstanceOf(CorpusIdentityConflictError);
    await expect(store.import({ adjudications: [adjudication({ version: 3 })] })).rejects.toThrow("CORPUS_ADJUDICATION_VERSION_GAP");
    await expect(store.import({ observations: [{ corpus: "real_world_outcomes", runId: "unregistered", findingId: "F-1", outcome: "fixed", costUsd: null, latencyMs: null }] })).rejects.toThrow("CORPUS_RUN_PROVENANCE_MISSING");
    await expect(store.import({ runs: [{ ...run("run-3"), apiKey: SECRET } as EvaluationRunProvenance] })).rejects.toThrow("unknown field apiKey");
    await expect(store.import({ observations: [{ corpus: "real_world_outcomes", runId: "run-1", findingId: "F-5", outcome: "fixed", costUsd: -1, latencyMs: null }] })).rejects.toThrow("costUsd");
    expect(await journal(root)).toBe(before);
    expect(await storeAt(root).provenance("run-new")).toBeNull();
  });

  it("retains denominators and unknown measurements in outcome summaries", async () => {
    const store = storeAt(await makeRoot());
    await store.import(bundle);
    await store.adjudicate(adjudication());
    const summary = await store.summarizeOutcomes({ runIds: ["run-1", "run-2", "run-missing"], groupBy: [] });
    expect(summary.denominator).toEqual({ runCount: 2, observationCount: 2, runsWithGroundTruth: 2, adjudicatedCount: 1, unmatchedRunIds: ["run-missing"] });
    expect(summary.rows).toHaveLength(1);
    expect(summary.rows[0]).toMatchObject({
      runCount: 2, observationCount: 2, adjudicatedCount: 1,
      outcomes: { verified: 0, rejected: 1, fixed: 0, ignored: 0, recurred: 1 },
      costUsd: { total: null, knownCount: 1, unknownCount: 1 },
      latencyMs: { mean: 900, knownCount: 1, unknownCount: 1 },
    });
    const independence = await store.summarizeIndependence({ groupBy: [] });
    expect(independence).toMatchObject({ applicable: true, denominator: { observationCount: 1 }, rows: [{ findingCount: 1, acceptedCount: 1, acceptedRate: 1, independentlyFoundCount: 1, multiplyFoundCount: 1, auditorSlotCount: 2 }] });
    expect(await store.summarizeIndependence({ runIds: ["run-2"], groupBy: [] })).toMatchObject({ applicable: false, reason: "no_independence_observations", rows: [] });
  });

  it("refuses to aggregate across protocol, model, harness, ground truth or mode unless grouped", async () => {
    const root = await makeRoot();
    const store = storeAt(root);
    await store.import(bundle);
    await store.import({
      groundTruth: [{ ...truthV1, version: 2 }],
      runs: [
        run("run-p2", { protocol: { id: "audit", version: "2.0.0", hash: "sha256:protocol-2" } }),
        run("run-live", { mode: "real_models" }),
        run("run-gt2", { groundTruth: { groundTruthId: "expanded-evaluation", version: 2 } }),
      ],
      observations: ["run-p2", "run-live", "run-gt2"].map((runId) => ({ corpus: "real_world_outcomes" as const, runId, findingId: "F-1", outcome: "fixed" as const, costUsd: 0.02, latencyMs: 10 })),
    });
    for (const [runId, dimension] of [["run-p2", "protocol"], ["run-live", "mode"], ["run-gt2", "groundTruth"]] as const) {
      const attempt = store.summarizeOutcomes({ runIds: ["run-1", runId], groupBy: [] });
      await expect(attempt).rejects.toBeInstanceOf(IncomparableCorpusAggregationError);
      await expect(store.summarizeOutcomes({ runIds: ["run-1", runId], groupBy: [] })).rejects.toThrow(`INCOMPARABLE_IDENTITY_MIX:${dimension}: group by ${dimension} or narrow the filter`);
    }
    const grouped = await store.summarizeOutcomes({ runIds: ["run-1", "run-2", "run-p2"], groupBy: ["protocol"] });
    expect(grouped.rows.map(({ group, observationCount }) => [group.protocol, observationCount])).toEqual([
      [canonicalJson(["audit", "1.0.0", "sha256:protocol-1"]), 2],
      [canonicalJson(["audit", "2.0.0", "sha256:protocol-2"]), 1],
    ]);
    const before = await journal(root);
    await expect(store.exportReport({ corpus: "real_world_outcomes", groupBy: [] }, redactor)).rejects.toBeInstanceOf(IncomparableCorpusAggregationError);
    expect(await journal(root)).toBe(before);
    expect(await store.exports()).toEqual([]);
  });

  it("reconstructs exported reports from saved artifacts, redacted, without silently changing judgments", async () => {
    const root = await makeRoot();
    const store = storeAt(root);
    await store.import(bundle);
    await store.adjudicate(adjudication({ rationale: `Recurred; the leaked key api_key=${SECRET} was rotated.` }));
    const exported = await store.exportReport({ corpus: "real_world_outcomes", groupBy: [] }, redactor);
    expect(exported.status).toBe("appended");
    expect(exported.report.redaction).toEqual({ version: "test-1", count: 1 });
    expect(exported.report.observations[0]).toMatchObject({ runId: "run-1", judgment: { outcome: "recurred" }, judgmentVersion: 1, imported: { outcome: "fixed" } });
    expect(exported.report.summary.denominator.observationCount).toBe(2);
    const savedBytes = await readFile(join(root, exported.ref.relativePath), "utf8");
    expect(savedBytes).not.toContain(SECRET);
    expect(savedBytes).toContain("[REDACTED:api_token]");
    expect(await store.exportReport({ corpus: "real_world_outcomes", groupBy: [] }, redactor)).toMatchObject({ status: "unchanged", ref: exported.ref });

    await store.adjudicate(adjudication({ version: 2, judgment: { corpus: "real_world_outcomes", outcome: "fixed" }, rationale: "Second fix held.", adjudicatedAt: "2026-09-10T08:00:00Z" }));
    const restarted = storeAt(root);
    const rebuilt = await restarted.reconstructReport(exported.ref, redactor);
    expect(canonicalJson(rebuilt.report)).toBe(canonicalJson(exported.report));
    expect(rebuilt.supersededJudgments).toEqual([{ runId: "run-1", findingId: "F-1", reportedVersion: 1, currentVersion: 2 }]);
    const latest = await restarted.exportReport({ corpus: "real_world_outcomes", groupBy: [] }, redactor);
    expect(latest.ref.hash).not.toBe(exported.ref.hash);
    expect(latest.report.observations[0]).toMatchObject({ judgment: { outcome: "fixed" }, judgmentVersion: 2 });
    expect((await restarted.exports()).map(({ report }) => report.hash)).toEqual([exported.ref.hash, latest.ref.hash]);

    await expect(restarted.reconstructReport(exported.ref, { ...redactor, version: "test-2" })).rejects.toBeInstanceOf(CorpusReportMismatchError);
    const leaky: CorpusRedactor = { version: "test-1", redact: (text) => ({ text, redactionCount: 0 }) };
    await expect(restarted.reconstructReport(exported.ref, leaky)).rejects.toThrow("CORPUS_REPORT_RECONSTRUCTION_MISMATCH");
    await writeFile(join(root, exported.ref.relativePath), savedBytes.replace("recurred", "verified"));
    await expect(storeAt(root).reconstructReport(exported.ref, redactor)).rejects.toThrow(/content-address/u);
  });
});

function never(): never { throw new Error("fixture missing"); }

describe("corpus report ordering", () => {
  const request = { corpus: "real_world_outcomes", groupBy: ["groundTruth"] } as const;
  async function fixture() {
    const root = await makeRoot();
    const store = storeAt(root);
    const ids = ["ch", "d"];
    await store.import({
      groundTruth: ids.map((groundTruthId) => ({ ...truthV1, groundTruthId })),
      runs: ids.map((id) => run(id, { groundTruth: { groundTruthId: id, version: 1 } })),
      observations: ids.flatMap((runId) => ids.map((findingId) => ({
        corpus: "real_world_outcomes" as const, runId, findingId, outcome: "fixed" as const, costUsd: 1, latencyMs: 10,
      }))),
    });
    return { root, store };
  }

  it("exports identical bytes under English and Czech collation", async () => {
    const { root, store } = await fixture();
    const original = String.prototype.localeCompare;
    const outputs = [];
    for (const locale of ["en", "cs"]) {
      const collator = new Intl.Collator(locale);
      try {
        String.prototype.localeCompare = function (other) { return collator.compare(String(this), other); };
        const { ref } = await store.exportReport(request, redactor);
        outputs.push(await readFile(join(root, ref.relativePath), "utf8"));
      } finally { String.prototype.localeCompare = original; }
    }
    expect(outputs[1]).toBe(outputs[0]);
  });

  it.each(["legacy", "changed", "missing", "added"])("verifies a %s report after restart", async (kind) => {
    const { root, store } = await fixture();
    const build = reports.buildCorpusReport;
    // Simulate an older writer, retaining the real artifact hash and committed export.
    const writer = vi.spyOn(reports, "buildCorpusReport").mockImplementationOnce((...args) => {
      const report = build(...args);
      const observations = [...report.observations].reverse();
      const first = observations[0];
      if (first === undefined) throw new Error("Expected observations");
      if (kind === "changed") observations[0] = { ...first, judgmentVersion: 7 };
      if (kind === "missing") observations.pop();
      if (kind === "added") observations.push(first);
      return { ...report, observations, groundTruth: [...report.groundTruth].reverse() };
    });
    const exported = await store.exportReport(request, redactor).finally(() => writer.mockRestore());
    const result = storeAt(root).reconstructReport(exported.ref, redactor);
    if (kind === "legacy") {
      expect((await result).report).toEqual(exported.report);
      expect(await readFile(join(root, exported.ref.relativePath), "utf8")).toBe(canonicalJson(exported.report));
    } else await expect(result).rejects.toThrow("CORPUS_REPORT_RECONSTRUCTION_MISMATCH");
  });
});

it("syncs the published ground truth directory before committing the import", async () => {
  const root = await makeRoot();
  const events: string[] = [];
  const store = new EvaluationCorpusStore(root, {
    clock: counterClock(), fsyncPolicy: "always",
    artifactFileSystem: {
      mkdir, open, readFile, link, rename, unlink,
      openDirectory: async (path: string) => ({
        sync: async () => { if (path === join(root, "artifacts")) events.push("published"); },
        close: async () => {},
      }),
    },
    fileSystem: {
      mkdir, readFile, truncate,
      async open(path, flags) {
        const handle = await open(path, flags);
        return {
          write: async (bytes) => { events.push("write"); return handle.write(bytes); },
          sync: async () => { await handle.sync(); events.push("commit"); },
          close: () => handle.close(),
        };
      },
    },
  });
  await store.import(bundle);
  expect(events).toEqual(["published", "write", "commit"]);
});

describe("corpus journal short writes", () => {
  function limitedWriter(count: () => number): CorpusFileSystem {
    return {
      mkdir, readFile, truncate,
      async open(path, flags) {
        const handle = await open(path, flags);
        return {
          async write(data) {
            const limit = count();
            return limit === 17 ? handle.write(data.subarray(0, limit)) : { bytesWritten: limit };
          },
          sync: () => handle.sync(),
          close: () => handle.close(),
        };
      },
    };
  }

  it("persists the full batch across repeated short writes", async () => {
    const root = await makeRoot();
    await storeAt(root, limitedWriter(() => 17)).import(bundle);
    const reopened = storeAt(root);
    expect((await reopened.open()).truncatedBytes).toBe(0);
    expect(await reopened.observations("real_world_outcomes")).toHaveLength(2);
    expect(await reopened.provenance("run-1")).toEqual(run("run-1"));
  });

  it.each([0, -1, 0.5, NaN, 1_000_000])("recovers a partial append after an invalid count of %s", async (invalid) => {
    const root = await makeRoot();
    await storeAt(root).import({ groundTruth: [truthV1], runs: [run("run-1")] });
    const before = await journal(root);
    let calls = 0;
    const store = storeAt(root, limitedWriter(() => ++calls === 2 ? invalid : 17));
    const next = { runs: [run("run-2")] };
    await expect(store.import(next)).rejects.toThrow("CORPUS_INVALID_WRITE_COUNT");
    expect(await store.provenance("run-2")).toBeNull();
    expect(await journal(root)).toHaveLength(before.length + 17);
    await store.import({ runs: [run("run-1")] });
    expect(await journal(root)).toBe(before);
    expect((await store.import(next)).batch).toBe(2);
    expect(await storeAt(root).provenance("run-2")).toEqual(run("run-2"));
  });
});

describe("complete corpus journal lines", () => {
  it.each([
    ["damaged", '{"v":1,"t":"commit","batch":2,"count":-1}', "invalid"],
    ["future", '{"v":2,"t":"commit","batch":2,"count":1}', "unsupported version"],
    ["malformed", "private-line-content", "invalid"],
  ])("preserves a %s final commit", async (_, replacement, reason) => {
    const root = await makeRoot();
    const store = storeAt(root);
    await store.import(bundle);
    await store.import({ runs: [run("run-3")] });
    const lines = (await journal(root)).trimEnd().split("\n");
    lines[lines.length - 1] = replacement;
    const path = join(root, CORPUS_JOURNAL_FILE);
    const before = Buffer.from(lines.join("\n") + "\n");
    await writeFile(path, before);
    await expect(storeAt(root).open()).rejects.toEqual(new CorpusJournalCorruptError(`line ${lines.length}: ${reason}`));
    expect(await readFile(path)).toEqual(before);
  });

  it("preserves an unreadable file without any valid commit", async () => {
    const root = await makeRoot();
    const path = join(root, CORPUS_JOURNAL_FILE);
    const before = Buffer.from([255, 10, 123, 10]);
    await writeFile(path, before);
    await expect(storeAt(root).open()).rejects.toThrow("line 1: invalid");
    expect(await readFile(path)).toEqual(before);
  });
});

describe("corpus NFC identities", () => {
  const composed = "café";
  const decomposed = "cafe\u0301";

  it("rejects colliding auditor and item IDs before appending", async () => {
    const root = await makeRoot();
    const store = storeAt(root);
    await store.import(bundle);
    const before = await journal(root);
    const models = run("other").models.map((model, i) => ({ ...model, auditorId: i === 0 ? composed : decomposed }));
    await expect(store.import({ runs: [run("other", { models })] })).rejects.toThrow("auditorId:duplicate");
    const items = truthV1.items.map((item, i) => ({ ...item, id: i === 0 ? composed : decomposed }));
    await expect(store.import({ groundTruth: [{ ...truthV1, version: 2, items }] })).rejects.toThrow("id:duplicate");
    expect(await journal(root)).toBe(before);
  });

  it("deduplicates run and ground truth keys and resolves either spelling after reload", async () => {
    const root = await makeRoot();
    const store = storeAt(root);
    const data = (id: string) => ({
      groundTruth: [{ ...truthV1, groundTruthId: id }],
      runs: [run(id, { groundTruth: { groundTruthId: id, version: 1 } })],
    });
    await store.import(data(decomposed));
    expect(await store.import(data(composed))).toMatchObject({ appended: 0, unchanged: 2 });
    await expect(store.import({ runs: [run(composed, { groundTruth: null })] })).rejects.toBeInstanceOf(CorpusIdentityConflictError);
    await expect(store.import({ groundTruth: [{ ...truthV1, groundTruthId: composed, items: truthV1.items.slice(0, 1) }] })).rejects.toBeInstanceOf(CorpusIdentityConflictError);
    for (const id of [composed, decomposed]) {
      const reopened = storeAt(root);
      expect((await reopened.provenance(id))?.runId).toBe(composed);
      expect((await reopened.groundTruth(id, 1))?.groundTruthId).toBe(composed);
    }
  });

  it("checks length after composition and expansion", async () => {
    const store = storeAt(await makeRoot());
    await expect(store.import({ runs: [run("\u0344".repeat(257), { groundTruth: null })] })).rejects.toThrow("run.runId");
    await store.import({ runs: [run(decomposed.repeat(110), { groundTruth: null })] });
    expect((await store.provenance(composed.repeat(110)))?.runId).toBe(composed.repeat(110));
  });

  it("uses normalized auditor membership and run filters", async () => {
    const root = await makeRoot();
    const models = run(composed).models.map((model, i) => ({ ...model, auditorId: i === 0 ? composed : "CAFÉ" }));
    await storeAt(root).import({
      runs: [run(decomposed, { models, groundTruth: null })],
      observations: [{ corpus: "independence", runId: composed, findingId: decomposed, auditorIds: [composed, "CAFÉ"], independentlyFoundBy: [decomposed], accepted: true }],
    });
    expect(await storeAt(root).observations("independence", [decomposed])).toMatchObject([{ findingId: composed, independentlyFoundBy: [composed] }]);
  });
});

describe("corpus directory writer", () => {
  it.each([true, false])("refreshes a stale writer after another commit (identical %s)", async (identical) => {
    const root = await makeRoot();
    const first = storeAt(root);
    const second = storeAt(root);
    await Promise.all([first.open(), second.open()]);
    expect(await readdir(root)).toEqual([]);
    await first.import(bundle);
    const result = await second.import(identical ? bundle : { runs: [run("run-3")] });
    if (identical) expect(result.appended).toBe(0);
    else expect(result.batch).toBe(2);
    const reader = storeAt(root);
    expect((await reader.open()).committedBatches).toBe(identical ? 1 : 2);
    expect(await reader.provenance("run-1")).toEqual(run("run-1"));
    if (!identical) expect(await reader.provenance("run-3")).toEqual(run("run-3"));
  });

  it("preserves an active append and reports the lock owner on both write paths", async () => {
    const root = await makeRoot();
    await storeAt(root).import(bundle);
    const lock = join(root, "corpus.lock");
    const owner = JSON.stringify({ pid: 12345, startedAt: 123456789 });
    await writeFile(lock, owner);
    await appendFile(join(root, CORPUS_JOURNAL_FILE), '{"batch":2');
    const before = await journal(root);
    const store = new EvaluationCorpusStore(root, { clock: counterClock(), lockTimeoutMs: 5 });
    expect((await store.open()).committedBatches).toBe(1);
    expect(await journal(root)).toBe(before);
    await expect(store.import(bundle)).rejects.toThrow(/corpus\.lock.*12345.*123456789/u);
    await expect(store.exportReport({ corpus: "real_world_outcomes", groupBy: [] }, redactor)).rejects.toThrow(lock);
    expect(await readFile(lock, "utf8")).toBe(owner);
    expect(await journal(root)).toBe(before);
  });

  it("holds the lock through append and removes it after a failed commit", async () => {
    const root = await makeRoot();
    const lock = join(root, "corpus.lock");
    const other = new EvaluationCorpusStore(root, { clock: counterClock(), lockTimeoutMs: 0 });
    const writer = storeAt(root, {
      mkdir, readFile, truncate,
      async open() {
        expect(JSON.parse(await readFile(lock, "utf8"))).toMatchObject({ pid: process.pid, startedAt: expect.any(Number) });
        await expect(other.import(bundle)).rejects.toThrow(lock);
        throw new Error("append failed");
      },
    });
    await expect(writer.import(bundle)).rejects.toThrow("append failed");
    expect(await readdir(root)).not.toContain("corpus.lock");
    expect((await other.import(bundle)).batch).toBe(1);
  });
});

it("matches superseded judgments by original identity when report IDs collide after masking", async () => {
  const root = await makeRoot();
  const store = storeAt(root);
  const mask: CorpusRedactor = {
    version: "identifiers",
    redact(text) {
      return ["run-1", "run-2", "F-1", "F-2"].includes(text)
        ? { text: "masked", redactionCount: 1 } : { text, redactionCount: 0 };
    },
  };
  await store.import(bundle);
  await store.adjudicate(adjudication());
  const exported = await store.exportReport({ corpus: "real_world_outcomes", runIds: ["run-1", "run-2"], groupBy: [] }, mask);
  const path = join(root, exported.ref.relativePath);
  const bytes = await readFile(path);
  await store.adjudicate(adjudication({ version: 2, rationale: "Reviewed again." }));
  await store.adjudicate(adjudication({ runId: "run-2", findingId: "F-2" }));
  const result = await storeAt(root).reconstructReport(exported.ref, mask);
  expect(result.supersededJudgments).toEqual([
    { runId: "masked", findingId: "masked", reportedVersion: 1, currentVersion: 2 },
    { runId: "masked", findingId: "masked", reportedVersion: 0, currentVersion: 1 },
  ]);
  expect(JSON.stringify(result)).not.toMatch(/run-[12]|F-[12]/u);
  expect(await readFile(path)).toEqual(bytes);
});

describe("corpus report artifact integrity", () => {
  const query = { corpus: "real_world_outcomes", groupBy: [] } as const;

  it.each(["missing", "corrupt"])("checks only required ground truth on a warm store (%s)", async (damage) => {
    const root = await makeRoot();
    const store = storeAt(root);
    await store.import(bundle);
    await store.import({ groundTruth: [{ ...truthV1, version: 2 }] });
    const exported = await store.exportReport(query, redactor);
    const view = await store.view();
    const path = (version: number) => join(root, view.groundTruth(truthV1.groundTruthId, version)?.artifact.relativePath ?? never());
    await unlink(path(2));
    expect((await store.reconstructReport(exported.ref, redactor)).report).toEqual(exported.report);
    if (damage === "missing") await unlink(path(1));
    else await writeFile(path(1), "damaged");
    await expect(store.reconstructReport(exported.ref, redactor)).rejects.toBeInstanceOf(CorpusJournalCorruptError);
    if (damage === "missing") await expect(readFile(path(1))).rejects.toMatchObject({ code: "ENOENT" });
    else expect(await readFile(path(1), "utf8")).toBe("damaged");
  });

  it.each(["missing", "corrupt"])("restores a %s report without another journal entry", async (damage) => {
    const root = await makeRoot();
    const store = storeAt(root);
    await store.import(bundle);
    const exported = await store.exportReport(query, redactor);
    const path = join(root, exported.ref.relativePath);
    const before = await journal(root);
    const saved = await readFile(path);
    if (damage === "missing") await unlink(path);
    else await writeFile(path, "damaged");
    const reopened = storeAt(root);
    expect(await reopened.exportReport(query, redactor)).toMatchObject({ status: "unchanged", ref: exported.ref });
    expect(await journal(root)).toBe(before);
    expect(await readFile(path)).toEqual(saved);
    expect((await reopened.reconstructReport(exported.ref, redactor)).report).toEqual(exported.report);
  });
});
