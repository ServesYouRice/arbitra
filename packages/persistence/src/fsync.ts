import { open } from "node:fs/promises";
import { dirname, resolve } from "node:path";

export type FsyncPolicy = "always" | "expensive-only" | "never";
export type DurabilityClass = "cheap" | "expensive";

export const DEFAULT_FSYNC_POLICY: FsyncPolicy = "expensive-only";

export interface Fsyncable {
  sync(): Promise<void>;
}

export function shouldFsync(policy: FsyncPolicy, durability: DurabilityClass): boolean {
  return policy === "always" || (policy === "expensive-only" && durability === "expensive");
}

export async function fsync(
  target: Fsyncable,
  policy: FsyncPolicy = DEFAULT_FSYNC_POLICY,
  durability: DurabilityClass = "expensive",
): Promise<void> {
  if (shouldFsync(policy, durability)) await target.sync();
}

export type OpenDirectory = (path: string) => Promise<(Fsyncable & { close(): Promise<void> }) | null>;

// Node cannot open a directory for fsync on Windows.
export const openDirectory: OpenDirectory = async (path) => process.platform === "win32" ? null : open(path, "r");

export async function syncDirectory(path: string, openHandle: OpenDirectory = openDirectory): Promise<void> {
  let handle;
  try {
    handle = await openHandle(path);
    await handle?.sync();
  } catch (error) {
    if (!(error instanceof Error && "code" in error && (error.code === "EINVAL" || error.code === "ENOTSUP"))) throw error;
  } finally {
    await handle?.close();
  }
}

/** Recursive mkdir returns the first directory created. Each new name lives in its parent. */
export function createdParents(directory: string, firstCreated: string | undefined): string[] {
  if (firstCreated === undefined) return [];
  const parents: string[] = [];
  const first = resolve(firstCreated);
  let current = resolve(directory);
  for (;;) {
    const parent = dirname(current);
    parents.push(parent);
    if (current === first) return parents;
    if (parent === current) throw new Error("CREATED_DIRECTORY_OUTSIDE_PATH");
    current = parent;
  }
}
