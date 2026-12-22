import { lstat, readdir } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { dirname, join, relative, sep } from "node:path";
import { RepositoryPathGuard } from "@arbitra/security/path-guard";
import { maskPrivateKeyBlocks } from "@arbitra/security/redaction";
import type { RunScope } from "@arbitra/schemas/config.js";
import { leaveOutPath, leftOut } from "./leave-outs.js";
import { AGENT_INSTRUCTION_FILE_LIMIT, byNearness, isAgentInstructionFile } from "./agent-instructions.js";

export interface SourceFile {
  readonly path: string;
  readonly lines: readonly string[];
  readonly byteLength: number;
  readonly lineStartBytes: readonly number[];
  /** Present when every line ended in "\r\n": the "\r" is then not in `lines`, and `fileContent` restores it. */
  readonly lineEnding?: "\r\n";
}

/** The file's text as it is on disk (private key blocks masked), for hashing and writing; prompts read `lines`. */
export function fileContent(file: Pick<SourceFile, "lines" | "lineEnding">): string { return file.lines.join(file.lineEnding ?? "\n"); }

export interface RepositorySnapshot {
  readonly root: string;
  readonly files: readonly SourceFile[];
  /** The project's instructions for coding agents, when the scope reads them (`scope.agentInstructions`): context for the finders, not audited. */
  readonly instructions?: readonly SourceFile[];
  /** How the files were chosen: from Git's listing, in a folder of no Git project, or with Git left out by `scope.plainFolder`. */
  readonly listing?: GitListingUse;
}
export type GitListingUse = "listed" | "none" | "off";

/**
 * The version of the rules that choose a snapshot's files, recorded with each run so a resume reads its files again by
 * the rules it was read by. 1 (a run that records none): a diff leaves out only arbitra's own `.arbitra/`, and a Git
 * project whose files Git cannot list is read whole. 2: a diff leaves out every folder the whole-project walk skips
 * (hidden folders, `build`, `dist` and the like), and such a project is refused.
 */
export const SNAPSHOT_RULES = 2;

const SKIPPED_DIRECTORIES = new Set([".git", "node_modules", "dist", "build", "coverage", ".pnpm-store", ".runs", ".vite"]);
// Source a model can audit, not content or data: Markdown, MDX, JSON and YAML stay out unless the scope's `alsoRead`
// names configuration or documentation (`fileKind` below). A test run on an Astro blog
// (October 22, 2026) left out all 30 of its `.astro` pages, layouts and components, so single-file components, shell
// scripts and the C family were added with the other common languages. A web app manifest is read with the page
// source: on nextra (October 23, 2026) the app's "peer-to-peer" claim was only in `public/manifest.webmanifest`.
const SCANNED_EXTENSIONS = new Set([
  ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".vue", ".svelte", ".astro", ".html", ".css", ".scss", ".webmanifest",
  ".py", ".go", ".rs", ".java", ".kt", ".scala", ".groovy", ".rb", ".cs", ".fs", ".php", ".swift", ".dart",
  ".c", ".h", ".cc", ".cpp", ".cxx", ".hpp", ".hh", ".m", ".mm", ".zig",
  ".ex", ".exs", ".erl", ".hs", ".ml", ".clj", ".cljs", ".jl", ".lua", ".pl", ".pm", ".r", ".sol",
  ".sh", ".bash", ".ps1", ".psm1", ".sql", ".prisma", ".graphql", ".gql", ".proto", ".tf",
]);
/**
 * What `scope.alsoRead` adds. Configuration is read like code: on a deployment repository its manifests are the
 * system. Lock files are written by their package manager, and one can pass the size limit and refuse the project.
 * An environment file is read only as a template (`.env.example`); a filled one holds secrets, tracked or not.
 */
