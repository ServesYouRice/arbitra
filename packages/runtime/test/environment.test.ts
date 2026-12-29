import * as commands from "@arbitra/providers/transports/cli/transport.js";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { probeCliReadiness, type CliProbe } from "@arbitra/providers/transports/cli/probe.js";
import { ANTIGRAVITY_CAUTION, detectEnvironment } from "../src/environment.js";

const ready = (async () => ({ executable: { found: true, executable: { path: "/bin/cli" } }, versionSupported: true, version: "1.0.0", auth: "logged_in", authDetail: null, usageLimit: null, installations: [] })) as unknown as CliProbe;

describe("the models a machine can run", () => {
  it("carries Google's terms on the Antigravity CLI, whatever its state, and on no other CLI", async () => {
    const environment = await detectEnvironment(() => undefined, ready, async () => null);
    expect(environment.clis.find(({ transport }) => transport === "antigravity-cli")?.caution).toBe(ANTIGRAVITY_CAUTION);
    expect(environment.clis.filter(({ transport }) => transport !== "antigravity-cli").every(({ caution }) => caution === undefined)).toBe(true);
    const missing = await detectEnvironment(() => undefined, (async () => null) as unknown as CliProbe, async () => null);
    expect(missing.clis.find(({ transport }) => transport === "antigravity-cli")).toMatchObject({ state: "not_installed", caution: ANTIGRAVITY_CAUTION });
  });

  it("asks every ready CLI for its models at once, by the executable it will call, and leaves the list out where one gives none", async () => {
    const asked: string[] = [];
    let release = () => undefined as void;
    const all = new Promise<void>((resolve) => { release = resolve; });
    const environment = await detectEnvironment((name) => name === "HOME" ? "/home/me" : undefined, ready, async (transport, executable, lookup) => {
      asked.push(`${transport} ${executable.path} ${lookup("HOME") ?? ""}`);
      // Each waits for the others, so asked one after another they would never answer.
      if (asked.length === 3) release();
      await all;
      if (transport === "codex-cli") throw new Error("gone");
      return transport === "claude-code-cli" ? [{ id: "claude-opus-5-6", name: "Opus 5.6", description: "For complex work", efforts: ["low", "high"] }] : null;
    });
    expect(asked.sort()).toEqual(["antigravity-cli /bin/cli /home/me", "claude-code-cli /bin/cli /home/me", "codex-cli /bin/cli /home/me"]);
    expect(environment.clis.map(({ transport, state, models }) => [transport, state, models?.map(({ id }) => id) ?? null]).sort()).toEqual([["antigravity-cli", "ready", null], ["claude-code-cli", "ready", ["claude-opus-5-6"]], ["codex-cli", "ready", null]]);
    // One that is not ready is not asked.
    asked.splice(0);
    await detectEnvironment(() => undefined, (async () => ({ ...await ready("", {} as never), auth: "not_logged_in" })) as unknown as CliProbe, async (transport) => { asked.push(transport); return null; });
    expect(asked).toEqual([]);
  });

  it("names the other copies of a CLI it found and does not use", async () => {
    // Observed live (October 26, 2026, macOS): the Codex CLI inside the ChatGPT app was older than the npm one, and
    // nothing showed that two were installed.
    const app = "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex";
    const two = (async () => ({ executable: { found: true, executable: { path: "/opt/homebrew/bin/codex" } }, versionSupported: true, version: "0.164.0", auth: "logged_in", authDetail: null, usageLimit: null,
      installations: [{ path: app, version: "0.158.0" }, { path: "/opt/homebrew/bin/codex", version: "0.164.0" }] })) as unknown as CliProbe;
    const environment = await detectEnvironment(() => undefined, two, async () => null);
    expect(environment.clis.find(({ transport }) => transport === "codex-cli")).toMatchObject({ path: "/opt/homebrew/bin/codex", version: "0.164.0", state: "ready", others: [{ path: app, version: "0.158.0" }] });
    expect((await detectEnvironment(() => undefined, ready, async () => null)).clis.every((cli) => !("others" in cli))).toBe(true);
  });
});

it("still reports the other CLIs after a version probe refuses cleanup", async () => {
  const result = await detectEnvironment((name) => name === "ARBITRA_CODEX_EXECUTABLE" ? process.execPath : undefined, async (id, options) => {
    if (id === "codex-cli") return probeCliReadiness(id, { ...options, limits: null, process: {
      run: async () => ({ pid: 42, exitCode: 0, exitSignal: null, stopped: null, violation: null, stdout: "codex-cli 0.164.0", stderr: "", treeTerminated: false }),
    } });
    return ready(id, options);
  }, async () => null);
  expect(result.clis.find((cli) => cli.transport === "codex-cli")?.state).toBe("unsupported_version");
  expect(result.clis.filter((cli) => cli.state === "ready")).toHaveLength(2);
});

it("isolates the Antigravity model list from the server environment and directory", async () => {
  const root = await mkdtemp(join(tmpdir(), "arbitra-model-list-"));
  const script = join(root, "agy.cjs");
  const report = join(root, "report.json");
  const probe: CliProbe = async (id, options) => {
    const base = await ready(id, options);
    if (id !== "antigravity-cli") return { ...base, auth: "not_logged_in" };
    return { ...base, executable: { found: true, executable: { command: process.execPath, prefixArguments: [script], path: script, source: "override" } } };
  };
  vi.stubEnv("ARBITRA_TEST_PARENT_ONLY", "sentinel");
  try {
    await writeFile(script, `#!${process.execPath}
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(report)}, JSON.stringify({ cwd: process.cwd(), inherited: !!process.env.ARBITRA_TEST_PARENT_ONLY }));
if (process.argv[2] !== "models") process.exit(1);
console.log("model-1\\t Example Model \\r\\ninvalid id\\tignored");`, { mode: 0o755 });
    const result = await detectEnvironment(undefined, probe);
    expect(result.clis.find((cli) => cli.transport === "antigravity-cli")?.models).toEqual([{ id: "model-1", name: "Example Model" }]);
    const info = JSON.parse(await readFile(report, "utf8")) as { cwd: string; inherited: boolean };
    expect.soft(info.inherited).toBe(false);
    expect.soft(info.cwd).not.toBe(process.cwd());
    expect(dirname(info.cwd)).toBe(await realpath(tmpdir()));
    await expect(realpath(info.cwd)).rejects.toMatchObject({ code: "ENOENT" });
    await writeFile(script, 'console.log("bad\\tIgnored"); process.exit(1);');
    const failed = await detectEnvironment(undefined, probe);
    expect(failed.clis.find((cli) => cli.transport === "antigravity-cli")?.models).toBeUndefined();
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});

it.each([true, false])("discards a stopped or unclean model listing (timeout %s)", async (timeout) => {
  const command = vi.spyOn(commands, "runCliCommand").mockResolvedValue({ stdout: "model\tName", stderr: "", exitCode: 0, exitSignal: null, pid: 123,
    treeTerminated: timeout, stopped: timeout ? "timeout" : null, violation: null });
  try {
    const result = await detectEnvironment(() => undefined, async (id, options) => ({
      ...await ready(id, options), auth: id === "antigravity-cli" ? "logged_in" : "not_logged_in",
    }));
    expect(command).toHaveBeenCalledOnce();
    expect(result.clis.find((cli) => cli.transport === "antigravity-cli")?.models).toBeUndefined();
  } finally { command.mockRestore(); }
});
