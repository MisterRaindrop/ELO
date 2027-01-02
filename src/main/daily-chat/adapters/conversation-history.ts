import type { DailyChatAdapterTurn, DailyChatTranscriptUserEntry } from "../../../shared/daily-chat";
import { formatAttachmentHistorySummary } from "./attachment-context";

const MAX_HISTORY_TURNS = 40;
const MAX_HISTORY_CHARS = 120_000;

export function priorDailyChatTurns(
  turn: DailyChatAdapterTurn,
  measure: (user: DailyChatTranscriptUserEntry, answer: string) => number,
): Array<{ user: DailyChatTranscriptUserEntry; answer: string }> {
  const history = new Map<string, {
    user: DailyChatTranscriptUserEntry;
    attempt: number;
    reply: Map<string, string>;
  }>();
  for (const entry of turn.history) {
    if (entry.turnId === turn.turnId || entry.clientMessageId === turn.clientMessageId) continue;
    const row = history.get(entry.turnId);
    if (!row) {
      if (entry.kind === "user") history.set(entry.turnId, { user: entry, attempt: entry.attempt, reply: new Map() });
      continue;
    }
    if (entry.attempt < row.attempt) continue;
    if (entry.attempt > row.attempt) {
      row.attempt = entry.attempt;
      row.reply.clear();
    }
    if (entry.kind === "assistant") {
      for (const event of entry.events) {
        if (event.kind === "assistant") row.reply.set(event.id, event.text);
      }
    }
  }

  const prior: Array<{ user: DailyChatTranscriptUserEntry; answer: string }> = [];
  let remaining = MAX_HISTORY_CHARS;
  // Build a contiguous suffix of prior turns and keep the current message in full.
  for (const { user, reply } of [...history.values()].slice(-MAX_HISTORY_TURNS).reverse()) {
    const answer = [...reply.values()].filter(Boolean).join("\n\n");
    const summary = formatAttachmentHistorySummary(user.attachments);
    const prompt = summary ? { ...user, text: [user.text, summary].filter(Boolean).join("\n\n") } : user;
    const size = measure(prompt, answer);
    if (size > remaining) break;
    remaining -= size;
    prior.push({ user: prompt, answer });
  }
  return prior.reverse();
}
