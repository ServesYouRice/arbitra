import { createHash } from "node:crypto";
import { canonicalJson } from "@arbitra/core/config/config-store.js";
import { WritePartitions, type WriteLease } from "@arbitra/security/write-partitions";
import { type RepositorySnapshot, fileContent } from "./repository.js";
import { RunStore } from "./run-store.js";
import { MAX_FILE_BYTES, MAX_SNAPSHOT_BYTES, TestingWorktree, type TestingFileUpdate, type TestingWorktreeHandle } from "./testing-worktree.js";

interface WriteRecord {
  readonly operationId: string; readonly taskId: string; readonly partitionId: string; readonly path: string;
  readonly beforeHash: string | null; readonly afterHash: string;
  readonly state: "reserved" | "completed" | "interrupted";
}
interface WorkspaceRecord {
  readonly version: 1; readonly baseline: readonly { path: string; hash: string }[];
  readonly state: "reserved" | "prepared" | "ready" | "closed";
  readonly handle?: TestingWorktreeHandle;
  readonly writes: readonly WriteRecord[];
}
const ARTIFACT = "testing-workspace";
const MAX_WRITES = 256;
type Operation = TestingFileUpdate & { readonly operationId: string };
type WriteResult = Pick<WriteRecord, "path" | "beforeHash" | "afterHash"> & { reused: boolean };

/** Only a deterministic preflight rejection. Publication and filesystem failures still require recovery. */
export class TestingBatchRefusal extends Error {
  constructor(code: string, readonly completed: readonly string[]) { super(code); }
}

/** One coordinator per run. Writes commit their intent before touching files.
 * Recovery verifies every worktree byte against the baseline plus journal, before
 * callers acquire leases or resume model execution. Model/native processes must
 * never receive host write access to the worktree. */
export class TestingWorkspace {
  #pending: Promise<unknown> = Promise.resolve();
  #worktree: TestingWorktree | undefined;
  #record: WorkspaceRecord | undefined;
  constructor(private readonly store: RunStore, private readonly partitions: WritePartitions) {}

