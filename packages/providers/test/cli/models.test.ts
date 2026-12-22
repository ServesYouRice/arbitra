import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { listCliModels, parseClaudeModels, parseCodexModels } from "../../src/transports/cli/models.js";

const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
/** Claude Code's answer in the shape 2.1.354 gave it (December 21, 2026), written by hand: the real one also carries the operator's account, commands and agents. */
const claude = (models: unknown, more: Record<string, unknown> = {}) => JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: "1", response: { ...more, models } } });
const OPUS = { value: "opus", resolvedModel: "claude-opus-5-6", displayName: "Opus 5.6", description: "For complex work and everyday tasks", supportsEffort: true, supportedEffortLevels: EFFORTS };
const MENU = [{ ...OPUS, value: "default", displayName: "Default (recommended)", description: "Opus 5.6 · For complex work and everyday tasks" }, OPUS,
  { value: "fable", resolvedModel: "claude-fable-5-2", displayName: "Fable 5.2", description: "For your toughest challenges", supportsEffort: true, supportedEffortLevels: [...EFFORTS, "ultra"] },
  { value: "claude-haiku-4-5-20251001", resolvedModel: "claude-haiku-4-5-20251001", displayName: "Haiku 4.5", description: "Fastest for quick answers" }];

describe("the models Claude Code lists", () => {
  it("reads each model once, by the ID behind its alias, with its own name rather than the default's", () => {
    expect(parseClaudeModels(claude(MENU))).toEqual([
      { id: "claude-opus-5-6", name: "Opus 5.6", description: "For complex work and everyday tasks", efforts: EFFORTS },
      { id: "claude-fable-5-2", name: "Fable 5.2", description: "For your toughest challenges", efforts: EFFORTS },
      { id: "claude-haiku-4-5-20251001", name: "Haiku 4.5", description: "Fastest for quick answers" }]);
    // Asked with arbitra's environment, the same version put the name in the description instead.
    const short = { ...OPUS, displayName: "Opus", description: "Opus 5.6 · For complex work · slower" };
    expect(parseClaudeModels(claude([short]))).toEqual([{ id: "claude-opus-5-6", name: "Opus 5.6", description: "For complex work · slower", efforts: EFFORTS }]);
    // A default that is listed nowhere else is still a model, but "Default (recommended)" is not its name.
    expect(parseClaudeModels(claude([MENU[0]]))).toEqual([{ id: "claude-opus-5-6", name: "Opus 5.6", description: "For complex work and everyday tasks", efforts: EFFORTS }]);
    expect(parseClaudeModels(claude([{ ...OPUS, value: "default", description: "Use the default model" }]))).toEqual([{ id: "claude-opus-5-6", name: "claude-opus-5-6", efforts: EFFORTS }]);
  });

  it("keeps nothing of the account, the commands and the agents the same answer carries", () => {
    const read = JSON.stringify(parseClaudeModels(claude(MENU, { account: { email: "someone@example.com", organization: "Example" }, commands: [{ name: "deploy" }], agents: [{ name: "reviewer" }] })));
    for (const word of ["someone", "example", "Example", "deploy", "reviewer"]) expect(read).not.toContain(word);
  });

  it("takes the plain model of a context variant, and only whole IDs from a version that does not resolve its aliases", () => {
    expect(parseClaudeModels(claude([{ value: "sonnet", resolvedModel: "claude-sonnet-4-6", displayName: "Sonnet" }, { value: "sonnet[1m]", resolvedModel: "claude-sonnet-4-6[1m]", displayName: "Sonnet (1M context)" }]))).toEqual([{ id: "claude-sonnet-4-6", name: "Sonnet" }]);
    expect(parseClaudeModels(claude([{ value: "default", displayName: "Default" }, { value: "opus", displayName: "Opus" }, { value: "claude-opus-4-1", displayName: "Opus 4.1" }]))).toEqual([{ id: "claude-opus-4-1", name: "Opus 4.1" }]);
  });

  it("tells a line that is not the answer from an answer without models, and passes over entries it cannot use", () => {
    for (const line of ['{"type":"system","subtype":"init","models":["x"]}', "[]", "null", "Usage: claude [options]", ""]) expect(parseClaudeModels(line)).toBeNull();
    const refused = JSON.stringify({ type: "control_response", response: { subtype: "error", request_id: "1", error: "unknown request" } });
    for (const line of [refused, claude(undefined), claude("opus"), claude([]), claude([null, 7, "opus", {}, { value: "opus", resolvedModel: 5 }, { value: "x", resolvedModel: "--model" }, { value: "x", resolvedModel: "claude-opus-5-6; rm" }])]) expect(parseClaudeModels(line)).toEqual([]);
  });

  it("keeps a CLI's words to one short line", () => {
    const [model] = parseClaudeModels(claude([{ value: "opus", resolvedModel: "claude-opus-9", displayName: "Opus\n9\u001b[31m", description: `${"long ".repeat(100)}` }])) ?? [];
    expect(model?.name).toBe("Opus 9 [31m");
    expect(model?.description?.length).toBeLessThanOrEqual(160);
    expect(model?.description?.endsWith("…")).toBe(true);
  });
});

