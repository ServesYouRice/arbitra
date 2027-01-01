// @vitest-environment jsdom
import { useNoticeOnStop } from "../src/pages/run/notify.js";
import { act, cleanup, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ARTIFACT_CACHE_LIMIT, ArtifactApi, useArtifactListing } from "../src/api/artifacts.js";
import { AFTER_HELPER_WAIT_MS, listenAgainIn, RunApi, useLoaded, useRehydratedRun, type RunResource } from "../src/api/runs.js";
import { ArtifactView } from "../src/controls/ArtifactView.js";
import { useRunArtifact } from "../src/views/issue-board/run-artifacts.js";
import { json } from "./support.js";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const USAGE = "ProviderUsageLimitError: Provider openai reached its usage limit (QUOTA: CLI_USAGE_LIMIT_REACHED: the Codex CLI subscription's usage allowance is exhausted until 2026-11-11T14:01:00.000Z)";

/** Each event stream the hook opens, in order; a test sends a stream its events and ends it. */
function fakeStreams(): { readonly sources: { readonly url: string; readonly closed: boolean }[]; send(index: number, events: readonly object[]): void; drop(index: number): void; end(index: number): void } {
  class Source {
    onmessage: ((message: { data: string }) => void) | null = null;
    onerror: (() => void) | null = null;
    closed = false;
    readonly listeners = new Map<string, () => void>();
    constructor(readonly url: string) { sources.push(this); }
    addEventListener(name: string, callback: () => void): void { this.listeners.set(name, callback); }
    close(): void { this.closed = true; }
  }
  const sources: Source[] = [];
  vi.stubGlobal("EventSource", Source);
  const at = (index: number): Source => { const source = sources[index]; if (source === undefined) throw new Error(`no event stream ${index}`); return source; };
  return {
    sources,
    send: (index, events) => { act(() => { for (const event of events) at(index).onmessage?.({ data: JSON.stringify({ runId: "run-1", ...event }) }); }); },
    drop: (index) => { act(() => at(index).onerror?.()); },
    end: (index) => { act(() => at(index).listeners.get("end")?.()); },
  };
}

/** The run's state and its events, a transition by its state and a helper action by its action. */
function StreamFixture({ api, runId = "run-1" }: { readonly api: RunApi; readonly runId?: string }) {
  const run = useRehydratedRun(api, runId);
  return <p>{run.resource?.state ?? "none"}:{run.events.map(({ t, state, action }) => t === "run_transition" ? state : action ?? t).join(",")}</p>;
}

