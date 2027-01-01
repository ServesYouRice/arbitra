import { DurableTokenBudget, type TokenBudgetBackend } from "@arbitra/providers/token-budget.js";
import { link, mkdir, open, readFile, readdir, rename, stat, truncate, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { ActivityJournal, type JournalRecord } from "@arbitra/persistence/journal.js";
import { ArtifactStore } from "@arbitra/persistence/artifact-store.js";
import { loadJournal } from "@arbitra/persistence/journal-load.js";
import type { ActivityArtifactRef } from "@arbitra/core/activity.js";
import type { RunEvent, RunnerJournalPort, RunnerJournalRecord } from "@arbitra/core/runner/events.js";
import { isRunEvent } from "@arbitra/core/runner/events.js";
import type { RunDefinitionStore, StoredRunDefinition } from "@arbitra/core/runner/workflow-runner.js";
import { runScopeSchema, runConfigSchema, type RunScope, type RunConfig } from "@arbitra/schemas/config.js";
import { redactNamedValue, redactSecrets } from "@arbitra/security/redaction";
import { TraceRecorder, loadActivityTraces, type ModelActivityTraceRecord } from "@arbitra/persistence/trace.js";
import { checkpointPolicySchema, type CheckpointPolicy } from "@arbitra/schemas/checkpoint-policy.js";
import { workflowGraphReferenceSchema, type WorkflowGraphReference } from "@arbitra/schemas/workflow-graphs.js";

const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

/**
 * Everything one run owns on disk, under `<root>/<runId>/`.
 *
 * The activity journal and the run-event log are separate files on purpose:
 * `ActivityJournal` validates every record as an activity record, so the runner's
 * `run_transition` / `node_dispatched` / `node_completed` events cannot go through it.
 * The runner appends both kinds through one port, and this splits them back apart.
 */
export interface ArtifactDescriptor {
  readonly artifactId: string;
  readonly kind: string;
  readonly mediaType: string;
  readonly bytes: number;
  readonly redacted: true;
  readonly nodeId: string | null;
  readonly ref: ActivityArtifactRef;
}

export interface StoredRunContext {
  readonly repository: string;
  readonly repositoryDigest: string;
  readonly scope: RunScope;
  readonly replaySourceRunId?: string;
  readonly consensusPolicy: "full" | "risk_weighted" | "minimal";
  readonly maximumRounds: number;
  readonly criticEnabled: boolean;
  readonly modelConfiguration?: RunConfig;
  /** The authoritative generic checkpoint policy, fixed when the run is created. */
  readonly checkpointPolicy?: CheckpointPolicy;
  /** The saved operator-authored graph version this run executes; resume and replay use exactly it. */
  readonly workflowGraph?: WorkflowGraphReference;
  /**
   * Finders a resume left out (`leaveOut`), each one whose provider cannot answer for days. Their answered units stand,
   * the units they had not answered are gaps made without a call, and they review nothing.
   */
  readonly leftOutFinders?: readonly string[];
  /** The rules its files were chosen by (`SNAPSHOT_RULES` in repository.ts); absent for a run saved before they had a version. */
  readonly snapshotRules?: number;
}

const ONCE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
let onceSequence = 0;

/** Where a state directory keeps its runs, one folder each. */
export function runsDirectoryOf(stateDirectory: string): string { return join(stateDirectory, "runs"); }

export class RunStore {
  readonly runId: string;
  readonly directory: string;
  readonly artifacts: ArtifactStore;

  readonly #journal: ActivityJournal;
  readonly #events: string;
  /** The whole index as a build before the publication log wrote it; read, never written again. */
  readonly #index: string;
  /** The publication log: one descriptor per line, appended (see `publish`). */
  readonly #log: string;
  readonly #definition: string;
  readonly #context: string;
  readonly #created: string;
  readonly #helper: string;
  readonly #journalPath: string;
  readonly #traces: TraceRecorder;
  readonly #runsDirectory: string;
  // The run lease gives the writer a single store. A reopened store rebuilds from the log.
  #attempts: Promise<Map<string, number>> | undefined;
  #traceWrites: Promise<unknown> = Promise.resolve();
  // The graph dispatches sibling nodes concurrently, so publishes are serialised, per run and
  // not per store, through `INDEX_OPERATIONS` below.
  #eventWrites: Promise<unknown> = Promise.resolve();
  #eventsReady = false;
  // The event log's length before an append that failed and could not be cut back at once; the next append cuts it.
  #eventsUndo: number | null = null;

  constructor(rootDirectory: string, runId: string) {
    if (!RUN_ID_PATTERN.test(runId)) throw new TypeError("INVALID_RUN_ID");
    this.runId = runId;
    this.directory = join(rootDirectory, runId);
    this.#journalPath = join(this.directory, "journal.jsonl");
    this.#journal = new ActivityJournal(this.#journalPath);
    this.#traces = new TraceRecorder(rootDirectory);
    this.#runsDirectory = rootDirectory;
    this.#events = join(this.directory, "events.jsonl");
    this.#index = join(this.directory, "artifacts.json");
    this.#log = join(this.directory, "artifacts.jsonl");
    this.#definition = join(this.directory, "definition.json");
    this.#context = join(this.directory, "context.json");
    this.#created = join(this.directory, "created.json");
    this.#helper = join(this.directory, "helper-actions.json");
    this.artifacts = new ArtifactStore(this.directory);
  }

  async recordModelTrace(trace: ModelActivityTraceRecord): Promise<void> {
    if (trace.runId !== this.runId) throw new Error("TRACE_RUN_ID_MISMATCH");
    const safe = JSON.parse(JSON.stringify(trace, (_key, value: unknown) => typeof value === "string" ? redactSecrets(value).text : value)) as ModelActivityTraceRecord;
    const write = this.#traceWrites.then(async () => {
      try {
        await this.#traces.record(safe);
      } catch (error) {
        // A failed sync can leave a complete record on disk.
        this.#attempts = undefined;
        throw error;
      }
      const attempts = await this.#attempts?.catch(() => undefined);
      if (attempts) attempts.set(safe.activityId, Math.max(attempts.get(safe.activityId) ?? 0, safe.attempt));
    });
    this.#traceWrites = write.catch(() => undefined);
    await write;
  }

  /** Only on interrupted publication. A sync failure may have left a complete trace. */
  async recoverModelTrace(draft: Omit<ModelActivityTraceRecord, "attempt">): Promise<ModelActivityTraceRecord> {
    const records = await loadActivityTraces(this.#runsDirectory, this.runId);
    const existing = records.find(row => row.activityId === draft.activityId && row.outputArtifactRef === draft.outputArtifactRef);
    if (existing) return existing;
    const trace = { ...draft, attempt: await this.nextModelTraceAttempt(draft.activityId) };
    await this.recordModelTrace(trace);
    return trace;
  }

  async nextModelTraceAttempt(activityId: string): Promise<number> {
    await this.#traceWrites;
    this.#attempts ??= loadActivityTraces(this.#runsDirectory, this.runId).then(traces => {
      const attempts = new Map<string, number>();
      for (const { activityId: id, attempt } of traces) attempts.set(id, Math.max(attempts.get(id) ?? 0, attempt));
      return attempts;
    }).catch((error: unknown) => {
      if (this.#attempts === pending) this.#attempts = undefined;
      throw error;
    });
    const pending = this.#attempts;
    return ((await pending).get(activityId) ?? 0) + 1;
  }

  /** The runner's single journal port, splitting activity records from run events. */
  journalPort(): RunnerJournalPort {
    return {
      append: async (record: RunnerJournalRecord, durability: "cheap" | "expensive" = "cheap"): Promise<void> => {
        if (isRunEvent(record)) await this.appendEvent(record, durability);
        else await this.#journal.append(record as JournalRecord, durability);
      },
    };
  }

  async appendEvent(given: RunEvent, durability: "cheap" | "expensive" = "cheap"): Promise<void> {
    if (!isRunEvent(given) || given.runId !== this.runId) throw new Error(`INVALID_RUN_EVENT:${this.runId}`);
    // When each stage started and ended is read from these times; the runner itself never reads the clock.
    // arbitra-determinism: allow -- the store stamps its own write time at the composition boundary
    const event: RunEvent = given.at === undefined ? { ...given, at: new Date().toISOString() } : given;
    const write = this.#eventWrites.then(async () => {
      await mkdir(this.directory, { recursive: true });
      if (this.#eventsUndo !== null) { await truncate(this.#events, this.#eventsUndo); this.#eventsUndo = null; }
      if (!this.#eventsReady) {
        const existing = await readOptional(this.#events);
        if (existing !== null && !existing.endsWith("\n")) await truncate(this.#events, Buffer.byteLength(existing.slice(0, existing.lastIndexOf("\n") + 1), "utf8"));
        this.#eventsReady = true;
      }
      const file = await open(this.#events, "a");
      let start: number | undefined;
      try { start = (await file.stat()).size; await file.writeFile(`${JSON.stringify(event)}\n`, "utf8"); if (durability === "expensive") await file.sync(); }
      catch (error) {
        // A failed append is cut back to where it began, so the caller, told it failed, can retry it. A write that
        // fails partway leaves a prefix of the record, onto which the next record would make one malformed line that
        // reads as committed (arbitra's audit of itself, October 19, 2026); a sync that fails after a full write leaves
        // the whole record, which a retry would record twice. The cut goes by path: Windows refuses to truncate through
        // a handle opened to append. A cut that fails too is made before the next append.
        const length = start;
        if (length !== undefined) await truncate(this.#events, length).catch(() => { this.#eventsUndo = length; });
        throw error;
      } finally { await file.close(); }
    });
    this.#eventWrites = write.catch(() => undefined);
    await write;
  }

  async loadEvents(): Promise<readonly RunEvent[]> {
    const text = await readOptional(this.#events);
    if (text === null) return [];
    // A reader can race an append, and a crashed writer can leave an incomplete tail.
    // Only newline-terminated records are committed to the public event sequence.
    return text.slice(0, text.lastIndexOf("\n") + 1).split("\n").filter((line) => line.length > 0).map((line, index) => {
      const parsed: unknown = JSON.parse(line);
      if (!isRunEvent(parsed) || parsed.runId !== this.runId) throw new Error(`INVALID_RUN_EVENT:${this.runId}:${index + 1}`);
      return parsed;
    });
  }

  /** Activity records only; the runner replays completed activities from these. */
  async loadRecords(): Promise<readonly RunnerJournalRecord[]> {
    const { records } = await loadJournal(this.#journalPath);
    return records as readonly RunnerJournalRecord[];
  }

  definitions(): RunDefinitionStore {
    return {
      save: async (runId: string, definition: StoredRunDefinition): Promise<void> => {
        if (runId !== this.runId || definition.config.runId !== this.runId) throw new Error(`RUN_DEFINITION_ID_MISMATCH:${this.runId}`);
        await mkdir(this.directory, { recursive: true });
        await atomicJson(this.#definition, definition);
      },
      load: async (runId: string): Promise<StoredRunDefinition> => {
        if (runId !== this.runId) throw new Error(`RUN_DEFINITION_ID_MISMATCH:${this.runId}`);
        const text = await readOptional(this.#definition);
        if (text === null) throw new Error(`RUN_DEFINITION_ABSENT:${this.runId}`);
        const definition = JSON.parse(text) as StoredRunDefinition;
        if (definition.config?.runId !== this.runId) throw new Error(`RUN_DEFINITION_ID_MISMATCH:${this.runId}`);
        return definition;
      },
    };
  }

  async saveContext(context: StoredRunContext): Promise<void> {
    validateContext(context);
    await mkdir(this.directory, { recursive: true });
    await writeFile(this.#context, JSON.stringify(context, null, 2), { encoding: "utf8", flag: "wx" });
    await writeFile(this.#created, JSON.stringify({ createdAt: new Date().toISOString() }), { encoding: "utf8", flag: "wx" });
  }

  /** Replaces an existing run's context, atomically. Used by resume and automatic finder exclusion. */
  async replaceContext(context: StoredRunContext): Promise<void> {
    validateContext(context);
    if (await readOptional(this.#context) === null) throw new Error(`RUN_CONTEXT_ABSENT:${this.runId}`);
    onceSequence += 1;
    const temporary = `${this.#context}.${process.pid}.${Date.now()}.${onceSequence}.tmp`;
    await writeAndReplace(this.#context, context, temporary, "wx");
  }

  async loadContext(): Promise<StoredRunContext> {
    const text = await readOptional(this.#context);
    if (text === null) throw new Error(`RUN_CONTEXT_ABSENT:${this.runId}`);
    const context: unknown = JSON.parse(text);
    validateContext(context);
    return Object.freeze(context);
  }

  /**
   * When the run was created, when it last recorded an event, and when its artifact index last
   * changed. The creation time is recorded when the context is written; a run from before that
   * record, like the other two, reads its file's modification time: every event is appended to
   * one log, and every published artifact (including recorded decisions) rewrites the index. A
   * missing file reports null. A copied or restored run keeps its recorded creation time; its
   * modification times become the copy's.
   */
  async times(): Promise<{ readonly createdAt: string | null; readonly updatedAt: string | null; readonly artifactsAt: string | null }> {
    const recorded = await readOptional(this.#created);
    const createdAt = recorded === null ? null : (JSON.parse(recorded) as { createdAt?: unknown }).createdAt;
    const [index, log] = [await modifiedAt(this.#index), await modifiedAt(this.#log)];
    const artifactsAt = index === null || log !== null && log > index ? log : index;
    return Object.freeze({ createdAt: typeof createdAt === "string" ? createdAt : await modifiedAt(this.#context), updatedAt: await modifiedAt(this.#events), artifactsAt });
  }

  tokenBudgetBackend(): TokenBudgetBackend {
    return {
      load: async () => {
        const latest = (await this.listArtifacts()).find(({ kind }) => kind === "model-token-budget");
        return latest === undefined ? null : this.artifacts.get(latest.ref);
      },
      save: async (state) => { await this.publish("model-token-budget", state); },
      receipts: {
        put: async (receipt) => (await this.#putRedacted(receipt)).relativePath,
        get: (path) => this.artifacts.getByRelativePath(path),
      },
    };
  }

  /** Reconstruct the full historical ledger only for readers that need individual attempts. */
  async tokenBudgetSnapshot() {
    const backend = this.tokenBudgetBackend();
    const stored = await backend.load();
    if (stored === null) throw new Error("BUDGET_ABSENT");
    const limit = (stored as { maximumTokens: number }).maximumTokens;
    return new DurableTokenBudget(limit, { ...backend, load: async () => stored }).snapshot();
  }

  async #putRedacted(value: unknown) {
    // Each string is redacted on its own and as the value of the name it is filed under. The encoded text is then
    // swept once more, which also covers names. A redaction of encoded text can cut through JSON syntax, so the
    // sweep is kept only while the text still parses; the value-by-value redaction stands otherwise.
    const encoded = JSON.stringify(value, (key, child: unknown) => typeof child === "string" ? redactNamedValue(key, child) : child);
    if (encoded === undefined) throw new Error("ARTIFACT_VALUE_NOT_JSON");
    let redacted: unknown;
    try { redacted = JSON.parse(redactSecrets(encoded).text); }
    catch { redacted = JSON.parse(encoded); }
    return this.artifacts.put(redacted, "json", { durability: "expensive" });
  }

  /**
   * Publish a named artifact. The content-addressed store has no notion of a kind, and
   * the UI addresses artifacts by kind, so the mapping is recorded alongside it.
   */
  async publish(kind: string, value: unknown, nodeId: string | null = null): Promise<ArtifactDescriptor> {
    const ref = await this.#putRedacted(value);
    const descriptor: ArtifactDescriptor = Object.freeze({
      artifactId: `${kind}-${ref.hash.slice(0, 16)}`,
      kind,
      mediaType: "application/json",
      bytes: ref.byteLength,
      redacted: true,
      nodeId,
      ref,
    });
    // One line appended per publication, so what a run writes to its index grows with its artifacts. The whole index was
    // rewritten each time before, and the bytes written grew with their square: about 80 GB for a run of 25,000
    // (review, December 12, 2026). A later publication of a kind replaces the earlier one as the log is read.
    await this.#withIndex(async view => {
      await mkdir(this.directory, { recursive: true });
      // What a crash left of a record is cut off first, so the next record starts a line of its own. Only the run's
      // owner writes its log (run-lease.ts), so bytes past what was read are such a tail.
      if (view.seen > view.committed) await truncate(this.#log, view.committed);
      const line = `${JSON.stringify(descriptor)}\n`;
      const file = await open(this.#log, "a");
      try { await file.writeFile(line, "utf8"); await file.sync(); }
      catch (error) { INDEX_CACHE.delete(this.#log); await truncate(this.#log, view.committed).catch(() => undefined); throw error; }
      finally { await file.close(); }
      const written = await fileStamp(this.#log);
      if (written === null) { INDEX_CACHE.delete(this.#log); return; }
      indexDescriptor(view, descriptor);
      const committed = view.committed + Buffer.byteLength(line, "utf8");
      INDEX_CACHE.set(this.#log, { ...view, log: written, committed, seen: committed, descriptors: null });
    });
    return descriptor;
  }

  /**
   * Write a record that may exist at most once, even across processes. The content is
   * fsynced under a temporary name and then hard-linked into place, so a reader never
   * sees a torn record and a second writer fails instead of replacing the first.
   */
  async createOnce(segments: readonly string[], value: unknown): Promise<boolean> {
    const path = this.#oncePath(segments);
    await mkdir(dirname(path), { recursive: true });
    onceSequence += 1;
    const temporary = `${path}.${process.pid}.${onceSequence}.tmp`;
    const file = await open(temporary, "wx");
    try { await file.writeFile(JSON.stringify(value), "utf8"); await file.sync(); }
    finally { await file.close(); }
    try { await link(temporary, path); return true; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    } finally { await unlink(temporary).catch(() => undefined); }
  }

  async readOnce<T>(segments: readonly string[]): Promise<T | null> {
    const text = await readOptional(this.#oncePath(segments));
    return text === null ? null : JSON.parse(text) as T;
  }

  #oncePath(segments: readonly string[]): string {
    if (segments.length === 0 || segments.some((segment) => !ONCE_SEGMENT.test(segment))) throw new Error("INVALID_RUN_RECORD_PATH");
    return `${join(this.directory, "records", ...segments)}.json`;
  }

  /**
   * The run helper's record of this run (run-helper.ts): what it did about each stop, and the wait it holds, kept on
   * disk so a restart of arbitra finds the wait. Null before the helper has recorded anything.
   */
  async loadHelperActions(): Promise<unknown> {
    const text = await readOptional(this.#helper);
    return text === null ? null : JSON.parse(text) as unknown;
  }

  async saveHelperActions(record: unknown): Promise<void> {
    await mkdir(this.directory, { recursive: true });
    await atomicJson(this.#helper, record);
  }

  /**
   * The run's artifact index: the index an earlier build saved whole (`artifacts.json`), if any, then the publication
   * log in order, the last of each kind kept, last. It is read only as far as it has grown since this process last
   * read or wrote it, and otherwise served from memory, frozen. Observed live (November 24, 2026, a run of 15,835
   * artifacts): the index had grown to 9.6 MB and was read whole on every lookup, several times a model call.
   */
  // Keep changes to both maps and their file stamps together across all stores of this run.
  // Only the index operation is queued. Reading artifact content stays independent.
  async #withIndex<T>(action: (view: IndexView) => T | Promise<T>): Promise<T> {
    const operation = (INDEX_OPERATIONS.get(this.#log) ?? Promise.resolve()).then(async () => action(await this.#view()));
    const settled = operation.catch(() => undefined);
    INDEX_OPERATIONS.set(this.#log, settled);
    try { return await operation; }
    finally { if (INDEX_OPERATIONS.get(this.#log) === settled) INDEX_OPERATIONS.delete(this.#log); }
  }

  async artifactByKind(kind: string): Promise<ArtifactDescriptor | undefined> {
    return this.#withIndex(view => view.kinds.get(kind));
  }

  async listArtifacts(): Promise<readonly ArtifactDescriptor[]> {
    return this.#withIndex(view => {
      if (view.descriptors !== null) return view.descriptors;
      const descriptors = Object.freeze([...view.kinds.values()]);
      INDEX_CACHE.set(this.#log, { ...view, descriptors });
      return descriptors;
    });
  }

  async #view(): Promise<IndexView> {
    const [index, log] = [await fileStamp(this.#index), await fileStamp(this.#log)];
    const cached = INDEX_CACHE.get(this.#log);
    // The stamps are taken before the reads: a write between the two leaves a stamp the file no longer has, so the next
    // lookup reads again rather than keep an index older than the files.
    const same = cached !== undefined && sameOptionalStamp(cached.index, index) && (log === null ? cached.log === null : cached.log !== null && cached.log.ino === log.ino && log.size >= cached.committed);
    if (same && (log === null || sameStamp(cached.log as FileStamp, log))) return cached;
    let view: IndexView;
    if (same) view = { ...cached, log };
    else {
      const text = index === null ? null : await readOptional(this.#index);
      view = { index, log, committed: 0, seen: 0, kinds: new Map(), ids: new Map(), descriptors: null };
      for (const descriptor of text === null ? [] : JSON.parse(text) as ArtifactDescriptor[]) indexDescriptor(view, descriptor);
    }
    if (log === null) { INDEX_CACHE.set(this.#log, view); return view; }
    const tail = await readFrom(this.#log, view.committed);
    // Only whole lines are committed: a reader can race an append, and a crash can leave part of one.
    const end = tail.lastIndexOf(0x0a) + 1;
    // Parse the complete tail before exposing any of its records to the shared maps.
    const additions = tail.subarray(0, end).toString("utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as ArtifactDescriptor);
    for (const descriptor of additions) indexDescriptor(view, descriptor);
    const next: IndexView = { ...view, committed: view.committed + end, seen: view.committed + tail.length, descriptors: end === 0 ? view.descriptors : null };
    INDEX_CACHE.set(this.#log, next);
    return next;
  }

  async readArtifact(artifactId: string): Promise<{ readonly descriptor: ArtifactDescriptor; readonly content: string }> {
    const descriptor = await this.#withIndex(view => view.ids.get(artifactId));
    if (descriptor === undefined) throw new Error(`ARTIFACT_ABSENT:${artifactId}`);
    const value = await this.artifacts.get<unknown>(descriptor.ref);
    return { descriptor, content: JSON.stringify(value) };
  }
}

export async function listRunIds(rootDirectory: string): Promise<readonly string[]> {
  try {
    const entries = await readdir(rootDirectory, { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory() && RUN_ID_PATTERN.test(entry.name)).map(({ name }) => name).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

/** A file as `stat` shows it: enough to tell that it was replaced or rewritten since. */
interface FileStamp { readonly size: number; readonly mtimeMs: number; readonly ino: number }
/**
 * A run's artifact index as this process last read or wrote it: the stamps of its two files then, how far the log was
 * read in whole lines (`committed`) and in all (`seen`), the descriptors by kind in index order, and the frozen list.
 */
interface IndexView {
  readonly index: FileStamp | null;
  readonly log: FileStamp | null;
  readonly committed: number;
  readonly seen: number;
  readonly kinds: Map<string, ArtifactDescriptor>;
  readonly ids: Map<string, ArtifactDescriptor>;
  readonly descriptors: readonly ArtifactDescriptor[] | null;
}
function indexDescriptor(view: IndexView, descriptor: ArtifactDescriptor): void {
  const previous = view.kinds.get(descriptor.kind);
  if (previous) {
    view.ids.delete(previous.artifactId);
    view.kinds.delete(previous.kind);
  }
  view.kinds.set(descriptor.kind, Object.freeze(descriptor));
  view.ids.set(descriptor.artifactId, descriptor);
}

/** Each artifact index this process has read or written, by the path of its log. */
const INDEX_CACHE = new Map<string, IndexView>();
/**
 * The index operations of a run, by the path of its log: one chain for every store of the run in this
 * process, since each append reads how far the log is whole first (second reading, December 20, 2026: two stores of one
 * run publishing at once kept 57 of 100).
 */
const INDEX_OPERATIONS = new Map<string, Promise<unknown>>();

function sameOptionalStamp(left: FileStamp | null, right: FileStamp | null): boolean {
  return left === null || right === null ? left === right : sameStamp(left, right);
}

/** The bytes of a file from `position` to its end; none when it is absent. */
async function readFrom(path: string, position: number): Promise<Buffer> {
  let file;
  try { file = await open(path, "r"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return Buffer.alloc(0); throw error; }
  try {
    const { size } = await file.stat();
    const buffer = Buffer.alloc(Math.max(0, size - position));
    let read = 0;
    while (read < buffer.length) {
      const { bytesRead } = await file.read(buffer, read, buffer.length - read, position + read);
      if (bytesRead === 0) break;
      read += bytesRead;
    }
    return buffer.subarray(0, read);
  } finally { await file.close(); }
}

async function fileStamp(path: string): Promise<FileStamp | null> {
  try {
    const { size, mtimeMs, ino } = await stat(path);
    return { size, mtimeMs, ino };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function sameStamp(left: FileStamp, right: FileStamp): boolean {
  return left.size === right.size && left.mtimeMs === right.mtimeMs && left.ino === right.ino;
}

async function modifiedAt(path: string): Promise<string | null> {
  try {
    return (await stat(path)).mtime.toISOString();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function readOptional(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function validateContext(value: unknown): asserts value is StoredRunContext {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("INVALID_RUN_CONTEXT");
  const context = value as Record<string, unknown>;
  if (typeof context["repository"] !== "string" || !isAbsolute(context["repository"])) throw new Error("INVALID_RUN_CONTEXT_REPOSITORY");
  if (typeof context["repositoryDigest"] !== "string" || !/^[a-f0-9]{64}$/u.test(context["repositoryDigest"])) throw new Error("INVALID_RUN_CONTEXT_DIGEST");
  runScopeSchema.parse(context["scope"]);
  if (context["modelConfiguration"] !== undefined) runConfigSchema.parse(context["modelConfiguration"]);
  if (context["checkpointPolicy"] !== undefined) checkpointPolicySchema.parse(context["checkpointPolicy"]);
  if (context["workflowGraph"] !== undefined) workflowGraphReferenceSchema.parse(context["workflowGraph"]);
  if (context["replaySourceRunId"] !== undefined && (typeof context["replaySourceRunId"] !== "string" || !RUN_ID_PATTERN.test(context["replaySourceRunId"]))) throw new Error("INVALID_REPLAY_SOURCE_RUN_ID");
  if (context["consensusPolicy"] !== "full" && context["consensusPolicy"] !== "risk_weighted" && context["consensusPolicy"] !== "minimal") throw new Error("INVALID_RUN_CONTEXT_POLICY");
  if (!Number.isSafeInteger(context["maximumRounds"]) || (context["maximumRounds"] as number) < 0 || (context["maximumRounds"] as number) > 3) throw new Error("INVALID_RUN_CONTEXT_ROUNDS");
  if (typeof context["criticEnabled"] !== "boolean") throw new Error("INVALID_RUN_CONTEXT_CRITIC");
  if (context["snapshotRules"] !== undefined && !Number.isSafeInteger(context["snapshotRules"])) throw new Error("INVALID_RUN_CONTEXT_SNAPSHOT_RULES");
  if (context["leftOutFinders"] !== undefined && (!Array.isArray(context["leftOutFinders"]) || !context["leftOutFinders"].every((id) => typeof id === "string"))) throw new Error("INVALID_RUN_CONTEXT_LEFT_OUT");
}

/** How often `atomicJson` tries its rename, and the longest wait between two tries: about ten seconds in all. */
const RENAME_ATTEMPTS = 50;
const RENAME_RETRY_CAP_MS = 250;

/** Writes JSON to a temporary file and renames it into place, so a reader sees the old file or the new one, whole. */
export async function atomicJson(path: string, value: unknown): Promise<void> {
  await writeAndReplace(path, value, `${path}.tmp`, "w");
}

async function writeAndReplace(path: string, value: unknown, temporary: string, flag: "w" | "wx"): Promise<void> {
  const file = await open(temporary, flag);
  try {
    try { await file.writeFile(JSON.stringify(value, null, 2), "utf8"); await file.sync(); }
    finally { await file.close(); }
    await replaceWithRetry(temporary, path);
  } catch (error) {
    // Only an exclusively created temporary belongs to this writer alone.
    if (flag === "wx") await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

async function replaceWithRetry(temporary: string, path: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try { await rename(temporary, path); return; }
    catch (error) {
      // Windows readers and file scanners can hold a replace target open: a virus scan of a file of several MB takes
      // longer than the half second these retries used to allow. Preserve the existing committed file and retry the
      // atomic rename itself, for up to about ten seconds.
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= RENAME_ATTEMPTS - 1 || !["EPERM", "EACCES", "EBUSY"].includes(code ?? "")) throw error;
      await delay(Math.min(RENAME_RETRY_CAP_MS, 10 * (attempt + 1)));
    }
  }
}
