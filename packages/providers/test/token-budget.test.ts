import { describe, expect, it } from "vitest";
import { DurableTokenBudget, type TokenBudgetBackend } from "../src/token-budget.js";

const usage = { inputTokens: 2, outputTokens: 3, cacheReadTokens: 1, cacheWriteTokens: 0 };
function backend(): TokenBudgetBackend {
  let stored: unknown = null;
  return { async load() { return structuredClone(stored); }, async save(state) { stored = structuredClone(state); } };
}

describe("durable token budget", () => {
  it("serializes concurrent admissions and preserves interrupted charges across restart", async () => {
    const disk = backend();
    const budget = new DurableTokenBudget(10, disk);
    const results = await Promise.all([budget.reserve("a", 6), budget.reserve("b", 6)]);
    expect(results.map(({ allowed }) => allowed)).toEqual([true, false]);
    expect(await new DurableTokenBudget(10, disk).reserve("a", 6)).toMatchObject({ allowed: false });
  });

  it("charges zero for a released reservation across restart, and never settles it twice", async () => {
    const disk = backend();
    const budget = new DurableTokenBudget(10, disk);
    const refused = await budget.reserve("a", 8);
    if (refused.reservationId === undefined) throw new Error("FIXTURE_RESERVATION_ABSENT");
    await budget.release("a", refused.reservationId, "http_429_rate_limited");
    await budget.release("a", refused.reservationId, "http_429_rate_limited");
    await expect(budget.recordActual("a", usage, refused.reservationId)).rejects.toThrow("TOKEN_RESERVATION_RELEASED");
    await expect(budget.release("a", refused.reservationId, "another_rule")).rejects.toThrow("TOKEN_RESERVATION_RELEASED");
    const measured = await budget.reserve("a", 8);
    if (measured.reservationId === undefined) throw new Error("FIXTURE_RESERVATION_ABSENT");
    await budget.recordActual("a", usage, measured.reservationId);
    await expect(budget.release("a", measured.reservationId, "late")).rejects.toThrow("TOKEN_USAGE_ALREADY_RECORDED");
    expect(await new DurableTokenBudget(10, disk).reserve("next", 5)).toMatchObject({ allowed: true });
    expect((await new DurableTokenBudget(10, disk).snapshot()).reservations[0]).toMatchObject({ settlement: { kind: "released", rule: "http_429_rate_limited" } });
    const settledTwice = { schemaVersion: 1, maximumTokens: 10, reservations: [{ id: "reservation-1", activityId: "a", estimatedTokens: 5, usage, settlement: { kind: "released", rule: "x" } }] };
    await expect(new DurableTokenBudget(10, { async load() { return settledTwice; }, async save() {} }).reserve("b", 1)).rejects.toThrow("INVALID_TOKEN_BUDGET_STATE");
  });

  it("settles each retry separately using actual usage without double charging cache tokens", async () => {
    const disk = backend();
    const budget = new DurableTokenBudget(20, disk);
    const first = await budget.reserve("a", 10);
    const second = await budget.reserve("a", 10);
    await budget.recordActual("a", usage, second.reservationId);
    await budget.recordActual("a", usage, second.reservationId);
    expect(await new DurableTokenBudget(20, disk).reserve("next", 5)).toMatchObject({ allowed: true });
    expect(first.reservationId).not.toBe(second.reservationId);
    await expect(budget.recordActual("other", usage, first.reservationId)).rejects.toThrow("UNKNOWN_TOKEN_RESERVATION");
  });

  it("retains estimated charges when usage is partial and never discards known overruns", async () => {
    const budget = new DurableTokenBudget(20, backend());
    const first = await budget.reserve("a", 10);
    await budget.recordActual("a", { ...usage, inputTokens: 25, outputTokens: null }, first.reservationId);
    expect(await budget.reserve("b", 1)).toMatchObject({ allowed: false });
  });

  it("does not admit calls when persistence fails, and retries safely", async () => {
    const disk = backend();
    let fail = true;
    const budget = new DurableTokenBudget(10, { load: disk.load, async save(state) { if (fail) throw new Error("disk full"); await disk.save(state); } });
    await expect(budget.reserve("a", 10)).rejects.toThrow("disk full");
    fail = false;
    expect(await budget.reserve("a", 10)).toMatchObject({ allowed: true, reservationId: "reservation-1" });
  });

  it("fails closed on corrupt state and a lowered limit, and admits up to a raised one with every charge kept", async () => {
    const disk = backend();
    await new DurableTokenBudget(10, disk).reserve("a", 5);
    await expect(new DurableTokenBudget(4, disk).reserve("b", 1)).rejects.toThrow("INVALID_TOKEN_BUDGET_STATE");
    const raised = new DurableTokenBudget(20, disk);
    expect(await raised.reserve("b", 15)).toMatchObject({ allowed: true });
    expect(await raised.reserve("c", 1)).toMatchObject({ allowed: false });
    const corrupt = new DurableTokenBudget(10, { async load() { return { schemaVersion: 1, maximumTokens: 10, reservations: [null] }; }, async save() {} });
    await expect(corrupt.reserve("a", 5)).rejects.toThrow("INVALID_TOKEN_BUDGET_STATE");
  });
});

