// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useCheckAttempts } from "../../src/pages/run/issues.js";
import { TraceApi } from "../../src/views/traces/api.js";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function controlled() {
  const traces = new TraceApi();
  const pages: { path: string; signal?: AbortSignal | null; resolve: (response: Response) => void }[] = [];
  vi.stubGlobal("fetch", (path: string, init?: RequestInit) => new Promise<Response>((resolve) => pages.push({ path, signal: init?.signal ?? null, resolve })));
  async function finish(index: number, modelId: string, nextOffset: number | null = null): Promise<void> {
    const page = pages[index];
    if (page === undefined) throw new Error("missing page " + index);
    await act(async () => {
      page.resolve(modelId === "error" ? new Response(null, { status: 503 }) : Response.json({ entries: [
        { trace: { activityId: "check/turn-0", modelId, effortResolved: "medium", attempt: index } },
      ], nextOffset }));
    });
  }
  const mount = () => renderHook(({ run, event }) => useCheckAttempts(traces, run, event), { initialProps: { run: "one", event: 0 } });
  return { pages, finish, mount };
}

it("shares one paged read and follows a refresh burst with one fresh read", async () => {
  const { pages, finish, mount } = controlled();
  const list = mount();
  const panel = mount();
  for (let event = 1; event <= 12; event++) {
    list.rerender({ run: "one", event });
    panel.rerender({ run: "one", event });
  }
  expect(pages).toHaveLength(1);
  await finish(0, "first", 100);
  expect(pages[1]?.path).toContain("offset=100&limit=100");
  await finish(1, "previous");
  expect(pages[2]?.path).toContain("offset=0&limit=100");
  expect(list.result.current.value?.get("check")?.modelId).toBe("previous");
  expect(list.result.current.loading).toBe(true);
  panel.unmount();
  await finish(2, "latest");
  expect(list.result.current.value?.get("check")?.modelId).toBe("latest");
  expect(pages).toHaveLength(3);
});

it("stops paging when the last view leaves and drops its entry", async () => {
  const { pages, finish, mount } = controlled();
  const view = mount();
  view.unmount();
  await finish(0, "old", 100);
  expect(pages).toHaveLength(1);
  expect(pages[0]?.signal?.aborted).toBe(true);
  const next = mount();
  expect(next.result.current.value).toBeNull();
  expect(pages[1]?.path).toContain("offset=0");
});

it("retains successful attempts on failure, retries on refresh and isolates runs", async () => {
  const { pages, finish, mount } = controlled();
  const view = mount();
  await finish(0, "first");
  view.rerender({ run: "one", event: 1 });
  await finish(1, "error");
  expect(view.result.current.error).toBe("TRACE_API_503");
  expect(view.result.current.value?.get("check")?.modelId).toBe("first");
  view.rerender({ run: "one", event: 2 });
  await finish(2, "retried");
  expect(view.result.current.value?.get("check")?.modelId).toBe("retried");
  view.rerender({ run: "two", event: 2 });
  expect(pages[3]?.path).toContain("/runs/two/");
  expect(view.result.current.value).toBeNull();
});

it("starts another pass after a refresh during the follow-up, even if that pass fails", async () => {
  const { pages, finish, mount } = controlled();
  const view = mount();
  view.rerender({ run: "one", event: 1 });
  await finish(0, "initial");
  view.rerender({ run: "one", event: 2 });
  expect(pages).toHaveLength(2);
  await finish(1, "error");
  expect(pages).toHaveLength(3);
  expect(view.result.current.value?.get("check")?.modelId).toBe("initial");
  await finish(2, "final");
  expect(view.result.current.value?.get("check")?.modelId).toBe("final");
  expect(view.result.current.loading).toBe(false);
});

it("limits verification scans to fifty pages of a hundred", async () => {
  const { pages, finish, mount } = controlled();
  const view = mount();
  for (let page = 0; page < 50; page++) await finish(page, "model", (page + 1) * 100);
  expect(pages).toHaveLength(50);
  expect(pages[49]?.path).toContain("offset=4900&limit=100");
  expect(view.result.current.value?.get("check")?.attempt).toBe(49);
});
