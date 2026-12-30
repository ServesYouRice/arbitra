import { TransportError, type HttpClient, type TransportConfiguration, type TransportMessage } from "../transport-contract.js";
import { JsonProtocolTransport, redactProviderText, assertOutputComplete, array, number, object, response, string, type ProtocolCodec } from "./json-transport.js";

/**
 * Thinking blocks a reply carried with its tool calls. Claude's API wants them back unchanged when that turn is replayed
 * with its tool results; they ride on the first call's `providerState`, which arbitra keeps in history without reading
 * it. Blocks that all came first are kept alone (`anthropicThinking`). The 5.5 and 5.6 models also put one before a
 * later call, for what they note between two calls, so such a turn keeps its order: `anthropicTurn` holds its blocks as
 * they came, a call as its ID alone, since the call itself is in history.
 */
type AnthropicState = { readonly anthropicThinking: readonly unknown[] } | { readonly anthropicTurn: readonly Readonly<Record<string, unknown>>[] };
const isThinking = (block: Readonly<Record<string, unknown>>) => block["type"] === "thinking" || block["type"] === "redacted_thinking";
const listIn = (state: unknown, name: "anthropicThinking" | "anthropicTurn"): readonly unknown[] | null => {
  const value = typeof state === "object" && state !== null ? (state as Record<string, unknown>)[name] : undefined;
  return Array.isArray(value) ? value : null;
};

function stateOf(blocks: readonly Readonly<Record<string, unknown>>[]): AnthropicState | undefined {
  const thinking = blocks.filter(isThinking);
  if (thinking.length === 0) return undefined;
  if (blocks.slice(0, thinking.length).every(isThinking)) return { anthropicThinking: thinking };
  return { anthropicTurn: blocks.flatMap((block) => isThinking(block) || (block["type"] === "text" && block["text"] !== "") ? [block] : block["type"] === "tool_use" ? [{ type: "tool_use", id: block["id"] }] : []) };
}

/**
 * The content of an assistant turn that asked for tools. `edited`: turns before it were archived, so its thinking goes
 * back without the conversation it was signed in, which Fable 5.2, Opus 5.6 and Sonnet 5.6 refuse with a 400 on every
 * account; a turn without its thinking is always taken.
 */
function toolTurnBlocks(message: TransportMessage, edited: boolean): readonly unknown[] {
  const calls = (message.toolCalls ?? []).map((call) => ({ type: "tool_use", id: call.id, name: call.name, input: call.arguments }));
  const state = edited ? undefined : message.toolCalls?.[0]?.providerState;
  const turn = listIn(state, "anthropicTurn") as readonly Readonly<Record<string, unknown>>[] | null;
  if (turn !== null) {
    const placed = turn.flatMap((block): unknown[] => block["type"] === "tool_use" ? calls.filter(({ id }) => id === block["id"]) : [block]);
    return [...placed, ...calls.filter(({ id }) => !turn.some((block) => block["type"] === "tool_use" && block["id"] === id))];
  }
  return [...listIn(state, "anthropicThinking") ?? [], ...(message.content === "" ? [] : [{ type: "text", text: message.content }]), ...calls];
}

/**
 * Effort goes in `output_config.effort` with adaptive thinking; `thinking` takes no effort field (observed live
 * November 10: `thinking.adaptive.effort: Extra inputs are not permitted`). A profile's params map a level to
 * `{ effort: <word> }`, the same shape the CLI dialects send.
 */
function effortOf(params: Readonly<Record<string, string | number | boolean | null>> | undefined): string | undefined {
  const effort = params?.["effort"];
  return typeof effort === "string" && effort !== "" ? effort : undefined;
}

/**
 * The first message's text as content blocks, the start every call of its stage shares (`sharedStart`) in a block of
 * its own marked for the cache; the plain text when it marks no such start. The API reads a cache entry only at the
 * exact end of a marked block, and a call's first turn otherwise marks only its own end, which no other call sends:
 * observed live (November 11, 2026, Opus through the API), none of 98 first discovery calls and 305 first verification
 * questions read anything, though all began alike, and cache writes were 58% of the run's cost. The mark is left off
 * where it would cut a surrogate pair.
 */
function sharedStartBlocks(message: TransportMessage): string | readonly unknown[] {
  const end = message.sharedStart;
  if (end === undefined || !Number.isSafeInteger(end) || end <= 0 || end > message.content.length) return message.content;
  const last = message.content.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) return message.content;
  const shared = { type: "text", text: message.content.slice(0, end), cache_control: { type: "ephemeral" } };
  return end === message.content.length ? [shared] : [shared, { type: "text", text: message.content.slice(end) }];
}

/**
 * The message a streamed answer builds, from its events in order: the same object a request without `stream` returns.
 * A stream that ends before `message_stop`, or carries an `error` event (an overload mid-answer), throws a retryable
 * error, as a lost connection does.
 */
