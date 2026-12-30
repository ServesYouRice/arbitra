import { describe, expect, it } from "vitest";

import type { HttpClient, HttpRequest, HttpResponse, ProviderTransport, TransportRequest } from "../../src/transport-contract.js";
import { AnthropicMessagesTransport } from "../../src/transports/anthropic-messages.js";
import { GeminiNativeTransport } from "../../src/transports/gemini-native.js";
import { OpenAiChatTransport } from "../../src/transports/openai-chat.js";
import { OpenAiResponsesTransport } from "../../src/transports/openai-responses.js";
import { retryAfterMilliseconds } from "../../src/transports/json-transport.js";

const adapters = [
  { name: "anthropic-messages", create: factory(AnthropicMessagesTransport), body: anthropicBody },
  { name: "openai-responses", create: factory(OpenAiResponsesTransport), body: responsesBody },
  { name: "openai-chat", create: factory(OpenAiChatTransport), body: chatBody },
  { name: "gemini-native", create: factory(GeminiNativeTransport), body: geminiBody },
] as const;

describe.each(adapters)("$name transport contract", ({ name, create, body }) => {
  it("handles success, structured output, tool calls, usage, refusal and continuation", async () => {
    const client = new ScriptedHttpClient([
      http(200, body("success")), http(200, body("structured")), http(200, body("tool")), http(200, body("refusal")),
    ]);
    const transport = create(client);
    const success = await transport.send(request(), signal());
    expect(success.text).toBe("hello");
    expect(success.usage).toMatchObject({ inputTokens: 10, outputTokens: 4 });
    expect(success.continuation).toBe(name === "openai-responses" ? "continue-1" : null);
    const structured = await transport.send({ ...request(), responseSchema: { type: "object" } }, signal());
    expect(structured.structured).toEqual({ ok: true });
    expect(structured.structuredOutputTier).toBe("native_structured");
    expect((await transport.send({ ...request(), tools: [tool()] }, signal())).toolCalls[0]).toMatchObject({ name: "lookup", arguments: { q: "x" } });
    const refused = await transport.send(request(), signal());
    expect(refused.refusal).toBeTruthy();
    expect(refused.text).toBeNull();
    expect(client.requests[0]?.body).toBeTypeOf("object");
  });

  it("classifies malformed responses, rate limits, timeouts and retryable server errors", async () => {
    const client = new ScriptedHttpClient([
      http(200, {}), http(429, {}, { "retry-after": "2" }), http(504, {}), http(503, {}), http(200, body("success")),
    ]);
    const transport = create(client);
    await expect(transport.send(request(), signal())).rejects.toMatchObject({ code: "MALFORMED_RESPONSE", retryable: false });
    await expect(transport.send(request(), signal())).rejects.toMatchObject({ code: "RATE_LIMIT", retryable: true, retryAfterMs: 2_000 });
    await expect(transport.send(request(), signal())).rejects.toMatchObject({ code: "TIMEOUT", retryable: true });
    await expect(transport.send(request(), signal())).rejects.toMatchObject({ code: "HTTP", retryable: true });
    await expect(transport.send(request(), signal())).resolves.toMatchObject({ text: "hello" });
  });

  it("states which failures provably consumed nothing, so their budget reservation can be released", async () => {
    // A structured 503 alone cannot establish that no tokens were consumed.
    const transport = create(new ScriptedHttpClient([
      http(429, {}), http(401, {}), http(400, { error: { message: "bad request" } }), http(503, { error: { message: "The model is overloaded", type: "overloaded_error", status: "UNAVAILABLE" } }),
      http(503, {}), http(500, { error: { message: "internal" } }), http(504, {}),
    ]));
    const evidence = async (target: ProviderTransport = transport) => target.send(request(), signal()).then(() => { throw new Error("EXPECTED_FAILURE"); }, (error: unknown) => (error as { evidence: unknown }).evidence);
    expect(await evidence()).toEqual({ consumption: "none", rule: "http_429_rate_limited" });
    expect(await evidence()).toEqual({ consumption: "none", rule: "http_auth_refused" });
    expect(await evidence()).toEqual({ consumption: "none", rule: "http_400_refused" });
    expect(await evidence()).toEqual({ consumption: "unknown" });
    for (let index = 0; index < 3; index += 1) expect(await evidence()).toEqual({ consumption: "unknown" });
    const failing = (code: string): HttpClient => ({ async send() { throw Object.assign(new TypeError("fetch failed"), { cause: { code } }); } });
    expect(await evidence(create(failing("ECONNREFUSED")))).toEqual({ consumption: "none", rule: "connection_not_established:ECONNREFUSED" });
    expect(await evidence(create(failing("ECONNRESET")))).toEqual({ consumption: "unknown" });
  });

  it("classifies exhausted credit as non-retryable QUOTA and keeps a redacted provider error detail", async () => {
    const client = new ScriptedHttpClient([
      http(429, { error: { message: "You have no credits remaining.", type: "insufficient_quota", code: "credit_balance_exhausted" } }),
      http(400, { type: "error", error: { type: "invalid_request_error", message: "Your credit balance is too low to access the Anthropic API." } }),
      http(429, { error: { message: "Rate limit reached", type: "requests" } }),
      http(400, [{ error: { code: 400, status: "INVALID_ARGUMENT", message: "Invalid JSON payload received. Unknown name \"additionalProperties\" key=AIzaSyDexampleexample" } }]),
    ]);
    const transport = create(client);
    await expect(transport.send(request(), signal())).rejects.toMatchObject({ code: "QUOTA", retryable: false, message: expect.stringContaining("insufficient_quota") as string });
    await expect(transport.send(request(), signal())).rejects.toMatchObject({ code: "QUOTA", retryable: false });
    await expect(transport.send(request(), signal())).rejects.toMatchObject({ code: "RATE_LIMIT", retryable: true, message: expect.stringContaining("requests") as string });
    const invalid = await transport.send(request(), signal()).then(() => new Error("EXPECTED_FAILURE"), (error: unknown) => error as Error);
    expect(invalid).toMatchObject({ code: "HTTP", retryable: false, message: expect.stringContaining("INVALID_ARGUMENT") as string });
    expect(invalid.message).toContain("<redacted>"); expect(invalid.message).not.toContain("SyDexample");
  });

  it("fails explicitly instead of returning output truncated at the output ceiling", async () => {
    const truncated = { "anthropic-messages": { content: [{ type: "text", text: "{\"ok\":" }], stop_reason: "max_tokens", usage: {} },
      "openai-responses": { status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output_text: "{\"ok\":", usage: {} },
      "openai-chat": { choices: [{ message: { content: "{\"ok\":" }, finish_reason: "length" }], usage: {} },
      "gemini-native": { candidates: [{ content: { parts: [{ text: "{\"ok\":" }] }, finishReason: "MAX_TOKENS" }], usageMetadata: {} } }[name];
    const transport = create(new ScriptedHttpClient([http(200, truncated), http(200, truncated)]));
    await expect(transport.send({ ...request(), responseSchema: { type: "object" } }, signal())).rejects.toMatchObject({ code: "OUTPUT_LIMIT", retryable: false });
    await expect(transport.send(request(), signal())).rejects.toThrow("MODEL_OUTPUT_LIMIT_REACHED");
  });

  it("propagates cancellation to the in-flight client", async () => {
    const client = new WaitingHttpClient();
    const transport = create(client);
    const controller = new AbortController();
    const pending = transport.send(request(), controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: "CANCELLED", retryable: false });
    expect(client.receivedSignal).toBe(controller.signal);
  });
});

