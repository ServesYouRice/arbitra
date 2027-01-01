import { requestCapacityError } from "@arbitra/providers/model-pool.js";
import { callCostUsd, priceOf, PRICES_AS_OF, type TokenPrice } from "@arbitra/providers/pricing.js";
import { ProviderBudgetSuspendedError, ProviderUsageLimitError } from "@arbitra/providers/runtime.js";
import type { TransportUsage } from "@arbitra/providers/transport-contract.js";
import type { ModelRouteReason } from "@arbitra/core/runner/events.js";
import type { RunConfig } from "@arbitra/schemas/config.js";
import { DEFAULT_FALLBACK_WAIT_MS, type ProviderExecution } from "@arbitra/schemas/provider-execution.js";
import { committedUsd } from "./dollar-limit.js";
import type { RunStore } from "./run-store.js";

/** The artifact that holds a run's spend by profile and the switches its profiles made. */
export const MODEL_ROUTES_KIND = "model-routes";

/** One switch, as the run records it and as its `model_route_switched` event says it. */
export interface RouteSwitch {
  readonly at: string; readonly from: string; readonly to: string | null; readonly reason: ModelRouteReason;
  readonly spentUsd: number | null; readonly resetsAt?: string; readonly effort?: string; readonly detail?: string;
}

/** What a call refused because its account ran out does next (ModelRoutes.exhausted): go to `route`, wait in place, or neither. */
export type AfterLimit = { readonly route: string } | "wait" | null;

/** Why a profile is out, and until when (ISO-8601; null for the rest of the run, or until its cap is raised). */
interface Out { readonly capUsd?: number; readonly reason: Exclude<ModelRouteReason, "reset">; readonly until: string | null }

export interface ModelRouteState {
  readonly schemaVersion: 1;
  /** The date of the price table the dollars were counted by (packages/providers/src/pricing.ts). */
  readonly pricesAsOf: string;
  /** Dollars each priced API profile has spent in this run, from its calls' reported usage. */
  readonly spentUsd: Readonly<Record<string, number>>;
  /** Tries of a priced profile's calls that failed or gave no usage, so their cost is not in `spentUsd`. */
  readonly unpricedCalls: Readonly<Record<string, number>>;
  /**
   * Dollars held for calls sent and not answered yet: the most each could cost, by its request's size and its output
   * ceiling. Absent from runs recorded before holds; a hold left when a run stopped is read as `uncertainUsd`.
   */
  readonly reservedUsd?: Readonly<Record<string, number>>;
  /**
   * Dollars that may have been charged and are not known: tries that gave no usage, failed after they were sent, or
   * were in flight when the run stopped, each at the most it could cost. A dollar limit counts them as spent.
   */
  readonly uncertainUsd?: Readonly<Record<string, number>>;
  readonly out: Readonly<Record<string, Out>>;
  readonly switches: readonly RouteSwitch[];
}

const EMPTY: ModelRouteState = Object.freeze({ schemaVersion: 1, pricesAsOf: PRICES_AS_OF, spentUsd: {}, unpricedCalls: {}, reservedUsd: {}, uncertainUsd: {}, out: {}, switches: [] });

/** A call's size before it is sent: its input as estimated from its bytes, and its output ceiling. */
export interface CallEstimate { readonly inputTokens: number; readonly outputTokens: number; readonly requestedProfile?: string; readonly needsTools?: boolean }

/** The requested profile already has its stage's ceiling. Only a fallback can lower it further. */
export function routeCeiling(asked: boolean, maximum: number, profileLimit: number | null | undefined): number {
  return asked ? maximum : Math.min(maximum, profileLimit ?? maximum);
}
/** Where a call goes, and the dollars held for it there (0 when that profile has no dollar limit). */
export interface Admission { readonly route: string; readonly heldUsd: number }

