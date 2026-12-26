import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProviderUsageLimitError } from "@arbitra/providers/runtime.js";
import { FinderWaits, type HoldOutcome } from "../src/finder-waits.js";
import { SYSTEM_WAIT_CLOCK } from "../src/limit-waits.js";
import { RunStore } from "../src/run-store.js";
import { FakeWaitClock } from "./wait-clock.js";

/*
 * Observed live (an audit of arbitra itself, December 25, 2026): Gemini's limit, five hours long, left it out for good with
 * 13 of 124 units answered while Astra needed several windows, and Astra was not asked again when Codex reset early.
 * The clock here is a fake one; no model is called.
 */
const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });

const HOUR = 60 * 60_000;
const limit = (vendor: string, hours: number) => new ProviderUsageLimitError(`Provider ${vendor} reached its usage limit`, 1, hours * HOUR);
/** A discovery that ends when the test says so. */
function work(): { readonly done: Promise<string>; end(): void; fail(error: unknown): void } {
  let end = (): void => undefined; let fail: (error: unknown) => void = () => undefined;
  const done = new Promise<string>((resolve, reject) => { end = () => { resolve("found"); }; fail = reject; });
  done.catch(() => undefined);
  return { done, end: () => { end(); }, fail: (error) => { fail(error); } };
}

/** Opus and Astra are needed; Gemini is not. */
async function finders(options: { readonly hasRoom?: (finder: string) => Promise<boolean>; readonly ids?: readonly string[]; readonly finished?: readonly string[] } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "arbitra-finder-waits-")); directories.push(directory);
  const store = new RunStore(directory, "run-1"); const clock = new FakeWaitClock();
  for (const id of options.finished ?? []) await store.publish(`findings-${id}`, [], id);
  const waits = new FinderWaits({ store, clock, finders: options.ids ?? ["opus", "astra", "gemini"], needed: (id) => id !== "gemini", hasRoom: options.hasRoom ?? (async () => false) });
  const begin = (id: string) => { const its = work(); const ended = waits.run(id, () => its.done); ended.catch(() => undefined); return its; };
  const hold = (id: string, error: ProviderUsageLimitError, signal = new AbortController().signal) => {
    const held: { outcome?: HoldOutcome } = {}; void waits.hold(id, error, signal).then((outcome) => { held.outcome = outcome; }); return held;
  };
  const waiting = async (calls: number) => { await vi.waitFor(() => { expect(clock.pending.length).toBeGreaterThanOrEqual(calls); }); };
  const events = async () => (await store.loadEvents()).flatMap((event) => event.t === "model_waiting" ? [`${event.profile} waits until ${event.until}`] : event.t === "model_wait_ended" ? [`${event.profile} ${event.outcome}`] : []);
  const settled = async (held: { outcome?: HoldOutcome }) => { await vi.waitFor(() => { expect(held.outcome).toBeDefined(); }); return held.outcome; };
  return { store, clock, waits, begin, hold, waiting, events, settled };
}

