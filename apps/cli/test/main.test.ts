import { describe, expect, it } from "vitest";
import { IMPLEMENTED_COMMANDS } from "../src/command-registry.js";
import type { CoreCommandResult, OrchestratorCore } from "../src/core.js";
import { runCli } from "../src/main.js";
import { isCliJsonOutput } from "../src/output/json.js";

class FakeWorkflowCore implements OrchestratorCore {
  readonly calls: string[] = [];
  providerCalls = 0;

  async validate(configPath: string): Promise<CoreCommandResult> {
    this.calls.push(`validate:${configPath}`);
    return { disposition: "passed", value: { valid: true, configPath } };
  }

  async run(configPath: string): Promise<CoreCommandResult> {
    this.calls.push(`run:${configPath}`);
    return { disposition: "passed", value: { runId: "fake-run", state: "COMPLETED" } };
  }

  async audit(request: Parameters<OrchestratorCore["audit"]>[0]): Promise<CoreCommandResult> {
    this.calls.push(`audit:${JSON.stringify(request)}`);
    return { disposition: "passed", value: { graph: { id: "canonical-audit", version: 1 }, request, canonicalIssues: [] } };
  }

  async estimate(configPath: string): Promise<CoreCommandResult> {
    this.calls.push(`estimate:${configPath}`);
    return { disposition: "passed", value: {
      fanOut: [{ stage: "discovery", providerId: "fixture", calls: 3 }],
      tokens: { minimum: 3_000, maximum: 6_000 },
      cost: { minimum: 0.03, maximum: 0.06, currency: "USD" },
      uncertainty: ["token_range:discovery"],
      budgetVerdict: "within_budget",
    } };
  }

  async status(runId: string): Promise<CoreCommandResult> {
    this.calls.push(`status:${runId}`);
    return { disposition: "passed", value: { runId, state: "COMPLETED" } };
  }

  async resume(runId: string): Promise<CoreCommandResult> {
    this.calls.push(`resume:${runId}`);
    return { disposition: "passed", value: { runId, state: "COMPLETED", resumed: true } };
  }

  async replay(runId: string, overrides: Parameters<OrchestratorCore["replay"]>[1]): Promise<CoreCommandResult> {
    this.calls.push(`replay:${runId}:${JSON.stringify(overrides)}`);
    return { disposition: "passed", value: { runId: `${runId}-replay`, sourceRunId: runId, overrides } };
  }

  async replayRequest(runId: string, requestPath: string): Promise<CoreCommandResult> {
    this.calls.push(`replayRequest:${runId}:${requestPath}`);
    return { disposition: "passed", value: { runId: `${runId}-replay`, sourceRunId: runId } };
  }

  async diff(runA: string, runB: string): Promise<CoreCommandResult> {
    this.calls.push(`diff:${runA}:${runB}`);
    return { disposition: "passed", value: { runA, runB, addedIssueIds: [], removedIssueIds: [] } };
  }

  async trace(runId: string): Promise<CoreCommandResult> {
    this.calls.push(`trace:${runId}`);
    return { disposition: "passed", value: { runId, activities: [] } };
  }

  async exportRun(runId: string, format: "json"): Promise<CoreCommandResult> {
    this.calls.push(`export:${runId}:${format}`);
    return { disposition: "passed", value: { runId, format, redactionCount: 1, issues: [] } };
  }

  async report(runId: string): Promise<CoreCommandResult> {
    this.calls.push(`report:${runId}`);
    return { disposition: "passed", value: { runId, rows: [], denominator: { activityCount: 0, auditorCount: 0, groundTruthAvailable: false } } };
  }
}

function captureIo(): { io: { writeStdout(text: string): void; writeStderr(text: string): void }; stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    io: { writeStdout: (text) => stdout.push(text), writeStderr: (text) => stderr.push(text) },
    stdout,
    stderr,
  };
}

