import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HarnessEvent, HarnessRunPolicy } from "../src/adapter.js";
import { assertCanonicalMeasurements, harnessMeasurementClass } from "../src/measurement.js";
import { ClaudeCodeHarnessAdapter, NativeHarnessError, type NativeInvocation } from "../src/native/claude-code/adapter.js";
import { claudeCodeArguments, claudeCodeEnvironment, claudeCodeHostLoginEnvironment, isClaudeCodeControlPath, parseClaudeCodeEvent, parseClaudeCodeVersion } from "../src/native/claude-code/translation.js";
import { nativeExecutable, runNativeProcess } from "../src/native/process.js";
import { processTerminated, writeStandInExecutable, type StandInScenario } from "../src/native/stand-in.js";
import { assertNativeHarnessSupported, NATIVE_HARNESS_SUPPORT, nativeHarnessSupport, unenforceableNativeTools } from "../src/native/support.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });
async function directory(): Promise<string> { const root = await mkdtemp(join(tmpdir(), "native-harness-")); roots.push(root); return root; }

const policy = (signal = new AbortController().signal): HarnessRunPolicy => ({ mode: "testing", round: 1, requirements: { structuredEvents: true }, signal, toolContext: { protect: (content) => `<untrusted>${content}</untrusted>` } });
const tools = ["Read", "Glob", "Grep", "Edit", "Write"].map((name) => ({ name, description: name, inputSchema: {} }));
const unused = { async invoke(): Promise<never> { throw new Error("UNUSED"); } };

async function run(scenario: StandInScenario, overrides: Partial<NativeInvocation> = {}, signal?: AbortSignal, grant = tools) {
  const root = await directory();
  const executable = await nativeExecutable(await writeStandInExecutable(root, scenario), "ARBITRA_CLAUDE_CODE_EXECUTABLE");
  const cwd = await mkdtemp(join(root, "work-"));
  const adapter = new ClaudeCodeHarnessAdapter({ ...executable, cwd, environment: { PATH: process.env["PATH"] ?? "" }, model: "fixture-model", maximumTurns: 10, timeoutMs: 20_000,
    maximumOutputBytes: 1_000_000, maximumTokens: 100_000, writablePaths: ["tests/a.test.ts"], ...overrides });
  const events: HarnessEvent[] = [];
  let failure: NativeHarnessError | null = null;
  try {
    for await (const event of adapter.run({ id: "testing/native-writer/x", modelId: "fixture-model", maximumOutputTokens: 100, maxToolTurns: 4 }, { text: "prompt", hash: "h" }, grant, unused, policy(signal)).events) events.push(event);
  } catch (error) { if (!(error instanceof NativeHarnessError)) throw error; failure = error; }
  return { events, failure, cwd, root };
}

