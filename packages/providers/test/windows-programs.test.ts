import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { runNativeProcess } from "../src/process.js";

const commands = vi.hoisted(() => [] as string[]);
vi.mock("node:child_process", () => ({
  execFile: vi.fn(),
  spawnSync: (command: string) => { commands.push(command); return { status: 0 }; },
  spawn: (command: string) => {
    if (command !== "fixture") {
      commands.push(command);
      throw new Error("system helper unavailable");
    }
    const child = Object.assign(new EventEmitter(), { pid: 12345, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    setImmediate(() => { child.emit("exit"); child.emit("close", 0, null); });
    return child;
  },
}));

it("starts cleanup helpers by absolute system paths and reports failed inspection", async () => {
  const platform = process.platform;
  vi.stubEnv("SystemRoot", "D:\\System Root");
  const controller = new AbortController();
  queueMicrotask(() => controller.abort());
  try {
    Object.defineProperty(process, "platform", { value: "win32" });
    const result = await runNativeProcess({ executable: "fixture", arguments: [], cwd: ".", environment: {}, stdin: "",
      timeoutMs: 5000, maximumOutputBytes: 100, signal: controller.signal });
    expect(result.treeTerminated).toBe(false);
    expect(commands).toEqual(["D:\\System Root\\System32\\taskkill.exe", "D:\\System Root\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", "D:\\System Root\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"]);
  } finally {
    Object.defineProperty(process, "platform", { value: platform });
    vi.unstubAllEnvs();
  }
});
