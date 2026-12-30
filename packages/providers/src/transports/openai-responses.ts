import { encodeOpenAiArguments, parseOpenAiArguments, TransportError, type HttpClient, type TransportConfiguration } from "../transport-contract.js";
import { JsonProtocolTransport, assertOutputComplete, array, number, object, response, string, type ProtocolCodec } from "./json-transport.js";

export const openAiResponsesCodec: ProtocolCodec = {
  id: "openai-responses", path: "responses", authHeaders: (key) => ({ authorization: `Bearer ${key}` }),
  encode: (request) => ({ model: request.modelId, input: request.messages.flatMap((message): readonly unknown[] => {
    if (message.role === "tool") {
      if (!message.toolCallId) throw new Error("TOOL_CALL_ID_REQUIRED");
      return [{ type: "function_call_output", call_id: message.toolCallId, output: message.content }];
    }
    return [...(message.content === "" && message.toolCalls?.length ? [] : [{ role: message.role, content: message.content }]),
      ...(message.toolCalls ?? []).map((call) => ({ type: "function_call", call_id: call.id, name: call.name, arguments: encodeOpenAiArguments(call.arguments) }))];
  }), max_output_tokens: request.maximumOutputTokens,
    tools: request.tools?.map((tool) => ({ type: "function", name: tool.name, description: tool.description, parameters: tool.inputSchema })),
    text: request.responseSchema === undefined ? undefined : { format: { type: "json_schema", name: "response", strict: true, schema: request.responseSchema } },
    reasoning: request.effortParams, store: request.continuationEnabled ?? (request.continuation !== undefined), previous_response_id: request.continuation }),
  parse(body, request, headers, redact) {
    const root = object(body, "openai-responses response");
    const status = root["status"];
    if (status === "incomplete") {
      const reason = object(root["incomplete_details"] ?? {}, "incomplete details")["reason"];
      assertOutputComplete(reason === "max_output_tokens");
      if (reason === "content_filter") {
        return response(request, { refusal: "content_filter", usage: openAiResponsesCodec.usage(body), requestId: headers["x-request-id"] ?? null });
      }
    }
    if (status === "failed") {
      const error = object(root["error"] ?? {}, "response error");
      const code = error["code"];
      const limited = code === "rate_limit_exceeded";
      // Batch parsing has no credential in scope. Never copy an unmasked diagnostic into its item failure.
      const detail = redact?.(string(error["message"]) ?? "");
      throw new TransportError(limited ? "RATE_LIMIT" : "HTTP", "OpenAI response failed" + (detail ? ": " + detail : ""),
        limited || code === "server_error");
    }
    if (status !== undefined && status !== "completed") {
      throw new TransportError("MALFORMED_RESPONSE", "OpenAI response did not complete", false);
    }
    if (!Array.isArray(root["output"]) && typeof root["output_text"] !== "string" && typeof root["refusal"] !== "string") {
      throw new Error("openai-responses response has no output");
    }
    const convenienceText = string(root["output_text"]);
    let text: string | null = null; let refusal = string(root["refusal"]); const calls = [];
    for (const item of array(root["output"])) {
      const value = object(item, "output item");
      if ((value["type"] === "message" || value["type"] === "function_call")
        && value["status"] !== undefined && value["status"] !== "completed") {
        throw new TransportError("MALFORMED_RESPONSE", "OpenAI output item did not complete", false);
      }
      if (value["type"] === "function_call") {
        const raw = string(value["arguments"]) ?? "{}";
        calls.push({ id: string(value["call_id"]) ?? "", name: string(value["name"]) ?? "", arguments: parseOpenAiArguments(raw) });
      }
      if (value["type"] === "message") {
        for (const item of array(value["content"])) {
          const part = object(item, "message content");
          if (part["type"] === "output_text" && typeof part["text"] === "string") text = `${text ?? ""}${part["text"]}`;
          if (part["type"] === "refusal") refusal = string(part["refusal"]) ?? "refused";
        }
      }
    }
    return response(request, { text: text ?? convenienceText, toolCalls: calls, refusal, continuation: string(root["id"]),
      usage: openAiResponsesCodec.usage(body), requestId: headers["x-request-id"] ?? null });
  },
  usage(body) {
    const usage = object(object(body, "openai-responses response")["usage"] ?? {}, "usage");
    return { inputTokens: number(usage["input_tokens"]), outputTokens: number(usage["output_tokens"]),
      cacheReadTokens: number(object(usage["input_tokens_details"] ?? {}, "input details")["cached_tokens"]) };
  },
};
export class OpenAiResponsesTransport extends JsonProtocolTransport {
  constructor(config: TransportConfiguration, client?: HttpClient, credential?: (name: string) => string | undefined) { super(config, openAiResponsesCodec, client, credential); }
}