describe("native wire formats", () => {
  it("includes Anthropic cache reads and writes in total input without inventing missing usage", async () => {
    const client = new ScriptedHttpClient([
      http(200, { content: [{ type: "text", text: "ok" }], usage: { input_tokens: 10, cache_read_input_tokens: 80, cache_creation_input_tokens: 20, output_tokens: 4 } }),
      http(200, { content: [{ type: "text", text: "ok" }], usage: { cache_read_input_tokens: 80, output_tokens: 4 } }),
    ]);
    const transport = factory(AnthropicMessagesTransport)(client);
    expect((await transport.send(request(), signal())).usage).toEqual({ inputTokens: 110, outputTokens: 4, cacheReadTokens: 80, cacheWriteTokens: 20 });
    expect((await transport.send(request(), signal())).usage.inputTokens).toBeNull();
  });
  it("counts Gemini's separately reported thinking as output without inventing missing usage", async () => {
    // A reply of 2 answer and 90 thinking tokens (102 in all with the prompt) was charged 12.
    const body = (usageMetadata: Record<string, unknown>) => ({ candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }], usageMetadata });
    const counts = [{ promptTokenCount: 10, candidatesTokenCount: 2, thoughtsTokenCount: 90, totalTokenCount: 102 }, { promptTokenCount: 10, candidatesTokenCount: 2 },
      { promptTokenCount: 10, candidatesTokenCount: 2, thoughtsTokenCount: 0 }, { promptTokenCount: 10, thoughtsTokenCount: 90 }, { promptTokenCount: 10, candidatesTokenCount: 2, thoughtsTokenCount: "90" }];
    const transport = factory(GeminiNativeTransport)(new ScriptedHttpClient(counts.map((usage) => http(200, body(usage)))));
    const output = [];
    for (let i = 0; i < counts.length; i += 1) output.push((await transport.send(request(), signal())).usage.outputTokens);
    // Present, absent, zero; and with the answer's count missing or the thinking count unreadable, unknown.
    expect(output).toEqual([92, 2, 2, null, null]);
  });
  const messages = [
    { role: "system" as const, content: "Instructions" },
    { role: "user" as const, content: "Look it up" },
    { role: "assistant" as const, content: "", toolCalls: [{ id: "call-1", name: "lookup", arguments: { q: "x" } }] },
    { role: "tool" as const, content: "found", toolCallId: "call-1", toolName: "lookup" },
  ];
  it("addresses Gemini models and encodes native instructions, thinking and tool history", async () => {
    const client = new ScriptedHttpClient([http(200, geminiBody("success"))]);
    await factory(GeminiNativeTransport)(client).send({ ...request(), modelId: "models/fixture-model", messages, effortParams: { thinkingBudget: 128 } }, signal());
    expect(client.requests[0]?.url).toBe("https://compatible.example.test/api/models/fixture-model:generateContent");
    const wire = JSON.parse(JSON.stringify(client.requests[0]?.body)) as Record<string, unknown>;
    expect(wire).toMatchObject({ systemInstruction: { parts: [{ text: "Instructions" }] }, generationConfig: { thinkingConfig: { thinkingBudget: 128 } }, contents: [
      { role: "user", parts: [{ text: "Look it up" }] },
      { role: "model", parts: [{ functionCall: { name: "lookup", args: { q: "x" } } }] },
      { role: "user", parts: [{ functionResponse: { name: "lookup", response: { result: "found" } } }] },
    ] });
    expect(wire).not.toHaveProperty("continuation"); expect(wire).not.toHaveProperty("model");
  });
  it("keeps blocked Gemini responses distinct from malformed responses", async () => {
    const client = new ScriptedHttpClient([http(200, { promptFeedback: { blockReason: "SAFETY" } }), http(200, { candidates: [{ finishReason: "SAFETY" }] })]);
    const transport = factory(GeminiNativeTransport)(client);
    for (let i = 0; i < 2; i += 1) await expect(transport.send({ ...request(), responseSchema: { type: "object" } }, signal())).resolves.toMatchObject({ refusal: "SAFETY", structured: null });
  });
  it("uses Chat Completions scalar effort and snake-case tool identifiers", async () => {
    const client = new ScriptedHttpClient([http(200, chatBody("success"))]);
    await factory(OpenAiChatTransport)(client).send({ ...request(), messages, effortParams: { effort: "high" } }, signal());
    expect(client.requests[0]?.body).toMatchObject({ reasoning_effort: "high", max_completion_tokens: 100, messages: [
      { role: "system" }, { role: "user" }, { tool_calls: [{ id: "call-1", function: { name: "lookup", arguments: '{"q":"x"}' } }] }, { role: "tool", tool_call_id: "call-1" },
    ] });
    expect(client.requests[0]?.body).not.toHaveProperty("continuation");
  });
  it("encodes Responses tool results and reads every text and refusal content block", async () => {
    const client = new ScriptedHttpClient([
      http(200, { output: [{ type: "message", content: [{ type: "output_text", text: "hel" }, { type: "output_text", text: "lo" }] }] }),
      http(200, { output: [{ type: "message", content: [{ type: "refusal", refusal: "cannot comply" }] }] }),
    ]);
    const transport = factory(OpenAiResponsesTransport)(client);
    expect((await transport.send({ ...request(), messages }, signal())).text).toBe("hello");
    expect(client.requests[0]?.body).toMatchObject({ input: [
      { role: "system" }, { role: "user" }, { type: "function_call", call_id: "call-1" }, { type: "function_call_output", call_id: "call-1", output: "found" },
    ], previous_response_id: "previous-1" });
    await expect(transport.send({ ...request(), responseSchema: { type: "object" } }, signal())).resolves.toMatchObject({ refusal: "cannot comply", structured: null });
  });
  it("uses Anthropic output configuration and native tool-result blocks", async () => {
    const client = new ScriptedHttpClient([http(200, anthropicBody("structured"))]);
    await factory(AnthropicMessagesTransport)(client).send({ ...request(), messages, responseSchema: { type: "object" } }, signal());
    expect(client.requests[0]?.body).toMatchObject({ output_config: { format: { type: "json_schema", schema: { type: "object" } } }, messages: [
      { role: "user" }, { role: "assistant", content: [{ type: "tool_use", id: "call-1" }] }, { role: "user", content: [{ type: "tool_result", tool_use_id: "call-1", content: "found" }] },
    ] });
    expect(client.requests[0]?.body).not.toHaveProperty("continuation");
  });
  it("sends effort in output_config with adaptive thinking, caches the prompt, and replays thinking before tool calls", async () => {
    const thinking = { type: "thinking", thinking: "", signature: "sig-1" };
    const client = new ScriptedHttpClient([http(200, { content: [thinking, { type: "tool_use", id: "call-1", name: "lookup", input: { q: "x" } }], stop_reason: "tool_use", usage: {} }), http(200, anthropicBody("success"))]);
    const transport = factory(AnthropicMessagesTransport)(client);
    const first = await transport.send({ ...request(), effortParams: { effort: "xhigh" } }, signal());
    expect(client.requests[0]?.body).toMatchObject({ output_config: { effort: "xhigh" }, thinking: { type: "adaptive" }, cache_control: { type: "ephemeral" } });
    expect(first.toolCalls[0]?.providerState).toEqual({ anthropicThinking: [thinking] });
    await transport.send({ ...request(), messages: [{ role: "user", content: "hello" }, { role: "assistant", content: "", toolCalls: first.toolCalls }, { role: "tool", toolCallId: "call-1", toolName: "lookup", content: "found" }] }, signal());
    expect(client.requests[1]?.body).toMatchObject({ messages: [{ role: "user" }, { role: "assistant", content: [thinking, { type: "tool_use", id: "call-1" }] }, { role: "user" }] });
    expect((client.requests[1]?.body as Record<string, unknown>)["thinking"]).toBeUndefined();
  });
  it("replays a turn that thought between two calls in the order it came, and leaves thinking out once earlier turns were archived", async () => {
    // Fable 5.2, Opus 5.6 and Sonnet 5.6 answer 400 on every account to a thinking block sent back in a conversation that
    // is not the one it was written in (Anthropic's documentation, read December 21, 2026).
    const thinking = (signature: string) => ({ type: "thinking", thinking: "", signature });
    const call = (id: string) => ({ type: "tool_use", id, name: "lookup", input: { q: id } });
    const content = [thinking("sig-1"), { type: "text", text: "Two files." }, call("call-1"), thinking("sig-2"), call("call-2")];
    const client = new ScriptedHttpClient([http(200, { content, stop_reason: "tool_use", usage: {} }), http(200, anthropicBody("success")), http(200, anthropicBody("success"))]);
    const transport = factory(AnthropicMessagesTransport)(client);
    const first = await transport.send(request(), signal());
    expect(first).toMatchObject({ text: "Two files.", toolCalls: [{ id: "call-1", arguments: { q: "call-1" } }, { id: "call-2", arguments: { q: "call-2" } }] });
    const results = first.toolCalls.map(({ id }) => ({ role: "tool" as const, toolCallId: id, toolName: "lookup", content: "found" }));
    // History is kept as JSON between turns.
    const history = JSON.parse(JSON.stringify([{ role: "assistant", content: first.text, toolCalls: first.toolCalls }, ...results])) as TransportRequest["messages"];
    await transport.send({ ...request(), messages: [{ role: "user", content: "hello" }, ...history] }, signal());
    const sent = (index: number) => (client.requests[index]?.body as { messages: { content: unknown }[] }).messages;
    expect(sent(1)[1]?.content).toEqual(content);
    await transport.send({ ...request(), messages: [{ role: "user", content: "hello" }, { role: "user", content: "archived", standsForEarlier: true }, ...history] }, signal());
    expect(sent(2)[1]).toEqual({ role: "user", content: "archived" });
    expect(sent(2)[2]?.content).toEqual([{ type: "text", text: "Two files." }, call("call-1"), call("call-2")]);
  });
  it("marks the cache at the end of the start every call of a stage shares, the call's own text after it, within four marks", async () => {
    // Observed live (November 11, 2026): with only the request's end marked, none of 98 first discovery calls read the
    // instructions and index they all began with; each wrote them again.
    const shared = "{\"layer\":\"locked\"}\n{\"trust\":\"untrusted_repository_data\",\"repositoryIndex\":{\"a.ts\":\"1 line\"}";
    const unit = (path: string): TransportRequest => ({ ...request(), tools: [tool()], effortParams: { effort: "high" },
      messages: [{ role: "system", content: "Audit." }, { role: "user", content: `${shared},"files":[{"path":"${path}"}]}`, sharedStart: shared.length }] });
    const client = new ScriptedHttpClient([http(200, anthropicBody("success")), http(200, anthropicBody("success"))]);
    const transport = factory(AnthropicMessagesTransport)(client);
    for (const path of ["left.ts", "right.ts"]) await transport.send(unit(path), signal());
    const bodies = client.requests.map(({ body }) => body as { tools: unknown; system: unknown; messages: { content: { text: string; cache_control?: unknown }[] }[]; cache_control: unknown });
    for (const [index, body] of bodies.entries()) {
      // The system prompt (with the tools before it), the shared start, and the request's end: three of the four marks.
      expect(JSON.stringify(body).match(/"cache_control"/gu)).toHaveLength(3);
      expect(body.system).toEqual([{ type: "text", text: "Audit.", cache_control: { type: "ephemeral" } }]);
      expect(body.cache_control).toEqual({ type: "ephemeral" });
      const [start, rest] = body.messages[0]?.content ?? [];
      expect(start).toEqual({ type: "text", text: shared, cache_control: { type: "ephemeral" } });
      // What is the call's own comes after the mark, unmarked, and the two blocks are the message as written.
      expect(rest).toEqual({ type: "text", text: `,"files":[{"path":"${index === 0 ? "left.ts" : "right.ts"}"}]}` });
      expect(`${start?.text}${rest?.text}`).toBe(unit(index === 0 ? "left.ts" : "right.ts").messages[1]?.content);
    }
    // Two units of the stage send the same bytes up to the mark: tools, system and the shared start.
    const [left, right] = bodies.map((body) => JSON.stringify({ tools: body.tools, system: body.system, start: body.messages[0]?.content[0] }));
    expect(left).toBe(right);
    expect(JSON.stringify(bodies[0]?.messages[0]?.content[1])).not.toBe(JSON.stringify(bodies[1]?.messages[0]?.content[1]));
  });
  it("keeps the shared start marked on every turn of a tool loop, and sends a message whole where its mark would not hold", async () => {
    const thinking = { type: "thinking", thinking: "", signature: "sig-1" };
    const replies = [{ content: [thinking, { type: "tool_use", id: "call-1", name: "lookup", input: { q: "x" } }], stop_reason: "tool_use", usage: {} }, ...Array.from({ length: 6 }, () => anthropicBody("success"))];
    const client = new ScriptedHttpClient(replies.map((reply) => http(200, reply)));
    const transport = factory(AnthropicMessagesTransport)(client);
    const first = await transport.send({ ...request(), messages: [{ role: "user", content: "shared start, then the unit", sharedStart: 12 }] }, signal());
    await transport.send({ ...request(), messages: [{ role: "user", content: "shared start, then the unit", sharedStart: 12 }, { role: "assistant", content: "", toolCalls: first.toolCalls }, { role: "tool", toolCallId: "call-1", toolName: "lookup", content: "found", sharedStart: 2 }] }, signal());
    const turn = client.requests[1]?.body as { messages: { content: unknown }[] };
    expect(turn.messages[0]?.content).toEqual([{ type: "text", text: "shared start", cache_control: { type: "ephemeral" } }, { type: "text", text: ", then the unit" }]);
    // Only the first message carries a shared start; the tool result is sent as before, and the end mark is the top-level one.
    expect(turn.messages[2]?.content).toEqual([{ type: "tool_result", tool_use_id: "call-1", content: "found" }]);
    expect(JSON.stringify(turn).match(/"cache_control"/gu)).toHaveLength(2);
    // No system prompt, no system mark; a start that is the whole message is one marked block.
    await transport.send({ ...request(), messages: [{ role: "user", content: "all of it", sharedStart: 9 }] }, signal());
    expect(client.requests[2]?.body).toMatchObject({ messages: [{ content: [{ type: "text", text: "all of it", cache_control: { type: "ephemeral" } }] }] });
    expect((client.requests[2]?.body as { system?: unknown }).system).toBeUndefined();
    // Out of range, not a whole number, or through the middle of a surrogate pair: no mark, the text as before.
    for (const [content, sharedStart] of [["hello", 0], ["hello", 6], ["hello", 2.5], ["a\u{1F600}b", 2]] as const) {
      await transport.send({ ...request(), messages: [{ role: "user", content, sharedStart }] }, signal());
      expect((client.requests.at(-1)?.body as { messages: { content: unknown }[] }).messages[0]?.content, `${content} at ${sharedStart}`).toBe(content);
    }
  });
  it("does not retry local encoding failures as network failures", async () => {
    const client = new ScriptedHttpClient([]);
    await expect(factory(GeminiNativeTransport)(client).send({ ...request(), modelId: "../../unsafe" }, signal())).rejects.toMatchObject({ code: "INVALID_REQUEST", retryable: false });
    expect(client.requests).toEqual([]);
  });
});

