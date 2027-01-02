import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { orchestratorCore } from "../src/cli-core.js";
import { controlPlaneCore } from "../src/control-plane-core.js";
import { auditorIdsFor, graphForPreset } from "../src/graphs.js";
import { Orchestrator } from "../src/orchestrator.js";
import { DEFAULT_AUDITORS } from "../src/auditors.js";
import { leftOut } from "../src/leave-outs.js";
import { RunStore } from "../src/run-store.js";
import { snapshotRepository } from "../src/repository.js";

/**
 * The composition root's own gate.
 *
 * These run the real pipeline over a small fixture repository, so a regression that breaks
 * the wiring between two packages fails here rather than only in the browser.
 */
const REPOSITORY_FIXTURE = {
  "src/handlers.ts": [
    "export function load(map: Map<string, string>, key: string): string {",
    "  return map.get(key)" + "!.trim();",
    "}",
    "export function swallow(run: () => void): void {",
    "  try { run(); } catch {" + "}",
    "}",
    "// TO" + "DO: replace the cast below once the payload schema lands",
    "export const parse = (value: unknown): string => value as " + "any;",
  ].join("\n"),
  "src/util.ts": [
    "export function pick(values: readonly string[]): string {",
    "  return values[0]!;",
    "}",
  ].join("\n"),
};

const config = Object.freeze({
  schemaVersion: 1,
  mode: "audit",
  scope: { kind: "repository" },
  auditDepth: "balanced",
  consensusPolicy: "risk_weighted",
  maxConsensusRounds: 2,
  verification: {}, models: {}, harness: { mode: "canonical" },
  // Three finders and the plan critic: every node of an audit.
  workflow: { preset: "audit-three-finders", critic: true },
  budgets: {}, security: {}, protocols: {}, promptOverrides: {}, contextPolicies: {},
});

let repository: string;
let state: string;

beforeAll(async () => {
  const { mkdir, writeFile } = await import("node:fs/promises");
  repository = mkdtempSync(join(tmpdir(), "arbitra-repo-"));
  state = mkdtempSync(join(tmpdir(), "arbitra-state-"));
  for (const [path, content] of Object.entries(REPOSITORY_FIXTURE)) {
    await mkdir(join(repository, path, ".."), { recursive: true });
    await writeFile(join(repository, path), content, "utf8");
  }
});

afterAll(() => {
  for (const directory of [repository, state]) rmSync(directory, { recursive: true, force: true });
});

const orchestrator = (): Orchestrator => new Orchestrator({ repository, stateDirectory: state });

describe("the executable graph", () => {
  it("dispatches an auditor node per configured auditor", () => {
    expect(auditorIdsFor(graphForPreset("audit-deep"))).toEqual(DEFAULT_AUDITORS.map(({ auditorId }) => auditorId));
  });

  it("rejects unknown presets instead of silently executing a different graph", () => {
    expect(() => graphForPreset("not-a-preset")).toThrow("UNKNOWN_WORKFLOW_PRESET");
    expect(() => graphForPreset("__proto__")).toThrow("UNKNOWN_WORKFLOW_PRESET");
    expect(auditorIdsFor(graphForPreset("audit-balanced"))).toHaveLength(2);
    expect(auditorIdsFor(graphForPreset("diff-fast"))).toHaveLength(1);
  });

  it("names the audit presets by finder count, reads their earlier names as aliases, and leaves the critic to its switch", () => {
    // audit-balanced and audit-deep meant two and three finders, which read as depths; saved configurations still name them.
    expect(auditorIdsFor(graphForPreset("audit-two-finders"))).toEqual(["auditor-a", "auditor-b"]);
    expect(auditorIdsFor(graphForPreset("audit-three-finders"))).toEqual(["auditor-a", "auditor-b", "auditor-c"]);
    expect(graphForPreset("audit-balanced")).toBe(graphForPreset("audit-two-finders"));
    expect(graphForPreset("audit-deep")).toBe(graphForPreset("audit-three-finders"));
    expect(graphForPreset(undefined).id).toBe("audit-three-finders");
    for (const preset of ["audit-two-finders", "audit-three-finders", "diff-review", "diff-fast"]) expect(graphForPreset(preset).nodes.map(({ id }) => id)).not.toContain("critic");
    expect(() => graphForPreset("hasOwnProperty")).toThrow("UNKNOWN_WORKFLOW_PRESET:hasOwnProperty");
    // An earlier name stays reserved: no registered graph may take it.
    expect(() => new Orchestrator({ repository, stateDirectory: state, graphs: { "audit-deep": { ...graphForPreset("audit-deep"), id: "audit-deep" } } })).toThrow("DUPLICATE_WORKFLOW_PRESET:audit-deep");
  });
});

