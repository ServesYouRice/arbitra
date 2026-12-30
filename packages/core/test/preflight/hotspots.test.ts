import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { parseGitLog, rankHotspots } from "../../src/preflight/hotspots.js";

const paths = [" space ", 'quote".ts', "src/café.ts"];
const timestamp = "2026-12-30T08:54:51+01:00";
const header = (hash: string, subject: string) => ["", hash, "Fixture", timestamp, subject, ""].join("\0");

it("preserves paths in captured -z framing across an empty commit", () => {
  const log = header("aaa", "fix") + "\nsrc/café.ts\0" + header("bbb", "empty") + header("ccc", "initial") + "\n space \0quote\".ts\0src/café.ts\0";
  expect(parseGitLog(log).map(({ paths }) => paths)).toEqual([["src/café.ts"], [], paths]);
  expect(parseGitLog(header("aaa", "") + "\n\nline\nbreak\0a\x1eb\x1f\0")[0]?.paths).toEqual(["\nline\nbreak", "a\x1eb\x1f"]);
  expect(rankHotspots(header("abc", "fix") + "\na.ts\0b.ts\0")).toEqual(rankHotspots(["\x1eabc", "Fixture", timestamp, "fix", "a.ts\nb.ts"].join("\x1f")));
});

it("rejects malformed log records", () => {
  for (const log of ["\0bad\0", "\x1ebad", header("abc", "fix") + "\ntruncated"]) expect(() => parseGitLog(log)).toThrow("INVALID_GIT_LOG_RECORD");
});

it("reads unquoted names from git log in an actual repository", () => {
  const cwd = mkdtempSync(join(tmpdir(), "hotspots-"));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });
  try {
    git("init", "-q");
    mkdirSync(join(cwd, "src"));
    const names = process.platform === "win32" ? ["src/café.ts"] : paths;
    for (const path of names) writeFileSync(join(cwd, path), "first");
    git("add", ".");
    git("commit", "-qm", "initial");
    git("commit", "--allow-empty", "-qm", "empty");
    writeFileSync(join(cwd, "src/café.ts"), "second");
    git("commit", "-qam", "fix");
    const log = git("log", "-n", "500", "--no-renames", "--format=%x00%H%x00%an%x00%aI%x00%s", "--name-only", "-z");
    expect(parseGitLog(log).map(({ paths }) => paths)).toEqual([["src/café.ts"], [], names]);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
