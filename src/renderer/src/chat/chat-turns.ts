import type { ChatEvent, ChatStatus } from "./chat-feed";
import { hasMessageContent } from "./chat-rows";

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

// Feed snapshots retain the immutable events before a streaming replacement.
// Weak keys let old conversations and intermediate token snapshots be collected.
const turnByUser = new WeakMap<ChatEvent, ChatTurnNode>();
const assistantSummaries = new WeakMap<ChatEvent, string>();

export function deriveChatTurns(
  events: readonly ChatEvent[],
  eventToRowKey: ReadonlyMap<string, string>,
  { activeTurnUserEventId, status }: { activeTurnUserEventId?: string; status?: ChatStatus } = {},
): ChatTurnNode[] {
  const turns: ChatTurnNode[] = [];
  let user: ChatEvent | undefined;
  let anchorRowKey: string | undefined;
  let assistantSummary: string | undefined;
  function finishTurn(last: boolean) {
    if (!user || !anchorRowKey) return;
    const ordinal = turns.length + 1;
    const active = activeTurnUserEventId === undefined ? last : activeTurnUserEventId === user.id;
    const state = user.pending ? "pending" : active && (status === "working" || status === "waiting") ? status : "complete";
    const cached = turnByUser.get(user);
    if (cached && cached.ordinal === ordinal && cached.anchorRowKey === anchorRowKey
      && cached.state === state && cached.assistantSummary === assistantSummary) {
      turns.push(cached);
      return;
    }
    const turn: ChatTurnNode = {
      key: user.id,
      userEventId: user.id,
      turnId: user.turnId,
      anchorRowKey,
      ordinal,
      at: user.at,
      timeLabel: cached ? cached.timeLabel : localTime(user.at, user.startedAt),
      userSummary: cached?.userSummary ?? (summary(user.text.trim() || user.attachments?.[0]?.name || "", 45) || "…"),
      ...(assistantSummary ? { assistantSummary } : {}),
      state,
    };
    turnByUser.set(user, turn);
    turns.push(turn);
  }

  for (const event of events) {
    if (event.kind === "user") {
      finishTurn(false);
      assistantSummary = undefined;
      anchorRowKey = eventToRowKey.get(event.id);
      user = anchorRowKey && hasMessageContent(event) && !event.approvalReceipt ? event : undefined;
    } else if (user && event.kind === "assistant" && !event.approvalReceipt) {
      if (event.turnId && user.turnId && event.turnId !== user.turnId) continue;
      let text = assistantSummaries.get(event);
      if (text === undefined) {
        text = summary(event.text, 80);
        assistantSummaries.set(event, text);
      }
      if (text) assistantSummary = text;
    }
  }
  finishTurn(true);
  return turns;
}
