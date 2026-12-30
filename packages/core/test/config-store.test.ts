import { mkdtemp, readFile, rm } from "node:fs/promises";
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
