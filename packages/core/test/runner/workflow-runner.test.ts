import { describe, expect, it } from "vitest";

import type { ActivityArtifactRef } from "../../src/activity.js";
import type { RunnerJournalRecord, RunState } from "../../src/runner/events.js";
import { projectRunState, projectRunner } from "../../src/runner/state-projection.js";
import { RunCheckpointError, RunSuspendedError } from "../../src/runner/suspension.js";
import {
  WorkflowRunner,
  type NodeExecutor,
  type RunHandle,
  type RunnerGraph,
  type RunnerNode,
  type StoredRunDefinition,
} from "../../src/runner/workflow-runner.js";

describe("WorkflowRunner", () => {
  it("blocks at a saved checkpoint and rechecks approval without replaying completed bodies", async () => {
    const storage = new MemoryRuntimeStorage(); let approved = false; let entryCalls = 0;
    const runner = () => createRunner(storage, async ({ node }) => {
      if (node.id === "entry") { entryCalls += 1; return node.id; }
      if (node.id === "a" && !approved) throw new RunCheckpointError("requirements-contract-saved");
      return node.id;
    });
    expect(await runner().start(fiveNodeFanOut(), { runId: "checkpoint", concurrencyLimit: 1 }).result).toBe("BLOCKED");
    expect(projectRunner(storage.records).completed.size).toBe(1);
    expect(await runner().resume("checkpoint").result).toBe("BLOCKED");
    approved = true;
    expect(await runner().resume("checkpoint").result).toBe("COMPLETED");
    expect(entryCalls).toBe(1);
  });

  it.each(["SUSPENDED_BUDGET", "SUSPENDED_RATE_LIMIT"] as const)("preserves shared suspension errors as %s", async (state) => {
    const storage = new MemoryRuntimeStorage();
    const runner = createRunner(storage, async () => { throw new RunSuspendedError({ state, reason: state === "SUSPENDED_BUDGET" ? "budget" : "rate_limit", detail: "Wait for capacity", completedActivityIds: [], resumableWithoutDecision: true }); });
    expect(await runner.start(fiveNodeFanOut(), { runId: "suspension" }).result).toBe(state);
    expect(projectRunState(storage.records)).toBe(state);
  });
  it("resumes a five-node fan-out after three durable completions and runs only two bodies", async () => {
    const storage = new MemoryRuntimeStorage();
    const firstInvocations: string[] = [];
    let successfulBodies = 0;
    const first = createRunner(storage, async ({ node }) => {
      firstInvocations.push(node.id);
      if (successfulBodies === 3) throw new Error("synthetic process death");
      successfulBodies += 1;
      return { nodeId: node.id };
    });

    const failed = first.start(fiveNodeFanOut(), { runId: "resume-run", concurrencyLimit: 1 });
    expect(await failed.result).toBe("FAILED");
    expect(projectRunner(storage.records).completed.size).toBe(3);

    const resumedInvocations: string[] = [];
    const resumed = createRunner(storage, async ({ node }) => {
      resumedInvocations.push(node.id);
      return { nodeId: node.id };
    }).resume("resume-run");
    expect(await resumed.result).toBe("COMPLETED");
    expect(resumedInvocations).toHaveLength(2);
    expect(new Set([...firstInvocations.slice(0, 3), ...resumedInvocations])).toEqual(
      new Set(["entry", "a", "b", "c", "d"]),
    );
    expect(projectRunState(storage.records)).toBe(resumed.state);
  });

  it("emits every node and run transition and obeys the configured concurrency limit", async () => {
    const storage = new MemoryRuntimeStorage();
    let active = 0;
    let maximumActive = 0;
    const runner = createRunner(storage, async ({ node }) => {
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      await Promise.resolve();
      active -= 1;
      return node.id;
    });
    const handle = runner.start(fiveNodeFanOut(), { runId: "events-run", concurrencyLimit: 2 });
    const eventsPromise = collect(handle.events);
    expect(await handle.result).toBe("COMPLETED");
    const events = await eventsPromise;
    expect(maximumActive).toBe(2);
    expect(events.filter((event) => event.t === "node_dispatched")).toHaveLength(5);
    expect(events.filter((event) => event.t === "node_completed")).toHaveLength(5);
    expect(events.filter((event) => event.t === "run_transition").map((event) => event.state))
      .toEqual(["CREATED", "COMPLETED"]);
    expect(projectRunState(storage.records)).toBe(handle.state);
  });

  it("never reports an older live state than a transition already readable from the journal", async () => {
    // A durable append makes the record readable before it resolves (the write is synced
    // after it lands). A status reader in that window must not see the previous state.
    const storage = new MemoryRuntimeStorage();
    const observed: [string, string][] = [];
    const live: { handle?: RunHandle } = {};
    const append = storage.append.bind(storage);
    storage.append = async (record) => {
      await append(record);
      if (record.t === "run_transition") observed.push([record.state, live.handle?.state ?? "CREATED"]);
      await Promise.resolve();
    };
    live.handle = createRunner(storage, async ({ node }) => {
      if (node.id === "a") throw new RunCheckpointError("requirements-contract-saved");
      return node.id;
    }).start(fiveNodeFanOut(), { runId: "state-order", concurrencyLimit: 1 });
    expect(await live.handle.result).toBe("BLOCKED");
    expect(observed).toEqual([["CREATED", "CREATED"], ["BLOCKED", "BLOCKED"]]);
  });

  it("broadcasts the complete live event sequence to every subscriber", async () => {
    const storage = new MemoryRuntimeStorage();
    const handle = createRunner(storage, async ({ node }) => node.id).start(fiveNodeFanOut(), { runId: "broadcast-run" });
    const first = collect(handle.events);
    const second = collect(handle.events);
    expect(await handle.result).toBe("COMPLETED");
    const [firstEvents, secondEvents] = await Promise.all([first, second]);
    expect(firstEvents).toEqual(secondEvents);
    expect(firstEvents.filter(({ t }) => t === "node_completed")).toHaveLength(5);
  });

  it("cancels active fan-out, preserves completions, and remains resumable", async () => {
    const storage = new MemoryRuntimeStorage();
    let releaseBlocked: (() => void) | undefined;
    const blocked = new Promise<void>((resolve) => { releaseBlocked = resolve; });
    const runner = createRunner(storage, async ({ node, signal }) => {
      if (node.id === "entry" || node.id === "a") return node.id;
      await Promise.race([
        blocked,
        new Promise<void>((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true })),
      ]);
      return node.id;
    });
    const handle = runner.start(fiveNodeFanOut(), { runId: "cancel-run", concurrencyLimit: 2 });
    for await (const event of handle.events) {
      if (event.t === "node_completed" && event.nodeId === "a") {
        handle.cancel("operator request");
        break;
      }
    }
    expect(await handle.result).toBe("CANCELLED");
    expect(projectRunState(storage.records)).toBe("CANCELLED");
    const completedBeforeResume = projectRunner(storage.records).completed.size;
    expect(completedBeforeResume).toBe(2);

    releaseBlocked?.();
    const resumedInvocations: string[] = [];
    const resumedRunner = createRunner(storage, async ({ node }) => {
      resumedInvocations.push(node.id);
      return node.id;
    });
    expect((await resumedRunner.planResume("cancel-run")).filter(({ action }) => action === "replay")).toHaveLength(2);
    expect(await resumedRunner.resume("cancel-run").result).toBe("COMPLETED");
    expect(resumedInvocations).toHaveLength(3);
    expect(storage.artifacts.values.size).toBe(5);
  });

  it("records the state of each stage it starts, once for nodes started together, and none for a node it replays", async () => {
    // Observed live (October 25, 2026): an audit read CREATED for its whole discovery, because the runner recorded
    // only its start and its end.
    const storage = new MemoryRuntimeStorage();
    const states = (records: readonly RunnerJournalRecord[]) => records.flatMap((record) => record.t === "run_transition" ? [record.state] : []);
    let failPlanning = true;
    const execute: NodeExecutor = async ({ node }) => { if (node.id === "plan" && failPlanning) throw new Error("synthetic planner failure"); return node.id; };
    expect(await createRunner(storage, execute, phaseOf).start(stagedGraph(), { runId: "phases", concurrencyLimit: 2 }).result).toBe("FAILED");
    expect(states(storage.records)).toEqual(["CREATED", "DISCOVERY_RUNNING", "PEER_REVIEW_RUNNING", "PLANNING", "FAILED"]);
    failPlanning = false;
    const resumed = createRunner(storage, execute, phaseOf).resume("phases");
    expect(await resumed.result).toBe("COMPLETED");
    expect(states(storage.records).slice(5)).toEqual(["CREATED", "PLANNING", "COMPLETED"]);
  });

  it("leaves the state alone while a node runs when the graph has no stage states", async () => {
    const storage = new MemoryRuntimeStorage();
    let during: string | undefined;
    const live: { handle?: RunHandle } = {};
    live.handle = createRunner(storage, async ({ node }) => { if (node.id === "a") during = live.handle?.state; return node.id; }).start(fiveNodeFanOut(), { runId: "no-phases" });
    expect(await live.handle.result).toBe("COMPLETED");
    expect(during).toBe("CREATED");
  });

  it("rejects invalid concurrency explicitly", () => {
    const storage = new MemoryRuntimeStorage();
    const runner = createRunner(storage, async () => null);
    expect(() => runner.start(fiveNodeFanOut(), { runId: "invalid", concurrencyLimit: 0 }))
      .toThrow("concurrencyLimit");
  });
});

