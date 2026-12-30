import type { BudgetReservation, InvocationBudget } from "./runtime.js";
import type { TransportUsage } from "./transport-contract.js";

export interface TokenReservation {
  readonly id: string;
  readonly activityId: string;
  readonly estimatedTokens: number;
  /** Identifies a retry of admission before its batch item could be persisted. */
  readonly reservationKey?: string;
  readonly usage: TransportUsage | null;
  /** Released: the attempt provably consumed nothing (the rule says why), so it is charged zero. */
  readonly settlement?: { readonly kind: "released"; readonly rule: string };
}
export interface TokenBudgetState {
  readonly schemaVersion: 1;
  readonly maximumTokens: number;
  readonly reservations: readonly TokenReservation[];
}
/** Save must atomically commit before resolving. One budget owns a run's backend. */
export interface TokenBudgetBackend {
  load(): Promise<unknown>;
  save(state: TokenBudgetState): Promise<void>;
}

/** Unknown usage stays charged at its admission estimate, including interrupted attempts. Only an
 * attempt that provably consumed nothing (a released reservation) is charged zero. */
export class DurableTokenBudget implements InvocationBudget {
  private state: TokenBudgetState | undefined;
  private writes: Promise<unknown> = Promise.resolve();

  constructor(private readonly maximumTokens: number, private readonly backend: TokenBudgetBackend) {
    positiveInteger(maximumTokens, "INVALID_TOKEN_BUDGET");
  }

  reserve(activityId: string, estimatedTokens: number, reservationKey?: string): Promise<BudgetReservation> {
    return this.serial(async () => {
      if (activityId.trim() === "") throw new Error("INVALID_ACTIVITY_ID");
      positiveInteger(estimatedTokens, "INVALID_TOKEN_RESERVATION");
      if (reservationKey !== undefined && (typeof reservationKey !== "string" || !reservationKey.trim())) throw new Error("INVALID_TOKEN_RESERVATION_KEY");
      const state = await this.load();
      const existing = reservationKey === undefined ? undefined : state.reservations.find((item) =>
        item.activityId === activityId && item.reservationKey === reservationKey && item.usage === null && item.settlement === undefined);
      if (existing?.estimatedTokens === estimatedTokens) return { allowed: true, reservationId: existing.id };
      const charged = state.reservations.reduce((sum, item) => item === existing ? sum : sum + charge(item), 0);
      if (estimatedTokens > this.maximumTokens - charged) return { allowed: false, reason: "Run token budget exhausted" };
      const reservationId = existing?.id ?? `reservation-${state.reservations.length + 1}`;
      const reservations = existing === undefined
        ? [...state.reservations, { id: reservationId, activityId, estimatedTokens, usage: null, ...(reservationKey === undefined ? {} : { reservationKey }) }]
        : state.reservations.map((item) => item === existing ? { ...item, estimatedTokens } : item);
      await this.commit({ ...state, reservations });
      return { allowed: true, reservationId };
    });
  }

  recordActual(activityId: string, usage: TransportUsage, reservationId?: string): Promise<void> {
    return this.serial(async () => {
      validateUsage(usage);
      const state = await this.load();
      const reservation = state.reservations.find(({ id }) => id === reservationId);
      if (reservation === undefined || reservation.activityId !== activityId) throw new Error("UNKNOWN_TOKEN_RESERVATION");
      if (reservation.settlement !== undefined) throw new Error("TOKEN_RESERVATION_RELEASED");
      if (reservation.usage !== null) {
        if (JSON.stringify(reservation.usage) !== JSON.stringify(usage)) throw new Error("TOKEN_USAGE_ALREADY_RECORDED");
        return;
      }
      await this.commit({ ...state, reservations: state.reservations.map((item) => item.id === reservationId ? { ...item, usage: { ...usage } } : item) });
    });
  }