describe("a run over the fixture repository", () => {
  it("supports a zero-review single-source fast audit without inventing peer votes", async () => {
    const core = orchestrator();
    const result = await core.run(core.configurations.validate({ ...config, maxConsensusRounds: 0, consensusPolicy: "minimal", workflow: { preset: "diff-fast" } }));
    expect(result.state, JSON.stringify(await new RunStore(join(state, "runs"), result.runId).loadRecords())).toBe("COMPLETED");
    expect(result.summary).toMatchObject({ auditorCount: 1 });
    const operations = (await core.artifacts(result.runId)).find(({ kind }) => kind === "issue-operations");
    if (operations === undefined) throw new Error("operations absent");
    const artifact = await core.artifact(result.runId, operations.artifactId) as { content: string };
    expect(JSON.parse(artifact.content)).toEqual([]);
    // Issues its targeted verification confirmed are planned, and the plan says no second auditor checked them.
    const read = async (kind: string) => { const entry = (await core.artifacts(result.runId)).find((item) => item.kind === kind); if (entry === undefined) throw new Error(`${kind} absent`); return JSON.parse((await core.artifact(result.runId, entry.artifactId) as { content: string }).content) as unknown; };
    const issues = await read("canonical-issues") as { issues: readonly { candidateId: string; disposition: string }[] };
    const verified = issues.issues.filter(({ disposition }) => disposition === "verified_single_source").map(({ candidateId }) => candidateId).sort();
    expect(verified.length).toBeGreaterThan(0);
    const planned = await read("plan-ir") as { acceptedIssueIds: readonly string[]; premiseReport: { limitations: readonly string[] } };
    expect([...planned.acceptedIssueIds].sort()).toEqual(verified);
    expect(planned.premiseReport.limitations).toContain("single_source_issues_planned_on_targeted_verification_without_second_auditor");
  });
  it("rejects uncomposed execution modes rather than silently substituting an audit", async () => {
    const core = orchestrator();
    // The plan critic switch is an Audit setting, so the other modes leave it out.
    const workflow = { preset: config.workflow.preset };
    await expect(core.start(core.configurations.validate({ ...config, mode: "feature", workflow }))).rejects.toThrow("FEATURE_EXECUTION_CONFIGURATION_REQUIRED");
    await expect(core.estimate(core.configurations.validate({ ...config, mode: "testing", workflow }))).rejects.toThrow("TESTING_EXECUTION_CONFIGURATION_REQUIRED");
    await expect(core.start(core.configurations.validate({ ...config, harness: { mode: "native" } }))).rejects.toThrow("NATIVE_HARNESS_DISCOVERY_FORBIDDEN");
  });
  it("runs the two-auditor graph without requesting nonexistent third-auditor artifacts", async () => {
    const core = orchestrator();
    const result = await core.run(core.configurations.validate({ ...config, workflow: { preset: "diff-review" } }));
    expect(result.state).toBe("COMPLETED");
    expect(result.summary).toMatchObject({ auditorCount: 2 });
  });

  it("refuses to resume against changed repository content", async () => {
    const core = orchestrator();
    const started = await core.start(core.configurations.validate(config));
    await core.cancel(started.runId);
    const { writeFile, rm } = await import("node:fs/promises");
    const added = join(repository, "changed.ts");
    try {
      await writeFile(added, "export const changed = true;\n");
      // A conflict (409) that names the file, so the person need not hunt for it. Observed live (October 27, 2026,
      // v0.3.1, macOS): a bare RUN_REPOSITORY_CHANGED:<id> as a 500, and five edited files found with `find -newer`.
      await expect(core.resume(started.runId)).rejects.toMatchObject({ statusCode: 409,
        message: `RUN_REPOSITORY_CHANGED:${started.runId}: the repository no longer holds the files the run read. Put them back as they were to resume it, or start a new run of the project as it is now. 1 file changed since the run read them (1 added): added changed.ts` });
    } finally { await rm(added); }
  });
  it("walks every node, publishes the artifacts the UI reads, and grounds each issue in evidence", async () => {
    const core = orchestrator();
    const { runId, state: runState } = await core.run(core.configurations.validate(config));
    expect(runState).toBe("COMPLETED");

    const kinds = (await core.artifacts(runId)).map(({ kind }) => kind);
    for (const kind of ["preflight", "source-findings", "issue-operations", "verification-results", "canonical-issues", "plan-ir", "critic-feedback"]) {
      expect(kinds).toContain(kind);
    }

    const summary = await core.summary(runId) as { auditorCount: number; sourceFindingCount: number; acceptedCount: number };
    expect(summary.auditorCount).toBe(3);
    expect(summary.sourceFindingCount).toBeGreaterThan(0);

    // Every canonical issue must trace back to a real source finding and cite a real
    // repository location: the evidence chain is the point, so no issue may exist without one.
    const issues = await read<{ issues: readonly { candidateId: string; sourceFindingIds: readonly string[] }[] }>(core, runId, "canonical-issues");
    const findings = await read<readonly { sourceFindingId: string; locations: readonly { path: string; startLine: number }[] }[]>(core, runId, "source-findings");
    const known = new Set(findings.map(({ sourceFindingId }) => sourceFindingId));
    expect(issues.issues.length).toBeGreaterThan(0);
    for (const issue of issues.issues) {
      expect(issue.sourceFindingIds.length).toBeGreaterThan(0);
      for (const id of issue.sourceFindingIds) expect(known).toContain(id);
    }
    for (const finding of findings) {
      expect(finding.locations.length).toBeGreaterThan(0);
      for (const { path, startLine } of finding.locations) {
        expect(Object.keys(REPOSITORY_FIXTURE)).toContain(path);
        expect(startLine).toBeGreaterThan(0);
      }
    }
  });

  it("fails the gate closed while coverage is degraded", async () => {
    const core = orchestrator();
    const { runId } = await core.run(core.configurations.validate(config));
    const gate = await core.gate(runId);
    expect(gate.gateStatus).toBe("failed");
    expect(gate.reasons).toContain("degraded_coverage");
  });

  it("replays the recorded events to a subscriber that arrives after the run finished", async () => {
    const core = orchestrator();
    const { runId } = await core.run(core.configurations.validate(config));
    const events = [];
    for await (const event of core.events(runId)) events.push(event);
    expect(events.filter(({ t }) => t === "node_completed").map((event) => (event as { nodeId: string }).nodeId))
      .toEqual(expect.arrayContaining(["preflight", "auditor-a", "auditor-b", "auditor-c", "consensus", "verification", "planner", "critic"]));
  });
});

