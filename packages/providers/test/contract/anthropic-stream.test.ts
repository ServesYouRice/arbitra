import { AnthropicBatchDriver } from "../../src/batch/anthropic-batch.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FetchHttpClient, type HttpClient, type HttpRequest, type HttpResponse, type TransportRequest } from "../../src/transport-contract.js";
import { anthropicMessagesCodec, AnthropicMessagesTransport, messageFromEvents } from "../../src/transports/anthropic-messages.js";

afterEach(() => { vi.unstubAllGlobals(); });

const request = (): TransportRequest => ({ modelId: "claude-fable-5-2", messages: [{ role: "user", content: "hello" }], maximumOutputTokens: 1000 } as TransportRequest);
const signal = () => new AbortController().signal;
// What the Messages API streams for a turn that thinks, says a word and asks for a tool, as its documentation shows.
const streamed = (stopReason = "tool_use") => [
  { type: "message_start", message: { id: "msg-1", type: "message", role: "assistant", model: "claude-fable-5-2", content: [], stop_reason: null, usage: { input_tokens: 10, cache_read_input_tokens: 90, cache_creation_input_tokens: 0, output_tokens: 1 } } },
  { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig-1" } },
  { type: "content_block_stop", index: 0 },
  { type: "ping" },
  { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Look" } },
  { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "ing" } },
  { type: "content_block_stop", index: 1 },
  { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "call-1", name: "lookup", input: {} } },
  { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: "{\"q\":" } },
  { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: "\"x\"}" } },
  { type: "content_block_stop", index: 2 },
  { type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 42 } },
  { type: "message_stop" },
];

class ScriptedHttpClient implements HttpClient {
  readonly requests: HttpRequest[] = [];
  constructor(private readonly responses: readonly HttpResponse[]) {}
  async send(value: HttpRequest): Promise<HttpResponse> {
    this.requests.push(value); const reply = this.responses[this.requests.length - 1];
    if (reply === undefined) throw new Error("HTTP_SCRIPT_EXHAUSTED"); return reply;
  }
}