/** An answer to `model/list` in the shape Codex 0.179.0 gave it (December 21, 2026). */
const codex = (data: unknown, nextCursor: unknown = null) => JSON.stringify({ id: 2, result: { data, nextCursor } });
const effort = (reasoningEffort: string) => ({ reasoningEffort, description: "" });
const ASTRA = { id: "gpt-6.3-astra", model: "gpt-6.3-astra", displayName: "GPT-6.3-Astra", description: "Most capable model for complex work.", hidden: false, isDefault: true, supportedReasoningEfforts: [...EFFORTS, "ultra", "persistent"].map(effort) };

describe("the models Codex lists", () => {
  it("reads each model with the efforts arbitra uses, without the ones Codex hides", () => {
    expect(parseCodexModels(codex([ASTRA, { ...ASTRA, id: "codex-auto-review", model: "codex-auto-review", hidden: true }, { id: "gpt-5.5", displayName: "GPT-5.5", description: "", supportedReasoningEfforts: [effort("medium"), effort("low")] }]))).toEqual({ nextCursor: null, models: [
      { id: "gpt-6.3-astra", name: "GPT-6.3-Astra", description: "Most capable model for complex work.", efforts: EFFORTS },
      // In arbitra's order, whatever Codex's.
      { id: "gpt-5.5", name: "GPT-5.5", efforts: ["low", "medium"] }] });
    expect(parseCodexModels(codex([], "page-2"))).toEqual({ models: [], nextCursor: "page-2" });
  });

  it("reads nothing from an error, an odd answer or a line that is not JSON", () => {
    for (const line of ['{"id":2,"error":{"code":-32601,"message":"method not found"}}', '{"id":2,"result":{}}', '{"id":2,"result":{"data":"none"}}', "error: unrecognized subcommand 'app-server'", ""]) expect(parseCodexModels(line)).toBeNull();
    expect(parseCodexModels(codex([null, {}, { model: 6 }, { model: "a model" }, { model: "gpt-7", supportedReasoningEfforts: "high" }], 3))).toEqual({ models: [{ id: "gpt-7", name: "gpt-7" }], nextCursor: null });
  });
});

const folders: string[] = [];
afterEach(async () => { await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true, maxRetries: 3 }))); });

/** A stand-in CLI, a script the host's Node runs: `reply` is the body of a function from each line it reads to the line it answers. What it was started with, and how it ended, is written beside it. */
async function cli(reply: string, ends = true) {
  const folder = await mkdtemp(join(tmpdir(), "arbitra-models-"));
  folders.push(folder);
  const path = join(folder, "cli.cjs");
  const report = join(folder, "report.json");
  await writeFile(path, [
    `const { writeFileSync } = require("node:fs"); const read = [];`,
    `const report = (ended) => writeFileSync(${JSON.stringify(report)}, JSON.stringify({ pid: process.pid, argv: process.argv.slice(2), env: process.env, read, ended }));`,
    `const reply = (line) => { ${reply} }; report(false); let buffer = "";`,
    `process.stdin.on("data", (chunk) => { buffer += chunk; let at; while ((at = buffer.indexOf("\\n")) >= 0) { const line = JSON.parse(buffer.slice(0, at)); buffer = buffer.slice(at + 1); read.push(line); report(false); const answer = reply(line); if (answer !== undefined) process.stdout.write(answer + "\\n"); } });`,
    `process.stdin.on("end", () => { report(true); ${ends ? "process.exit(0);" : ""} }); setTimeout(() => {}, 60000);`,
  ].join("\n"), "utf8");
  await chmod(path, 0o755);
  return { executable: { command: process.execPath, prefixArguments: [path], path, source: "override" as const },
    report: async () => JSON.parse(await readFile(report, "utf8")) as { pid: number; argv: string[]; env: Record<string, string>; read: Record<string, unknown>[]; ended: boolean } };
}
const lookup = (name: string) => name === "CLAUDE_CONFIG_DIR" ? "/configured/claude" : name === "CODEX_HOME" ? "/configured/codex" : name === "ANTHROPIC_API_KEY" ? "never-passed-on" : process.env[name];
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