describe("Retry-After parsing", () => {
  it("accepts delay seconds and HTTP dates but rejects negative and malformed values", () => {
    expect(retryAfterMilliseconds("1.5", 0)).toBe(1_500);
    expect(retryAfterMilliseconds("Thu, 01 Jan 1970 00:00:02 GMT", 1_000)).toBe(1_000);
    expect(retryAfterMilliseconds("-1", 0)).toBeNull();
    expect(retryAfterMilliseconds("tomorrow", 0)).toBeNull();
  });
});

function factory<T extends ProviderTransport>(Constructor: new (
  config: { endpoint: string; apiKeyEnv: string; compatibleProviderName?: string }, client?: HttpClient,
  credential?: (name: string) => string | undefined,
) => T) {
  return (client: HttpClient) => new Constructor({ endpoint: "https://compatible.example.test/api/", apiKeyEnv: "TEST_PROVIDER_KEY", compatibleProviderName: "fixture" }, client, () => "fixture-secret");
}

function request(): TransportRequest {
  return { modelId: "fixture-model", messages: [{ role: "user", content: "hello" }], maximumOutputTokens: 100,
    continuation: "previous-1" };
}
function tool() { return { name: "lookup", description: "Lookup a value", inputSchema: { type: "object" } }; }
function signal() { return new AbortController().signal; }
function http(status: number, body: unknown, headers: Readonly<Record<string, string>> = {}): HttpResponse { return { status, body, headers }; }