const CONFIGURATION_EXTENSIONS = new Set([".yaml", ".yml", ".json", ".jsonc", ".json5", ".toml", ".ini", ".cfg", ".conf", ".properties", ".hcl", ".nix", ".service", ".timer", ".socket"]);
const CONFIGURATION_NAMES = /^(?:dockerfile|containerfile|caddyfile|makefile|gnumakefile|justfile|procfile|vagrantfile|jenkinsfile|tiltfile|\.htaccess|requirements(?:[-_.][\w.-]+)?\.txt|constraints\.txt)$|^(?:dockerfile|containerfile)\.[\w.-]+$|\.dockerfile$/u;
const LOCK_FILES = new Set(["pnpm-lock.yaml", "package-lock.json", "npm-shrinkwrap.json", "packages.lock.json", "composer.lock", ".terraform.lock.hcl", "deno.lock", "flake.lock"]);
const DOCUMENTATION_EXTENSIONS = new Set([".md", ".mdx", ".markdown", ".rst", ".adoc", ".asciidoc"]);
const TEMPLATE_SUFFIX = /\.(?:example|sample|template|tpl|tmpl|dist|j2)$/u;
const ENVIRONMENT_FILE = /^\.env(?:\..+)?$|\.env$/u;
/**
 * Hidden folders that hold a project's own checks and settings, entered when the scope reads configuration. Any other
 * stays out (`.aws`, `.ssh` and `.kube` hold credentials, `.terraform` downloads); `.github` was always entered. Observed
 * live (November 30, 2026): a deployment repository's checks are in `.claude/hooks`, so an exploration and both reviewers
 * of a Feature recorded them as files they could not read, which blocked the review and withheld the plan.
 */
const CONFIGURATION_FOLDERS = new Set([".claude", ".circleci", ".devcontainer", ".forgejo", ".gitea", ".githooks", ".gitlab", ".husky"]);
/** One person's own settings, which can hold keys, and an agent's checkouts of the whole project. */
const PERSONAL_SETTINGS = /(?:^|\/)\.claude\/settings\.local\.json$/u;
const AGENT_WORKTREES = /(?:^|\/)\.claude\/worktrees$/u;

export type FileKind = "source" | "configuration" | "documentation";

/** What a file is to a snapshot by its name, or null for a file no snapshot reads (data, images, a filled `.env`). */
export function fileKind(path: string): FileKind | null {
  if (PERSONAL_SETTINGS.test(path)) return null;
  const name = (path.split("/").at(-1) ?? "").toLowerCase();
  const extension = (text: string): string => text.includes(".") ? text.slice(text.lastIndexOf(".")) : "";
  if (SCANNED_EXTENSIONS.has(extension(name))) return "source";
  const template = TEMPLATE_SUFFIX.test(name);
  const inner = template ? name.replace(TEMPLATE_SUFFIX, "") : name;
  if (ENVIRONMENT_FILE.test(inner)) return template ? "configuration" : null;
  if (LOCK_FILES.has(inner)) return null;
  if (CONFIGURATION_EXTENSIONS.has(extension(inner)) || CONFIGURATION_NAMES.test(inner)) return "configuration";
  if (DOCUMENTATION_EXTENSIONS.has(extension(inner))) return "documentation";
  return null;
}

/** Whether a scope reads a file of this path: source always, the other kinds when `alsoRead` names them. */
function scopeReads(scope: RunScope): (path: string) => boolean {
  const kinds = new Set<FileKind>(["source", ...(scope.alsoRead ?? [])]);
  return (path) => { const kind = fileKind(path); return kind !== null && kinds.has(kind); };
}
/**
 * Whether a scope reads what is in a folder, by its path from the root: one rule for the walk, a project inside the
 * root, the instruction files and every kind of diff. It judges the last folder of the path; `inReadFolders` judges all
 * of them, for a file Git names without a walk.
 */
function entersFolder(scope: RunScope): (path: string) => boolean {
  const configuration = scope.alsoRead?.includes("configuration") === true;
  return (path) => {
    const name = path.split("/").at(-1) ?? "";
    if (name.startsWith(".") && name !== ".github" && !(configuration && CONFIGURATION_FOLDERS.has(name))) return false;
    return !SKIPPED_DIRECTORIES.has(name) && !AGENT_WORKTREES.test(path);
  };
}
function inReadFolders(scope: RunScope): (path: string) => boolean {
  const enters = entersFolder(scope);
  return (path) => path.split("/").slice(0, -1).every((_, index, folders) => enters(folders.slice(0, index + 1).join("/")));
}
const MAXIMUM_FILE_BYTES = 512 * 1024;
/**
 * The most source files a snapshot reads before it refuses the scope. 400 refused veritra (October 25, 2026; 427
 * source files, about 100,000 lines once generated files are left out), a project a subscription audits in a day. At
 * about 250 lines a file, 1,000 files is about 250,000 lines, some 170M tokens at the 600 to 700 a line the real runs
 * measured: a guard against a home folder or a large monorepo, not a budget, which the run's token limit is.
 */