describe("control-plane clients", () => {
  it("maps every run operation to its declared route and keeps the server's explanation of a failure", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => { calls.push(`${init?.method ?? "GET"} ${String(input)}${init?.body === undefined ? "" : ` ${String(init.body)}`}`); return json({}); });
    const api = new RunApi();
    await api.list(); await api.overview("run-1"); await api.selectedRepository(); await api.selectRepository("/work"); await api.preflight({ mode: "audit" }, "/work"); await api.preflight({ mode: "audit" }, " ");
    await api.estimate("cfg-1", "/work"); await api.start("cfg-1"); await api.status("run-1"); await api.resume("run-1"); await api.cancel("run-1"); await api.respondCheckpoint("run-1", "cp", "v", "reject");
    await api.answerPlanQuestions("run-1", "v", [{ questionId: "Q-1", answer: "Throw." }]);
    await api.answerPlanQuestions("run-1", "v", [{ questionId: "Q-2", choice: 1 }], true);
    expect(calls).toEqual([
      "GET /runs", "GET /runs/run-1/overview", "GET /repositories/selected", `POST /repositories/select {"path":"/work"}`,
      `POST /preflight {"config":{"mode":"audit"},"repository":"/work"}`, `POST /preflight {"config":{"mode":"audit"}}`,
      `POST /estimate {"configurationId":"cfg-1","repository":"/work"}`, `POST /runs {"configurationId":"cfg-1"}`, "GET /runs/run-1", "POST /runs/run-1/resume", "POST /runs/run-1/cancel",
      `POST /runs/run-1/checkpoints/cp {"version":"v","decision":"reject"}`, `POST /runs/run-1/checkpoints/plan-questions {"version":"v","answers":[{"questionId":"Q-1","answer":"Throw."}]}`,
      `POST /runs/run-1/checkpoints/plan-questions {"version":"v","answers":[{"questionId":"Q-2","choice":1}],"acceptSuggested":true}`,
    ]);
    vi.stubGlobal("fetch", async () => json({ statusCode: 404, error: "REQUEST_FAILED", message: "REPOSITORY_NOT_FOUND:/work" }, 404));
    await expect(api.start("cfg-1", "/work")).rejects.toThrow("REPOSITORY_NOT_FOUND:/work (RUN_API_404)");
    vi.stubGlobal("fetch", async () => new Response("not json", { status: 503 }));
    await expect(api.status("run-1")).rejects.toThrow(/^RUN_API_503$/u);
  });

  it("shares one artifact list request per run event, and starts a new one for the next event", async () => {
    let lists = 0;
    vi.stubGlobal("fetch", async () => { lists += 1; return json([]); });
    const api = new ArtifactApi();
    await Promise.all([api.list("run-1", 3), api.list("run-1", 3), api.list("run-1", 3)]);
    expect(lists).toBe(1);
    await Promise.all([api.list("run-1", 4), api.list("run-2", 4)]);
    expect(lists).toBe(3);
    await api.list("run-1", 3);
    expect(lists).toBe(4);
  });

  it("keeps the most recently read artifacts up to a bound", async () => {
    let loads = 0;
    vi.stubGlobal("fetch", async () => { loads += 1; return json({ artifactId: "a", kind: "k", content: "{}" }); });
    const api = new ArtifactApi();
    for (let index = 0; index <= ARTIFACT_CACHE_LIMIT; index += 1) await api.load("run-1", `a-${index}`);
    expect(loads).toBe(ARTIFACT_CACHE_LIMIT + 1);
    await api.load("run-1", `a-${ARTIFACT_CACHE_LIMIT}`);
    expect(loads).toBe(ARTIFACT_CACHE_LIMIT + 1);
    await api.load("run-1", "a-0");
    expect(loads).toBe(ARTIFACT_CACHE_LIMIT + 2);
  });

  it("loads an artifact once, however many views read it, and retries one that failed", async () => {
    let loads = 0;
    vi.stubGlobal("fetch", async () => { loads += 1; return loads === 1 ? json({}, 500) : json({ artifactId: "a", kind: "plan-ir", content: "{}" }); });
    const api = new ArtifactApi();
    await expect(api.load("run-1", "a")).rejects.toThrow("ARTIFACT_API_500");
    const [first, second] = await Promise.all([api.load("run-1", "a"), api.load("run-1", "a")]);
    expect(first).toBe(second);
    await api.load("run-1", "a");
    expect(loads).toBe(2);
  });
});

