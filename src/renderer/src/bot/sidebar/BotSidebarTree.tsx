import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { BotConversationRecord, BotRecord, BotStatus } from "../../../../shared/bot-contracts";
import {
  botChatTreeCursor,
  chatFoldCounts,
  mergeShownFinished,
  orderBotChats,
  type BotChatTreeChat,
  type BotChatTreeRead,
  type BotChatTreeWorker,
} from "../../../../shared/bot-chat-tree";
import { botViewChannels } from "../../../../shared/bot-views";
import type { Language } from "../../../../shared/contracts";
import { agentBackendLabel } from "../../../../shared/execution-contracts";
import { activeLanguage } from "../../locale";
import { AvatarContent, avatarStyle } from "../avatars";
import type { BotClient } from "../bot-client";
import { WorkerStateIcon } from "../panel/BotChatTreeRows";
import "../panel/bot-panel.css";
import { arrangeBotSidebarEntries, DEFAULT_BOT_SIDEBAR_VIEW, matchBotSearchText } from "./bot-sidebar-view";
import { BotSidebarMenu, type useBotSidebarArrangement } from "./use-bot-sidebar-arrangement";
import "./bot-sidebar-tree.css";

type ConversationStatus = { label?: string; tone?: "running" | "waiting" | "idle"; unreadCount?: number; botStatus?: BotStatus };

export interface BotSidebarConversationRow {
  shell: React.ComponentPropsWithoutRef<"div"> & { "data-swipe-id"?: string };
  button: React.ComponentPropsWithoutRef<"button"> & { "data-conversation-id": string };
  avatar: React.ReactNode;
  actions?: React.ReactNode;
}

export interface BotSidebarTreeProps {
  client: BotClient;
  bots: readonly BotRecord[];
  conversations: readonly BotConversationRecord[];
  /** The active parent conversation and, when open, its task thread. */
  activeConversationId?: string;
  activeThreadId?: string;
  /** A terminal is frontmost when false. The current Bot stays marked in the list. */
  active?: boolean;
  statusOf?(conversation: BotConversationRecord): ConversationStatus | undefined;
  /** Per-Bot revisions coalesced from `bot:changed`. */
  refreshByBot?: ReadonlyMap<string, number>;
  onSelectConversation(conversationId: string, threadId?: string): void;
  onOpenWorker?(worker: BotChatTreeWorker, chat: BotChatTreeChat, botId: string): void;
  onOpenNewFromTemplate?(): void;
  onOpenNewBlankBot?(): void;
  onOpenNewGroup?(): void;
  onOpenImportBot?(): void;
  onEditBot?(bot: BotRecord): void;
  onContextMenuConversation?(event: React.MouseEvent, conversation: BotConversationRecord): void;
  /** When provided, the workspace owns the search query. */
  searchQuery?: string;
  /** Use the workspace's saved order and filters and its search controls. */
  arrangement?: Pick<ReturnType<typeof useBotSidebarArrangement>, "tools" | "searchField" | "query" | "matchOrder" | "empty" | "name" | "line">;
  conversationRow?(conversation: BotConversationRecord, bot: BotRecord | undefined, members: readonly BotRecord[]): BotSidebarConversationRow;
  toolbarActions?: React.ReactNode;
  hideCreateMenu?: boolean;
  /** In the app the existing Bots section owns the heading and collapse control. */
  toolbarTarget?: HTMLElement | null;
  emptyMessage?: string;
  language?: Language;
}

const workerStateLabelsZh: Record<BotChatTreeWorker["state"], string> = {
  running: "运行中", "needs-you": "等你决定", unreachable: "连接中断", done: "已完成", failed: "失败", stopped: "已停止",
};
const workerStateLabelsEn: Record<BotChatTreeWorker["state"], string> = {
  running: "Running", "needs-you": "Needs you", unreachable: "Unreachable", done: "Done", failed: "Failed", stopped: "Stopped",
};
const toneLabelsZh = { running: "运行中", waiting: "等你决定", idle: "空闲" };
const toneLabelsEn = { running: "Running", waiting: "Needs you", idle: "Idle" };

function conversationTime(conversation: BotConversationRecord): number {
  return Math.max(Date.parse(conversation.updatedAt) || 0, Date.parse(conversation.lastMessage?.createdAt ?? "") || 0);
}

