import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ConfigStore } from "../src/config/config-store.js";

it("persists and exports nested keys in code-unit order", async () => {
  const dir = await mkdtemp(join(tmpdir(), "config-order-"));
  try {
    const store = new ConfigStore(dir, { parse: (value) => value });
    await store.save("Example", { nested: { a: 1, Z: 2 } }, "example");
    expect(await readFile(join(dir, "example.json"), "utf8")).toContain('"nested":{"Z":2,"a":1}');
    expect(await store.export("example")).toBe('{"nested":{"Z":2,"a":1}}\n');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("isolates invalid records and repairs only the exact saved identity", async () => {
  const dir = await mkdtemp(join(tmpdir(), "config-repair-"));
  try {
    const store = new ConfigStore(dir, { parse(value) {
      if (value !== "ok") throw new Error("sensitive detail");
      return value;
    } });
    await store.save("Healthy", "ok", "good");
    await writeFile(join(dir, "bad id.json"), '{"name":" ","id":"bad id","config":"ok"}');
    await writeFile(join(dir, "broken.json"), '{"config":"sensitive detail');
    await writeFile(join(dir, "old.json"), '{"id":"old","name":"Older","config":1}');
    await writeFile(join(dir, "wrong.json"), '{"id":"good","name":"Wrong","config":"ok"}');
    const problem = "INVALID_STORED_CONFIGURATION";
    expect(await store.list()).toEqual([
      { id: "bad id", name: "bad id", problem },
      { id: "broken", name: "broken", problem },
      { id: "good", name: "Healthy" },
      { id: "old", name: "Older", problem },
      { id: "wrong", name: "Wrong", problem },
    ]);
    await expect(store.load("broken")).rejects.toThrow();
    await expect(store.duplicate("old", "Copy")).rejects.toThrow();
    await expect(store.export("old")).rejects.toThrow();
    for (const id of ["missing", "Broken"]) await expect(store.update(id, "Fixed", "ok")).rejects.toMatchObject({ code: "ENOENT" });
    await expect(store.update("wrong", "Fixed", "ok")).rejects.toThrow("CONFIGURATION_ID_MISMATCH");
    await expect(store.update("broken", "Fixed", "invalid")).rejects.toThrow();
    for (const id of ["broken", "old"]) {
      await store.update(id, "Fixed", "ok");
      expect(await store.load(id)).toEqual({ id, name: "Fixed", config: "ok" });
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
