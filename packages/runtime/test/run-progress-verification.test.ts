import { describe, expect, it } from "vitest";
import type { RunEvent } from "@arbitra/core/runner/events.js";
import type { RunnerGraph } from "@arbitra/core/runner/workflow-runner.js";
import { digestArtifact, needsDigest, summariseProgress, type ProgressDescriptor, type ProgressInput } from "../src/run-progress.js";

const runId = "run-check";
const node = (id: string, kind: RunnerGraph["nodes"][number]["kind"]) => ({ id, kind, label: id, goal: id });
const graph: RunnerGraph = { schemaVersion: 1, id: "audit-balanced", entryNodeId: "preflight",
  nodes: [node("preflight", "deterministic"), node("auditor-a", "model"), node("consensus", "loop"), node("verification", "subgraph"), node("planner", "model")],
  edges: [{ id: "p-a", from: "preflight", to: "auditor-a" }, { id: "a-c", from: "auditor-a", to: "consensus" }, { id: "c-v", from: "consensus", to: "verification" }, { id: "v-p", from: "verification", to: "planner" }] };
const at = (minutes: number) => new Date(Date.UTC(2026, 11, 11, 9, 0) + minutes * 60_000).toISOString();
const events: RunEvent[] = [{ t: "run_transition", runId, state: "CREATED", at: at(0) }, { t: "node_dispatched", runId, nodeId: "verification", activityId: "v", at: at(30) }];
const hex = (seed: number, length = 64) => seed.toString(16).padStart(length, "0");
const GROUP = `verification/group/${hex(7, 24)}/questions`;
/** A turn's recorded answer, as ModelActivities files it: a last turn asks for no tool; an earlier one reads the project. */
const turn = (toolCalls: number, refusal: string | null = null) => ({ fingerprint: "f", replayIdentity: "r",
  value: { text: toolCalls === 0 && refusal === null ? "{\"outcome\":\"CONFIRMED\"}" : "", toolCalls: Array.from({ length: toolCalls }, (_, index) => ({ id: `t${index}`, name: "read_file", arguments: {} })), refusal, usage: { inputTokens: 10, outputTokens: 20 } } });
const merged = (ids: readonly string[]) => ({ board: { candidates: {} }, consensus: { round: 1, candidates: ids.map((candidateId) => ({ candidateId, outcome: "needs_verification", supportCount: 1 })) } });

/** The records of a check part way through: the merged issues, those left out, the groups and each question's turns. */
function records(): { readonly descriptors: ProgressDescriptor[]; readonly contents: Map<string, unknown> } {
  const descriptors: ProgressDescriptor[] = []; const contents = new Map<string, unknown>();
  const put = (kind: string, content: unknown, nodeId: string | null = null) => { const artifactId = `${kind}-${hex(descriptors.length, 16)}`; descriptors.push({ artifactId, kind, nodeId }); contents.set(artifactId, content); };
  put("consensus-state", merged(["C-1", "C-2", "C-3", "C-4", "C-5", "C-6", "C-7"]));
  put("verification-below-plan-scope", { minimumSeverity: "medium", candidateIds: ["C-7"] });
  put("verification-groups", [{ candidateIds: ["C-1"], activityId: "verification/C-1/question" }, { candidateIds: ["C-2"], activityId: "verification/C-2/question" }, { candidateIds: ["C-3", "C-4"], activityId: GROUP },
    { candidateIds: ["C-5"], activityId: "verification/C-5/question" }, { candidateIds: ["C-6"], activityId: "verification/C-6/question" }]);
  let activity = 0;
  const answer = (nodeId: string, content: unknown) => put(`model-activity-${hex(activity += 1)}`, content, nodeId);
  // C-1 read a file, then answered. C-2 is still reading.
  answer("verification/C-1/question/turn-0", turn(1)); answer("verification/C-1/question/turn-1", turn(0));
  answer("verification/C-2/question/turn-0", turn(2));
  // C-3 and C-4 were asked together, and answered together.
  answer(`${GROUP}/turn-0`, turn(0));
  // C-5 stopped at its output ceiling and was asked again at a raised one, whose reply was repaired.
  answer("verification/C-5/question/higher-ceiling/repair-1/turn-0", turn(0));
  // C-6's provider declined it: no answer, and the issue stays open.
  answer("verification/C-6/question/turn-0", turn(0, "declined"));
  // A rejected merge asked again place by place, a second opinion and a variant's question follow other questions.
  answer("verification/C-1/place/0123456789abcdef/turn-0", turn(0)); answer("verification/C-2/second-opinion/turn-0", turn(0));
  answer("verification/V-1/question/turn-0", turn(0));
  // Its trace is filed under the same activity, and is not an answer.
  put(`model-activity-${hex(1)}-trace`, { activityId: "verification/C-2/question/turn-0", attempts: [] }, "verification/C-2/question/turn-0");
  return { descriptors, contents };
}