describe("native harness support matrix", () => {
  it("declares Claude Code for the Testing writer only, unverified until real conformance runs", () => {
    expect(NATIVE_HARNESS_SUPPORT.map(({ harnessId, stages, status, versionRange }) => ({ harnessId, stages, status, versionRange }))).toEqual([
      { harnessId: "claude-code", stages: ["testing-writer"], status: "conformance_verified", versionRange: { minimum: "2.0.0", below: "3.0.0" } },
    ]);
    expect(assertNativeHarnessSupported("claude-code", "2.1.0", "testing-writer").profile.id).toBe("native:claude-code");
    expect(() => assertNativeHarnessSupported("claude-code", "1.9.9", "testing-writer")).toThrow("NATIVE_HARNESS_VERSION_UNSUPPORTED:claude-code@1.9.9");
    expect(() => assertNativeHarnessSupported("claude-code", "3.0.0", "testing-writer")).toThrow("NATIVE_HARNESS_VERSION_UNSUPPORTED");
    expect(() => assertNativeHarnessSupported("claude-code", "2.1.0", "discovery")).toThrow("NATIVE_HARNESS_STAGE_UNSUPPORTED");
    expect(() => nativeHarnessSupport("codex")).toThrow("NATIVE_HARNESS_UNSUPPORTED:codex");
    expect(unenforceableNativeTools(nativeHarnessSupport("claude-code"), ["Read", "Bash", "WebFetch", "Task", "mcp__x__y", "Mystery"]).map(({ tool, reason }) => [tool, reason]))
      .toEqual([["Bash", "shell"], ["WebFetch", "network"], ["Task", "subagent"], ["mcp__x__y", "mcp"], ["Mystery", "unknown"]]);
  });

  it("requires Claude Code 2.1.0 for the host's own subscription login without narrowing the general range", () => {
    expect(assertNativeHarnessSupported("claude-code", "2.0.14", "testing-writer").harnessId).toBe("claude-code");
    expect(assertNativeHarnessSupported("claude-code", "2.0.14", "testing-writer", "oauth_token").harnessId).toBe("claude-code");
    expect(() => assertNativeHarnessSupported("claude-code", "2.0.14", "testing-writer", "subscription_login")).toThrow("NATIVE_HARNESS_SUBSCRIPTION_LOGIN_VERSION_UNSUPPORTED:claude-code@2.0.14");
    expect(assertNativeHarnessSupported("claude-code", "2.1.0", "testing-writer", "subscription_login").subscriptionLogin).toEqual({ minimumVersion: "2.1.0" });
    expect(() => assertNativeHarnessSupported("claude-code", "3.0.0", "testing-writer", "subscription_login")).toThrow("NATIVE_HARNESS_VERSION_UNSUPPORTED:claude-code@3.0.0");
  });

  it("refuses the native profile for Audit and round-zero discovery at the port", () => {
    const adapter = new ClaudeCodeHarnessAdapter({ executable: "/bin/false", cwd: "/tmp", environment: {}, model: null, maximumTurns: 1, timeoutMs: 1000, maximumOutputBytes: 1000, maximumTokens: 1, writablePaths: [] });
    const node = { id: "n", modelId: "m", maximumOutputTokens: 1, maxToolTurns: 1 };
    expect(() => adapter.run(node, { text: "", hash: "" }, [], unused, { ...policy(), mode: "audit" })).toThrow("AUDIT_INTERNAL_CONTEXT_FORBIDDEN");
    expect(() => adapter.run(node, { text: "", hash: "" }, [], unused, { ...policy(), round: 0 })).toThrow("ROUND_ZERO_POLICY_VIOLATION");
    expect(() => adapter.run(node, { text: "", hash: "" }, [{ name: "Bash", description: "", inputSchema: {} }], unused, policy())).toThrow("NATIVE_HARNESS_TOOL_UNENFORCEABLE:Bash");
  });

  it("classifies native identities so they are never pooled with canonical measurements", () => {
    expect(harnessMeasurementClass("arbitra-canonical")).toBe("canonical");
    expect(harnessMeasurementClass("native:claude-code")).toBe("native");
    expect(() => assertCanonicalMeasurements(["arbitra-canonical", "direct-json"], "premise")).not.toThrow();
    expect(() => assertCanonicalMeasurements(["arbitra-canonical", "native:claude-code"], "premise")).toThrow("NATIVE_MEASUREMENT_NOT_POOLABLE:premise:native:claude-code");
  });
});

