export interface SseReply {
  raw: { readonly writableFinished?: boolean; destroy?(): unknown; write(chunk: string): boolean; end(): void; on(event: "close" | "drain", listener: () => void): void; off?(event: "close" | "drain", listener: () => void): void; writeHead?(status: number, headers: Record<string, string>): unknown };
  header(name: string, value: string): void;
  hijack?(): unknown;
}
export const SSE_HEADERS: Readonly<Record<string, string>> = Object.freeze({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
/** Each response gets its own signal. Closing the HTTP server does not cancel the underlying run. */
export class EventStreams {
  readonly #active = new Map<AbortController, Promise<void>>();
  #closing = false;

  async send(reply: SseReply, events: AsyncIterable<unknown>): Promise<void> {
    const controller = new AbortController();
    if (this.#closing) controller.abort();
    const stream = streamSse(reply, events, controller.signal);
    this.#active.set(controller, stream);
    try { await stream; }
    finally { this.#active.delete(controller); }
  }

  async close(): Promise<void> {
    this.#closing = true;
    for (const controller of this.#active.keys()) controller.abort();
    await Promise.allSettled(this.#active.values());
  }
}

/**
 * Stream an async iterable as Server-Sent Events.
 *
 * The headers go out on the raw socket, not through `reply.header`: this handler writes
 * its body with `reply.raw.write`, which bypasses Fastify's own header flush, so a reply
 * header set here would never reach the client. Without `text/event-stream` the browser's
 * EventSource rejects the response and the caller sees a run that never starts.
 */
export async function streamSse<T>(reply: SseReply, events: AsyncIterable<T>, signal?: AbortSignal): Promise<void> {
  const iterator = events[Symbol.asyncIterator]();
  let started = false;
  let closed = signal?.aborted === true;
  let socketClosed = false;
  let stop: (() => void) | undefined;
  const close = (): void => { closed = true; stop?.(); };
  const socketClose = (): void => { socketClosed = true; close(); };
  let drain: (() => void) | undefined;
  const drained = (): void => { drain?.(); drain = undefined; };
  reply.raw.on("close", socketClose);
  reply.raw.on("drain", drained);
  signal?.addEventListener("abort", close, { once: true });

  let finished = false;
  try {
    while (!closed) {
      // Only one close waiter exists at a time. Racing every event against one
      // unresolved promise retains a callback for every event until disconnection.
      const outcome = await new Promise<{ kind: "next"; result: IteratorResult<T> } | { kind: "stop" }>((resolve, reject) => {
        stop = () => resolve({ kind: "stop" });
        void iterator.next().then((result) => resolve({ kind: "next", result }), reject);
      }).finally(() => { stop = undefined; });
      if (closed || outcome.kind === "stop") break;
      // A failed first pull still belongs to the normal HTTP error handler.
      if (!started) {
        for (const [name, value] of Object.entries(SSE_HEADERS)) reply.header(name, value);
        reply.hijack?.();
        reply.raw.writeHead?.(200, { ...SSE_HEADERS });
        started = true;
      }
      if (outcome.result.done === true) { finished = true; break; }
      if (!reply.raw.write(`data: ${JSON.stringify(outcome.result.value)}\n\n`)) {
        if (!closed) await new Promise<void>((resolve) => { drain = resolve; stop = resolve; }).finally(() => { drain = undefined; stop = undefined; });
      }
      await yieldEventLoop();
    }
    if (!closed && finished) reply.raw.write("event: end\ndata: {}\n\n");
  } catch (cause) {
    if (!started) throw cause;
    if (!closed) {
      const code = cause instanceof Error && cause.message === "HTTP_SECRET_EGRESS_BLOCKED" ? cause.message : "EVENT_STREAM_FAILED";
      reply.raw.write(`event: stream_error\ndata: ${JSON.stringify({ code })}\n\n`);
    }
  } finally {
    signal?.removeEventListener("abort", close);
    reply.raw.off?.("close", socketClose);
    reply.raw.off?.("drain", drained);
    if (!finished) void Promise.resolve().then(() => iterator.return?.()).catch(() => undefined);
    if (!socketClosed && (started || closed)) {
      reply.raw.end();
      // A paused client can keep buffered writes pending past end(). Bound only that response.
      if (signal?.aborted && !reply.raw.writableFinished) {
        setTimeout(() => { if (!reply.raw.writableFinished) reply.raw.destroy?.(); }, 250).unref();
      }
    }
  }
}
export function yieldEventLoop(): Promise<void> { return new Promise((resolve) => setImmediate(resolve)); }
