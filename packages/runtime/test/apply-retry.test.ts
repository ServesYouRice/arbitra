import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { orchestratorCore } from "../src/cli-core.js";
import type { Orchestrator } from "../src/orchestrator.js";

const hooks = vi.hoisted(() => ({ afterFirst: async () => {}, failSecond: false, link: "", writes: 0 }));
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs,
    async rename(from: string, to: string) {
      if (basename(to) === "b.ts" && hooks.failSecond) throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
      await fs.rename(from, to);
      hooks.writes++;
      if (basename(to) === "a.ts") await hooks.afterFirst();
    },
    async link(from: string, to: string) {
      if (hooks.link === "race") await fs.writeFile(to, "operator");
      if (hooks.link.startsWith("copy")) throw Object.assign(new Error("unsupported"), { code: "ENOTSUP" });
      await fs.link(from, to);
    },
    async copyFile(from: string, to: string, mode: number) {
      if (hooks.link === "copy-race") await fs.writeFile(to, "operator");
      await fs.copyFile(from, to, mode);
    },
  };
});

const hash = (bytes: string) => createHash("sha256").update(bytes).digest("hex");
let root: string;
afterEach(async () => {
  Object.assign(hooks, { afterFirst: async () => {}, failSecond: false, link: "", writes: 0 });
  await rm(root, { recursive: true, force: true });
});

async function fixture(create = false) {
  root = await mkdtemp(join(tmpdir(), "apply-retry-"));
  const files = ["a.ts", "b.ts", "c.ts"].map((path) => ({
    path, content: "verified", contentHash: hash("verified"), expectedHash: create && path === "b.ts" ? null : hash("old"),
  }));
  for (const file of files) if (file.expectedHash !== null) await writeFile(join(root, file.path), "old");
  const core = orchestratorCore({ testingChangeSet: async () => ({ changeSetArtifactId: "set", changeSet: { files } }) } as unknown as Orchestrator);
  return () => core.applyChanges("run", root);
}

it.each(["edit", "create", "race", "copy-race"])("keeps a late %s and reports progress", async (mode) => {
  const apply = await fixture(mode !== "edit");
  if (mode === "edit" || mode === "create") hooks.afterFirst = () => writeFile(join(root, "b.ts"), "operator");
  else hooks.link = mode;
  expect(await apply()).toMatchObject({ disposition: "failed", reasons: ["stale_destination"],
    value: { applied: [{ path: "a.ts" }], stale: ["b.ts"], remaining: ["b.ts", "c.ts"] } });
  expect(await readFile(join(root, "b.ts"), "utf8")).toBe("operator");
  expect(await readFile(join(root, "c.ts"), "utf8")).toBe("old");
  expect((await readdir(root)).sort()).toEqual(["a.ts", "b.ts", "c.ts"]);
  expect(await apply()).toMatchObject({ disposition: "failed", value: { stale: ["b.ts"], applied: [], alreadyApplied: ["a.ts"] } });
});

it("reports a partial write, resumes, then applies nothing on the third call", async () => {
  const apply = await fixture();
  hooks.failSecond = true;
  expect(await apply()).toMatchObject({ disposition: "system_failure", value: { applied: [{ path: "a.ts" }], remaining: ["b.ts", "c.ts"] } });
  expect((await readdir(root)).sort()).toEqual(["a.ts", "b.ts", "c.ts"]);
  hooks.failSecond = false;
  expect(await apply()).toMatchObject({ disposition: "passed", value: { alreadyApplied: ["a.ts"], applied: [{ path: "b.ts" }, { path: "c.ts" }] } });
  expect(await apply()).toMatchObject({ disposition: "passed", value: { alreadyApplied: ["a.ts", "b.ts", "c.ts"], applied: [] } });
  expect(hooks.writes).toBe(3);
});

it("uses exclusive copy on a filesystem without links", async () => {
  const apply = await fixture(true);
  hooks.link = "copy";
  expect(await apply()).toMatchObject({ disposition: "passed" });
  expect(await readFile(join(root, "b.ts"), "utf8")).toBe("verified");
  expect((await readdir(root)).sort()).toEqual(["a.ts", "b.ts", "c.ts"]);
});