/**
 * Which profile a call of a model profile goes to, from what the run has recorded: a profile whose account ran out
 * hands the rest of its work to its fallback (`workflow.modelExecution.fallbacks`), the calls left of a stage already
 * running included, and the run goes on rather than pause. Each switch is recorded in the run (the `model-routes`
 * artifact) and as a `model_route_switched` event, so a resume goes on where the run was. A call is identified by the
 * profile its stage asked for, not by the one that answered it, so a recorded answer matches on resume and in a replay
 * whichever route made it.
 *
 * Observed live (memoria, November 10–11, 2026): Opus through the owner's API key spent nearly its $200 of credit
 * before the plan, and the plan could only run on Opus through Claude Code by a resume made by hand.
 *
 * A dollar limit is kept before a call is sent: a profile with one takes a call only while what it has spent, what may
 * have been charged and what its calls in flight hold, with the most this call could cost, stay within it. The most a
 * call could cost is arbitra's estimate from its request's size and its output ceiling, by the price table's date, not
 * the provider's bill. Observed in review (December 12, 2026): checked only after each reply, eight calls side by side
 * recorded $4.80 against $1.50.
 *
 * Each try of a call is held and settled by itself: a call sent again is paid for again. Found by reading the code
 * (December 21, 2026): a call's tries shared one hold, settled on its last answer, so a try that broke off and was sent
 * again was billed and not counted.
 */
export class ModelRoutes {
  #state: ModelRouteState | undefined;
  #queue: Promise<unknown> = Promise.resolve();
  readonly #wait: number;
  readonly #live = new Map<string, number>();
  readonly #waiters = new Map<string, Set<() => void>>();

