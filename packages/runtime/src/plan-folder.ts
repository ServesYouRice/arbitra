import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

/**
 * A saved plan's folder: written whole or not at all, with a manifest of what was saved, and read back with what is
 * missing or changed since. The export used to write its files one by one into the final folder, so an interrupted
 * save left a folder that read as a saved plan.
 */
export const MANIFEST_FILE = "manifest.json";
/** The files the person and the executing agent fill in; every other file stays as saved. */
export const MUTABLE_FILES = ["PROGRESS.md", "results.json"] as const;

export interface PlanManifest {
  readonly version: 1;
  /** The full run ID; the folder's name holds its first eight characters only. */
  readonly run: string;
  readonly folder: string;
  readonly savedAt: string;
  /** SHA-256 of the plan as the run recorded it, so a later version of the plan is told from this one. */
  readonly plan: string;
  /** The project as the audit read it, and whether it still matched when the plan was saved. */
  readonly source: { readonly digest: string | null; readonly gitHead: string | null; readonly matched: boolean };
  readonly evidence: unknown;
  /** The list of commands that wait for a person's approval (`commands.json`), by its short digest; null when there is none. */
  readonly commands: string | null;
  /** The plan's tasks and checks, and the task each issue's entry of `results.json` is for. */
  readonly results: { readonly tasks: readonly string[]; readonly entries: readonly { readonly issue: string; readonly task: string }[] };
  /** SHA-256 of each file that stays as saved, by its path in the folder. */
  readonly files: Readonly<Record<string, string>>;
  readonly mutable: readonly string[];
}

/**
 * - `complete`: every file is there, as saved.
 * - `changed`: every file is there, and some differ from what was saved.
 * - `incomplete`: files are missing, so the folder is not a plan to carry out.
 * - `legacy`: saved before plans had a manifest, with every file its README names.
 */
export type PlanFolderState = "complete" | "changed" | "incomplete" | "legacy";
export interface PlanFolderReading { readonly state: PlanFolderState; readonly missing: readonly string[]; readonly changed: readonly string[]; readonly manifest: PlanManifest | null }

export const sha256 = (text: string | Buffer): string => createHash("sha256").update(text).digest("hex");
const posixPath = (path: string): string => path.replaceAll("\\", "/");
const readText = (path: string): Promise<string | null> => readFile(path, "utf8").catch(() => null);
const readJson = async (path: string): Promise<Record<string, unknown> | null> => {
  const text = await readText(path);
  if (text === null) return null;
  try { const value = JSON.parse(text.replace(/^\uFEFF/u, "")) as unknown; return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null; } catch { return null; }
};

/** The manifest of a folder, or null when it has none that reads as one. Paths that leave the folder are refused. */
async function readManifest(directory: string): Promise<PlanManifest | null> {
  const value = await readJson(join(directory, MANIFEST_FILE));
  if (value === null || value["version"] !== 1 || typeof value["run"] !== "string" || typeof value["files"] !== "object" || value["files"] === null) return null;
  const files = Object.entries(value["files"] as Record<string, unknown>);
  if (files.some(([path, hash]) => typeof hash !== "string" || path.startsWith("/") || /^[A-Za-z]:/u.test(path) || path.split("/").includes(".."))) return null;
  const results = value["results"] as Partial<PlanManifest["results"]> | undefined;
  const entries = Array.isArray(results?.entries) ? results.entries.filter((entry) => typeof entry?.issue === "string" && typeof entry.task === "string") : [];
  return { ...value as unknown as PlanManifest, mutable: Array.isArray(value["mutable"]) ? (value["mutable"] as unknown[]).filter((path): path is string => typeof path === "string" && !path.split("/").includes("..") && !path.startsWith("/")) : [...MUTABLE_FILES],
    results: { tasks: Array.isArray(results?.tasks) ? results.tasks.filter((task) => typeof task === "string") : [], entries } };
}

/** The files a folder saved without a manifest needs: the README, at least one prompt, and each of these its README names. */
const NAMED_BY_README = ["AGENTS.md", "PROGRESS.md", "issues.md", "questions.md", "also-found.md", "results.json", "check-results.mjs", "check-premises.mjs"];

/** What a plan folder holds against its manifest, or, for one saved before plans had a manifest, against its own README. */
export async function readPlanFolder(directory: string): Promise<PlanFolderReading> {
  const manifest = await readManifest(directory);
  const exists = (path: string): Promise<boolean> => stat(join(directory, path)).then((entry) => entry.isFile(), () => false);
  if (manifest === null) {
    const readme = await readText(join(directory, "README.md"));
    const prompts = await readdir(join(directory, "prompts"), { recursive: true }).catch(() => [] as string[]);
    const missing = [...(readme === null ? ["README.md"] : []), ...(prompts.some((path) => path.endsWith(".md")) ? [] : ["prompts"])];
    for (const name of NAMED_BY_README) if (readme?.includes(name) === true && !await exists(name)) missing.push(name);
    return { state: missing.length === 0 ? "legacy" : "incomplete", missing, changed: [], manifest: null };
  }
  const missing: string[] = []; const changed: string[] = [];
  for (const [path, hash] of Object.entries(manifest.files)) {
    const content = await readFile(join(directory, path)).catch(() => null);
    if (content === null) missing.push(path); else if (sha256(content) !== hash) changed.push(path);
  }
  for (const path of manifest.mutable) if (!await exists(path)) missing.push(path);
  return { state: missing.length > 0 ? "incomplete" : changed.length > 0 ? "changed" : "complete", missing, changed, manifest };
}

