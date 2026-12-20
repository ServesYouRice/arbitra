import { mkdtempSync, rmSync } from "node:fs";
import { mkdir, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { Orchestrator } from "../src/orchestrator.js";
import { RunStore } from "../src/run-store.js";

/**
 * What the run list says beside a run's state: how long it worked and, for a completed Audit, how many issues its check
 * confirmed. Both come from records the run already wrote (R1), and the list stays cheap to poll.
 */
const REPOSITORY_FIXTURE = {
  "src/handlers.ts": ["export function load(map: Map<string, string>, key: string): string {", "  return map.get(key)" + "!.trim();", "}",
    "export function swallow(run: () => void): void {", "  try { run(); } catch {" + "}", "}"].join("\n"),
  "src/util.ts": ["export function pick(values: readonly string[]): string {", "  return values[0]!;", "}"].join("\n"),
};

const config = Object.freeze({
  schemaVersion: 1, mode: "audit", scope: { kind: "repository" }, auditDepth: "balanced", consensusPolicy: "minimal", maxConsensusRounds: 0,
  verification: {}, models: {}, harness: { mode: "canonical" }, workflow: { preset: "diff-fast" }, budgets: {}, security: {}, protocols: {}, promptOverrides: {}, contextPolicies: {},
});

let repository: string;
let state: string;
beforeAll(async () => {
  repository = mkdtempSync(join(tmpdir(), "arbitra-list-repo-"));
  state = mkdtempSync(join(tmpdir(), "arbitra-list-state-"));
  for (const [path, content] of Object.entries(REPOSITORY_FIXTURE)) {
    await mkdir(join(repository, path, ".."), { recursive: true });
    await writeFile(join(repository, path), content, "utf8");
  }
});
afterAll(() => { for (const directory of [repository, state]) rmSync(directory, { recursive: true, force: true }); });
afterEach(() => { vi.restoreAllMocks(); });

const orchestrator = (): Orchestrator => new Orchestrator({ repository, stateDirectory: state });
const runs = (): string => join(state, "runs");

describe("a run's entry in the run list", () => {
  it("gives a completed Audit its working time and its confirmed issues, counted as the Issues tab counts them", async () => {
    const core = orchestrator();
    const { runId, state: finished } = await core.run(core.configurations.validate(config));
    expect(finished).toBe("COMPLETED");
    const store = new RunStore(runs(), runId);
    const issues = JSON.parse((await store.readArtifact((await store.listArtifacts()).find(({ kind }) => kind === "canonical-issues")?.artifactId ?? "")).content) as { issues: readonly { disposition: string; verificationOutcome: string | null }[] };
    const confirmed = issues.issues.filter(({ disposition, verificationOutcome }) => verificationOutcome === "CONFIRMED" && (disposition === "accepted" || disposition === "verified_single_source")).length;
    expect(confirmed).toBeGreaterThan(0);
    // One start and one stop: the time between them is the run's working time.
    const transitions = (await store.loadEvents()).filter((event) => event.t === "run_transition");
    const worked = Date.parse(transitions.at(-1)?.at ?? "") - Date.parse(transitions.find((event) => event.state === "CREATED")?.at ?? "");
    const listed = (await core.listRuns()).find((item) => item.runId === runId);
    expect(listed).toMatchObject({ state: "COMPLETED", confirmedIssues: confirmed, elapsedMs: worked });
    // The run page's overview reads the same entry.
    expect(await core.overview(runId)).toMatchObject({ confirmedIssues: confirmed, elapsedMs: worked });
  });

  it("reads a completed Audit's issue set for the count once, not again each time the entry is recomputed", async () => {
    const core = orchestrator();
    const { runId } = await core.run(core.configurations.validate(config));
    const store = new RunStore(runs(), runId);
    const issueSet = (await store.listArtifacts()).find(({ kind }) => kind === "canonical-issues")?.artifactId;
    const first = (await core.listRuns()).find((item) => item.runId === runId);
    expect(typeof first?.confirmedIssues).toBe("number");
    const reads = vi.spyOn(RunStore.prototype, "readArtifact");
    // A later write to the run's files makes the list read its entry again; its gate reads the issue set, the count does not.
    const later = new Date(Date.now() + 60_000);
    await utimes(join(runs(), runId, "artifacts.jsonl"), later, later);
    const second = (await core.listRuns()).find((item) => item.runId === runId);
    expect(second).not.toBe(first);
    expect(second?.confirmedIssues).toBe(first?.confirmedIssues);
    expect(reads.mock.calls.filter(([artifactId]) => artifactId === issueSet)).toHaveLength(1);
  });

  it("has no confirmed count for a run that did not complete, and the time it worked before it stopped", async () => {
    const core = orchestrator();
    const started = await core.start(core.configurations.validate(config));
    await core.cancel(started.runId);
    const listed = (await core.listRuns()).find((item) => item.runId === started.runId);
    expect(listed).toMatchObject({ state: "CANCELLED", confirmedIssues: null });
    expect(listed?.elapsedMs).toEqual(expect.any(Number));
    expect(listed?.elapsedMs).toBeGreaterThanOrEqual(0);
  });

  it("leaves both unknown for a run whose records cannot be read", async () => {
    await mkdir(join(runs(), "run-unreadable"), { recursive: true });
    await writeFile(join(runs(), "run-unreadable", "context.json"), "{", "utf8");
    const listed = (await orchestrator().listRuns()).find((item) => item.runId === "run-unreadable");
    expect(listed).toMatchObject({ state: null, elapsedMs: null, confirmedIssues: null });
    expect(listed?.problem).not.toBeNull();
  });
});
