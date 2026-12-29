// @vitest-environment jsdom
import { StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CopyButton } from "../src/controls/CopyButton.js";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

function deferred() {
  let release: (value: string) => void = () => undefined;
  const promise = new Promise<string>((resolve) => { release = resolve; });
  return { read: () => promise, finish: async (value: string) => { await act(async () => { release(value); await promise; }); } };
}

it.each(["one button", "two buttons"])("only copies the newest selection across %s", async (count) => {
  const writeText = vi.fn(async () => undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const old = deferred();
  const latest = deferred();
  const read = vi.fn().mockImplementationOnce(old.read).mockImplementationOnce(latest.read);
  render(<StrictMode><CopyButton label="Report" read={read} />{count === "two buttons" ? <CopyButton label="Request" read={latest.read} /> : null}</StrictMode>);
  fireEvent.click(screen.getByText("Report"));
  fireEvent.click(screen.getByText(count === "one button" ? "Report" : "Request"));
  await latest.finish("new");
  expect(screen.getByText("Copied")).toBeTruthy();
  act(() => { vi.advanceTimersByTime(1000); });
  await old.finish("old");
  expect(writeText.mock.calls).toEqual([["new"]]);
  expect(screen.getByText("Copied")).toBeTruthy();
  act(() => { vi.advanceTimersByTime(1000); });
  expect(screen.getByText("Report")).toBeTruthy();
  expect(screen.queryByText("Copied")).toBeNull();
});

it("drops a pending report after unmount without writing or scheduling feedback", async () => {
  const writeText = vi.fn(async () => undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const report = deferred();
  const { unmount } = render(<CopyButton label="Report" read={report.read} />);
  fireEvent.click(screen.getByText("Report"));
  unmount();
  const timers = vi.getTimerCount();
  await report.finish("late");
  expect(writeText).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(timers);
});

it("ignores feedback from a write that finishes after a newer copy", async () => {
  const first = deferred();
  vi.stubGlobal("navigator", { clipboard: { writeText: vi.fn().mockImplementationOnce(first.read).mockResolvedValue(undefined) } });
  render(<><CopyButton label="First" text="one" /><CopyButton label="Second" text="two" /></>);
  await act(async () => { fireEvent.click(screen.getByText("First")); });
  await act(async () => { fireEvent.click(screen.getByText("Second")); });
  await first.finish("done");
  expect(screen.getByText("First")).toBeTruthy();
  expect(screen.getByText("Copied")).toBeTruthy();
});

it("reports a missing clipboard for two seconds", () => {
  vi.stubGlobal("navigator", {});
  render(<CopyButton label="Report" text="report" />);
  fireEvent.click(screen.getByText("Report"));
  expect(screen.getByText("Could not copy")).toBeTruthy();
  act(() => { vi.advanceTimersByTime(2000); });
  expect(screen.getByText("Report")).toBeTruthy();
});
