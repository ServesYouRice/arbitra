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
interface CompactBudget {
  readonly schemaVersion: 2;
  readonly maximumTokens: number;
  readonly attempts: number;
  /** Settled charges only. Open estimates are counted separately at admission. */
  readonly charged: number;
  readonly head: string | null;
  readonly reservations: readonly TokenReservation[];
}
type Ledger = TokenBudgetState | CompactBudget;
interface ReceiptStore {
  put(receipt: { previous: string | null; reservation: TokenReservation }): Promise<string>;
  get(reference: string): Promise<unknown>;
}

/** Save must atomically commit before resolving. One budget owns a run's backend. */
export interface TokenBudgetBackend {
  load(): Promise<unknown>;
  /** Backends without immutable receipt storage retain the original full ledger format. */
  readonly receipts?: ReceiptStore;
  save(state: Ledger): Promise<void>;
}

/** Unknown usage stays charged at its admission estimate, including interrupted attempts. Only an
 * attempt that provably consumed nothing (a released reservation) is charged zero. */
export class DurableTokenBudget implements InvocationBudget {
  private state: Ledger | undefined;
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
      const charged = state.reservations.reduce((sum, item) => item === existing ? sum : sum + charge(item), state.schemaVersion === 2 ? state.charged : 0);
      if (estimatedTokens > this.maximumTokens - charged) return { allowed: false, reason: "Run token budget exhausted" };
      const attempts = state.schemaVersion === 2 ? state.attempts : state.reservations.length;
      const reservationId = existing?.id ?? `reservation-${attempts + 1}`;
      const reservations = existing === undefined
        ? [...state.reservations, { id: reservationId, activityId, estimatedTokens, usage: null, ...(reservationKey === undefined ? {} : { reservationKey }) }]
        : state.reservations.map((item) => item === existing ? { ...item, estimatedTokens } : item);
      await this.commit(state.schemaVersion === 2
        ? { ...state, reservations, attempts: existing === undefined ? attempts + 1 : attempts }
        : { ...state, reservations });
      return { allowed: true, reservationId };
    });
  }

  recordActual(activityId: string, usage: TransportUsage, reservationId?: string): Promise<void> {
    return this.serial(async () => {
      validateUsage(usage);
      const state = await this.load();
      const reservation = await this.lookup(state, reservationId);
      if (reservation === undefined || reservation.activityId !== activityId) throw new Error("UNKNOWN_TOKEN_RESERVATION");
      if (reservation.settlement !== undefined) throw new Error("TOKEN_RESERVATION_RELEASED");
      if (reservation.usage !== null) {
        if ((["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"] as const).some((key) => reservation.usage?.[key] !== usage[key])) throw new Error("TOKEN_USAGE_ALREADY_RECORDED");
        return;
      }
      await this.settle(state, { ...reservation, usage: { ...usage } });
    });
  }

  /** Charge zero for an attempt that provably consumed nothing; idempotent for the same rule. */
  release(activityId: string, reservationId: string, rule: string): Promise<void> {
    return this.serial(async () => {
      if (rule.trim() === "") throw new Error("INVALID_TOKEN_RELEASE_RULE");
      const state = await this.load();
      const reservation = await this.lookup(state, reservationId);
      if (reservation === undefined || reservation.activityId !== activityId) throw new Error("UNKNOWN_TOKEN_RESERVATION");
      if (reservation.usage !== null) throw new Error("TOKEN_USAGE_ALREADY_RECORDED");
      if (reservation.settlement !== undefined) {
        if (reservation.settlement.rule !== rule) throw new Error("TOKEN_RESERVATION_RELEASED");
        return;
      }
      await this.settle(state, { ...reservation, settlement: { kind: "released", rule } });
    });
  }

  snapshot(): Promise<TokenBudgetState> {
    return this.serial(async () => {
      const state = await this.load();
      if (state.schemaVersion === 1) return structuredClone(state);
      const reservations = [...state.reservations];
      let charged = 0;
      for await (const item of this.history(state)) {
        reservations.push(item);
        charged += charge(item);
      }
      if (charged !== state.charged) throw new Error("INVALID_TOKEN_BUDGET_STATE");
      reservations.sort((a, b) => sequence(a) - sequence(b));
      const snapshot = { schemaVersion: 1 as const, maximumTokens: this.maximumTokens, reservations };
      validateState(snapshot, this.maximumTokens);
      return structuredClone(snapshot);
    });
  }

  private async lookup(state: Ledger, id: string | undefined): Promise<TokenReservation | undefined> {
    const open = state.reservations.find((item) => item.id === id);
    if (open !== undefined || state.schemaVersion === 1 || id === undefined) return open;
    // Only duplicate settlements and explicit historical snapshots need the receipt chain.
    for await (const item of this.history(state)) if (item.id === id) return item;
    return undefined;
  }

  private async *history(state: CompactBudget): AsyncGenerator<TokenReservation> {
    let reference = state.head;
    let remaining = state.attempts - state.reservations.length;
    while (reference !== null) {
      if (remaining-- <= 0 || this.backend.receipts === undefined) throw new Error("INVALID_TOKEN_BUDGET_STATE");
      const receipt = await this.backend.receipts.get(reference) as { previous: string | null; reservation: TokenReservation };
      if (!receipt || (receipt.previous !== null && typeof receipt.previous !== "string")) throw new Error("INVALID_TOKEN_BUDGET_STATE");
      const item = receipt.reservation;
      validateReservation(item, state.attempts);
      if (item.usage === null && item.settlement === undefined) throw new Error("INVALID_TOKEN_BUDGET_STATE");
      yield item;
      reference = receipt.previous;
    }
    if (remaining !== 0) throw new Error("INVALID_TOKEN_BUDGET_STATE");
  }

  private async settle(state: Ledger, reservation: TokenReservation): Promise<void> {
    if (state.schemaVersion === 1) {
      return this.commit({ ...state, reservations: state.reservations.map((item) => item.id === reservation.id ? reservation : item) });
    }
    const open = state.reservations.filter((item) => item.id !== reservation.id);
    await this.commit(await this.archive({ ...state, reservations: open }, reservation));
  }

  private async archive(state: CompactBudget, reservation: TokenReservation): Promise<CompactBudget> {
    if (!this.backend.receipts) throw new Error("TOKEN_RECEIPTS_REQUIRED");
    // An unreachable immutable receipt is harmless if publishing its head fails.
    const head = await this.backend.receipts.put({ previous: state.head, reservation });
    return { ...state, head, charged: state.charged + charge(reservation) };
  }

  private async load(): Promise<Ledger> {
    if (this.state !== undefined) return this.state;
    const raw = await this.backend.load();
    const stored: unknown = raw === null ? { schemaVersion: 1, maximumTokens: this.maximumTokens, reservations: [] } : raw;
    validateState(stored, this.maximumTokens);
    if (stored.schemaVersion === 2 && !this.backend.receipts) throw new Error("TOKEN_RECEIPTS_REQUIRED");
    // A run resumed with a raised limit keeps every charge so far and admits up to the new limit.
    this.state = { ...structuredClone(stored), maximumTokens: this.maximumTokens };
    return this.state;
  }

  private async commit(state: Ledger): Promise<void> {
    // Migrate on the first write, never on a read-only snapshot.
    if (state.schemaVersion === 1 && this.backend.receipts) {
      const open: TokenReservation[] = [];
      let compact: CompactBudget = { schemaVersion: 2, maximumTokens: this.maximumTokens, charged: 0, attempts: state.reservations.length, head: null, reservations: open };
      for (const item of state.reservations) {
        if (item.usage === null && item.settlement === undefined) open.push(item);
        else compact = await this.archive(compact, item);
      }
      state = compact;
    }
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
function validateState(value: unknown, maximumTokens: number): asserts value is Ledger {
  if (typeof value !== "object" || value === null) throw new Error("INVALID_TOKEN_BUDGET_STATE");
  const state = value as Ledger;
  // The limit may have been raised since (a budget-paused run resumed with more); it is never lowered.
  if ((state.schemaVersion !== 1 && state.schemaVersion !== 2) || !Number.isSafeInteger(state.maximumTokens) || state.maximumTokens > maximumTokens || !Array.isArray(state.reservations)) throw new Error("INVALID_TOKEN_BUDGET_STATE");
  const attempts = state.schemaVersion === 1 ? state.reservations.length : state.attempts;
  if (state.schemaVersion === 2 && (
    !Number.isSafeInteger(attempts) || attempts < state.reservations.length ||
    !Number.isSafeInteger(state.charged) || state.charged < 0 ||
    (attempts === state.reservations.length ? state.head !== null || state.charged !== 0 : typeof state.head !== "string" || !state.head)
  )) throw new Error("INVALID_TOKEN_BUDGET_STATE");
  let last = 0;
  for (const [index, item] of state.reservations.entries()) {
    validateReservation(item, attempts);
    if (state.schemaVersion === 1 ? sequence(item) !== index + 1 : sequence(item) <= last || item.usage !== null || item.settlement !== undefined) throw new Error("INVALID_TOKEN_BUDGET_STATE");
    last = sequence(item);
  }
}

function sequence(item: TokenReservation): number { return Number(item.id.slice("reservation-".length)); }

function validateReservation(item: TokenReservation, attempts: number): void {
  if (typeof item !== "object" || item === null || typeof item.id !== "string" || !/^reservation-[1-9][0-9]*$/u.test(item.id) || sequence(item) > attempts || typeof item.activityId !== "string" || item.activityId.trim() === "") throw new Error("INVALID_TOKEN_BUDGET_STATE");
  positiveInteger(item.estimatedTokens, "INVALID_TOKEN_BUDGET_STATE");
  if (item.reservationKey !== undefined && (typeof item.reservationKey !== "string" || !item.reservationKey.trim())) throw new Error("INVALID_TOKEN_BUDGET_STATE");
  if (item.usage !== null) validateUsage(item.usage);
  if (item.settlement !== undefined && (typeof item.settlement !== "object" || item.settlement === null || item.settlement.kind !== "released" || typeof item.settlement.rule !== "string" || item.settlement.rule.trim() === "" || item.usage !== null)) throw new Error("INVALID_TOKEN_BUDGET_STATE");
}