describe("Anthropic answers as a stream", () => {
  it("asks for a stream, and builds from its events the message a whole answer would be", async () => {
    // Observed live (December 2, 2026): a whole answer that took over five minutes was cut off by Node's fetch every time.
    const client = new ScriptedHttpClient([{ status: 200, headers: { "request-id": "req-1" }, body: streamed() }]);
    const answer = await new AnthropicMessagesTransport({ endpoint: "https://api.anthropic.example/v1", apiKeyEnv: "KEY" }, client, () => "key").send(request(), signal());
    expect(client.requests[0]).toMatchObject({ responseEncoding: "sse", body: { stream: true, model: "claude-fable-5-2" } });
    expect(answer).toMatchObject({ text: "Looking", providerRequestId: "req-1", usage: { inputTokens: 100, outputTokens: 42, cacheReadTokens: 90, cacheWriteTokens: 0 } });
    expect(answer.toolCalls).toEqual([{ id: "call-1", name: "lookup", arguments: { q: "x" }, providerState: { anthropicThinking: [{ type: "thinking", thinking: "", signature: "sig-1" }] } }]);
    expect(messageFromEvents(streamed())).toMatchObject({ id: "msg-1", stop_reason: "tool_use", content: [{ type: "thinking" }, { type: "text", text: "Looking" }, { type: "tool_use", input: { q: "x" } }] });
    // A batch request carries no stream: the Batches API refuses one.
    expect(anthropicMessagesCodec.encode(request())).not.toHaveProperty("stream");
  });

  it("stops at the output ceiling as a whole answer does, and retries a stream cut short or broken off by an error", () => {
    const parse = (events: unknown) => anthropicMessagesCodec.parse(events, request(), {});
    expect(() => parse(streamed("max_tokens"))).toThrow(expect.objectContaining({ code: "OUTPUT_LIMIT" }));
    expect(() => parse(streamed().slice(0, -1))).toThrow(expect.objectContaining({ code: "HTTP", retryable: true, message: expect.stringContaining("before message_stop") }));
    expect(() => parse([...streamed().slice(0, 4), { type: "error", error: { type: "overloaded_error", message: "Overloaded" } }])).toThrow(expect.objectContaining({ code: "HTTP", retryable: true, message: expect.stringContaining("overloaded_error") }));
    // A whole answer, as a test or a replay supplies one, is read as before.
    expect(parse({ content: [{ type: "text", text: "hi" }], stop_reason: "end_turn", usage: {} }).text).toBe("hi");
  });

  it("discards an answer that never matched its schema and lets the same request be sent again, whatever it carries", async () => {
    // Opus 5.6 and Sonnet 5.6 stop so with HTTP 200 (Anthropic's documentation, read December 21, 2026). The answer can be
    // empty, cut short, or JSON that reads well.
    const parse = (body: unknown) => anthropicMessagesCodec.parse(body, { ...request(), responseSchema: { type: "object" } }, {});
    const discarded = expect.objectContaining({ code: "MALFORMED_RESPONSE", retryable: true, message: expect.stringContaining("SCHEMA_ENFORCEMENT_FAILED") });
    for (const content of [[], [{ type: "text", text: "{\"findings\":[{\"ti" }], [{ type: "text", text: "{\"findings\":[]}" }], [{ type: "tool_use", id: "call-1", name: "lookup", input: {} }]]) {
      expect(() => parse({ content, stop_reason: "schema_enforcement_failed", usage: { input_tokens: 10, output_tokens: 4 } })).toThrow(discarded);
    }
    // As a stream it can end inside a call's input, before its stop reason says why.
    const cut = streamed("schema_enforcement_failed").filter((event) => event.delta === undefined || !("partial_json" in event.delta) || event.delta.partial_json !== "\"x\"}");
    expect(() => parse(cut)).toThrow(discarded);
    expect(() => parse(cut.map((event) => event.type === "message_delta" ? { ...event, delta: { stop_reason: "tool_use" } } : event))).toThrow(SyntaxError);
    expect(() => parse(cut.map((event) => event.type === "message_delta" ? { ...event, delta: { stop_reason: "max_tokens" } } : event))).toThrow(expect.objectContaining({ code: "OUTPUT_LIMIT" }));
    // A refusal can cut one off the same way: it is a refusal, and its call is not run.
    expect(anthropicMessagesCodec.parse(cut.map((event) => event.type === "message_delta" ? { ...event, delta: { stop_reason: "refusal" } } : event), request(), {})).toMatchObject({ refusal: "refused", toolCalls: [] });
  });

  it("says what an answer it cannot use had used, and leaves out an output the stream never gave", async () => {
    // Found by reading the code, December 21, 2026: such an answer is billed, and nothing counted it.
    const failure = async (body: unknown): Promise<unknown> => await new AnthropicMessagesTransport({ endpoint: "https://api.anthropic.example/v1", apiKeyEnv: "KEY" }, new ScriptedHttpClient([{ status: 200, headers: {}, body }]), () => "key").send(request(), signal()).then(() => null, (error: unknown) => error);
    const usage = { inputTokens: 100, outputTokens: 42, cacheReadTokens: 90, cacheWriteTokens: 0 };
    expect(await failure(streamed("max_tokens"))).toMatchObject({ code: "OUTPUT_LIMIT", usage });
    expect(await failure(streamed("schema_enforcement_failed"))).toMatchObject({ code: "MALFORMED_RESPONSE", retryable: true, usage });
    // Cut after its last count, before its end: what it wrote is known.
    expect(await failure(streamed().slice(0, -1))).toMatchObject({ code: "HTTP", retryable: true, usage });
    // Cut before it: the one output token `message_start` counts is not what the answer wrote.
    expect(await failure(streamed().slice(0, 9))).toMatchObject({ code: "HTTP", retryable: true, usage: null });
    expect(await failure({ content: "not a list", usage: { input_tokens: 10, output_tokens: 4 } })).toMatchObject({ code: "MALFORMED_RESPONSE", usage: { inputTokens: 10, outputTokens: 4 } });
  });

  it("reads a server-sent event stream split anywhere, and an error that is not a stream as JSON", async () => {
    const wire = `event: message_start\r\ndata: ${JSON.stringify({ type: "message_start", message: { id: "m" } })}\r\n\r\n: a comment\n\nevent: ping\ndata: {"type":"ping"}\n\ndata: {"type":"message_stop"}\n\n`;
    const bytes = new TextEncoder().encode(wire);
    const fetched = vi.fn(async (_url: string, init: { body?: string }) => {
      if (JSON.parse(init.body ?? "{}").fail === true) return new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error" } }), { status: 400, headers: { "content-type": "application/json" } });
      // Seven-byte pieces cut through lines, the CRLF pairs and the multi-byte boundaries alike.
      return new Response(new ReadableStream({ start(controller) { for (let at = 0; at < bytes.length; at += 7) controller.enqueue(bytes.slice(at, at + 7)); controller.close(); } }), { status: 200, headers: { "content-type": "text/event-stream" } });
    });
    vi.stubGlobal("fetch", fetched);
    const client = new FetchHttpClient();
    const ok = await client.send({ url: "https://api.anthropic.example/v1/messages", headers: {}, body: {}, signal: signal(), responseEncoding: "sse" });
    expect(ok.body).toEqual([{ type: "message_start", message: { id: "m" } }, { type: "ping" }, { type: "message_stop" }]);
    const refused = await client.send({ url: "https://api.anthropic.example/v1/messages", headers: {}, body: { fail: true }, signal: signal(), responseEncoding: "sse" });
    expect(refused).toMatchObject({ status: 400, body: { error: { type: "invalid_request_error" } } });
  });
});