describe("live run state", () => {
  it("reads the durable state before streaming, records the latest transition's reason, and closes on the end event", async () => {
    const order: string[] = [];
    const sources: Source[] = [];
    class Source {
      onmessage: ((message: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      readonly close = vi.fn();
      readonly listeners = new Map<string, () => void>();
      constructor(readonly url: string) { order.push("stream"); sources.push(this); }
      addEventListener(name: string, callback: () => void) { this.listeners.set(name, callback); }
    }
    vi.stubGlobal("EventSource", Source);
    const api = new RunApi("https://control.example.test");
    vi.spyOn(api, "status").mockImplementation(async (runId) => { order.push("status"); return { runId, state: order.length === 1 ? "CREATED" : "FAILED", resumable: true, checkpoints: [] }; });
    function Fixture({ runId }: { runId: string | null }) { const run = useRehydratedRun(api, runId); return <p>{run.resource?.state ?? "none"}:{run.events.length}:{run.reason ?? "no reason"}</p>; }
    const view = render(<Fixture runId="run-1" />);
    await screen.findByText("CREATED:0:no reason");
    const source = sources[0];
    if (source === undefined) throw new Error("no event stream opened");
    expect(source.url).toBe("https://control.example.test/runs/run-1/events");
    act(() => { source.onmessage?.({ data: JSON.stringify({ t: "run_transition", runId: "run-1", state: "FAILED", reason: "PROVIDER_TIMEOUT" }) }); });
    expect(await screen.findByText("FAILED:1:PROVIDER_TIMEOUT")).toBeTruthy();
    act(() => source.listeners.get("end")?.());
    expect(source.close).toHaveBeenCalledOnce();
    expect(order.slice(0, 2)).toEqual(["status", "stream"]);
    view.rerender(<Fixture runId={null} />);
    expect(await screen.findByText("none:0:no reason")).toBeTruthy();
  });

  it("listens again after the stream ends while the run helper may resume the run, shows only what is new, and stops on a finished run once its short summary is written", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      vi.setSystemTime(new Date("2026-11-11T11:00:00.000Z"));
      const { sources, send, end } = fakeStreams();
      const api = new RunApi();
      let state = "SUSPENDED_RATE_LIMIT";
      vi.spyOn(api, "status").mockImplementation(async (runId) => ({ runId, state, resumable: true, checkpoints: [] }));
      render(<StreamFixture api={api} />);
      await act(async () => { await Promise.resolve(); });
      const paused = [{ t: "run_transition", state: "RUNNING", at: "2026-11-11T10:00:00.000Z" }, { t: "run_transition", state: "SUSPENDED_RATE_LIMIT", reason: USAGE, at: "2026-11-11T11:00:00.000Z" }];
      send(0, paused); end(0);
      // The helper decides once the stream ends: the page listens again in a moment, and adds only what is new.
      await act(async () => { await vi.advanceTimersByTimeAsync(1_999); });
      expect(sources).toHaveLength(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(sources).toHaveLength(2);
      const wait = { t: "helper_action", action: "wait", reason: USAGE, kind: "resume-now", result: "The helper resumes the run a minute after the limit resets.", until: "2026-11-11T14:02:00.000Z", at: "2026-11-11T11:00:01.000Z" };
      send(1, [...paused, wait]); end(1);
      expect(screen.getByText("SUSPENDED_RATE_LIMIT:RUNNING,SUSPENDED_RATE_LIMIT,wait")).toBeTruthy();
      // The helper can resume early, hours before the original deadline.
      await act(async () => { await vi.advanceTimersByTimeAsync(59_999); });
      expect(sources).toHaveLength(2);
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(sources).toHaveLength(3);
      state = "RUNNING";
      send(2, [...paused, wait, { t: "helper_action", action: "resume", reason: USAGE, kind: "resume-now", result: "The helper resumed the run.", at: "2026-11-11T14:02:00.000Z" }, { t: "run_transition", state: "CREATED", reason: "resumed", at: "2026-11-11T14:02:00.000Z" }, { t: "run_transition", state: "RUNNING", at: "2026-11-11T14:02:01.000Z" }]);
      await act(async () => { await Promise.resolve(); });
      expect(screen.getByText("RUNNING:RUNNING,SUSPENDED_RATE_LIMIT,wait,resume,CREATED,RUNNING")).toBeTruthy();
      // The resumed run's stream stays open while it works. Once it has finished, the page listens again in a moment, as
      // the helper starts the short summary then; once that is written, nothing moves the run on.
      state = "COMPLETED";
      const completed = { t: "run_transition", state: "COMPLETED", at: new Date(Date.now()).toISOString() };
      send(2, [completed]); end(2);
      await act(async () => { await Promise.resolve(); });
      await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
      expect(sources).toHaveLength(4);
      send(3, [...paused, wait, { t: "helper_action", action: "resume" }, { t: "run_transition", state: "CREATED" }, { t: "run_transition", state: "RUNNING" }, completed, { t: "short_summary", status: "written", at: completed.at }]); end(3);
      await act(async () => { await vi.advanceTimersByTimeAsync(24 * 3_600_000); });
      expect(sources).toHaveLength(4);
      expect(screen.getByText("COMPLETED:RUNNING,SUSPENDED_RATE_LIMIT,wait,resume,CREATED,RUNNING,COMPLETED,short_summary")).toBeTruthy();
      expect(sources.every(({ closed }) => closed)).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it("preserves all quick checks after many quiet looks during a helper wait", async () => {
    vi.useFakeTimers();
    try {
      const { send, end, sources } = fakeStreams();
      const api = new RunApi();
      vi.spyOn(api, "status").mockResolvedValue({ runId: "run-1", state: "FAILED", resumable: true, checkpoints: [] });
      const view = render(<StreamFixture api={api} />);
      const advance = async (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
      await advance(0);
      const events = [{ t: "run_transition", state: "FAILED" }, { t: "helper_action", action: "wait", until: new Date(Date.now() + 8 * 60_000 + 10_000).toISOString() }];
      for (const [i, delay] of [...Array<number>(8).fill(60_000), 10_000 + AFTER_HELPER_WAIT_MS, 2000, 4000, 8000, 16000, 30000, 30000].entries()) {
        send(i, events); end(i);
        await advance(delay - 1);
        expect(sources).toHaveLength(i + 1);
        await advance(1);
        expect(sources).toHaveLength(i + 2);
      }
      send(15, events); end(15);
      await advance(120_000);
      expect(sources).toHaveLength(16);
      expect(screen.getByText("FAILED:FAILED,wait")).toBeTruthy();
      view.unmount();
    } finally { vi.useRealTimers(); }
  });

  it("stops listening to a stopped run the helper never decides on, after a few tries, and when the page closes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      vi.setSystemTime(new Date("2026-11-11T11:00:00.000Z"));
      const { sources, send, end } = fakeStreams();
      const api = new RunApi();
      vi.spyOn(api, "status").mockImplementation(async (runId) => ({ runId, state: "FAILED", resumable: true, checkpoints: [] }));
      const view = render(<StreamFixture api={api} />);
      await act(async () => { await Promise.resolve(); });
      const failed = [{ t: "run_transition", state: "FAILED", reason: "PROVIDER_TIMEOUT", at: "2026-11-11T11:00:00.000Z" }];
      send(0, failed); end(0);
      // Six tries over a minute and a half, each further from the last, then none.
      for (const [index, delay] of [2_000, 4_000, 8_000, 16_000, 30_000, 30_000].entries()) {
        await act(async () => { await vi.advanceTimersByTimeAsync(delay - 1); });
        expect(sources).toHaveLength(index + 1);
        await act(async () => { await vi.advanceTimersByTimeAsync(1); });
        expect(sources).toHaveLength(index + 2);
        send(index + 1, failed); end(index + 1);
      }
      await act(async () => { await vi.advanceTimersByTimeAsync(3_600_000); });
      expect(sources).toHaveLength(7);
      expect(screen.getByText("FAILED:FAILED")).toBeTruthy();

      // A page closed while the helper waits opens nothing more.
      view.rerender(<StreamFixture api={api} runId="run-2" />);
      await act(async () => { await Promise.resolve(); });
      const waiting = [{ t: "run_transition", state: "FAILED", reason: "PROVIDER_TIMEOUT", at: "2026-11-11T12:00:00.000Z" }, { t: "helper_action", action: "wait", reason: "PROVIDER_TIMEOUT", kind: "resume-now", result: "", until: "2026-11-11T12:35:00.000Z", at: "2026-11-11T12:00:00.000Z" }];
      send(7, waiting.map((event) => ({ ...event, runId: "run-2" }))); end(7);
      view.unmount();
      await act(async () => { await vi.advanceTimersByTimeAsync(3_600_000); });
      expect(sources).toHaveLength(8);
    } finally { vi.useRealTimers(); }
  });

  it("reads when a stopped run's events are worth listening to again", () => {
    const now = Date.parse("2026-11-11T11:00:30.000Z");
    const stop = (state: string, at = "2026-11-11T11:00:00.000Z") => ({ t: "run_transition", runId: "run-1", state, at });
    const helper = (action: string, until?: string) => ({ t: "helper_action", runId: "run-1", action, ...(until === undefined ? {} : { until }) });
    // The helper acts only on a failed run and one paused for usage, and writes a finished run's short summary.
    for (const state of ["CANCELLED", "BLOCKED", "SUSPENDED_BUDGET", "RUNNING"]) expect(listenAgainIn(state, [stop(state)], 0, now), state).toBeNull();
    // A finished run: in a moment while the helper may start its short summary, and on while it is being written; not
    // once it is written, failed or had nothing to describe, nor for a finish long past or a writing that has stopped.
    const summary = (status: string, at = "2026-11-11T11:00:10.000Z") => ({ t: "short_summary", runId: "run-1", status, at });
    expect([0, 5, 6].map((quiet) => listenAgainIn("COMPLETED", [stop("COMPLETED")], quiet, now))).toEqual([2_000, 30_000, null]);
    expect(listenAgainIn("COMPLETED", [stop("COMPLETED", "2026-11-11T10:50:00.000Z")], 0, now)).toBeNull();
    expect([0, 3, 9].map((quiet) => listenAgainIn("COMPLETED", [stop("COMPLETED"), summary("writing")], quiet, now))).toEqual([2_000, 10_000, 10_000]);
    expect(listenAgainIn("COMPLETED", [stop("COMPLETED", "2026-11-11T10:00:00.000Z"), summary("writing", "2026-11-11T10:30:00.000Z")], 0, now)).toBeNull();
    for (const status of ["written", "failed", "nothing_to_describe"]) expect(listenAgainIn("COMPLETED", [stop("COMPLETED"), summary(status)], 0, now), status).toBeNull();
    // A fresh stop: in a moment, then twice as long each time nothing new came, then not at all.
    expect([0, 1, 2, 3, 4, 5, 6].map((quiet) => listenAgainIn("FAILED", [stop("FAILED")], quiet, now))).toEqual([2_000, 4_000, 8_000, 16_000, 30_000, 30_000, null]);
    // A stop the helper never decided on is an old one, or one from before the helper, with no time.
    expect(listenAgainIn("FAILED", [stop("FAILED", "2026-11-11T10:58:00.000Z")], 0, now)).toBeNull();
    expect(listenAgainIn("FAILED", [{ t: "run_transition", runId: "run-1", state: "FAILED" }], 0, now)).toBeNull();
    // Look during long waits and preserve the grace period on short ones.
    expect(listenAgainIn("SUSPENDED_RATE_LIMIT", [stop("SUSPENDED_RATE_LIMIT"), helper("wait", "2026-11-11T12:00:30.000Z")], 0, now)).toBe(60_000);
    expect(listenAgainIn("SUSPENDED_RATE_LIMIT", [stop("SUSPENDED_RATE_LIMIT"), helper("wait", "2026-11-11T11:00:40.000Z")], 99, now)).toBe(10_000 + AFTER_HELPER_WAIT_MS);
    expect(listenAgainIn("SUSPENDED_RATE_LIMIT", [stop("SUSPENDED_RATE_LIMIT"), helper("wait", "2026-11-11T11:00:00.000Z")], 1, now)).toBe(4_000);
    expect(listenAgainIn("FAILED", [stop("FAILED"), helper("resume")], 0, now)).toBe(2_000);
    // A stop the helper left, or whose resume was refused, waits for the person.
    expect(listenAgainIn("FAILED", [stop("FAILED"), helper("leave")], 0, now)).toBeNull();
    expect(listenAgainIn("FAILED", [stop("FAILED"), helper("resume-refused")], 0, now)).toBeNull();
    // Only a decision after the last stop counts.
    expect(listenAgainIn("FAILED", [stop("FAILED", "2026-11-11T10:00:00.000Z"), helper("leave"), stop("RUNNING"), stop("FAILED")], 0, now)).toBe(2_000);
  });

  it("keeps a run's last known state while it re-subscribes after a decision, and starts empty for another run", async () => {
    class Source { onmessage: unknown = null; onerror: unknown = null; constructor(readonly url: string) {} addEventListener(): void {} close(): void {} }
    vi.stubGlobal("EventSource", Source);
    const api = new RunApi();
    let release: ((value: RunResource) => void) | undefined;
    let reads = 0;
    vi.spyOn(api, "status").mockImplementation((runId) => { reads += 1; return reads === 1 ? Promise.resolve({ runId, state: "BLOCKED", resumable: true, checkpoints: [] }) : new Promise<RunResource>((resolve) => { release = resolve; }); });
    function Fixture({ runId, version }: { runId: string; version: number }) { const run = useRehydratedRun(api, runId, version); return <p>{run.resource?.state ?? "none"}</p>; }
    const view = render(<Fixture runId="run-1" version={0} />);
    await screen.findByText("BLOCKED");
    // Found by browser QA: blanking here unmounted the open tab and lost its confirmation notice.
    view.rerender(<Fixture runId="run-1" version={1} />);
    expect(screen.getByText("BLOCKED")).toBeTruthy();
    act(() => release?.({ runId: "run-1", state: "RUNNING", resumable: true, checkpoints: [] }));
    await screen.findByText("RUNNING");
    view.rerender(<Fixture runId="run-2" version={1} />);
    expect(screen.getByText("none")).toBeTruthy();
  });

  it("keeps showing an artifact while a run event re-reads it, instead of flashing empty", async () => {
    let release: (() => void) | undefined;
    let lists = 0;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/artifacts")) {
        lists += 1;
        if (lists > 1) await new Promise<void>((resolve) => { release = resolve; });
        return json([{ artifactId: "plan-ir-1", kind: "plan-ir", mediaType: "application/json", bytes: 2, redacted: true }]);
      }
      return json({ artifactId: "plan-ir-1", kind: "plan-ir", content: JSON.stringify({ title: "Plan A" }) });
    });
    const api = new ArtifactApi();
    function Fixture({ refresh }: { refresh: number }) { const plan = useRunArtifact<{ title: string }>(api, "run-1", "plan-ir", refresh); return <p>{plan.state}:{plan.value?.title ?? "none"}</p>; }
    const view = render(<Fixture refresh={0} />);
    await screen.findByText("loaded:Plan A");
    view.rerender(<Fixture refresh={1} />);
    expect(screen.getByText("loaded:Plan A")).toBeTruthy();
    await waitFor(() => expect(release).toBeDefined());
    act(() => release?.());
    await screen.findByText("loaded:Plan A");
    expect(lists).toBe(2);
  });

  it("starts a different key empty and a null key loads nothing", async () => {
    const load = vi.fn(async () => "value");
    function Fixture({ id }: { id: string | null }) { const loaded = useLoaded(id, load); return <p>{loaded.loading ? "loading" : loaded.value ?? "nothing"}</p>; }
    const view = render(<Fixture id={null} />);
    expect(screen.getByText("nothing")).toBeTruthy();
    view.rerender(<Fixture id="a" />);
    expect(await screen.findByText("value")).toBeTruthy();
    expect(load).toHaveBeenCalledOnce();
  });
});