  /** Charge zero for an attempt that provably consumed nothing; idempotent for the same rule. */
  release(activityId: string, reservationId: string, rule: string): Promise<void> {
    return this.serial(async () => {
      if (rule.trim() === "") throw new Error("INVALID_TOKEN_RELEASE_RULE");
      const state = await this.load();
      const reservation = state.reservations.find(({ id }) => id === reservationId);
      if (reservation === undefined || reservation.activityId !== activityId) throw new Error("UNKNOWN_TOKEN_RESERVATION");
      if (reservation.usage !== null) throw new Error("TOKEN_USAGE_ALREADY_RECORDED");
      if (reservation.settlement !== undefined) {
        if (reservation.settlement.rule !== rule) throw new Error("TOKEN_RESERVATION_RELEASED");
        return;
      }
      await this.commit({ ...state, reservations: state.reservations.map((item) => item.id === reservationId ? { ...item, settlement: { kind: "released" as const, rule } } : item) });
    });
  }

  snapshot(): Promise<TokenBudgetState> { return this.serial(async () => structuredClone(await this.load())); }

  private async load(): Promise<TokenBudgetState> {
    if (this.state !== undefined) return this.state;
    const stored = await this.backend.load();
    if (stored === null) return { schemaVersion: 1, maximumTokens: this.maximumTokens, reservations: [] };
    validateState(stored, this.maximumTokens);
    // A run resumed with a raised limit keeps every charge so far and admits up to the new limit.
    this.state = { ...structuredClone(stored), maximumTokens: this.maximumTokens };
    return this.state;
  }

  private async commit(state: TokenBudgetState): Promise<void> {
    await this.backend.save(structuredClone(state));
    this.state = state;
  }

  private serial<T>(operation: () => Promise<T>): Promise<T> {
    const pending = this.writes.then(operation);
    this.writes = pending.catch(() => undefined);
    return pending;
  }
}

function charge(reservation: TokenReservation): number {
  if (reservation.settlement?.kind === "released") return 0;
  const usage = reservation.usage;
  // Cache counts are subdivisions of input tokens, not additional usage.
  if (usage === null || usage.inputTokens === null || usage.outputTokens === null) {
    return Math.max(reservation.estimatedTokens, (usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0));
  }
  return usage.inputTokens + usage.outputTokens;
}
function positiveInteger(value: number, message: string): void {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(message);
}
function validateUsage(value: TransportUsage): void {
  if (typeof value !== "object" || value === null) throw new Error("INVALID_TOKEN_USAGE");
  for (const key of ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"] as const) {
    if (value[key] !== null && (!Number.isSafeInteger(value[key]) || (value[key] as number) < 0)) throw new Error("INVALID_TOKEN_USAGE");
  }
}
function validateState(value: unknown, maximumTokens: number): asserts value is TokenBudgetState {
  if (typeof value !== "object" || value === null) throw new Error("INVALID_TOKEN_BUDGET_STATE");
  const state = value as TokenBudgetState;
  // The limit may have been raised since (a budget-paused run resumed with more); it is never lowered.
  if (state.schemaVersion !== 1 || !Number.isSafeInteger(state.maximumTokens) || state.maximumTokens > maximumTokens || !Array.isArray(state.reservations)) throw new Error("INVALID_TOKEN_BUDGET_STATE");
  for (const [index, item] of state.reservations.entries()) {
    if (typeof item !== "object" || item === null || item.id !== `reservation-${index + 1}` || typeof item.activityId !== "string" || item.activityId.trim() === "") throw new Error("INVALID_TOKEN_BUDGET_STATE");
    positiveInteger(item.estimatedTokens, "INVALID_TOKEN_BUDGET_STATE");
    if (item.reservationKey !== undefined && (typeof item.reservationKey !== "string" || !item.reservationKey.trim())) throw new Error("INVALID_TOKEN_BUDGET_STATE");
    if (item.usage !== null) validateUsage(item.usage);
    if (item.settlement !== undefined && (typeof item.settlement !== "object" || item.settlement === null || item.settlement.kind !== "released" || typeof item.settlement.rule !== "string" || item.settlement.rule.trim() === "" || item.usage !== null)) throw new Error("INVALID_TOKEN_BUDGET_STATE");
  }
}