/** The name a run's plan folders share after their date: the first eight characters of its ID. */
export const runFolderName = (runId: string): string => runId.replace(/^run-/u, "").slice(0, 8);

/**
 * The folders of `.arbitra/plans` that belong to a run. The name holds only eight characters of the run's ID, so a
 * folder that records another run in full is not this run's.
 */
export async function runPlanFolders(repository: string, runId: string): Promise<readonly string[]> {
  const plans = join(repository, ".arbitra", "plans");
  const name = new RegExp(`^\\d{4}-\\d{2}-\\d{2}-${runFolderName(runId).replace(/[^A-Za-z0-9]/gu, "")}(?:-\\d+)?$`, "u");
  const entries = await readdir(plans, { withFileTypes: true }).catch(() => []);
  const folders = await Promise.all(entries.filter((entry) => entry.isDirectory() && name.test(entry.name)).map(async (entry) => {
    const directory = join(plans, entry.name);
    for (const file of [MANIFEST_FILE, "premises.json"]) {
      const recorded = (await readJson(join(directory, file)))?.["run"];
      if (typeof recorded === "string") return recorded === runId ? [directory] : [];
    }
    return [directory];
  }));
  return folders.flat();
}

const STAGING = ".saving-";
/** A save takes seconds; a staging folder a day old was left by a process that ended. */
const STAGING_KEPT_MS = 24 * 60 * 60_000;

/**
 * Writes a plan's files into a staging folder beside `directory`, checks them, and renames it into place, so the folder
 * exists whole or not at all. False when `directory` was taken meanwhile by another save; its files are not touched.
 */
export async function publishPlanFolder(directory: string, files: ReadonlyMap<string, string>, manifest: Omit<PlanManifest, "version" | "folder" | "files" | "mutable">): Promise<boolean> {
  const plans = dirname(directory);
  await mkdir(plans, { recursive: true });
  await sweepStaging(plans);
  const staging = await mkdtemp(join(plans, STAGING));
  try {
    const mutable = MUTABLE_FILES.filter((path) => files.has(path));
    for (const [path, content] of files) {
      await mkdir(dirname(join(staging, path)), { recursive: true });
      await writeFile(join(staging, path), content, { encoding: "utf8", flag: "wx" });
    }
    const complete: PlanManifest = { version: 1, folder: basename(directory), ...manifest, mutable,
      files: Object.fromEntries([...files].filter(([path]) => !(mutable as readonly string[]).includes(path)).map(([path, content]) => [posixPath(path), sha256(content)])) };
    await writeFile(join(staging, MANIFEST_FILE), `${JSON.stringify(complete, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
    const written = await readPlanFolder(staging);
    if (written.state !== "complete") throw new Error(`PLAN_NOT_WRITTEN_WHOLE: ${[...written.missing, ...written.changed].slice(0, 5).join(", ")}`);
    if (await renameInto(staging, directory)) return true;
    await rm(staging, { recursive: true, force: true });
    return false;
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

/** Renames a folder into place; false when a folder is there already. A file a scanner holds open is waited for (Windows). */
async function renameInto(from: string, to: string): Promise<boolean> {
  for (let attempt = 0; ; attempt += 1) {
    if (await stat(to).then(() => true, () => false)) return false;
    try { await rename(from, to); return true; }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (["ENOTEMPTY", "EEXIST"].includes(code)) return false;
      if (attempt >= 40 || !["EPERM", "EACCES", "EBUSY"].includes(code)) throw error;
      await delay(Math.min(250, 10 * (attempt + 1)));
    }
  }
}

async function sweepStaging(plans: string): Promise<void> {
  for (const name of await readdir(plans).catch(() => [] as string[])) {
    if (!name.startsWith(STAGING)) continue;
    const path = join(plans, name);
    const left = await stat(path).then(({ mtimeMs }) => Date.now() - mtimeMs > STAGING_KEPT_MS, () => false);
    if (left) await rm(path, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Puts back the files missing from a saved folder, from the same plan written again. Nothing that is there is replaced:
 * the person's progress, the results and any file they changed stay. The manifest then names what was put back.
 */
export async function restorePlanFolder(directory: string, files: ReadonlyMap<string, string>, reading: PlanFolderReading & { readonly manifest: PlanManifest }): Promise<readonly string[]> {
  const restored: Record<string, string> = {};
  for (const path of reading.missing) {
    const content = [...files].find(([name]) => posixPath(name) === path)?.[1];
    if (content === undefined) throw new Error(`PLAN_FILE_NOT_REBUILT: ${path}`);
    await mkdir(dirname(join(directory, path)), { recursive: true });
    // Never over a file that came back meanwhile.
    await writeFile(join(directory, path), content, { encoding: "utf8", flag: "wx" });
    if (!reading.manifest.mutable.includes(path)) restored[path] = sha256(content);
  }
  const manifest = join(directory, MANIFEST_FILE);
  const temporary = `${manifest}.tmp`;
  await writeFile(temporary, `${JSON.stringify({ ...reading.manifest, files: { ...reading.manifest.files, ...restored } }, null, 2)}\n`, "utf8");
  await rename(temporary, manifest);
  return reading.missing;
}
