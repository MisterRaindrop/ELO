// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// A Bot's chats tab: search on top, then every chat as one folded row, its Agent executions behind a
// chevron. Eight chats show, then eight more per step; a search lists the chats it found by their own
// words, then the workers it found by their goal.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Language } from "../../../../shared/contracts";
import {
  CHAT_TREE_CAPS,
  botChatTreeCursor,
  mergeShownFinished,
  orderChatsTab,
  type BotChatTreeChat,
  type BotChatTreeRead,
  type BotChatTreeWorker,
} from "../../../../shared/bot-chat-tree";
import { botViewChannels } from "../../../../shared/bot-views";
import { BotChatTreeGroup, BotChatTreeWorkerRow, type BotChatRowActions } from "./BotChatTreeRows";
import { panelCopy } from "./panel-copy";
import { useBotRead, type BotPanelClient } from "./use-bot-read";

/** Finished workers shown past Core's newest, by chat; kept per Bot. */
type LoadedPages = { botId: string; byChat: Record<string, BotChatTreeWorker[]> };

export function BotChatsPanel({ client, botId, actions, language }: {
  client: BotPanelClient;
  botId: string;
  actions: BotChatRowActions;
  language?: Language;
}): React.JSX.Element {
  const t = panelCopy(language);
  const tree = useBotRead<BotChatTreeRead>(client, botViewChannels.chatTree, { botId });
  const [pages, setPages] = useState<LoadedPages>({ botId, byChat: {} });
  const byChat = pages.botId === botId ? pages.byChat : {};
  const [query, setQuery] = useState("");
  const [debounced, setDebounced] = useState("");
  const [steps, setSteps] = useState(0);
  // The panel's own folds: every chat starts folded.
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(query.trim()), 200);
    return () => window.clearTimeout(timer);
  }, [query]);
  const searching = query.trim() !== "";
  const search = useBotRead<BotChatTreeRead>(client, botViewChannels.chatTree, debounced ? { botId, query: debounced } : null);

  const chats = useMemo(() => {
    const entries = tree.data?.chats ?? [];
    const runningKeys = new Set(entries.flatMap((chat) => chat.running.map((worker) => worker.key)));
    return orderChatsTab(entries.map((chat) => {
      const loaded = byChat[chat.chatId];
      return loaded ? { ...chat, finished: mergeShownFinished(chat.finished, loaded, runningKeys) } : chat;
    }));
  }, [tree.data, byChat]);

  const loading = useRef(new Set<string>());
  const loadMore = useCallback((chatId: string): void => {
    if (loading.current.has(chatId)) return;
    const shown = chats.find((chat) => chat.chatId === chatId)?.finished ?? [];
    const last = shown.at(-1);
    loading.current.add(chatId);
    void client.invoke<BotChatTreeRead>(botViewChannels.chatTree, { botId, chatId, ...(last ? { finishedAfter: botChatTreeCursor(last) } : {}) })
      .then(({ chats: [page] }) => {
        if (!page) return;
        setPages((current) => {
          const base = current.botId === botId ? current.byChat : {};
          // What was on screen stays, so a worker finishing between pages never drops one.
          return { botId, byChat: { ...base, [chatId]: [...shown, ...page.finished] } };
        });
      })
      .catch(() => undefined)
      .finally(() => loading.current.delete(chatId));
  }, [botId, chats, client]);

  const fold = (chatId: string, open: boolean): void => setUnfolded((current) => {
    const next = new Set(current);
    if (open) next.add(chatId);
    else next.delete(chatId);
    return next;
  });

  const shownChats = chats.slice(0, CHAT_TREE_CAPS.step * (steps + 1));
  const older = chats.length - shownChats.length;
  const hits = useMemo(() => {
    if (!searching || !search.data || debounced !== query.trim()) return null;
    const matches = search.data.matches ?? [];
    const byId = new Map(search.data.chats.map((chat) => [chat.chatId, chat]));
    const chatHits = matches.filter((match) => match.workerKeys === null).map((match) => byId.get(match.chatId)).filter((chat): chat is BotChatTreeChat => chat !== undefined);
    const workerHits = matches.flatMap((match) => {
      const chat = byId.get(match.chatId);
      if (!chat || !match.workerKeys) return [];
      const keys = new Set(match.workerKeys);
      return [...chat.running, ...chat.finished].filter((worker) => keys.has(worker.key)).map((worker) => ({ chat, worker }));
    });
    return { chatHits, workerHits };
  }, [debounced, query, search.data, searching]);

  return (
    <div className="bot-panel-chats">
      <div className="bot-panel-search">
        <svg width="13" height="13" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.5"><circle cx="7" cy="7" r="4.5" /><path d="m10.5 10.5 3 3" strokeLinecap="round" /></svg>
        <input
          type="search"
          value={query}
          placeholder={t.searchChats}
          aria-label={t.searchChats}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => { if (event.key === "Escape" && query) { event.stopPropagation(); setQuery(""); } }}
        />
      </div>
      {searching ? (
        <>
          {hits && hits.chatHits.length > 0 ? <h4 className="bot-panel-heading">{t.chats}</h4> : null}
          {hits?.chatHits.map((chat) => (
            <BotChatTreeGroup key={chat.chatId} chat={chat} unfolded={null} onFold={() => undefined} loadMore={loadMore} actions={actions} {...(language ? { language } : {})} />
          ))}
          {hits && hits.workerHits.length > 0 ? <h4 className="bot-panel-heading">{t.workers}</h4> : null}
          {hits?.workerHits.map(({ chat, worker }) => (
            <BotChatTreeWorkerRow key={`${chat.chatId}:${worker.key}`} worker={worker} chatId={chat.chatId}
              chatName={chat.parentTitle ? `${chat.parentTitle} › ${chat.title}` : chat.title} showChat actions={actions} {...(language ? { language } : {})} />
          ))}
          {hits && hits.chatHits.length + hits.workerHits.length === 0 ? <p className="bot-panel-note">{t.noMatch}</p> : null}
          {search.state === "failed" ? <p className="bot-panel-note">{t.readFailed} <button type="button" className="bot-panel-link" onClick={search.retry}>{t.retry}</button></p> : null}
        </>
      ) : (
        <>
          {chats.length === 0 ? (
            tree.state === "loading" ? <p className="bot-panel-note">{t.loading}</p>
              : tree.state === "failed" ? <p className="bot-panel-note">{t.readFailed} <button type="button" className="bot-panel-link" onClick={tree.retry}>{t.retry}</button></p>
                : <p className="bot-panel-note">{t.empty}</p>
          ) : null}
          {shownChats.map((chat) => (
            <BotChatTreeGroup key={chat.chatId} chat={chat} unfolded={unfolded.has(chat.chatId)} onFold={(open) => fold(chat.chatId, open)} loadMore={loadMore} actions={actions} {...(language ? { language } : {})} />
          ))}
          {older > 0 || steps > 0 ? (
            <div className="bot-panel-paging">
              {older > 0 ? <button type="button" onClick={() => setSteps(steps + 1)}>{t.older(older)}</button> : null}
              {steps > 0 ? <button type="button" onClick={() => setSteps(0)}>{t.fewer}</button> : null}
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}
