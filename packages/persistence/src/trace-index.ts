import { createHash } from "node:crypto";
import { open, rm, stat, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { ModelActivityTraceRecord, TraceOutcome } from "@arbitra/schemas/model-trace.js";

import { parseTraceLine, TRACE_LOG_FILE, traceDirectory } from "./trace.js";

/**
 * Persistent per-run query index over the committed model-activity trace log.
 *
 * The JSONL log stays authoritative. The index stores only byte ranges and filter columns
 * for newline-terminated (committed) lines; every served record is re-read from the log,
 * parsed, validated and compared with its index row. A stale, truncated, replaced or
 * corrupt index is discarded and rebuilt from the log. Trace IDs are positions among the
 * committed non-empty lines, exactly as `loadActivityTraces` assigns them.
 */
export const TRACE_INDEX_FILE = "model-activity.index.db";
const FORMAT = "arbitra-trace-index/2";
const CHUNK_BYTES = 1 << 20;
const NEWLINE = 0x0a;

export interface TraceIndexFilter {
  readonly nodeId?: string | undefined;
  readonly modelId?: string | undefined;
  readonly protocolId?: string | undefined;
  readonly outcome?: TraceOutcome | undefined;
  readonly activity?: string | undefined;
}
export interface IndexedTrace { readonly traceId: number; readonly trace: ModelActivityTraceRecord }
export interface TraceIndexFacets { readonly nodeIds: readonly string[]; readonly modelIds: readonly string[]; readonly protocolIds: readonly string[] }
export interface TraceIndexPage { readonly entries: readonly IndexedTrace[]; readonly total: number; readonly facets: TraceIndexFacets }
export interface TraceIndexObserver {
  /** Bytes read from the authoritative log (catch-up, prefix verification and served records). */
  logBytesRead?(bytes: number): void;
  /** The persisted index was discarded; `reason` says why. */
  reset?(reason: string): void;
}
export interface TraceIndexOptions { readonly observer?: TraceIndexObserver | undefined }
export interface TraceIndexRebuild { readonly traceCount: number; readonly committedBytes: number }

export class TraceIndexCorruptError extends Error {
  constructor(reason: string) { super(`TRACE_INDEX_CORRUPT:${reason}`); this.name = "TraceIndexCorruptError"; }
}

export function traceIndexPath(runsDirectory: string, runId: string): string {
  return join(traceDirectory(runsDirectory, runId), TRACE_INDEX_FILE);
}

/** One filtered page in log order; `offset` counts matching traces, not trace IDs. */
export async function queryTraceIndex(runsDirectory: string, runId: string, filter: TraceIndexFilter,
  offset: number, limit: number, options: TraceIndexOptions = {}): Promise<TraceIndexPage> {
  return withIndex(runsDirectory, runId, options, async (session) => {
    if (session === null) return { entries: [], total: 0, facets: { nodeIds: [], modelIds: [], protocolIds: [] } };
    const { database, meta } = session;
    const clauses: string[] = []; const parameters: (string | bigint)[] = [];
    for (const [column, value] of [["node_id", filter.nodeId], ["model_id", filter.modelId],
      ["protocol_id", filter.protocolId], ["outcome", filter.outcome]] as const) {
      if (value !== undefined) { clauses.push(`${column} = ?`); parameters.push(value); }
    }
    if (filter.activity !== undefined) { clauses.push("instr(activity_id, ?) > 0"); parameters.push(filter.activity); }
    let total: number; let rows: readonly IndexRow[];
    if (clauses.length === 0) {
      // IDs are dense 0..count-1, so an unfiltered page seeks directly to its first ID.
      total = meta.traceCount;
      rows = offset >= total ? [] : database.prepare(`SELECT ${ROW_COLUMNS} FROM traces WHERE trace_id >= ? ORDER BY trace_id LIMIT ?`)
        .all(BigInt(offset), BigInt(limit)) as unknown as IndexRow[];
      if (rows.length !== Math.min(limit, Math.max(0, total - offset)) || rows.some((row, i) => row.trace_id !== offset + i)) {
        throw new TraceIndexCorruptError("MISSING_ROW");
      }
    } else {
      const where = clauses.join(" AND ");
      total = Number((database.prepare(`SELECT count(*) AS total FROM traces WHERE ${where}`).get(...parameters) as { total: number }).total);
      rows = offset >= total ? [] : database.prepare(`SELECT ${ROW_COLUMNS} FROM traces WHERE ${where} ORDER BY trace_id LIMIT ? OFFSET ?`)
        .all(...parameters, BigInt(limit), BigInt(offset)) as unknown as IndexRow[];
    }
    const entries: IndexedTrace[] = [];
    for (const row of rows) {
      const entry = await session.read(row);
      if (!matches(entry.trace, filter)) throw new TraceIndexCorruptError("FILTER_MISMATCH");
      entries.push(entry);
    }
    return { entries, total, facets: facets(database) };
  });
}

/** The committed trace at a stable ID, or `undefined` when no such committed trace exists. */
export async function readIndexedTrace(runsDirectory: string, runId: string, traceId: number,
  options: TraceIndexOptions = {}): Promise<IndexedTrace | undefined> {
  if (!Number.isSafeInteger(traceId) || traceId < 0) return undefined;
  return withIndex(runsDirectory, runId, options, async (session) => {
    if (session === null || traceId >= session.meta.traceCount) return undefined;
    const row = session.database.prepare(`SELECT ${ROW_COLUMNS} FROM traces WHERE trace_id = ?`).get(BigInt(traceId)) as IndexRow | undefined;
    if (row === undefined) throw new TraceIndexCorruptError("MISSING_ROW");
    return session.read(row);
  });
}

/** Discards the derived index and rebuilds it from the committed log. */
export async function rebuildTraceIndex(runsDirectory: string, runId: string, options: TraceIndexOptions = {}): Promise<TraceIndexRebuild> {
  const path = traceIndexPath(runsDirectory, runId);
  return exclusive(path, async () => {
    await removeIndex(path);
    return run(runsDirectory, runId, options, async (session) => ({
      traceCount: session?.meta.traceCount ?? 0, committedBytes: session?.meta.committedBytes ?? 0 }));
  });
}

interface Meta {
  readonly committedBytes: number; readonly traceCount: number;
  readonly identity: string;
}
interface IndexRow {
  readonly trace_id: number; readonly byte_offset: number; readonly byte_length: number;
  readonly node_id: string; readonly model_id: string; readonly protocol_id: string; readonly outcome: string; readonly activity_id: string;
}
interface Session { readonly database: DatabaseSync; readonly meta: Meta; read(row: IndexRow): Promise<IndexedTrace> }

// SQLite integers can exceed JS safe integers. Convert the ranges before
// node:sqlite would throw on decoding them, then reject unsafe values below.
const RANGE_COLUMNS = "CAST(byte_offset AS REAL) AS byte_offset, CAST(byte_length AS REAL) AS byte_length";
const ROW_COLUMNS = `trace_id, ${RANGE_COLUMNS}, node_id, model_id, protocol_id, outcome, activity_id`;
const EMPTY_META: Meta = { committedBytes: 0, traceCount: 0, identity: "" };

function identity(info: import("node:fs").BigIntStats): string {
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":");
}

