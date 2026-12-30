import { expect, it } from "vitest";
import { type HttpClient, TransportError } from "../../src/transport-contract.js";
import { AnthropicMessagesTransport } from "../../src/transports/anthropic-messages.js";
import { GeminiNativeTransport } from "../../src/transports/gemini-native.js";
import { BatchHttp } from "../../src/batch/http.js";

const config = { endpoint: "https://fixture.invalid/", apiKeyEnv: "TEST" };
const key = "opaque-needle-93$value";
const credential = () => key;
const request = { modelId: "fixture", messages: [{ role: "user" as const, content: "test" }], maximumOutputTokens: 10 };
const signal = new AbortController().signal;
const client = (status: number, body: unknown): HttpClient => ({ async send() { return { status, body, headers: {} }; } });

async function check(call: Promise<unknown>, code: string) {
  const error: unknown = await call.catch((reason: unknown) => reason);
  expect(error).toMatchObject({ code });
  expect(error).not.toHaveProperty("cause");
  const message = (error as Error).message;
  expect(message).not.toMatch(/opaque|needle|knownPattern/u);
  expect(message.length).toBeLessThan(850);
  return message;
}

it("masks credentials in HTTP fields, including across the message limit", async () => {
  const http = client(401, { error: { type: key, status: key, code: key, message: "x".repeat(231) + key } });
  expect(await check(new GeminiNativeTransport(config, http, credential).send(request, signal), "AUTH")).toContain("<redacted>");
  await check(new BatchHttp(config, () => ({}), { credential, client: http }).call({ path: "test", billable: false }, signal), "AUTH");
});

it("masks quota identifiers and values before truncation", async () => {
  const http = client(429, { error: { details: [{ violations: [{ quotaId: key, quotaValue: key }] }] } });
  expect(await check(new GeminiNativeTransport(config, http, credential).send(request, signal), "RATE_LIMIT")).toContain("[quota");
});

it("masks a stream error type and both key formats before cutting the message", async () => {
  const http = client(200, [{ type: "error", error: { type: key, message: "sk-knownPattern " + "x".repeat(330) + key } }]);
  expect(await check(new AnthropicMessagesTransport(config, http, credential).send(request, signal), "HTTP")).toContain("anthropic stream error");
});

it("masks an unknown finish reason before normalizing and shortening it", async () => {
  const http = client(200, { candidates: [{ finishReason: "x".repeat(56) + key }] });
  await check(new GeminiNativeTransport(config, http, credential).send(request, signal), "MALFORMED_RESPONSE");
});

it("does not chain a raw client failure or expose its message", async () => {
  const http: HttpClient = { async send() { throw new TransportError("HTTP", key, true, 123); } };
  await check(new GeminiNativeTransport(config, http, credential).send(request, signal), "HTTP");
});
