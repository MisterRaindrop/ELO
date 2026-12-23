// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// The items panel beside a Bot chat (Orca's Items tab and BotGroupItemsPanel): a single chat shows its
// Bot's items, a group its members' items merged, filterable to this chat, to one member, or to what
// needs the user. A row opens the item in the list's place; Back returns to it. "Nothing needs you"
// leads a list with nothing waiting; a Bot with no items yet says what will show up here.
import { useEffect, useMemo, useState } from "react";
import type { BotRecord } from "../../../../shared/bot-contracts";
import {
  BOT_ITEM_DEFAULT_STALE_DAYS,
  BOT_ITEM_GROUP_IDS,
  botItemChannels,
  filterBotItems,
  groupBotItems,
  type BotItem,
  type BotItemFilter,
} from "../../../../shared/bot-items";
import type { Language, TaskRecord } from "../../../../shared/contracts";
import { BotItemsList } from "./BotItemsList";
import { BotItemView } from "./BotItemView";
import { BoardCompletionPrompt } from "./BoardCompletionPrompt";
import { copyFor } from "./item-copy";
import { useBotItemsList, useNow, type ItemsClient } from "./use-bot-items";
import { useBotItemActions } from "./use-item-actions";
import "./bot-items.css";

export interface BotItemsPanelProps {
  client: ItemsClient;
  language?: Language;
  /** The Bots whose items show: a single chat's Bot, or a group's members. */
  bots: readonly Pick<BotRecord, "id" | "name">[];
  /** A group's panel: merged list, member and chat filters. */
  group?: boolean;
  /** The conversation the panel is beside, with its task threads: "this chat only". */
  conversationIds: readonly string[];
  tasks?: readonly TaskRecord[];
  /** Opens this item; `request` changes for every ask. */
  focus?: { uid: string; request: number };
  onClose(): void;
  onOpenConversation?(conversationId: string): void;
  onOpenTask?(taskId: string): void;
  onError?(message: string): void;
}