export const SNAPSHOT_FILE_LIMIT = 1_000;
const TEST_METADATA = new Set(["package.json", "pnpm-workspace.yaml", "pyproject.toml", "pytest.ini", "tox.ini", "setup.cfg", "Cargo.toml", "go.mod", "Makefile", "build.gradle", "pom.xml"]);
const runGit = promisify(execFile);
export interface RepositoryGit { run(root: string, args: readonly string[]): Promise<string> }
/**
 * The audited repository is untrusted, and its own Git configuration can name programs Git runs while reading it
 * (`core.fsmonitor`, a filter's driver, an external diff), so reads switch those off (arbitra's audit of itself,
 * October 19, 2026). `--no-ext-diff` and `--no-textconv` are options of diff and show, added where those run.
 */
const SAFE_GIT_READ = ["-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false", "-c", "diff.external="] as const;
export const defaultGit: RepositoryGit = { async run(root, args) {
  const [command, ...rest] = args;
  const safeArgs = command === "diff" ? ["diff", "--no-ext-diff", "--no-textconv", ...rest] : command === "show" ? ["show", "--no-textconv", ...rest] : args;
  return (await runGit("git", [...SAFE_GIT_READ, "-C", root, ...safeArgs], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, windowsHide: true })).stdout;
} };

/**
 * A read-only snapshot of the repository's source files.
 *
 * Audit and Feature modes are read-only (spec §2.1), so this only ever reads. Line start
 * offsets are carried because finding validation checks every cited line against them.
 */
export async function snapshotRepository(root: string, maximumFiles = SNAPSHOT_FILE_LIMIT, options: { readonly scope?: RunScope; readonly git?: RepositoryGit; readonly includeTestMetadata?: boolean; readonly additionalPaths?: readonly string[]; readonly rules?: number } = {}): Promise<RepositorySnapshot> {
  if (!Number.isSafeInteger(maximumFiles) || maximumFiles < 1) throw new RangeError("INVALID_MAXIMUM_FILES");
  const guard = await RepositoryPathGuard.create(root);
  const scope = options.scope ?? { kind: "repository" };
  const additional = new Set((options.additionalPaths ?? []).map((path) => relative(guard.root, guard.resolve(path)).split(sep).join("/")));
  // Leave-outs are read by the rule New run counts with (`leave-outs.ts`). One that names nothing inside the project,
  // and one covering the whole of it, which would leave nothing to audit, are refused rather than guessed at.
  const exclude = scope.exclude ?? [];
  const outside = exclude.find((entry) => leaveOutPath(entry) === null);
  if (outside !== undefined) throw new Error(`SCOPE_EXCLUSION_NOT_IN_REPOSITORY:${outside}`);
  if (exclude.some((entry) => leaveOutPath(entry) === "")) throw new Error("SCOPE_EXCLUSION_COVERS_REPOSITORY");
  const excluded = (path: string): boolean => leftOut(exclude, path);
  const reads = scopeReads(scope);
  const eligible = (path: string): boolean => !excluded(path) && (reads(path) || options.includeTestMetadata === true && (TEST_METADATA.has(path.split("/").at(-1) ?? "") || additional.has(path)));
  const rules = options.rules ?? SNAPSHOT_RULES;
  const instructions = scope.agentInstructions === true ? await agentInstructionFiles(guard, scope, options.git ?? defaultGit, rules) : null;
  const withInstructions = (snapshot: RepositorySnapshot): RepositorySnapshot => instructions === null ? snapshot : Object.freeze({ ...snapshot, instructions });
  if (scope.kind === "diff") return withInstructions(await snapshotDiff(guard, scope, maximumFiles, options.git ?? defaultGit, eligible, rules));
  const { paths, listing } = await sourcePaths(root, guard, scope, maximumFiles + 1, options.git ?? defaultGit, eligible, excluded, rules);
  if (paths.length > maximumFiles) throw new Error(`REPOSITORY_FILE_LIMIT_EXCEEDED:${maximumFiles}`);
  if (scope.kind === "module" && paths.length === 0) throw new Error("MODULE_SCOPE_EMPTY");
  const files = await Promise.all(paths.sort().map(async (path): Promise<SourceFile> => sourceFile(path, await guard.readFile(path))));
  return withInstructions(Object.freeze({ root, files: Object.freeze(files), listing }));
}

