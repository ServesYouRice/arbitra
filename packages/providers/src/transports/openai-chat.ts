import { encodeOpenAiArguments, parseOpenAiArguments, TransportError, type HttpClient, type TransportConfiguration } from "../transport-contract.js";
import { JsonProtocolTransport, assertOutputComplete, array, number, object, response, string, toolCallField, type ProtocolCodec } from "./json-transport.js";

const codec: ProtocolCodec = {
  id: "openai-chat", path: "chat/completions",
  authHeaders: (key) => ({ authorization: `Bearer ${key}` }),
  encode: (request) => ({ model: request.modelId, messages: request.messages.map((message) => {
    if (message.role === "tool" && !message.toolCallId) throw new Error("TOOL_CALL_ID_REQUIRED");
    return { role: message.role, content: message.content,
      tool_call_id: message.role === "tool" ? message.toolCallId : undefined,
      tool_calls: message.toolCalls?.map((call) => ({ type: "function", id: call.id, function: { name: call.name, arguments: encodeOpenAiArguments(call.arguments) }, ...chatExtraContent(call.providerState) })) };
  }), max_completion_tokens: request.maximumOutputTokens,
    tools: request.tools?.map((tool) => ({ type: "function", function: { name: tool.name, description: tool.description, parameters: tool.inputSchema } })),
    response_format: request.responseSchema === undefined ? undefined : { type: "json_schema", json_schema: { name: "response", strict: true, schema: request.responseSchema } },
    reasoning_effort: request.effortParams?.["reasoning_effort"] ?? request.effortParams?.["effort"] }),
  parse(body, request, headers) {
    const root = object(body, "openai-chat response");
    const choice = object(array(root["choices"])[0], "choice");
    assertOutputComplete(choice["finish_reason"] === "length");
    // A bare error has no retryable server or rate-limit classification.
    if (choice["finish_reason"] === "error") throw new TransportError("HTTP", "Chat completion failed", false);
    if (choice["finish_reason"] === "content_filter") {
      // Filtered output can contain partial tool calls. Never parse or dispatch them.
      const refusal = string(object(choice["message"] ?? {}, "message")["refusal"]);
      return response(request, { refusal: refusal?.trim() ? refusal : "content_filter", usage: codec.usage(body),
        requestId: headers["x-request-id"] ?? string(root["id"]) ?? null });
    }
    const message = object(choice["message"], "message");
    const text = string(message["content"]);
    const calls = array(message["tool_calls"]).map((item) => {
      const call = object(item, "tool call"); const fn = object(call["function"], "tool function");
      const args = parseOpenAiArguments(toolCallField(fn["arguments"], "arguments"));
      // Compatible services attach round-trip data here (Gemini: extra_content.google.thought_signature).
      const extra = call["extra_content"];
      return { id: toolCallField(call["id"], "id"), name: toolCallField(fn["name"], "name"), arguments: args, ...(extra !== null && typeof extra === "object" ? { providerState: { extra_content: extra } } : {}) };
    });
    return response(request, { text, toolCalls: calls, refusal: string(message["refusal"]), usage: codec.usage(body),
      // Compatible services (observed live: Gemini's OpenAI endpoint, P13) send no x-request-id; the completion id is their identity.
      requestId: headers["x-request-id"] ?? string(root["id"]) ?? null });
  },
  usage(body) {
    const usage = object(object(body, "openai-chat response")["usage"] ?? {}, "usage");
    return { inputTokens: number(usage["prompt_tokens"]), outputTokens: number(usage["completion_tokens"]),
      cacheReadTokens: number(object(usage["prompt_tokens_details"] ?? {}, "details")["cached_tokens"]) };
  },
};
function chatExtraContent(state: unknown): { extra_content?: unknown } {
  const extra = state !== null && typeof state === "object" ? (state as Record<string, unknown>)["extra_content"] : undefined;
  return extra !== null && typeof extra === "object" ? { extra_content: extra } : {};
}
export class OpenAiChatTransport extends JsonProtocolTransport {
  constructor(config: TransportConfiguration, client?: HttpClient, credential?: (name: string) => string | undefined) { super(config, codec, client, credential); }
}
