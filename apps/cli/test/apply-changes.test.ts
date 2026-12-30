import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { Orchestrator } from "@arbitra/runtime/orchestrator.js";
import { orchestratorCore } from "@arbitra/runtime/cli-core.js";
import { runCli } from "../src/main.js";

it("reports unfinished files and safely retries through apply-changes", async () => {
  const root = await mkdtemp(join(tmpdir(), "cli-apply-"));
  try {
    const hash = (text: string) => createHash("sha256").update(text).digest("hex");
    const files = ["a.ts", "b.ts"].map((path) => ({ path, expectedHash: hash("old"), contentHash: hash("new"), content: "new" }));
    const core = orchestratorCore({ testingChangeSet: async () => ({ changeSetArtifactId: "verified", changeSet: { files } }) } as unknown as Orchestrator);
    const stderr: string[] = [];
    const run = (...flags: string[]) => runCli(["apply-changes", "run-1", root, ...flags], core, { writeStdout: () => undefined, writeStderr: (line) => stderr.push(line) });
    await writeFile(join(root, "a.ts"), "new");
    await writeFile(join(root, "b.ts"), "operator");
    expect((await run()).exit).toBe(1);
    expect(stderr.join("")).toContain("Remaining: b.ts");
    expect(await readFile(join(root, "b.ts"), "utf8")).toBe("operator");
    await writeFile(join(root, "b.ts"), "old");
    expect((await run("--json")).output.result).toMatchObject({ applied: [{ path: "b.ts" }], alreadyApplied: ["a.ts"] });
    expect((await run("--json")).output.result).toMatchObject({ applied: [], alreadyApplied: ["a.ts", "b.ts"] });
  } finally { await rm(root, { recursive: true, force: true }); }
});
