import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

it.skipIf(process.platform === "win32")("preserves live CLI failures even when the summary fails", () => {
  const root = mkdtempSync(join(tmpdir(), "live-status-"));
  try {
    const live = join(root, "tooling/live");
    mkdirSync(join(live, "fixture-repo"), { recursive: true });
    writeFileSync(join(live, "fixture-repo/file"), "fixture");
    writeFileSync(join(root, ".env"), "");
    // No real CLI or provider. Stand in for caffeinate even on macOS.
    writeFileSync(join(root, "caffeinate"), '#!/bin/sh\nshift\nexec "$@"\n', { mode: 0o755 });
    writeFileSync(join(root, "node"), '#!/bin/sh\nprintf "%s" "$BODY"\nexit "$CODE"\n', { mode: 0o755 });
    for (const script of ["run", "resume"]) {
      const file = join(live, script + ".sh");
      copyFileSync(new URL("../../../tooling/live/" + script + ".sh", import.meta.url), file);
      const args = script === "run" ? [root, "case"] : ["case", "id"];
      const run = (code: number, body: string) => spawnSync("bash", [file, ...args], {
        encoding: "utf8", env: { PATH: root + ":" + process.env.PATH, CODE: String(code), BODY: body },
      });
      for (const code of [0, 1, 2, 3]) {
        const result = run(code, "{}");
        expect(result.status, result.stderr).toBe(code);
        expect(result.stdout).toContain('"exit": ' + code);
      }
      expect(run(3, "invalid").status).toBe(3);
      expect(run(0, "invalid").status).toBe(1);
      const journal = join(root, ".runs/live/work/case/repo/.runs/runs/id");
      mkdirSync(journal, { recursive: true });
      writeFileSync(join(journal, "journal.jsonl"), "");
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 30_000);