function createRunner(
  storage: MemoryRuntimeStorage,
  execute: NodeExecutor,
  stageState?: (node: RunnerNode) => RunState | undefined,
): WorkflowRunner {
  return new WorkflowRunner({
    journal: storage,
    artifacts: storage.artifacts,
    definitions: storage,
    loadRecords: async () => [...storage.records],
    executors: { deterministic: execute, gate: execute },
    ...(stageState === undefined ? {} : { stageState }),
  });
}

/** Two finders side by side, then a merge, then a plan: the shape of an audit. */
function stagedGraph(): RunnerGraph {
  const goal = { objective: "test", doneWhen: [], stopWhen: [], blockedWhen: [] };
  const node = (id: string) => ({ id, kind: "deterministic" as const, label: id, goal });
  return {
    schemaVersion: 1, id: "staged", entryNodeId: "read",
    nodes: [node("read"), node("find-a"), node("find-b"), node("merge"), node("plan")],
    edges: [{ id: "r-a", from: "read", to: "find-a" }, { id: "r-b", from: "read", to: "find-b" }, { id: "a-m", from: "find-a", to: "merge" }, { id: "b-m", from: "find-b", to: "merge" }, { id: "m-p", from: "merge", to: "plan" }],
  };
}

function phaseOf(node: RunnerNode): RunState | undefined {
  return node.id.startsWith("find-") ? "DISCOVERY_RUNNING" : node.id === "merge" ? "PEER_REVIEW_RUNNING" : node.id === "plan" ? "PLANNING" : undefined;
}