describe("a finder out of its allowance", () => {
  it("waits for its reset, however far, while another finder is at work, and goes on", async () => {
    const { clock, begin, hold, waiting, events, settled, waits } = await finders();
    begin("opus"); begin("astra"); begin("gemini");
    const held = hold("gemini", limit("google", 4)); await waiting(2);
    clock.advance(4 * HOUR); await new Promise((resolve) => setImmediate(resolve));
    expect(held.outcome).toBeUndefined();
    clock.advance(60_000);
    expect(await settled(held)).toEqual({ next: "went_on" });
    expect(await events()).toEqual(["gemini waits until 2026-11-21T15:21:00.000Z", "gemini went_on"]);
    // Its limit is over: a call made now is sent.
    expect(waits.limitOf("gemini")).toBeUndefined();
  });

  it("stops waiting once the others have finished, and is its caller's to leave out", async () => {
    const { begin, hold, waiting, events, settled } = await finders();
    const opus = begin("opus"); const astra = begin("astra"); begin("gemini");
    const held = [hold("gemini", limit("google", 70)), hold("gemini", limit("google", 70))]; await waiting(3);
    opus.end(); await new Promise((resolve) => setImmediate(resolve));
    expect(held.map(({ outcome }) => outcome)).toEqual([undefined, undefined]);
    astra.end();
    expect([await settled(held[0] ?? {}), await settled(held[1] ?? {})]).toEqual([{ next: "alone" }, { next: "alone" }]);
    expect((await events()).at(-1)).toBe("gemini left_out");
  });

  it("pauses with the run for a needed finder's limit, not its own, so the run is resumed at the needed one's reset", async () => {
    const { begin, hold, waiting, events, settled } = await finders();
    const opus = begin("opus"); begin("astra"); begin("gemini");
    const codex = limit("openai", 5);
    const gemini = hold("gemini", limit("google", 70)); await waiting(2);
    const astra = hold("astra", codex); await waiting(4);
    // Astra waits for as long as Opus works, too.
    expect([gemini.outcome, astra.outcome]).toEqual([undefined, undefined]);
    opus.end();
    expect(await settled(astra)).toEqual({ next: "alone" });
    expect(await settled(gemini)).toEqual({ next: "paused", error: codex });
    // Neither was left out: both were waiting when the run stopped.
    expect((await events()).slice(-2).sort()).toEqual(["astra cancelled", "gemini cancelled"]);
  });

  it("stops for what stopped another finder", async () => {
    const { begin, hold, waiting, settled } = await finders();
    const opus = begin("opus"); const astra = begin("astra"); begin("gemini");
    const held = hold("gemini", limit("google", 5)); await waiting(2);
    const broken = new Error("three calls in a row failed");
    opus.fail(broken); astra.end();
    expect(await settled(held)).toEqual({ next: "paused", error: broken });
  });

  it("holds a needed finder while only an optional one is at work", async () => {
    const { clock, begin, hold, waiting, settled } = await finders({ finished: ["opus"] });
    begin("astra"); begin("gemini");
    const held = hold("astra", limit("openai", 3)); await waiting(2);
    clock.advance(3 * HOUR + 60_000);
    expect(await settled(held)).toEqual({ next: "went_on" });
  });

  it("goes on within the hour when its limit reset early", async () => {
    // Codex named 02:52 and reset before midnight.
    let room = false; const asked: string[] = [];
    const { clock, begin, hold, waiting, events, settled } = await finders({ hasRoom: async (id) => { asked.push(id); return room; } });
    begin("opus"); begin("astra"); begin("gemini");
    const held = hold("astra", limit("openai", 5)); await waiting(2);
    clock.advance(HOUR); await vi.waitFor(() => { expect(asked).toEqual(["astra"]); }); await waiting(2);
    expect(held.outcome).toBeUndefined();
    room = true; clock.advance(HOUR);
    expect(await settled(held)).toEqual({ next: "went_on" });
    expect((await events()).at(-1)).toBe("astra went_on");
    expect(clock.pending).toEqual([]);
  });

  it("holds a call made meanwhile until the reset its limit gave, not one as far from now", async () => {
    const { clock, begin, hold, waiting, settled, waits } = await finders();
    begin("opus"); begin("astra"); begin("gemini");
    const first = hold("gemini", limit("google", 4)); await waiting(2);
    clock.advance(30 * 60_000);
    const known = waits.limitOf("gemini"); if (known === undefined) throw new Error("LIMIT_ABSENT");
    const second = hold("gemini", known); await waiting(3);
    clock.advance(3.5 * HOUR + 60_000);
    expect([await settled(first), await settled(second)]).toEqual([{ next: "went_on" }, { next: "went_on" }]);
  });

  it("counts a finder that has not begun as at work, one that finished before a resume as done, and none past what starts together", async () => {
    const early = await finders(); early.begin("gemini");
    const held = early.hold("gemini", limit("google", 4)); await early.waiting(2);
    expect(held.outcome).toBeUndefined();
    const resumed = await finders({ finished: ["opus", "astra"] }); resumed.begin("gemini");
    expect(await resumed.settled(resumed.hold("gemini", limit("google", 4)))).toEqual({ next: "alone" });
    const many = await finders({ ids: ["opus", "astra", "gemini", "sol", "luna"] }); many.begin("gemini");
    expect(await many.settled(many.hold("gemini", limit("google", 4)))).toEqual({ next: "alone" });
  });

  it("does not wait with no reset given, and ends its wait when the run is cancelled", async () => {
    const { begin, hold, waiting, events, settled } = await finders();
    begin("opus"); begin("astra"); begin("gemini");
    expect(await settled(hold("gemini", new ProviderUsageLimitError("credit is out", 1)))).toEqual({ next: "alone" });
    const cancel = new AbortController(); const held = hold("astra", limit("openai", 5), cancel.signal); await waiting(2);
    cancel.abort();
    expect(await settled(held)).toEqual({ next: "cancelled" });
    expect((await events()).at(-1)).toBe("astra cancelled");
  });
});

describe("the computer's clock", () => {
  it("waits for a reset further off than one timer holds, until it is cancelled", async () => {
    // Observed (December 26, 2026): a wait of more than 2^31-1 ms, about 24.8 days, ended after 1 ms, and the call was sent again at once.
    const cancelled = new AbortController(); let ended: string | undefined;
    const wait = SYSTEM_WAIT_CLOCK.sleep(40 * 24 * HOUR, cancelled.signal).then(() => { ended = "slept"; }, () => { ended = "cancelled"; });
    await SYSTEM_WAIT_CLOCK.sleep(50, new AbortController().signal);
    expect(ended).toBeUndefined();
    cancelled.abort(); await wait;
    expect(ended).toBe("cancelled");
  });
});
