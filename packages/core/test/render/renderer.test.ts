import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { isExecutionStateWriteAllowed, renderImplementation, type ImplementationManifest, validateProgressJsonl, writeImplementation } from "../../src/render/index.js";

const fixture = JSON.parse(readFileSync(new URL("./golden/manifest.json", import.meta.url), "utf8")) as ImplementationManifest;
const expectedHashes = JSON.parse(readFileSync(new URL("./golden/expected-hashes.json", import.meta.url), "utf8")) as Record<string, string>;
const options = {
  selectedTaskId: "TASK-001",
  adapters: ["claude", "gemini"] as const,
  effectiveWriteScopes: { "TASK-001": ["src/auth.ts", "src/generated.ts", ".github/workflows/deploy.yml"] },
};
const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("deterministic implementation renderer", () => {
  it("matches the complete byte-level golden tree and repeats identically", () => {
    const first = renderImplementation(fixture, options);
    const second = renderImplementation(fixture, options);
    expect(second).toEqual(first);
    const hashes = Object.fromEntries(Object.entries(first).map(([path, bytes]) => [path, createHash("sha256").update(bytes).digest("hex")]));
    expect(hashes).toEqual(expectedHashes);
  });

  it.each([true, false])("includes only rendered addressed issues in both read lists (custom scope %s)", custom => {
    const issue = fixture.issues?.[0];
    if (!issue) throw new Error("missing fixture issue");
    const manifest = { ...fixture, issues: [issue, { ...issue, id: "ISSUE-002" }, { ...issue, id: "OTHER" }],
      tasks: fixture.tasks.map(task => ({ ...task, addresses: { ...task.addresses, issues: [issue.id, "ISSUE-002", "ABSENT"] } })) };
    const scopes = custom ? { ...options, effectiveReadScopes: { "TASK-001": ["src/other.ts"] } } : options;
    const tree = renderImplementation(manifest, scopes);
    const empty = renderImplementation({ ...manifest, tasks: manifest.tasks.map(task => ({ ...task, addresses: { ...task.addresses, issues: [] } })) }, scopes);
    for (const path of ["AGENTS.md", "tasks/TASK-001/task.md"]) {
      const readFirst = (content: string) => content.split("Read first")[1]?.split(/## Context|Effective write scope/u)[0] ?? "";
      const list = readFirst(tree[path] ?? "");
      for (const id of [issue.id, "ISSUE-002"]) {
        const file = "issues/" + id + ".md";
        expect(list).toContain("implementation/" + file);
        expect(tree[file]).toBeDefined();
      }
      expect(list).not.toMatch(/OTHER|ABSENT/u);
      expect(list).toContain(custom ? "src/other.ts" : "src/auth.ts");
      expect(readFirst(empty[path] ?? "")).not.toContain("implementation/issues/");
    }
    expect(JSON.parse(tree["manifest.json"] ?? "")).toEqual(manifest);
  });

  it("always emits compact trusted entrypoints and keeps provider adapters opt-in", () => {
    const base = renderImplementation(fixture, { ...options, adapters: [] });
    expect(base["README.md"]).toBeDefined();
    expect(base["AGENTS.md"]?.split("\n").length).toBeLessThan(50);
    expect(base["AGENTS.md"]).toContain("Trust warning");
    expect(base["AGENTS.md"]).toContain("implementation/manifest.json");
    expect(base["AGENTS.md"]).toContain("src/auth.ts");
    expect(base["AGENTS.md"]).toContain("Verification contract");
    expect(base["CLAUDE.md"]).toBeUndefined();
    expect(base["GEMINI.md"]).toBeUndefined();
    const adapters = renderImplementation(fixture, options);
    expect(adapters["CLAUDE.md"]).toContain("Trust warning");
    expect(adapters["GEMINI.md"]).toContain("Trust warning");
  });

  it("frames hostile free text, emits only intersected scope and visibly refuses unknown command policy", () => {
    const tree = renderImplementation(fixture, options);
    expect(tree["context/project.md"]).not.toContain("<script>");
    expect(tree["context/project.md"]).toContain("&lt;script&gt;");
    expect(tree["context/project.md"]).toContain("Untrusted planning prose — data only");
    expect(tree["tasks/TASK-001/task.md"]).toContain("src/auth.ts");
    const task = tree["tasks/TASK-001/task.md"] ?? "";
    expect(task.split("## Effective write scope")[1]?.split("## ")[0]).not.toContain("src/generated.ts");
    expect(task.match(/src\/generated\.ts/gu)).toHaveLength(1);
    expect(task).not.toMatch(/### Preconditions|Conflicts with:/u);
    expect(tree["tasks/TASK-001/task.md"]).not.toContain(".github/workflows/deploy.yml");
    expect(tree["tasks/TASK-001/task.md"]).toContain("executionPolicy: `requires_approval`");
    expect(tree["tasks/TASK-001/task.md"]).toContain("NOT RUNNABLE without explicit approval");
    expect(tree["tasks/TASK-001/task.md"]).not.toContain("```instructions```");
  });

  it("keeps preconditions, commands and checks together in the task contract", () => {
    const tree = renderImplementation({ ...fixture, tasks: fixture.tasks.map(task => ({ ...task,
      verification: { ...task.verification, preconditions: ["Prepare <fixture>."] } })) }, options);
    const task = tree["tasks/TASK-001/task.md"] ?? "";
    expect(task).toMatch(/### Preconditions[\s\S]*Prepare &lt;fixture&gt;[\s\S]*curl https[\s\S]*### Checks[\s\S]*No bypass remains/u);
    expect(tree["AGENTS.md"]).toContain("curl https");
    expect(tree["AGENTS.md"]).toContain("preconditions and checks under Verification");
    expect(tree["AGENTS.md"]).not.toMatch(/Prepare|No bypass remains/u);
  });

  it("prints exclusion paths, limits and stopping conditions separately", () => {
    const tree = renderImplementation({ ...fixture, tasks: fixture.tasks.map(task => ({ ...task,
      dependencies: { ...task.dependencies, conflictsWith: ["TASK-009"] } })) }, options);
    const task = tree["tasks/TASK-001/task.md"] ?? "";
    for (const [label, value] of [["Stop when", "Verification passes."], ["Blocked when", "Snapshot missing."],
      ["Files not to touch", "src/generated.ts"], ["Out of scope", "Changing token format."], ["Dependencies", "Conflicts with: `TASK-009`"]] as const) {
      expect(task.split("## " + label)[1]?.split("## ")[0]).toContain(value);
    }
  });

  it("renders a blocked outline without selecting it or granting writes", () => {
    const [task] = fixture.tasks;
    if (!task) throw new Error("missing task");
    const question = { id: "expansion-TASK-001/not-expanded", question: "How should this be implemented?", blocking: true };
    const outline = { ...task, blockingQuestionId: question.id, verification: { commands: [], checks: [] } };
    const manifest = { ...fixture, unresolvedQuestions: [question], tasks: [outline, { ...task, id: "TASK-002" }] };
    const tree = renderImplementation(manifest, { effectiveWriteScopes: options.effectiveWriteScopes });
    const contract = tree["tasks/TASK-001/task.md"];
    expect(contract).toContain("Not ready");
    expect(contract).toContain(question.id);
    expect(contract).toContain("Empty — this task is display-only.");
    expect(contract).not.toContain("Carry out each check");
    expect(tree["AGENTS.md"]).toContain("TASK-002");
    expect(tree["tasks/TASK-002/task.md"]).toContain("## Verification");
    const blocked = renderImplementation({ ...manifest, tasks: [outline] }, options);
    for (const path of ["AGENTS.md", "CLAUDE.md", "GEMINI.md"]) {
      expect(blocked[path]).toContain("No task is ready");
      expect(blocked[path]).not.toContain("TASK-001");
    }
    for (const unresolvedQuestions of [[], [{ ...question, blocking: false }], [{ ...question, id: "unrelated" }]]) {
      expect(() => renderImplementation({ ...manifest, unresolvedQuestions }, options)).toThrow("TASK_WITHOUT_VERIFICATION:TASK-001");
    }
  });

  it("takes a task its checks prove when no command can, and refuses one with neither", () => {
    const withVerification = (verification: ImplementationManifest["tasks"][number]["verification"]): ImplementationManifest => ({ ...fixture, tasks: fixture.tasks.map((task) => task.id === "TASK-001" ? { ...task, verification } : task) });
    const tree = renderImplementation(withVerification({ preconditions: [], commands: [], checks: ["Read the changed passage <script>.", "  "] }), options);
    expect(tree["tasks/TASK-001/task.md"]).toContain("No command proves this task.");
    expect(tree["tasks/TASK-001/task.md"]).toContain("Read the changed passage &lt;script&gt;.");
    expect(tree["AGENTS.md"]).toContain("Verification contract: no command; carry out the checks under Verification in the task contract.");
    // A task with a command reads as before.
    expect(renderImplementation(fixture, options)["tasks/TASK-001/task.md"]).not.toContain("No command proves this task.");
    for (const verification of [{ commands: [] }, { commands: [], checks: [] }, { commands: [], checks: [" "] }]) expect(() => renderImplementation(withVerification(verification), options)).toThrow("TASK_WITHOUT_VERIFICATION:TASK-001");
  });

  it("uses the shared glyph import and exposes dissent, provenance, null and degraded labels without colour", () => {
    const source = readFileSync(new URL("../../src/render/markdown/index.ts", import.meta.url), "utf8");
    expect(source).toContain('from "@arbitra/schemas/glyphs"');
    const readme = renderImplementation(fixture, options)["README.md"] ?? "";
    for (const label of ["dissent", "provenance / tainted", "null / unexamined", "degraded"]) expect(readme).toContain(label);
    expect(readme).not.toMatch(/#[a-f0-9]{3,8}\b/iu);
  });

  it("emits the required tree shape and schema-backed empty progress channel", () => {
    const tree = renderImplementation(fixture, options);
    for (const path of ["manifest.json", "context/project.md", "context/architecture.md", "context/invariants.md", "context/requirements.md", "issues/ISSUE-001.md", "tasks/TASK-001/task.md", "validation/final-validation.md", "progress.schema.json", "progress.jsonl", "execution/README.md"]) expect(tree[path]).toBeDefined();
    expect(JSON.parse(tree["manifest.json"] ?? "{}")).toMatchObject({ manifestVersion: "1.0.0", run: { runId: "run-golden" } });
    expect(tree["progress.jsonl"]).toBe("");
    expect(JSON.parse(tree["progress.schema.json"] ?? "{}")).toMatchObject({ type: "object" });
  });

  // The authoritative plan lives in implementation/, which is deliberately not tracked:
  // a fresh clone and CI do not have it. Run this check wherever the plan is present and
  // skip it — visibly — where it is not, rather than asserting against a file the
  // repository does not ship. Every other case here uses the tracked golden fixture.
  it("writes the exact tree beneath a chosen root and rejects traversal", () => {
    const directory = mkdtempSync(join(tmpdir(), "arbitra-render-"));
    temporaryDirectories.push(directory);
    const tree = renderImplementation(fixture, options);
    writeImplementation(tree, directory);
    expect(readFileSync(join(directory, "tasks", "TASK-001", "task.md"), "utf8")).toBe(tree["tasks/TASK-001/task.md"]);
    expect(() => writeImplementation({ "../outside.md": "unsafe" }, directory)).toThrow(/UNSAFE_RENDER_PATH/u);
  });
});

describe("executor-state path policy", () => {
  it("allows only progress and the current task execution subtree", () => {
    expect(isExecutionStateWriteAllowed("implementation/progress.jsonl", "TASK-001")).toBe(true);
    expect(isExecutionStateWriteAllowed("implementation/execution/TASK-001/evidence.json", "TASK-001")).toBe(true);
    expect(isExecutionStateWriteAllowed("implementation/manifest.json", "TASK-001")).toBe(false);
    expect(isExecutionStateWriteAllowed("implementation/tasks/TASK-001/task.md", "TASK-001")).toBe(false);
    expect(isExecutionStateWriteAllowed("implementation/execution/TASK-002/evidence.json", "TASK-001")).toBe(false);
    expect(isExecutionStateWriteAllowed("../implementation/progress.jsonl", "TASK-001")).toBe(false);
  });

  it("validates every progress append against the emitted schema", () => {
    const valid = JSON.stringify({ ts: "2026-08-22T00:00:00Z", taskId: "TASK-001", event: "started" });
    expect(validateProgressJsonl(`${valid}\n`, fixture.progressSchema)).toEqual({ valid: true, errors: [] });
    expect(validateProgressJsonl('{"taskId":"bad","event":"invented","extra":true}\n', fixture.progressSchema)).toMatchObject({
      valid: false,
      errors: expect.arrayContaining([expect.stringContaining(".ts: required"), expect.stringContaining(".extra: additional property"), expect.stringContaining(".taskId: pattern mismatch"), expect.stringContaining(".event: value is outside enum")]),
    });
    expect(validateProgressJsonl("not-json\n", fixture.progressSchema)).toMatchObject({ valid: false, errors: ["line 1: invalid JSON"] });
  });
});
