// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TraceEntry, TracePage } from "@arbitra/schemas/trace-browser.js";
import { AttemptDetails, TraceView } from "../../src/views/traces/TraceView.js";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const entry: TraceEntry = { traceId: "0", trace: {
  schemaVersion: 1, runId: "run-1", nodeId: "audit", activityId: "audit/a/turn/0", attempt: 2,
  modelId: "model-a", modelProfileVersion: "profile-1", transportId: "openai-responses", transportVersion: "1.0.0",
  harnessId: "canonical", harnessVersion: "1.0.0", harnessPolicyHash: "policy-1", protocolId: "production-audit", protocolVersion: "1.0.0", protocolHash: "protocol-1",
  promptHash: "prompt-1", resolvedProviderConfigHash: "provider-1", capability: "balanced", effortRequested: "high", effortResolved: "medium",
  inputArtifactRefs: ["artifacts/input.json"], outputArtifactRef: "artifacts/output.json", durationMs: 20, tokenUsage: null, costUsd: null, cacheHitRate: null,
  toolCallCount: 0, toolCallErrors: 0, repairCount: 0, refusal: "cannot process this source", error: null, continuationState: null, advisorTokens: null, outcome: "refusal",
} };
const page: TracePage = { entries: [entry], offset: 0, total: 1, nextOffset: null, facets: { nodeIds: ["audit"], modelIds: ["model-a"], protocolIds: ["production-audit"] } };
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