describe("asking a CLI for its models", { timeout: 30_000 }, () => {
  it("asks Claude Code with a control request alone, isolated as every call is, and lets it end by itself", async () => {
    const f = await cli(`return line.type === "control_request" ? ${JSON.stringify(claude(MENU))} : undefined;`);
    const started = Date.now();
    expect((await listCliModels("claude-code-cli", f.executable, { lookup }))?.map(({ id }) => id)).toEqual(["claude-opus-5-6", "claude-fable-5-2", "claude-haiku-4-5-20251001"]);
    expect(Date.now() - started).toBeLessThan(5_000);
    const report = await f.report();
    // No prompt: a control request makes no model call.
    expect(report.read).toEqual([{ type: "control_request", request_id: "1", request: { subtype: "initialize" } }]);
    const { argv } = report;
    expect(argv.slice(argv.indexOf("--tools"), argv.indexOf("--tools") + 2)).toEqual(["--tools", ""]);
    expect(argv.slice(argv.indexOf("--mcp-config"), argv.indexOf("--mcp-config") + 2)).toEqual(["--mcp-config", "{\"mcpServers\":{}}"]);
    expect(argv.slice(argv.indexOf("--setting-sources"), argv.indexOf("--setting-sources") + 2)).toEqual(["--setting-sources", ""]);
    expect(argv).toEqual(expect.arrayContaining(["-p", "--strict-mcp-config", "--safe-mode", "--no-session-persistence", "--disable-slash-commands"]));
    expect(argv).not.toContain("--model");
    expect(report.env).toMatchObject({ DISABLE_TELEMETRY: "1", DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", CLAUDE_CONFIG_DIR: "/configured/claude" });
    expect(report.env["ANTHROPIC_API_KEY"]).toBeUndefined();
    expect(report.ended).toBe(true);
  });

  it("asks Codex's app server page by page, passing over its notices and its own requests", async () => {
    const page = (id: string, next: string | null) => `JSON.stringify({ id: line.id, result: { data: [{ model: ${JSON.stringify(id)}, displayName: ${JSON.stringify(id)} }], nextCursor: ${JSON.stringify(next)} } })`;
    const f = await cli(`if (line.id === 1) return JSON.stringify({ id: 1, result: {} }) + "\\n" + JSON.stringify({ method: "account/updated", params: {} }) + "\\n" + JSON.stringify({ id: 2, method: "item/tool/call", params: {} });
      if (line.method !== "model/list") return undefined; return line.params.cursor === "second" ? ${page("gpt-6.1-sol", null)} : ${page("gpt-6.3-astra", "second")};`);
    expect(await listCliModels("codex-cli", f.executable, { lookup })).toEqual([{ id: "gpt-6.3-astra", name: "gpt-6.3-astra" }, { id: "gpt-6.1-sol", name: "gpt-6.1-sol" }]);
    const report = await f.report();
    expect(report.argv).toEqual(["app-server", "--disable", "plugins"]);
    expect(report.read.map(({ method, params }) => [method, params ?? null])).toEqual([["initialize", { clientInfo: { name: "arbitra", version: "1.0.0" } }], ["initialized", null], ["model/list", {}], ["model/list", { cursor: "second" }]]);
    expect(report).toMatchObject({ ended: true, env: { CODEX_HOME: "/configured/codex" } });
  });

  it("gives no list, and no error, for a CLI that is old, odd, slow or gone, or that never comes to its last page", async () => {
    const none = async (transport: string, reply: string) => { const f = await cli(reply); const models = await listCliModels(transport, f.executable, { lookup, timeoutMs: 1_500 }); const { pid } = await f.report(); expect(alive(pid)).toBe(false); return models; };
    expect(await none("claude-code-cli", `return ${JSON.stringify(claude([]))};`)).toBeNull();
    expect(await none("claude-code-cli", `return "error: unknown option";`)).toBeNull();
    expect(await none("claude-code-cli", "process.exit(1);")).toBeNull();
    expect(await none("codex-cli", `return line.id === 2 ? '{"id":2,"error":{"code":-32601,"message":"method not found"}}' : undefined;`)).toBeNull();
    expect(await none("codex-cli", "return undefined;")).toBeNull();
    // Part of a list would say that Codex does not offer the rest.
    expect(await none("codex-cli", `return line.method === "model/list" ? JSON.stringify({ id: line.id, result: { data: [{ model: "gpt-6.1-sol" }], nextCursor: "more" } }) : undefined;`)).toBeNull();
    expect(await listCliModels("codex-cli", { command: join(tmpdir(), "no-such-cli"), prefixArguments: [], path: "", source: "path" }, { lookup })).toBeNull();
    const other = await cli("return undefined;");
    expect(await listCliModels("gemini-cli", other.executable, { lookup })).toBeNull();
    await expect(other.report()).rejects.toThrow();
  });

  it("ends a CLI that stays after its input was closed, without waiting for the timeout", async () => {
    const f = await cli(`return ${JSON.stringify(claude(MENU))};`, false);
    const started = Date.now();
    expect(await listCliModels("claude-code-cli", f.executable, { lookup, timeoutMs: 25_000 })).toHaveLength(3);
    expect(Date.now() - started).toBeLessThan(15_000);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(alive((await f.report()).pid)).toBe(false);
  });
});