export function messageFromEvents(events: readonly unknown[], redact: (text: string) => string = redactProviderText): Record<string, unknown> {
  // Typed by assertion, so the checker does not narrow it to null from its first value inside the loop.
  let message = null as Record<string, unknown> | null;
  const blocks: Record<string, unknown>[] = [];
  const json: string[] = [];
  const openBlocks = new Set<number>();
  let stopped = false;
  let unreadable: unknown = null;
  for (const event of events) {
    const entry = object(event, "anthropic stream event");
    switch (entry["type"]) {
      case "message_start": message = { ...object(entry["message"], "message_start message"), content: blocks }; break;
      case "content_block_start": {
        const index = number(entry["index"]) ?? blocks.length;
        openBlocks.add(index);
        blocks[index] = { ...object(entry["content_block"], "content block") };
        json[index] = "";
        break;
      }
      case "content_block_delta": {
        const index = number(entry["index"]) ?? -1;
        const block = blocks[index]; const delta = object(entry["delta"], "content block delta");
        if (block === undefined) throw new Error("anthropic stream delta before its block");
        if (delta["type"] === "text_delta") block["text"] = `${string(block["text"]) ?? ""}${string(delta["text"]) ?? ""}`;
        else if (delta["type"] === "thinking_delta") block["thinking"] = `${string(block["thinking"]) ?? ""}${string(delta["thinking"]) ?? ""}`;
        else if (delta["type"] === "signature_delta") block["signature"] = `${string(block["signature"]) ?? ""}${string(delta["signature"]) ?? ""}`;
        else if (delta["type"] === "input_json_delta") json[index] = `${json[index] ?? ""}${string(delta["partial_json"]) ?? ""}`;
        break;
      }
      case "content_block_stop": {
        const index = number(entry["index"]) ?? -1;
        openBlocks.delete(index);
        const block = blocks[index];
        if (block?.["type"] === "tool_use" && (json[index] ?? "") !== "") try { block["input"] = JSON.parse(json[index] ?? "") as unknown; } catch (error) { unreadable ??= error; }
        break;
      }
      case "message_delta": {
        if (message === null) throw new Error("anthropic stream delta before message_start");
        message = { ...message, ...object(entry["delta"] ?? {}, "message delta"), usage: { ...object(message["usage"] ?? {}, "usage"), ...object(entry["usage"] ?? {}, "usage") } };
        break;
      }
      case "message_stop": stopped = true; break;
      case "error": {
        const error = object(entry["error"] ?? {}, "stream error");
        throw new TransportError("HTTP", redact(`anthropic stream error: ${string(error["type"]) ?? "unknown"}: ${string(error["message"]) ?? ""}`), true);
      }
      default: break;
    }
  }
  if (message === null || !stopped) throw new TransportError("HTTP", "anthropic stream ended before message_stop", true);
  if (openBlocks.size > 0) throw new TransportError("HTTP", "anthropic stream ended before content_block_stop", true);
  // An answer stopped part-way can end inside a call's input; its stop reason, which comes after, says what happened.
  if (unreadable !== null && !["max_tokens", "model_context_window_exceeded", "refusal", "schema_enforcement_failed"].includes(string(message["stop_reason"]) ?? "")) throw unreadable;
  return message;
}

/**
 * What a stream says its answer used, one that broke off included. `message_start` gives the input, and an output count
 * of the first token or so; what was written comes with `message_delta`, near the end. A stream cut before that was
 * billed for an output nobody was told, so its output is left out rather than taken for that first count.
 */
function usageFromEvents(events: readonly unknown[]): Record<string, unknown> {
  let usage: Record<string, unknown> = {};
  for (const event of events) {
    const entry = object(event, "anthropic stream event");
    if (entry["type"] === "message_start") usage = { ...object(object(entry["message"], "message_start message")["usage"] ?? {}, "usage"), output_tokens: undefined };
    if (entry["type"] === "message_delta") usage = { ...usage, ...object(entry["usage"] ?? {}, "usage") };
  }
  return usage;
}