const locks = new Map<string, Promise<unknown>>();
async function exclusive<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve();
  const current = previous.then(operation, operation);
  const settled = current.then(() => undefined, () => undefined);
  locks.set(key, settled);
  try { return await current; } finally { if (locks.get(key) === settled) locks.delete(key); }
}

async function withIndex<T>(runsDirectory: string, runId: string, options: TraceIndexOptions,
  operation: (session: Session | null) => Promise<T>): Promise<T> {
  const path = traceIndexPath(runsDirectory, runId);
  return exclusive(path, async () => {
    try { return await run(runsDirectory, runId, options, operation); }
    catch (error) {
      if (!isIndexDamage(error)) throw error;
      // The index is a cache: any failure attributable to it is repaired from the log once.
      options.observer?.reset?.(error instanceof Error ? error.message : "UNKNOWN");
      await removeIndex(path);
      return run(runsDirectory, runId, options, operation);
    }
  });
}

async function run<T>(runsDirectory: string, runId: string, options: TraceIndexOptions,
  operation: (session: Session | null) => Promise<T>): Promise<T> {
  const directory = traceDirectory(runsDirectory, runId);
  let handle: FileHandle;
  try { handle = await open(join(directory, TRACE_LOG_FILE), "r"); }
  catch (error) { if (hasCode(error, "ENOENT")) return operation(null); throw error; }
  try {
    const before = await handle.stat({ bigint: true });
    const observer = options.observer;
    const readRange = async (position: number, length: number): Promise<Buffer> => {
      const buffer = Buffer.alloc(length);
      let filled = 0;
      while (filled < length) {
        const { bytesRead } = await handle.read(buffer, filled, length - filled, position + filled);
        if (bytesRead === 0) break;
        filled += bytesRead;
      }
      observer?.logBytesRead?.(filled);
      return filled === length ? buffer : buffer.subarray(0, filled);
    };
    const database = new DatabaseSync(join(directory, TRACE_INDEX_FILE));
    try {
      database.exec("PRAGMA busy_timeout = 5000");
      initialise(database, runId);
      const meta = await synchronise(database, runId, Number(before.size), identity(before), readRange, observer);
      const result = await operation({ database, meta, read: async (row) => {
        const { byte_offset: offset, byte_length: length } = row;
        if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length <= 1
          || length > meta.committedBytes - offset) throw new TraceIndexCorruptError("ROW_RANGE");
        // Include the preceding byte to check that the range starts at a line boundary.
        const prefix = offset === 0 ? 0 : 1;
        const bytes = await readRange(offset - prefix, length + prefix);
        if (bytes.length !== length + prefix || (prefix === 1 && bytes[0] !== NEWLINE)
          || bytes.indexOf(NEWLINE, prefix) !== bytes.length - 1) throw new TraceIndexCorruptError("ROW_RANGE");
        const trace = parseTraceLine(bytes.subarray(prefix, bytes.length - 1).toString("utf8"), runId, row.trace_id);
        if (trace.nodeId !== row.node_id || trace.modelId !== row.model_id || trace.protocolId !== row.protocol_id
          || trace.outcome !== row.outcome || trace.activityId !== row.activity_id) throw new TraceIndexCorruptError("ROW_COLUMNS");
        return { traceId: row.trace_id, trace };
      } });
      const after = await stat(join(directory, TRACE_LOG_FILE), { bigint: true });
      if (identity(after) !== identity(before)) {
        // A concurrent append can leave the snapshot usable, but never stamp it as verified.
        if (after.dev !== before.dev || after.ino !== before.ino || after.size <= before.size
          || !await prefixMatches(database, meta, readRange)) throw new TraceIndexCorruptError("LOG_CHANGED_DURING_READ");
      } else if (meta.identity !== identity(before)) {
        database.prepare("UPDATE meta SET identity = ? WHERE id = 0 AND committed_bytes = ? AND trace_count = ?")
          .run(identity(before), meta.committedBytes, meta.traceCount);
      }
      return result;
    } finally { database.close(); }
  } finally { await handle.close(); }
}