it("resizes only an unsettled keyed reservation within the remaining budget", async () => {
  const disk = backend();
  const first = new DurableTokenBudget(20, disk);
  await first.reserve("a", 8, "attempt");
  await first.reserve("b", 8, "attempt");
  const budget = new DurableTokenBudget(20, disk);
  const original = { allowed: true, reservationId: "reservation-1" };
  expect(await budget.reserve("a", 8, "attempt")).toEqual(original);
  expect(await budget.reserve("a", 13, "attempt")).toMatchObject({ allowed: false });
  expect((await budget.snapshot()).reservations.map(({ estimatedTokens }) => estimatedTokens)).toEqual([8, 8]);
  expect(await budget.reserve("a", 12, "attempt")).toEqual(original);
  expect(await budget.reserve("a", 6, "attempt")).toEqual(original);
  await budget.recordActual("a", usage, original.reservationId);
  expect(await budget.reserve("a", 5, "attempt")).toEqual({ allowed: true, reservationId: "reservation-3" });
  await budget.release("a", "reservation-3", "not sent");
  expect(await budget.reserve("a", 5, "attempt")).toEqual({ allowed: true, reservationId: "reservation-4" });
});

it("loads and settles unkeyed legacy reservations and rejects malformed keys", async () => {
  const disk = backend();
  await new DurableTokenBudget(20, disk).reserve("a", 5);
  const budget = new DurableTokenBudget(20, disk);
  const state = await budget.snapshot();
  expect(state.reservations[0]).not.toHaveProperty("reservationKey");
  await budget.recordActual("a", usage, "reservation-1");
  for (const reservationKey of [" ", null, 1]) {
    const invalid = { ...state, reservations: [{ ...state.reservations[0], reservationKey }] };
    await expect(new DurableTokenBudget(20, { load: async () => invalid, save: async () => {} }).snapshot()).rejects.toThrow("INVALID_TOKEN_BUDGET_STATE");
  }
});

function compactBackend(initial: unknown = null) {
  let stored = initial;
  const archive = new Map<string, unknown>();
  let reads = 0;
  const receipts = {
    async put(value: unknown) {
      const ref = String(archive.size).padStart(8, "0");
      archive.set(ref, structuredClone(value));
      return ref;
    },
    async get(ref: string) { reads++; return structuredClone(archive.get(ref)); },
  };
  return { receipts, reads: () => reads, async load() { return structuredClone(stored); }, async save(value: unknown) { stored = structuredClone(value); } };
}