function messagePreview(conversation: BotConversationRecord): string | undefined {
  const firstLine = conversation.lastMessage?.text.trim().split("\n", 1)[0]?.trim();
  return firstLine && firstLine.length > 160 ? `${firstLine.slice(0, 159)}…` : firstLine;
}

function shortAge(at: number, now: number, en: boolean): string | undefined {
  if (!at) return undefined;
  const minutes = Math.floor(Math.max(0, now - at) / 60_000);
  if (minutes === 0) return en ? "Now" : "刚刚";
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h`;
  return `${Math.floor(minutes / 1440)}d`;
}

function chatTone(chat?: BotChatTreeChat): ConversationStatus["tone"] {
  if (!chat) return undefined;
  const counts = chatFoldCounts(chat);
  if (chat.live === "needs-you" || counts?.waiting) return "waiting";
  if (chat.live === "replying" || counts?.running) return "running";
  return "idle";
}

function statusText({ label, tone, unreadCount = 0 }: ConversationStatus, en: boolean): string {
  const toneLabels = en ? toneLabelsEn : toneLabelsZh;
  return [label ?? (tone && toneLabels[tone]), unreadCount > 0 ? (en ? `${unreadCount} unread` : `${unreadCount} 条未读`) : undefined].filter(Boolean).join(" · ");
}

function SidebarAvatar({ members, kind }: { members: readonly BotRecord[]; kind: BotConversationRecord["kind"] }): React.JSX.Element {
  return (
    <span className="bot-sidebar-tree__avatar" data-stacked={members.length > 1 || undefined} aria-hidden="true">
      {members.length === 0 ? <span className="bot-sidebar-tree__face">{kind === "group" ? "👥" : "🤖"}</span> : members.slice(0, 2).map((bot) => (
        <span key={bot.id} className="bot-sidebar-tree__face" data-kind={bot.avatarKind} style={avatarStyle(bot.id, bot.avatarColor)}>
          <AvatarContent appearance={bot} name={bot.name} />
        </span>
      ))}
    </span>
  );
}

const rowButton = ".bot-sidebar-tree__open";
const treeItem = '[role="treeitem"]';
const SEARCH_DELAY_MS = 200;

function focusableRow(item: Element | null | undefined): HTMLButtonElement | null | undefined {
  return item?.querySelector<HTMLButtonElement>(`:scope > .bot-sidebar-tree__row ${rowButton}`);
}

function setTreeTabStop(tree: HTMLElement, next?: HTMLButtonElement): void {
  const current = tree.querySelector<HTMLButtonElement>(`${rowButton}[tabindex="0"]`);
  if (!next) {
    if (current) return;
    next = focusableRow(tree.querySelector(`${treeItem}[aria-selected="true"]`)) ?? tree.querySelector<HTMLButtonElement>(rowButton) ?? undefined;
  }
  if (current === next) return;
  if (current) current.tabIndex = -1;
  if (next) next.tabIndex = 0;
}

function navigateTree(event: React.KeyboardEvent<HTMLDivElement>): void {
  if (!(event.target instanceof HTMLButtonElement)) return;
  const item = event.target.closest(treeItem);
  const row = focusableRow(item);
  if (!item || !row) return;
  if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
    event.preventDefault();
    const expanded = item.getAttribute("aria-expanded");
    const unfold = event.key === "ArrowRight";
    const toggle = unfold ? expanded === "false" : expanded === "true";
    if (toggle) {
      row.focus();
      item.querySelector<HTMLButtonElement>(":scope > .bot-sidebar-tree__row > .bot-sidebar-tree__fold")?.click();
    } else if (expanded === "true" && unfold) {
      focusableRow(item.querySelector(`:scope > [role="group"] > ${treeItem}`))?.focus();
    } else if (!unfold) {
      focusableRow(item.parentElement?.closest(treeItem))?.focus();
    }
  } else if (["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) {
    event.preventDefault();
    const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>(rowButton)];
    const index = buttons.indexOf(row);
    if (event.key === "Home") buttons[0]?.focus();
    if (event.key === "End") buttons.at(-1)?.focus();
    if (event.key === "ArrowUp" && index > 0) buttons[index - 1]?.focus();
    if (event.key === "ArrowDown") buttons[index + 1]?.focus();
  }
}

function TreeRow({ name, displayName, icon, detail, description, age, status, trailing, variant, selected, current, searchMatch, expanded, en = false, onToggle, onOpen, onEdit, onContextMenu, conversationRow, children }: {
  name: string;
  displayName?: React.ReactNode;
  icon?: React.ReactNode;
  detail?: React.ReactNode;
  description?: string;
  age?: string;
  status?: ConversationStatus;
  trailing?: React.ReactNode;
  variant?: "conversation" | "worker" | "more";
  selected?: boolean;
  current?: boolean;
  searchMatch?: boolean;
  expanded?: boolean;
  en?: boolean;
  onToggle?: () => void;
  onOpen?: React.MouseEventHandler<HTMLButtonElement>;
  onEdit?: () => void;
  onContextMenu?: React.MouseEventHandler<HTMLButtonElement>;
  conversationRow?: BotSidebarConversationRow;
  children?: React.ReactNode;
}): React.JSX.Element {
  const foldLabel = en ? `${expanded ? "Collapse" : "Expand"} ${name}` : `${expanded ? "收起" : "展开"} ${name}`;
  const editLabel = en ? `Edit Bot profile: ${name}` : `编辑 Bot 资料：${name}`;
  const indicator = status ? statusText(status, en) : "";
  const unread = (status?.unreadCount ?? 0) > 0;
  const detailText = typeof detail === "string" ? detail : undefined;
  const button = (
    <button
      {...conversationRow?.button}
      type="button"
      className={["bot-sidebar-tree__open", conversationRow?.button.className].filter(Boolean).join(" ")}
      tabIndex={-1}
      aria-label={name}
      aria-description={[detailText, description, age, indicator].filter(Boolean).join(" · ") || undefined}
      aria-disabled={!onOpen || undefined}
      data-search-match={searchMatch || undefined}
      onClick={onOpen}
      onContextMenu={onContextMenu}
      onKeyDown={onEdit ? (event) => { if (event.key === "F2") { event.preventDefault(); onEdit(); } } : undefined}
    >
      {icon ? <span className="bot-sidebar-tree__icon" aria-hidden="true">{icon}</span> : null}
      <span className={conversationRow ? "bot-sidebar-tree__copy bot-conversation__copy" : "bot-sidebar-tree__copy"}>
        {conversationRow ? (
          <span className="bot-conversation__title"><strong className="bot-sidebar-tree__name" title={name}>{displayName ?? name}</strong></span>
        ) : <span className="bot-sidebar-tree__name" title={name}>{name}</span>}
        {detail ? <span className="bot-sidebar-tree__preview" title={detailText}>{detail}</span> : null}
      </span>
      {trailing}
      {age ? <small className="bot-sidebar-tree__age">{age}</small> : null}
      {indicator ? <span className={status?.botStatus ? `bot-status-dot bot-status-dot--${status.botStatus}` : "bot-sidebar-tree__dot"}
        data-tone={status?.tone} data-unread={unread || undefined} title={indicator} aria-hidden="true" /> : null}
    </button>
  );
  return (
    <div role="treeitem" aria-label={name} aria-selected={selected} aria-expanded={expanded} data-current={current || undefined}>
      <div className="bot-sidebar-tree__row" data-variant={variant}>
        {onToggle ? (
          <button type="button" className="bot-sidebar-tree__fold" tabIndex={-1} aria-expanded={expanded} aria-label={foldLabel} title={foldLabel} onClick={onToggle}>
            <span aria-hidden="true">{expanded ? "▾" : "▸"}</span>
          </button>
        ) : <span className="bot-sidebar-tree__spacer" aria-hidden="true" />}
        {conversationRow ? <div {...conversationRow.shell}>{conversationRow.actions}{button}</div> : button}
        {onEdit ? <button type="button" className="bot-sidebar-tree__edit" tabIndex={-1} aria-label={editLabel} title={`${editLabel} (F2)`} onClick={onEdit}>✎</button> : null}
      </div>
      {children ? <div role="group" className="bot-sidebar-tree__branch">{children}</div> : null}
    </div>
  );
}

const noWorkers: readonly BotChatTreeWorker[] = [];
type ChatSearchMatch = { own: boolean; workers: ReadonlySet<string> };

function SidebarChat({ client, botId, chat, name, home = false, selected, age, status, query, searchMatch, en, onOpen, onOpenWorker }: {
  client: BotClient;
  botId: string;
  chat?: BotChatTreeChat;
  name: string;
  home?: boolean;
  selected: boolean;
  age?: string;
  status: ConversationStatus;
  query: string;
  searchMatch?: ChatSearchMatch;
  en: boolean;
  onOpen: () => void;
  onOpenWorker: BotSidebarTreeProps["onOpenWorker"];
}): React.JSX.Element {
  const [fold, setFold] = useState<boolean>();
  const [searchFold, setSearchFold] = useState<{ query: string; open: boolean }>();
  const [history, setHistory] = useState<{ client: BotClient; source: BotChatTreeChat; workers: BotChatTreeWorker[]; total: number }>();
  const [loading, setLoading] = useState(false);
  const [pageFailed, setPageFailed] = useState(false);
  const running = chat?.running ?? noWorkers;
  const saved = !query && history?.client === client ? history : undefined;
  const finished = chat && saved ? mergeShownFinished(chat.finished, saved.workers, new Set(running.map((worker) => worker.key))) : chat?.finished ?? noWorkers;
  const foldable = Boolean(chat && (query ? running.length + finished.length > 0 : chat.runningTotal + chat.finishedTotal > 0 || finished.length > 0));
  const storedFold = query ? (searchFold?.query === query ? searchFold.open : undefined) : fold;
  const open = foldable && (storedFold ?? (Boolean(searchMatch?.workers.size) || (!home && running.length > 0)));
  const total = saved && saved.source === chat ? saved.total : chat?.finishedTotal;
  const hasMore = !query && (total ?? 0) > finished.length;

  const loadMore: React.MouseEventHandler<HTMLButtonElement> = async (event) => {
    if (!chat || loading) return;
    const button = event.currentTarget;
    const last = finished.at(-1);
    setLoading(true);
    setPageFailed(false);
    try {
      const result = await client.invoke<BotChatTreeRead>(botViewChannels.chatTree, { botId, chatId: chat.chatId, ...(last ? { finishedAfter: botChatTreeCursor(last) } : {}) });
      const page = result?.chats?.find((candidate) => candidate.chatId === chat.chatId);
      if (!page) throw new Error("Chat history unavailable");
      // Keep the workers already shown if a refresh added newer ones above this page's cursor.
      const workers = mergeShownFinished(page.finished, finished, new Set(page.running.map((worker) => worker.key)));
      const total = workers.length > finished.length ? page.finishedTotal : workers.length;
      if (total <= workers.length && document.activeElement === button) {
        focusableRow(button.closest(treeItem)?.parentElement?.closest(treeItem))?.focus();
      }
      setHistory({ client, source: chat, workers, total });
    } catch {
      setPageFailed(true);
    } finally {
      setLoading(false);
    }
  };

  const workerStateLabels = en ? workerStateLabelsEn : workerStateLabelsZh;
  const activeWorkers = home ? chat?.runningTotal ?? 0 : 0;
  const activeLabel = activeWorkers > 0 ? (en ? `${activeWorkers} active ${activeWorkers === 1 ? "task" : "tasks"}` : `${activeWorkers} 个活跃任务`) : undefined;
  return (
    <TreeRow name={name} icon={home ? "🏠" : "💬"} selected={selected} age={age} status={status} description={activeLabel} en={en}
      trailing={activeLabel ? <small className="bot-sidebar-tree__badge" title={activeLabel}>{activeWorkers}</small> : undefined}
      onOpen={onOpen} searchMatch={searchMatch?.own} expanded={foldable ? open : undefined}
      onToggle={foldable ? () => query ? setSearchFold({ query, open: !open }) : setFold(!open) : undefined}>
      {open && chat ? (
        <>
          {[...running, ...finished].map((worker) => {
            const agent = worker.agent ? agentBackendLabel(worker.agent) : "Agent";
            const state = worker.queued ? (en ? "Queued" : "排队中") : workerStateLabels[worker.state];
            return <TreeRow key={worker.key} name={worker.title} variant="worker" description={`${agent} · ${state}`} searchMatch={searchMatch?.workers.has(worker.key)} en={en}
              icon={<span className="bot-sidebar-tree__worker-icon" title={state}><WorkerStateIcon worker={worker} /></span>}
              trailing={<small className="bot-sidebar-tree__agent" title={agent}>{agent}</small>}
              onOpen={onOpenWorker ? () => onOpenWorker(worker, chat, botId) : undefined} />;
          })}
          {hasMore ? <TreeRow variant="more" en={en} name={en ? "Load more history" : "加载更多历史记录"} detail={loading ? (en ? "Loading…" : "正在加载…") : pageFailed ? (en ? "Failed to load, click to retry" : "加载失败，点击重试") : undefined} onOpen={loading ? undefined : loadMore} /> : null}
        </>
      ) : null}
    </TreeRow>
  );
}

type MenuAction = { label: string; action?: () => void; checked?: boolean };

function ToolbarMenu({ label, icon, items }: { label: string; icon: string; items: readonly MenuAction[] }): React.JSX.Element {
  return (
    <BotSidebarMenu label={label} buttonClassName="bot-sidebar-tree__tool" menuClassName="bot-sidebar-tree__menu"
      icon={<span aria-hidden="true" data-glyph={icon}>{icon}</span>}>
      {(close) => items.map(({ label: itemLabel, action, checked }) => (
        <button key={itemLabel} type="button" role={checked === undefined ? "menuitem" : "menuitemcheckbox"} aria-checked={checked}
          tabIndex={-1} disabled={!action} onClick={() => { close(); action?.(); }}>
          <span>{itemLabel}</span>{checked ? <span aria-hidden="true">✓</span> : null}
        </button>
      ))}
    </BotSidebarMenu>
  );
}

function directChats(tree: BotChatTreeRead | null | undefined, conversationId: string): { home?: BotChatTreeChat; threads: BotChatTreeChat[] } {
  const chats = tree?.chats ?? [];
  return {
    home: chats.find((chat) => chat.origin === "direct" && chat.chatId === conversationId),
    threads: orderBotChats(chats.filter((chat) => chat.origin === "thread" && (!chat.parentId || chat.parentId === conversationId))),
  };
}

/** The workspace snapshot may only contain parents. Status lookups can still address a thread by id. */
function threadStatusRecord(parent: BotConversationRecord, chat: BotChatTreeChat): BotConversationRecord {
  return {
    ...parent, id: chat.chatId, name: chat.title, parentId: parent.id, taskId: chat.taskId,
    lastMessage: undefined, messageCount: 0, updatedAt: chat.lastActiveAt ? new Date(chat.lastActiveAt).toISOString() : parent.updatedAt,
  };
}

type SearchRequest = { query: string };
type TreeRead = { attemptedRevision?: number; search?: SearchRequest; value: BotChatTreeRead | null; failed: boolean };

export function BotSidebarTree(props: BotSidebarTreeProps): React.JSX.Element {
  const { client, bots, conversations, activeConversationId, activeThreadId, active = true, statusOf, refreshByBot, searchQuery, arrangement, toolbarTarget, language } = props;
  const en = activeLanguage(language) === "en";
  const [sectionOpen, setSectionOpen] = useState(true);
  const [searchOpen, setSearchOpen] = useState(false);
  const [localQuery, setLocalQuery] = useState("");
  const [hideGroups, setHideGroups] = useState(false);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const [searchFolds, setSearchFolds] = useState<ReadonlySet<string>>(() => new Set());
  const [searchRequest, setSearchRequest] = useState<SearchRequest>();
  const [now, setNow] = useState(() => Date.now());
  const query = (arrangement?.query ?? searchQuery ?? localQuery).trim();
  const search = searchRequest?.query === query ? searchRequest : undefined;
  const externallyArranged = arrangement !== undefined;
  const matchOrder = arrangement?.matchOrder;
  const treeId = useId();
  const searchId = useId();
  const searchButton = useRef<HTMLButtonElement>(null);
  const treeElement = useRef<HTMLDivElement>(null);

  // Normal trees stay cached while folded. A filtered response belongs to one search and one Bot.
  const requests = useMemo(() => new Set<string>(), [client]);
  const [cache, setCache] = useState(() => ({ requests, trees: new Map<string, TreeRead>(), searches: new Map<string, TreeRead>() }));
  if (cache.requests !== requests) setCache({ requests, trees: new Map(), searches: new Map() });
  useEffect(() => {
    if (!sectionOpen) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, [sectionOpen]);
  useEffect(() => { if (query) setSectionOpen(true); }, [query]);
  useEffect(() => { setSearchFolds((folds) => folds.size ? new Set() : folds); }, [query]);
  useEffect(() => {
    if (!query) { setSearchRequest(undefined); return; }
    const timer = window.setTimeout(() => setSearchRequest({ query }), SEARCH_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [query]);

  const byId = useMemo(() => new Map(conversations.map((conversation) => [conversation.id, conversation])), [conversations]);
  const entries = useMemo(() => {
    const byBot = new Map(bots.map((bot) => [bot.id, bot]));
    const roots = conversations.filter((conversation) => !conversation.parentId).map((conversation) => {
      const botId = conversation.kind === "direct" ? conversation.memberIds[0] : undefined;
      const members = conversation.memberIds.flatMap((id) => byBot.get(id) ?? []);
      const bot = botId ? byBot.get(botId) : undefined;
      return {
        id: conversation.id, kind: conversation.kind, name: bot?.name ?? conversation.name, conversation, botId, bot, members,
        activityAt: conversationTime(conversation), preview: messagePreview(conversation), busy: false, needsYou: false,
      };
    });
    return externallyArranged ? roots : arrangeBotSidebarEntries(roots, { ...DEFAULT_BOT_SIDEBAR_VIEW, hideGroups });
  }, [bots, conversations, externallyArranged, hideGroups]);

  const matches = useMemo(() => {
    const contains = (text: string | undefined): boolean => Boolean(text && matchBotSearchText(text, query));
    const hasMatch = (match?: ChatSearchMatch): boolean => Boolean(match && (match.own || match.workers.size));
    const rows = entries.flatMap((entry) => {
      const { conversation, botId, bot } = entry;
      const cached = botId ? (query ? cache.searches : cache.trees).get(botId) : undefined;
      const read = cached?.search === search ? cached : undefined;
      const result = read?.value;
      const { home, threads } = directChats(result, conversation.id);
      const hits = result?.matches && new Map(result.matches.map(({ chatId, workerKeys }) => [chatId, workerKeys]));
      const searchMatchFor = (chat: BotChatTreeChat): ChatSearchMatch | undefined => {
        if (!query) return undefined;
        const keys = hits?.get(chat.chatId);
        const own = hits ? keys === null : [chat.title, chat.preview].some(contains);
        const workers = keys ?? [...chat.running, ...chat.finished].filter((worker) => contains(worker.title)).map((worker) => worker.key);
        return { own, workers: new Set(workers) };
      };
      const homeMatch = home && searchMatchFor(home);
      const preview = entry.preview || home?.preview;
      const own = !query || matchOrder?.has(entry.id) || [entry.name, conversation.name, bot?.responsibility, preview].some(contains);
      const matchingThreads = threads.map((chat) => ({ chat, match: searchMatchFor(chat) })).filter(({ match }) => own || hasMatch(match));
      if (!own && !matchingThreads.length && !hasMatch(homeMatch) && !read?.failed) return [];
      const open = Boolean(botId && (query ? !searchFolds.has(botId) : expanded.has(botId)));
      return [{ ...entry, home, homeMatch, threads: matchingThreads, preview, open, failed: read?.failed }];
    });
    if (matchOrder?.size) {
      const orderOf = (id: string): number => matchOrder.get(id) ?? Number.MAX_SAFE_INTEGER;
      rows.sort((a, b) => orderOf(a.id) - orderOf(b.id));
    }
    return rows;
  }, [entries, cache, query, search, expanded, searchFolds, matchOrder]);

  useEffect(() => {
    if (!sectionOpen || (query && !search)) return;
    const slot = search ? "searches" : "trees";
    for (const { botId } of entries) {
      if (!botId || (!search && !expanded.has(botId)) || requests.has(botId)) continue;
      const previous = cache[slot].get(botId);
      const revision = refreshByBot?.get(botId) ?? 0;
      if (previous?.search === search && previous?.attemptedRevision === revision) continue;
      requests.add(botId);
      void (async () => {
        let result: BotChatTreeRead | null = null;
        try {
          const value = await client.invoke<BotChatTreeRead>(botViewChannels.chatTree, search ? { botId, query: search.query } : { botId });
          if (Array.isArray(value?.chats)) result = value;
        } catch {
          // Lightweight clients can still open the pinned chat without a tree read.
        }
        requests.delete(botId);
        setCache((current) => {
          if (current.requests !== requests) return current;
          const old = current[slot].get(botId);
          const value = result ?? (old?.search === search ? old?.value ?? null : null);
          return { ...current, [slot]: new Map(current[slot]).set(botId, { attemptedRevision: revision, search, value, failed: result === null }) };
        });
      })();
    }
  }, [cache, client, entries, expanded, query, refreshByBot, requests, search, sectionOpen]);

  const retryTree = (botId: string): void => {
    const slot = search ? "searches" : "trees";
    setCache((current) => {
      const read = current[slot].get(botId);
      if (!read?.failed || read.attemptedRevision === undefined) return current;
      return { ...current, [slot]: new Map(current[slot]).set(botId, { ...read, attemptedRevision: undefined }) };
    });
  };

  useLayoutEffect(() => { if (treeElement.current) setTreeTabStop(treeElement.current); });
  const focusNestedMatch = (): boolean => {
    const match = treeElement.current?.querySelector<HTMLButtonElement>(`${rowButton}[data-search-match]`);
    match?.focus();
    return Boolean(match);
  };

  const toggleBot = (botId: string, open: boolean): void => {
    (query ? setSearchFolds : setExpanded)((current) => {
      const next = new Set(current);
      if (query ? !open : open) next.add(botId);
      else next.delete(botId);
      return next;
    });
  };
  const collapseAll = (): void => {
    setExpanded(new Set());
    if (query) setSearchFolds(new Set(entries.flatMap(({ botId }) => botId ? [botId] : [])));
  };
  const closeSearch = (): void => {
    setSearchOpen(false);
    setLocalQuery("");
    searchButton.current?.focus();
  };

  const createActions: MenuAction[] = [
    { label: en ? "New Bot from template" : "从模板新建 Bot", action: props.onOpenNewFromTemplate },
    { label: en ? "Blank Bot" : "空白 Bot", action: props.onOpenNewBlankBot },
    { label: en ? "New group chat" : "新建群聊", action: props.onOpenNewGroup },
    { label: en ? "Import Bot…" : "导入 Bot…", action: props.onOpenImportBot },
  ];
  const tools = (
    <div className="bot-sidebar-tree__tools">
      {arrangement ? arrangement.tools(collapseAll, props.hideCreateMenu ? createActions : undefined) : (
        <>
          <button type="button" className="bot-sidebar-tree__tool" ref={searchButton} aria-label={en ? "Search Bots" : "搜索 Bots"} title={en ? "Search Bots" : "搜索 Bots"}
            aria-expanded={sectionOpen && searchOpen} aria-controls={sectionOpen && searchOpen ? searchId : undefined}
            onClick={() => { if (sectionOpen && searchOpen) closeSearch(); else { setSectionOpen(true); setSearchOpen(true); } }}>
            <span aria-hidden="true" className="bot-sidebar-tree__search-icon" />
          </button>
          <ToolbarMenu label={en ? "Filter and collapse Bots" : "筛选和折叠 Bot"} icon="≡" items={[
            { label: en ? "Collapse all Bots" : "收起全部 Bot", action: collapseAll },
            { label: en ? "Hide group chats" : "隐藏群聊", checked: hideGroups, action: () => setHideGroups(!hideGroups) },
          ]} />
        </>
      )}
      {props.toolbarActions}
      {!props.hideCreateMenu && (
        <ToolbarMenu label={en ? "New Bot or group chat" : "新建 Bot 或群聊"} icon="+" items={createActions} />
      )}
    </div>
  );

  return (
    <section className="bot-sidebar-tree" aria-label={toolbarTarget === undefined ? "Bots" : undefined}>
      {toolbarTarget === undefined ? (
        <div className="bot-sidebar-tree__toolbar">
          <button type="button" className="bot-sidebar-tree__heading" aria-expanded={sectionOpen} aria-controls={sectionOpen ? treeId : undefined} onClick={() => setSectionOpen(!sectionOpen)}>
            <span aria-hidden="true">{sectionOpen ? "▾" : "▸"}</span> Bots
          </button>
          {tools}
        </div>
      ) : toolbarTarget ? createPortal(tools, toolbarTarget) : null}
      {sectionOpen && arrangement ? arrangement.searchField(focusNestedMatch) : null}
      {sectionOpen && !arrangement && searchOpen ? (
        <input type="search" id={searchId} className="bot-sidebar-tree__search" aria-label={en ? "Search Bots, groups, and tasks" : "搜索 Bot、群聊和任务"} placeholder={en ? "Search Bots, groups, and tasks" : "搜索 Bot、群聊和任务"}
          autoFocus value={searchQuery ?? localQuery} readOnly={searchQuery !== undefined} onChange={(event) => setLocalQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); closeSearch(); }
            if (event.key === "ArrowDown") { event.preventDefault(); treeElement.current?.querySelector<HTMLButtonElement>(rowButton)?.focus(); }
            if (event.key === "Enter" && !event.nativeEvent.isComposing && focusNestedMatch()) event.preventDefault();
          }} />
      ) : null}
      {sectionOpen ? <>
        <div ref={treeElement} id={treeId} className="bot-sidebar-tree__list" role="tree" aria-label="Bots" onKeyDown={navigateTree}
          onFocus={(event) => {
            if (event.target instanceof HTMLButtonElement) {
              const button = focusableRow(event.target.closest(treeItem));
              if (button) setTreeTabStop(event.currentTarget, button);
            }
          }}>
          {matches.map(({ id, name, kind, conversation, botId, bot, members, activityAt, home, homeMatch, threads, preview, open, failed }) => {
            const current = activeConversationId === id;
            const selected = active && current;
            const rootStatus = statusOf?.(conversation);
            const status = { ...rootStatus, tone: rootStatus?.tone ?? chatTone(home) };
            const time = shortAge(activityAt, now, en);
            const row = props.conversationRow?.(conversation, bot, members);
            return (
              <TreeRow key={id} name={name} displayName={arrangement?.name(conversation)} variant="conversation" conversationRow={row} en={en}
                icon={row?.avatar ?? <SidebarAvatar members={kind === "direct" ? bot ? [bot] : [] : members} kind={kind} />}
                selected={selected && !open} current={current} detail={arrangement?.line(conversation) ?? preview} age={time} status={status} expanded={botId ? open : undefined}
                onToggle={botId ? () => toggleBot(botId, !open) : undefined}
                onOpen={(event) => {
                  row?.button.onClick?.(event);
                  if (event.defaultPrevented) return;
                  if (botId && !open) toggleBot(botId, true);
                  props.onSelectConversation(id);
                }}
                onEdit={bot && props.onEditBot ? () => props.onEditBot?.(bot) : undefined}
                onContextMenu={props.onContextMenuConversation ? (event) => { event.preventDefault(); props.onContextMenuConversation?.(event, conversation); } : undefined}>
                {botId && open ? <>
                  <SidebarChat client={client} botId={botId} chat={home} name={en ? "Main chat" : "主聊天"} home selected={selected && !activeThreadId} en={en}
                    age={shortAge(home?.lastActiveAt ?? activityAt, now, en) ?? time} status={{ tone: chatTone(home) }} query={query} searchMatch={homeMatch}
                    onOpen={() => props.onSelectConversation(id)} onOpenWorker={props.onOpenWorker} />
                  {failed ? <TreeRow variant="more" en={en} name={en ? "Retry loading tasks" : "重试加载任务"} description={en ? "Failed to load task list" : "任务列表加载失败"} onOpen={() => retryTree(botId)} /> : null}
                  {threads.map(({ chat, match }) => {
                    const threadStatus = statusOf?.(byId.get(chat.chatId) ?? threadStatusRecord(conversation, chat));
                    return <SidebarChat key={chat.chatId} client={client} botId={botId} chat={chat} name={chat.title || (en ? "Task thread" : "任务线程")} en={en}
                      selected={selected && activeThreadId === chat.chatId} age={shortAge(chat.lastActiveAt, now, en)}
                      status={{ ...threadStatus, tone: threadStatus?.tone ?? chatTone(chat) }} query={query} searchMatch={match}
                      onOpen={() => props.onSelectConversation(id, chat.chatId)} onOpenWorker={props.onOpenWorker} />;
                  })}
                </> : null}
              </TreeRow>
            );
          })}
        </div>
        {matches.length === 0 ? <p className="bot-sidebar-tree__empty" role="status">
          {query && entries.some(({ botId }) => botId && (!search || cache.searches.get(botId)?.search !== search)) ? (en ? "Searching…" : "正在搜索…")
            : arrangement?.empty ?? (query ? (en ? "No matching Bots or chats" : "没有匹配的 Bot 或对话") : props.emptyMessage ?? (en ? "No chats yet" : "还没有对话"))}
        </p> : null}
      </> : null}
    </section>
  );
}
