import { Agent } from "undici";
import { OpenAiResponsesTransport } from "../../src/transports/openai-responses.js";
import { createServer } from "node:http";
import { once } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import { FetchHttpClient } from "../../src/transport-contract.js";
import { AnthropicMessagesTransport } from "../../src/transports/anthropic-messages.js";
import { GeminiNativeTransport } from "../../src/transports/gemini-native.js";
import { OpenAiChatTransport } from "../../src/transports/openai-chat.js";
import { BatchHttp } from "../../src/batch/http.js";
import { checkApiKey } from "../../src/key-check.js";

const request = { modelId: "fixture", messages: [{ role: "user" as const, content: "test" }], maximumOutputTokens: 10 };
const credential = () => "fixture";
const config = { endpoint: "https://fixture.invalid/", apiKeyEnv: "TEST" };
afterEach(() => { vi.unstubAllGlobals(); });

it("retries a socket cut after 200 headers for Gemini, OpenAI and text reads", async () => {
  const server = createServer((req, res) => {
    req.resume();
    res.writeHead(200, { "content-length": 100 });
    res.write('{"partial":');
    setTimeout(() => res.destroy(), 40);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing address");
    const endpoint = "http://127.0.0.1:" + address.port;
    for (const Transport of [GeminiNativeTransport, OpenAiChatTransport]) {
      const transport = new Transport({ ...config, endpoint }, undefined, credential);
      await expect.soft(transport.send(request, new AbortController().signal)).rejects.toMatchObject({
        code: "HTTP", retryable: true, evidence: { consumption: "unknown" },
      });
    }
    await expect(new FetchHttpClient().send({ url: endpoint, method: "GET", headers: {}, signal: new AbortController().signal,
      body: null, responseEncoding: "text" })).rejects.toThrow();
  } finally { server.closeAllConnections(); server.close(); }
});

const gemini = () => new GeminiNativeTransport(config, undefined, credential);
function lost(status: number) {
  return new Response(new ReadableStream({ start(controller) { controller.error(new Error("cut")); } }), { status });
}
it("keeps complete invalid JSON final", async () => {
  vi.stubGlobal("fetch", async () => new Response("invalid"));
  await expect(gemini().send(request, new AbortController().signal)).rejects.toMatchObject({ code: "MALFORMED_RESPONSE", retryable: false });
});
it("keeps an unreadable HTTP rejection classified by status", async () => {
  vi.stubGlobal("fetch", async () => lost(401));
  await expect(gemini().send(request, new AbortController().signal)).rejects.toMatchObject({ code: "AUTH" });
});
it("retains the metadata and batch callers' null-body semantics", async () => {
  vi.stubGlobal("fetch", async () => lost(200));
  const batch = new BatchHttp(config, () => ({}), { credential });
  await expect(batch.call({ path: "batches", billable: true }, new AbortController().signal)).resolves.toBeNull();
  await expect(checkApiKey({ ...config, transport: "openai-chat", apiKeyEnvVar: "TEST" }, ["one"], { credential }))
    .resolves.toMatchObject({ state: "unchecked", detail: "HTTP 200" });
});
it("reports cancellation while reading", async () => {
  const abort = new AbortController();
  vi.stubGlobal("fetch", async () => new Response(new ReadableStream({ pull(controller) {
    abort.abort(); controller.error(new Error("cut"));
  } }, { highWaterMark: 0 })));
  await expect(gemini().send(request, abort.signal)).rejects.toMatchObject({ code: "CANCELLED", retryable: false });
});
it.each([true, false])("cancels malformed SSE and releases its lock even if cancellation hangs (%s)", async (hang) => {
  const cancel = vi.fn(() => hang ? new Promise<void>(() => {}) : Promise.reject(new Error("secondary failure")));
  const stream = new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode("data: invalid\n\n")); }, cancel });
  vi.stubGlobal("fetch", async () => new Response(stream, { headers: { "content-type": "text/event-stream" } }));
  const transport = new AnthropicMessagesTransport(config, undefined, credential);
  await expect(transport.send(request, new AbortController().signal)).rejects.toMatchObject({
    code: "HTTP", retryable: true, message: expect.stringMatching(/JSON|Unexpected token/u),
  });
  expect(cancel).toHaveBeenCalledOnce();
  expect(stream.locked).toBe(false);
});

it("uses one dedicated dispatcher only for whole-body model requests", async () => {
  const dispatchers: unknown[] = [];
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit & { dispatcher?: unknown }) => {
    dispatchers.push(init.dispatcher);
    return new Response("{}", { status: 401 });
  });
  for (const Transport of [OpenAiChatTransport, OpenAiResponsesTransport, GeminiNativeTransport, AnthropicMessagesTransport]) {
    await expect(new Transport(config, undefined, credential).send(request, AbortSignal.timeout(5000))).rejects.toMatchObject({ code: "AUTH" });
  }
  await new FetchHttpClient().send({ url: config.endpoint, body: {}, headers: {}, signal: AbortSignal.timeout(5000) });
  expect(dispatchers[0]).toBeDefined();
  expect(dispatchers[1]).toBe(dispatchers[0]);
  expect(dispatchers[2]).toBe(dispatchers[0]);
  expect(dispatchers.slice(3)).toEqual([undefined, undefined]);
});

it.each(["headers", "body"])("waits for slow %s until the stage signal aborts", async (phase) => {
  const server = createServer((req, res) => {
    req.resume();
    if (phase === "body") res.flushHeaders();
    const timer = setTimeout(() => res.end(JSON.stringify({ choices: [{ message: { content: "ok" } }] })), 1800);
    res.once("close", () => clearTimeout(timer));
  });
  const short = new Agent({ headersTimeout: 50, bodyTimeout: 50 });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing address");
    const local = { ...config, endpoint: "http://127.0.0.1:" + address.port };
    const control = new OpenAiChatTransport(local, new FetchHttpClient("throw", short), credential);
    const production = new OpenAiChatTransport(local, undefined, credential);
    await Promise.all([
      expect(control.send(request, AbortSignal.timeout(5000))).rejects.toMatchObject({ code: "HTTP", retryable: true }),
      expect(production.send(request, AbortSignal.timeout(5000))).resolves.toMatchObject({ text: "ok" }),
      expect(production.send(request, AbortSignal.timeout(150))).rejects.toMatchObject({ code: "CANCELLED" }),
    ]);
  } finally {
    server.closeAllConnections();
    server.close();
    await short.destroy();
  }
});
