import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runNativeProcess } from "../src/process.js";

const platform = process.platform;
const host = process.pid + " 0 -\r\n";
const table = host + ".\r\n";
const commands: string[] = [];
const readers: EventEmitter[] = [];
let output: (index: number) => string | null;
vi.mock("node:child_process", () => ({
  execFile: vi.fn(), spawnSync: vi.fn(),
  spawn(command: string) {
    const pipe = () => Object.assign(new PassThrough(), { unref: vi.fn() });
    const child = Object.assign(new EventEmitter(), { pid: 880001, stdin: pipe(), stdout: pipe(), stderr: pipe(), unref: vi.fn(), kill: vi.fn() });
    if (command === "fixture") queueMicrotask(() => { child.emit("exit"); child.emit("close", 0, null); });
    else {
      const index = readers.push(child) - 1;
      child.stdin.on("data", (data: Buffer) => {
        commands.push(data.toString());
        const response = output(index);
        if (response !== null) queueMicrotask(() => child.stdout.write(response));
      });
    }
    return child;
  },
}));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  Object.defineProperty(process, "platform", { value: "win32" });
  output = () => table;
});
afterEach(() => {
  Object.defineProperty(process, "platform", { value: platform });
  for (const reader of readers.splice(0)) reader.emit("exit");
  commands.length = 0;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const run = () => runNativeProcess({ executable: "fixture", arguments: [], cwd: ".", environment: {}, stdin: "",
  timeoutMs: 5000, maximumOutputBytes: 100, signal: new AbortController().signal });

it.each(["", "0 0 -\n", host + "!\n", host + "bad row\n", host + "bad 0 -\n", host + "42 0 nonsense\n",
  host + "42 0 - extra\n", host + "42 880001 -\n"])("rejects incomplete Windows process data %j", async (rows) => {
  output = () => rows + ".\n";
  expect((await run()).treeTerminated).toBe(false);
});

it("requests terminating errors and accepts a complete table", async () => {
  expect((await run()).treeTerminated).toBe(true);
  expect(commands[0]).toContain("Get-CimInstance Win32_Process -ErrorAction Stop");
});

it.each([true, false])("bounds Windows enumeration and isolates waiters (replacement answers %s)", async (answers) => {
  output = (index) => answers && index > 0 ? table : null;
  const first = run();
  await vi.advanceTimersByTimeAsync(100);
  const others = [run(), run()];
  await vi.advanceTimersByTimeAsync(40_000);
  const results = await Promise.all([first, ...others]);
  expect(results.map((result) => result.treeTerminated)).toEqual([answers, answers, answers]);
  expect(readers.length).toBe(answers ? 2 : 4);
});

it("checks descendant ages before sending any signals", async () => {
  const kill = vi.spyOn(process, "kill").mockImplementation(() => { throw Object.assign(new Error("gone"), { code: "ESRCH" }); });
  const now = new Date().toISOString();
  const rows = host + "42 880001 " + now + "\n43 880001 2000-01-01T00:00:00Z\n";
  output = () => rows + "44 42 -\n.\n";
  expect((await run()).treeTerminated).toBe(false);
  expect(kill).not.toHaveBeenCalled();
  output = () => rows + "44 42 " + now + "\n.\n";
  expect((await run()).treeTerminated).toBe(true);
  expect(kill.mock.calls.filter(([, signal]) => signal === "SIGKILL").map(([pid]) => pid)).toEqual([42, 44]);
});

it("ignores the retired reader and retires the replacement after an idle minute", async () => {
  output = () => null;
  const result = run();
  await vi.advanceTimersByTimeAsync(10_001);
  const [old, current] = readers as (EventEmitter & { stdout: PassThrough; kill: () => void })[];
  old?.stdout.write("!\n.\n"); old?.emit("exit");
  current?.stdout.write(table);
  expect((await result).treeTerminated).toBe(true);
  expect(current?.kill).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(current?.kill).toHaveBeenCalledOnce();
});
