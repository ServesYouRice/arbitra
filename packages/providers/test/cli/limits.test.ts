import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { fileLimitLedger } from "../../src/transports/cli/limits.js";

let root: string;
let path: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "arbitra-limits-"));
  path = join(root, "limits.json");
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

const limit = (transport: string) => ({ transport, observedAt: 10, resetsAt: 100, message: "limited" });

it("preserves concurrent ledger updates across instances", async () => {
  const a = fileLimitLedger(path);
  const b = fileLimitLedger(path);
  const ids = Array.from({ length: 24 }, (_, i) => "cli-" + i);
  for (const id of ids) await a.record(limit(id));
  const writes = await Promise.allSettled(ids.flatMap((id) => [
    a.clear(id), b.record({ ...limit("shared"), modelId: "../" + id }),
  ]));
  expect(writes.filter((result) => result.status === "rejected")).toHaveLength(0);
  for (const id of ids) {
    expect(await b.current(id, 20)).toBeNull();
    expect(await a.current("shared", 20, "../" + id)).toMatchObject({ modelId: "../" + id });
  }
  const files = await readdir(path + ".d");
  expect(files).toHaveLength(ids.length);
  expect(files.every((name) => /^[a-f0-9]{64}\.json$/u.test(name))).toBe(true);
});

it("publishes one complete same-key update without temporary files", async () => {
  const ledger = fileLimitLedger(path);
  const entries = [1, 2].map((n) => ({ ...limit("cli"), observedAt: n, message: String(n).repeat(500) }));
  await Promise.all(entries.map((entry) => ledger.record(entry)));
  const current = await ledger.current("cli", 20);
  expect(current?.message).toBe(String(current?.observedAt).repeat(400));
  const files = await readdir(path + ".d");
  expect(files).toHaveLength(1);
  const file = join(path + ".d", files[0] ?? "");
  if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
  await writeFile(file, JSON.stringify(limit("wrong")));
  expect(await ledger.current("cli", 20)).toBeNull();
});

it("ignores the old shared ledger and clears only the transport and selected model", async () => {
  await writeFile(path, JSON.stringify({ cli: limit("cli") }));
  const ledger = fileLimitLedger(path);
  expect(await ledger.current("cli", 20)).toBeNull();
  await ledger.record(limit("cli"));
  for (const modelId of ["x", "y"]) await ledger.record({ ...limit("cli"), modelId });
  await ledger.clear("cli", "x");
  expect(await ledger.current("cli", 20)).toBeNull();
  expect(await ledger.current("cli", 20, "x")).toBeNull();
  expect(await ledger.current("cli", 20, "y")).toMatchObject({ modelId: "y" });
});