describe("the CLI port", () => {
  it("turns a degraded-coverage run into a failed gate, never a silent pass", async () => {
    const core = orchestratorCore(orchestrator());
    const result = await core.audit({ preset: "audit-deep", target: { kind: "full" } });
    expect(result.disposition).toBe("failed");
    expect(result.reasons).toContain("degraded_coverage");
  });

  it("records that `audit --preset` ran scripted detectors and how to start a model audit", async () => {
    const result = await orchestratorCore(orchestrator()).audit({ preset: "audit-balanced", target: { kind: "full" } });
    expect(result.value).toMatchObject({ state: "COMPLETED", execution: { auditors: "scripted detectors", modelCalls: 0, preset: "audit-balanced", modelAudit: expect.stringContaining("arbitra run <config>") } });
  });

  it("reports an unparseable configuration as a failure rather than throwing", async () => {
    const core = orchestratorCore(orchestrator());
    const result = await core.validate(join(repository, "src/util.ts"));
    expect(result.disposition).toBe("failed");
    expect(result.reasons).toContain("invalid_configuration");
  });

  it("replays recorded discovery under new policy while preserving the source run", async () => {
    const runtime = orchestrator();
    const original = await runtime.run(runtime.configurations.validate(config));
    const before = await runtime.artifacts(original.runId);
    const result = await orchestratorCore(runtime).replay(original.runId, { consensusPolicy: "minimal", maximumRounds: 1, criticEnabled: false });
    expect(result.disposition).toBe("failed");
    const replayedId = (result.value as { runId: string }).runId;
    expect(replayedId).not.toBe(original.runId);
    expect(await runtime.artifacts(original.runId)).toEqual(before);
    const provenance = await read<{ sourceRunId: string; reusedArtifacts: readonly unknown[] }>(runtime, replayedId, "replay-source");
    expect(provenance).toMatchObject({ sourceRunId: original.runId });
    expect(provenance.reusedArtifacts).toHaveLength(3);
    expect((await runtime.diff(original.runId, replayedId)).addedIssueIds).toEqual([]);
    expect((await runtime.status(replayedId)).workflow?.nodes.some(({ id }) => id === "critic")).toBe(false);
  });

  it("adds and executes a critic when replay enables it on a balanced source", async () => {
    const runtime = orchestrator();
    const source = await runtime.run(runtime.configurations.validate({ ...config, workflow: { preset: "audit-balanced" } }));
    const replay = await runtime.replay(source.runId, { consensusPolicy: "risk_weighted", maximumRounds: 1, criticEnabled: true });
    expect(replay.state).toBe("COMPLETED");
    expect((await runtime.status(replay.runId)).workflow?.nodes.some(({ id }) => id === "critic")).toBe(true);
    expect((await runtime.artifacts(replay.runId)).some(({ kind }) => kind === "critic-feedback")).toBe(true);
  });
});

