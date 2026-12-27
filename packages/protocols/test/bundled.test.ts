import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { bundledProtocolControlPlane } from "../src/bundled.js";

afterEach(() => { vi.unstubAllEnvs(); });

it.each(["", ".", "assets", "../assets", ...(process.platform === "win32" ? ["\\assets", "D:assets"] : [])])("refuses a working-directory dependent protocol root %j", (root) => {
  vi.stubEnv("ARBITRA_PROTOCOL_ASSETS", root);
  expect(() => bundledProtocolControlPlane()).toThrow("PROTOCOL_ASSETS_PATH_NOT_ABSOLUTE");
});

it("loads installed protocols and an absolute copy of the same assets", async () => {
  vi.stubEnv("ARBITRA_PROTOCOL_ASSETS", undefined);
  const installed = bundledProtocolControlPlane();
  const [version] = await installed.listVersions("planner");
  if (!version) throw new Error("missing planner");
  const expected = await installed.read("planner", version);
  expect(expected).not.toBeNull();
  const root = await mkdtemp(join(tmpdir(), "bundled-"));
  try {
    await cp(new URL("../assets/planner", import.meta.url), join(root, "planner"), { recursive: true });
    vi.stubEnv("ARBITRA_PROTOCOL_ASSETS", root);
    expect(await bundledProtocolControlPlane().read("planner", version)).toEqual(expected);
  } finally { await rm(root, { recursive: true, force: true }); }
});
