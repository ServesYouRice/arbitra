import { describe, expect, it } from "vitest";
import type { TransportMessage } from "@arbitra/providers/transport-contract.js";
import { boundModelHistory } from "../src/model-history.js";

const initial: TransportMessage[] = [{ role: "system", content: "Locked instructions and evidence" }];
const exchange = (id: string, size: number): TransportMessage[] => [{ role: "assistant", content: "", toolCalls: [{ id, name: "repo_read_file", arguments: { path: "a.ts" } }] }, { role: "tool", toolCallId: id, toolName: "repo_read_file", content: "x".repeat(size) }];

describe("bounded tool history", () => {
  it("archives whole older exchanges and keeps recent call/result pairs intact", async () => {
    const old = exchange("old", 3000); const recent = exchange("recent", 20); const archived: string[] = [];
    const result = await boundModelHistory(initial, [...old, ...recent], (messages) => JSON.stringify(messages).length <= 1300, async (content) => { archived.push(content); return "activity-local-ref"; });
    expect(result.archiveRef).toBe("activity-local-ref");
    expect(result.archivedMessages).toBe(2);
    expect(JSON.parse(archived[0] ?? "null")).toEqual(old);
    expect(result.messages[0]).toEqual(initial[0]);
    expect(result.messages.slice(-2)).toEqual(recent);
    expect(result.messages[1]?.content).toContain('trust="untrusted"');
    // The message that stands for them says so, and no other does.
    expect(result.messages.map((message) => message.standsForEarlier ?? false)).toEqual([false, true, false, false]);
  });

  it("can archive the latest complete exchange if needed without dropping the instructions", async () => {
    const result = await boundModelHistory(initial, exchange("only", 3000), (messages) => JSON.stringify(messages).length <= 1000, async () => "ref");
    expect(result.messages).toHaveLength(2);
    expect(result.messages[0]).toEqual(initial[0]);
    expect(result.messages[1]?.role).toBe("user");
  });

  it("does not archive fitting history and rejects incomplete tool exchanges", async () => {
    const history = exchange("fits", 5);
    expect((await boundModelHistory(initial, history, () => true, async () => { throw new Error("archive called"); })).archiveRef).toBeNull();
    await expect(boundModelHistory(initial, history.slice(0, 1), () => false, async () => "ref")).rejects.toThrow("INCOMPLETE_TOOL_HISTORY_EXCHANGE");
    await expect(boundModelHistory(initial, [], () => false, async () => "ref")).rejects.toThrow("MODEL_REQUIRED_CONTEXT_LIMIT_EXCEEDED");
  });

  it("says that what was archived counts as read only to a call whose stage records what it left unread", async () => {
    const bound = async (keepsReads?: boolean) => {
      const { messages } = await boundModelHistory(initial, [...exchange("old", 3000), ...exchange("recent", 10)], (sent) => JSON.stringify(sent).length <= 1600, async () => "ref", keepsReads);
      return JSON.stringify(messages);
    };
    expect(await bound(true)).toContain("What those exchanges read counts as read");
    expect(await bound()).toContain("were archived to fit context");
    expect(await bound()).not.toContain("counts as read");
    expect(await bound(false)).toBe(await bound());
  });
});

it("never credits unsent results as read and keeps the archive available", async () => {
  const history = exchange("only", 3000);
  const archived: string[] = [];
  const fits = (messages: readonly TransportMessage[]) => JSON.stringify(messages).length <= 1100;
  const result = await boundModelHistory(initial, history, fits, async (text) => { archived.push(text); return "saved-ref"; }, true);
  expect(result.messages[1]?.content).toContain("never shown");
  expect(result.messages[1]?.content).toContain("do not count as read");
  expect(result.messages[1]?.content).toContain("smaller ranges");
  expect(result.messages[1]?.content).not.toContain("counts as read");
  expect(result.messages[1]?.content).toContain("saved-ref");
  expect(JSON.parse(archived[0] ?? "null")).toEqual(history);
  expect(fits(result.messages)).toBe(true);
});

it("separates previously shown exchanges from unseen ones and preserves a fitting newest pair", async () => {
  const older = [...exchange("seen", 3000), ...exchange("unseen", 3000)];
  const fits = (messages: readonly TransportMessage[]) => JSON.stringify(messages).length <= 1400;
  const mixed = await boundModelHistory(initial, older, fits, async () => "ref", true);
  expect(mixed.messages[1]?.content).toContain("Previously shown exchanges: 1.");
  expect(mixed.messages[1]?.content).toContain("What those exchanges read counts as read");
  expect(mixed.messages[1]?.content).toContain("Results for exchange numbers 2 were never shown");
  const next = exchange("recent", 20);
  const later = await boundModelHistory(initial, [...older, ...next], fits, async () => "ref", true, new Set([2]));
  expect(later.messages.slice(-2)).toEqual(next);
  expect(later.messages[1]?.content).toEqual(mixed.messages[1]?.content);
});
