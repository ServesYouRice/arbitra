import type { CliExecutable } from "./discovery.js";
import { runCliCommand, type CliCommandOptions } from "./transport.js";

/** A question to Codex's own JSON-RPC server, `codex app-server`: a method that only reads, so no model is called and no tokens are used. */
export interface CodexQuestion {
  readonly method: string;
  readonly params?: Readonly<Record<string, unknown>>;
  /** How long Codex has to answer it, its start included. */
  readonly timeoutMs: number;
  /** Reads the answer, a whole line. The `params` it returns ask the method again (a next page); null ends the conversation. */
  readonly answer: (line: string) => Readonly<Record<string, unknown>> | null;
}

/** An answer that names a next page every time is not followed for ever. */
const MAXIMUM_ANSWERS = 10;

const request = (id: number, method: string, params?: Readonly<Record<string, unknown>>) => `${JSON.stringify({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) })}\n`;

/** The ID a line answers: null for a notification, for a request of the server's own and for a line that is not JSON. */
function answeredId(line: string): unknown {
  try {
    const message = JSON.parse(line) as { id?: unknown; method?: unknown } | null;
    return message === null || message.method !== undefined ? null : message.id ?? null;
  } catch { return null; }
}

/**
 * Asks Codex one thing and ends its server as soon as the answer is in, by closing its input, or at the timeout, and its
 * process tree with it. A Codex that is too old to have the server, refuses the method or stays silent gives no answer
 * `answer` can read, and no error. Its plugins are off: with them it starts a Git clone of its plugin catalogue into the
 * operator's Codex home each time, which also kept it two seconds after its answer (0.179.0, December 21, 2026).
 */
export async function askCodexServer(executable: CliExecutable, question: CodexQuestion, options: CliCommandOptions): Promise<void> {
  const initialize = request(1, "initialize", { clientInfo: { name: "arbitra", version: "1.0.0" } });
  const initialized = `${JSON.stringify({ jsonrpc: "2.0", method: "initialized" })}\n`;
  let id = 2;
  await runCliCommand(executable, ["app-server", "--disable", "plugins"], { ...options, session: { stdin: initialize + initialized + request(id, question.method, question.params), timeoutMs: question.timeoutMs, onLine: (line, input) => {
    if (answeredId(line) !== id) return;
    const next = question.answer(line);
    id += 1;
    if (next === null || id > MAXIMUM_ANSWERS + 1) input.end();
    else input.write(request(id, question.method, next));
  } } });
}
