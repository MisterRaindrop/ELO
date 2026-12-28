import type { ChatEvent, ChatStatus } from "./chat-feed";

export interface ChatTurnNode {
  key: string;
  userEventId: string;
  turnId?: string;
  anchorRowKey: string;
  ordinal: number;
  at?: string;
  timeLabel?: string;
  userSummary: string;
  assistantSummary?: string;
  state: "pending" | "working" | "waiting" | "complete";
}

function summary(text: string, limit: number): string {
  const plain = text
    .replace(/(?:```|~~~)[\s\S]*?(?:```|~~~|$)/g, " ")
    // Omit standalone or streamed JSON payloads, including incomplete tool arguments.
    .replace(/(?:^|\s)[{[]\s*(?:"|\{)[\s\S]*$/, " ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s*(?:#{1,6}|>|[-*+]|\d+\.)\s+/gm, "")
    .replace(/[`*]|~~|__/g, "")
    .replace(/\s+/g, " ").trim();
  const chars = Array.from(plain.slice(0, limit * 2 + 2));
  return chars.length > limit ? chars.slice(0, limit - 1).join("") + "…" : plain;
}

function localTime(at?: string, startedAt?: number): string | undefined {
  const timestamp = at ? Date.parse(at) : NaN;
  const date = new Date(Number.isFinite(timestamp) ? timestamp : startedAt ?? NaN);
  if (!Number.isFinite(date.getTime())) return undefined;
  return date.toTimeString().slice(0, 5);
}

export function deriveChatTurns(
  events: readonly ChatEvent[],
  eventToRowKey: ReadonlyMap<string, string>,
  { activeTurnUserEventId, status }: { activeTurnUserEventId?: string; status?: ChatStatus } = {},
): ChatTurnNode[] {
  const turns: ChatTurnNode[] = [];
  let current: ChatTurnNode | undefined;
  let lastAssistant: string | undefined;
  function finishTurn() {
    if (current && lastAssistant) current.assistantSummary = lastAssistant;
    lastAssistant = undefined;
    current = undefined;
  }

  for (const event of events) {
    if (event.kind === "user") {
      finishTurn();
      const anchorRowKey = eventToRowKey.get(event.id);
      if (!anchorRowKey || !event.text.trim() || event.approvalReceipt) continue;
      current = {
        key: event.id,
        userEventId: event.id,
        turnId: event.turnId,
        anchorRowKey,
        ordinal: turns.length + 1,
        at: event.at,
        timeLabel: localTime(event.at, event.startedAt),
        userSummary: summary(event.text, 45) || "…",
        state: event.pending ? "pending" : "complete",
      };
      turns.push(current);
    } else if (current && event.kind === "assistant" && !event.approvalReceipt && event.text.trim()) {
      if (event.turnId && current.turnId && event.turnId !== current.turnId) continue;
      lastAssistant = summary(event.text, 80) || lastAssistant;
    }
  }
  if (status === "working" || status === "waiting") {
    const active = activeTurnUserEventId === undefined ? current : turns.find(t => t.userEventId === activeTurnUserEventId);
    if (active && active.state !== "pending") active.state = status;
  }
  finishTurn();
  return turns;
}