class ScriptedHttpClient implements HttpClient {
  readonly requests: HttpRequest[] = [];
  constructor(private readonly responses: readonly HttpResponse[]) {}
  async send(request: HttpRequest): Promise<HttpResponse> {
    this.requests.push(request); const value = this.responses[this.requests.length - 1];
    if (value === undefined) throw new Error("HTTP_SCRIPT_EXHAUSTED"); return value;
  }
}
class WaitingHttpClient implements HttpClient {
  receivedSignal: AbortSignal | null = null;
  async send(request: HttpRequest): Promise<HttpResponse> {
    this.receivedSignal = request.signal;
    return new Promise((_resolve, reject) => request.signal.addEventListener("abort", () => {
      const error = new Error("aborted"); error.name = "AbortError"; reject(error);
    }, { once: true }));
  }
}

type Case = "success" | "structured" | "tool" | "refusal";
function chatBody(kind: Case): unknown {
  const message = kind === "tool" ? { content: null, tool_calls: [{ id: "call-1", function: { name: "lookup", arguments: "{\"q\":\"x\"}" } }] }
    : kind === "refusal" ? { content: null, refusal: "cannot comply" }
    : { content: kind === "structured" ? "{\"ok\":true}" : "hello" };
  return { choices: [{ message }], usage: { prompt_tokens: 10, completion_tokens: 4 }, continuation: "continue-1" };
}
function responsesBody(kind: Case): unknown {
  if (kind === "tool") return { output: [{ type: "function_call", call_id: "call-1", name: "lookup", arguments: "{\"q\":\"x\"}" }], usage: { input_tokens: 10, output_tokens: 4 }, id: "continue-1" };
  return { output_text: kind === "refusal" ? null : kind === "structured" ? "{\"ok\":true}" : "hello",
    refusal: kind === "refusal" ? "cannot comply" : null, usage: { input_tokens: 10, output_tokens: 4 }, id: "continue-1" };
}
function anthropicBody(kind: Case): unknown {
  const content = kind === "tool" ? [{ type: "tool_use", id: "call-1", name: "lookup", input: { q: "x" } }]
    : kind === "refusal" ? [] : [{ type: "text", text: kind === "structured" ? "{\"ok\":true}" : "hello" }];
  return { content, stop_reason: kind === "refusal" ? "refusal" : "end_turn", refusal: "cannot comply",
    usage: { input_tokens: 10, output_tokens: 4 }, continuation: "continue-1" };
}
function geminiBody(kind: Case): unknown {
  const parts = kind === "tool" ? [{ functionCall: { id: "call-1", name: "lookup", args: { q: "x" } } }]
    : kind === "refusal" ? [] : [{ text: kind === "structured" ? "{\"ok\":true}" : "hello" }];
  return { candidates: [{ content: { parts }, finishReason: kind === "refusal" ? "SAFETY" : "STOP", safetyMessage: "cannot comply" }],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 4 }, continuation: "continue-1" };
}