describe("Claude Code translation layer", () => {
  it("builds lease-scoped argv and a sanitized environment", () => {
    const argv = claudeCodeArguments({ model: "m", maximumTurns: 3, tools: ["Read", "Write"], writablePaths: ["tests/a.test.ts"] });
    expect(argv).toEqual(["-p", "--output-format", "stream-json", "--verbose", "--max-turns", "3", "--model", "m", "--tools", "Read,Write", "--allowedTools", "Read(./**),Write(./tests/a.test.ts)",
      "--disallowedTools", "Bash,BashOutput,KillShell,WebFetch,WebSearch,Task,NotebookEdit", "--strict-mcp-config", "--setting-sources", "", "--safe-mode"]);
    expect(() => claudeCodeArguments({ model: null, maximumTurns: 1, tools: ["Bash"], writablePaths: [] })).toThrow("NATIVE_HARNESS_TOOL_UNENFORCEABLE:Bash");
    const environment = claudeCodeEnvironment({ host: { PATH: "/bin", AWS_SECRET_ACCESS_KEY: "x", GITHUB_TOKEN: "y", HOME: "/Users/me" }, home: "/s/home", configDirectory: "/s/config", temporaryDirectory: "/s/tmp", credentialTarget: "ANTHROPIC_API_KEY", credential: "k" });
    expect(Object.keys(environment).sort()).toEqual(["ANTHROPIC_API_KEY", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "CLAUDE_CONFIG_DIR", "DISABLE_AUTOUPDATER", "DISABLE_ERROR_REPORTING", "DISABLE_TELEMETRY", "HOME", "NO_COLOR", "PATH", "TEMP", "TMP", "TMPDIR", "USERPROFILE"]);
    expect(environment["HOME"]).toBe("/s/home");
    expect(["CLAUDE.md", "a/CLAUDE.local.md", ".claude/settings.json", ".mcp.json"].every(isClaudeCodeControlPath)).toBe(true);
    expect(isClaudeCodeControlPath("tests/claude.test.ts")).toBe(false);
  });

  it.each(["api_key", "oauth_token", "subscription_login"])("disables inherited settings exactly once for %s", kind => {
    const args = claudeCodeArguments({ model: "m", maximumTurns: 1, tools: [], writablePaths: [], subscriptionLogin: kind === "subscription_login" });
    expect(args.filter(arg => arg === "--safe-mode")).toHaveLength(1);
    expect(args.filter(arg => arg === "--setting-sources")).toHaveLength(1);
    expect(args[args.indexOf("--setting-sources") + 1]).toBe("");
  });

  it("switches off host settings and extensions and passes the host home but no credential for the host's own login", () => {
    const base = { model: "m", maximumTurns: 3, tools: ["Read", "Write"], writablePaths: ["tests/a.test.ts"] };
    expect(claudeCodeArguments({ ...base, subscriptionLogin: false })).toEqual(claudeCodeArguments(base));
    expect(claudeCodeArguments({ ...base, subscriptionLogin: true })).toEqual([...claudeCodeArguments(base).slice(0, -3), "--mcp-config", "{\"mcpServers\":{}}", "--setting-sources", "", "--safe-mode", "--no-session-persistence"]);
    const host = { PATH: "/bin", HOME: "/Users/me", USER: "me", AWS_SECRET_ACCESS_KEY: "x", GITHUB_TOKEN: "y", ANTHROPIC_API_KEY: "host-key", CLAUDE_CODE_OAUTH_TOKEN: "host-token", ANTHROPIC_AUTH_TOKEN: "z" };
    const environment = claudeCodeHostLoginEnvironment({ host, temporaryDirectory: "/s/tmp" });
    expect(Object.keys(environment).sort()).toEqual(["CLAUDE_CODE_DISABLE_AUTO_MEMORY", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "DISABLE_AUTOUPDATER", "DISABLE_ERROR_REPORTING", "DISABLE_TELEMETRY", "HOME", "NO_COLOR", "PATH", "TEMP", "TMP", "TMPDIR", "USER", "USERPROFILE"]);
    expect(environment).toMatchObject({ HOME: "/Users/me", USERPROFILE: "/Users/me", TMPDIR: "/s/tmp", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" });
    expect(claudeCodeHostLoginEnvironment({ host: { ...host, CLAUDE_CONFIG_DIR: "/Users/me/.claude-work" }, temporaryDirectory: "/s/tmp" })["CLAUDE_CONFIG_DIR"]).toBe("/Users/me/.claude-work");
    expect(claudeCodeHostLoginEnvironment({ host: { Path: "C:\\bin", USERPROFILE: "C:\\Users\\me" }, temporaryDirectory: "C:\\s\\tmp" })).toMatchObject({ HOME: "C:\\Users\\me", USERPROFILE: "C:\\Users\\me" });
    expect(() => claudeCodeHostLoginEnvironment({ host: { PATH: "/bin", HOME: "" }, temporaryDirectory: "/s/tmp" })).toThrow("NATIVE_HARNESS_HOST_HOME_MISSING");
    expect(parseClaudeCodeEvent('{"type":"system","subtype":"init","apiKeySource":"none"}')).toMatchObject({ kind: "init", apiKeySource: "none" });
    expect(parseClaudeCodeEvent('{"type":"system","subtype":"init"}')).toMatchObject({ kind: "init", apiKeySource: null });
  });

  it("parses versions and events, rejecting malformed shapes and tolerating unknown types", () => {
    expect(parseClaudeCodeVersion("2.0.14 (Claude Code)\n")).toBe("2.0.14");
    expect(parseClaudeCodeVersion("claude version unknown")).toBeNull();
    expect(parseClaudeCodeEvent('{"type":"stream_event","event":{}}')).toEqual({ kind: "ignored", type: "stream_event" });
    expect(() => parseClaudeCodeEvent("{not json")).toThrow("NATIVE_HARNESS_MALFORMED_EVENT:invalid_json");
    expect(() => parseClaudeCodeEvent('{"type":"assistant","message":{"content":"text"}}')).toThrow("NATIVE_HARNESS_MALFORMED_EVENT:assistant_content");
    expect(parseClaudeCodeEvent('{"type":"result","subtype":"success","is_error":false,"result":"ok","usage":{"input_tokens":10,"cache_read_input_tokens":5,"output_tokens":3}}'))
      .toMatchObject({ kind: "result", knownTokens: 18, usage: { inputTokens: null, outputTokens: 3, cacheReadTokens: 5, cacheWriteTokens: null } });
    expect(parseClaudeCodeEvent('{"type":"result","subtype":"success","result":"ok"}')).toMatchObject({ kind: "result", usage: null });
  });
});

describe("Claude Code adapter against a scripted native process", () => {
  it.each([
    ["missing source", { steps: [] }],
    ["invalid source", { apiKeySource: 42, steps: [] }],
    ["result without init", { omitInit: true, steps: [] }],
    ["assistant before init", { omitInit: true, steps: [{ text: "early" }, { raw: JSON.stringify({ type: "system", subtype: "init", apiKeySource: "none" }) }] }],
  ] as const)("requires verified subscription login for %s", async (_, scenario) => {
    const { failure, events } = await run(scenario, { subscriptionLogin: true });
    expect(failure?.code).toBe("NATIVE_HARNESS_SOURCE_UNVERIFIED");
    expect(events.some(event => event.type === "model_turn_started" || event.type === "completed")).toBe(false);
    expect((await run(scenario, { subscriptionLogin: false })).failure).toBeNull();
  });

  const buckets = { input_tokens: 2, cache_read_input_tokens: 3, cache_creation_input_tokens: 4, output_tokens: 1 };
  const success = { type: "result", subtype: "success", is_error: false, result: "ok" };
  it.each(["input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"] as const)("keeps the remaining lower bound without %s", async key => {
    const limit = 10 - buckets[key];
    for (const invalid of [undefined, null, "1"]) {
      const usage = { ...buckets, [key]: invalid };
      expect(parseClaudeCodeEvent(JSON.stringify({ ...success, usage }))).toMatchObject({ usage: { inputTokens: null, outputTokens: 1 } });
    }
    const usage = { ...buckets, [key]: undefined };
    const raw = JSON.stringify({ type: "assistant", message: { id: "repeat", content: [], usage } });
    const steps = [{ raw }, { raw }];
    expect((await run({ steps, result: success }, { maximumTokens: limit })).failure).toBeNull();
    expect((await run({ steps, result: success }, { maximumTokens: limit - 1 })).failure?.code).toBe(`NATIVE_HARNESS_TOKEN_LIMIT:${limit - 1}`);
    expect((await run({ steps: [], result: { ...success, usage } }, { maximumTokens: limit - 1 })).failure?.code).toBe(`NATIVE_HARNESS_TOKEN_LIMIT:${limit - 1}`);
  });

  it.each([[2, 1, null], [3, 1, "NATIVE_HARNESS_TURN_LIMIT:2"], [2, 2, "NATIVE_HARNESS_TOKEN_LIMIT:10"]] as const)(
    "checks final turns %i and output %i without adding the stream twice", async (turns, output, code) => {
      const raw = JSON.stringify({ type: "assistant", message: { id: "one", content: [], usage: buckets } });
      const result = { ...success, num_turns: turns, usage: { ...buckets, output_tokens: output } };
      const { events, failure } = await run({ steps: [{ raw }], result }, { maximumTurns: 2, maximumTokens: 10 });
      expect(failure?.code ?? null).toBe(code);
      if (code === null) expect(events.at(-1)).toMatchObject({ type: "completed", turns, usage: { inputTokens: 9, outputTokens: output } });
      else {
        expect(failure?.observed.usage).toMatchObject({ inputTokens: 9, outputTokens: output });
        expect(events.some(event => event.type === "completed")).toBe(false);
      }
    });

  it("translates a successful run into shared harness events with measured usage", async () => {
    const { events, failure, cwd } = await run({ steps: [{ tool: "Read", input: { file_path: "src/a.ts" } }, { write: "tests/a.test.ts", content: "test();\n" }] });
    expect(failure).toBeNull();
    expect(events.map(({ type }) => type)).toEqual(["harness_started", "model_turn_started", "model_turn_completed", "tool_call", "tool_result", "model_turn_started", "model_turn_completed", "tool_call", "tool_result", "completed"]);
    expect(events.at(-1)).toMatchObject({ type: "completed", usage: { inputTokens: 120, outputTokens: 40, cacheReadTokens: 20, cacheWriteTokens: 0 }, costUsd: 0.01 });
    expect(events.find((event) => event.type === "tool_result")).toMatchObject({ result: { trust: "untrusted", content: "<untrusted>ok</untrusted>" } });
    expect(await readFile(join(cwd, "tests/a.test.ts"), "utf8")).toBe("test();\n");
  });

  it("reports unknown usage as null, never zero", async () => {
    const { events, failure } = await run({ omitMessageUsage: true, steps: [{ text: "done" }], result: { type: "result", subtype: "success", is_error: false, result: "{}" } });
    expect(failure).toBeNull();
    expect(events.some(({ type }) => type === "model_turn_completed")).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: "completed", usage: null, costUsd: null });
  });

  it.each([
    ["malformed event", { steps: [{ raw: "{\"type\":\"assistant\",\"message\":7}" }] }, "NATIVE_HARNESS_MALFORMED_EVENT:assistant_message"],
    ["invalid JSON", { steps: [{ raw: "not json at all" }] }, "NATIVE_HARNESS_MALFORMED_EVENT:invalid_json"],
    ["crash mid-stream", { steps: [{ text: "working" }, { exit: 3 }] }, "NATIVE_HARNESS_CRASHED:3"],
    ["result then non-zero exit", { steps: [], exitCode: 2 }, "NATIVE_HARNESS_CRASHED:2"],
    ["error result", { steps: [], result: { type: "result", subtype: "error_during_execution", is_error: true } }, "NATIVE_HARNESS_EXECUTION_ERROR:error_during_execution"],
    ["max turns", { steps: [], result: { type: "result", subtype: "error_max_turns", is_error: true } }, "NATIVE_HARNESS_TURN_LIMIT:10"],
    ["forbidden shell tool", { steps: [{ tool: "Bash", input: { command: "curl example.com" } }] }, "NATIVE_HARNESS_TOOL_NOT_PERMITTED:Bash"],
    ["tool-call limit", { steps: Array.from({ length: 5 }, () => ({ tool: "Read", input: { file_path: "a" } })) }, "NATIVE_HARNESS_TOOL_LIMIT:4"],
    ["read outside the scratch copy", { steps: [{ tool: "Read", input: { file_path: "/etc/hosts" } }] }, "NATIVE_HARNESS_TOOL_PATH_OUTSIDE_WORKTREE:Read"],
    ["write outside the lease", { steps: [{ write: "src/app.ts", content: "x" }] }, "NATIVE_HARNESS_WRITE_OUTSIDE_LEASE:src/app.ts"],
    ["active MCP server", { mcpServers: [{ name: "remote", status: "connected" }], steps: [] }, "NATIVE_HARNESS_MCP_ACTIVE"],
    ["no result event", { steps: [{ text: "bye" }], result: null }, "NATIVE_HARNESS_CRASHED:0"],
  ] as const)("fails closed on %s", async (_name, scenario, code) => {
    const { failure } = await run(scenario as StandInScenario);
    expect(failure?.code).toBe(code);
    expect(failure?.observed.process?.treeTerminated).toBe(true);
  });

  it("passes the host-login flags and stops at init, before any request, when the host login is an API key", async () => {
    const root = await directory(); const reportFile = join(root, "report.json");
    const { failure } = await run({ reportFile, apiKeySource: "none", steps: [{ write: "tests/a.test.ts", content: "test();\n" }] }, { subscriptionLogin: true });
    expect(failure).toBeNull();
    const report = JSON.parse(await readFile(reportFile, "utf8")) as { argv: string[] };
    expect(report.argv.slice(-7)).toEqual(["--strict-mcp-config", "--mcp-config", "{\"mcpServers\":{}}", "--setting-sources", "", "--safe-mode", "--no-session-persistence"]);
    const keyed = await run({ apiKeySource: "/login managed key", steps: [{ text: "working" }] }, { subscriptionLogin: true });
    expect(keyed.failure?.code).toBe("NATIVE_HARNESS_API_KEY_IN_USE");
    expect(keyed.events).toEqual([]);
    // A variable credential is an API key or token by choice; only the host login is held to "none".
    expect((await run({ apiKeySource: "ANTHROPIC_API_KEY", steps: [] })).failure).toBeNull();
  });

  it("stops at the streamed token ceiling", async () => {
    const { failure } = await run({ steps: [{ text: "a" }, { text: "b" }] }, { maximumTokens: 20 });
    expect(failure?.code).toBe("NATIVE_HARNESS_TOKEN_LIMIT:20");
  });

  it("kills the whole process tree on timeout", async () => {
    const root = await directory(); const pidFile = join(root, "child.pid");
    const { failure } = await run({ pidFile, steps: [{ text: "thinking" }, { hang: true }] }, { timeoutMs: 1_500 });
    expect(failure?.code).toBe("NATIVE_HARNESS_TIMEOUT");
    expect(failure?.observed.process?.treeTerminated).toBe(true);
    const child = Number(await readFile(pidFile, "utf8"));
    expect(await processTerminated(child)).toBe(true);
  });

  it("kills the whole process tree on cancellation", async () => {
    const root = await directory(); const pidFile = join(root, "child.pid");
    const controller = new AbortController();
    const pending = run({ pidFile, steps: [{ hang: true }] }, {}, controller.signal);
    await waitFor(async () => { try { await readFile(pidFile, "utf8"); return true; } catch { return false; } });
    controller.abort();
    const { failure } = await pending;
    expect(failure?.code).toBe("NATIVE_HARNESS_CANCELLED");
    expect(await processTerminated(Number(await readFile(pidFile, "utf8")))).toBe(true);
  });

  it("reports a missing executable as a spawn failure", async () => {
    const result = await runNativeProcess({ executable: "/nonexistent/claude", arguments: [], cwd: tmpdir(), environment: {}, stdin: "", timeoutMs: 5_000, maximumOutputBytes: 100, signal: new AbortController().signal });
    expect(result.stopped).toBe("spawn_error");
  });
});