/**
 * The paths of the project's instructions for coding agents (agent-instructions.ts), nearest the root first, up to
 * `AGENT_INSTRUCTION_FILE_LIMIT`. They are looked for in the whole project, whatever folders or diff the scope reads:
 * the root's file speaks for every folder. The scope's leave-outs still apply, and so does Git's ignore list, as for
 * every file a snapshot reads.
 */
export async function agentInstructionPaths(root: string, scope: RunScope, git: RepositoryGit = defaultGit): Promise<readonly string[]> {
  return agentInstructionPathsIn(await RepositoryPathGuard.create(root), scope, git);
}

async function agentInstructionPathsIn(guard: RepositoryPathGuard, scope: RunScope, git: RepositoryGit, rules = SNAPSHOT_RULES): Promise<readonly string[]> {
  const excluded = (path: string): boolean => leftOut(scope.exclude ?? [], path);
  const whole: RunScope = { kind: "repository", ...(scope.exclude === undefined ? {} : { exclude: scope.exclude }), ...(scope.plainFolder === undefined ? {} : { plainFolder: scope.plainFolder }) };
  // Walked to the end, then cut nearest the root first: the walk goes in name order, which is not nearness.
  const { paths } = await sourcePaths(guard.root, guard, whole, Number.MAX_SAFE_INTEGER, git, (path) => !excluded(path) && isAgentInstructionFile(path), excluded, rules);
  return Object.freeze(paths.sort(byNearness).slice(0, AGENT_INSTRUCTION_FILE_LIMIT));
}

async function agentInstructionFiles(guard: RepositoryPathGuard, scope: RunScope, git: RepositoryGit, rules: number): Promise<readonly SourceFile[]> {
  const paths = await agentInstructionPathsIn(guard, scope, git, rules);
  return Object.freeze(await Promise.all(paths.map(async (path) => sourceFile(path, await guard.readFile(path)))));
}

/**
 * How many files each folder at the top of a whole-repository or folders scope reads, counted without reading
 * them and without the scope's leave-outs: what New run shows when the scope is more than a run reads, so folders can
 * be left out until it fits. Counting stops at `maximumFiles`, and `complete` says whether it did; a diff scope is not
 * counted (null).
 */
export async function sourceFolderCounts(root: string, scope: RunScope, maximumFiles = 50_000, git: RepositoryGit = defaultGit): Promise<{ readonly folders: readonly { readonly path: string; readonly files: number }[]; readonly complete: boolean } | null> {
  if (scope.kind === "diff") return null;
  const guard = await RepositoryPathGuard.create(root);
  const { paths } = await sourcePaths(root, guard, scope, maximumFiles + 1, git, scopeReads(scope), () => false);
  const counts = new Map<string, number>();
  for (const path of paths.slice(0, maximumFiles)) { const folder = path.includes("/") ? path.slice(0, path.indexOf("/")) : ""; counts.set(folder, (counts.get(folder) ?? 0) + 1); }
  return Object.freeze({ folders: Object.freeze([...counts].map(([path, files]) => Object.freeze({ path, files })).sort((a, b) => b.files - a.files || a.path.localeCompare(b.path))), complete: paths.length <= maximumFiles });
}

