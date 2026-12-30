import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Language } from "../../../shared/contracts";
import { compareDailyChatSummaries, DAILY_CHAT_MAX_TITLE_CHARS, type DailyChatSummary } from "../../../shared/daily-chat";
import { confirmAction } from "../components/ConfirmSheet";
import { InlineTextEdit } from "../InlineTextEdit";
import { formatCompactRelativeTime, useMinuteClock } from "../session/compact-time";
import { PinIcon } from "../session/WorktreeContextMenu";
import { ChevronIcon, MoreIcon } from "../shell/icons";
import { dailyChatError, dailyChatOverlaySkin } from "./use-daily-chats";
import "./daily-chat.css";

const RECENT_LIMIT = 8;
const collapsedKey = "moshi-hub.daily-chat.recents-collapsed.v1";

const copy = {
  "zh-CN": {
    section: "日常聊天", newChat: "新聊天", pinned: "置顶", recent: "最近", more: (count: number) => `展开更多（共 ${count} 条）`, less: "收起",
    write: "运行中", wait: "等待审批", unread: "未读", actions: "更多操作", rename: "重命名", pin: "置顶", unpin: "取消置顶",
    promote: "转入项目工作区…", remove: "删除",
    confirm: (title: string) => `删除「${title}」？这会删除 ELO 内的聊天记录和临时目录。Agent 的原生日志可能仍保留。`,
  },
  en: {
    section: "Daily chat", newChat: "New chat", pinned: "Pinned", recent: "Recent", more: (count: number) => `Show more (${count} total)`, less: "Show less",
    write: "Working", wait: "Awaiting approval", unread: "Unread", actions: "More actions", rename: "Rename", pin: "Pin", unpin: "Unpin",
    promote: "Move to project workspace…", remove: "Delete",
    confirm: (title: string) => `Delete “${title}”? This removes the chat history and scratch directory in ELO. The Agent may retain its own logs.`,
  },
};

export interface DailyChatSidebarSectionProps {
  language: Language;
  chats: readonly DailyChatSummary[];
  activeChatId?: string;
  draftActive?: boolean;
  hideNewAction?: boolean;
  sidebarVisible?: boolean;
  onNewChat(): void;
  onOpenChat(chatId: string): void;
  onRename(chatId: string, title: string): void | Promise<unknown>;
  onPin(chatId: string, pinned: boolean): void | Promise<unknown>;
  onPromote(chatId: string): void;
  onDelete(chatId: string): void | Promise<unknown>;
}

interface MenuPosition {
  chatId: string;
  opener: HTMLElement;
  x: number;
  y: number;
}