  constructor(private readonly store: RunStore, private readonly config: RunConfig, private readonly execution: ProviderExecution, private readonly now: () => number = Date.now) {
    this.#wait = execution.fallbackWaitMs ?? DEFAULT_FALLBACK_WAIT_MS;
    for (const id of Object.keys(execution.maximumCostUsd ?? {})) if (this.#price(id) === null) throw new Error(`MODEL_COST_CAP_UNPRICED:${id}: no price is known for ${this.config.models[id]?.modelId ?? id}, so its dollar cap could not be kept; add it to packages/providers/src/pricing.ts or remove the cap`);
  }

  /** The profile a call of `requested` goes to now. Throws, so the run pauses, when every profile it could go to is out. */
  route(requested: string, effort?: string, request?: CallEstimate): Promise<string> { return this.#serial(() => this.#route(requested, effort, request)); }

  /**
   * The profile a call of `requested` goes to now, with what is held for it there: a profile with a dollar limit takes
   * it only if the most it could cost fits beside what the profile has spent, may have been charged and holds, and else
   * hands it to its fallback. Settle the hold with `charge` or `release`.
   */
  async admit(requested: string, effort: string | undefined, call: CallEstimate, signal?: AbortSignal): Promise<Admission> {
    const estimate = { requestedProfile: requested, ...call };
    for (;;) {
      const decision = await this.#serial(async () => {
        await this.#load();
        if (signal?.aborted) throw new Error("MODEL_ACTIVITY_CANCELLED");
        if (this.#onlyLiveHolds(requested, this.#bound(requested, estimate))) {
          // Register before releasing the queue, but never hold it while waiting for settlement.
          return { wait: this.#changed(requested, signal) };
        }
        const route = await this.#reachable(requested, new Set(), effort, estimate, true);
        if (route === null) throw this.#paused(requested);
        return { route, heldUsd: await this.#hold(route, estimate) };
      });
      if ("route" in decision && decision.route !== undefined) return decision;
      await decision.wait;
    }
  }

  #onlyLiveHolds(profile: string, call = 0): boolean {
    const cap = this.execution.maximumCostUsd?.[profile];
    const state = this.#state ?? EMPTY;
    const out = state.out[profile];
    if (cap === undefined || this.execution.fallbacks?.[profile] !== undefined || (out && out.reason !== "cost_cap")) return false;
    const live = Math.min(this.#live.get(profile) ?? 0, state.reservedUsd?.[profile] ?? 0);
    if (live <= 0 || !this.#capReached(profile, call)) return false;
    const fixed = committedUsd(state, profile) - live;
    return call > 0 ? fixed + call <= cap + 1e-9 : fixed < cap;
  }

  #changed(profile: string, signal?: AbortSignal): Promise<void> {
    const waiters = this.#waiters.get(profile) ?? new Set<() => void>();
    this.#waiters.set(profile, waiters);
    return new Promise(resolve => {
      const wake = () => {
        signal?.removeEventListener("abort", wake);
        waiters.delete(wake);
        if (waiters.size === 0) this.#waiters.delete(profile);
        resolve();
      };
      waiters.add(wake);
      signal?.addEventListener("abort", wake, { once: true });
    });
  }

  #settling<T>(profile: string, heldUsd: number, work: () => Promise<T>): Promise<T> {
    return this.#serial(async () => {
      try { return await work(); }
      finally {
        // Even a failed publication leaves no live caller to settle this hold again.
        const left = (this.#live.get(profile) ?? 0) - heldUsd;
        if (left > 1e-9) this.#live.set(profile, left);
        else this.#live.delete(profile);
        for (const wake of this.#waiters.get(profile) ?? []) wake();
      }
    });
  }

  /** Holds what another try of a call could cost on `profile`, once its failed try is settled; null when its dollar limit has no room for one. */
  readmit(profile: string, estimate: CallEstimate): Promise<number | null> {
    return this.#serial(async () => { await this.#load(); return this.#capReached(profile, this.#bound(profile, estimate)) ? null : await this.#hold(profile, estimate); });
  }

  /** Lets go of what was held for a call that provably used nothing (refused before it was answered). */
  release(profile: string, heldUsd: number): Promise<void> {
    if (heldUsd <= 0) return Promise.resolve();
    return this.#settling(profile, heldUsd, async () => { const state = await this.#load(); await this.#save({ ...state, reservedUsd: add(state.reservedUsd, profile, -heldUsd) }, state); });
  }

  /**
   * A call on `profile` was refused because its account ran out. Returns what the call does next: it is sent to another
   * profile (`route`); it waits in place for a subscription's limit that resets within `fallbackWaitMs` (`wait`), when
   * `waits` says the call may still wait (ModelActivities); or neither (null), and the run pauses: no fallback is left. A
   * subscription's near limit the call may not wait for again is switched from as a later one is.
   */
  exhausted(profile: string, error: ProviderUsageLimitError, effort?: string, waits = true, request?: CallEstimate): Promise<AfterLimit> {
    return this.#serial(async (): Promise<AfterLimit> => {
      const state = await this.#load();
      // A concurrent local cap decision cannot supersede the provider's own refusal.
      const previous = state.out[profile];
      if (previous !== undefined && previous.reason !== "cost_cap") { try { return { route: await this.#route(profile, effort, request) }; } catch { return null; } }
      const subscription = this.#subscription(profile);
      if (waits && subscription && error.retryAfterMs !== null && error.retryAfterMs <= this.#wait) return "wait";
      const next = this.execution.fallbacks?.[profile];
      const resetsAt = subscription && error.retryAfterMs !== null ? new Date(this.now() + error.retryAfterMs).toISOString() : null;
      const reason = subscription ? "usage_limit" : "credit_out";
      const target = next === undefined ? null : await this.#reachable(next, new Set([profile]), undefined, request);
      if (target === null && previous === undefined) return null;
      await this.#switch(profile, target, { reason, until: resetsAt }, effort, error.message);
      return target === null ? null : { route: target };
    });
  }

  /**
   * Whether the run waits for a usage limit a call of `profile` met rather than go on without it: a subscription's
   * limit, the profile's own or that of a fallback it went to, that resets within `fallbackWaitMs`. A call waits for
   * such a limit in place (ModelActivities), so a stage meets one only from a call that could not wait for it. An
   * optional step asks this before it goes on without its model (optional-steps.ts).
   */
  waits(profile: string, error: ProviderUsageLimitError): boolean {
    if (error.retryAfterMs === null || error.retryAfterMs > this.#wait) return false;
    for (let id: string | undefined = profile, seen = new Set<string>(); id !== undefined && !seen.has(id); id = this.execution.fallbacks?.[id]) {
      seen.add(id);
      if (this.#subscription(id)) return true;
    }
    return false;
  }

  /**
   * Counts what one try sent to `profile` cost, when it is a priced API profile, and lets go of what was held for it;
   * returns the dollars, or null. A try that gave no usage, or failed after it was sent, counts what was held for it as
   * possibly charged.
   */
  charge(profile: string, usage: TransportUsage | null, effort?: string, heldUsd = 0): Promise<number | null> {
    const prices = this.#price(profile);
    if (prices === null) return Promise.resolve(null);
    return this.#settling(profile, heldUsd, async () => {
      const state = await this.#load();
      const cost = callCostUsd(usage, prices);
      const spentUsd = { ...state.spentUsd, [profile]: (state.spentUsd[profile] ?? 0) + (cost ?? 0) };
      const unpricedCalls = cost === null ? { ...state.unpricedCalls, [profile]: (state.unpricedCalls[profile] ?? 0) + 1 } : state.unpricedCalls;
      const reservedUsd = heldUsd > 0 ? add(state.reservedUsd, profile, -heldUsd) : state.reservedUsd ?? {};
      const uncertainUsd = cost === null && heldUsd > 0 ? add(state.uncertainUsd, profile, heldUsd) : state.uncertainUsd ?? {};
      const charged = { ...state, spentUsd, unpricedCalls, reservedUsd, uncertainUsd };
      // A failed write cannot undo a charge. Until settlement is durable, count at
      // least the original hold, with only the difference classified as uncertain.
      await this.#save(charged, cost !== null && cost < heldUsd
        ? { ...charged, uncertainUsd: add(uncertainUsd, profile, heldUsd - cost) }
        : charged);
      // The cap is met by this call: the next ones go to the fallback, or the run pauses at the next call.
      if (state.out[profile] === undefined && this.#capReached(profile) && !this.#onlyLiveHolds(profile)) await this.#capOut(profile, effort);
      return cost;
    });
  }

  /** What the run has recorded: its spend and its switches. */
  async state(): Promise<ModelRouteState> { return this.#serial(() => this.#load()); }

  /** Holds what a call could cost on a profile with a dollar limit; 0 on one without. */
  async #hold(profile: string, estimate: CallEstimate): Promise<number> {
    const heldUsd = this.execution.maximumCostUsd?.[profile] === undefined ? 0 : this.#bound(profile, estimate);
    if (heldUsd > 0) {
      const state = await this.#load();
      // A rejected admission never hands the caller a hold it could release.
      await this.#save({ ...state, reservedUsd: add(state.reservedUsd, profile, heldUsd) }, state);
      this.#live.set(profile, (this.#live.get(profile) ?? 0) + heldUsd);
    }
    return heldUsd;
  }

  async #route(requested: string, effort?: string, request?: CallEstimate): Promise<string> {
    await this.#load();
    if (this.#onlyLiveHolds(requested)) return requested;
    const target = await this.#reachable(requested, new Set(), effort, request);
    if (target !== null) return target;
    throw this.#paused(requested);
  }

  /**
   * The first profile from `id` along its fallbacks that is not out, or null. A profile back in reach (its limit has
   * reset, or a resume raised its cap) is taken again, and that is recorded. A profile met at its cap is put out here.
   */
  async #reachable(id: string, seen: Set<string>, effort?: string, request?: CallEstimate, admission = false): Promise<string | null> {
    let current = id;
    for (;;) {
      if (seen.has(current)) return null;
      seen.add(current);
      // Preliminary routing and usage-limit switches check suitability too,
      // but only admission tests the estimated dollar hold.
      const profile = this.config.models[current];
      if (request !== undefined && current !== request.requestedProfile && profile !== undefined) {
        const ceiling = routeCeiling(false, request.outputTokens, profile.limits.maxOutputTokens);
        if (requestCapacityError(profile, request.inputTokens + ceiling, request.needsTools === true) !== null) {
          const next = this.execution.fallbacks?.[current];
          if (next === undefined) return null;
          current = next;
          continue;
        }
      }
      const call = admission && request !== undefined ? this.#bound(current, request) : 0;
      const now = (await this.#load()).out[current];
      // A nested search has already visited its target. Return it directly
      // rather than walking the same chain again after recording the switch.
      if (now === undefined) return this.#capReached(current, call) ? this.#capOut(current, effort, request, seen, admission) : current;
      const back = now.reason === "usage_limit" && now.until !== null && this.now() >= Date.parse(now.until) || now.reason === "cost_cap" && !this.#capReached(current, call);
      if (back) {
        // A preliminary route check cannot tell whether the next request fits.
        if (now.reason === "cost_cap" && !admission) return current;
        const cap = this.execution.maximumCostUsd?.[current];
        const raised = now.capUsd !== undefined && cap !== undefined && cap > now.capUsd;
        await this.#back(current, now.reason === "usage_limit" ? "its usage limit has reset"
          : raised ? "its dollar cap was raised" : "the call fits the remaining dollar allowance", effort);
        return current;
      }
      const next = this.execution.fallbacks?.[current];
      if (next === undefined) return null;
      current = next;
    }
  }

  /** The profile has met its cap: its work goes to its fallback, or nowhere and the run pauses at its next call. */
  async #capOut(profile: string, effort?: string, request?: CallEstimate, seen = new Set([profile]), admission = false): Promise<string | null> {
    const next = this.execution.fallbacks?.[profile];
    const target = next === undefined ? null : await this.#reachable(next, seen, effort, request, admission);
    const capUsd = this.execution.maximumCostUsd?.[profile] ?? 0;
    await this.#switch(profile, target, { reason: "cost_cap", until: null, capUsd }, effort, `$${capUsd.toFixed(2)} cap`);
    return target;
  }

  async #switch(from: string, to: string | null, out: Out, effort: string | undefined, detail: string): Promise<void> {
    const state = await this.#load();
    const entry: RouteSwitch = { at: new Date(this.now()).toISOString(), from, to, reason: out.reason, spentUsd: this.#spent(state, from), ...(out.until === null ? {} : { resetsAt: out.until }),
      ...(effort === undefined ? {} : { effort }), detail: detail.slice(0, 300) };
    await this.#save({ ...state, out: { ...state.out, [from]: out }, switches: [...state.switches, entry] });
    await this.store.appendEvent({ t: "model_route_switched", runId: this.store.runId, ...entry }, "expensive");
  }