function initialise(database: DatabaseSync, runId: string): void {
  // SQLITE_ERROR also covers unrelated failures. Inspect the schema directly
  // before CREATE IF NOT EXISTS can hide a missing table in a populated index.
  const columns = database.prepare("SELECT name FROM pragma_table_info(?) ORDER BY cid");
  const schema = [
    ["meta", "id,format,run_id,committed_bytes,trace_count,identity"],
    ["traces", "trace_id,byte_offset,byte_length,record_hash,node_id,model_id,protocol_id,outcome,activity_id"],
    ["facets", "kind,value"],
  ] as const;
  if (database.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' LIMIT 1").get() !== undefined) {
    for (const [table, expected] of schema) {
      if (columns.all(table).map((column) => column["name"]).join(",") !== expected) throw new TraceIndexCorruptError("SCHEMA");
    }
  } else {
    transaction(database, () => {
      database.exec(`
        CREATE TABLE IF NOT EXISTS meta (
          id INTEGER PRIMARY KEY CHECK (id = 0), format TEXT NOT NULL, run_id TEXT NOT NULL,
          committed_bytes INTEGER NOT NULL, trace_count INTEGER NOT NULL,
          identity TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS traces (
          trace_id INTEGER PRIMARY KEY, byte_offset INTEGER NOT NULL, byte_length INTEGER NOT NULL, record_hash TEXT NOT NULL,
          node_id TEXT NOT NULL, model_id TEXT NOT NULL, protocol_id TEXT NOT NULL, outcome TEXT NOT NULL, activity_id TEXT NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS traces_node ON traces(node_id, trace_id);
        CREATE INDEX IF NOT EXISTS traces_model ON traces(model_id, trace_id);
        CREATE INDEX IF NOT EXISTS traces_protocol ON traces(protocol_id, trace_id);
        CREATE INDEX IF NOT EXISTS traces_outcome ON traces(outcome, trace_id);
        CREATE TABLE IF NOT EXISTS facets (kind TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (kind, value)) STRICT, WITHOUT ROWID;
      `);
    });
  }
  const select = database.prepare("SELECT format, run_id FROM meta WHERE id = 0");
  let row = select.get() as { format: string; run_id: string } | undefined;
  if (row === undefined) {
    database.prepare(`INSERT OR IGNORE INTO meta VALUES (0, ?, ?, 0, 0, '')`).run(FORMAT, runId);
    row = select.get() as { format: string; run_id: string } | undefined;
  }
  if (row?.format !== FORMAT || row.run_id !== runId) throw new TraceIndexCorruptError("FORMAT");
}