describe("Anthropic context window exhaustion", () => {
  const reason = "model_context_window_exceeded";
  const config = { endpoint: "https://api.anthropic.example/v1", apiKeyEnv: "KEY" };
  const text = { content: [{ type: "text", text: '{"ok":true}' }], stop_reason: reason, usage: { input_tokens: 10, output_tokens: 42 } };
  it.each([["text", text, 10], ["stream with a tool", streamed(reason), 100]] as const)("rejects parseable %s and retains usage", async (_, body, inputTokens) => {
    const client = new ScriptedHttpClient([{ status: 200, headers: {}, body }]);
    await expect(new AnthropicMessagesTransport(config, client, () => "fixture").send(request(), signal())).rejects.toMatchObject({
      code: "OUTPUT_LIMIT", retryable: false, usage: { inputTokens, outputTokens: 42 },
    });
  });
  it("rejects a parseable batch item", () => {
    expect(() => new AnthropicBatchDriver(config).parse(text, request())).toThrow(expect.objectContaining({ code: "OUTPUT_LIMIT" }));
  });
});

it.each([0, 1, 2])("retries a stream with block %i left open even after message_stop", async (index) => {
  const body = streamed().filter((event) => event.type !== "content_block_stop" || event.index !== index);
  const client = new ScriptedHttpClient([{ status: 200, headers: {}, body }]);
  const transport = new AnthropicMessagesTransport({ endpoint: "https://fixture.invalid/", apiKeyEnv: "TEST" }, client, () => "fixture");
  await expect(transport.send(request(), signal())).rejects.toMatchObject({
    code: "HTTP", retryable: true, message: expect.stringContaining("content_block_stop") as string,
  });
});

it("allows closed tool blocks with empty input", () => {
  const body = streamed().filter((event) => event.type !== "content_block_delta" || event.index !== 2);
  expect(anthropicMessagesCodec.parse(body, request(), {}).toolCalls).toMatchObject([{ id: "call-1", arguments: {} }]);
});