it("publishes bounded state and reads no history during normal admissions and settlements", async () => {
  const disk = compactBackend();
  const budget = new DurableTokenBudget(2_000, disk);
  const sizes: number[] = [];
  for (let i = 0; i < 200; i++) {
    const { reservationId } = await budget.reserve("activity", 7);
    await budget.recordActual("activity", usage, reservationId);
    sizes.push(JSON.stringify(await disk.load()).length);
  }
  expect(sizes[199]).toBeLessThan((sizes[0] ?? 0) + 20);
  expect(await disk.load()).toMatchObject({ schemaVersion: 2, attempts: 200, charged: 1000, reservations: [] });
  const resumed = new DurableTokenBudget(2_000, disk);
  expect(await resumed.reserve("next", 1001)).toMatchObject({ allowed: false });
  expect(disk.reads()).toBe(0);
  await resumed.recordActual("activity", usage, "reservation-1");
  await expect(resumed.recordActual("activity", { ...usage, inputTokens: 6 }, "reservation-1")).rejects.toThrow("TOKEN_USAGE_ALREADY_RECORDED");
  expect((await resumed.snapshot()).reservations).toHaveLength(200);
});

it("folds a previous ledger once and leaves open charges intact on failed publication", async () => {
  const old = backend();
  const original = new DurableTokenBudget(20, old);
  await original.reserve("a", 7);
  await original.reserve("b", 6, "open");
  await original.reserve("c", 5);
  await original.recordActual("a", usage, "reservation-1");
  await original.release("c", "reservation-3", "not sent");
  const disk = compactBackend(await old.load());
  let fail = true;
  const migrated = new DurableTokenBudget(20, { ...disk, async save(state) {
    if (fail) throw new Error("disk full");
    await disk.save(state);
  } });
  expect(await migrated.snapshot()).toEqual(await original.snapshot());
  await expect(migrated.recordActual("b", usage, "reservation-2")).rejects.toThrow("disk full");
  expect(await migrated.snapshot()).toEqual(await original.snapshot());
  fail = false;
  for (const ledger of [original, migrated]) {
    expect(await ledger.reserve("d", 10)).toMatchObject({ allowed: false });
    expect(await ledger.reserve("b", 6, "open")).toMatchObject({ reservationId: "reservation-2" });
    await ledger.recordActual("b", { ...usage, outputTokens: null }, "reservation-2");
    expect(await ledger.reserve("d", 9)).toMatchObject({ reservationId: "reservation-4" });
  }
  expect(await disk.load()).toMatchObject({ schemaVersion: 2, attempts: 4, charged: 11 });
  const resumed = new DurableTokenBudget(20, disk);
  expect(await resumed.snapshot()).toEqual(await original.snapshot());
  await resumed.release("c", "reservation-3", "not sent");
  await expect(resumed.release("c", "reservation-3", "other")).rejects.toThrow("TOKEN_RESERVATION_RELEASED");
});

it("keeps the committed head when a receipt or the following publication fails", async () => {
  const disk = compactBackend();
  let failure = "";
  const budget = new DurableTokenBudget(12, {
    ...disk,
    receipts: { ...disk.receipts, async put(receipt) {
      if (failure === "receipt") throw new Error(failure);
      return disk.receipts.put(receipt);
    } },
    async save(value) {
      if (failure === "head") throw new Error(failure);
      await disk.save(value);
    },
  });
  await budget.reserve("a", 10);
  const before = await budget.snapshot();
  for (failure of ["receipt", "head"]) {
    await expect(budget.recordActual("a", usage, "reservation-1")).rejects.toThrow(failure);
    expect(await budget.snapshot()).toEqual(before);
    expect(await new DurableTokenBudget(12, disk).snapshot()).toEqual(before);
    expect(await budget.reserve("b", 3)).toMatchObject({ allowed: false });
  }
  failure = "";
  await budget.release("a", "reservation-1", "not sent");
  expect((await new DurableTokenBudget(12, disk).snapshot()).reservations).toEqual([expect.objectContaining({ settlement: { kind: "released", rule: "not sent" } })]);
});