function readMeta(database: DatabaseSync): Meta {
  const row = database.prepare("SELECT committed_bytes, trace_count, identity FROM meta WHERE id = 0").get();
  if (row === undefined) throw new TraceIndexCorruptError("META");
  const meta = { committedBytes: Number(row["committed_bytes"]), traceCount: Number(row["trace_count"]), identity: String(row["identity"]) };
  const bounds = database.prepare("SELECT count(*) AS n, min(trace_id) AS lo, max(trace_id) AS hi FROM traces").get();
  if (bounds?.["n"] !== meta.traceCount || (meta.traceCount > 0 && (bounds["lo"] !== 0 || bounds["hi"] !== meta.traceCount - 1))) {
    throw new TraceIndexCorruptError("MISSING_ROW");
  }
  return meta;
}

type ReadRange = (position: number, length: number) => Promise<Buffer>;

// Grow the window for oversized lines. Never include a fragment of the next line.
async function completeLines(start: number, size: number, readRange: ReadRange): Promise<Buffer> {
  let window = Math.min(CHUNK_BYTES, size - start);
  while (true) {
    const bytes = await readRange(start, window);
    const end = bytes.lastIndexOf(NEWLINE) + 1;
    if (end > 0 || start + window >= size) return bytes.subarray(0, end);
    window = Math.min(window * 2, size - start);
  }
}

async function prefixMatches(database: DatabaseSync, meta: Meta, readRange: ReadRange): Promise<boolean> {
  const rows = database.prepare(`SELECT trace_id, ${RANGE_COLUMNS}, record_hash FROM traces WHERE trace_id >= ? ORDER BY trace_id LIMIT ?`);
  let id = 0;
  for (let offset = 0; offset < meta.committedBytes;) {
    const bytes = await completeLines(offset, meta.committedBytes, readRange);
    if (bytes.length === 0) return false;
    const ranges: Buffer[] = [];
    for (let start = 0; start < bytes.length;) {
      const stop = bytes.indexOf(NEWLINE, start) + 1;
      if (stop - start > 1) ranges.push(bytes.subarray(start, stop));
      start = stop;
    }
    const indexed = rows.all(id, ranges.length);
    for (const [i, line] of ranges.entries()) {
      const row = indexed[i];
      if (row?.["trace_id"] !== id || row["byte_offset"] !== offset + line.byteOffset - bytes.byteOffset
        || row["byte_length"] !== line.length || row["record_hash"] !== hash(line)) return false;
      id++;
    }
    offset += bytes.length;
  }
  return id === meta.traceCount;
}