describe("model trace inspection", () => {
  it("shows identity and unknown usage honestly, separates refusals, and loads untrusted artifacts as text", async () => {
    const paths: string[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const path = String(input); paths.push(path);
      return path.endsWith("/artifacts/output") ? json({ content: '<script>alert("untrusted")</script>', reference: "artifacts/output.json", redacted: true }) : json(page);
    });
    render(<TraceView runId="run-1" />);
    fireEvent.click(await screen.findByRole("button", { name: "audit/a/turn/0 · attempt 2" }));
    const detail = screen.getByLabelText("attempt details");
    expect(detail.textContent).toContain("profile-1"); expect(detail.textContent).toContain("policy-1"); expect(detail.textContent).toContain("protocol-1");
    expect(within(detail).getByText("input tokens").nextElementSibling?.textContent).toBe("unavailable");
    expect(within(detail).getByText("cost USD").nextElementSibling?.textContent).toBe("unavailable");
    expect(within(detail).getByText("refusal", { selector: "dt" }).nextElementSibling?.textContent).toBe("cannot process this source");
    expect(within(detail).getByText("error").nextElementSibling?.textContent).toBe("none recorded");
    fireEvent.click(within(detail).getByRole("button", { name: "output" }));
    const artifact = await screen.findByLabelText("trace artifact");
    expect(artifact.querySelector("script")).toBeNull(); expect(artifact.textContent).toContain('<script>alert("untrusted")</script>');
    expect(paths).toEqual(["/runs/run-1/traces?offset=0&limit=25", "/runs/run-1/traces/0/artifacts/output"]);
  });

  it("passes filters to the server, resets pagination, refreshes on run events, and reports empty results", async () => {
    const paths: string[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const path = String(input); paths.push(path);
      return json(path.includes("outcome=error") ? { ...page, entries: [], total: 0 } : { ...page, total: 26, nextOffset: path.includes("offset=25") ? null : 25 });
    });
    const view = render(<TraceView runId="run-1" />);
    await screen.findByText(/26 matching/);
    fireEvent.click(screen.getByRole("button", { name: "next attempts" }));
    await waitFor(() => expect(paths.at(-1)).toContain("offset=25"));
    await screen.findByText(/26 matching/);
    fireEvent.change(screen.getByLabelText("outcome"), { target: { value: "error" } });
    await screen.findByText("no recorded attempts match these filters");
    expect(paths.at(-1)).toBe("/runs/run-1/traces?offset=0&limit=25&outcome=error");
    view.rerender(<TraceView runId="run-1" refreshKey={1} />);
    await waitFor(() => expect(paths).toHaveLength(4));
    fireEvent.click(screen.getByRole("button", { name: "refresh traces" }));
    await waitFor(() => expect(paths).toHaveLength(5));
  });

  it("discards late results and selected content when the run changes", async () => {
    let resolveOld: ((response: Response) => void) | undefined;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => String(input).includes("run-old") ? new Promise<Response>((resolve) => { resolveOld = resolve; }) : json(page));
    const view = render(<TraceView runId="run-old" />);
    view.rerender(<TraceView runId="run-1" />);
    fireEvent.click(await screen.findByRole("button", { name: /attempt 2/ }));
    view.rerender(<TraceView runId={null} />);
    resolveOld?.(json(page));
    await waitFor(() => expect(screen.queryByLabelText("attempt details")).toBeNull());
    expect(screen.getByText("select a run to inspect model activity")).toBeTruthy();
    expect(screen.queryByLabelText("model activity attempts")).toBeNull();
  });

  it("reports trace and artifact read failures instead of showing empty successful results", async () => {
    vi.stubGlobal("fetch", async () => json({}, 500));
    const view = render(<TraceView runId="failed" />);
    expect((await screen.findByRole("alert")).textContent).toContain("traces unavailable · TRACE_API_500");
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => String(input).includes("/artifacts/") ? json({}, 404) : json(page));
    view.rerender(<TraceView runId="run-1" />);
    fireEvent.click(await screen.findByRole("button", { name: /attempt 2/ }));
    fireEvent.click(screen.getByRole("button", { name: "input 1" }));
    expect((await screen.findByRole("alert")).textContent).toContain("artifact unavailable · TRACE_API_404");
  });

  it("hands a selected attempt to the caller, which loads it by trace ID", async () => {
    const paths: string[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => { const path = String(input); paths.push(path); return json(path.endsWith("/traces/0") ? entry : page); });
    const selected = vi.fn();
    const view = render(<TraceView runId="run-1" selectedTraceId="0" onSelect={selected} />);
    const button = await screen.findByRole("button", { name: "audit/a/turn/0 · attempt 2" });
    expect(button.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(button);
    expect(selected).toHaveBeenCalledWith("0");
    expect(screen.queryByLabelText("attempt details")).toBeNull();
    view.unmount();
    render(<AttemptDetails runId="run-1" traceId="0" />);
    expect((await screen.findByLabelText("attempt details")).textContent).toContain("profile-1");
    expect(paths.at(-1)).toBe("/runs/run-1/traces/0");
  });

  it("shortens hashes in activity IDs on screen but keeps the full ID as the accessible name", async () => {
    const hashed = { ...entry, trace: { ...entry.trace, activityId: `testing/risk/${"b9".repeat(32)}/turn-0` } };
    vi.stubGlobal("fetch", async () => json({ ...page, entries: [hashed] }));
    render(<TraceView runId="run-1" onSelect={() => undefined} />);
    const button = await screen.findByRole("button", { name: `testing/risk/${"b9".repeat(32)}/turn-0 · attempt 2` });
    expect(button.textContent).toBe("testing/risk/b9b9b9b9…/turn-0 · attempt 2");
    expect(button.getAttribute("title")).toBe(`testing/risk/${"b9".repeat(32)}/turn-0`);
  });

  it("asks the server once typing in the activity filter pauses, and at once on Enter or when it is cleared", async () => {
    const paths: string[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => { paths.push(String(input)); return json(page); });
    render(<TraceView runId="run-1" />);
    await screen.findByText(/1 matching/);
    const field = screen.getByLabelText("activity contains");
    for (const value of ["a", "au", "aud", "audit"]) fireEvent.change(field, { target: { value } });
    expect(paths.filter((path) => path.includes("activity="))).toEqual([]);
    // The last page's count is not the typed filter's, so it is not shown while the words wait.
    expect(screen.queryByText(/1 matching/)).toBeNull();
    expect(screen.getByRole("status").textContent).toBe("loading traces");
    await waitFor(() => expect(paths.filter((path) => path.includes("activity="))).toEqual(["/runs/run-1/traces?offset=0&limit=25&activity=audit"]));
    await screen.findByText(/1 matching/);
    fireEvent.change(field, { target: { value: "audit/a" } });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(paths.at(-1)).toBe("/runs/run-1/traces?offset=0&limit=25&activity=audit%2Fa");
    await screen.findByText(/1 matching/);
    fireEvent.change(field, { target: { value: "" } });
    expect(paths.at(-1)).toBe("/runs/run-1/traces?offset=0&limit=25");
    // The pause after a flushed value asks nothing more.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(paths.filter((path) => path.includes("activity="))).toHaveLength(2);
  });

  it("totals each attempt's input and output tokens, and says unavailable when the provider did not report both", async () => {
    const usage = (inputTokens: number | null, outputTokens: number | null) => ({ inputTokens, outputTokens, cacheReadTokens: null, cacheWriteTokens: null });
    const attempts = [{ ...entry, traceId: "0" }, { traceId: "1", trace: { ...entry.trace, attempt: 3, tokenUsage: usage(212_000, 1_500) } }, { traceId: "2", trace: { ...entry.trace, attempt: 4, tokenUsage: usage(900, null) } }];
    vi.stubGlobal("fetch", async () => json({ ...page, entries: attempts, total: 3 }));
    render(<TraceView runId="run-1" />);
    const table = await screen.findByRole("table", { name: "model activity attempts" });
    expect(within(table).getAllByRole("columnheader").map((cell) => cell.textContent)).toContain("tokens");
    const tokens = within(table).getAllByRole("row").slice(1).map((row) => within(row).getAllByRole("cell").at(-1));
    expect(tokens.map((cell) => cell?.textContent)).toEqual(["unavailable", "214K", "unavailable"]);
    expect(tokens[0]?.dataset.state).toBe("unexamined");
    expect(tokens[1]?.getAttribute("title")).toBe("212,000 input · 1,500 output");
  });

  it("shows only why a run recorded no attempts, without filters or paging", async () => {
    vi.stubGlobal("fetch", async () => json({ ...page, entries: [], total: 0 }));
    render(<TraceView runId="run-1" emptyNote="no model attempts · scripted detectors make no model calls" />);
    expect((await screen.findByText("no model attempts · scripted detectors make no model calls")).dataset.state).toBe("unexamined");
    expect(screen.queryByLabelText("outcome")).toBeNull();
    expect(screen.queryByRole("navigation", { name: "trace pages" })).toBeNull();
  });
});