describe("persisted artifacts", () => {
  it("shows bounded redacted content, its truncation and continuation, and a prompt that does not parse as plain content", async () => {
    vi.stubGlobal("fetch", async () => json({ artifactId: "compiled-prompt-a", kind: "compiled-prompt-deadbeefdeadbeefdeadbeef", mediaType: "application/json", bytes: 512, redacted: true, nodeId: "feature/requirements", content: "[REDACTED:api_key]", truncated: true, continuationArtifactId: "a-2" }));
    render(<ArtifactView api={new ArtifactApi()} runId="run-1" artifactId="compiled-prompt-a" />);
    expect(await screen.findByText("[REDACTED:api_key]")).toBeTruthy();
    expect(screen.getByText("compiled-prompt · deadbeef")).toBeTruthy();
    expect(screen.getByText("persisted redacted content · 512 bytes · node feature/requirements").dataset.state).toBe("tainted");
    expect(screen.getByText("truncated · continuation artifact a-2").dataset.state).toBe("unexamined");
  });

  it("reports an artifact that cannot be read", async () => {
    vi.stubGlobal("fetch", async () => json({ statusCode: 404, error: "REQUEST_FAILED", message: "ARTIFACT_ABSENT:x" }, 404));
    render(<ArtifactView api={new ArtifactApi()} runId="run-1" artifactId="x" />);
    expect((await screen.findByRole("alert")).textContent).toBe("artifact unavailable · ARTIFACT_ABSENT:x (ARTIFACT_API_404)");
  });
});