export const anthropicMessagesCodec: ProtocolCodec = {
  id: "anthropic-messages", path: "messages",
  // Streamed, so a long answer is not cut off. Node's fetch gives up on a reply whose headers take more than five
  // minutes, and an answer sent whole sends its headers only when it is done: observed live (December 2, 2026), every
  // Claude Fable 5.2 call through the API that wrote for longer failed three times as "fetch failed" and paused its
  // run, while short ones answered. A stream sends its headers at once and keeps the connection busy with its events.
  stream: true,
  authHeaders: (key) => ({ "x-api-key": key, "anthropic-version": "2023-06-01" }),
  encode(request) {
    const system = request.messages.filter(({ role }) => role === "system").map(({ content }) => content).join("\n");
    const effort = effortOf(request.effortParams);
    const format = request.responseSchema === undefined ? undefined : { type: "json_schema", schema: request.responseSchema };
    const outputConfig = effort === undefined && format === undefined ? undefined : { ...(effort === undefined ? {} : { effort }), ...(format === undefined ? {} : { format }) };
    // Prompt caching. The cache is read by prefix (tools, then system, then messages) and only at a marked block's end;
    // a request may carry four marks, the top-level one included, and this one carries at most three. The system
    // prompt is the stage's own instructions, so its end is marked; the first message marks the end of the start every
    // call of the stage shares; and the top-level mark is written at the request's last block, which each later turn
    // of a tool loop reads back. More marks cost nothing: a token is billed once, as written or read (Anthropic's
    // prompt caching guide, read November 21, 2026). A start below the model's least cacheable length (512 tokens on
    // the 5.5 models, up to 4,096 on older ones) is not cached, silently.
    // Every mark lives five minutes, the API's default, and each read renews it. An hour would cost twice the input
    // price to write against 1.25 times, and pays only across gaps of five to sixty minutes between calls that share a
    // start: observed live (November 11, 2026), discovery's 755 API calls had no gap over five minutes and checking's
    // 1,097 had one, a 24-minute stop for a restart.
    const edited = request.messages.some(({ standsForEarlier }) => standsForEarlier === true);
    return { model: request.modelId, system: system === "" ? undefined : [{ type: "text", text: system, cache_control: { type: "ephemeral" } }],
      messages: request.messages.filter(({ role }) => role !== "system").map((message, index) => {
        if (message.role === "tool") {
          if (!message.toolCallId) throw new Error("TOOL_CALL_ID_REQUIRED");
          return { role: "user", content: [{ type: "tool_result", tool_use_id: message.toolCallId, content: message.content }] };
        }
        return { role: message.role, content: message.toolCalls?.length ? toolTurnBlocks(message, edited) : index === 0 ? sharedStartBlocks(message) : message.content };
      }),
      max_tokens: request.maximumOutputTokens, tools: request.tools?.map((tool) => ({ name: tool.name, description: tool.description, input_schema: tool.inputSchema })),
      output_config: outputConfig,
      // Adaptive thinking is the only mode current Claude models take; effort sets its depth.
      thinking: effort === undefined ? undefined : { type: "adaptive" },
      // Automatic prompt caching: the request's last cacheable block is written, and each later turn of a tool loop
      // reads everything before it. Without it every turn pays the whole conversation at the full input price.
      cache_control: { type: "ephemeral" } };
  },
  parse(body, request, headers, redact = redactProviderText) {
    const root = Array.isArray(body) ? messageFromEvents(body, redact) : object(body, "anthropic response");
    const contextFull = root["stop_reason"] === "model_context_window_exceeded";
    assertOutputComplete(root["stop_reason"] === "max_tokens" || contextFull, contextFull ? "the context window limit" : undefined);
    // Opus 5.6 and Sonnet 5.6 stop so, with HTTP 200, when an answer never matched the schema it was asked for. What it
    // carries can be empty or cut short, valid JSON included, and its tool calls must not run; the same request can succeed.
    if (root["stop_reason"] === "schema_enforcement_failed") throw new TransportError("MALFORMED_RESPONSE", "SCHEMA_ENFORCEMENT_FAILED: the model's answer never matched the schema it was asked for, and was discarded", true);
    if (!Array.isArray(root["content"])) throw new Error("anthropic response content must be an array");
    let text: string | null = null; const calls: { id: string; name: string; arguments: unknown; providerState?: AnthropicState }[] = []; const blocks: Record<string, unknown>[] = [];
    for (const item of array(root["content"])) {
      const part = object(item, "content part");
      blocks.push(part);
      if (part["type"] === "text") text = `${text ?? ""}${string(part["text"]) ?? ""}`;
      if (part["type"] === "tool_use") calls.push({ id: string(part["id"]) ?? "", name: string(part["name"]) ?? "", arguments: part["input"] });
    }
    const state = stateOf(blocks);
    if (calls[0] !== undefined && state !== undefined) calls[0] = { ...calls[0], providerState: state };
    const refusal = root["stop_reason"] === "refusal" ? string(root["refusal"]) ?? "refused" : null;
    // A refusal can cut a call off part-way through its input, so none of that turn's calls is run.
    return response(request, { text, toolCalls: refusal === null ? calls : [], refusal, usage: anthropicMessagesCodec.usage(root), requestId: headers["request-id"] ?? null });
  },
  usage(body) {
    const usage = Array.isArray(body) ? usageFromEvents(body) : object(object(body, "anthropic response")["usage"] ?? {}, "usage");
    const input = number(usage["input_tokens"]);
    const cacheRead = number(usage["cache_read_input_tokens"]);
    const cacheWrite = number(usage["cache_creation_input_tokens"]);
    // Anthropic reports disjoint buckets. Normalize to total input, matching the
    // shared usage contract and the other codecs' prompt-token totals.
    const completeCacheUsage = (usage["cache_read_input_tokens"] === undefined || cacheRead !== null)
      && (usage["cache_creation_input_tokens"] === undefined || cacheWrite !== null);
    const totalInput = input === null || !completeCacheUsage ? null : input + (cacheRead ?? 0) + (cacheWrite ?? 0);
    return { inputTokens: totalInput, outputTokens: number(usage["output_tokens"]), cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite };
  },
};
export class AnthropicMessagesTransport extends JsonProtocolTransport {
  constructor(config: TransportConfiguration, client?: HttpClient, credential?: (name: string) => string | undefined) { super(config, anthropicMessagesCodec, client, credential); }
}
