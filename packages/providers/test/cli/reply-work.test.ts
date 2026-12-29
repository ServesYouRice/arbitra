import { expect, it } from "vitest";
import { interpretCliReply, measureReplyWork, trailingJson } from "../../src/transports/cli/prompt.js";

it.each([
  ["open envelopes", (n: number) => '{"toolCalls":'.repeat(n)],
  ["invalid closed envelopes", (n: number) => '{"toolCalls":'.repeat(n) + "?" + "}".repeat(n)],
  ["bracket lines", (n: number) => "[broken]\n".repeat(n) + "{}"],
  ["fences", (n: number) => "```json\n".repeat(n) + "bad"],
] as const)("bounds reply work for %s", (_, generate) => {
  const count = (n: number) => {
    const text = generate(n);
    const { scanned, parsed } = measureReplyWork(text);
    expect.soft(scanned + parsed).toBeLessThanOrEqual(16 * text.length);
    return scanned + parsed;
  };
  const small = count(256);
  expect(count(512)).toBeLessThanOrEqual(small * 2.1);
});

it("finds the last document after bracketed prose and unmatched quotes", () => {
  expect(trailingJson('[note] "unfinished\n'.repeat(101) + '  [{"text":"} ]"}]')).toEqual([{ text: "} ]" }]);
});

it("starts an independent scan inside malformed quoted prose", () => {
  const reply = '{"toolCalls":"unfinished ' + JSON.stringify({ toolCalls: [{ name: "read", arguments: { path: 'a"}' } }] }) + " extra";
  const result = interpretCliReply(reply, { modelId: "test", messages: [], maximumOutputTokens: 100,
    tools: [{ name: "read", description: "read", inputSchema: { type: "object" } }] }, "boundary");
  expect(result.toolCalls[0]?.arguments).toEqual({ path: 'a"}' });
});
