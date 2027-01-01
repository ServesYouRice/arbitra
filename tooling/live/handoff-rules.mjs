import { createHash } from "node:crypto";

export function taskGrant(task) {
  const excluded = new Set(task.filesNotToTouch ?? []);
  const write = task.scope.likelyFiles.filter(path => !excluded.has(path));
  const commands = task.verification.commands.map(({ command, expectedExitCode, executionPolicy }) =>
    ({ command, expectedExitCode, executionPolicy: executionPolicy ?? "requires_approval" }));
  return { taskId: task.id, write, commands };
}

export function approvalDigest(runId, grants) {
  return createHash("sha256").update(JSON.stringify({ runId, grants })).digest("hex");
}