async function progressOf(descriptors: readonly ProgressDescriptor[], contents: ReadonlyMap<string, unknown>, overrides: Partial<ProgressInput> = {}, read: string[] = []) {
  return summariseProgress({ runId, state: "VERIFYING", live: true, now: at(40), events, graph, traces: [], descriptors,
    configuration: { models: { "auditor-a": { modelId: "claude-opus-5-5" } }, workflow: { modelExecution: { planScope: { minimumSeverity: "medium" } } }, verification: { belowPlanScope: "skip" } },
    digest: async (descriptor) => { read.push(descriptor.nodeId ?? descriptor.kind); return digestArtifact(descriptor.kind, contents.get(descriptor.artifactId), descriptor.nodeId ?? null); }, ...overrides });
}

describe("how far the check of each issue has got, read from its records", () => {
  it("counts each issue put to the check once its own question, or its group's, has its last turn", async () => {
    const { descriptors, contents } = records();
    const read: string[] = [];
    const progress = await progressOf(descriptors, contents, {}, read);
    // Six of the seven merged issues are put to the check (C-7 is below the plan's minimum); C-1, C-3, C-4 and C-5 have answers.
    expect(progress.verification).toEqual({ checked: 4, total: 6 });
    // A place asked again, a second opinion and a variant's question are not read: they answer no first question of this check.
    expect(read.filter((id) => /place|second-opinion|V-1/u.test(id))).toEqual([]);
  });

  it("reads no turn of a question it has already counted", async () => {
    const { descriptors, contents } = records();
    // A question repaired after its answer was rejected answered twice; the second answer is not read.
    descriptors.push({ artifactId: "model-activity-repair", kind: `model-activity-${hex(99)}`, nodeId: "verification/C-1/question/repair-1/turn-0" });
    contents.set("model-activity-repair", turn(0));
    const read: string[] = [];
    expect((await progressOf(descriptors, contents, {}, read)).verification).toEqual({ checked: 4, total: 6 });
    expect(read).not.toContain("verification/C-1/question/repair-1/turn-0");
  });

  it("counts every merged issue when the run leaves none out", async () => {
    const { descriptors, contents } = records();
    const progress = await progressOf(descriptors.filter(({ kind }) => kind !== "verification-below-plan-scope"), contents, { configuration: { workflow: { modelExecution: {} }, verification: {} } });
    expect(progress.verification).toEqual({ checked: 4, total: 7 });
  });

  it("says nothing while its records cannot say it", async () => {
    const { descriptors, contents } = records();
    // Before the merged issues are recorded, there is no total.
    expect((await progressOf(descriptors.filter(({ kind }) => kind !== "consensus-state"), contents)).verification).toBeNull();
    // A run that leaves issues out, before it records which: every merged issue would be a total the check does not have.
    expect((await progressOf(descriptors.filter(({ kind }) => kind !== "verification-below-plan-scope"), contents)).verification).toBeNull();
    // Once the check's results are recorded, its verdicts say what came of each issue.
    expect((await progressOf([...descriptors, { artifactId: "verification-results-1", kind: "verification-results", nodeId: null }], contents)).verification).toBeNull();
    // A scripted run makes no model call, so no question of it has a turn.
    expect((await progressOf(descriptors, contents, { configuration: undefined })).verification).toBeNull();
    // A record of merged issues in a shape this does not read is no total either.
    const unreadable = new Map(contents); unreadable.set(descriptors[0]?.artifactId ?? "", { board: {} });
    expect((await progressOf(descriptors, unreadable)).verification).toBeNull();
  });

  it("reads, of the activities' answers, only the turns of verification questions", () => {
    expect(needsDigest(`model-activity-${hex(1)}`, "verification/C-1/question/turn-0")).toBe(true);
    expect(needsDigest(`model-activity-${hex(1)}`, `${GROUP}/turn-2`)).toBe(true);
    expect(needsDigest(`model-activity-${hex(1)}`, "auditor-a/scope-0b908bfe7c26ba1e39d3e593/discovery/turn-0")).toBe(false);
    expect(needsDigest(`model-activity-${hex(1)}`, "verification/C-1/second-opinion/turn-0")).toBe(false);
    expect(needsDigest(`model-activity-${hex(1)}-input`, "verification/C-1/question/turn-0")).toBe(false);
    expect(["consensus-state", "verification-below-plan-scope", "verification-groups"].every((kind) => needsDigest(kind))).toBe(true);
    expect(digestArtifact(`model-activity-${hex(1)}`, turn(0), "verification/C-1/question/turn-0")).toEqual({ kind: "turn", answered: true });
    expect(digestArtifact(`model-activity-${hex(1)}`, turn(1), "verification/C-1/question/turn-0")).toEqual({ kind: "turn", answered: false });
  });
});