describe("Google quota classification", () => {
  const exhausted = (quotaId: string, quotaValue: string) => ({ error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "You exceeded your current quota, please check your plan and billing details.",
    details: [{ "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations: [{ quotaId, quotaValue }] }, { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "21s" }] } });
  it("treats per-minute throttles as retryable even at zero and a daily limit as QUOTA", async () => {
    const transport = factory(GeminiNativeTransport)(new ScriptedHttpClient([
      http(429, exhausted("GenerateRequestsPerMinutePerProjectPerModel-FreeTier", "5")),
      http(429, exhausted("GenerateRequestsPerDayPerProjectPerModel-FreeTier", "20")),
      http(429, exhausted("GenerateRequestsPerMinutePerProjectPerModel-FreeTier", "0")),
    ]));
    await expect(transport.send(request(), signal())).rejects.toMatchObject({ code: "RATE_LIMIT", retryable: true, retryAfterMs: 21_000 });
    await expect(transport.send(request(), signal())).rejects.toMatchObject({ code: "QUOTA", retryable: false });
    await expect(transport.send(request(), signal())).rejects.toMatchObject({ code: "RATE_LIMIT", retryable: true, retryAfterMs: 21_000 });
  });
});

describe("provider round-trip state on tool calls", () => {
  it("echoes Gemini thought signatures natively and through the OpenAI-compatible endpoint, and sends standard JSON Schema", async () => {
    const native = new ScriptedHttpClient([http(200, { candidates: [{ content: { parts: [{ functionCall: { id: "c1", name: "lookup", args: { q: "x" } }, thoughtSignature: "sig-native" }] }, finishReason: "STOP" }], usageMetadata: {} }), http(200, geminiBody("success"))]);
    const gemini = factory(GeminiNativeTransport)(native);
    const schema = { type: "object", properties: { q: { type: "string" } }, required: ["q"], additionalProperties: false };
    const first = await gemini.send({ ...request(), tools: [{ ...tool(), inputSchema: schema }], responseSchema: schema }, signal());
    expect(first.toolCalls[0]).toEqual({ id: "c1", name: "lookup", arguments: { q: "x" }, providerState: { thoughtSignature: "sig-native" } });
    const sent = native.requests[0]?.body as { tools: { functionDeclarations: Record<string, unknown>[] }[]; generationConfig: Record<string, unknown> };
    expect(sent.tools[0]?.functionDeclarations[0]).toMatchObject({ parametersJsonSchema: schema }); expect(sent.tools[0]?.functionDeclarations[0]).not.toHaveProperty("parameters");
    expect(sent.generationConfig).toMatchObject({ responseJsonSchema: schema }); expect(sent.generationConfig["responseSchema"]).toBeUndefined();
    await gemini.send({ ...request(), messages: [{ role: "user", content: "q" }, { role: "assistant", content: "", toolCalls: first.toolCalls }, { role: "tool", toolCallId: "c1", toolName: "lookup", content: "r" }] }, signal());
    expect(JSON.stringify(native.requests[1]?.body)).toContain('"thoughtSignature":"sig-native"');

    const extra = { google: { thought_signature: "sig-chat" } };
    const compatible = new ScriptedHttpClient([http(200, { choices: [{ finish_reason: "tool_calls", message: { content: null, tool_calls: [{ id: "c2", type: "function", function: { name: "lookup", arguments: "{\"q\":\"y\"}" }, extra_content: extra }] } }], usage: {} }), http(200, chatBody("success"))]);
    const chat = factory(OpenAiChatTransport)(compatible);
    const called = await chat.send({ ...request(), tools: [tool()] }, signal());
    expect(called.toolCalls[0]?.providerState).toEqual({ extra_content: extra });
    await chat.send({ ...request(), messages: [{ role: "user", content: "q" }, { role: "assistant", content: "", toolCalls: called.toolCalls }, { role: "tool", toolCallId: "c2", toolName: "lookup", content: "r" }] }, signal());
    expect((compatible.requests[1]?.body as { messages: { tool_calls?: unknown[] }[] }).messages[1]?.tool_calls?.[0]).toMatchObject({ id: "c2", extra_content: extra });
  });
});

describe("Gemini finish reasons", () => {
  const partial = { parts: [{ text: "unfinished" }] };
  const answer = (finishReason: string | undefined, content?: unknown) => http(200, {
    candidates: [{ finishReason, content }], usageMetadata: { promptTokenCount: 30, candidatesTokenCount: 8 },
  });
  for (const [reason, retryable] of [["MALFORMED_FUNCTION_CALL", true], ["UNEXPECTED_TOOL_CALL", true], ["OTHER", true], ["LANGUAGE", false], ["NEW_REASON", false]] as const) {
    it.each([undefined, {}, partial])("rejects " + reason + " with content %j", async (content) => {
      const transport = factory(GeminiNativeTransport)(new ScriptedHttpClient([answer(reason, content)]));
      await expect(transport.send(request(), signal())).rejects.toMatchObject({ code: "MALFORMED_RESPONSE", retryable,
        message: expect.stringContaining(reason), usage: { inputTokens: 30, outputTokens: 8 } });
    });
  }
  it("preserves normal stops, absent reasons, output limits and refusals", async () => {
    const safety = ["SAFETY", "RECITATION", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII", "IMAGE_SAFETY"];
    const transport = factory(GeminiNativeTransport)(new ScriptedHttpClient([answer("STOP", partial), answer(undefined, partial), answer("MAX_TOKENS", partial), ...safety.map((reason) => answer(reason))]));
    for (let i = 0; i < 2; i++) expect((await transport.send(request(), signal())).text).toBe("unfinished");
    await expect(transport.send(request(), signal())).rejects.toMatchObject({ code: "OUTPUT_LIMIT" });
    for (const reason of safety) expect((await transport.send(request(), signal())).refusal).toBe(reason);
  });
});

it.each([
  { violations: [{ quotaId: "RequestsPerSecond" }] },
  { violations: [{ quotaId: "RequestsPerMinute", quotaValue: "0" }] },
  { violations: [{ quotaId: "RequestsPerHour" }], long: true },
  { violations: [{ quotaId: "RequestsPerWeek" }], long: true },
  { violations: [{ quotaId: "RequestsPerMonth" }], long: true },
  { violations: [{ quotaId: "RequestsPerMinute" }, null, { quotaId: "RequestsPerDayPerProject" }], long: true },
  { violations: [{ quotaId: "RequestsPerDaylight" }] },
  { violations: [{ quotaId: ["PerDay"] }] },
  { violations: [{}, { quotaId: "unrecognized" }] },
  { violations: [null, 7, "bad", []] },
  { violations: undefined },
])("requires a recognized long quota window in $violations", async ({ violations, long }) => {
  const details = [{ "@type": "google.rpc.QuotaFailure", violations }, { "@type": "google.rpc.RetryInfo", retryDelay: "2.5s" }];
  const transport = factory(GeminiNativeTransport)(new ScriptedHttpClient([http(429, { error: { details } })]));
  await expect(transport.send(request(), signal())).rejects.toMatchObject(long
    ? { code: "QUOTA", retryable: false }
    : { code: "RATE_LIMIT", retryable: true, retryAfterMs: 2500 });
});

describe("Responses completion", () => {
  const send = (fields: Record<string, unknown>) => factory(OpenAiResponsesTransport)(new ScriptedHttpClient([
    http(200, { usage: { input_tokens: 10, output_tokens: 2 }, output: [], ...fields }),
  ])).send(request(), signal());

  it.each([
    ["failed", "server_error", "HTTP", true],
    ["failed", "rate_limit_exceeded", "RATE_LIMIT", true],
    ["failed", "invalid_request", "HTTP", false],
    ["cancelled", null, "MALFORMED_RESPONSE", false],
    ["queued", null, "MALFORMED_RESPONSE", false],
    ["in_progress", null, "MALFORMED_RESPONSE", false],
    ["unknown", null, "MALFORMED_RESPONSE", false],
    ["incomplete", null, "MALFORMED_RESPONSE", false],
  ] as const)("rejects %s (%s) and preserves usage", async (status, reason, code, retryable) => {
    const error = { code: reason, message: "unavailable fixture-secret" };
    const call = send({ status, error });
    await expect(call).rejects.toMatchObject({ code, retryable, usage: { inputTokens: 10, outputTokens: 2 } });
    if (status === "failed") await expect(call).rejects.toThrow("unavailable <redacted>");
  });

  it("returns only a refusal when content filtering interrupted output", async () => {
    await expect(send({ status: "incomplete", incomplete_details: { reason: "content_filter" }, output_text: "partial",
      output: [{ type: "function_call", name: "discard" }] })).resolves.toMatchObject({ refusal: "content_filter", text: null, toolCalls: [], usage: { outputTokens: 2 } });
  });

  it.each(["message", "function_call"])("rejects incomplete %s even with completed top-level status", async (type) => {
    await expect(send({ status: "completed", output_text: "partial", output: [{ type, status: "incomplete" }] }))
      .rejects.toMatchObject({ code: "MALFORMED_RESPONSE", retryable: false, usage: { outputTokens: 2 } });
  });

  it.each([{}, { status: "completed" }])("accepts completed or omitted status %j", async (fields) => {
    await expect(send({ ...fields, output: [{ ...fields, type: "message", content: [{ type: "output_text", text: "done" }] }] }))
      .resolves.toMatchObject({ text: "done" });
  });
});

it.each(["chat", "responses"])("keeps %s text and sibling calls beside invalid JSON arguments", async (kind) => {
  const calls = ["", "  ", '{"broken":', '{"q":"ok"}'].map((args, i) => ({ id: "id-" + i, name: "lookup", arguments: args }));
  const body = kind === "chat" ? { choices: [{ message: { content: "keep", tool_calls: calls.map(({ id, ...fn }) => ({ id, function: fn })) } }] }
    : { output_text: "keep", output: calls.map(({ id, ...fn }) => ({ type: "function_call", call_id: id, ...fn })) };
  const client = new ScriptedHttpClient([http(200, body), http(200, kind === "chat" ? chatBody("success") : responsesBody("success"))]);
  const transport = factory(kind === "chat" ? OpenAiChatTransport : OpenAiResponsesTransport)(client);
  const first = await transport.send(request(), signal());
  expect(first.text).toBe("keep");
  expect(first.toolCalls.map((call) => call.id)).toEqual(calls.map((call) => call.id));
  expect(first.toolCalls.map((call) => call.arguments)).toEqual([{}, {}, false, { q: "ok" }]);
  await transport.send({ ...request(), messages: [{ role: "assistant", content: "keep", toolCalls: first.toolCalls },
    ...calls.map(({ id }) => ({ role: "tool" as const, toolCallId: id, content: id === "id-2" ? "INVALID_ARGUMENTS" : "ok" }))] }, signal());
  const wire = JSON.stringify(client.requests[1]?.body);
  expect(wire).not.toContain("broken");
  expect(wire.match(/"arguments":"\{\}"/gu)).toHaveLength(3);
  expect(wire.match(/"id-2"/gu)).toHaveLength(2);
  expect(wire).toContain("INVALID_ARGUMENTS");
});

it("replays encrypted Responses items in order only on their original route", async () => {
  const first = { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "opaque-one" };
  const second = { ...first, id: "rs_2", encrypted_content: "opaque-two" };
  const call = (call_id: string) => ({ type: "function_call", call_id, name: "lookup", arguments: "{}" });
  const output = [first, call("a"), second, call("b")];
  const client = new ScriptedHttpClient([http(200, { output: [...output, { type: "reasoning", id: "no-ciphertext", summary: [] }] }),
    http(200, responsesBody("success")), http(200, responsesBody("success")), http(200, responsesBody("success"))]);
  const transport = factory(OpenAiResponsesTransport)(client);
  const initial = { modelId: "fixture-model", messages: request().messages, maximumOutputTokens: 100, responseScope: "one" };
  const turn = await transport.send({ ...initial, effortParams: { effort: "high" } }, signal());
  const results = ["a", "b"].map((toolCallId) => ({ role: "tool" as const, content: "ok", toolCallId }));
  const messages = [{ role: "assistant" as const, content: "", toolCalls: turn.toolCalls }, ...results];
  await transport.send({ ...initial, messages }, signal());
  const wire = client.requests[1]?.body as { input: unknown[] };
  expect(wire.input).toEqual([...output, ...results.map(({ toolCallId }) => ({ type: "function_call_output", call_id: toolCallId, output: "ok" }))]);
  expect(client.requests[0]?.body).toMatchObject({ store: false, include: ["reasoning.encrypted_content"] });
  expect(wire).not.toHaveProperty("include");
  await transport.send({ ...initial, responseScope: "two", messages }, signal());
  expect(JSON.stringify(client.requests[2]?.body)).not.toContain("opaque-");
  await transport.send({ ...initial, messages: JSON.parse(JSON.stringify(messages).replace("opaque-one", "changed")) }, signal());
  expect(JSON.stringify(client.requests[3]?.body)).not.toContain("changed");
  const other = new ScriptedHttpClient([http(200, responsesBody("success"))]);
  await new OpenAiResponsesTransport({ endpoint: "https://other.example", apiKeyEnv: "OTHER" }, other, () => "fixture").send({ ...initial, messages }, signal());
  expect(JSON.stringify(other.requests[0]?.body)).not.toContain("opaque-");
  const fallback = new ScriptedHttpClient([http(200, chatBody("success"))]);
  await factory(OpenAiChatTransport)(fallback).send({ ...initial, messages }, signal());
  expect(JSON.stringify(fallback.requests[0]?.body)).not.toContain("opaque-");
});

describe.each(["chat", "responses"])("%s tool call fields", (kind) => {
  const send = (fields: Record<string, unknown>) => {
    const { id, ...fn } = fields;
    const body = kind === "chat" ? { choices: [{ message: { tool_calls: [{ id, function: fn }] } }] }
      : { output: [{ type: "function_call", call_id: id, ...fn }] };
    return factory(kind === "chat" ? OpenAiChatTransport : OpenAiResponsesTransport)(new ScriptedHttpClient([http(200, body)])).send(request(), signal());
  };
  const valid = { id: "call", name: "lookup", arguments: "{}" };
  it.each([
    ["arguments", undefined], ["arguments", null], ["arguments", { value: "private-marker" }],
    ["id", undefined], ["id", ""], ["id", "  "], ["id", 4],
    ["name", undefined], ["name", ""], ["name", "  "], ["name", false],
  ] as const)("rejects malformed %s (%j) before dispatch", async (field, value) => {
    const fields: Record<string, unknown> = { ...valid, arguments: '{"q":"private-marker"}' };
    if (value === undefined) delete fields[field];
    else fields[field] = value;
    const result = send(fields);
    await expect(result).rejects.toMatchObject({ code: "MALFORMED_RESPONSE", retryable: false, message: expect.stringContaining(field) });
    await expect(result).rejects.not.toThrow("private-marker");
  });
  it("accepts an empty object encoded as a string", async () => {
    await expect(send(valid)).resolves.toMatchObject({ toolCalls: [{ id: "call", name: "lookup", arguments: {} }] });
  });
});

describe("Chat completion finish reasons", () => {
  const send = (finish_reason: string | undefined, message: Record<string, unknown>) => {
    const client = new ScriptedHttpClient([http(200, { id: "run", choices: [{ finish_reason, message }], usage: { prompt_tokens: 3, completion_tokens: 7 } })]);
    return factory(OpenAiChatTransport)(client).send({ ...request(), responseSchema: { type: "object" } }, signal());
  };
  it.each([null, '{"partial":', '{"valid":true}'])("refuses filtered content %j without parsing it", async (content) => {
    await expect(send("content_filter", { content })).resolves.toMatchObject({ refusal: "content_filter", text: null, structured: null, toolCalls: [], usage: { inputTokens: 3, outputTokens: 7 } });
  });
  it("preserves the refusal and discards partial calls before validation", async () => {
    await expect(send("content_filter", { refusal: "blocked", tool_calls: [{ id: "a", function: {} }] })).resolves.toMatchObject({ refusal: "blocked", toolCalls: [] });
  });
  it("fails an explicit provider error even when the content parses", async () => {
    await expect(send("error", { content: "{}" })).rejects.toMatchObject({ code: "HTTP", retryable: false, usage: { outputTokens: 7 } });
  });
  it.each([undefined, "custom", "stop", "function_call", "tool_calls"])("keeps compatible finish reason %s", async (reason) => {
    await expect(send(reason, { content: "{}" })).resolves.toMatchObject({ structured: {}, refusal: null });
  });
});
