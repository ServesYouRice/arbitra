import { DEFAULT_CONCURRENCY_LIMIT } from "@arbitra/core/runner/workflow-runner.js";
import type { ProviderUsageLimitError } from "@arbitra/providers/runtime.js";
import { AFTER_RESET_MS } from "@arbitra/schemas/provider-execution.js";
import { LimitWaits, type WaitClock } from "./limit-waits.js";
import { resetOf } from "./optional-steps.js";
import type { RunStore } from "./run-store.js";

/** How often a finder that waits for its reset looks whether its limit has room early. */
export const FINDER_LOOK_MS = 60 * 60_000;

/**
 * What a call that met its finder's usage limit does next: it is sent again (`went_on`); or no other finder was at work
 * any more, and the finder pauses with the run for `error`, or is `alone`, and its caller decides; or the run was cancelled.
 */
export type HoldOutcome = { readonly next: "went_on" | "alone" | "cancelled" } | { readonly next: "paused"; readonly error: unknown };

export interface FinderWaitsOptions {
  readonly store: RunStore;
  readonly clock: WaitClock;
  /** The run's finders, in order. */
  readonly finders: readonly string[];
  /** Whether the run cannot go on without a finder: its limit then pauses the run once the others are done. */
  readonly needed: (finder: string) => boolean;
  /** Whether a finder's limit has room before its reset; asked once an hour. Always false for a vendor that cannot be asked. */
  readonly hasRoom: (finder: string) => Promise<boolean>;
}

interface Finder {
  ended: boolean; failed?: { readonly error: unknown };
  /** Its calls that wait, the limit they met and when it resets, and what they do once no other finder is at work. */
  held: number; limit?: { readonly error: ProviderUsageLimitError; readonly resetsAt: number | null }; alone?: HoldOutcome;
  readonly released: AbortController; room: AbortController; looking?: AbortController;
}

/**
 * Finders whose model is out of its allowance, while the other finders still find. Their calls wait for the reset, however
 * far it is, for as long as another finder is at work: that costs the run no time. Once none is, waiting would hold the
 * run, and the owner's rule (November 2026, optional-steps.ts) decides: a needed finder pauses the run, which the run
 * helper resumes; an optional one is left out when the others have finished, and pauses with the run when they have not,
 * so that a resume asks it again.
 *
 * Observed live (an audit of arbitra itself, December 25, 2026): Gemini's limit, due to reset in under five hours, left it out
 * for good with 13 of 124 units answered, while Astra needed several five-hour windows; and Astra, limited at the
 * start of a pass, was not asked again when Codex's limit reset early minutes later, until Opus had finished.
 */
export class FinderWaits {
  readonly #finders = new Map<string, Finder>();
  readonly #waits: LimitWaits;
  #expected: ReadonlySet<string> | undefined;

  constructor(private readonly options: FinderWaitsOptions) { this.#waits = new LimitWaits(options.store, options.clock); }

  /** Runs one finder's discovery, which is at work until it ends or a call of it is held. */
  async run<T>(finder: string, work: () => Promise<T>): Promise<T> {
    const state = this.#of(finder);
    try { return await work(); }
    catch (error) { state.failed = { error }; throw error; }
    finally { state.ended = true; this.#release(); }
  }

  /** The usage limit a finder's calls wait for, or were released from, now: a call made meanwhile is held with them, unsent. */
  limitOf(finder: string): ProviderUsageLimitError | undefined { return this.#finders.get(finder)?.limit?.error; }

  /** Holds a call of `finder` that met `error` until the limit resets or has room early, or until no other finder is at work. */
  async hold(finder: string, error: ProviderUsageLimitError, signal: AbortSignal): Promise<HoldOutcome> {
    const { clock } = this.options;
    const state = this.#of(finder);
    // A call held unsent waits for the reset its finder's limit gave when it was met, not one as far from now.
    if (state.limit?.error !== error) { const resets = resetOf(error, clock.now()); state.limit = { error, resetsAt: resets === null ? null : Date.parse(resets) }; }
    const { resetsAt } = state.limit;
    // With no reset given there is nothing to wait for; the caller decides at once, as it did before.
    if (resetsAt === null) return state.alone ?? { next: "alone" };
    state.held += 1;
    this.#expected ??= await this.#unfinished();
    try {
      this.#release();
      if (state.alone !== undefined) return state.alone;
      const until = resetsAt + AFTER_RESET_MS;
      if (state.looking === undefined) { state.looking = new AbortController(); void this.#look(finder, state, state.looking.signal, until); }
      const { outcome } = await this.#waits.wait(finder, { resetsAt, until, detail: error.message }, { cancelled: signal, leftOut: state.released.signal, room: state.room.signal,
        // A finder that pauses with the run was waiting when the run stopped; only one that goes is left out.
        ended: () => state.alone?.next === "alone" && !this.options.needed(finder) ? "left_out" : "cancelled" });
      if (signal.aborted) return { next: "cancelled" };
      return outcome === "went_on" ? { next: "went_on" } : state.alone ?? { next: "alone" };
    } finally {
      state.held -= 1;
      if (state.held === 0) {
        state.looking?.abort(); delete state.looking;
        if (state.alone === undefined) { delete state.limit; state.room = new AbortController(); }
      }
    }
  }

  #of(finder: string): Finder {
    let state = this.#finders.get(finder);
    if (state === undefined) { state = { ended: false, held: 0, released: new AbortController(), room: new AbortController() }; this.#finders.set(finder, state); }
    return state;
  }

  /** Lets every held call go once no finder is at work; what each does then is settled here, before any of them acts. */
  #release(): void {
    if (this.#expected === undefined) return;
    const atWork = [...new Set([...this.#expected, ...this.#finders.keys()])].some((id) => { const state = this.#finders.get(id); return state === undefined || !state.ended && state.held === 0; });
    if (atWork) return;
    const held = [...this.#finders].filter(([, state]) => !state.ended && state.alone === undefined);
    for (const [id, state] of held) {
      // The run stops for another finder: this one stops for the same reason, so the run is resumed when that one can go on.
      const other = [...this.#finders].find(([name, { ended, failed }]) => name !== id && (ended ? failed !== undefined : this.options.needed(name)))?.[1];
      state.alone = other === undefined || this.options.needed(id) ? { next: "alone" } : { next: "paused", error: other.failed?.error ?? other.limit?.error };
    }
    for (const [, state] of held) state.released.abort();
  }

  /** The finders this pass still has to run: all of them start together, so one that has not begun yet is at work. */
  async #unfinished(): Promise<ReadonlySet<string>> {
    // More finders than the runner starts together: a later one starts only once these have ended, so none waits for it.
    if (this.options.finders.length > DEFAULT_CONCURRENCY_LIMIT) return new Set();
    const kinds = new Set((await this.options.store.listArtifacts()).map(({ kind }) => kind));
    return new Set(this.options.finders.filter((id) => this.#finders.has(id) || !kinds.has(`findings-${id}`)));
  }

  async #look(finder: string, state: Finder, stopped: AbortSignal, until: number): Promise<void> {
    const { clock } = this.options;
    while (until - clock.now() > FINDER_LOOK_MS) {
      try { await clock.sleep(FINDER_LOOK_MS, stopped); } catch { return; }
      const room = await this.options.hasRoom(finder).catch(() => false);
      if (stopped.aborted) return;
      if (room) { state.room.abort(); return; }
    }
  }
}
