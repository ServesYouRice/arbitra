import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RunEvent, RunState } from "@arbitra/core/runner/events.js";
import { runConfigSchema } from "@arbitra/schemas/config.js";
import type { RunObserver } from "../src/orchestrator.js";
import { AFTER_RESET_MS, EARLY_LOOK_MS, MAXIMUM_IDLE_LIMIT_RESUMES, RETRY_WAIT_MS, RunHelper, WINDOW_RECHECK_MS, type HelperClock, type HelperOrchestrator } from "../src/run-helper.js";
import { listRunIds, RunStore, runsDirectoryOf } from "../src/run-store.js";
import type { UsageWindows, VendorUsage } from "../src/usage-windows.js";
import { syntheticTrace } from "./trace-fixture.js";

const START = Date.parse("2026-11-11T12:00:00.000Z");
const MINUTE = 60_000;
const at = (offset: number): string => new Date(START + offset).toISOString();
const usage = (until: string | null, cli = "Codex CLI"): string =>
  `ProviderUsageLimitError: Provider openai reached its usage limit (QUOTA: CLI_USAGE_LIMIT_REACHED: the ${cli} subscription's usage allowance is exhausted${until === null ? "" : ` until ${until}`}); the run pauses with its completed work kept and goes on when resumed after the reset.`;
const TIMEOUT = "ProviderInvocationFailure: Provider openai failed after 3 attempts (TIMEOUT: Provider stage timed out after 900000ms)";
const HOUR = 60 * MINUTE;
const UPSTREAM = "ProviderInvocationFailure: Provider anthropic failed after 1 attempt (HTTP: CLI_UPSTREAM_ERROR: Claude Code could not reach its service); completed artifacts are preserved and the run may resume with degraded completeness.";

