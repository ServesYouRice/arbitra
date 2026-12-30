import { createHash, randomBytes } from "node:crypto";
import { chmod, constants, copyFile, link, lstat, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative } from "node:path";
import { redactSecrets } from "@arbitra/security/redaction";
import { concreteWritePath } from "@arbitra/security/write-partitions";
import { type RepositorySnapshot, fileContent } from "./repository.js";
import type { TestingPlanExecutionOutcome } from "./testing-plan-executor.js";
import { verificationSnapshotFingerprint } from "./verification-execution.js";

export interface TestingChangeSet {
  readonly schemaVersion: 1;
  readonly planFingerprint: string;
  readonly baselineFingerprint: string;
  readonly snapshotFingerprint: string;
  readonly verificationArtifactIds: readonly string[];
  readonly files: readonly { path: string; expectedHash: string | null; contentHash: string; content: string }[];
}

/** Exact UTF-8 create/replace payloads. Applying them requires comparing expectedHash
 * with the destination bytes; generation never changes the user's checkout. */
export function testingChangeSet(baseline: RepositorySnapshot, current: RepositorySnapshot, outcome: TestingPlanExecutionOutcome): TestingChangeSet {
  const fingerprint = verificationSnapshotFingerprint(current);
  if (!outcome.passed || outcome.reasons.length !== 0 || outcome.snapshotFingerprint !== fingerprint
    || outcome.tasks.length === 0 || outcome.tasks.some(({ state }) => state !== "completed")
    || outcome.finalVerification.length !== outcome.tasks.length
    || outcome.tasks.some(({ taskId }) => !outcome.finalVerification.some((result) => result.taskId === taskId && result.status === "passed" && result.snapshotFingerprint === fingerprint))) throw new Error("TESTING_VERIFIED_CHANGE_SET_REQUIRED");
  const original = new Map(baseline.files.map((file) => [file.path, digest(fileContent(file))]));
  if (original.size !== baseline.files.length || new Set(current.files.map(({ path }) => path)).size !== current.files.length) throw new Error("TESTING_CHANGE_SET_DUPLICATE_PATH");
  if (baseline.files.some(({ path }) => !current.files.some((file) => file.path === path))) throw new Error("TESTING_CHANGE_SET_DELETION_UNSUPPORTED");
  const files: TestingChangeSet["files"][number][] = [];
  for (const file of current.files) {
    const { path } = file; const content = fileContent(file); const contentHash = digest(content); const expectedHash = original.get(path) ?? null;
    if (expectedHash === contentHash) continue;
    concreteWritePath(path);
    // Artifact persistence redacts secrets. Do not silently deliver altered bytes
    // while claiming the hashes/checks describe the original verified content.
    if (redactSecrets(content).text !== content) throw new Error(`TESTING_CHANGE_SET_REDACTION_REQUIRED:${path}`);
    files.push({ path, expectedHash, contentHash, content });
  }
  if (files.length === 0) throw new Error("TESTING_CHANGE_SET_EMPTY");
  files.sort((left, right) => left.path.localeCompare(right.path));
  return { schemaVersion: 1, planFingerprint: outcome.planFingerprint, baselineFingerprint: verificationSnapshotFingerprint(baseline),
    snapshotFingerprint: fingerprint, verificationArtifactIds: outcome.finalVerification.map(({ artifactId }) => artifactId), files };
}
type AppliedFile = { path: string; contentHash: string; created: boolean };
export interface TestingChangeSetApplication {
  readonly target: string;
  readonly applied: readonly AppliedFile[];
  readonly alreadyApplied?: readonly string[];
}

export class ChangeSetApplicationError extends Error {
  constructor(readonly progress: TestingChangeSetApplication & { remaining: string[]; stale: string[] }, cause?: unknown) {
    super(progress.stale.length > 0 ? `TESTING_CHANGE_SET_STALE_DESTINATION:${progress.stale.join(",")}`
      : `TESTING_CHANGE_SET_WRITE_FAILED:${progress.remaining[0]}`, { cause });
  }
}

