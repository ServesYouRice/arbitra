import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { agentInstructionsInput, isAgentInstructionFile } from "../src/agent-instructions.js";
import { agentInstructionPaths, snapshotRepository, splitSourceText, type SourceFile } from "../src/repository.js";

const fileOf = (path: string, text: string): SourceFile => ({ path, byteLength: Buffer.byteLength(text), ...splitSourceText(text) });

describe("the project's instructions for coding agents", () => {
  it("are found by name in any case, AGENTS.md and CLAUDE.md in any folder, and Copilot's only where Copilot reads them", () => {
    expect(["AGENTS.md", "agents.md", "Agents.MD", "claude.md", "CLAUDE.md", "packages/api/Claude.md", ".cursorrules", "app/.CursorRules",
      ".github/copilot-instructions.md", ".GitHub/Copilot-Instructions.md", ".github/instructions/api.instructions.md", ".github/instructions/web/forms.Instructions.md"].filter(isAgentInstructionFile))
      .toHaveLength(12);
    expect(["README.md", "docs/agents.md.bak", "CLAUDE.local.md", "my-agents.md", "copilot-instructions.md", "docs/copilot-instructions.md", ".github/instructions/notes.md", "src/agents.ts"].filter(isAgentInstructionFile)).toEqual([]);
  });

  it("are sent nearest the root first, within their room: a file that does not fit is cut at a line, and the rest are named", () => {
    const root = fileOf("CLAUDE.md", "one\ntwo\nthree");
    const nested = fileOf("packages/api/AGENTS.md", "four\nfive\nsix\nseven");
    const deeper = fileOf("packages/api/src/agents.md", "eight");
    expect(agentInstructionsInput([deeper, nested, root], 1_000)).toEqual({ instructionFiles: [
      { path: "CLAUDE.md", text: "one\ntwo\nthree", totalLines: 3 }, { path: "packages/api/AGENTS.md", text: "four\nfive\nsix\nseven", totalLines: 4 }, { path: "packages/api/src/agents.md", text: "eight", totalLines: 1 },
    ] });
    // "one\ntwo\nthree\n" is 14 bytes, "four\nfive\n" 10 more: "six" does not fit.
    expect(agentInstructionsInput([deeper, nested, root], 24)).toEqual({ instructionFiles: [
      { path: "CLAUDE.md", text: "one\ntwo\nthree", totalLines: 3 }, { path: "packages/api/AGENTS.md", text: "four\nfive", totalLines: 4, linesSent: 2 },
    ], notSentForRoom: ["packages/api/src/agents.md"] });
    expect(agentInstructionsInput([])).toBeNull();
  });

  it("have their secrets redacted before a finder is sent them", () => {
    const input = agentInstructionsInput([fileOf("AGENTS.md", "Deploy with:\napi_key = \"sk-live-abcdefghijklmnopqrstuvwx\"")]);
    expect(JSON.stringify(input)).not.toContain("sk-live-abcdefghijklmnopqrstuvwx");
    expect(input?.instructionFiles[0]?.text).toContain("Deploy with:");
  });

  it("are read into a snapshot only when its scope asks, from the whole project, and never audited as its files", async () => {
    const root = await mkdtemp(join(tmpdir(), "arbitra-agent-instructions-"));
    try {
      const names = ["claude.md", "AGENTS.MD", "app.ts", "packages/api/Agents.md", "packages/api/server.ts", ".cursorrules", ".github/copilot-instructions.md", "tests/CLAUDE.md", "README.md"];
      for (const name of names) { await mkdir(join(root, name, ".."), { recursive: true }); await writeFile(join(root, name), `${name}\n`); }
      const plain = await snapshotRepository(root, 50, { scope: { kind: "repository" } });
      expect(plain.instructions).toBeUndefined();
      const read = await snapshotRepository(root, 50, { scope: { kind: "repository", agentInstructions: true, exclude: ["tests"] } });
      expect(read.files.map(({ path }) => path)).toEqual(["app.ts", "packages/api/server.ts"]);
      expect(read.instructions?.map(({ path }) => path)).toEqual([".cursorrules", "AGENTS.MD", "claude.md", ".github/copilot-instructions.md", "packages/api/Agents.md"]);
      expect(read.instructions?.[2]?.lines).toEqual(["claude.md", ""]);
      // A folders scope still reads the root's, which speak for every folder.
      const folder = await snapshotRepository(root, 50, { scope: { kind: "module", modules: ["packages/api"], agentInstructions: true } });
      expect(folder.files.map(({ path }) => path)).toEqual(["packages/api/server.ts"]);
      expect(folder.instructions?.map(({ path }) => path)).toContain("claude.md");
      // Found for New run whether or not the scope sends them.
      expect(await agentInstructionPaths(root, { kind: "repository" })).toEqual([".cursorrules", "AGENTS.MD", "claude.md", ".github/copilot-instructions.md", "tests/CLAUDE.md", "packages/api/Agents.md"]);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});
