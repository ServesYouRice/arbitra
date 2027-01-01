// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { PROGRESS_POLL_MS, RunApi, useProgress } from "../src/api/runs.js";
import { json } from "./support.js";

afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

function fixture() {
  vi.useFakeTimers();
  const reads: { path: string; signal?: AbortSignal | null | undefined; answer: (response: Response) => void }[] = [];
  vi.stubGlobal("fetch", (path: string, init?: RequestInit) => new Promise<Response>((answer) => {
    reads.push({ path, signal: init?.signal, answer });
  }));
  const api = new RunApi();
  const hook = renderHook(({ id, event }) => useProgress(api, id, event, true), { initialProps: { id: "a", event: 0 } });
  return { ...hook, reads };
}

const advance = async (ticks: number) => act(async () => { await vi.advanceTimersByTimeAsync(ticks * PROGRESS_POLL_MS); });

it("shows each slow progress answer and merges events into one trailing read", async () => {
  const { result, reads, rerender } = fixture();
  await advance(1.5);
  rerender({ id: "a", event: 1 });
  rerender({ id: "a", event: 2 });
  await act(async () => reads[0]?.answer(json({ readAt: "first" })));
  expect(result.current.value?.readAt).toBe("first");
  expect(reads).toHaveLength(2);
  await advance(1.75);
  expect(reads).toHaveLength(2);
  await act(async () => reads[1]?.answer(json({ readAt: "second" })));
  expect(result.current.value?.readAt).toBe("second");
  await advance(1);
  expect(reads).toHaveLength(3);
  await act(async () => reads[2]?.answer(json({ message: "offline" }, 503)));
  expect(result.current.error).toContain("offline");
  expect(result.current.value?.readAt).toBe("second");
});

it("abandons a stuck read and ignores late replies on timeout, navigation and unmount", async () => {
  const { result, reads, rerender, unmount } = fixture();
  await advance(7);
  expect(reads[0]?.signal?.aborted).toBe(true);
  expect(reads).toHaveLength(2);
  await act(async () => reads[1]?.answer(json({ readAt: "recovered" })));
  await act(async () => reads[0]?.answer(json({ readAt: "late" })));
  expect(result.current.value?.readAt).toBe("recovered");
  await advance(1);
  rerender({ id: "b", event: 0 });
  expect(reads[2]?.signal?.aborted).toBe(true);
  expect(reads[3]?.path).toBe("/runs/b/progress");
  await act(async () => reads[2]?.answer(json({ readAt: "old run" })));
  expect(result.current.value).toBeNull();
  unmount();
  expect(reads[3]?.signal?.aborted).toBe(true);
  await advance(8);
  expect(reads).toHaveLength(4);
});