describe("CLI commands", () => {
  it("exposes the complete public command registry with estimate implemented", () => {
    expect([...IMPLEMENTED_COMMANDS].sort()).toEqual(
      ["validate", "estimate", "run", "audit", "resume", "status", "replay", "diff", "trace", "export", "report", "requirements", "approve-requirements", "revise-requirements", "apply-requirements-revision", "respond-checkpoint", "batches", "resolve-batch", "workflow", "incremental", "start-incremental", "apply-changes"].sort(),
    );
    expect(IMPLEMENTED_COMMANDS).toContain("estimate");
    expect(IMPLEMENTED_COMMANDS).toContain("audit");
  });

  it("dispatches versioned requirements operations and rejects incomplete approvals", async () => {
    const calls: unknown[] = [];
    const core = Object.assign(new FakeWorkflowCore(), {
      async requirements(runId: string) { calls.push([runId]); return { disposition: "passed" as const, value: {} }; },
      async approveRequirements(runId: string, artifactId: string, ids: readonly string[]) { calls.push([runId, artifactId, ids]); return { disposition: "passed" as const, value: {} }; },
      async reviseRequirements(runId: string, artifactId: string, path: string) { calls.push([runId, artifactId, path]); return { disposition: "passed" as const, value: {} }; },
      async applyRequirementsRevision(runId: string, artifactId: string) { calls.push([runId, artifactId]); return { disposition: "passed" as const, value: {} }; },
    });
    const io = captureIo().io;
    expect((await runCli(["requirements", "run-1"], core, io)).exit).toBe(0);
    expect((await runCli(["approve-requirements", "run-1", "version-1", "migration"], core, io)).exit).toBe(0);
    expect((await runCli(["revise-requirements", "run-1", "version-2", "draft.json"], core, io)).exit).toBe(0);
    expect((await runCli(["apply-requirements-revision", "run-1", "proposal-1"], core, io)).exit).toBe(0);
    expect((await runCli(["approve-requirements", "run-1", "version-1"], core, io)).exit).not.toBe(0);
    expect(calls).toEqual([["run-1"], ["run-1", "version-1", ["migration"]], ["run-1", "version-2", "draft.json"], ["run-1", "proposal-1"]]);
  });

  it.each([
    ["validate", "workflow.json"],
    ["estimate", "workflow.json"],
    ["run", "workflow.json"],
    ["status", "fake-run"],
    ["resume", "fake-run"],
  ] as const)("executes %s through the core and emits stable JSON", async (command, subject) => {
    const core = new FakeWorkflowCore();
    const capture = captureIo();
    const execution = await runCli([command, subject, "--json"], core, capture.io);
    expect(execution.exit).toBe(0);
    expect(core.calls).toEqual([`${command}:${subject}`]);
    expect(capture.stderr).toEqual([]);
    const payload: unknown = JSON.parse(capture.stdout.join(""));
    expect(isCliJsonOutput(payload)).toBe(true);
    expect(payload).toEqual(execution.output);
    if (command === "estimate") expect(core.providerCalls).toBe(0);
  });

  it("fails closed when the core cannot establish a trustworthy result", async () => {
    const core = new FakeWorkflowCore();
    core.run = async () => ({ disposition: "unknown", value: { state: "PARTIAL" } });
    const capture = captureIo();
    const execution = await runCli(["run", "workflow.json", "--json"], core, capture.io);
    expect(execution.exit).toBe(2);
    expect(execution.output.policy.reasons).toEqual(["trustworthy_result_not_established"]);
    expect(isCliJsonOutput(JSON.parse(capture.stdout.join("")) as unknown)).toBe(true);
    expect(capture.stderr).toEqual([]);
  });

  it("renders estimate economics in human form without dispatching a provider", async () => {
    const core = new FakeWorkflowCore();
    const capture = captureIo();
    const execution = await runCli(["estimate", "workflow.json"], core, capture.io);
    expect(execution.exit).toBe(0);
    expect(core.providerCalls).toBe(0);
    expect(capture.stderr).toEqual([]);
    expect(capture.stdout.join("")).toContain([
      "estimate: passed",
      "budget: within_budget",
      "fan-out:",
      "  - discovery / fixture: 3 calls",
      "tokens: 3,000-6,000",
      "cost: USD 0.030000-USD 0.060000",
      "uncertainty: token_range:discovery",
    ].join("\n"));
  });

  it("renders preflight diagnostics with their scope, path and remedy", async () => {
    const core = new FakeWorkflowCore();
    core.validate = async () => ({ disposition: "passed", reasons: [], value: { valid: true, ready: false, mode: "testing", preset: "testing-execute", modelBacked: true, diagnostics: [
      { code: "PROVIDER_CREDENTIAL_MISSING:openai", severity: "error", scope: "environment", path: "workflow.modelExecution.endpoints.0.apiKeyEnvVar", message: "Environment variable ARBITRA_OPENAI_API_KEY is not set." },
    ] } });
    const capture = captureIo();
    const execution = await runCli(["validate", "execute.json"], core, capture.io);
    expect(execution.exit).toBe(0);
    expect(capture.stdout.join("")).toContain([
      "validate: passed (reasons: none)",
      "configuration: valid; environment: not ready",
      "models: configured; mode: testing; preset: testing-execute",
      "diagnostics: 1",
      "  - [error environment] PROVIDER_CREDENTIAL_MISSING:openai at workflow.modelExecution.endpoints.0.apiKeyEnvVar: Environment variable ARBITRA_OPENAI_API_KEY is not set.",
    ].join("\n"));
    core.run = async () => ({ disposition: "system_failure", reasons: ["preflight_failed", "RUNTIME_NATIVE_HARNESS_NOT_AVAILABLE"], value: { diagnostics: [
      { code: "RUNTIME_NATIVE_HARNESS_NOT_AVAILABLE", severity: "error", scope: "configuration", path: "harness.mode", message: "Set harness.mode to \"canonical\"." },
    ] } });
    const failed = captureIo();
    expect((await runCli(["run", "native.json"], core, failed.io)).exit).toBe(2);
    expect(failed.stderr.join("")).toContain("  - [error configuration] RUNTIME_NATIVE_HARNESS_NOT_AVAILABLE at harness.mode: Set harness.mode to \"canonical\".");
  });

  it("renders security consensus sections in human and machine output", async () => {
    const core = new FakeWorkflowCore();
    core.run = async () => ({ disposition: "passed", value: {
      suppressionCandidates: [{
        path: "src/auth.ts",
        readBy: ["auditor-a"],
        findingsCiting: [],
        note: "This is not proof of a defect or an attack; it is an unresolved audit uncertainty.",
      }],
      securityCoverage: { degraded: true, reason: "overlap_budget_exceeded" },
      unexaminedSurfaces: [{ surfaceId: "billing", paths: ["src/billing.ts"], weight: "critical" }],
    } });

    const human = captureIo();
    const execution = await runCli(["run", "workflow.json"], core, human.io);
    expect(execution.exit).toBe(0);
    expect(human.stdout.join("")).toContain([
      "security coverage: degraded (overlap_budget_exceeded)",
      "suppression candidates: 1",
      "  - src/auth.ts; read by: auditor-a; findings citing: none",
      "    This is not proof of a defect or an attack; it is an unresolved audit uncertainty.",
      "unexamined surfaces: 1",
      "  - [critical] billing: src/billing.ts",
    ].join("\n"));

    const machine = captureIo();
    await runCli(["run", "workflow.json", "--json"], core, machine.io);
    const payload = JSON.parse(machine.stdout.join("")) as { result: Record<string, unknown> };
    expect(Object.keys(payload.result).sort()).toEqual([
      "securityCoverage", "suppressionCandidates", "unexaminedSurfaces",
    ]);
  });

  it.each([
    [["--full"], { kind: "full" }],
    [["--module", "auth"], { kind: "module", moduleId: "auth" }],
    [["--preset", "diff-fast", "--staged"], { kind: "diff", target: "staged" }],
    [["--preset", "diff-fast", "--working-tree"], { kind: "diff", target: "working_tree" }],
    [["--preset", "diff-review", "--base", "origin/trunk", "--head", "HEAD"], { kind: "diff", target: "range", base: "origin/trunk", head: "HEAD" }],
    [["--preset", "diff-review", "--range", "release...topic"], { kind: "diff", target: "range", range: "release...topic" }],
  ] as const)("executes an Audit target through the canonical graph: %j", async (args, target) => {
    const core = new FakeWorkflowCore(); const capture = captureIo();
    const execution = await runCli(["audit", ...args, "--json"], core, capture.io);
    expect(execution.exit).toBe(0);
    expect(execution.output.result).toMatchObject({ graph: { id: "canonical-audit", version: 1 }, request: { target } });
    expect(isCliJsonOutput(JSON.parse(capture.stdout.join("")) as unknown)).toBe(true);
  });

  it("says what `audit --preset` runs and how to start a model audit, in its usage and beside its result", async () => {
    // `audit --preset` configures no models, so a person who read its "audit: failed (reasons: degraded_coverage)" took it for a model audit.
    const core = new FakeWorkflowCore();
    const help = captureIo(); const asked = await runCli(["audit", "--help"], core, help.io);
    expect(asked.exit).toBe(0);
    expect(core.calls).toEqual([]);
    expect(help.stdout.join("")).toContain("usage: arbitra audit [--preset audit-two-finders|audit-three-finders|diff-fast|diff-review]");
    expect(help.stdout.join("")).toContain("audit-balanced and audit-deep, the earlier names of the two- and three-finder presets, still work");
    expect(help.stdout.join("")).toContain("scripted detectors: no model is configured and none is called");
    expect(help.stdout.join("")).toContain("arbitra run <config>");
    const missing = captureIo(); const refused = await runCli(["audit", "--preset", "audit-deep"], core, missing.io);
    expect(refused.exit).toBe(2);
    expect(missing.stderr.join("")).toContain("audit: system_failure (reasons: missing_audit_target)\nusage: arbitra audit");
    const result = captureIo();
    core.audit = async () => ({ disposition: "failed", reasons: ["degraded_coverage"], value: { runId: "run-1", state: "COMPLETED", execution: { auditors: "scripted detectors", modelCalls: 0, modelAudit: "arbitra run <config> with models set in workflow.modelExecution" } } });
    await runCli(["audit", "--preset", "audit-deep", "--full"], core, result.io);
    expect(result.stderr.join("")).toBe("audit: failed (reasons: degraded_coverage)\nran: scripted detectors, no model call. For a model audit: arbitra run <config> with models set in workflow.modelExecution\n");
  });

  it("returns exit 1 and valid JSON for a diff-review unresolved high issue", async () => {
    const core = new FakeWorkflowCore();
    core.audit = async (request) => ({ disposition: "failed", reasons: ["unresolved_high_issue"], value: { graph: { id: "canonical-audit", version: 1 }, request, canonicalIssues: [{ candidateId: "C-1", severity: "high", disposition: "needs_verification" }], suppressionCandidates: [], securityCoverage: { degraded: false, reason: null }, unexaminedSurfaces: [] } });
    const capture = captureIo(); const execution = await runCli(["audit", "--preset", "diff-review", "--base", "origin/trunk", "--head", "HEAD", "--json"], core, capture.io);
    expect(execution.exit).toBe(1);
    expect(execution.output.policy).toMatchObject({ gateStatus: "failed", reasons: ["unresolved_high_issue"] });
    expect(isCliJsonOutput(JSON.parse(capture.stdout.join("")) as unknown)).toBe(true);
  });

  it("preserves prominent fork warnings and suppression candidates in human and JSON output", async () => {
    const core = new FakeWorkflowCore();
    const value = { warnings: [{ prominence: "prominent", code: "UNTRUSTED_FORK_OR_CROSS_REMOTE_DIFF" }], suppressionCandidates: [{ path: "src/auth.ts", readBy: ["auditor-a"], findingsCiting: [], note: "This is not proof of a defect or an attack; it is an unresolved audit uncertainty." }], securityCoverage: { degraded: false, reason: null }, unexaminedSurfaces: [] };
    core.audit = async () => ({ disposition: "passed", value });
    const machine = captureIo(); const execution = await runCli(["audit", "--preset", "diff-review", "--range", "origin/trunk...fork/topic", "--json"], core, machine.io);
    expect(execution.output.result).toEqual(value);
    expect(JSON.parse(machine.stdout.join(""))).toMatchObject({ result: { warnings: [{ prominence: "prominent" }], suppressionCandidates: [{ path: "src/auth.ts" }] } });
    const human = captureIo(); await runCli(["audit", "--preset", "diff-review", "--range", "origin/trunk...fork/topic"], core, human.io);
    expect(human.stdout.join("")).toContain("suppression candidates: 1");
  });

  it.each([
    ["replay", ["run-a", "--consensus-policy", "full", "--max-rounds", "2", "--no-critic"], "replay:run-a:{\"consensusPolicy\":\"full\",\"maximumRounds\":2,\"criticEnabled\":false}"],
    // Without a critic flag the replay keeps its source run's critic (the switch is off by default since October 25).
    ["replay", ["run-a"], "replay:run-a:{\"consensusPolicy\":\"risk_weighted\",\"maximumRounds\":3}"],
    ["replay", ["run-a", "--critic"], "replay:run-a:{\"consensusPolicy\":\"risk_weighted\",\"maximumRounds\":3,\"criticEnabled\":true}"],
    ["replay", ["run-a", "--request", "replay.json"], "replayRequest:run-a:replay.json"],
    ["diff", ["run-a", "run-b"], "diff:run-a:run-b"],
    ["trace", ["run-a"], "trace:run-a"],
    ["export", ["run-a", "--format", "json"], "export:run-a:json"],
  ] as const)("executes %s through the core with the stable JSON envelope", async (command, args, expectedCall) => {
    const core = new FakeWorkflowCore();
    const capture = captureIo();
    const execution = await runCli([command, ...args, "--json"], core, capture.io);
    expect(execution.exit).toBe(0);
    expect(core.calls).toEqual([expectedCall]);
    expect(isCliJsonOutput(JSON.parse(capture.stdout.join("")) as unknown)).toBe(true);
    expect(capture.stderr).toEqual([]);
  });

  it.each([
    [["replay"], "missing_argument:replay"],
    [["replay", "run-a", "--consensus-policy", "unknown"], "invalid_consensus_policy"],
    [["replay", "run-a", "--max-rounds", "4"], "invalid_max_rounds"],
    [["replay", "run-a", "--max-rounds"], "missing_value:--max-rounds"],
    [["replay", "run-a", "--unknown", "value"], "invalid_arguments:replay"],
    [["replay", "run-a", "--request"], "missing_value:--request"],
    [["replay", "run-a", "--request", "replay.json", "--no-critic"], "invalid_arguments:replay"],
    [["replay", "run-a", "--critic", "--no-critic"], "invalid_arguments:replay"],
    [["diff", "run-a"], "invalid_arguments:diff"],
    [["trace", "run-a", "extra"], "invalid_arguments:trace"],
    [["export", "run-a", "--format", "html"], "invalid_export_format"],
    [["export", "run-a", "extra"], "invalid_arguments:export"],
  ] as const)("fails closed for invalid command arguments: %j", async (args, reason) => {
    const capture = captureIo();
    const execution = await runCli([...args, "--json"], new FakeWorkflowCore(), capture.io);
    expect(execution.exit).toBe(2);
    expect(execution.output.policy.reasons).toEqual([reason]);
  });

  it("converts core exceptions to a system failure", async () => {
    const core = new FakeWorkflowCore();
    core.status = async () => { throw new Error("journal unavailable"); };
    const capture = captureIo();
    const execution = await runCli(["status", "fake-run"], core, capture.io);
    expect(execution.exit).toBe(2);
    expect(execution.output.result).toEqual({ message: "journal unavailable" });
  });

  it("requests an incremental Audit only explicitly and reports it", async () => {
    const runs: unknown[] = [];
    const core = Object.assign(new FakeWorkflowCore(), {
      async run(configPath: string, options?: unknown) { runs.push([configPath, options]); return { disposition: "passed" as const, value: { runId: "run-2", state: "COMPLETED" } }; },
      async incremental(runId: string) { runs.push(["incremental", runId]); return { disposition: "passed" as const, value: { baseRunId: "run-1" } }; },
    });
    const io = captureIo().io;
    expect((await runCli(["run", "audit.json"], core, io)).exit).toBe(0);
    expect((await runCli(["run", "audit.json", "--incremental", "run-1"], core, io)).exit).toBe(0);
    expect((await runCli(["incremental", "run-2"], core, io)).exit).toBe(0);
    expect(runs).toEqual([["audit.json", undefined], ["audit.json", { incremental: { baseRunId: "run-1" } }], ["incremental", "run-2"]]);
    expect((await runCli(["run", "audit.json", "--incremental"], core, io)).output.policy.reasons).toEqual(["invalid_arguments:run"]);
    expect((await runCli(["run", "audit.json", "--base", "run-1"], core, io)).output.policy.reasons).toEqual(["invalid_arguments:run"]);
    expect((await runCli(["run", "--incremental", "run-1"], core, io)).output.policy.reasons).toEqual(["missing_argument:run"]);
    expect(runs).toHaveLength(3);
  });

  it("starts a new audit from a run with the run's own settings, needing no configuration file", async () => {
    const bases: string[] = [];
    const core = Object.assign(new FakeWorkflowCore(), {
      async startIncremental(baseRunId: string) { bases.push(baseRunId); return { disposition: "passed" as const, value: { runId: "run-2", state: "COMPLETED" } }; },
    });
    const io = captureIo().io;
    const started = await runCli(["start-incremental", "run-1", "--json"], core, io);
    expect(started.exit).toBe(0);
    expect(started.output).toMatchObject({ command: "start-incremental", result: { runId: "run-2", state: "COMPLETED" } });
    expect(bases).toEqual(["run-1"]);
    expect((await runCli(["start-incremental"], core, io)).output.policy.reasons).toEqual(["missing_argument:start-incremental"]);
    expect((await runCli(["start-incremental", "run-1", "audit.json"], core, io)).output.result).toEqual({ message: "USAGE: start-incremental <base-run-id>" });
    // A core without the operation refuses rather than starting something else.
    expect((await runCli(["start-incremental", "run-1"], new FakeWorkflowCore(), io)).exit).toBe(2);
    expect(bases).toHaveLength(1);
  });

  it("applies a verified change set only to an explicitly named checkout and fails on stale destinations", async () => {
    const calls: unknown[] = [];
    const core = Object.assign(new FakeWorkflowCore(), {
      async applyChanges(runId: string, target: string) {
        calls.push([runId, target]);
        return target === "stale" ? { disposition: "failed" as const, reasons: ["stale_destination"], value: { stale: ["tests/a.test.ts"] } } : { disposition: "passed" as const, value: { applied: [{ path: "tests/a.test.ts" }] } };
      },
    });
    const io = captureIo().io;
    expect((await runCli(["apply-changes", "run-1", "checkout"], core, io)).exit).toBe(0);
    expect((await runCli(["apply-changes", "run-1", "stale"], core, io)).exit).toBe(1);
    expect((await runCli(["apply-changes", "run-1"], core, io)).exit).toBe(2);
    for (const target of ["", "  ", "\t"]) {
      const refused = await runCli(["apply-changes", "run-1", target], core, io);
      expect(refused.exit).toBe(2);
      expect(refused.output.result).toEqual({ message: "USAGE: apply-changes <run-id> <target-directory>" });
    }
    for (const target of [".", " padded "]) expect((await runCli(["apply-changes", "run-1", target], core, io)).exit).toBe(0);
    expect(calls).toEqual([["run-1", "checkout"], ["run-1", "stale"], ["run-1", "."], ["run-1", " padded "]]);
  });
});

