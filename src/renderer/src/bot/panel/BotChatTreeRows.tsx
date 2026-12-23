// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// One chat in a Bot's chats panel: one folded row; its chevron shows the Agent executions (workers) it
// started, capped and stepped. And one worker row: its state, title and how long it ran; a click opens
// its terminal session, or the chat it reports in.
import { useEffect, useState } from "react";
import type { Language } from "../../../../shared/contracts";
import {
  CHAT_TREE_CAPS,
  CHATS_TAB_FIRST_WORKERS,
  botChatWorkerOpen,
  chatFoldCounts,
  chatRunningCount,
  chatWaitingCount,
  chatsTabWorkers,
  type BotChatTreeChat,
  type BotChatTreeWorker,
} from "../../../../shared/bot-chat-tree";
import { agoText, durationText, panelCopy, type PanelCopy } from "./panel-copy";

export interface BotChatRowActions {
  /** Opens a chat (a task thread inside its conversation). */
  openChat(chatId: string): void;
  /** Opens the worker's terminal session, or the chat it reports in. */
  openWorker(worker: BotChatTreeWorker, chatId: string): void;
  stopWorker(worker: BotChatTreeWorker): void;
  /** A host's name for "在 …"; undefined for this Mac. */
  hostName(hostId: string): string | undefined;
}

function useNow(ms: number, enabled: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return;
    const timer = window.setInterval(() => setNow(Date.now()), ms);
    return () => window.clearInterval(timer);
  }, [enabled, ms]);
  return now;
}

export function WorkerStateIcon({ worker }: { worker: Pick<BotChatTreeWorker, "state" | "queued"> }): React.JSX.Element {
  if (worker.state === "running" && !worker.queued) return <span className="bot-spinner bot-panel-icon" aria-hidden="true" />;
  return <span className={`bot-panel-state bot-panel-state--${worker.queued && worker.state === "running" ? "queued" : worker.state}`} aria-hidden="true" />;
}

function workerMeta(t: PanelCopy, worker: BotChatTreeWorker, now: number): string {
  if (worker.state === "needs-you") return t.waitingFor[worker.waitingFor ?? "question"] ?? t.waiting;
  if (worker.state === "unreachable") return t.unreachable;
  if (worker.queued) return t.queued;
  const end = worker.state === "running" ? now : worker.settledAt;
  return end === undefined ? "" : durationText(end - worker.startedAt);
}

export function BotChatTreeWorkerRow({ worker, chatId, chatName, showChat = false, actions, language }: {
  worker: BotChatTreeWorker;
  chatId: string;
  /** The chat it belongs to, for its title and (listed apart from its chat) its second line. */
  chatName: string;
  showChat?: boolean;
  actions: BotChatRowActions;
  language?: Language;
}): React.JSX.Element {
  const t = panelCopy(language);
  const open = botChatWorkerOpen(worker);
  const now = useNow(1_000, worker.state === "running" && !worker.queued);
  const host = actions.hostName(worker.hostId);
  const state = worker.state === "done" ? t.done : worker.state === "failed" ? t.failed : worker.state === "stopped" ? t.stopped : undefined;
  const line2 = [
    showChat ? chatName : undefined,
    worker.automation ? t.automation(worker.automation) : undefined,
    worker.chat ? t.chatTurn : undefined,
    host ? t.onHost(host) : undefined,
    worker.target,
    worker.branch,
    state,
    worker.summary,
  ].filter(Boolean).join(" · ");
  const terminal = worker.transport === "tmux" && Boolean(worker.sessionId);
  return (
    <div className={`bot-panel-worker${open ? "" : " bot-panel-worker--settled"}${worker.state === "needs-you" ? " bot-panel-worker--needs-you" : ""}`}>
      <button
        type="button"
        className="bot-panel-worker__open"
        title={terminal ? `${t.openTerminal} · ${worker.title}` : `${t.openConversation} · ${worker.title}`}
        onClick={() => actions.openWorker(worker, chatId)}
      >
        <span className="bot-panel-row__icon"><WorkerStateIcon worker={worker} /></span>
        <span className="bot-panel-row__copy">
          <span className="bot-panel-row__title">
            <span>{worker.title}</span>
            <small className="bot-panel-row__meta">{workerMeta(t, worker, now)}</small>
          </span>
          {line2 ? <span className="bot-panel-row__detail">{line2}</span> : null}
        </span>
      </button>
      <span className="bot-panel-worker__actions">
        {terminal ? (
          <button type="button" className="bot-panel-mini" title={t.openConversation} aria-label={`${t.openConversation}：${worker.title}`} onClick={() => actions.openChat(chatId)}>
            <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.5"><path d="M3 3.5h10v7H7l-3 2.5v-2.5H3z" /></svg>
          </button>
        ) : null}
        {open ? (
          <button type="button" className="bot-panel-mini" title={t.stop} aria-label={`${t.stop}：${worker.title}`} onClick={() => actions.stopWorker(worker)}>
            <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true"><rect x="4" y="4" width="8" height="8" rx="1.5" fill="currentColor" /></svg>
          </button>
        ) : null}
      </span>
    </div>
  );
}