/** A clock whose time moves only when a test moves it, firing the timers that come due on the way. */
class FakeClock implements HelperClock {
  time = START;
  #timers: { readonly due: number; readonly fire: () => void }[] = [];
  now(): number { return this.time; }
  setTimer(fire: () => void, milliseconds: number): unknown { const timer = { due: this.time + Math.max(0, milliseconds), fire }; this.#timers.push(timer); return timer; }
  clearTimer(timer: unknown): void { this.#timers = this.#timers.filter((each) => each !== timer); }
  pending(): number { return this.#timers.length; }
  advance(milliseconds: number): void {
    this.time += milliseconds;
    for (const timer of this.#timers.filter(({ due }) => due <= this.time).sort((a, b) => a.due - b.due)) { this.clearTimer(timer); timer.fire(); }
  }
}

/**
 * The orchestrator as the helper sees it, over a real run store: a run goes live, records its transitions, and stops
 * where the test says. A resume starts it again, and `afterResume` says how it ends (completed, unless set).
 */
class FakeOrchestrator implements HelperOrchestrator {
  readonly resumed: string[] = [];
  afterResume: (runId: string) => Promise<void> = async (runId) => { await this.end(runId, "COMPLETED"); };
  readonly #observers = new Set<RunObserver>();
  readonly #live = new Map<string, () => void>();
  readonly #endings: Promise<void>[] = [];
  constructor(readonly stateDirectory: string) {}
  store(runId: string): RunStore { return new RunStore(runsDirectoryOf(this.stateDirectory), runId); }
  async runIds(): Promise<readonly string[]> { return await listRunIds(runsDirectoryOf(this.stateDirectory)); }
  async status(runId: string): Promise<{ readonly state: string }> {
    if (this.#live.has(runId)) return { state: "DISCOVERY_RUNNING" };
    const last = [...await this.store(runId).loadEvents()].reverse().find((event) => event.t === "run_transition");
    return { state: last?.t === "run_transition" ? last.state : "CREATED" };
  }
  async *events(runId: string): AsyncIterable<RunEvent> {
    let cursor = 0;
    while (true) {
      const settled = this.#live.has(runId) ? new Promise<void>((resolve) => { const previous = this.#live.get(runId); this.#live.set(runId, () => { previous?.(); resolve(); }); }) : null;
      const history = await this.store(runId).loadEvents();
      for (const event of history.slice(cursor)) yield event;
      cursor = history.length;
      if (settled === null) return;
      await settled;
    }
  }
  async resume(runId: string): Promise<unknown> {
    if (this.#live.has(runId)) throw new Error(`RUN_ALREADY_LIVE:${runId}`);
    this.resumed.push(runId);
    await this.begin(runId, "resumed");
    this.#endings.push(Promise.resolve().then(() => this.afterResume(runId)));
    return {};
  }
  /** Every resumed run has written how it ended. */
  async ended(): Promise<void> { while (this.#endings.length > 0) await Promise.all(this.#endings.splice(0)); }
  observe(observer: RunObserver): () => void { this.#observers.add(observer); return () => { this.#observers.delete(observer); }; }
  /** The owner's cancel, as `Orchestrator.cancel` tells its observers. */
  async cancel(runId: string): Promise<boolean> {
    let waited = false;
    for (const observer of this.#observers) if (await observer.cancelled?.(runId) === true) waited = true;
    return waited;
  }
  async begin(runId: string, reason?: string): Promise<void> {
    await this.store(runId).appendEvent({ t: "run_transition", runId, state: "CREATED", ...(reason === undefined ? {} : { reason }) });
    this.#live.set(runId, () => undefined);
    for (const observer of this.#observers) observer.live?.(runId);
  }
  async end(runId: string, state: RunState, reason?: string): Promise<void> {
    await this.store(runId).appendEvent({ t: "run_transition", runId, state, ...(reason === undefined ? {} : { reason }) });
    const settle = this.#live.get(runId);
    this.#live.delete(runId);
    settle?.();
  }
  /** A run that starts and stops at once, as the helper sees one. */
  async stops(runId: string, state: RunState, reason: string): Promise<void> { await this.begin(runId); await this.end(runId, state, reason); }
}

/** Waits for what the helper does on its own time. Vitest's second was too short with other suites running beside this one (December 26, 2026). */
const eventually = <T>(check: () => T | Promise<T>): Promise<T> => vi.waitFor(check, { timeout: 20_000, interval: 20 });

const codex = (reading: VendorUsage): (() => Promise<UsageWindows>) => async () => ({ checkedAt: at(0), codex: reading, claude: { state: "not_read", reason: "Claude Code shows its usage windows only in a model call" } });
const full = (resetsAt: string | null): VendorUsage => ({ state: "read", fiveHour: { usedPercent: 100, resetsAt }, week: { usedPercent: 40, resetsAt: at(3 * 24 * 60 * MINUTE) }, plan: "plus" });
const room: VendorUsage = { state: "read", fiveHour: { usedPercent: 12, resetsAt: at(4 * 60 * MINUTE) }, week: { usedPercent: 40, resetsAt: null }, plan: "plus" };

describe("the run helper", () => {
  let directory: string;
  let clock: FakeClock;
  let orchestrator: FakeOrchestrator;
  let fakes: FakeOrchestrator[];
  let helpers: RunHelper[];
  const helper = async (options: Partial<ConstructorParameters<typeof RunHelper>[0]> = {}, on = orchestrator): Promise<RunHelper> => {
    const made = new RunHelper({ orchestrator: on, clock, windows: codex(room), ...options });
    helpers.push(made); await made.start(); return made;
  };
  const actions = async (runId: string, on = orchestrator) => (await on.store(runId).loadEvents()).flatMap((event) => event.t === "helper_action" ? [event] : []);
  // The record is saved before the wait's timer is set, so a test lets the helper finish before it moves the clock: a
  // timer set after the move would wait for the next one (seen once on a loaded machine, November 21, 2026).
  const waiting = async (made: RunHelper, runId: string) => { await eventually(async () => { expect((await made.record(runId)).handledStop).toBeGreaterThanOrEqual(0); }); await made.idle(runId); return await made.record(runId); };
  /** Lets the helper finish setting a wait until `until`, so the clock can move past it. */
  const waitingUntil = async (made: RunHelper, runId: string, until: string) => { await eventually(async () => { expect((await made.record(runId)).wait?.until).toBe(until); }); await made.idle(runId); };
  /** A resumed run whose model calls answer (`answered`) or not, and which then stops on the next of `stops`, or completes. */
  const resumedThen = (stops: string[], answered = true) => async (runId: string) => {
    if (answered) await orchestrator.store(runId).recordModelTrace(syntheticTrace(runId, 0));
    const reason = stops.shift();
    if (reason === undefined) await orchestrator.end(runId, "COMPLETED");
    else await orchestrator.end(runId, reason.startsWith("ProviderUsageLimitError") ? "SUSPENDED_RATE_LIMIT" : "FAILED", reason);
  };

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "arbitra-helper-"));
    clock = new FakeClock(); orchestrator = new FakeOrchestrator(directory); fakes = [orchestrator]; helpers = [];
  });
  // A test can be over while a helper is still resuming, or the run it resumed is still writing its end: removing the
  // folder under that write was an unhandled ENOENT (seen once on a loaded machine, November 30, 2026).
  afterEach(async () => {
    for (const made of helpers) made.stop();
    for (const made of helpers) for (const runId of await orchestrator.runIds()) await made.idle(runId);
    for (const fake of fakes) await fake.ended();
    await rm(directory, { recursive: true, force: true });
  });

  it("tells the short summary when a run it follows completes, and only then", async () => {
    const completed: string[] = [];
    const made = await helper({ completed: async (runId) => { completed.push(runId); } });
    await orchestrator.begin("run-done"); await orchestrator.end("run-done", "COMPLETED");
    await orchestrator.stops("run-failed", "FAILED", UPSTREAM);
    await eventually(() => { expect(completed).toEqual(["run-done"]); });
    await waiting(made, "run-failed");
    expect(completed).toEqual(["run-done"]);
  });

  it("resumes a run paused on a usage limit a minute after the reset the provider gave", async () => {
    const made = await helper();
    await orchestrator.stops("run-1", "SUSPENDED_RATE_LIMIT", usage(at(60 * MINUTE)));
    const record = await waiting(made, "run-1");
    expect(record.wait).toMatchObject({ until: at(60 * MINUTE + AFTER_RESET_MS), then: "resume", kind: "resume-now", rule: "usage-limit" });
    expect(await actions("run-1")).toMatchObject([{ action: "wait", kind: "resume-now", until: at(60 * MINUTE + AFTER_RESET_MS), reason: usage(at(60 * MINUTE)) }]);
    clock.advance(60 * MINUTE);
    await made.idle("run-1");
    expect(orchestrator.resumed).toEqual([]);
    clock.advance(AFTER_RESET_MS);
    await eventually(() => { expect(orchestrator.resumed).toEqual(["run-1"]); });
    await eventually(async () => { expect((await orchestrator.status("run-1")).state).toBe("COMPLETED"); });
    expect((await actions("run-1")).map(({ action }) => action)).toEqual(["wait", "resume"]);
    // The resume is recorded before the run goes on, so the page reads "resumed by the helper at …, because …".
    const events = await orchestrator.store("run-1").loadEvents();
    expect(events.findIndex((event) => event.t === "helper_action" && event.action === "resume")).toBeLessThan(events.findIndex((event) => event.t === "run_transition" && event.reason === "resumed"));
    expect((await made.record("run-1")).actions.at(-1)).toMatchObject({ action: "resume", at: at(61 * MINUTE) });
  });

  it("waits for a usage window with no reset given until its meter says it resets, or reads it again until it has room", async () => {
    const made = await helper({ windows: codex(full(at(90 * MINUTE))) });
    await orchestrator.stops("run-1", "SUSPENDED_RATE_LIMIT", usage(null));
    expect((await waiting(made, "run-1")).wait).toMatchObject({ until: at(90 * MINUTE + AFTER_RESET_MS), then: "resume", vendor: "codex" });

    made.stop();
    let meter: VendorUsage = full(null);
    const reading = await helper({ windows: async () => await codex(meter)() });
    await orchestrator.stops("run-2", "SUSPENDED_RATE_LIMIT", usage(null));
    expect((await waiting(reading, "run-2")).wait).toMatchObject({ until: at(WINDOW_RECHECK_MS), then: "check-window" });
    clock.advance(WINDOW_RECHECK_MS);
    await eventually(async () => { expect((await reading.record("run-2")).actions).toHaveLength(2); });
    await reading.idle("run-2");
    expect(orchestrator.resumed).toEqual([]);
    meter = room;
    clock.advance(WINDOW_RECHECK_MS);
    await eventually(() => { expect(orchestrator.resumed).toEqual(["run-2"]); });
    expect((await actions("run-2")).map(({ action }) => action)).toEqual(["wait", "wait", "resume"]);
  });

  it("leaves a usage limit to the owner when no reset was given and the window cannot be read", async () => {
    const made = await helper();
    await orchestrator.stops("run-1", "SUSPENDED_RATE_LIMIT", usage(null, "Claude Code"));
    await orchestrator.stops("run-2", "SUSPENDED_RATE_LIMIT", "ProviderUsageLimitError: Provider anthropic reached its usage limit (QUOTA: credit balance is too low)");
    for (const runId of ["run-1", "run-2"]) expect((await waiting(made, runId)).wait).toBeNull();
    expect((await actions("run-1"))[0]).toMatchObject({ action: "leave", kind: "resume-now", result: expect.stringContaining("the usage window was not read (Claude Code shows its usage windows only in a model call)") as unknown });
    expect((await actions("run-2"))[0]?.result).toMatch(/cannot read this limit's usage window/u);
    clock.advance(24 * 60 * MINUTE);
    expect(orchestrator.resumed).toEqual([]);
  });

  it.each([["a time-out", TIMEOUT, "time-limit"], ["a provider failure", UPSTREAM, "provider-failure"]])("resumes a run stopped by %s a few minutes later", async (_name, reason, rule) => {
    const made = await helper();
    await orchestrator.stops("run-1", "FAILED", reason);
    expect((await waiting(made, "run-1")).wait).toMatchObject({ until: at(RETRY_WAIT_MS), rule });
    clock.advance(RETRY_WAIT_MS - 1);
    await made.idle("run-1");
    expect(orchestrator.resumed).toEqual([]);
    clock.advance(1);
    await eventually(() => { expect(orchestrator.resumed).toEqual(["run-1"]); });
  });

  it.each([
    ["fix-computer", "ProviderInvocationFailure: Provider openai failed after 1 attempt (AUTH: Credential environment variable OPENAI_API_KEY is not set)"],
    ["start-again", "Error: MODEL_IDENTITY_PLACEHOLDER:auditor-a"],
    // A stop no rule names would go to the helper's model, which is not built yet: it is unknown, and never resumed.
    ["unknown", "TypeError: Cannot read properties of undefined (reading 'tasks')"],
  ])("leaves a %s stop to the owner, and says so on the run's events", async (kind, reason) => {
    const made = await helper();
    await orchestrator.stops("run-1", "FAILED", reason);
    expect((await waiting(made, "run-1")).wait).toBeNull();
    expect(await actions("run-1")).toMatchObject([{ action: "leave", kind, reason }]);
    expect(clock.pending()).toBe(0);
    expect(orchestrator.resumed).toEqual([]);
  });

  it("takes a model's reading of a stop no rule names, once one is given", async () => {
    const read = vi.fn(async () => "resume-now" as const);
    const made = await helper({ reader: { read } });
    await orchestrator.stops("run-1", "FAILED", "Error: something new");
    expect((await waiting(made, "run-1")).wait).toMatchObject({ kind: "resume-now", rule: "unnamed", until: at(RETRY_WAIT_MS) });
    expect(read).toHaveBeenCalledWith({ reason: "Error: something new", state: "FAILED" });
  });

  it("resumes a run at most twice after a time-out or a failure, and not for one that came back after a resume", async () => {
    const made = await helper();
    // A usage limit's resume counts apart. Then a time-out and a provider failure are resumed, and a time-out of
    // another provider, a stop not met before, is left to the owner.
    orchestrator.afterResume = resumedThen([TIMEOUT, UPSTREAM, TIMEOUT.replace("openai", "anthropic")], false);
    await orchestrator.stops("run-1", "SUSPENDED_RATE_LIMIT", usage(at(0)));
    await waiting(made, "run-1");
    clock.advance(AFTER_RESET_MS);
    for (const rule of ["time-limit", "provider-failure"]) {
      await eventually(async () => { expect((await made.record("run-1")).wait?.rule).toBe(rule); });
      await made.idle("run-1");
      clock.advance(RETRY_WAIT_MS);
    }
    await eventually(async () => { expect((await actions("run-1")).at(-1)?.action).toBe("leave"); });
    expect(orchestrator.resumed).toEqual(["run-1", "run-1", "run-1"]);
    expect((await made.record("run-1")).actions.map(({ action, rule }) => `${action}:${rule}`)).toEqual(["wait:usage-limit", "resume:usage-limit", "wait:time-limit", "resume:time-limit", "wait:provider-failure", "resume:provider-failure", "leave:time-limit"]);
    expect((await actions("run-1")).at(-1)?.result).toBe("The helper has resumed this run 2 times already after a time-out or a failure, so it waits for you.");

    // A time-out resumed once that comes back is not resumed again.
    orchestrator.afterResume = async (runId) => { await orchestrator.end(runId, "FAILED", TIMEOUT); };
    await orchestrator.stops("run-2", "FAILED", TIMEOUT);
    await waiting(made, "run-2");
    clock.advance(RETRY_WAIT_MS);
    await eventually(async () => { expect((await actions("run-2")).at(-1)?.action).toBe("leave"); });
    expect((await actions("run-2")).map(({ action }) => action)).toEqual(["wait", "resume", "leave"]);
    expect((await actions("run-2")).at(-1)?.result).toMatch(/^The same stop came back after the helper resumed the run/u);
  });

  // Observed live (a real-project audit, November 21, 2026): the helper resumed a run after Codex's five-hour limit,
  // and when the next window filled hours later, left the run to the owner as "the same stop came back".
  it("resumes each new window of a subscription's usage limit, beyond the resumes a time-out or a failure gets", async () => {
    const made = await helper();
    // Each resume answers calls for five hours, until the next window fills; after the third window, a time-out.
    orchestrator.afterResume = resumedThen([usage(at(5 * HOUR)), usage(at(10 * HOUR)), TIMEOUT]);
    await orchestrator.stops("run-1", "SUSPENDED_RATE_LIMIT", usage(at(0)));
    for (const reset of [0, 5 * HOUR, 10 * HOUR]) {
      await waitingUntil(made, "run-1", at(reset + AFTER_RESET_MS));
      clock.advance(START + reset + AFTER_RESET_MS - clock.now());
    }
    // Three resumes for the limit, and the time-out is still resumed: a limit's resumes do not count toward its two.
    await waitingUntil(made, "run-1", at(10 * HOUR + AFTER_RESET_MS + RETRY_WAIT_MS));
    clock.advance(RETRY_WAIT_MS);
    await eventually(async () => { expect((await orchestrator.status("run-1")).state).toBe("COMPLETED"); });
    expect(orchestrator.resumed).toEqual(["run-1", "run-1", "run-1", "run-1"]);
    const record = await made.record("run-1");
    expect(record.actions.map(({ action, rule }) => `${action}:${rule}`)).toEqual(["wait:usage-limit", "resume:usage-limit", "wait:usage-limit", "resume:usage-limit", "wait:usage-limit", "resume:usage-limit", "wait:time-limit", "resume:time-limit"]);
    expect(record).toMatchObject({ resumes: 4, resumedFor: ["usage-limit:openai", "usage-limit:openai", "usage-limit:openai", "time-limit:openai"] });
    // What each was resumed for: the reset, and the calls the run had made by then, by which the next stop is read.
    expect(record.limitResumes).toEqual([0, 5 * HOUR, 10 * HOUR].map((reset, calls) => ({ at: at(reset + AFTER_RESET_MS), stop: "usage-limit:openai", resetsAt: at(reset), calls, idle: 0 })));
    expect((await actions("run-1")).filter(({ action }) => action === "resume").map(({ result }) => result))
      .toEqual(["after the usage limit reset", "after the usage limit reset", "after the usage limit reset", ""].map((after) => `The helper resumed the run${after === "" ? "" : ` ${after}`}.`));
  });

  it("leaves a usage limit that comes back with the same reset, or with none and no call answered since the resume", async () => {
    const made = await helper();
    // Met again at once after the reset, which the provider now gives thirty seconds later: the same reset.
    orchestrator.afterResume = resumedThen([usage(at(30 * MINUTE + 30_000))]);
    await orchestrator.stops("run-1", "SUSPENDED_RATE_LIMIT", usage(at(30 * MINUTE)));
    await waitingUntil(made, "run-1", at(30 * MINUTE + AFTER_RESET_MS));
    clock.advance(30 * MINUTE + AFTER_RESET_MS);
    await eventually(async () => { expect((await actions("run-1")).at(-1)?.action).toBe("leave"); });
    expect((await actions("run-1")).at(-1)?.result).toBe("The limit came back with the same reset after the helper resumed the run, so another resume would likely repeat it.");
    expect(orchestrator.resumed).toEqual(["run-1"]);

    // No reset given, and the usage window has room: resumed again when calls were answered since, left when none was.
    orchestrator.afterResume = async (runId) => { await resumedThen([usage(null)], runId === "run-2")(runId); };
    for (const runId of ["run-2", "run-3"]) {
      await orchestrator.stops(runId, "SUSPENDED_RATE_LIMIT", usage(null));
      await waitingUntil(made, runId, at(30 * MINUTE + AFTER_RESET_MS + RETRY_WAIT_MS));
    }
    clock.advance(RETRY_WAIT_MS);
    await eventually(async () => { expect((await actions("run-3")).at(-1)?.action).toBe("leave"); });
    expect((await actions("run-3")).at(-1)?.result).toBe("The limit came back before any call was answered since the helper resumed the run, so another resume would likely repeat it.");
    await waitingUntil(made, "run-2", at(30 * MINUTE + AFTER_RESET_MS + 2 * RETRY_WAIT_MS));
    expect((await actions("run-2")).map(({ action }) => action)).toEqual(["wait", "resume", "wait"]);
  });

  it(`leaves a usage limit that each resume meets again at once, after ${MAXIMUM_IDLE_LIMIT_RESUMES} resumes in a row`, async () => {
    const made = await helper();
    // A reset that moves two minutes later each time, with no call answered in between.
    orchestrator.afterResume = resumedThen([usage(at(2 * MINUTE)), usage(at(4 * MINUTE))], false);
    await orchestrator.stops("run-1", "SUSPENDED_RATE_LIMIT", usage(at(0)));
    for (const reset of [0, 2 * MINUTE]) {
      await waitingUntil(made, "run-1", at(reset + AFTER_RESET_MS));
      clock.advance(START + reset + AFTER_RESET_MS - clock.now());
    }
    await eventually(async () => { expect((await actions("run-1")).at(-1)?.action).toBe("leave"); });
    expect(orchestrator.resumed).toEqual(["run-1", "run-1"]);
    expect((await actions("run-1")).at(-1)?.result).toBe("The helper resumed this run 2 times in a row after a usage limit with no call answered since, so it waits for you.");
    expect((await made.record("run-1")).limitResumes?.map(({ idle }) => idle)).toEqual([0, 1]);
  });

  // Observed live (November 22, 2026): Claude's weekly limit reset five days early, and the run waited 13 hours more.
  it.each([["Claude Code", "claude"], ["Codex CLI", "codex"]])("looks each hour whether %s's limit reset early, and resumes once it did", async (cli, vendor) => {
    let room = false;
    const hasRoom = vi.fn(async () => room);
    const made = await helper({ hasRoom });
    await orchestrator.stops("run-1", "SUSPENDED_RATE_LIMIT", usage(at(120 * HOUR), cli));
    expect((await waiting(made, "run-1")).wait).toMatchObject({ until: at(120 * HOUR + AFTER_RESET_MS), then: "resume", vendor });
    for (const looks of [1, 2]) {
      clock.advance(EARLY_LOOK_MS);
      await eventually(() => { expect(hasRoom).toHaveBeenCalledTimes(looks); });
      await made.idle("run-1");
    }
    expect(hasRoom).toHaveBeenLastCalledWith(vendor);
    expect(orchestrator.resumed).toEqual([]);
    room = true;
    clock.advance(EARLY_LOOK_MS);
    await eventually(() => { expect(orchestrator.resumed).toEqual(["run-1"]); });
    // The looks between are not actions: the run page says once that the helper waits, and that it looks.
    expect(await actions("run-1")).toMatchObject([
      { action: "wait", until: at(120 * HOUR + AFTER_RESET_MS), result: "The helper resumes the run a minute after the limit resets, and looks every hour whether it reset early." },
      { action: "resume", at: at(3 * HOUR), result: "The helper resumed the run before the limit was due to reset: it had room again." }]);
  });

  it("waits for the reset as before where the hourly look fails, or the wait is too short for one", async () => {
    const hasRoom = vi.fn(async (): Promise<boolean> => { throw new Error("Claude Code did not answer"); });
    const made = await helper({ hasRoom });
    await orchestrator.stops("run-1", "SUSPENDED_RATE_LIMIT", usage(at(90 * MINUTE), "Claude Code"));
    await orchestrator.stops("run-2", "SUSPENDED_RATE_LIMIT", usage(at(60 * MINUTE), "Claude Code"));
    // Antigravity's limits cannot be read, so nothing is asked.
    await orchestrator.stops("run-3", "SUSPENDED_RATE_LIMIT", usage(at(90 * MINUTE), "Antigravity CLI"));
    for (const runId of ["run-1", "run-2", "run-3"]) await waiting(made, runId);
    clock.advance(EARLY_LOOK_MS);
    await eventually(() => { expect(hasRoom).toHaveBeenCalledTimes(1); });
    await made.idle("run-1");
    expect(orchestrator.resumed).toEqual([]);
    clock.advance(AFTER_RESET_MS);
    await eventually(() => { expect(orchestrator.resumed).toEqual(["run-2"]); });
    clock.advance(30 * MINUTE);
    await eventually(() => { expect(new Set(orchestrator.resumed)).toEqual(new Set(["run-1", "run-2", "run-3"])); });
    expect(hasRoom).toHaveBeenCalledTimes(1);
    expect((await actions("run-1")).map(({ action }) => action)).toEqual(["wait", "resume"]);
  });

  it("goes back to waiting for the reset, and looks no more, when a run resumed early meets the limit again", async () => {
    // A weekly limit of one model leaves the vendor's others room: the look says yes, and the run's own model still refuses.
    const hasRoom = vi.fn(async () => true);
    const made = await helper({ hasRoom });
    const limited = usage(at(50 * HOUR), "Claude Code");
    orchestrator.afterResume = resumedThen([limited], false);
    await orchestrator.stops("run-1", "SUSPENDED_RATE_LIMIT", limited);
    await waiting(made, "run-1");
    clock.advance(EARLY_LOOK_MS);
    await eventually(async () => { expect((await actions("run-1")).map(({ action }) => action)).toEqual(["wait", "resume", "wait"]); });
    await made.idle("run-1");
    expect((await actions("run-1")).at(-1)).toMatchObject({ until: at(50 * HOUR + AFTER_RESET_MS), result: "The helper resumes the run a minute after the limit resets." });
    clock.advance(10 * HOUR);
    await made.idle("run-1");
    expect(hasRoom).toHaveBeenCalledTimes(1);
    expect(orchestrator.resumed).toEqual(["run-1"]);
    clock.advance(39 * HOUR + AFTER_RESET_MS);
    await eventually(() => { expect(orchestrator.resumed).toEqual(["run-1", "run-1"]); });
    // The early resume does not count against the run.
    await eventually(async () => { expect((await made.record("run-1")).limitResumes?.map(({ idle }) => idle)).toEqual([0, 0]); });
  });

  it("takes a limit that resets sooner than the one it resumed early for as another limit", async () => {
    const hasRoom = vi.fn(async () => true);
    const made = await helper({ hasRoom });
    orchestrator.afterResume = resumedThen([usage(at(6 * HOUR), "Claude Code")]);
    await orchestrator.stops("run-1", "SUSPENDED_RATE_LIMIT", usage(at(120 * HOUR), "Claude Code"));
    await waiting(made, "run-1");
    clock.advance(EARLY_LOOK_MS);
    // The week began again early, and its first five-hour window filled.
    await waitingUntil(made, "run-1", at(6 * HOUR + AFTER_RESET_MS));
    expect((await actions("run-1")).at(-1)?.result).toMatch(/looks every hour/u);
  });

  it("lets the owner cancel while it looks, and does not resume after", async () => {
    let answer: (room: boolean) => void = () => undefined;
    const hasRoom = vi.fn(() => new Promise<boolean>((resolve) => { answer = resolve; }));
    const made = await helper({ hasRoom });
    await orchestrator.stops("run-1", "SUSPENDED_RATE_LIMIT", usage(at(50 * HOUR), "Claude Code"));
    await waiting(made, "run-1");
    clock.advance(EARLY_LOOK_MS);
    await eventually(() => { expect(hasRoom).toHaveBeenCalledTimes(1); });
    expect(await orchestrator.cancel("run-1")).toBe(true);
    answer(true);
    await made.idle("run-1");
    expect(orchestrator.resumed).toEqual([]);
    expect((await actions("run-1")).map(({ action }) => action)).toEqual(["wait", "wait-ended"]);
    expect(clock.pending()).toBe(0);
  });

  it("does not take one limit's room for another's, met while it looked", async () => {
    let answer: (room: boolean) => void = () => undefined;
    const hasRoom = vi.fn(() => new Promise<boolean>((resolve) => { answer = resolve; }));
    const made = await helper({ hasRoom });
    await orchestrator.stops("run-1", "SUSPENDED_RATE_LIMIT", usage(at(50 * HOUR), "Claude Code"));
    await waiting(made, "run-1");
    clock.advance(EARLY_LOOK_MS);
    await eventually(() => { expect(hasRoom).toHaveBeenCalledTimes(1); });
    // The owner resumed the run meanwhile, and it stopped on Codex's limit.
    orchestrator.afterResume = resumedThen([usage(at(30 * HOUR), "Codex CLI")]);
    await orchestrator.resume("run-1");
    await eventually(async () => { expect((await made.record("run-1")).wait?.vendor).toBe("codex"); });
    answer(true);
    await made.idle("run-1");
    expect(orchestrator.resumed).toEqual(["run-1"]);
    expect((await made.record("run-1")).wait?.until).toBe(at(30 * HOUR + AFTER_RESET_MS));
  });

  it("does not look while automatic resume is off, and keeps the wait for when it is on again", async () => {
    let on = true;
    const hasRoom = vi.fn(async () => true);
    const made = await helper({ hasRoom, settings: { autoResume: async () => on } });
    await orchestrator.stops("run-1", "SUSPENDED_RATE_LIMIT", usage(at(50 * HOUR), "Claude Code"));
    await waiting(made, "run-1");
    on = false;
    clock.advance(EARLY_LOOK_MS);
    await made.idle("run-1");
    expect(hasRoom).not.toHaveBeenCalled();
    on = true;
    clock.advance(EARLY_LOOK_MS);
    await eventually(() => { expect(orchestrator.resumed).toEqual(["run-1"]); });
  });

  it("reads a record written before usage limits were told apart by their reset", async () => {
    // The live run's record: one resume after Codex's limit, which then counted as one of two and as a stop seen.
    const store = orchestrator.store("run-1");
    await store.appendEvent({ t: "run_transition", runId: "run-1", state: "CREATED" });
    await store.appendEvent({ t: "run_transition", runId: "run-1", state: "SUSPENDED_RATE_LIMIT", reason: usage(at(0)) });
    const resumed = { reason: usage(at(0)), kind: "resume-now", rule: "usage-limit" };
    await store.saveHelperActions({ version: 1, wait: null, resumes: 1, resumedFor: ["usage-limit:openai"], cancelled: false, handledStop: 1,
      actions: [{ ...resumed, at: at(0), action: "wait", result: "The helper resumes the run a minute after the limit resets.", until: at(AFTER_RESET_MS) }, { ...resumed, at: at(AFTER_RESET_MS), action: "resume", result: "The helper resumed the run." }] });
    const made = await helper();
    orchestrator.afterResume = resumedThen([usage(at(5 * HOUR))]);
    await orchestrator.stops("run-1", "SUSPENDED_RATE_LIMIT", usage(at(5 * HOUR)));
    // Resumed for the next window; met again with the same reset, left.
    await waitingUntil(made, "run-1", at(5 * HOUR + AFTER_RESET_MS));
    clock.advance(5 * HOUR + AFTER_RESET_MS);
    await eventually(async () => { expect((await actions("run-1")).at(-1)?.action).toBe("leave"); });
    expect(orchestrator.resumed).toEqual(["run-1"]);
    expect((await actions("run-1")).at(-1)?.result).toMatch(/^The limit came back with the same reset/u);
    // Whether calls were answered after the first resume cannot be told, so it counts as one no call was answered after.
    expect(await made.record("run-1")).toMatchObject({ resumes: 2, resumedFor: ["usage-limit:openai", "usage-limit:openai"],
      limitResumes: [{ at: at(AFTER_RESET_MS), resetsAt: at(0), calls: null, idle: 0 }, { at: at(5 * HOUR + AFTER_RESET_MS), resetsAt: at(5 * HOUR), calls: 0, idle: 1 }] });
  });

  it("never resumes a run the owner cancels during the wait, nor after", async () => {
    const made = await helper();
    await orchestrator.stops("run-1", "FAILED", TIMEOUT);
    await waiting(made, "run-1");
    expect(await orchestrator.cancel("run-1")).toBe(true);
    clock.advance(RETRY_WAIT_MS * 10);
    await made.idle("run-1");
    expect(orchestrator.resumed).toEqual([]);
    expect(await made.record("run-1")).toMatchObject({ cancelled: true, wait: null });
    expect((await actions("run-1")).map(({ action }) => action)).toEqual(["wait", "wait-ended"]);
    // Resumed by the owner later, it stops on a time-out again: the helper leaves it.
    await orchestrator.begin("run-1", "resumed"); await orchestrator.end("run-1", "FAILED", TIMEOUT);
    await eventually(async () => { expect((await actions("run-1")).at(-1)?.action).toBe("leave"); });
    expect(clock.pending()).toBe(0);
  });

  it("takes up a recorded wait after a restart of arbitra", async () => {
    const before = await helper();
    await orchestrator.stops("run-1", "SUSPENDED_RATE_LIMIT", usage(at(30 * MINUTE)));
    await waiting(before, "run-1");
    // The server stops: its timers go with it; the wait stays on disk.
    before.stop();
    clock.advance(10 * MINUTE);
    const restarted = new FakeOrchestrator(directory); fakes.push(restarted);
    await helper({}, restarted);
    expect(clock.pending()).toBe(1);
    clock.advance(21 * MINUTE);
    await eventually(() => { expect(restarted.resumed).toEqual(["run-1"]); });
    expect(orchestrator.resumed).toEqual([]);
  });

  it("ends its wait when the owner resumes the run first", async () => {
    const made = await helper();
    await orchestrator.stops("run-1", "FAILED", TIMEOUT);
    await waiting(made, "run-1");
    orchestrator.afterResume = async () => undefined;
    await orchestrator.begin("run-1", "resumed");
    await eventually(async () => { expect((await made.record("run-1")).wait).toBeNull(); });
    clock.advance(RETRY_WAIT_MS);
    expect(orchestrator.resumed).toEqual([]);
    expect((await made.record("run-1")).actions.map(({ action }) => action)).toEqual(["wait", "wait-ended"]);
  });

  it("is off for a run with workflow.autoResume false, and for all runs with helper.autoResume false in settings", async () => {
    const config = runConfigSchema.parse({ ...JSON.parse(readFileSync(new URL("../../schemas/test/golden/run-config.valid.json", import.meta.url), "utf8")) as object, workflow: { autoResume: false } });
    await orchestrator.store("run-1").saveContext({ repository: directory, repositoryDigest: "a".repeat(64), scope: { kind: "repository" }, consensusPolicy: "minimal", maximumRounds: 1, criticEnabled: false, modelConfiguration: config });
    const made = await helper();
    await orchestrator.stops("run-1", "FAILED", TIMEOUT);
    expect((await waiting(made, "run-1")).wait).toBeNull();
    expect((await actions("run-1"))[0]?.result).toBe("Automatic resume is off for this run, so it waits for you.");

    await writeFile(join(directory, "settings.json"), JSON.stringify({ helper: { autoResume: false } }));
    await orchestrator.stops("run-2", "FAILED", TIMEOUT);
    expect((await waiting(made, "run-2")).wait).toBeNull();
    // Turned off during a wait, the wait ends without a resume.
    await writeFile(join(directory, "settings.json"), JSON.stringify({ helper: { autoResume: true } }));
    await orchestrator.stops("run-3", "FAILED", TIMEOUT);
    await waiting(made, "run-3");
    await writeFile(join(directory, "settings.json"), JSON.stringify({ helper: { autoResume: false } }));
    clock.advance(RETRY_WAIT_MS);
    await eventually(async () => { expect((await actions("run-3")).at(-1)?.result).toBe("Automatic resume was turned off during the wait, so the run waits for you."); });
    expect(orchestrator.resumed).toEqual([]);
  });

  it("records a resume the orchestrator refuses, and does not try again", async () => {
    const made = await helper();
    await orchestrator.stops("run-1", "FAILED", TIMEOUT);
    await waiting(made, "run-1");
    orchestrator.resume = async () => { throw new Error("RUN_REPOSITORY_CHANGED:run-1: the repository no longer holds the files the run read."); };
    clock.advance(RETRY_WAIT_MS);
    await eventually(async () => { expect((await actions("run-1")).map(({ action }) => action)).toEqual(["wait", "resume", "resume-refused"]); });
    expect(await made.record("run-1")).toMatchObject({ wait: null, resumes: 1 });
    expect(clock.pending()).toBe(0);
  });
});