it("retains records only for the same run on a failed refresh", async () => {
  const api = new ArtifactApi();
  vi.spyOn(api, "list").mockResolvedValueOnce([{ artifactId: "a", kind: "plan", mediaType: "text/plain", bytes: 1, redacted: true }])
    .mockRejectedValue(new Error("unavailable"));
  const { result, rerender } = renderHook(({ id, key }) => useArtifactListing(api, id, key), { initialProps: { id: "one", key: 0 } });
  await waitFor(() => expect(result.current.loaded).toBe(true));
  rerender({ id: "one", key: 1 });
  await waitFor(() => expect(result.current).toMatchObject({ error: "unavailable", loaded: true, artifacts: [{ artifactId: "a" }] }));
  rerender({ id: "two", key: 1 });
  expect(result.current.artifacts).toEqual([]);
  await waitFor(() => expect(result.current).toMatchObject({ error: "unavailable", loaded: false, artifacts: [] }));
});

it("keeps the last plan visible when refreshing its list fails", async () => {
  const api = new ArtifactApi();
  const plan = { artifactId: "a", kind: "plan", mediaType: "application/json", bytes: 2, redacted: true as const };
  vi.spyOn(api, "list").mockResolvedValueOnce([plan]).mockRejectedValue(new Error("offline"));
  vi.spyOn(api, "load").mockResolvedValue({ ...plan, content: "{}", truncated: false, continuationArtifactId: null });
  const { result, rerender } = renderHook(({ id, key }) => useRunArtifact(api, id, "plan", key), { initialProps: { id: "one", key: 0 } });
  await waitFor(() => expect(result.current.state).toBe("loaded"));
  rerender({ id: "one", key: 1 });
  await waitFor(() => expect(result.current.state).toBe("error"));
  expect(result.current.value).toEqual({});
  rerender({ id: "two", key: 1 });
  await waitFor(() => expect(result.current.state).toBe("error"));
  expect(result.current.value).toBeNull();
});

