import { randomUUID } from "node:crypto";
import { mkdir, open, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { canonicalJson } from "../canonical-json.js";
import { isTraceRunId, loadActivityTraces } from "../trace.js";

export interface RebuildResult { readonly indexPath: string; readonly traceCount: number; readonly runCount: number; }

/** Replaces only the derived SQLite projection; JSONL run traces remain authoritative. */
export async function rebuildIndex(runsDirectory: string): Promise<RebuildResult> {
  const indexPath = join(runsDirectory, "index.db");
  await mkdir(runsDirectory, { recursive: true });
  const staging = join(runsDirectory, `.index-${randomUUID()}.db`);
  const file = await open(staging, "wx", 0o600);
  try {
    await file.close();
    const counts = await buildProjection(runsDirectory, staging);
    await settleSidecars(runsDirectory, indexPath);
    await rename(staging, indexPath);
    return Object.freeze({ indexPath, ...counts });
  } catch (error) {
    await Promise.allSettled(["", ...sidecars].map((suffix) => rm(staging + suffix, { force: true })));
    throw error;
  }
}

const sidecars = ["-wal", "-shm", "-journal"];

// Let SQLite recover the previous projection and checkpoint its WAL. Never
// unlink a live writer's sidecars or associate them with the new projection.
async function settleSidecars(directory: string, indexPath: string): Promise<void> {
  const files = await readdir(directory);
  if (!sidecars.some((suffix) => files.includes("index.db" + suffix))) return;
  if (!files.includes("index.db")) throw new Error("METRICS_INDEX_ORPHAN_SIDECARS");
  const previous = new DatabaseSync(indexPath);
  try {
    previous.exec("PRAGMA journal_mode = DELETE; BEGIN EXCLUSIVE; COMMIT");
  } finally { previous.close(); }
  const remaining = await readdir(directory);
  if (sidecars.some((suffix) => remaining.includes("index.db" + suffix))) throw new Error("METRICS_INDEX_BUSY");
}

async function buildProjection(runsDirectory: string, indexPath: string) {
  const database = new DatabaseSync(indexPath);
  try {
    database.exec(`
      CREATE TABLE model_activity_traces (
        run_id TEXT NOT NULL,
        node_id TEXT NOT NULL,
        activity_id TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        model_identity TEXT NOT NULL,
        harness_identity TEXT NOT NULL,
        protocol_identity TEXT NOT NULL,
        outcome TEXT NOT NULL,
        trace_json TEXT NOT NULL,
        PRIMARY KEY (run_id, activity_id, attempt)
      ) STRICT;
      CREATE INDEX trace_outcome_idx ON model_activity_traces(outcome);
      CREATE INDEX trace_identity_idx ON model_activity_traces(model_identity, harness_identity, protocol_identity);
    `);
    const insert = database.prepare(`INSERT INTO model_activity_traces
      (run_id,node_id,activity_id,attempt,model_identity,harness_identity,protocol_identity,outcome,trace_json)
      VALUES (?,?,?,?,?,?,?,?,?)`);
    const entries = await readdir(runsDirectory, { withFileTypes: true });
    let traceCount = 0; let runCount = 0;
    database.exec("BEGIN IMMEDIATE");
    try {
      for (const entry of entries.filter((item) => item.isDirectory() && isTraceRunId(item.name)).sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0)) {
        const traces = await loadActivityTraces(runsDirectory, entry.name);
        if (traces.length > 0) runCount += 1;
        for (const trace of traces) {
          insert.run(trace.runId, trace.nodeId, trace.activityId, trace.attempt,
            modelIdentity(trace), harnessIdentity(trace), protocolIdentity(trace), trace.outcome, canonicalJson(trace));
          traceCount += 1;
        }
      }
      database.exec("COMMIT");
    } catch (error) { if (database.isTransaction) database.exec("ROLLBACK"); throw error; }
    return { traceCount, runCount };
  } finally { database.close(); }
}

export function modelIdentity(trace: { readonly modelId: string; readonly modelProfileVersion: string;
  readonly transportId: string; readonly transportVersion: string }): string {
  return canonicalJson([trace.modelId, trace.modelProfileVersion, trace.transportId, trace.transportVersion]);
}
export function harnessIdentity(trace: { readonly harnessId: string; readonly harnessVersion: string; readonly harnessPolicyHash: string }): string {
  return canonicalJson([trace.harnessId, trace.harnessVersion, trace.harnessPolicyHash]);
}
export function protocolIdentity(trace: { readonly protocolId: string; readonly protocolVersion: string; readonly protocolHash: string }): string {
  return canonicalJson([trace.protocolId, trace.protocolVersion, trace.protocolHash]);
}
