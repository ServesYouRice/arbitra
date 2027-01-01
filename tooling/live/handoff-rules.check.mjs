import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

const task = {
  id: "TASK-001", dependencies: { dependsOn: [] },
  scope: { likelyFiles: ["a.js", "private.js"] }, filesNotToTouch: ["private.js"],
  verification: { commands: [{ command: "fixture\ncheck\u001b", expectedExitCode: 0, executionPolicy: "allowlisted" }] },
};

test("the handoff stops before executable discovery unless the exact preview is approved", t => {
  // Copy only the entry point and its rules. No real CLI, credentials, checkout or provider.
  const root = mkdtempSync(join(tmpdir(), "handoff-preview-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (path, text) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  write("package.json", '{"type":"module"}');
  write(".runs/live/work/sample/repo/placeholder", "");
  const evidence = ".runs/live/work/sample/handoff/old";
  write(evidence, "kept");
  write("packages/core/dist/src/render/index.js", "export {};");
  write("packages/providers/dist/src/transports/cli/support.js", "export const requireCliTransportSupport = () => null;");
  write("packages/providers/dist/src/transports/cli/discovery.js", 'export function resolveCliExecutable() { throw new Error("FIXTURE_DISCOVERY"); }');
  const content = JSON.stringify({ "manifest.json": JSON.stringify({ tasks: [task] }) });
  write("apps/cli/dist/src/bin.js", "console.log(" + JSON.stringify(JSON.stringify({ result: { artifacts: { implementation: { content } } } })) + ");");
  mkdirSync(join(root, "tooling/live"), { recursive: true });
  for (const file of ["handoff.mjs", "handoff-rules.mjs"]) {
    const source = new URL(file, import.meta.url);
    if (existsSync(source)) copyFileSync(source, join(root, "tooling/live", file));
  }
  const run = (...args) => spawnSync(process.execPath, ["tooling/live/handoff.mjs", "sample", "run", ...args], { cwd: root, env: {}, encoding: "utf8" });
  const preview = run("--model", "fixture");
  assert.notEqual(preview.status, 0);
  assert.doesNotMatch(preview.stderr, /FIXTURE_DISCOVERY/u);
  const { grants, digest } = JSON.parse(preview.stdout);
  assert.deepEqual(grants, [{ taskId: task.id, write: ["a.js"], commands: task.verification.commands }]);
  assert.match(digest, /^[a-f0-9]{64}$/u);
  assert.ok(!preview.stdout.includes("\u001b"));
  const stale = run("--approve", "0".repeat(64), "--model", "fixture");
  assert.notEqual(stale.status, 0);
  assert.equal(stale.stdout, preview.stdout);
  assert.doesNotMatch(stale.stderr, /FIXTURE_DISCOVERY/u);
  for (const args of [["--unknown"], ["--model"], ["--approve"], ["--model", "--approve", digest], ["--approve", digest, "--approve", digest]]) {
    const invalid = run(...args);
    assert.equal(invalid.status, 2);
    assert.match(invalid.stderr, /usage:/u);
  }
  assert.match(run("--model", "fixture", "--approve", digest).stderr, /FIXTURE_DISCOVERY/u);
  assert.match(run("--approve", digest, "--model", "fixture").stderr, /FIXTURE_DISCOVERY/u);
  assert.equal(readFileSync(join(root, evidence), "utf8"), "kept");

  // Exercise the approved loop with every subprocess replaced, including git and the shell.
  const entry = "tooling/live/handoff.mjs";
  const isolated = readFileSync(join(root, entry), "utf8").replace('"node:child_process"', '"./stub.mjs"');
  assert.ok(!isolated.includes("node:child_process"));
  write(entry, isolated);
  write("tooling/live/fixture-repo/a.js", "");
  write("tooling/live/stub.mjs", `
    import { appendFileSync } from "node:fs";
    export const execFileSync = program => program === "git" ? "" : ${JSON.stringify(JSON.stringify({ result: { artifacts: { implementation: { content } } } }))};
    export function spawnSync(program, args, options) {
      appendFileSync("calls", JSON.stringify({ program, args, prompt: options?.input }) + "\\n");
      return { status: 0, stdout: "{}" };
    }
  `);
  write("packages/providers/dist/src/transports/cli/discovery.js", 'export const resolveCliExecutable = () => ({ found: true, executable: { command: "stub", prefixArguments: [] } });');
  write("packages/core/dist/src/render/index.js", `
    import { mkdirSync, writeFileSync } from "node:fs";
    export const renderImplementation = () => ({});
    export function writeImplementation(tree, path) {
      mkdirSync(path);
      writeFileSync(path + "/progress.jsonl", tree["progress.jsonl"]);
    }
  `);
  const approved = run("--approve", digest, "--model", "fixture");
  assert.equal(approved.status, 0, approved.stderr);
  const calls = readFileSync(join(root, "calls"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  const command = task.verification.commands[0].command;
  assert.deepEqual(calls.map(call => call.program), ["stub", command]);
  const [agent] = calls;
  assert.equal(agent.args[agent.args.indexOf("--model") + 1], "fixture");
  assert.ok(agent.prompt.includes(JSON.stringify([command])));
  assert.ok(agent.args[agent.args.indexOf("--allowedTools") + 1].endsWith(`Bash(${command})`));
});

test("approval binds the run and every ordered grant field", async () => {
  const { taskGrant, approvalDigest } = await import("./handoff-rules.mjs");
  const grant = taskGrant(task);
  const [command] = grant.commands;
  const digest = approvalDigest("run", [grant]);
  assert.notEqual(approvalDigest("other", [grant]), digest);
  for (const change of [{ taskId: "other" }, { write: ["new.js"] }, ...[
    { command: "other" }, { expectedExitCode: 1 }, { executionPolicy: "requires_approval" },
  ].map(patch => ({ commands: [{ ...command, ...patch }] }))]) {
    assert.notEqual(approvalDigest("run", [{ ...grant, ...change }]), digest);
  }
  const other = { taskId: "other", write: [], commands: [] };
  assert.notEqual(approvalDigest("run", [grant, other]), approvalDigest("run", [other, grant]));
});
