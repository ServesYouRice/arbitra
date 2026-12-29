import { once, getEventListeners } from "node:events";
import type { ChildProcess } from "node:child_process";
import { expect, it, vi } from "vitest";
import { runNativeProcess, type NativeProcessResult } from "../src/process.js";

let leader: ChildProcess;
vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof import("node:child_process")>();
  return { ...actual, spawn: (...args: Parameters<typeof actual.spawn>) => {
    leader = actual.spawn(...args);
    return leader;
  } };
});

it.skipIf(process.platform === "win32").each(["timeout", "cancelled"] as const)("bounds an ineffective %s stop and ignores late exit", async (reason) => {
  const controller = new AbortController();
  const kill = vi.spyOn(process, "kill").mockReturnValue(true);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const results: NativeProcessResult[] = [];
  try {
    const finished = runNativeProcess({ executable: process.execPath, arguments: ["-e", 'process.stdout.write("started"); setTimeout(() => {}, 30000)'],
      cwd: process.cwd(), environment: {}, stdin: "", timeoutMs: 1000, maximumOutputBytes: 100, signal: controller.signal })
      .then((result) => results.push(result));
    if (leader.stdout === null) throw new Error("Expected a stdout pipe");
    await once(leader.stdout, "data");
    if (reason === "cancelled") controller.abort();
    await vi.advanceTimersByTimeAsync(12_000);
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ stopped: reason, treeTerminated: false, exitCode: null, exitSignal: null, stdout: "started" });
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
    const count = kill.mock.calls.length;
    const closed = once(leader, "close");
    leader.ref();
    leader.kill("SIGKILL");
    await closed;
    await finished;
    expect(kill.mock.calls).toHaveLength(count);
    expect(results).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    if (leader?.exitCode === null && leader.signalCode === null) {
      const closed = once(leader, "close");
      leader.ref();
      leader.kill("SIGKILL");
      await closed;
    }
    kill.mockRestore();
    vi.useRealTimers();
  }
});