it("reconnects a dropped stream with backoff and skips only replayed positions", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const { sources, send, drop } = fakeStreams();
    const api = new RunApi();
    vi.spyOn(api, "status").mockResolvedValue({ runId: "run-1", state: "RUNNING", checkpoints: [], resumable: false });
    const { result, unmount } = renderHook(() => useRehydratedRun(api, "run-1"));
    const advance = async (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    await advance(0);
    const first = { t: "run_transition", state: "RUNNING" };
    send(0, [first]);
    drop(0); drop(0);
    expect(result.current.error).toBe("RUN_EVENT_STREAM_UNAVAILABLE");
    await advance(1999);
    expect(sources).toHaveLength(1);
    await advance(1);
    expect(sources).toHaveLength(2);
    send(1, [first]);
    expect(result.current.error).toBeNull();
    drop(1);
    await advance(3999);
    expect(sources).toHaveLength(2);
    await advance(1);
    send(2, [first, first]);
    expect(result.current.events).toHaveLength(2);
    drop(2);
    await advance(2000);
    expect(sources).toHaveLength(4);
    send(3, [{ runId: "wrong", t: "run_transition", state: "RUNNING" }]);
    drop(3);
    await advance(60000);
    expect(result.current.error).toBe("INVALID_RUN_EVENT");
    expect(sources).toHaveLength(4);
    unmount();
    const second = renderHook(() => useRehydratedRun(api, "run-1"));
    await advance(0);
    drop(4);
    second.unmount();
    await advance(60000);
    expect(sources).toHaveLength(5);
  } finally { vi.useRealTimers(); }
});