describe("the control-plane port", () => {
  it("refuses changed settings for the same files before creating a run", async () => {
    const core = controlPlaneCore(orchestrator());
    const saved = await core.configurations.save({ name: "checked", config }) as { id: string };
    const checked = await core.runs.preflight({ config });
    expect(checked).toMatchObject({ ready: true });
    const before = await core.runs.list();
    await core.configurations.update(saved.id, { name: "checked", config: { ...config, maxConsensusRounds: 1 } });
    const start = (checkedConfig: unknown) => core.runs.start({ configurationId: saved.id, checkedConfig });
    await expect(start(config)).rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining("CONFIGURATION_CHANGED") as unknown });
    await expect(start({ invalid: true })).rejects.toMatchObject({ statusCode: 400 });
    expect(await core.runs.list()).toEqual(before);
    await expect(start(Object.fromEntries(Object.entries({ ...config, maxConsensusRounds: 1 }).reverse()))).resolves.toMatchObject({ runId: expect.any(String) as unknown });
  });

  it("round-trips a configuration and starts a run from its id", async () => {
    const core = controlPlaneCore(orchestrator());
    const saved = await core.configurations.save({ name: "fixture", config }) as { id: string };
    expect((await core.configurations.list()).map(({ id }) => id)).toContain(saved.id);
    const started = await core.runs.start({ configurationId: saved.id }) as { runId: string };
    expect(started.runId).toMatch(/^run-/u);
  });

  it("uses the selected repository for estimates and runs, and persists it for resume", async () => {
    const alternate = mkdtempSync(join(tmpdir(), "arbitra-selected-"));
    try {
      const { writeFile } = await import("node:fs/promises");
      await writeFile(join(alternate, "only.ts"), "export const selected = true;\n", "utf8");
      const orchestrated = orchestrator();
      const core = controlPlaneCore(orchestrated);
      const saved = await core.configurations.save({ name: "selected", config }) as { id: string };
      await core.repositories.select({ path: alternate });
      const estimated = await core.runs.estimate({ configurationId: saved.id }) as { estimate: { files: number } };
      expect(estimated.estimate.files).toBe(1);
      const started = await core.runs.start({ configurationId: saved.id }) as { runId: string };
      const events = [];
      for await (const event of core.runs.events(started.runId)) events.push(event);
      expect(events.at(-1)).toMatchObject({ t: "run_transition", state: "COMPLETED" });
      const stored = await new RunStore(join(state, "runs"), started.runId).loadContext();
      // The runtime stores the canonical path (on macOS, /var is a symlink to /private/var).
      expect(stored.repository).toBe(realpathSync(alternate));
      expect(stored.maximumRounds).toBe(config.maxConsensusRounds);
    } finally { rmSync(alternate, { recursive: true, force: true }); }
  });

  it("lists each file the scope reads before its leave-outs, which are tests, and which the scope leaves out", async () => {
    const project = mkdtempSync(join(tmpdir(), "arbitra-listing-"));
    try {
      const { mkdir, writeFile } = await import("node:fs/promises");
      const files: Readonly<Record<string, string>> = { "server/app.ts": "a\nb\nc\n", "server/app.test.ts": "t\n", "tests/test_backup.py": "t\nt\n", "mobile/db.g.dart": "// GENERATED CODE - DO NOT MODIFY BY HAND\nx\n", "main.go": "package main\n" };
      for (const [path, content] of Object.entries(files)) { await mkdir(join(project, path, ".."), { recursive: true }); await writeFile(join(project, path), content, "utf8"); }
      const estimated = await orchestrator().estimate(orchestrator().configurations.validate({ ...config, scope: { kind: "repository", exclude: ["mobile/db.g.dart", "tests"] } }), project) as {
        estimate: { files: number; lines: number }; read: { complete: boolean; files: readonly { path: string; lines: number; test: boolean; leftOut: boolean }[] }; suggestedLeaveOut: readonly { path: string }[] };
      expect(estimated.estimate).toMatchObject({ files: 3, lines: 8 });
      expect(estimated.read).toEqual({ complete: true, files: [
        { path: "main.go", lines: 2, test: false, leftOut: false },
        { path: "mobile/db.g.dart", lines: 3, test: false, leftOut: true },
        { path: "server/app.test.ts", lines: 2, test: true, leftOut: false },
        { path: "server/app.ts", lines: 4, test: false, leftOut: false },
        { path: "tests/test_backup.py", lines: 3, test: true, leftOut: true },
      ] });
      // A generated file the scope already leaves out is still suggested, so the page can show it ticked.
      expect(estimated.suggestedLeaveOut.map(({ path }) => path)).toEqual(["mobile/db.g.dart"]);
    } finally { rmSync(project, { recursive: true, force: true }); }
  });

  it("names the project's instructions for coding agents whether or not the scope sends them, and leaves them out of what it counts", async () => {
    const project = mkdtempSync(join(tmpdir(), "arbitra-instructions-"));
    try {
      const { writeFile } = await import("node:fs/promises");
      await writeFile(join(project, "main.go"), "package main\n", "utf8");
      await writeFile(join(project, "claude.md"), "Only operators delete rooms.\n", "utf8");
      const estimate = async (sent: boolean) => await orchestrator().estimate(orchestrator().configurations.validate({ ...config, scope: { kind: "repository", ...(sent ? { agentInstructions: true } : {}) } }), project) as { estimate: { files: number }; agentInstructions: unknown };
      expect(await estimate(false)).toMatchObject({ estimate: { files: 1 }, agentInstructions: { sent: false, paths: ["claude.md"] } });
      expect(await estimate(true)).toMatchObject({ estimate: { files: 1 }, agentInstructions: { sent: true, paths: ["claude.md"] } });
    } finally { rmSync(project, { recursive: true, force: true }); }
  });

  it("counts what New run counts and what the run's preflight reads with one leave-out rule, however a leave-out is written", async () => {
    // Observed live (November 11, 2026): New run said 567 files where the run's preflight read 562. The web app and the
    // snapshot each read a leave-out by a rule of its own, and those differed on each of these spellings.
    const project = mkdtempSync(join(tmpdir(), "arbitra-leave-outs-"));
    try {
      const { mkdir, writeFile } = await import("node:fs/promises");
      const files: Readonly<Record<string, string>> = { "src/main.ts": "a\n", "src/generated/api.ts": "g\ng\n", "lib/own.js": "o\n", "lib/vendor/v.js": "v\n", "scripts/build.sh": "s\n",
        "tools/run.sh": "t\n", "docs/site.html": "d\n", "app/cache/c.js": "c\n", "app/main.ts": "m\n" };
      for (const [path, content] of Object.entries(files)) { await mkdir(join(project, path, ".."), { recursive: true }); await writeFile(join(project, path), content, "utf8"); }
      const exclude = ["src//generated", "./lib/./vendor", "tools/../scripts", " docs ", "app\\cache"];
      const core = orchestrator();
      const scoped = core.configurations.validate({ ...config, workflow: { preset: "diff-fast" }, maxConsensusRounds: 0, consensusPolicy: "minimal", scope: { kind: "repository", exclude } });
      const estimated = await core.estimate(scoped, project) as { estimate: { files: number; lines: number }; read: { files: readonly { path: string; lines: number }[] } };
      // New run's count: the list before the leave-outs, less what they cover (apps/web/src/pages/new-run/reading.ts).
      const counted = estimated.read.files.filter(({ path }) => !leftOut(exclude, path));
      expect(counted.map(({ path }) => path)).toEqual(["app/main.ts", "lib/own.js", "src/main.ts", "tools/run.sh"]);
      const newRun = { files: counted.length, lines: counted.reduce((total, { lines }) => total + lines, 0) };
      expect(newRun).toEqual({ files: estimated.estimate.files, lines: estimated.estimate.lines });
      const started = await core.start(scoped, project);
      await core.wait(started.runId);
      const preflight = await read<{ fileCount: number; lineCount: number }>(core, started.runId, "preflight");
      expect({ files: preflight.fileCount, lines: preflight.lineCount }).toEqual(newRun);
      // A leave-out that names nothing inside the project is refused, where one side used to read it and the other not.
      for (const outside of [join(project, "docs"), "../docs"]) {
        await expect(core.estimate(core.configurations.validate({ ...config, scope: { kind: "repository", exclude: [outside] } }), project)).rejects.toThrow(`SCOPE_EXCLUSION_NOT_IN_REPOSITORY:${outside}`);
      }
    } finally { rmSync(project, { recursive: true, force: true }); }
  });

  it("does not call a configuration ready to start when its snapshot would be refused", async () => {
    // Observed (inventory, October 25, 2026): "ready to start" above "estimate unavailable · REPOSITORY_FILE_LIMIT_EXCEEDED:1000".
    const core = controlPlaneCore(orchestrator());
    const checked = await core.runs.preflight({ config: { ...config, scope: { kind: "repository", exclude: ["."] } }, repository }) as { valid: boolean; ready: boolean; estimate: unknown; estimateError: string | null };
    expect(checked).toMatchObject({ valid: true, ready: false, estimate: null, estimateError: "SCOPE_EXCLUSION_COVERS_REPOSITORY" });
    expect(await core.runs.preflight({ config, repository })).toMatchObject({ valid: true, ready: true, estimateError: null });
  });

  it("counts the files of each folder of a project over the file limit, so the check can say which to leave out", async () => {
    const project = mkdtempSync(join(tmpdir(), "arbitra-over-limit-"));
    try {
      const { mkdir, writeFile } = await import("node:fs/promises");
      for (const [folder, count] of [["app", 700], ["vendor", 301]] as const) {
        await mkdir(join(project, folder), { recursive: true });
        await Promise.all(Array.from({ length: count }, (_, index) => writeFile(join(project, folder, `f${index}.ts`), "export {};\n", "utf8")));
      }
      await writeFile(join(project, "main.ts"), "export {};\n", "utf8");
      const core = controlPlaneCore(orchestrator());
      expect(await core.runs.preflight({ config, repository: project })).toMatchObject({ valid: true, ready: false, estimate: null, estimateError: "REPOSITORY_FILE_LIMIT_EXCEEDED:1000",
        folders: { complete: true, folders: [{ path: "app", files: 700 }, { path: "vendor", files: 301 }, { path: "", files: 1 }] } });
      // Leaving a folder out makes it fit, and the check is ready.
      expect(await core.runs.preflight({ config: { ...config, scope: { kind: "repository", exclude: ["vendor"] } }, repository: project })).toMatchObject({ ready: true, estimateError: null });
    } finally { rmSync(project, { recursive: true, force: true }); }
  });

  it("starts no run that would read other files than the check showed, and none whose files Git cannot list", async () => {
    const project = mkdtempSync(join(tmpdir(), "arbitra-selection-"));
    try {
      const { mkdir, writeFile } = await import("node:fs/promises");
      await writeFile(join(project, "main.ts"), "export {};\n", "utf8");
      await writeFile(join(project, "AGENTS.md"), "Use pnpm.\n", "utf8");
      const core = controlPlaneCore(orchestrator());
      const scoped = { ...config, scope: { kind: "repository", agentInstructions: true } };
      const checked = await core.runs.preflight({ config: scoped, repository: project }) as { estimate: { listing: string; read: { files: { path: string }[] }; agentInstructions: { paths: string[] } } };
      expect(checked.estimate.listing).toBe("none");
      const selection = { files: checked.estimate.read.files.map(({ path }) => path), instructions: checked.estimate.agentInstructions.paths };
      expect(selection).toEqual({ files: ["main.ts"], instructions: ["AGENTS.md"] });
      const saved = await core.configurations.save({ name: "selection", config: scoped }) as { id: string };
      const before = await core.runs.list();
      await writeFile(join(project, "scratch.ts"), "export const private_ = 1;\n", "utf8");
      await mkdir(join(project, "docs")); await writeFile(join(project, "docs", "CLAUDE.md"), "Notes.\n", "utf8");
      const start = (body: object) => core.runs.start({ configurationId: saved.id, repository: project, ...body });
      await expect(start({ selection })).rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/^SCOPE_SELECTION_CHANGED: .*added scratch\.ts, added docs\/CLAUDE\.md\./u) as unknown });
      expect(await core.runs.list()).toEqual(before);
      rmSync(join(project, "scratch.ts")); rmSync(join(project, "docs"), { recursive: true });
      // The same files with another text are the selection the check showed.
      await writeFile(join(project, "main.ts"), "export const edited = true;\n", "utf8");
      const started = await start({ selection }) as { runId: string };
      expect(started.runId).toMatch(/^run-/u);
      // A `.git` Git cannot read: which files it ignores is unknown, so nothing is read and no run exists.
      await mkdir(join(project, ".git"));
      const listed = (await core.runs.list() as readonly unknown[]).length;
      expect(await core.runs.preflight({ config: scoped, repository: project })).toMatchObject({ ready: false, estimate: null, estimateError: expect.stringMatching(/^REPOSITORY_GIT_LISTING_FAILED:\.: /u) as unknown });
      await expect(start({})).rejects.toThrow("REPOSITORY_GIT_LISTING_FAILED");
      expect(await core.runs.list()).toHaveLength(listed);
      expect(await core.runs.preflight({ config: { ...scoped, scope: { ...scoped.scope, plainFolder: true } }, repository: project })).toMatchObject({ ready: true, estimate: { listing: "off" } });
    } finally { rmSync(project, { recursive: true, force: true }); }
  });

  it("reads a stopped run's files again by the rules it was saved with, so a diff run of the build before still matches", async () => {
    const project = mkdtempSync(join(tmpdir(), "arbitra-diff-rules-"));
    try {
      const { mkdir, readFile, writeFile } = await import("node:fs/promises");
      const { execFileSync } = await import("node:child_process");
      const git = (...args: string[]) => execFileSync("git", ["-C", project, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false", ...args]);
      git("init", "-q"); await writeFile(join(project, "first.txt"), "x\n", "utf8"); git("add", "first.txt"); git("commit", "-q", "-m", "first");
      for (const path of ["main.ts", ".storybook/preview.ts", "tools/build/pack.ts"]) { await mkdir(join(project, path, ".."), { recursive: true }); await writeFile(join(project, path), "export {};\n", "utf8"); }
      const scope = { kind: "diff", diffMode: "working_tree" } as const;
      const runner = orchestrator();
      const core = controlPlaneCore(runner);
      const saved = await core.configurations.save({ name: "diff", config: { ...config, scope } }) as { id: string };
      const { runId } = await core.runs.start({ configurationId: saved.id, repository: project }) as { runId: string };
      await runner.wait(runId);
      expect(await runner.repositoryMatches(runId)).toBe(true);
      // As the build before saved it: no rules recorded, and the digest of the files its rules read.
      const path = join(runner.stateDirectory, "runs", runId, "context.json");
      const { snapshotRules, ...context } = JSON.parse(await readFile(path, "utf8")) as { snapshotRules?: number; repositoryDigest: string };
      expect(snapshotRules).toBe(2);
      const before = await snapshotRepository(project, 100, { scope, rules: 1 });
      expect(before.files.map(({ path: file }) => file)).toEqual([".storybook/preview.ts", "main.ts", "tools/build/pack.ts"]);
      await writeFile(path, JSON.stringify({ ...context, repositoryDigest: createHash("sha256").update(JSON.stringify(before.files)).digest("hex") }), "utf8");
      expect(await runner.repositoryMatches(runId)).toBe(true);
    } finally { rmSync(project, { recursive: true, force: true }); }
  });

  it("rejects cancellation of an unknown run instead of fabricating success", async () => {
    await expect(orchestrator().cancel("run-absent")).rejects.toThrow("RUN_ABSENT:run-absent");
  });

  it("reports evaluation metrics as unavailable rather than as zero", async () => {
    const core = controlPlaneCore(orchestrator());
    const saved = await core.configurations.save({ name: "metrics", config }) as { id: string };
    const started = await core.runs.start({ configurationId: saved.id }) as { runId: string };
    const metrics = await core.evaluation.metrics(started.runId) as { rows: readonly unknown[]; cacheHitRate: number | null; independence: { applicable: boolean } };
    expect(metrics.rows).toHaveLength(0);
    expect(metrics.cacheHitRate).toBeNull();
    expect(metrics.independence.applicable).toBe(false);
  });

  it("rejects a comparison side that names no protocol identity", async () => {
    const core = controlPlaneCore(orchestrator());
    await expect(core.evaluation.compare({ a: {}, b: { protocolIdentity: "p" } })).rejects.toThrow("COMPARISON_SIDE_REQUIRES_PROTOCOL_IDENTITY");
  });
});

/** Read one published artifact back by kind, the way the UI addresses them. */
async function read<T>(core: Orchestrator, runId: string, kind: string): Promise<T> {
  const descriptor = (await core.artifacts(runId)).find((item) => item.kind === kind);
  if (descriptor === undefined) throw new Error(`ARTIFACT_ABSENT:${kind}`);
  const resource = await core.artifact(runId, descriptor.artifactId) as { content: string };
  return JSON.parse(resource.content) as T;
}