function fiveNodeFanOut(): RunnerGraph {
  const goal = { objective: "test", doneWhen: [], stopWhen: [], blockedWhen: [] };
  const node = (id: string) => ({ id, kind: "deterministic" as const, label: id, goal });
  return {
    schemaVersion: 1,
    id: "fan-out",
    entryNodeId: "entry",
    nodes: [{ ...node("entry"), kind: "gate" }, node("a"), node("b"), node("c"), node("d")],
    edges: ["a", "b", "c", "d"].map((to) => ({ id: `entry-${to}`, from: "entry", to })),
  };
}

async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const values: T[] = [];
  for await (const value of iterable) values.push(value);
  return values;
}

class MemoryRuntimeStorage {
  readonly records: RunnerJournalRecord[] = [];
  readonly artifacts = new MemoryArtifacts();
  readonly #definitions = new Map<string, StoredRunDefinition>();

  async append(record: RunnerJournalRecord): Promise<void> {
    this.records.push(record);
  }

  async save(runId: string, definition: StoredRunDefinition): Promise<void> {
    this.#definitions.set(runId, definition);
  }

  async load(runId: string): Promise<StoredRunDefinition> {
    const definition = this.#definitions.get(runId);
    if (definition === undefined) throw new Error(`Missing definition ${runId}`);
    return definition;
  }
}

