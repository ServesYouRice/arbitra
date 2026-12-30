import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { Orchestrator } from "@arbitra/runtime/orchestrator.js";
import { orchestratorCore } from "@arbitra/runtime/cli-core.js";
import { runCli } from "../src/main.js";

const core = orchestratorCore({} as Orchestrator);
it.each([false, true])("keeps malformed input out of CLI errors (JSON %s)", async (json) => {
  const root = await mkdtemp(join(tmpdir(), "cli-errors-"));
  const path = join(root, "invalid.json");
  const marker = "sk-" + "synthetic".repeat(4);
  try {
    await writeFile(path, '{"value":' + marker + '}');
    for (const args of [["estimate"], ["run"], ["validate"], ["workflow", "validate"], ["revise-requirements", "r", "v"],
      ["respond-checkpoint", "r", "plan-questions", "v"], ["replay", "r", "--request"]]) {
      const lines: string[] = [];
      const write = (line: string) => lines.push(line);
      const result = await runCli([...args, path, ...(json ? ["--json"] : [])], core, { writeStdout: write, writeStderr: write });
      expect(result.exit).toBe(args[0] === "validate" ? 1 : 2);
      expect.soft(lines.join("")).not.toContain("sk-syn");
      expect.soft(result.output.result).toMatchObject({ message: "INVALID_JSON_FILE:" + path });
      expect.soft(lines.join("")).toContain("INVALID_JSON_FILE:");
    }
    await expect(core.run(path)).rejects.toMatchObject({ message: "INVALID_JSON_FILE:" + path });
    await expect(core.estimate(join(root, "absent.json"))).rejects.toThrow("absent.json");
  } finally { await rm(root, { recursive: true, force: true }); }
});

it.each([false, true])("redacts a thrown token while preserving the code (JSON %s)", async (json) => {
  const token = "sk-" + "synthetic".repeat(4);
  const lines: string[] = [];
  const write = (line: string) => lines.push(line);
  const result = await runCli(["status", "r", ...(json ? ["--json"] : [])],
    { ...core, async status() { throw new Error("READ_FAILED: " + token); } }, { writeStdout: write, writeStderr: write });
  expect(result.exit).toBe(2);
  expect(result.output.policy.reasons).toEqual(["core_command_failed"]);
  expect(lines.join("")).toContain("READ_FAILED:");
  expect(lines.join("")).not.toContain(token);
});