async function synchronise(database: DatabaseSync, runId: string, size: number, snapshot: string,
  readRange: ReadRange, observer: TraceIndexObserver | undefined): Promise<Meta> {
  let meta = readMeta(database);
  if (meta.identity === snapshot && meta.committedBytes <= size) return meta;
  const stale = meta.committedBytes > size ? "LOG_SHORTER_THAN_INDEX"
    : !await prefixMatches(database, meta, readRange) ? "LOG_PREFIX_CHANGED" : null;
  if (stale !== null) {
    observer?.reset?.(stale);
    transaction(database, () => {
      database.exec("DELETE FROM traces; DELETE FROM facets;");
      database.exec("UPDATE meta SET committed_bytes = 0, trace_count = 0, identity = '' WHERE id = 0");
    });
    meta = EMPTY_META;
  }
  const insert = database.prepare("INSERT INTO traces VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
  const facet = database.prepare("INSERT OR IGNORE INTO facets VALUES (?, ?)");
  const advance = database.prepare("UPDATE meta SET committed_bytes = ?, trace_count = ?, identity = '' WHERE id = 0");
  while (meta.committedBytes < size) {
    const bytes = await completeLines(meta.committedBytes, size, readRange);
    const end = bytes.length;
    if (end === 0) break;
    const rows: { traceId: number; offset: number; length: number; bytes: Buffer; trace: ModelActivityTraceRecord }[] = [];
    let traceId = meta.traceCount;
    for (let start = 0; start < end;) {
      const stop = bytes.indexOf(NEWLINE, start) + 1;
      if (stop - start > 1) {
        const line = bytes.subarray(start, stop);
        rows.push({ traceId, offset: meta.committedBytes + start, length: stop - start, bytes: line,
          trace: parseTraceLine(line.subarray(0, line.length - 1).toString("utf8"), runId, traceId) });
        traceId += 1;
      }
      start = stop;
    }
    const expected = meta.committedBytes;
    const next: Meta = { committedBytes: expected + end, traceCount: traceId, identity: "" };
    const advanced = transaction(database, () => {
      // Another process may have indexed this range first; only extend the exact prefix we read from.
      if (Number((database.prepare("SELECT committed_bytes AS bytes FROM meta WHERE id = 0").get() as { bytes: number }).bytes) !== expected) return false;
      for (const { traceId: id, offset, length, bytes: line, trace } of rows) {
        insert.run(BigInt(id), BigInt(offset), BigInt(length), hash(line), trace.nodeId, trace.modelId, trace.protocolId, trace.outcome, trace.activityId);
        facet.run("node", trace.nodeId); facet.run("model", trace.modelId); facet.run("protocol", trace.protocolId);
      }
      advance.run(BigInt(next.committedBytes), BigInt(next.traceCount));
      return true;
    });
    meta = advanced ? next : readMeta(database);
  }
  return meta;
}

function facets(database: DatabaseSync): TraceIndexFacets {
  const values: Record<string, string[]> = { node: [], model: [], protocol: [] };
  for (const { kind, value } of database.prepare("SELECT kind, value FROM facets").all() as { kind: string; value: string }[]) values[kind]?.push(value);
  // JavaScript code-unit order, matching the full-scan implementation rather than SQLite's byte order.
  return { nodeIds: (values["node"] ?? []).sort(), modelIds: (values["model"] ?? []).sort(), protocolIds: (values["protocol"] ?? []).sort() };
}

function matches(trace: ModelActivityTraceRecord, filter: TraceIndexFilter): boolean {
  return (filter.nodeId === undefined || trace.nodeId === filter.nodeId)
    && (filter.modelId === undefined || trace.modelId === filter.modelId)
    && (filter.protocolId === undefined || trace.protocolId === filter.protocolId)
    && (filter.outcome === undefined || trace.outcome === filter.outcome)
    && (filter.activity === undefined || trace.activityId.includes(filter.activity));
}

function transaction<T>(database: DatabaseSync, body: () => T): T {
  database.exec("BEGIN IMMEDIATE");
  try { const result = body(); database.exec("COMMIT"); return result; }
  catch (error) { database.exec("ROLLBACK"); throw error; }
}

async function removeIndex(path: string): Promise<void> {
  await Promise.all(["", "-journal", "-wal", "-shm"].map((suffix) => rm(`${path}${suffix}`, { force: true })));
}

/** node:sqlite exposes the extended SQLite result in errcode. Only damage
 * warrants deleting a cache that can be in use by another process. */
function isIndexDamage(error: unknown): boolean {
  if (error instanceof TraceIndexCorruptError) return true;
  if (!hasCode(error, "ERR_SQLITE_ERROR") || !error || typeof error !== "object" || !("errcode" in error)
    || typeof error.errcode !== "number") return false;
  const primary = error.errcode & 0xff;
  return primary === 11 || primary === 26; // SQLITE_CORRUPT, SQLITE_NOTADB
}

function hash(bytes: Uint8Array): string { return createHash("sha256").update(bytes).digest("hex"); }
function hasCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === code;
}