/** The files a whole-repository or folders scope reads, by path, up to `limit` of them. */
async function sourcePaths(root: string, guard: RepositoryPathGuard, scope: RunScope, limit: number, git: RepositoryGit, eligible: (path: string) => boolean, excluded: (path: string) => boolean, rules = SNAPSHOT_RULES): Promise<{ readonly paths: string[]; readonly listing: GitListingUse }> {
  const modules = scope.kind === "module" ? scope.modules : undefined;
  if (scope.kind === "module" && (modules === undefined || modules.length === 0)) throw new Error("MODULE_SCOPE_REQUIRED");
  const modulePaths = modules?.map((path) => relative(guard.root, guard.resolve(path)).split(sep).join("/").replace(/\/$/u, ""));
  const included = (path: string): boolean => modulePaths === undefined || modulePaths.some((prefix) => prefix === "" || path === prefix || path.startsWith(`${prefix}/`));
  // In a Git work tree, files Git ignores are left out: they are generated (test reports, coverage, builds), and one
  // oversized report refused a whole project (a beach-status map's playwright-report/index.html, October 20, 2026).
  const listings = new GitListings(scope.plainFolder === true ? null : git, rules);
  await listings.add(guard.root, "");
  // A directory that cannot hold a file of the snapshot is not entered: an excluded, unselected or ignored tree costs
  // no traversal, and cannot fail the snapshot when it is unreadable (arbitra's audit of itself, October 19, 2026).
  const entered = (path: string): boolean => !excluded(path) && listings.directory(path) && (included(path) || modulePaths?.some((prefix) => prefix.startsWith(`${path}/`)) === true);
  const paths: string[] = [];
  await walk(root, root, paths, limit, guard, (path) => listings.file(path) && included(path) && eligible(path), entered, entersFolder(scope), listings);
  return { paths, listing: listings.use };
}

/**
 * The files Git lists, by path from the snapshot's root. In a Git work tree that is its own listing. A folder that is
 * not one can hold several projects, each its own work tree, and each then lists its own files: without that, every
 * file their `.gitignore` covers was read, such as a deployment repository's decrypted secrets once configuration is
 * read (a handbook and its deployment repository audited together, November 26, 2026).
 */
interface WorkTreeListing { readonly base: string; readonly files: ReadonlySet<string>; readonly directories: ReadonlySet<string> }
class GitListings {
  readonly #trees: WorkTreeListing[] = [];
  /** Null for a scope that reads the folder without asking Git (`scope.plainFolder`). */
  constructor(private readonly git: RepositoryGit | null, private readonly rules: number) {}

