import { afterEach, expect, it, vi } from "vitest";
import { execFile } from "node:child_process";
import { windowsDrives } from "../src/folders.js";

vi.mock("node:child_process", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  execFile: vi.fn((_command, _args, _options, done) => done(null, "D:\\\r\n")),
}));

afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });

it.each([undefined, "", "relative", "D:\\Windows"])("uses the system PowerShell with SystemRoot %s", async (root) => {
  vi.stubEnv("SystemRoot", root);
  expect(await windowsDrives(1234)).toEqual(["D:\\"]);
  const base = root === "D:\\Windows" ? root : "C:\\Windows";
  expect(execFile).toHaveBeenCalledWith(base + "\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    expect.arrayContaining(["-NoProfile", "-NonInteractive", "-Command"]), { windowsHide: true, timeout: 1234 }, expect.any(Function));
});