async function waitFor(check: () => Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) { if (await check()) return; await new Promise((wake) => setTimeout(wake, 25)); }
  throw new Error("WAIT_TIMEOUT");
}

describe("native file tool targets", () => {
  it.each([
    ["Read", undefined], ["Read", { file_path: 1 }], ["Write", { target: "tests/a.test.ts" }],
    ["Edit", { file_path: " " }], ["Edit", { file_path: "tests/a.test.ts", edits: [{ file_path: 7 }] }],
    ["Edit", { file_path: "tests/a.test.ts", edits: [null] }], ["Grep", { pattern: "x", path: false }],
    ["Glob", { pattern: 1 }], ["Grep", {}],
  ] as const)("rejects malformed %s before completion", async (tool, input) => {
    const { failure, events } = await run({ steps: [{ tool, input }] });
    expect(failure?.code).toBe(`NATIVE_HARNESS_MALFORMED_EVENT:tool_input:${tool}`);
    expect(events.some(({ type }) => type === "completed")).toBe(false);
  });

  it("accepts scoped file tools and searches in the working directory", async () => {
    const { failure, events } = await run({ steps: [
      { tool: "Glob", input: { pattern: "*.ts" } }, { tool: "Grep", input: { pattern: "test" } },
      { tool: "Edit", input: { file_path: "tests/a.test.ts", edits: [{ old_string: "a", new_string: "b" }] } },
      { tool: "Write", input: { file_path: "tests/a.test.ts" } },
    ] });
    expect(failure).toBeNull();
    expect(events.at(-1)?.type).toBe("completed");
  });

  it("checks the lease on every nested target", async () => {
    const { failure } = await run({ steps: [{ tool: "Edit", input: { file_path: "tests/a.test.ts", edits: [{ file_path: "src/a.ts" }] } }] });
    expect(failure?.code).toBe("NATIVE_HARNESS_WRITE_OUTSIDE_LEASE:src/a.ts");
  });
});

