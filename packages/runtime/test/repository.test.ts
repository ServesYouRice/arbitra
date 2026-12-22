import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";

import type { RunScope } from "@arbitra/schemas/config.js";
import { fileKind, snapshotRepository, sourceFolderCounts, type RepositoryGit } from "../src/repository.js";

// A directory with a name in this set cannot be read, as one without read permission cannot on a POSIX system.
const unreadable = vi.hoisted(() => new Set<string>());
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const readdir = (async (path: string, options: never) => {
    if (unreadable.has(String(path).split(/[\\/]/u).at(-1) ?? "")) throw Object.assign(new Error(`EACCES: permission denied, scandir '${String(path)}'`), { code: "EACCES" });
    return actual.readdir(path, options);
  }) as typeof actual.readdir;
  return { ...actual, readdir };
});

describe("runtime repository snapshots", () => {
  it("reads the correct version from a real Git index, worktree and revision range", async () => {
    const root = await mkdtemp(join(tmpdir(), "arbitra-git-scopes-"));
    const execute = promisify(execFile);
    const git = async (...args: string[]) => (await execute("git", ["-C", root, ...args], { encoding: "utf8", windowsHide: true })).stdout.trim();
    try {
      await git("init");
      await writeFile(join(root, "source.ts"), "original\n");
      await git("add", "source.ts");
      await git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false", "commit", "-m", "original");
      const base = await git("rev-parse", "HEAD");
      await writeFile(join(root, "source.ts"), "committed\n");
      await git("add", "source.ts");
      await git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false", "commit", "-m", "updated");
      await writeFile(join(root, "source.ts"), "staged\n");
      await git("add", "source.ts");
      await writeFile(join(root, "source.ts"), "working\n");
      const scopes = [
        { kind: "diff" as const, diffMode: "staged" as const },
        { kind: "diff" as const, diffMode: "working_tree" as const },
        { kind: "diff" as const, base, head: "HEAD" },
        { kind: "diff" as const, revisionRange: `${base}...HEAD` },
      ];
      const snapshots = await Promise.all(scopes.map((scope) => snapshotRepository(root, 5, { scope })));
      expect(snapshots.map(({ files }) => files[0]?.lines[0])).toEqual(["staged", "working", "committed", "committed"]);
      expect(await git("diff", "--name-only")).toBe("source.ts");
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  it("reads a diff of one directory of a work tree relative to it, and leaves out changes elsewhere", async () => {
    // One package of a monorepo: Git prints a diff's paths from the top of the work tree unless told otherwise.
    const top = await mkdtemp(join(tmpdir(), "arbitra-git-subdirectory-"));
    const root = join(top, "package");
    const execute = promisify(execFile);
    const git = async (...args: string[]) => (await execute("git", ["-C", top, ...args], { encoding: "utf8", windowsHide: true })).stdout.trim();
    const commit = async (message: string) => git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false", "commit", "-m", message);
    const write = async (text: string) => { for (const path of ["other.ts", "package/source.ts", "package/generated/out.ts"]) await writeFile(join(top, path), text); };
    try {
      await git("init");
      await mkdir(join(root, "generated"), { recursive: true });
      await write("original\n");
      await git("add", ".");
      await commit("original");
      const base = await git("rev-parse", "HEAD");
      await write("committed\n");
      await git("add", ".");
      await commit("updated");
      await write("staged\n");
      await git("add", ".");
      await write("working\n");
      await writeFile(join(top, "stray.ts"), "untracked outside the audited directory\n");
      const scopes = [
        { kind: "diff" as const, diffMode: "staged" as const, exclude: ["generated"] },
        { kind: "diff" as const, diffMode: "working_tree" as const, exclude: ["generated"] },
        { kind: "diff" as const, base, head: "HEAD", exclude: ["generated"] },
      ];
      const snapshots = await Promise.all(scopes.map((scope) => snapshotRepository(root, 5, { scope })));
      expect(snapshots.map(({ files }) => files.map(({ path, lines }) => `${path}: ${lines[0] ?? ""}`))).toEqual([["source.ts: staged"], ["source.ts: working"], ["source.ts: committed"]]);
    } finally { await rm(top, { recursive: true, force: true }); }
  });
  it("reads new files a working-tree diff has never added, and leaves out ones Git ignores", async () => {
    const root = await mkdtemp(join(tmpdir(), "arbitra-git-untracked-"));
    const execute = promisify(execFile);
    const git = async (...args: string[]) => (await execute("git", ["-C", root, ...args], { encoding: "utf8", windowsHide: true })).stdout.trim();
    try {
      await git("init");
      await Promise.all([writeFile(join(root, "tracked.ts"), "original\n"), writeFile(join(root, ".gitignore"), "ignored.ts\n")]);
      await git("add", ".");
      await git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false", "commit", "-m", "original");
      await Promise.all([writeFile(join(root, "tracked.ts"), "working\n"), writeFile(join(root, "added.ts"), "never added\n"), writeFile(join(root, "ignored.ts"), "generated\n")]);
      const snapshot = await snapshotRepository(root, 5, { scope: { kind: "diff", diffMode: "working_tree" } });
      expect(snapshot.files.map(({ path, lines }) => `${path}: ${lines[0] ?? ""}`)).toEqual(["added.ts: never added", "tracked.ts: working"]);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  it("leaves arbitra's own plan folder out of a diff, whether it is untracked or committed, and out of the repository walk", async () => {
    // Plans may be committed (owner's decision, October 31, 2026), so the folder is not kept out by an ignore file.
    const root = await mkdtemp(join(tmpdir(), "arbitra-git-plans-"));
    const execute = promisify(execFile);
    const git = async (...args: string[]) => (await execute("git", ["-C", root, ...args], { encoding: "utf8", windowsHide: true })).stdout.trim();
    try {
      await git("init");
      await writeFile(join(root, "tracked.ts"), "original\n");
      await git("add", ".");
      await git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false", "commit", "-m", "original");
      await mkdir(join(root, ".arbitra", "plans", "2026-11-01-abc"), { recursive: true });
      await writeFile(join(root, ".arbitra", "plans", "2026-11-01-abc", "check-premises.mjs"), "export const plan = 1;\n");
      await writeFile(join(root, "tracked.ts"), "working\n");
      const snapshot = await snapshotRepository(root, 5, { scope: { kind: "diff", diffMode: "working_tree" } });
      expect(snapshot.files.map(({ path }) => path)).toEqual(["tracked.ts"]);
      await git("add", "-f", ".");
      await git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false", "commit", "-m", "plans and change");
      const range = await snapshotRepository(root, 5, { scope: { kind: "diff", revisionRange: "HEAD~1..HEAD" } });
      expect(range.files.map(({ path }) => path)).toEqual(["tracked.ts"]);
      const walked = await snapshotRepository(root, 5, { scope: { kind: "repository" } });
      expect(walked.files.map(({ path }) => path)).toEqual(["tracked.ts"]);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  it("leaves a symbolic link out of a working-tree diff, as the repository walk does, instead of failing the snapshot", async () => {
    const root = await mkdtemp(join(tmpdir(), "arbitra-git-link-"));
    const outside = await mkdtemp(join(tmpdir(), "arbitra-git-link-outside-"));
    const execute = promisify(execFile);
    const git = async (...args: string[]) => (await execute("git", ["-C", root, ...args], { encoding: "utf8", windowsHide: true })).stdout.trim();
    try {
      await git("init");
      await writeFile(join(root, "tracked.ts"), "original\n");
      await git("add", ".");
      await git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false", "commit", "-m", "original");
      await Promise.all([writeFile(join(root, "tracked.ts"), "working\n"), writeFile(join(outside, "secret.ts"), "export const secret = 'outside';\n")]);
      // A junction needs no Windows developer mode. Git for Windows lists the file inside it, Git elsewhere the link.
      await symlink(outside, join(root, "linked.ts"), "junction");
      const snapshot = await snapshotRepository(root, 5, { scope: { kind: "diff", diffMode: "working_tree" } });
      expect(snapshot.files.map(({ path, lines }) => `${path}: ${lines[0] ?? ""}`)).toEqual(["tracked.ts: working"]);
      expect(JSON.stringify(snapshot)).not.toContain("outside");
    } finally { await Promise.all([rm(root, { recursive: true, force: true }), rm(outside, { recursive: true, force: true })]); }
  });
  it("reads single-file components, shell scripts and C sources, and leaves content and data out", async () => {
    const root = await mkdtemp(join(tmpdir(), "arbitra-snapshot-kinds-"));
    try {
      for (const name of ["Page.astro", "deploy.sh", "main.c", "lib.mts", "site.webmanifest", "post.mdx", "README.md", "data.json", "ci.yml"]) await writeFile(join(root, name), "content\n");
      const snapshot = await snapshotRepository(root, 20);
      expect(snapshot.files.map(({ path }) => path)).toEqual(["Page.astro", "deploy.sh", "lib.mts", "main.c", "site.webmanifest"]);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  it("reads configuration and documentation only when the scope asks, and never a lock file or a filled environment file", async () => {
    const root = await mkdtemp(join(tmpdir(), "arbitra-snapshot-also-read-"));
    try {
      await mkdir(join(root, "deploy"));
      const names = ["app.ts", "README.md", "guide.mdx", "ci.yml", "deploy/app.yaml", "deploy/Dockerfile", "deploy/Dockerfile.worker", "deploy/Caddyfile", "deploy/valkey.conf", "deploy/users.sops.yaml.example",
        "deploy/app.service", "pyproject.toml", "requirements.txt", ".env", ".env.production", "production.env", ".env.example", "pnpm-lock.yaml", "package-lock.json", "data.csv", "notes.txt", "logo.png"];
      for (const name of names) await writeFile(join(root, name), "content\n");
      const paths = async (alsoRead?: ("configuration" | "documentation")[]) => (await snapshotRepository(root, 50, { scope: { kind: "repository", ...(alsoRead === undefined ? {} : { alsoRead }) } })).files.map(({ path }) => path);
      expect(await paths()).toEqual(["app.ts"]);
      const configuration = [".env.example", "ci.yml", "deploy/Caddyfile", "deploy/Dockerfile", "deploy/Dockerfile.worker", "deploy/app.service", "deploy/app.yaml", "deploy/users.sops.yaml.example", "deploy/valkey.conf", "pyproject.toml", "requirements.txt"];
      expect(await paths(["configuration"])).toEqual(["app.ts", ...configuration].sort());
      expect(await paths(["documentation"])).toEqual(["README.md", "app.ts", "guide.mdx"]);
      expect(await paths(["configuration", "documentation"])).toEqual(["README.md", "app.ts", ...configuration, "guide.mdx"].sort());
      // New run's folder counts read the same kinds.
      expect(await sourceFolderCounts(root, { kind: "repository", alsoRead: ["configuration"] })).toEqual({ folders: [{ path: "deploy", files: 7 }, { path: "", files: 5 }], complete: true });
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("enters a hidden folder of a project's own checks with configuration, and no other, nor one person's settings", async () => {
    const root = await mkdtemp(join(tmpdir(), "arbitra-snapshot-hidden-"));
    try {
      const names = [".claude/hooks/check.sh", ".claude/settings.json", ".claude/settings.local.json", ".claude/worktrees/copy/app.ts", ".husky/lint.sh", ".github/workflows/ci.yml", ".aws/config.json", ".ssh/deploy.sh", ".terraform/modules/main.tf", "template/.claude/settings.json", "app.ts"];
      for (const name of names) { await mkdir(join(root, name, ".."), { recursive: true }); await writeFile(join(root, name), "content\n"); }
      const paths = async (alsoRead?: ("configuration" | "documentation")[], exclude?: string[]) => (await snapshotRepository(root, 50, { scope: { kind: "repository", ...(alsoRead === undefined ? {} : { alsoRead }), ...(exclude === undefined ? {} : { exclude }) } })).files.map(({ path }) => path);
      expect(await paths()).toEqual(["app.ts"]);
      expect(await paths(["documentation"])).toEqual(["app.ts"]);
      const read = [".claude/hooks/check.sh", ".claude/settings.json", ".github/workflows/ci.yml", ".husky/lint.sh", "app.ts", "template/.claude/settings.json"];
      expect(await paths(["configuration"])).toEqual(read);
      expect(await paths(["configuration"], [".claude"])).toEqual(read.filter((path) => !path.startsWith(".claude/")));
      expect((await sourceFolderCounts(root, { kind: "repository", alsoRead: ["configuration"] }))?.folders).toContainEqual({ path: ".claude", files: 2 });
      expect(fileKind(".claude/settings.local.json")).toBeNull();
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("names each file's kind, a template by what it fills in", () => {
    expect(["src/a.ts", "x/Dockerfile", "nginx.conf.j2", "values.yaml", ".env.local.example", "docs/setup.rst", "CHANGELOG.md"].map(fileKind))
      .toEqual(["source", "configuration", "configuration", "configuration", "configuration", "documentation", "documentation"]);
    expect(["config.ts.example", ".env", "secrets.env", "yarn.lock", ".terraform.lock.hcl", "image.svg", "LICENSE"].map(fileKind)).toEqual([null, null, null, null, null, null, null]);
  });

  it("leaves out what each Git work tree inside a folder ignores, when the folder itself is not one", async () => {
    const root = await mkdtemp(join(tmpdir(), "arbitra-snapshot-nested-"));
    const execute = promisify(execFile);
    try {
      for (const project of ["handbook", "infra"]) {
        await mkdir(join(root, project, "apps"), { recursive: true });
        await execute("git", ["-C", join(root, project), "init"], { windowsHide: true });
      }
      await Promise.all([
        writeFile(join(root, "infra", ".gitignore"), "*.dec.yaml\n.env\nbuild-output/\n"), writeFile(join(root, "infra", "apps", "app.yaml"), "kind: Deployment\n"),
        writeFile(join(root, "infra", "apps", "secrets.dec.yaml"), "password: plain\n"), writeFile(join(root, "handbook", "README.md"), "# Handbook\n"),
        writeFile(join(root, "handbook", ".gitignore"), "draft.md\n"), writeFile(join(root, "handbook", "draft.md"), "# Draft\n"), writeFile(join(root, "notes.md"), "# Loose\n"),
      ]);
      await mkdir(join(root, "infra", "build-output"));
      await writeFile(join(root, "infra", "build-output", "report.yaml"), "x: 1\n");
      const snapshot = await snapshotRepository(root, 50, { scope: { kind: "repository", alsoRead: ["configuration", "documentation"] } });
      expect(snapshot.files.map(({ path }) => path)).toEqual(["handbook/README.md", "infra/apps/app.yaml", "notes.md"]);
      // An ignored directory of a work tree inside the folder is not entered.
      unreadable.add("build-output");
      expect((await snapshotRepository(root, 50, { scope: { kind: "repository", alsoRead: ["configuration"] } })).files.map(({ path }) => path)).toEqual(["infra/apps/app.yaml"]);
    } finally { unreadable.clear(); await rm(root, { recursive: true, force: true }); }
  });

  it("restricts module scope and reads staged contents instead of unstaged edits", async () => {
    const root = await mkdtemp(join(tmpdir(), "arbitra-snapshot-scoped-"));
    try {
      await mkdir(join(root, "selected"));
      await writeFile(join(root, "selected", "a.ts"), "unstaged bytes\n");
      await writeFile(join(root, "unrelated.ts"), "unrelated bytes\n");
      const moduleSnapshot = await snapshotRepository(root, 1, { scope: { kind: "module", modules: ["selected"] } });
      expect(moduleSnapshot.files.map(({ path }) => path)).toEqual(["selected/a.ts"]);
      const calls: string[][] = [];
      const git: RepositoryGit = { async run(_root, args) { calls.push([...args]); if (args[0] === "diff") return "selected/a.ts\0"; if (args[0] === "show" && args[1] === ":./selected/a.ts") return "staged bytes\n"; throw new Error("unexpected git command"); } };
      const staged = await snapshotRepository(root, 1, { scope: { kind: "diff", diffMode: "staged" }, git });
      expect(staged.files[0]?.lines[0]).toBe("staged bytes");
      expect(calls[0]).toContain("--cached");
      await expect(snapshotRepository(root, 1, { scope: { kind: "diff", base: "--output=unsafe", head: "HEAD" }, git })).rejects.toThrow("INVALID_DIFF_REVISION");
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  it("never reads a directory the scope leaves out, so an unreadable one cannot fail the snapshot", async () => {
    const root = await mkdtemp(join(tmpdir(), "arbitra-snapshot-pruned-"));
    try {
      await Promise.all([mkdir(join(root, "selected", "private"), { recursive: true }), mkdir(join(root, "elsewhere"))]);
      await Promise.all([writeFile(join(root, "selected", "a.ts"), "export {};\n"), writeFile(join(root, "selected", "private", "b.ts"), "export {};\n"), writeFile(join(root, "elsewhere", "c.ts"), "export {};\n")]);
      unreadable.add("private").add("elsewhere");
      const snapshot = await snapshotRepository(root, 5, { scope: { kind: "module", modules: ["selected"], exclude: ["selected/private"] } });
      expect(snapshot.files.map(({ path }) => path)).toEqual(["selected/a.ts"]);
    } finally { unreadable.clear(); await rm(root, { recursive: true, force: true }); }
  });
  it("reads Windows line endings as line ends, keeping the byte offsets of the file", async () => {
    // Observed live (October 19, 2026): with "\r" kept in each line, no quotation of a CRLF file could be grounded.
    const root = await mkdtemp(join(tmpdir(), "arbitra-snapshot-crlf-"));
    try {
      await writeFile(join(root, "a.ts"), "const a = 1;\r\nconst b = 2;\r\nconst c = 3;", "utf8");
      const [file] = (await snapshotRepository(root, 1)).files;
      expect(file?.lines).toEqual(["const a = 1;", "const b = 2;", "const c = 3;"]);
      expect(file?.lineStartBytes).toEqual([0, 14, 28]);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  it("never follows a source-file symlink outside the repository", async () => {
    const root = await mkdtemp(join(tmpdir(), "arbitra-snapshot-root-"));
    const outside = await mkdtemp(join(tmpdir(), "arbitra-snapshot-outside-"));
    try {
      await writeFile(join(root, "inside.ts"), "export const inside = true;\n", "utf8");
      await writeFile(join(outside, "secret.ts"), "export const secret = 'outside';\n", "utf8");
      // A junction is available without Windows developer-mode privileges. Giving it a
      // source-looking name also proves the walker checks the entry type before extension.
      await symlink(outside, join(root, "linked.ts"), "junction");

      const snapshot = await snapshotRepository(root);

      expect(snapshot.files.map(({ path }) => path)).toEqual(["inside.ts"]);
      expect(JSON.stringify(snapshot)).not.toContain("outside");
    } finally {
      await Promise.all([rm(root, { recursive: true, force: true }), rm(outside, { recursive: true, force: true })]);
    }
  });

  it("leaves out files Git ignores, such as an oversized generated report, and keeps untracked ones", async () => {
    const root = await mkdtemp(join(tmpdir(), "arbitra-snapshot-ignored-"));
    const execute = promisify(execFile);
    try {
      await execute("git", ["-C", root, "init"], { windowsHide: true });
      await mkdir(join(root, "playwright-report"));
      await Promise.all([writeFile(join(root, ".gitignore"), "playwright-report/\n"), writeFile(join(root, "app.ts"), "export {};\n"),
        writeFile(join(root, "playwright-report", "index.html"), `<script>${"x".repeat(600_000)}</script>\n`), writeFile(join(root, "playwright-report", "trace.js"), "export {};\n")]);
      expect((await snapshotRepository(root)).files.map(({ path }) => path)).toEqual(["app.ts"]);
      // An ignored directory is not read at all.
      unreadable.add("playwright-report");
      expect((await snapshotRepository(root)).files.map(({ path }) => path)).toEqual(["app.ts"]);
    } finally { unreadable.clear(); await rm(root, { recursive: true, force: true }); }
  });

  it("refuses a Git project whose files Git cannot list, in every mode that asks, instead of reading what Git ignores", async () => {
    const root = await mkdtemp(join(tmpdir(), "arbitra-snapshot-unlisted-"));
    const execute = promisify(execFile);
    try {
      await execute("git", ["-C", root, "init"], { windowsHide: true });
      await mkdir(join(root, "inner"));
      await Promise.all([writeFile(join(root, ".gitignore"), "scratch.ts\n"), writeFile(join(root, "app.ts"), "export {};\n"), writeFile(join(root, "scratch.ts"), "export {};\n"), writeFile(join(root, "AGENTS.md"), "Use pnpm.\n"), writeFile(join(root, "inner", "a.ts"), "export {};\n")]);
      expect((await snapshotRepository(root)).files.map(({ path }) => path)).toEqual(["app.ts", "inner/a.ts"]);
      const git: RepositoryGit = { async run(_root, args) { if (args[0] === "diff") return "app.ts\0"; throw Object.assign(new Error("Command failed: git"), { stderr: "fatal: detected dubious ownership in repository\nTo add an exception, call:\n" }); } };
      const refused = /^REPOSITORY_GIT_LISTING_FAILED:.*dubious ownership/su;
      await expect(snapshotRepository(root, 10, { git })).rejects.toThrow(refused);
      await expect(snapshotRepository(root, 10, { git, scope: { kind: "module", modules: ["inner"] } })).rejects.toThrow(refused);
      // The instruction files of a diff are looked for in the whole project, by the same listing.
      await expect(snapshotRepository(root, 10, { git, scope: { kind: "diff", diffMode: "staged", agentInstructions: true } })).rejects.toThrow(refused);
      await expect(sourceFolderCounts(root, { kind: "repository" }, 10, git)).rejects.toThrow(refused);
      // A package of a larger work tree has its `.git` above it.
      await expect(snapshotRepository(join(root, "inner"), 10, { git })).rejects.toThrow(refused);
      // Asked to, the folder is read as it is, and Git is not asked.
      const plain = await snapshotRepository(root, 10, { git, scope: { kind: "repository", plainFolder: true } });
      expect(plain.files.map(({ path }) => path)).toEqual(["app.ts", "inner/a.ts", "scratch.ts"]);
      expect(plain.listing).toBe("off");
      // A run saved before such a project was refused had read it whole: its resume reads the same files (review of
      // December 22, 2026: a stopped run of v0.5.0 was refused though no file had changed).
      expect((await snapshotRepository(root, 10, { git, rules: 1 })).files.map(({ path }) => path)).toEqual(["app.ts", "inner/a.ts", "scratch.ts"]);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("reads a folder that is no Git project whole, with or without Git, and refuses a project inside it Git cannot list", async () => {
    const root = await mkdtemp(join(tmpdir(), "arbitra-snapshot-plain-"));
    const execute = promisify(execFile);
    try {
      await mkdir(join(root, "inner"));
      await Promise.all([writeFile(join(root, "a.ts"), "export {};\n"), writeFile(join(root, "inner", "b.ts"), "export {};\n")]);
      const absent: RepositoryGit = { async run() { throw Object.assign(new Error("spawn git ENOENT"), { code: "ENOENT" }); } };
      for (const options of [{}, { git: absent }]) {
        const snapshot = await snapshotRepository(root, 10, options);
        expect(snapshot.files.map(({ path }) => path)).toEqual(["a.ts", "inner/b.ts"]);
        expect(snapshot.listing).toBe("none");
      }
      await execute("git", ["-C", join(root, "inner"), "init"], { windowsHide: true });
      await expect(snapshotRepository(root, 10, { git: absent })).rejects.toThrow(/^REPOSITORY_GIT_LISTING_FAILED:inner: .*Git was not found/su);
      expect((await snapshotRepository(root, 10, { git: absent, scope: { kind: "repository", exclude: ["inner"] } })).files.map(({ path }) => path)).toEqual(["a.ts"]);
      expect((await snapshotRepository(root)).listing).toBe("listed");
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("leaves the folders a whole-project read skips out of every kind of diff", async () => {
    const root = await mkdtemp(join(tmpdir(), "arbitra-snapshot-diff-policy-"));
    const execute = promisify(execFile);
    const git = async (...args: string[]) => (await execute("git", ["-C", root, ...args], { encoding: "utf8", windowsHide: true })).stdout.trim();
    const commit = async (message: string) => git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false", "commit", "-m", message);
    const paths = ["app.ts", ".draft/demo.ts", "dist/demo.ts", "src/build/out.ts", ".claude/hooks/check.sh", ".claude/worktrees/one/a.ts", ".github/scripts/release.sh"];
    try {
      await git("init");
      for (const path of paths) { await mkdir(join(root, path, ".."), { recursive: true }); await writeFile(join(root, path), "one\n"); }
      const whole = (await snapshotRepository(root)).files.map(({ path }) => path);
      expect(whole).toEqual([".github/scripts/release.sh", "app.ts"]);
      const read = async (scope: RunScope) => (await snapshotRepository(root, 20, { scope })).files.map(({ path }) => path);
      await writeFile(join(root, "first.txt"), "x\n"); await git("add", "first.txt"); await commit("first");
      expect(await read({ kind: "diff", diffMode: "working_tree" })).toEqual(whole);
      expect(await read({ kind: "diff", diffMode: "working_tree", alsoRead: ["configuration"] })).toEqual([".claude/hooks/check.sh", ...whole]);
      await git("add", "-f", ".");
      expect(await read({ kind: "diff", diffMode: "staged" })).toEqual(whole);
      await commit("second");
      expect(await read({ kind: "diff", base: "HEAD~1", head: "HEAD" })).toEqual(whole);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  // Second reading, December 20, 2026: a diff run saved by the build before these rules no longer resumed, because its
  // files were read again by the new ones; it named files as removed that nobody had touched.
  it("reads a diff by the rules a run was saved with: the first left out only arbitra's own folder", async () => {
    const root = await mkdtemp(join(tmpdir(), "arbitra-snapshot-diff-rules-"));
    const git = async (...args: string[]) => (await promisify(execFile)("git", ["-C", root, ...args], { encoding: "utf8", windowsHide: true })).stdout.trim();
    try {
      await git("init");
      await writeFile(join(root, "first.txt"), "x\n"); await git("add", "first.txt");
      await git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false", "commit", "-m", "first");
      for (const path of ["app.ts", ".storybook/preview.ts", "tools/build/pack.ts", ".arbitra/plan.ts"]) { await mkdir(join(root, path, ".."), { recursive: true }); await writeFile(join(root, path), "one\n"); }
      const read = async (rules?: number) => (await snapshotRepository(root, 20, { scope: { kind: "diff", diffMode: "working_tree" }, ...(rules === undefined ? {} : { rules }) })).files.map(({ path }) => path);
      expect(await read()).toEqual(["app.ts"]);
      expect(await read(1)).toEqual([".storybook/preview.ts", "app.ts", "tools/build/pack.ts"]);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("fails closed rather than silently truncating repository coverage", async () => {
    const root = await mkdtemp(join(tmpdir(), "arbitra-snapshot-limit-"));
    try {
      await Promise.all([writeFile(join(root, "a.ts"), "export {};\n"), writeFile(join(root, "b.ts"), "export {};\n")]);
      await expect(snapshotRepository(root, 1)).rejects.toThrow("REPOSITORY_FILE_LIMIT_EXCEEDED:1");
      await expect(snapshotRepository(root, 0)).rejects.toThrow("INVALID_MAXIMUM_FILES");
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("reads a medium project whole by default", async () => {
    // veritra (October 25, 2026) has 427 source files, and the limit of 400 refused it.
    const root = await mkdtemp(join(tmpdir(), "arbitra-snapshot-default-limit-"));
    try {
      await Promise.all(Array.from({ length: 1_000 }, (_, index) => writeFile(join(root, `m${index}.ts`), "export {};\n")));
      expect((await snapshotRepository(root)).files).toHaveLength(1_000);
      await writeFile(join(root, "one-more.ts"), "export {};\n");
      await expect(snapshotRepository(root)).rejects.toThrow("REPOSITORY_FILE_LIMIT_EXCEEDED:1000");
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});