  prepare(snapshot: RepositorySnapshot, signal: AbortSignal): Promise<TestingWorktreeHandle> {
    // Freeze caller-owned data across filesystem/provider waits.
    const source = { root: snapshot.root, files: snapshot.files.map((file) => ({ ...file, lines: [...file.lines], lineStartBytes: [...file.lineStartBytes] })) };
    return this.serial(async () => {
      if (this.partitions.active().length > 0) throw new Error("TESTING_WORKSPACE_PREPARE_REQUIRES_IDLE_WRITERS");
      const baseline = source.files.map((file) => ({ path: file.path, hash: hash(fileContent(file)) })).sort((a, b) => a.path.localeCompare(b.path));
      const descriptor = (await this.store.listArtifacts()).find(({ kind }) => kind === ARTIFACT);
      let record = descriptor === undefined ? undefined : await this.store.artifacts.get<WorkspaceRecord>(descriptor.ref);
      if (record !== undefined && (record.version !== 1 || canonicalJson(record.baseline) !== canonicalJson(baseline))) throw new Error("TESTING_WORKSPACE_BASELINE_CHANGED");
      if (record?.state === "closed") throw new Error("TESTING_WORKSPACE_CLOSED");
      if (record?.state === "ready") {
        if (record.handle === undefined) throw new Error("TESTING_WORKSPACE_HANDLE_ABSENT");
        this.#worktree = await TestingWorktree.open(record.handle, this.partitions);
        this.#record = record;
        await this.reconcile();
        return record.handle;
      }
      if (record?.writes.length) throw new Error("TESTING_WORKSPACE_SETUP_HAS_WRITES");
      if (record?.handle !== undefined) await TestingWorktree.recover(record.handle);
      record = { version: 1, baseline, state: "reserved", writes: [] };
      await this.save(record);
      this.#worktree = await TestingWorktree.create(source, this.partitions, { prepared: async (handle) => {
        record = { version: 1, baseline, state: "prepared", writes: [], handle };
        await this.save(record);
      } }, signal);
      await this.save({ ...record, state: "ready", handle: this.#worktree.handle });
      await this.reconcile();
      return this.#worktree.handle;
    });
  }

  async write(operationId: string, lease: WriteLease, update: TestingFileUpdate): Promise<WriteResult> {
    const [result] = await this.writeBatch(lease, [{ ...update, operationId }]);
    if (!result) throw new Error("TESTING_WRITE_RESULT_ABSENT");
    return result;
  }

  /** The same queue protects both capacity checks and the writes of every parallel task. */
  writeBatch(lease: WriteLease, operations: readonly Operation[]): Promise<WriteResult[]> {
    const inputs = operations.map(input => Object.freeze({ ...input }));
    return this.serial(async () => {
      const snapshot = await this.reconcile();
      const record = this.record();
      const files = new Map(snapshot.files.map(file => [file.path, file]));
      const ids = new Set(inputs.map(input => input.operationId));
      const completed = record.writes.filter(w => w.state === "completed" && w.taskId === lease.taskId && ids.has(w.operationId)).map(w => w.path);
      const refuse = (code: string): never => { throw new TestingBatchRefusal(code, completed); };
      if (ids.size !== inputs.length || new Set(inputs.map(input => input.path)).size !== inputs.length) refuse("INVALID_TESTING_WRITE_OPERATION");
      let total = snapshot.files.reduce((sum, file) => sum + file.byteLength, 0);
      const pending: { input: Operation; intent: WriteRecord; delta: number }[] = [];
      const results: WriteResult[] = [];
      for (const input of inputs) {
        const { operationId, path, expectedHash: beforeHash } = input;
        if (operationId.trim() === "") refuse("INVALID_TESTING_WRITE_OPERATION");
        try { this.partitions.assertGranted(lease, path); }
        catch (error) { throw new TestingBatchRefusal(error instanceof Error ? error.message : "INVALID_WRITE_PATH", completed); }
        const afterHash = hash(input.content);
        const previous = record.writes.findLast(write => write.operationId === operationId);
        if (previous && (previous.taskId !== lease.taskId || previous.partitionId !== lease.partitionId || previous.path !== path || previous.beforeHash !== beforeHash || previous.afterHash !== afterHash)) refuse("TESTING_WRITE_OPERATION_CHANGED");
        const reused = previous?.state === "completed";
        results.push({ path, beforeHash, afterHash, reused });
        if (reused) continue;
        if (record.writes.length + pending.length >= MAX_WRITES) refuse("TESTING_WRITE_ATTEMPT_LIMIT");
        const actual = files.get(path);
        if ((actual ? hash(fileContent(actual)) : null) !== beforeHash) refuse(`TESTING_WRITE_CONFLICT:${path}`);
        if (!actual && snapshot.files.some(file => file.path.startsWith(path + "/") || path.startsWith(file.path + "/"))) refuse(`TESTING_WRITE_CONFLICT:${path}`);
        const size = Buffer.byteLength(input.content);
        if (size > MAX_FILE_BYTES) refuse("TESTING_WRITE_SIZE_LIMIT");
        const delta = size - (actual?.byteLength ?? 0);
        total += delta;
        pending.push({ input, delta, intent: { operationId, taskId: lease.taskId, partitionId: lease.partitionId, path, beforeHash, afterHash, state: "reserved" } });
      }
      if (total > MAX_SNAPSHOT_BYTES) refuse("TESTING_WRITE_SIZE_LIMIT");
      // Shrink before growing so even a snapshot between writes fits on recovery.
      for (const { input, intent } of pending.sort((a, b) => Math.min(a.delta, 0) - Math.min(b.delta, 0))) {
        const current = this.record();
        await this.save({ ...current, writes: [...current.writes, intent] });
        await this.ready().write(lease, input);
        await this.save({ ...current, writes: [...current.writes, { ...intent, state: "completed" }] });
      }
      return results;
    });
  }

  snapshot(): Promise<RepositorySnapshot> {
    return this.serial(async () => { await this.reconcile(); return this.ready().snapshot(); });
  }

  verificationInput(taskId: string): Promise<{ snapshot: RepositorySnapshot; writes: readonly { path: string; beforeHash: string | null; afterHash: string }[] }> {
    return this.serial(async () => {
      await this.reconcile();
      const writes = this.record().writes.filter((write) => write.taskId === taskId && write.state === "completed" && write.beforeHash !== write.afterHash)
        .map(({ path, beforeHash, afterHash }) => ({ path, beforeHash, afterHash }));
      return { snapshot: await this.ready().snapshot(), writes };
    });
  }

  close(): Promise<void> {
    return this.serial(async () => {
      if (this.partitions.active().length > 0) throw new Error("TESTING_WORKSPACE_WRITERS_ACTIVE");
      await this.reconcile();
      const record = this.record();
      // Commit terminal intent before deletion; cleanup can be retried from this handle.
      await this.save({ ...record, state: "closed" });
      await this.readyWorktree().close(); this.#worktree = undefined;
    });
  }

  /** Finish a previously committed close; never silently discard a ready workspace. */
  async recoverClosed(): Promise<void> {
    return this.serial(async () => {
      if (this.partitions.active().length > 0) throw new Error("TESTING_WORKSPACE_WRITERS_ACTIVE");
      const descriptor = (await this.store.listArtifacts()).find(({ kind }) => kind === ARTIFACT);
      if (descriptor === undefined) return;
      const record = await this.store.artifacts.get<WorkspaceRecord>(descriptor.ref);
      if (record.state !== "closed") throw new Error("TESTING_WORKSPACE_NOT_CLOSED");
      if (record.handle !== undefined) await TestingWorktree.recover(record.handle);
      this.#record = record; this.#worktree = undefined;
    });
  }

  private async reconcile(): Promise<RepositorySnapshot> {
    const snapshot = await this.ready().snapshot();
    const actual = new Map(snapshot.files.map((file) => [file.path, hash(fileContent(file))]));
    const record = this.record();
    const expected = new Map(record.baseline.map(({ path, hash }) => [path, hash]));
    const writes: WriteRecord[] = []; let changed = false;
    for (const [index, write] of record.writes.entries()) {
      if ((expected.get(write.path) ?? null) !== write.beforeHash) throw new Error("TESTING_WORKSPACE_JOURNAL_INCONSISTENT");
      if (write.state === "reserved") {
        if (index !== record.writes.length - 1) throw new Error("TESTING_WORKSPACE_UNRESOLVED_WRITE_ORDER");
        if (actual.get(write.path) === write.afterHash) { writes.push({ ...write, state: "completed" }); expected.set(write.path, write.afterHash); }
        else if ((actual.get(write.path) ?? null) === write.beforeHash) writes.push({ ...write, state: "interrupted" });
        else throw new Error(`TESTING_WORKSPACE_UNRECORDED_CHANGE:${write.path}`);
        changed = true;
      } else {
        writes.push(write);
        if (write.state === "completed") expected.set(write.path, write.afterHash);
        else if (write.state !== "interrupted") throw new Error("TESTING_WORKSPACE_INVALID_WRITE_STATE");
      }
    }
    if (actual.size !== expected.size || [...expected].some(([path, digest]) => actual.get(path) !== digest)) throw new Error("TESTING_WORKSPACE_UNRECORDED_CHANGE");
    if (changed) await this.save({ ...record, writes });
    return snapshot;
  }
  private record(): WorkspaceRecord { if (this.#record === undefined) throw new Error("TESTING_WORKSPACE_NOT_PREPARED"); return this.#record; }
  private readyWorktree(): TestingWorktree { if (this.#worktree === undefined) throw new Error("TESTING_WORKSPACE_NOT_PREPARED"); return this.#worktree; }
  private ready(): TestingWorktree { if (this.record().state !== "ready") throw new Error("TESTING_WORKSPACE_NOT_READY"); return this.readyWorktree(); }
  private async save(record: WorkspaceRecord): Promise<void> {
    try { await this.store.publish(ARTIFACT, record, "testing-execution"); this.#record = record; }
    catch (error) {
      // Publication may have committed before reporting failure. Never overwrite an
      // uncertain durable intent using our older in-memory ledger; require prepare.
      this.#record = undefined;
      throw error;
    }
  }
  private serial<T>(operation: () => Promise<T>): Promise<T> { const pending = this.#pending.then(operation); this.#pending = pending.catch(() => undefined); return pending; }
}
function hash(value: string): string { return createHash("sha256").update(value).digest("hex"); }