export const DailyChatSidebarSection = memo(function DailyChatSidebarSection({
  language, chats, activeChatId, draftActive = false, hideNewAction = false, sidebarVisible = true,
  onNewChat, onOpenChat, onRename, onPin, onPromote, onDelete,
}: DailyChatSidebarSectionProps): React.JSX.Element {
  const t = copy[language];
  const listId = useId();
  const menuId = useId();
  const [collapsed, setCollapsed] = useState(() => {
    try { return window.localStorage.getItem(collapsedKey) === "true"; } catch { return false; }
  });
  const [expanded, setExpanded] = useState(false);
  const [renaming, setRenaming] = useState<string>();
  const [menu, setMenu] = useState<MenuPosition>();
  const [error, setError] = useState("");
  const menuRef = useRef<HTMLDivElement>(null);
  const nowMs = useMinuteClock(sidebarVisible);

  const sorted = useMemo(() => {
    const unique = new Map<string, DailyChatSummary>();
    let inOrder = true;
    for (const [index, chat] of chats.entries()) {
      unique.set(chat.id, chat);
      if (index && compareDailyChatSummaries(chats[index - 1]!, chat) > 0) inOrder = false;
    }
    return inOrder && unique.size === chats.length ? chats : Array.from(unique.values()).sort(compareDailyChatSummaries);
  }, [chats]);
  const recentCount = useMemo(() => {
    const first = sorted.findIndex((chat) => !chat.pinned);
    return first === -1 ? 0 : sorted.length - first;
  }, [sorted]);
  const rows = useMemo(() => expanded || recentCount <= RECENT_LIMIT ? sorted
    : sorted.slice(0, sorted.length - recentCount + RECENT_LIMIT), [expanded, sorted, recentCount]);
  // In Chat mode only the recents fold. The pinned rows keep their own menus and inline editors.
  const pinnedCount = hideNewAction ? sorted.length - recentCount : 0;
  const visibleRows = useMemo(() => collapsed ? rows.slice(0, pinnedCount) : rows, [collapsed, pinnedCount, rows]);
  const menuChat = menu && sidebarVisible ? visibleRows.find((chat) => chat.id === menu.chatId) : undefined;

  useLayoutEffect(() => {
    if (renaming && (!sidebarVisible || !visibleRows.some((chat) => chat.id === renaming))) setRenaming(undefined);
  }, [sidebarVisible, visibleRows, renaming]);
  useLayoutEffect(() => {
    if (menu && !menuChat) setMenu(undefined);
  }, [menu, menuChat?.id]);

  useLayoutEffect(() => {
    const element = menuRef.current;
    if (!menu || !menuChat || !element) return;
    const { width, height } = element.getBoundingClientRect();
    element.style.left = `${Math.max(8, Math.min(menu.x, window.innerWidth - width - 8))}px`;
    element.style.top = `${Math.max(8, Math.min(menu.y, window.innerHeight - height - 8))}px`;
    element.querySelector("button")?.focus();
  }, [menu, menuChat?.id]);

  useEffect(() => {
    if (!menu || !menuChat) return;
    const dismiss = (event: Event): void => {
      if (event.target instanceof Node && (menuRef.current?.contains(event.target) || menu.opener.contains(event.target))) return;
      setMenu(undefined);
    };
    const onResize = (): void => setMenu(undefined);
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("scroll", dismiss, true);
    window.addEventListener("resize", onResize);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("scroll", dismiss, true);
      window.removeEventListener("resize", onResize);
    };
  }, [menu, menuChat?.id]);

  const run = useCallback(async (action: () => void | Promise<unknown>): Promise<void> => {
    setError("");
    try { await action(); } catch (reason) { setError(dailyChatError(reason)); }
  }, []);
  const togglePin = useCallback((chat: DailyChatSummary) => void run(() => onPin(chat.id, !chat.pinned)), [onPin, run]);
  const finishRename = useCallback((chatId?: string, title?: string) => {
    setRenaming(undefined);
    if (chatId !== undefined && title !== undefined) {
      void run(() => onRename(chatId, title.slice(0, DAILY_CHAT_MAX_TITLE_CHARS)));
    }
  }, [onRename, run]);

  const renderRow = (chat: DailyChatSummary) => (
    <DailyChatRow key={chat.id} chat={chat} t={t} nowMs={nowMs} active={chat.id === activeChatId}
      renaming={renaming === chat.id} menuOpen={menuChat?.id === chat.id} menuId={menuId}
      sidebarVisible={sidebarVisible} onMenu={setMenu} onOpenChat={onOpenChat}
      onPin={togglePin} onFinishRename={finishRename} />
  );

  return (
    <section className="daily-chat-sidebar" aria-label={t.section}>
      {!hideNewAction ? (
        <button type="button" className="daily-chat-sidebar__new" aria-current={draftActive ? "page" : undefined} onClick={onNewChat}>
          <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M13 5H6a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-7m-8 2 1-4 6-6a2 2 0 0 1 3 3l-6 6-4 1Z" />
          </svg>
          {t.newChat}
        </button>
      ) : null}
      {pinnedCount > 0 ? (
        <>
          <div className="daily-chat-sidebar__heading" role="heading" aria-level={3}>{t.pinned}</div>
          <ul className="daily-chat-sidebar__list" aria-label={t.pinned}>{rows.slice(0, pinnedCount).map(renderRow)}</ul>
        </>
      ) : null}
      <button type="button" className="daily-chat-sidebar__heading" aria-controls={listId} aria-expanded={!collapsed} onClick={() => {
        setCollapsed(!collapsed);
        try { window.localStorage.setItem(collapsedKey, String(!collapsed)); } catch { /* Storage is optional. */ }
      }}>
        <span>{t.recent}</span>
        <ChevronIcon size={12} open={!collapsed} />
      </button>
      <div id={listId} hidden={collapsed}>
        <ul className="daily-chat-sidebar__list" aria-label={hideNewAction ? t.recent : undefined}>
          {(pinnedCount ? rows.slice(pinnedCount) : rows).map(renderRow)}
        </ul>
        {recentCount > RECENT_LIMIT ? (
          <button type="button" className="daily-chat-sidebar__more" onClick={() => { setMenu(undefined); setExpanded(!expanded); }}>
            {expanded ? t.less : t.more(recentCount)}
          </button>
        ) : null}
      </div>
      {error ? <p className="daily-chat__error" role="alert">{error}</p> : null}
      {menu && menuChat ? createPortal(
        <div id={menuId} className="daily-chat-menu" role="menu" aria-label={t.actions} ref={menuRef}
          style={dailyChatOverlaySkin(menu.opener)} onKeyDown={(event) => {
          if (event.key === "Escape" || event.key === "Tab") {
            const escape = event.key === "Escape";
            if (escape) { event.preventDefault(); event.stopPropagation(); }
            setMenu(undefined);
            menu.opener.focus();
          } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            const items = [...event.currentTarget.querySelectorAll("button")];
            const index = items.findIndex((item) => item === document.activeElement);
            items[(index + (event.key === "ArrowDown" ? 1 : items.length - 1)) % items.length]?.focus();
          }
        }}>
          <button type="button" role="menuitem" onClick={() => {
            menu.opener.focus();
            setMenu(undefined);
            setRenaming(menuChat.id);
          }}>{t.rename}</button>
          <button type="button" role="menuitem" onClick={() => {
            menu.opener.focus();
            setMenu(undefined);
            void run(() => onPin(menuChat.id, !menuChat.pinned));
          }}>{menuChat.pinned ? t.unpin : t.pin}</button>
          <button type="button" role="menuitem" onClick={() => {
            menu.opener.focus();
            setMenu(undefined);
            onPromote(menuChat.id);
          }}>{t.promote}</button>
          <button type="button" role="menuitem" className="daily-chat-menu__danger" onClick={() => {
            menu.opener.focus();
            setMenu(undefined);
            void confirmAction({ message: t.confirm(menuChat.title), confirmLabel: t.remove, danger: true })
              .then((confirmed) => {
                if (confirmed) void run(() => onDelete(menuChat.id));
              });
          }}>{t.remove}</button>
        </div>, document.body,
      ) : null}
    </section>
  );
});