it("distinguishes a pending artifact listing from an empty successful read", async () => {
  const api = new ArtifactApi();
  let finish = (): void => undefined;
  const held = new Promise<void>((resolve) => { finish = resolve; });
  vi.spyOn(api, "list").mockImplementation(async () => { await held; return []; });
  const { result } = renderHook(() => useArtifactListing(api, "run-1"));
  expect(result.current).toEqual({ artifacts: [], loaded: false, error: null });
  await act(async () => { finish(); await held; });
  expect(result.current).toEqual({ artifacts: [], loaded: true, error: null });
});

describe("status-driven run transitions", () => {
  const status = (state: string): RunResource => ({ runId: "run-1", state, resumable: state !== "COMPLETED", checkpoints: [] });
  const transition = (state: string) => ({ t: "run_transition", state, reason: `reason-${state}` });
  const flush = async (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  afterEach(() => { vi.useRealTimers(); window.localStorage.removeItem("arbitra.notify-on-stop"); });

  it("serializes slow status reads and coalesces subsequent transitions", async () => {
    vi.useFakeTimers();
    const api = new RunApi(); const stream = fakeStreams();
    const pending: ((value: RunResource) => void)[] = [];
    const read = vi.spyOn(api, "status").mockResolvedValueOnce(status("RUNNING"))
      .mockImplementation(() => new Promise(resolve => pending.push(resolve)));
    const { result } = renderHook(() => useRehydratedRun(api, "run-1"));
    await flush();
    stream.send(0, [transition("BLOCKED"), transition("CREATED"), transition("FAILED")]);
    expect(pending).toHaveLength(1);
    expect(result.current.resource?.state).toBe("RUNNING");
    pending.shift()?.(status("BLOCKED"));
    await flush();
    expect(pending).toHaveLength(1);
    pending.shift()?.(status("FAILED"));
    await flush();
    expect(read).toHaveBeenCalledTimes(3);
    expect(result.current).toMatchObject({ resource: status("FAILED"), reason: "reason-FAILED" });
  });

  it.each(["COMPLETED", "RUNNING"])("notifies only for a watched stop starting from %s", async initial => {
    vi.useFakeTimers();
    const api = new RunApi(); const stream = fakeStreams();
    let current = initial;
    vi.spyOn(api, "status").mockImplementation(async () => status(current));
    const notices = vi.fn();
    vi.stubGlobal("Notification", class { static permission = "granted"; constructor() { notices(); } });
    window.localStorage.setItem("arbitra.notify-on-stop", "on");
    const states: (string | undefined)[] = [];
    const hook = renderHook((version: number) => {
      const run = useRehydratedRun(api, "run-1", version);
      states.push(run.resource?.state);
      useNoticeOnStop(run.resource?.state ?? null, "test");
      return run;
    }, { initialProps: 0 });
    await flush();
    for (const index of [0, 1]) {
      if (index) { hook.rerender(index); await flush(); }
      for (const state of ["CREATED", "RUNNING", "COMPLETED"]) {
        if (state === "COMPLETED") current = state;
        stream.send(index, [transition(state)]);
        await flush();
        expect.soft(hook.result.current.reason).not.toBe("reason-CREATED");
      }
      expect(hook.result.current.resource?.state).toBe("COMPLETED");
      expect(notices).toHaveBeenCalledTimes(initial === "RUNNING" ? 1 : 0);
      expect(states.filter(Boolean).every(value => value === "COMPLETED" || !index && initial === "RUNNING" && value === "RUNNING")).toBe(true);
      states.length = 0;
    }
  });

  it("keeps status errors visible through replay and retries a blocked checkpoint", async () => {
    vi.useFakeTimers();
    const api = new RunApi(); const stream = fakeStreams();
    const blocked: RunResource = { ...status("BLOCKED"), checkpoints: [{ kind: "human", checkpointId: "accept", version: "2", mode: "interactive", status: "pending", prompt: "Continue?", decisions: ["approve"] }] };
    const read = vi.spyOn(api, "status").mockResolvedValueOnce(status("RUNNING")).mockRejectedValueOnce(new Error("READ_FAILED"))
      .mockRejectedValueOnce(new Error("RETRY_FAILED")).mockResolvedValue(blocked);
    const { result } = renderHook(() => useRehydratedRun(api, "run-1"));
    await flush();
    stream.send(0, [transition("BLOCKED")]);
    await flush();
    stream.send(0, [{ t: "node_started" }]);
    expect(result.current).toMatchObject({ resource: status("RUNNING"), error: "READ_FAILED" });
    await flush(1999);
    expect(read).toHaveBeenCalledTimes(2);
    await flush(1);
    expect(result.current.error).toBe("RETRY_FAILED");
    await flush(3999);
    expect(read).toHaveBeenCalledTimes(3);
    await flush(1);
    expect(result.current).toMatchObject({ resource: blocked, reason: "reason-BLOCKED", error: null });
  });
});