export function BotItemsPanel({ client, language, bots, group = false, conversationIds, tasks, focus, onClose, onOpenConversation, onOpenTask, onError }: BotItemsPanelProps): React.JSX.Element {
  const t = copyFor(language);
  const botIds = useMemo(() => bots.map((bot) => bot.id), [bots]);
  const list = useBotItemsList(client, botIds);
  const now = useNow();
  const [openUid, setOpenUid] = useState<string>();
  const [backTo, setBackTo] = useState<string>();
  const [error, setError] = useState("");
  const [filter, setFilter] = useState<BotItemFilter>({ conversationIds: null, botIds: null, needsYou: false });
  const report = (message: string): void => {
    setError(message);
    onError?.(message);
  };
  const actions = useBotItemActions(client, language, report);
  // The seen marks as the panel opened: rows changed since then stay marked while it is open.
  const [seen, setSeen] = useState<{ key: string; marks: Record<string, string> }>();
  const key = botIds.join("\n");
  const marks = seen?.key === key ? seen.marks : undefined;
  useEffect(() => {
    if (list.read && !marks) {
      setSeen({ key, marks: list.read.seen });
      for (const botId of botIds) void client.invoke(botItemChannels.seen, { botId }).catch(() => undefined);
    }
  }, [list.read, marks, key, botIds, client]);
  // Closing marks what was seen while open: an explicit action, never an effect's cleanup (StrictMode
  // runs that once on mount, which would clear the marks before the list shows them).
  const close = (): void => {
    for (const botId of botIds) void client.invoke(botItemChannels.seen, { botId }).catch(() => undefined);
    onClose();
  };
  // An item asked for from elsewhere (the bell, a notification) opens here.
  useEffect(() => {
    if (focus) setOpenUid(focus.uid);
  }, [focus]);

  const items = list.read?.items ?? [];
  const shownItems = filterBotItems(items, filter);
  const groups = groupBotItems(shownItems, BOT_ITEM_DEFAULT_STALE_DAYS, now, "e0");
  const ordered = BOT_ITEM_GROUP_IDS.flatMap((id) => groups[id]);
  const filtered = filter.needsYou || filter.conversationIds !== null || filter.botIds !== null;
  const allClear = items.length > 0 && !filtered && groups.needs_you.length === 0 && groups.working.length === 0;
  const owner = bots.length === 1 ? bots[0] : undefined;
  const title = group ? t.groupItems : owner ? t.itemsOf(owner.name) : t.items;
  const opened = openUid ? items.find((item) => item.uid === openUid) : undefined;
  const index = opened ? ordered.findIndex((item) => item.uid === opened.uid) : -1;
  const open = (item: BotItem): void => {
    setBackTo(item.uid);
    setOpenUid(item.uid);
  };

  return (
    <aside className="bot-items-panel" aria-label={title}>
      <header className="bot-items-panel__header">
        <strong>{title}</strong>
        <button type="button" className="bot-toolbar-button" aria-label={t.close} title={t.close} onClick={close}>×</button>
      </header>
      {list.read?.boardCompletions?.length ? <div className="bot-items-panel__board-completions">
        {list.read.boardCompletions.map((prompt) => (
          <BoardCompletionPrompt key={`${prompt.eventId}:${prompt.taskId}`} prompt={prompt} client={client} language={language} />
        ))}
      </div> : null}
      {error ? <p className="bot-items-note bot-items-note--error" role="alert">{error} <button type="button" title={t.close} aria-label={t.close} onClick={() => setError("")}>×</button></p> : null}
      {openUid ? (
        <BotItemView
          key={openUid}
          client={client}
          uid={openUid}
          {...(opened ? { listed: opened } : {})}
          language={language}
          now={now}
          {...(tasks ? { tasks } : {})}
          onBack={() => setOpenUid(undefined)}
          {...(onOpenConversation ? { onOpenConversation } : {})}
          {...(onOpenTask ? { onOpenTask } : {})}
          {...(index >= 0 ? { nav: {
            index,
            total: ordered.length,
            ...(index > 0 ? { previous: () => open(ordered[index - 1]!) } : {}),
            ...(index < ordered.length - 1 ? { next: () => open(ordered[index + 1]!) } : {}),
          } } : {})}
          onError={report}
        />
      ) : (
        <div className="bot-items-panel__list" data-back-to={backTo}>
          <div className="bot-items-filter" role="group" aria-label={language === "en" ? "Filter" : "筛选"}>
            <button type="button" aria-pressed={filter.needsYou} onClick={() => setFilter({ ...filter, needsYou: !filter.needsYou })}>{t.filterNeedsYou}</button>
            {group ? (
              <>
                <button type="button" aria-pressed={filter.conversationIds !== null} onClick={() => setFilter({ ...filter, conversationIds: filter.conversationIds ? null : conversationIds })}>{t.filterThisChat}</button>
                <select aria-label={t.filterMember} value={filter.botIds?.[0] ?? ""} onChange={(event) => setFilter({ ...filter, botIds: event.target.value ? [event.target.value] : null })}>
                  <option value="">{t.filterAllMembers}</option>
                  {bots.map((bot) => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
                </select>
              </>
            ) : null}
          </div>
          {!list.read ? (
            list.error ? <p className="bot-items-note" role="alert">{t.readFailed}：{list.error} <button type="button" onClick={list.retry}>{t.retry}</button></p> : <p className="bot-items-note">{t.loading}</p>
          ) : items.length === 0 ? (
            <div className="bot-items-empty">
              <strong>{t.emptyTitle}</strong>
              <span>{t.emptyBody(owner?.name ?? "Bot")}</span>
            </div>
          ) : (
            <>
              {allClear ? <p className="bot-items-all-clear" role="status">{t.allClear}</p> : null}
              <BotItemsList
                groups={groups}
                seen={marks ?? list.read.seen}
                now={now}
                language={language}
                actions={actions}
                showOwner={group}
                placeOf={group ? (item) => item.chat.title : undefined}
                staleDays={BOT_ITEM_DEFAULT_STALE_DAYS}
                onOpen={open}
              />
              {filtered && shownItems.length === 0 ? (
                <div className="bot-items-empty">
                  <span>{t.filteredEmpty}</span>
                  <button type="button" onClick={() => setFilter({ conversationIds: null, botIds: null, needsYou: false })}>{t.clearFilters}</button>
                </div>
              ) : null}
            </>
          )}
        </div>
      )}
      {actions.dialog}
    </aside>
  );
}

/** How many of these Bots' items need the user, for the panel's toggle badge. */
export function useBotItemsNeedingUser(client: ItemsClient, botIds: readonly string[]): number {
  const list = useBotItemsList(client, botIds);
  const now = useNow();
  return groupBotItems(list.read?.items ?? [], BOT_ITEM_DEFAULT_STALE_DAYS, now, "e0").needs_you.length;
}
