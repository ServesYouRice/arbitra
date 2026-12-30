import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { HostLookup } from "./discovery.js";

/**
 * Host-local record of the last observed subscription usage limit per CLI transport, so
 * preflight can report "usage limit reached until <reset>" without spending a model call.
 * It holds only the transport, the model for a CLI whose limits are per model, the reset time
 * and a bounded, redacted message.
 *
 * A CLI whose limits are per model (`limitsPerModel`, the Antigravity CLI) records each model's
 * limit under the model: observed live (November 21, 2026), Gemini 4 Argon met a weekly limit of
 * its own while the other Gemini models had all of theirs, and a limit kept for the whole CLI
 * would have refused a run on those too.
 */
export interface CliUsageLimit { readonly shared?: boolean; readonly transport: string; readonly modelId?: string; readonly observedAt: number; readonly resetsAt: number | null; readonly message: string }
export interface CliLimitLedger {
  record(limit: CliUsageLimit): Promise<void>;
  /** Clears the transport's limit and, given a model, that model's own: a call that was answered shows neither is in force. */
  clear(transport: string, modelId?: string): Promise<void>;
  /** The limit still in force at `now`, the transport's or (given a model) that model's own: before its reset, or within
   * five hours when the reset is unknown. */
  current(transport: string, now: number, modelId?: string): Promise<CliUsageLimit | null>;
}

const UNKNOWN_RESET_WINDOW_MS = 5 * 60 * 60 * 1_000;
/**
 * Each key has its own atomic replacement in the .d directory. The previous
 * single-file cache is ignored so clearing a limit cannot revive an old entry.
 */
export function fileLimitLedger(path: string): CliLimitLedger {
  const directory = path + ".d";
  const entryPath = (transport: string, modelId?: string) => {
    const key = JSON.stringify([transport, modelId]);
    return join(directory, createHash("sha256").update(key).digest("hex") + ".json");
  };
  return {
    async record(limit) {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const temporary = join(directory, randomUUID() + ".tmp");
      try {
        await writeFile(temporary, JSON.stringify({ ...limit, message: limit.message.slice(0, 400) }) + "\n", { flag: "wx", mode: 0o600 });
        await rename(temporary, entryPath(limit.transport, limit.modelId));
      } catch (error) {
        await rm(temporary, { force: true }).catch(() => undefined);
        throw error;
      }
    },
    async clear(transport, modelId) {
      const files = [entryPath(transport)];
      if (modelId !== undefined) files.push(entryPath(transport, modelId));
      await Promise.all(files.map((file) => rm(file, { force: true })));
    },
    async current(transport, now, modelId) {
      try {
        const entry = JSON.parse(await readFile(entryPath(transport, modelId), "utf8")) as CliUsageLimit;
        if (entry.transport !== transport || entry.modelId !== modelId || !Number.isFinite(entry.observedAt)
          || (entry.resetsAt !== null && !Number.isFinite(entry.resetsAt)) || typeof entry.message !== "string") return null;
        const active = entry.resetsAt !== null ? entry.resetsAt > now : now - entry.observedAt < UNKNOWN_RESET_WINDOW_MS;
        return active ? entry : null;
      } catch { return null; }
    },
  };
}

/** `$XDG_CACHE_HOME/arbitra`, `~/Library/Caches/arbitra` or `%LOCALAPPDATA%\arbitra`. */
export function defaultLimitLedgerPath(lookup: HostLookup, platform: NodeJS.Platform): string | null {
  const override = lookup("ARBITRA_CLI_LIMITS_FILE");
  if (override !== undefined && override !== "") return override;
  const home = lookup(platform === "win32" ? "USERPROFILE" : "HOME");
  const base = platform === "win32" ? lookup("LOCALAPPDATA") ?? (home === undefined ? undefined : join(home, "AppData", "Local"))
    : lookup("XDG_CACHE_HOME") ?? (home === undefined ? undefined : platform === "darwin" ? join(home, "Library", "Caches") : join(home, ".cache"));
  return base === undefined ? null : join(base, "arbitra", "subscription-limits.json");
}