describe("native read boundaries", () => {
  it("pre-approves only scoped reads and leased writes", () => {
    const args = claudeCodeArguments({ model: "m", maximumTurns: 3, tools: tools.map(({ name }) => name), writablePaths: ["tests/a.test.ts"] });
    expect(args[args.indexOf("--allowedTools") + 1]).toBe("Read(./**),Edit(./tests/a.test.ts),Write(./tests/a.test.ts)");
  });

  it.each([
    ["Read", { file_path: "~/x" }], ["Read", { file_path: "~" }], ["Grep", { path: "~\\logs", pattern: "x" }],
    ["Glob", { pattern: "~/x" }], ["Glob", { pattern: "../x" }], ["Glob", { pattern: "/outside/**" }],
    ["Glob", { pattern: "D:\\outside\\**" }], ["Glob", { pattern: "\\\\host\\share\\*" }],
    ["Glob", { pattern: "{../x,src}/**" }], ["Glob", { path: "src", pattern: "../../x" }],
    ["Glob", { pattern: "**/../x" }],
  ] as const)("refuses an unsafe %s target", async (tool, input) => {
    const { failure, events } = await run({ steps: [{ tool, input }] });
    expect(failure?.code).toBe("NATIVE_HARNESS_TOOL_PATH_OUTSIDE_WORKTREE:" + tool);
    expect(events.some(({ type }) => type === "completed")).toBe(false);
  });

  it("checks searches from their base and leaves Grep expressions alone", async () => {
    const { failure } = await run({ steps: [
      { tool: "Glob", input: { pattern: "src/**/*.ts" } },
      { tool: "Glob", input: { path: "src", pattern: "../tests/*.{ts,js}" } },
      { tool: "Grep", input: { pattern: "../x", path: "src" } },
    ] });
    expect(failure).toBeNull();
  });
});