  get use(): GitListingUse { return this.git === null ? "off" : this.#trees.length === 0 ? "none" : "listed"; }

  /** Adds the work tree at `directory`, `base` from the root; a folder of no Git project adds nothing, and one Git cannot list is refused. */
  async add(directory: string, base: string): Promise<void> {
    if (this.git === null) return;
    const listed = await gitListedFiles(directory, base, this.git, this.rules);
    if (listed === null) return;
    const files = new Set([...listed].map((path) => base === "" ? path : `${base}/${path}`));
    const directories = new Set([...files].flatMap((path) => path.split("/").slice(0, -1).map((_, index, parts) => parts.slice(0, index + 1).join("/"))));
    this.#trees.push({ base, files, directories });
  }

  #tree(path: string): WorkTreeListing | undefined { return this.#trees.find(({ base }) => base === "" || path === base || path.startsWith(`${base}/`)); }
  /** Whether a work tree already lists `path`, so a `.git` below it is not a project of its own. */
  covered(path: string): boolean { return this.#tree(path) !== undefined; }
  file(path: string): boolean { const tree = this.#tree(path); return tree === undefined || tree.files.has(path); }
  directory(path: string): boolean { const tree = this.#tree(path); return tree === undefined || path === tree.base || tree.directories.has(path); }
}

/**
 * The files Git tracks or would track (untracked but not ignored), relative to `directory`; null for a folder of no Git
 * project. A Git project whose listing fails (Git missing, a folder another user owns, a damaged repository) is refused:
 * without the listing nothing says which files Git ignores, and reading them all would send a model files the person
 * never meant to share. `scope.plainFolder` reads such a folder whole, as an explicit choice. A run of the first rules read
 * it whole and sent it already, so its resume reads the same files again.
 */
async function gitListedFiles(directory: string, base: string, git: RepositoryGit, rules: number): Promise<ReadonlySet<string> | null> {
  try { return new Set((await git.run(directory, ["ls-files", "--cached", "--others", "--exclude-standard", "-z"])).split("\0").filter((path) => path !== "")); }
  catch (error) {
    if (rules < 2 || !await inGitProject(directory)) return null;
    throw Object.assign(new Error(`REPOSITORY_GIT_LISTING_FAILED:${base === "" ? "." : base}: Git could not say which files of this project it ignores, so nothing was read: ${gitFailure(error)}`), { statusCode: 409, cause: error });
  }
}

/** Whether `directory` or a folder above it holds a `.git`, as Git itself looks for its project. */
async function inGitProject(directory: string): Promise<boolean> {
  for (let folder = directory; ; folder = dirname(folder)) {
    try { await lstat(join(folder, ".git")); return true; }
    // A folder that cannot be looked into is not known to be outside a project.
    catch (error) { if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return true; }
    if (dirname(folder) === folder) return false;
  }
}

/** The first line Git wrote, or why it did not run. */
function gitFailure(error: unknown): string {
  if ((error as NodeJS.ErrnoException).code === "ENOENT") return "Git was not found on this computer";
  const { stderr, message } = error as { readonly stderr?: unknown; readonly message?: unknown };
  return (typeof stderr === "string" && stderr.trim() !== "" ? stderr : String(message)).trim().split("\n")[0] ?? "";
}

async function walk(root: string, directory: string, into: string[], limit: number, guard: RepositoryPathGuard, included: (path: string) => boolean, entered: (path: string) => boolean, enters: (path: string) => boolean, listings: GitListings): Promise<void> {
  if (into.length >= limit) return;
  const entries = await readdir(directory, { withFileTypes: true });
  const here = relative(root, directory).split(sep).join("/");
  if (here !== "" && !listings.covered(here) && entries.some(({ name }) => name === ".git")) await listings.add(directory, here);
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (into.length >= limit) return;
    const full = join(directory, entry.name);
    const path = relative(root, full).split(sep).join("/");
    if (entry.isDirectory()) {
      if (!enters(path) || !entered(path)) continue;
      await walk(root, full, into, limit, guard, included, entered, enters, listings);
      continue;
    }
    // Dirent types are checked before extension and stat so file symlinks are never
    // followed into content outside the audited repository.
    if (!entry.isFile()) continue;
    if (!included(path)) continue;
    const info = await guard.stat(path);
    if (info.size > MAXIMUM_FILE_BYTES) throw new Error(`REPOSITORY_FILE_TOO_LARGE:${path}`);
    into.push(path);
  }
}

function sourceFile(path: string, text: string): SourceFile {
  const byteLength = Buffer.byteLength(text, "utf8");
  if (byteLength > MAXIMUM_FILE_BYTES) throw new Error(`REPOSITORY_FILE_TOO_LARGE:${path}`);
  // A private key is masked line by line here, in the whole file, because later redaction sees one line or range at
  // a time and finds a key only with its BEGIN and END markers together (arbitra's audit of itself, October 19).
  return Object.freeze({ path, byteLength, ...splitSourceText(maskPrivateKeyBlocks(text)) });
}

/**
 * A file's text as lines. A line ends at "\n". In a file whose every line ends in "\r\n" (Windows line endings, which
 * Git for Windows checks files out with by default) the "\r" is not part of the line, though its byte still counts
 * toward the next line's start, and `lineEnding` keeps the file's exact text for Testing's hashes and writes. Observed
 * live (October 19, 2026): with it kept, no quotation of a CRLF file could be grounded in whole lines, and every
 * Feature and Testing run on such a checkout failed. A file with mixed endings keeps each "\r" as before.
 */
export function splitSourceText(text: string): Pick<SourceFile, "lines" | "lineStartBytes" | "lineEnding"> {
  const raw = text.split("\n");
  const crlf = raw.length > 1 && raw.slice(0, -1).every((line) => line.endsWith("\r"));
  const lines = crlf ? raw.map((line, index) => index < raw.length - 1 ? line.slice(0, -1) : line) : raw;
  const lineStartBytes: number[] = [];
  let offset = 0;
  for (const line of raw) { lineStartBytes.push(offset); offset += Buffer.byteLength(line, "utf8") + 1; }
  return { lines: Object.freeze(lines), lineStartBytes: Object.freeze(lineStartBytes), ...(crlf ? { lineEnding: "\r\n" as const } : {}) };
}

async function snapshotDiff(guard: RepositoryPathGuard, scope: RunScope, maximumFiles: number, git: RepositoryGit, eligible: (path: string) => boolean, rules: number): Promise<RepositorySnapshot> {
  const mode = scope.diffMode ?? "range";
  let target: string[];
  let revision: string | null;
  if (mode === "staged") { target = ["--cached"]; revision = ""; }
  else if (mode === "working_tree") { target = ["HEAD"]; revision = null; }
  else if (scope.revisionRange !== undefined) {
    const match = /^(.+?)(\.\.\.?)(.+)$/u.exec(scope.revisionRange);
    const base = match?.[1]; const head = match?.[3];
    if (base === undefined || head === undefined) throw new Error("INVALID_DIFF_RANGE");
    validateRevision(base); validateRevision(head);
    revision = (await git.run(guard.root, ["rev-parse", "--verify", `${head}^{commit}`])).trim();
    const resolvedBase = match?.[2] === "..." ? (await git.run(guard.root, ["merge-base", base, revision])).trim() : base;
    target = [resolvedBase, revision];
  } else {
    if (scope.base === undefined || scope.head === undefined) throw new Error("DIFF_REVISIONS_REQUIRED");
    validateRevision(scope.base); validateRevision(scope.head);
    revision = (await git.run(guard.root, ["rev-parse", "--verify", `${scope.head}^{commit}`])).trim();
    target = [scope.base, revision];
  }
  // Paths are relative to the audited directory, which can be one package of a larger work tree: `--relative` keeps
  // the diff to it and prints its paths from it, as `ls-files` does, and "./" reads a revision's path from it too.
  const names = await git.run(guard.root, ["diff", "--name-only", "--relative", "--diff-filter=ACMR", "-z", ...target, "--"]);
  // The working tree's changes include files never added, which `git diff` does not list; ignored ones stay out.
  const untracked = mode === "working_tree" ? await git.run(guard.root, ["ls-files", "--others", "--exclude-standard", "-z"]) : "";
  // A folder the repository walk skips is skipped here too, whether a person committed it or left it untracked: build
  // output, dependencies and hidden folders, arbitra's own saved plans (`.arbitra/`) among them.
  // A run read by the first rules (`SNAPSHOT_RULES`) is read by them again, so its resume finds the files it read.
  const readable = rules >= 2 ? inReadFolders(scope) : (path: string) => !path.startsWith(".arbitra/");
  const listed = [...new Set(`${names}\0${untracked}`.split("\0").filter((path) => path !== "" && readable(path) && eligible(path)))].sort();
  // The working tree is read from disk, where a listed path can be a symbolic link or lie inside one: Git for Windows
  // lists the files inside a junction. Such a path is left out, as the repository walk leaves out every link, rather
  // than failing the snapshot when the link points outside the root.
  const paths = revision === null ? (await Promise.all(listed.map(async (path) => await plainFile(guard.root, path) ? [path] : []))).flat() : listed;
  if (paths.length > maximumFiles) throw new Error(`REPOSITORY_FILE_LIMIT_EXCEEDED:${maximumFiles}`);
  const files = await Promise.all(paths.map(async (path) => {
    guard.resolve(path);
    const text = revision === null ? await guard.readFile(path) : await git.run(guard.root, ["show", `${revision}:./${path}`]);
    return sourceFile(path, text);
  }));
  return Object.freeze({ root: guard.root, files: Object.freeze(files), listing: "listed" });
}

/** Whether `path` is a regular file reached through directories only, none of them a link (a junction is one). */
async function plainFile(root: string, path: string): Promise<boolean> {
  const parts = path.split("/");
  for (let index = 1; index <= parts.length; index += 1) {
    const entry = await lstat(join(root, ...parts.slice(0, index)));
    if (entry.isSymbolicLink() || !(index === parts.length ? entry.isFile() : entry.isDirectory())) return false;
  }
  return true;
}

function validateRevision(value: string): void {
  if (value.trim() === "" || value.startsWith("-") || /[\s\0:]/u.test(value)) throw new Error("INVALID_DIFF_REVISION");
}