class MemoryArtifacts {
  readonly values = new Map<string, unknown>();
  #next = 0;

  async put(value: unknown, extension: string): Promise<ActivityArtifactRef> {
    this.#next += 1;
    const hash = this.#next.toString(16).padStart(64, "0");
    this.values.set(hash, value);
    return { hash, byteLength: JSON.stringify(value).length, extension, relativePath: `artifacts/${hash}.${extension}` };
  }

  async get<T>(ref: ActivityArtifactRef): Promise<T> {
    if (!this.values.has(ref.hash)) throw Object.assign(new Error("missing"), { code: "ENOENT" });
    return this.values.get(ref.hash) as T;
  }
}

it.each([0, 1, 2])("records actual discovery execution on resume with %i missing results", async (missing) => {
  const storage = new MemoryRuntimeStorage();
  const first = createRunner(storage, async ({ node }) => {
    if (node.id === "plan") throw new Error("interrupt");
    return node.id;
  }, phaseOf);
  expect(await first.start(stagedGraph(), { runId: "recovery", concurrencyLimit: 2 }).result).toBe("FAILED");
  const finders = ["find-a", "find-b"];
  const removed = finders.slice(0, missing);
  for (const [hash, value] of storage.artifacts.values) if (removed.includes(String(value))) storage.artifacts.values.delete(hash);
  const start = storage.records.length;
  const executions: string[] = [];
  const during: string[] = [];
  const resumed = createRunner(storage, async ({ node }) => {
    executions.push(node.id);
    during.push(...storage.records.slice(start).flatMap((event) => event.t === "run_transition" ? [event.state] : []).slice(-1));
    return node.id;
  }, phaseOf).resume("recovery");
  expect(await resumed.result).toBe("COMPLETED");
  const records = storage.records.slice(start);
  // Parallel finders can start in either order. Planning follows both.
  expect(executions.at(-1)).toBe("plan");
  expect(executions.slice(0, -1).sort()).toEqual(removed);
  expect(during).toEqual([...removed.map(() => "DISCOVERY_RUNNING"), "PLANNING"]);
  expect(records.flatMap((event) => event.t === "run_transition" ? [event.state] : []))
    .toEqual(["CREATED", ...(missing === 0 ? [] : ["DISCOVERY_RUNNING"]), "PLANNING", "COMPLETED"]);
  for (const id of finders) {
    const events = records.filter((event) => "nodeId" in event && event.nodeId === id);
    expect(events).toMatchObject([{ t: "node_dispatched" }, { t: "node_completed", replayed: !removed.includes(id) }]);
  }
});

it("keeps traversal and fan-in activity IDs independent of locale and edge listing order", async () => {
  const graph = stagedGraph();
  const edges = graph.edges.map((edge) => ({ ...edge, id: ({ "r-a": "ch-out", "r-b": "d-out", "a-m": "ch", "b-m": "d" } as Record<string, string>)[edge.id] ?? edge.id }));
  const plan = async (listed: RunnerGraph["edges"]) => {
    const storage = new MemoryRuntimeStorage();
    await storage.save("ordered", { graph: { ...graph, edges: listed }, config: { runId: "ordered", concurrencyLimit: 1 } });
    return createRunner(storage, async () => null).planResume("ordered");
  };
  const original = String.prototype.localeCompare;
  const collate = (reverse: boolean) => function (this: string, other: string): number {
    const a = String(this);
    return (a < other ? -1 : a > other ? 1 : 0) * (reverse ? -1 : 1);
  };
  try {
    String.prototype.localeCompare = collate(false);
    const baseline = await plan(edges);
    String.prototype.localeCompare = collate(true);
    const alternate = await plan(edges);
    const reordered = await plan([...edges].reverse());
    String.prototype.localeCompare = original;
    expect(baseline.map(({ nodeId }) => nodeId)).toEqual(["read", "find-a", "find-b", "merge", "plan"]);
    expect(alternate).toEqual(baseline);
    expect(reordered).toEqual(baseline);
  } finally {
    String.prototype.localeCompare = original;
  }
});
