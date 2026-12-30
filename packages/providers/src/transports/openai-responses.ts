import { createHash } from "node:crypto";
import { encodeOpenAiArguments, parseOpenAiArguments, TransportError, type HttpClient, type TransportConfiguration, type TransportMessage, type TransportRequest, type TransportToolCall } from "../transport-contract.js";
import { JsonProtocolTransport, assertOutputComplete, array, number, object, response, string, toolCallField, type ProtocolCodec } from "./json-transport.js";

// Keep only positions for text and calls. Replay those from the redacted history,
// and omit opaque items if their encrypted value or the answering route changed.
type Part = { kind: "text"; length: number } | { kind: "call"; id: string }
  | { kind: "reasoning"; item: Record<string, unknown>; fingerprint: string };

function fingerprint(request: TransportRequest, encrypted: string): string {
  return createHash("sha256").update(JSON.stringify([request.responseScope, request.modelId, encrypted])).digest("hex");
}

function assistantInput(request: TransportRequest, message: TransportMessage): readonly unknown[] {
  const calls = (message.toolCalls ?? []).map((call) => ({ type: "function_call", call_id: call.id, name: call.name, arguments: encodeOpenAiArguments(call.arguments) }));
  const ordinary = [...(message.content === "" && calls.length ? [] : [{ role: message.role, content: message.content }]), ...calls];
  const state = message.toolCalls?.[0]?.providerState as { responsesTurn?: Part[] } | undefined;
  const parts = state?.responsesTurn;
  if (message.role !== "assistant" || !Array.isArray(parts) || request.continuation !== undefined) return ordinary;
  const input: unknown[] = [];
  let offset = 0;
  let next = 0;
  for (const part of parts) {
    if (part.kind === "call") {
      const call = calls[next++];
      if (!call || call.call_id !== part.id) return ordinary;
      input.push(call);
    } else if (part.kind === "text") {
      input.push({ role: message.role, content: message.content.slice(offset, offset + part.length) });
      offset += part.length;
    } else if (part.kind === "reasoning" && part.item["type"] === "reasoning") {
      const encrypted = string(part.item["encrypted_content"]);
      if (!encrypted || fingerprint(request, encrypted) !== part.fingerprint) return ordinary;
      input.push(part.item);
    }
  }
  if (next !== calls.length) return ordinary;
  if (offset === 0 && message.content) input.unshift({ role: message.role, content: message.content });
  else if (offset !== message.content.length) return ordinary;
  return input;
}

export const openAiResponsesCodec: ProtocolCodec = {
  id: "openai-responses", path: "responses", authHeaders: (key) => ({ authorization: `Bearer ${key}` }),
  encode: (request) => ({ model: request.modelId, input: request.messages.flatMap((message): readonly unknown[] => {
    if (message.role === "tool") {
      if (!message.toolCallId) throw new Error("TOOL_CALL_ID_REQUIRED");
      return [{ type: "function_call_output", call_id: message.toolCallId, output: message.content }];
    }
    return assistantInput(request, message);
  }), max_output_tokens: request.maximumOutputTokens,
    tools: request.tools?.map((tool) => ({ type: "function", name: tool.name, description: tool.description, parameters: tool.inputSchema })),
    text: request.responseSchema === undefined ? undefined : { format: { type: "json_schema", name: "response", strict: true, schema: request.responseSchema } },
    ...(request.effortParams === undefined ? {} : { include: ["reasoning.encrypted_content"] }),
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
    let text: string | null = null; let refusal = string(root["refusal"]); const calls: TransportToolCall[] = [];
    const parts: Part[] = [];
    for (const item of array(root["output"])) {
      const value = object(item, "output item");
      if ((value["type"] === "message" || value["type"] === "function_call")
        && value["status"] !== undefined && value["status"] !== "completed") {
        throw new TransportError("MALFORMED_RESPONSE", "OpenAI output item did not complete", false);
      }
      if (value["type"] === "reasoning") {
        const encrypted = string(value["encrypted_content"]);
        if (encrypted) parts.push({ kind: "reasoning", item: value, fingerprint: fingerprint(request, encrypted) });
      }
      if (value["type"] === "function_call") {
        const id = toolCallField(value["call_id"], "call_id");
        parts.push({ kind: "call", id });
        const raw = toolCallField(value["arguments"], "arguments");
        calls.push({ id, name: toolCallField(value["name"], "name"), arguments: parseOpenAiArguments(raw) });
      }
      if (value["type"] === "message") {
        for (const item of array(value["content"])) {
          const part = object(item, "message content");
          if (part["type"] === "output_text" && typeof part["text"] === "string") {
            parts.push({ kind: "text", length: part["text"].length });
            text = `${text ?? ""}${part["text"]}`;
          }
          if (part["type"] === "refusal") refusal = string(part["refusal"]) ?? "refused";
        }
      }
    }
    if (calls[0] && parts.some(({ kind }) => kind === "reasoning")) calls[0] = { ...calls[0], providerState: { responsesTurn: parts } };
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
  private readonly route: string;
  constructor(config: TransportConfiguration, client?: HttpClient, credential?: (name: string) => string | undefined) {
    super(config, openAiResponsesCodec, client, credential);
    this.route = JSON.stringify([config.endpoint, config.compatibleProviderName, config.apiKeyEnv]);
  }

  override send(request: TransportRequest, signal: AbortSignal) {
    return super.send({ ...request, responseScope: JSON.stringify([this.route, request.responseScope]) }, signal);
  }
}
