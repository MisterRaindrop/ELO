// The items panel's place in a Bot chat: a toggle in the chat's header (with how many items need the
// user) and the panel beside the chat. An item asked for from elsewhere (the bell, a notification)
// opens the panel at that item once its conversation shows.
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { BotConversationRecord, BotRecord } from "../../../../shared/bot-contracts";
import { botItemChannels } from "../../../../shared/bot-items";
import type { Language, TaskRecord } from "../../../../shared/contracts";
import { BotItemsPanel, useBotItemsNeedingUser } from "./BotItemsPanel";
import { copyFor } from "./item-copy";
import type { ItemsClient } from "./use-bot-items";
import "./bot-items.css";

type ItemRequest = { botId: string; uid: string; conversationId: string; request: number };

let pending: ItemRequest | undefined;
let requests = 0;
const listeners = new Set<() => void>();

/** Opens this item in the items panel once its conversation shows (the bell, notifications). */
export function requestBotItem(input: { botId: string; uid: string; conversationId: string }): void {
  requests += 1;
  pending = { ...input, request: requests };
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function consume(request: number): void {
  if (pending?.request !== request) return;
  pending = undefined;
  listeners.forEach((listener) => listener());
}

export function useBotItemsPanel({ client, language, conversation, threadIds = [], members, tasks, onOpenConversation, onOpenTask }: {
  client: ItemsClient;
  language?: Language;
  /** The conversation shown (a thread's parent when a thread is open), or none. */
  conversation: BotConversationRecord | undefined;
  /** The conversation's task threads, for the group's "this chat only". */
  threadIds?: readonly string[];
  members: readonly BotRecord[];
  tasks?: readonly TaskRecord[];
  onOpenConversation?(conversationId: string): void;
  onOpenTask?(taskId: string): void;
}): { toggle: React.JSX.Element | null; panel: React.JSX.Element | null } {
  const t = copyFor(language);
  const [open, setOpen] = useState(false);
  const [focus, setFocus] = useState<{ uid: string; request: number; conversationId: string }>();
  const request = useSyncExternalStore(subscribe, () => pending, () => pending);
  const bots = useMemo(() => members.map((bot) => ({ id: bot.id, name: bot.name })), [members]);
  const botIds = useMemo(() => bots.map((bot) => bot.id), [bots]);
  const conversationIds = useMemo(() => (conversation ? [conversation.id, ...threadIds] : []), [conversation, threadIds]);
  const needing = useBotItemsNeedingUser(client, botIds);
  // Only once the item's own conversation (or the conversation its thread is in) shows.
  const shows = request !== undefined && conversationIds.includes(request.conversationId) && botIds.includes(request.botId);
  useEffect(() => {
    if (!request || !shows || !conversation) return;
    consume(request.request);
    setOpen(true);
    setFocus({ uid: request.uid, request: request.request, conversationId: conversation.id });
  }, [request, shows, conversation]);
  // Leaving the panel marks what was seen while it was open, whichever way it is left: the panel's ×
  // does it itself, the toolbar toggle below, and moving to another conversation here. Not an effect's
  // cleanup, which StrictMode runs once on mount.
  const markSeen = (ids: readonly string[]): void => {
    for (const botId of ids) void client.invoke(botItemChannels.seen, { botId }).catch(() => undefined);
  };
  const shown = useRef<{ id: string; botIds: readonly string[] }>(undefined);
  const botKey = botIds.join("\n");
  useEffect(() => {
    const previous = shown.current;
    shown.current = open && conversation ? { id: conversation.id, botIds } : undefined;
    if (previous && previous.id !== conversation?.id) {
      for (const botId of previous.botIds) void client.invoke(botItemChannels.seen, { botId }).catch(() => undefined);
    }
    // botIds is read through botKey, so a new array with the same Bots changes nothing.
  }, [open, conversation?.id, botKey, client]);
  if (!conversation || bots.length === 0) return { toggle: null, panel: null };
  const label = needing ? `${t.items}（${needing}）` : t.items;
  return {
    toggle: (
      <button type="button" className="bot-toolbar-button bot-items-toggle" aria-label={label} title={open ? t.close : t.open} aria-pressed={open} onClick={() => {
        if (open) markSeen(botIds);
        setOpen(!open);
      }}>
        <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round">
          <path d="M6 4h7M6 8h7M6 12h7" /><circle cx="3" cy="4" r="0.9" fill="currentColor" /><circle cx="3" cy="8" r="0.9" fill="currentColor" /><circle cx="3" cy="12" r="0.9" fill="currentColor" />
        </svg>
        {needing ? <span className="bot-items-toggle__badge" aria-hidden="true">{needing > 99 ? "99+" : needing}</span> : null}
      </button>
    ),
    panel: open ? (
      <BotItemsPanel
        key={conversation.id}
        client={client}
        {...(language ? { language } : {})}
        bots={bots}
        group={conversation.kind === "group"}
        conversationIds={conversationIds}
        {...(tasks ? { tasks } : {})}
        {...(focus && focus.conversationId === conversation.id ? { focus: { uid: focus.uid, request: focus.request } } : {})}
        onClose={() => setOpen(false)}
        {...(onOpenConversation ? { onOpenConversation } : {})}
        {...(onOpenTask ? { onOpenTask } : {})}
      />
    ) : null,
  };
}
