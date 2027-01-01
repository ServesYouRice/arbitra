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

/** Read only the agent's append. A later verification command cannot certify completion. */
function progressProblem(taskId, previous, current) {
  if (current === null) return "missing progress";
  if (!current.startsWith(previous)) return "earlier progress rewritten";
  const appended = current.slice(previous.length);
  if (previous && !previous.endsWith("\n") && !/^\r?\n/u.test(appended)) return "progress not appended on a new line";
  let latest;
  for (const line of appended.split(/\r?\n/u)) {
    if (!line.trim()) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { return "malformed progress"; }
    if (typeof entry?.taskId !== "string" || !entry.taskId.trim() || !["pending", "in_progress", "completed", "blocked"].includes(entry.status)) return "invalid progress entry";
    if (entry.issues !== undefined && (!Array.isArray(entry.issues) || entry.issues.some(issue =>
      !["fixed", "not_reproducible", "no_change_needed", "blocked"].includes(issue?.result)))) return "invalid issue results";
    if (entry.taskId === taskId) latest = entry;
  }
  if (!latest) return "missing task progress";
  if (latest.status !== "completed") return `task status: ${latest.status}`;
  if (latest.issues?.some(issue => issue.result === "blocked")) return "blocked issue";
  return null;
}

export function taskOutcome(result, previous, current) {
  const reasons = [];
  if (!result.contractPreserved) reasons.push("handoff contract changed");
  if (result.outsideGrant.length) reasons.push("edits outside grant");
  if (result.agent.exitCode !== 0) reasons.push("agent exit failed");
  if (result.agent.isError !== false) reasons.push("missing or unsuccessful agent reply");
  const problem = progressProblem(result.taskId, previous, current);
  if (problem) reasons.push(problem);
  if (result.verification.some(({ exitCode, expectedExitCode }) => !Number.isInteger(exitCode) || exitCode !== expectedExitCode)) reasons.push("verification failed");
  if (reasons.length) return { outcome: "refused", reasons };
  if (!result.verification.length) return { outcome: "needs_review", reasons: ["no verification command ran"] };
  return { outcome: "accepted", reasons };
}