function heldPages() {
  const requests: ((response: Response) => void)[] = [];
  vi.stubGlobal("fetch", () => new Promise<Response>(resolve => { requests.push(resolve); }));
  const finish = async (index: number, total: number, status = 200) => {
    await act(async () => { requests[index]?.(json({ ...page, total, nextOffset: 25 }, status)); });
  };
  return { requests, finish };
}

it("shows each completed trace page during a continuous stream and coalesces bursts", async () => {
  const { requests, finish } = heldPages();
  const view = render(<TraceView runId="run-1" />);
  const event = (refreshKey: number) => view.rerender(<TraceView runId="run-1" refreshKey={refreshKey} />);
  for (let key = 1; key <= 10; key += 1) event(key);
  expect(requests).toHaveLength(1);
  await finish(0, 26);
  screen.getByText(/26 matching/u);
  const table = screen.getByRole("table");
  expect(requests).toHaveLength(2);
  event(11);
  expect(requests).toHaveLength(2);
  expect(screen.getByRole("table")).toBe(table);
  await finish(1, 27);
  screen.getByText(/27 matching/u);
  expect(requests).toHaveLength(3);
  await finish(2, 28);
  screen.getByText(/28 matching/u);
  expect(requests).toHaveLength(3);
  expect(screen.getByRole("table")).toBe(table);
});

it("keeps trace rows on a failed refresh and recovers in place", async () => {
  const { finish } = heldPages();
  render(<TraceView runId="run-1" />);
  await finish(0, 26);
  const table = screen.getByRole("table");
  fireEvent.click(screen.getByText("refresh traces"));
  expect(screen.queryByRole("table")).toBe(table);
  await finish(1, 0, 500);
  expect(screen.getByRole("alert").textContent).toContain("TRACE_API_500");
  expect(screen.getByRole("table")).toBe(table);
  fireEvent.click(screen.getByText("refresh traces"));
  await finish(2, 29);
  expect(screen.queryByRole("alert")).toBeNull();
  screen.getByText(/29 matching/u);
  expect(screen.getByRole("table")).toBe(table);
});

it("ignores the prior trace page and its queued refresh after paging or unmounting", async () => {
  const { requests, finish } = heldPages();
  const view = render(<TraceView runId="run-1" />);
  await finish(0, 26);
  view.rerender(<TraceView runId="run-1" refreshKey={1} />);
  view.rerender(<TraceView runId="run-1" refreshKey={2} />);
  fireEvent.click(screen.getByText("next attempts"));
  screen.getByText("loading traces");
  expect(screen.queryByRole("table")).toBeNull();
  await finish(2, 28);
  await finish(1, 27);
  screen.getByText(/28 matching/u);
  expect(requests).toHaveLength(3);
  view.rerender(<TraceView runId="run-1" refreshKey={3} />);
  view.rerender(<TraceView runId="run-1" refreshKey={4} />);
  view.unmount();
  await finish(3, 29);
  expect(requests).toHaveLength(4);
});
