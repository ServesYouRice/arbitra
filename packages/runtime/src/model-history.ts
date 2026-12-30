import type { TransportMessage } from "@arbitra/providers/transport-contract.js";
import { frameUntrusted } from "@arbitra/security/framing";

const ARCHIVED = "Earlier tool exchanges were archived to fit context. Read this activity-local artifact or re-read source if the details are needed.";
/**
 * Added for a call whose stage records what it left unread (`keepsReads`). Observed live (December 1, 2026): a reviewer
 * that had read the project in four turns recorded files of the archived ones as unread, which blocks the review.
 */
const ARCHIVED_COUNTS_AS_READ = "What those exchanges read counts as read: do not record it as unread.";

/** Compact only complete exchanges; the original instructions/decision context stay
 * intact and the archived content remains available through activity-local tools. */
export async function boundModelHistory(initial: readonly TransportMessage[], history: readonly TransportMessage[], fits: (messages: readonly TransportMessage[]) => boolean, archive: (content: string) => Promise<string>, keepsReads = false, shownEnds?: ReadonlySet<number>): Promise<{ messages: readonly TransportMessage[]; archiveRef: string | null; archivedMessages: number }> {
  if (fits([...initial, ...history])) return { messages: [...initial, ...history], archiveRef: null, archivedMessages: 0 };
  const boundaries: number[] = [];
  let index = 0;
  while (index < history.length) {
    const assistant = history[index];
    if (assistant?.role !== "assistant" || (assistant.toolCalls?.length ?? 0) === 0) throw new Error("INVALID_TOOL_HISTORY_EXCHANGE");
    const remaining = new Set(assistant.toolCalls?.map(({ id }) => id));
    index += 1;
    while (index < history.length && history[index]?.role === "tool") {
      const id = history[index]?.toolCallId;
      if (id === undefined || !remaining.delete(id)) throw new Error("INVALID_TOOL_HISTORY_RESULT");
      index += 1;
    }
    if (remaining.size > 0) throw new Error("INCOMPLETE_TOOL_HISTORY_EXCHANGE");
    boundaries.push(index);
  }
  // The adapter appends results before the next request. Try older prefixes first and only
  // consider archiving the newly appended exchange at the final boundary.
  const shown: number[] = [];
  const unseen: number[] = [];
  for (const [position, end] of boundaries.entries()) {
    const delivered = shownEnds?.has(end) ?? (end < history.length);
    (delivered ? shown : unseen).push(position + 1);
    const instructions = [ARCHIVED];
    if (keepsReads && shown.length > 0) {
      if (unseen.length > 0) instructions.push(`Previously shown exchanges: ${shown.join(", ")}.`);
      instructions.push(ARCHIVED_COUNTS_AS_READ);
    }
    if (unseen.length > 0) instructions.push(`Results for exchange numbers ${unseen.join(", ")} were never shown and do not count as read. Read them again in smaller ranges.`);
    const marker = (ref: string, count: number): TransportMessage => ({ role: "user", content: frameUntrusted(JSON.stringify({ archivedToolMessages: count, artifact: ref, instruction: instructions.join(" ") }), { sourceId: "tool-history-archive" }) });
    if (!fits([...initial, marker("x".repeat(160), end), ...history.slice(end)])) continue;
    // Tool archives can be read back as text. Keep opaque replay state out of them.
    const archiveRef = await archive(JSON.stringify(history.slice(0, end).map((message) => message.toolCalls === undefined ? message : {
      ...message, toolCalls: message.toolCalls.map(({ id, name, arguments: args }) => ({ id, name, arguments: args })),
    })));
    const messages = [...initial, marker(archiveRef, end), ...history.slice(end)];
    if (!fits(messages)) throw new Error("MODEL_HISTORY_REFERENCE_LIMIT_EXCEEDED");
    // Marked after it was measured, as a shared start is.
    return { messages: messages.map((message, index) => index === initial.length ? { ...message, standsForEarlier: true as const } : message), archiveRef, archivedMessages: end };
  }
  throw new Error("MODEL_REQUIRED_CONTEXT_LIMIT_EXCEEDED");
}