  async #back(profile: string, detail: string, effort?: string): Promise<void> {
    const state = await this.#load();
    const out = Object.fromEntries(Object.entries(state.out).filter(([id]) => id !== profile));
    const from = [...state.switches].reverse().find((entry) => entry.from === profile)?.to ?? profile;
    const entry: RouteSwitch = { at: new Date(this.now()).toISOString(), from, to: profile, reason: "reset", spentUsd: this.#spent(state, profile), ...(effort === undefined ? {} : { effort }), detail };
    await this.#save({ ...state, out, switches: [...state.switches, entry] });
    await this.store.appendEvent({ t: "model_route_switched", runId: this.store.runId, ...entry }, "expensive");
  }

  #paused(requested: string): Error {
    const state = this.#state ?? EMPTY;
    const chain: string[] = [];
    for (let id: string | undefined = requested; id !== undefined && !chain.includes(id); id = this.execution.fallbacks?.[id]) chain.push(id);
    // Paused as rate limited, with the soonest reset in the words a wake-up reads ("until <ISO time>").
    const resets = chain.flatMap((id) => { const out = state.out[id]; const until = out?.reason === "usage_limit" ? out.until : null; return until === undefined || until === null ? [] : [until]; }).sort();
    const until = resets[0];
    const capped = chain.find((id) => state.out[id]?.reason === "cost_cap");
    if (capped !== undefined && until === undefined) {
      const spentUsd = state.spentUsd[capped] ?? 0;
      const uncertainUsd = state.uncertainUsd?.[capped] ?? 0;
      const heldUsd = state.reservedUsd?.[capped] ?? 0;
      const capUsd = this.execution.maximumCostUsd?.[capped] ?? 0;
      const details = uncertainUsd || heldUsd ? ` with $${uncertainUsd.toFixed(2)} uncertain and $${heldUsd.toFixed(2)} held for other attempts` : "";
      const reason = `MODEL_COST_CAP_REACHED:${capped}: ${capped} has spent $${spentUsd.toFixed(2)} of its $${capUsd.toFixed(2)} cap${details}${this.execution.fallbacks?.[capped] !== undefined ? ", and the profiles it falls back to are out too" : " and has no fallback"}. The run pauses with its work kept; resume it with a higher cap, or start it again with a fallback.`;
      return Object.assign(new ProviderBudgetSuspendedError(reason), { spentUsd, uncertainUsd, heldUsd, capUsd });
    }
    const capNote = capped === undefined ? "" : ` ${capped} reached its dollar cap. Raising that cap may allow an earlier resume.`;
    return new ProviderUsageLimitError(`MODEL_ROUTES_EXHAUSTED:${requested}: ${chain.join(", ")} ${chain.length === 1 ? "is" : "are all"} out (${chain.map((id) => `${id}: ${state.out[id]?.reason ?? "unknown"}`).join("; ")})${until === undefined ? "" : `, the first until ${until}`}. The run pauses with its work kept; resume it once one of them can answer again.${capNote}`, 0,
      until === undefined ? null : Math.max(0, Date.parse(until) - this.now()));
  }

  /**
   * Whether `profile` is at its dollar limit: what it has spent, may have been charged and holds is at it, or, for a
   * call that could cost `call` more, would pass it.
   */
  #capReached(profile: string, call = 0): boolean {
    const cap = this.execution.maximumCostUsd?.[profile];
    if (cap === undefined) return false;
    const committed = committedUsd(this.#state ?? EMPTY, profile);
    return call > 0 ? committed + call > cap + 1e-9 : committed >= cap;
  }

  /**
   * The most a call of this size could cost on `profile`, in dollars: its input at the dearest input price (a cache
   * write), the long-prompt price where its input passes that tier, and its whole output ceiling. 0 for an unpriced profile.
   */
  #bound(profile: string, { inputTokens, outputTokens, requestedProfile }: CallEstimate): number {
    const prices = this.#price(profile);
    if (prices === null) return 0;
    const tier = prices.longPrompt !== undefined && inputTokens > prices.longPrompt.aboveInputTokens ? prices.longPrompt : prices;
    const ceiling = routeCeiling(profile === requestedProfile, outputTokens, this.config.models[profile]?.limits.maxOutputTokens);
    return (inputTokens * Math.max(tier.inputUsdPerMillion, tier.cacheWriteUsdPerMillion) + ceiling * tier.outputUsdPerMillion) / 1_000_000;
  }

  #spent(state: ModelRouteState, profile: string): number | null { return this.#price(profile) === null ? null : Math.round((state.spentUsd[profile] ?? 0) * 100) / 100; }

  /** The price of a profile's calls: only a profile on an API endpoint is priced. */
  #price(profile: string): TokenPrice | null {
    if (this.#subscription(profile) || this.#endpoint(profile) === undefined) return null;
    const model = this.config.models[profile];
    return model === undefined ? null : priceOf(model.modelId);
  }

  #endpoint(profile: string) { return this.execution.endpoints.find(({ id }) => id === this.execution.modelEndpoints[profile]); }
  #subscription(profile: string): boolean { const endpoint = this.#endpoint(profile); return endpoint !== undefined && "auth" in endpoint; }

  async #load(): Promise<ModelRouteState> {
    if (this.#state !== undefined) return this.#state;
    const artifact = (await this.store.listArtifacts()).find(({ kind }) => kind === MODEL_ROUTES_KIND);
    const stored = artifact === undefined ? null : JSON.parse((await this.store.readArtifact(artifact.artifactId)).content) as Partial<ModelRouteState>;
    // What calls in flight held when the run last stopped may have been charged: it stays counted, as uncertain.
    let uncertainUsd = stored?.uncertainUsd ?? {};
    for (const [profile, usd] of Object.entries(stored?.reservedUsd ?? {})) if (usd > 0) uncertainUsd = add(uncertainUsd, profile, usd);
    this.#state = stored === null ? EMPTY : { ...EMPTY, ...stored, reservedUsd: {}, uncertainUsd, schemaVersion: 1 };
    return this.#state;
  }

  async #save(next: ModelRouteState, onFailure: ModelRouteState = next): Promise<void> {
    try { await this.store.publish(MODEL_ROUTES_KIND, next); }
    catch (error) { this.#state = onFailure; throw error; }
    this.#state = next;
  }

  #serial<T>(work: () => Promise<T>): Promise<T> {
    const result = this.#queue.then(work);
    this.#queue = result.catch(() => undefined);
    return result;
  }
}

/** `record` with `usd` added to `profile`'s dollars; a sum within rounding of 0 is dropped. */
function add(record: Readonly<Record<string, number>> | undefined, profile: string, usd: number): Readonly<Record<string, number>> {
  const sum = (record?.[profile] ?? 0) + usd;
  const rest = Object.fromEntries(Object.entries(record ?? {}).filter(([id]) => id !== profile));
  return Math.abs(sum) < 1e-9 ? rest : { ...rest, [profile]: sum };
}