describe.skipIf(process.platform === "win32")("process inspection without ps", () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

  it("distinguishes a live child from an exited child", async () => {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
    const exited = once(child, "exit");
    await once(child, "spawn");
    const pid = Number(child.pid);
    try {
      vi.stubEnv("PATH", await directory());
      expect(await processTerminated(pid, 30)).toBe(false);
    } finally {
      child.kill();
      await exited;
    }
    expect(await processTerminated(pid, 0)).toBe(true);
  });

  it.each(["ESRCH", "EPERM"])("checks for disappearance after inspection fails (%s)", async (code) => {
    vi.stubEnv("PATH", await directory());
    const probe = vi.spyOn(process, "kill").mockReturnValueOnce(true)
      .mockImplementation(() => { throw Object.assign(new Error(code), { code }); });
    expect(await processTerminated(process.pid, 0)).toBe(code === "ESRCH");
    expect(probe).toHaveBeenNthCalledWith(2, process.pid, 0);
  });
});

describe("native built-in tool grants", () => {
  it.each([["Read,Glob,Grep", "Read,Glob,Grep"], ["Read,Edit,Read", "Read,Edit"], ["Write", "Write"], ["", ""]])("offers only %s", (names, expected) => {
    const args = claudeCodeArguments({ model: null, maximumTurns: 1, tools: names.split(",").filter(Boolean), writablePaths: ["a", "b"] });
    expect(args[args.indexOf("--tools") + 1]).toBe(expected);
    if (names === "Write") expect(args[args.indexOf("--allowedTools") + 1]).toBe("Write(./a),Write(./b)");
  });

  it("passes an empty tool argument to the launched CLI and rejects an ungranted read", async () => {
    const reportFile = join(await directory(), "args.json");
    const { failure } = await run({ reportFile, steps: [{ tool: "Read", input: { file_path: "readme" } }] }, {}, undefined, []);
    expect(failure?.code).toBe("NATIVE_HARNESS_TOOL_NOT_PERMITTED:Read");
    const { argv } = JSON.parse(await readFile(reportFile, "utf8")) as { argv: string[] };
    expect(argv[argv.indexOf("--tools") + 1]).toBe("");
  });
});