/** The line under a chat's title: what is going on in it, or the last thing said. */
function chatLine(t: PanelCopy, chat: BotChatTreeChat): string {
  if (chat.live === "replying") return t.replying;
  const place = chat.origin === "thread" ? chat.parentTitle : undefined;
  return [place, chat.closed ? t.closed : undefined, chat.preview].filter(Boolean).join(" · ");
}

function ChatRowWork({ t, chat }: { t: PanelCopy; chat: BotChatTreeChat }): React.JSX.Element | null {
  const waiting = chatWaitingCount(chat);
  const running = chatRunningCount(chat);
  if (waiting + running === 0 && chat.live !== "needs-you") return null;
  return (
    <span className="bot-panel-chat__work">
      {waiting > 0 || chat.live === "needs-you" ? (
        <span className="bot-panel-chat__count bot-panel-chat__count--waiting">
          <span className="bot-panel-state bot-panel-state--needs-you" aria-hidden="true" />
          {waiting > 0 ? t.needsYouCount(waiting) : t.waiting}
        </span>
      ) : null}
      {running > 0 ? (
        <span className="bot-panel-chat__count">
          <span className="bot-spinner bot-panel-icon" aria-hidden="true" />
          {t.runningCount(running)}
        </span>
      ) : null}
    </span>
  );
}

const originGlyph: Record<BotChatTreeChat["origin"], string> = { direct: "●", group: "◆", thread: "▸" };

export function BotChatTreeGroup({ chat, unfolded, onFold, loadMore, actions, language }: {
  chat: BotChatTreeChat;
  /** The panel's own fold; null for a search's chat hit, which lists no workers. */
  unfolded: boolean | null;
  onFold(open: boolean): void;
  loadMore(chatId: string): void;
  actions: BotChatRowActions;
  language?: Language;
}): React.JSX.Element {
  const t = panelCopy(language);
  const [limit, setLimit] = useState(CHATS_TAB_FIRST_WORKERS);
  const foldable = unfolded !== null && chat.runningTotal + chat.finishedTotal > 0;
  const open = foldable && unfolded === true;
  const { workers, more, read } = chatsTabWorkers(chat, limit);
  const title = chat.title || t.untitled;
  const chatName = chat.parentTitle ? `${chat.parentTitle} › ${title}` : title;
  const counts = chatFoldCounts(chat);
  const kind = chat.origin === "direct" ? t.direct : chat.origin === "group" ? t.group : t.thread;
  const toggle = (): void => {
    if (!open && read) loadMore(chat.chatId);
    onFold(!open);
  };
  const showMore = (): void => {
    const next = limit + CHAT_TREE_CAPS.step;
    if (chatsTabWorkers(chat, next).read) loadMore(chat.chatId);
    setLimit(next);
  };
  return (
    <div className={`bot-panel-chat${chat.closed ? " bot-panel-chat--closed" : ""}`}>
      <div className="bot-panel-chat__row">
        {foldable ? (
          <button type="button" className="bot-panel-chat__fold" aria-expanded={open} aria-label={open ? t.fold(title) : t.unfold(title)} onClick={toggle}>
            <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true" className={open ? "is-open" : undefined}><path d="M6 3.5 10.5 8 6 12.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
          </button>
        ) : <span className="bot-panel-chat__origin" title={kind} aria-hidden="true">{originGlyph[chat.origin]}</span>}
        <button
          type="button"
          className="bot-panel-chat__open"
          aria-label={`${kind} · ${chatName}`}
          onClick={(event) => { if (event.detail <= 1) actions.openChat(chat.chatId); }}
        >
          <span className="bot-panel-row__title">
            <span>{title}</span>
            <small className="bot-panel-row__meta">{counts ? null : chat.lastActiveAt > 0 ? agoText(chat.lastActiveAt, Date.now(), language) : null}</small>
          </span>
          <span className="bot-panel-chat__line">
            <span className="bot-panel-row__detail">{chatLine(t, chat)}</span>
            <ChatRowWork t={t} chat={chat} />
          </span>
        </button>
      </div>
      {open ? (
        <div className="bot-panel-chat__workers">
          {workers.map((worker) => <BotChatTreeWorkerRow key={worker.key} worker={worker} chatId={chat.chatId} chatName={chatName} actions={actions} {...(language ? { language } : {})} />)}
          {more > 0 || limit > CHATS_TAB_FIRST_WORKERS ? (
            <div className="bot-panel-paging">
              {more > 0 ? <button type="button" onClick={showMore}>{t.showMore(Math.min(more, CHAT_TREE_CAPS.step))}</button> : null}
              {limit > CHATS_TAB_FIRST_WORKERS ? <button type="button" onClick={() => setLimit(CHATS_TAB_FIRST_WORKERS)}>{t.fewer}</button> : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