async function destinationState(destination: string, path: string) {
  try {
    const entry = await lstat(destination);
    if (!entry.isFile()) throw new Error(`TESTING_CHANGE_SET_DESTINATION_NOT_FILE:${path}`);
    return { hash: createHash("sha256").update(await readFile(destination)).digest("hex"), mode: entry.mode & 0o777 };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function createExclusive(temporary: string, destination: string): Promise<void> {
  try { await link(temporary, destination); }
  catch (error) {
    if (!["ENOSYS", "ENOTSUP", "EOPNOTSUPP", "EPERM", "EXDEV", "EMLINK"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    // Node removes a partial copy on failure after opening the destination. Never unlink
    // by name here: an exclusive open may have failed before we owned anything.
    await copyFile(temporary, destination, constants.COPYFILE_EXCL);
  }
}

/**
 * Check every baseline before writing, then recheck each path just before installation.
 * New files are exclusive. For replacements an edit can still race the final hash and
 * rename. A retry skips verified bytes and never rolls back a completed write.
 */
export async function applyTestingChangeSet(changeSet: Pick<TestingChangeSet, "files">, targetDirectory: string): Promise<TestingChangeSetApplication> {
  const target = await realpath(targetDirectory);
  if (!(await lstat(target)).isDirectory()) throw new Error("TESTING_CHANGE_SET_TARGET_NOT_DIRECTORY");
  const stale: string[] = [];
  const applied: AppliedFile[] = [];
  const alreadyApplied: string[] = [];
  const planned: TestingChangeSet["files"][number][] = [];
  const paths = new Set<string>();
  const progress = (): TestingChangeSetApplication => ({ target, applied, ...(alreadyApplied.length ? { alreadyApplied } : {}) });
  const failure = (cause?: unknown) => {
    const done = new Set([...alreadyApplied, ...applied.map(({ path }) => path)]);
    return new ChangeSetApplicationError({ ...progress(), stale, remaining: [...paths].filter((path) => !done.has(path)) }, cause);
  };
  for (const file of changeSet.files) {
    const path = concreteWritePath(file.path);
    if (paths.has(path)) throw new Error(`TESTING_CHANGE_SET_DUPLICATE_PATH:${path}`);
    paths.add(path);
    if (digest(file.content) !== file.contentHash) throw new Error(`TESTING_CHANGE_SET_CONTENT_MISMATCH:${path}`);
    await assertNoLinkedAncestor(target, path);
    const current = (await destinationState(join(target, path), path))?.hash ?? null;
    if (current === file.contentHash) alreadyApplied.push(path);
    else if (current !== file.expectedHash) stale.push(path);
    else planned.push({ ...file, path });
  }
  if (stale.length > 0) throw failure();
  for (const file of planned) {
    const { path, contentHash, expectedHash } = file;
    const destination = join(target, path);
    try {
      await assertNoLinkedAncestor(target, path);
      await mkdir(dirname(destination), { recursive: true });
      const temporary = join(dirname(destination), `.arbitra-apply-${randomBytes(6).toString("hex")}`);
      try {
        const preserveMode = expectedHash !== null && process.platform !== "win32";
        await writeFile(temporary, file.content, { encoding: "utf8", flag: "wx", ...(preserveMode ? { mode: 0o600 } : {}) });
        await assertNoLinkedAncestor(target, path);
        const entry = await destinationState(destination, path);
        const current = entry?.hash ?? null;
        if (current === contentHash) { alreadyApplied.push(path); continue; }
        if (current !== expectedHash) { stale.push(path); throw failure(); }
        if (expectedHash === null) {
          try { await createExclusive(temporary, destination); }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code === "EEXIST") stale.push(path);
            throw error;
          }
        } else {
          // Creation respects umask. Restore the exact permission bits only once the bytes are ready.
          if (preserveMode && entry !== null) await chmod(temporary, entry.mode);
          await rename(temporary, destination);
        }
        applied.push({ path, contentHash, created: expectedHash === null });
      } finally { await rm(temporary, { force: true }); }
    } catch (error) {
      if (error instanceof ChangeSetApplicationError) throw error;
      if (error instanceof Error && /^TESTING_CHANGE_SET_(SYMLINK_REFUSED|DESTINATION_NOT_FILE):/u.test(error.message)) stale.push(path);
      throw failure(error);
    }
  }
  return progress();
}

async function assertNoLinkedAncestor(target: string, path: string): Promise<void> {
  let current = target;
  for (const part of path.split("/")) {
    current = join(current, part);
    try { if ((await lstat(current)).isSymbolicLink()) throw new Error(`TESTING_CHANGE_SET_SYMLINK_REFUSED:${path}`); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  }
  const inside = relative(target, current);
  if (inside.startsWith("..") || isAbsolute(inside)) throw new Error(`TESTING_CHANGE_SET_PATH_OUTSIDE_TARGET:${path}`);
}

function digest(value: string): string { return createHash("sha256").update(value).digest("hex"); }