const DailyChatRow = memo(function DailyChatRow({
  chat, t, nowMs, active, renaming, menuOpen, menuId, sidebarVisible, onMenu, onOpenChat, onPin, onFinishRename,
}: {
  chat: DailyChatSummary;
  t: (typeof copy)[Language];
  nowMs: number;
  active: boolean;
  renaming: boolean;
  menuOpen: boolean;
  menuId: string;
  sidebarVisible: boolean;
  onMenu(menu?: MenuPosition): void;
  onOpenChat(chatId: string): void;
  onPin(chat: DailyChatSummary): void;
  onFinishRename(chatId?: string, title?: string): void;
}): React.JSX.Element {
  const waiting = chat.status === "waiting" || chat.hasPendingPrompt;
  const tone = waiting ? "waiting" : chat.status === "working" ? "working" : chat.unread ? "unread" : undefined;
  const status = waiting ? t.wait : tone === "working" ? t.write : t.unread;
  const pin = chat.pinned ? t.unpin : t.pin;
  const activityMs = Math.max(Date.parse(chat.updatedAt ?? "") || 0, Date.parse(chat.createdAt ?? "") || 0);
  const timeLabel = tone === "working" ? "now" : formatCompactRelativeTime(activityMs, nowMs);
  return (
    <li className="daily-chat-sidebar__row" data-active={active || undefined} data-menu-open={menuOpen || undefined}
      onContextMenu={(event) => {
        if (!sidebarVisible) return;
        event.preventDefault();
        onMenu({ chatId: chat.id, x: event.clientX, y: event.clientY,
          opener: event.currentTarget.querySelector("button") ?? event.currentTarget });
      }}
    >
      {renaming ? (
        <InlineTextEdit label={t.rename} className="daily-chat-sidebar__edit" value={chat.title} allowUnchangedSubmit
          onCancel={() => onFinishRename()} onSave={(title) => onFinishRename(chat.id, title)} />
      ) : (
        <>
          <button type="button" className="daily-chat-sidebar__open" aria-current={active ? "page" : undefined}
            title={chat.title} onClick={() => onOpenChat(chat.id)}>
            {chat.pinned ? <PinIcon size={13} /> : null}
            <span className="daily-chat-sidebar__name">{chat.title}</span>
            {tone ? <span className="daily-chat-sidebar__dot" data-tone={tone}
              data-unread={chat.unread || undefined} role="img" aria-label={status} title={status} /> : null}
            {timeLabel ? <span className="daily-chat-sidebar__time" aria-hidden="true">{timeLabel}</span> : null}
          </button>
          <div className="daily-chat-sidebar__actions">
            <button className="daily-chat-sidebar__icon" type="button" aria-label={pin} title={pin}
              onClick={() => onPin(chat)}><PinIcon size={13} /></button>
            <button className="daily-chat-sidebar__icon" type="button" aria-label={t.actions} title={t.actions}
              aria-haspopup="menu" aria-expanded={menuOpen} aria-controls={menuOpen ? menuId : undefined}
              onClick={(event) => {
                if (!sidebarVisible || menuOpen) {
                  onMenu(undefined);
                  return;
                }
                const opener = event.currentTarget;
                const anchor = opener.getBoundingClientRect();
                onMenu({ chatId: chat.id, opener, x: anchor.left, y: anchor.bottom + 4 });
              }}><MoreIcon size={14} /></button>
          </div>
        </>
      )}
    </li>
  );
});