it.each([
  ["workflow", "bad", "USAGE: workflow list"],
  ["audit", "--module", "missing_value:--module"],
  ["batches", "", "USAGE: batches"],
  ["status", "run-1", "journal unavailable"],
  ["validate", "broken.json", "Invalid JSON"],
] as const)("prints the %s failure message on stderr and preserves JSON", async (command, argument, message) => {
  const core = new FakeWorkflowCore();
  core.status = async () => { throw new Error("journal unavailable"); };
  core.validate = async () => ({ disposition: "failed", reasons: ["invalid_configuration"], value: { valid: false, message: "Invalid JSON" } });
  const argv = argument ? [command, argument] : [command];
  const human = captureIo();
  const json = captureIo();
  const failure = await runCli(argv, core, human.io);
  const machine = await runCli([...argv, "--json"], core, json.io);
  const [exit, gateStatus, reason] = command === "validate" ? [1, "failed", "invalid_configuration"] : [2, "system_failure", "core_command_failed"];
  expect(machine).toEqual(failure);
  expect(JSON.parse(json.stdout.join(""))).toEqual({ schemaVersion: 1, command, ok: false, policy: { exit, gateStatus, reasons: [reason] },
    result: { ...(command === "validate" ? { valid: false } : {}), message: expect.stringContaining(message) } });
  expect(json.stderr).toEqual([]);
  expect(human.stdout).toEqual([]);
  expect(human.stderr.join("")).toContain(`${command}: ${gateStatus} (reasons: ${reason})\n${message}`);
});
