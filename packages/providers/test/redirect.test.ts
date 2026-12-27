import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { expect, it } from "vitest";
import { BatchHttp } from "../src/batch/http.js";
import { checkApiKey } from "../src/key-check.js";
import { anthropicMessagesCodec } from "../src/transports/anthropic-messages.js";
import { geminiNativeCodec } from "../src/transports/gemini-native.js";
import { JsonProtocolTransport } from "../src/transports/json-transport.js";

async function listen(server: Server): Promise<string> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing test port");
  return "http://127.0.0.1:" + address.port;
}

it("rejects provider redirects during preflight, generation and batch submission", async () => {
  const credential = () => "fixture-only-key";
  let hits = 0;
  const target = createServer((_, res) => { hits++; res.end("{}"); });
  const source = createServer();
  try {
    const location = await listen(target) + "/?key=" + credential();
    source.on("request", (req, res) => {
      req.resume();
      res.writeHead(307, { location });
      res.end(JSON.stringify({ error: { message: location } }));
    });
    const endpoint = await listen(source);
    const config = { endpoint, apiKeyEnv: "TEST_KEY" };
    const signal = new AbortController().signal;
    for (const codec of [anthropicMessagesCodec, geminiNativeCodec]) {
      const check = await checkApiKey({ endpoint, apiKeyEnvVar: config.apiKeyEnv, transport: codec.id }, ["model"], { credential });
      expect(hits).toBe(0);
      expect(check).toMatchObject({ state: "unchecked", detail: "HTTP 307" });
      const transport = new JsonProtocolTransport(config, codec, undefined, credential);
      const request = { modelId: "model", messages: [{ role: "user" as const, content: "hello" }], maximumOutputTokens: 10 };
      await expect(transport.send(request, signal)).rejects.toThrow(/HTTP 307$/u);
      const batch = new BatchHttp(config, codec.authHeaders, { credential });
      await expect(batch.call({ path: "submit", billable: true }, signal)).rejects.toThrow(/HTTP 307$/u);
      expect(hits).toBe(0);
    }
  } finally {
    source.close();
    target.close();
  }
});
