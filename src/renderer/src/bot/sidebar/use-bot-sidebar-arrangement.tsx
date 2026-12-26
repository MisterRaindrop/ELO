// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// The sidebar Bot group's search and arrangement: a search toggle and the options menu in the group's
// header (sort by recent activity, needs-you first, name or by hand; hide groups or idle chats), the
// search field over the tree, and the conversation order used by the tree and drag handlers.
import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type DragEvent } from "react";
import { createPortal } from "react-dom";
import type { BotConversationRecord, BotRecord } from "../../../../shared/bot-contracts";
import type { Language } from "../../../../shared/contracts";
import { isActiveExecution, type ExecutionRecord } from "../../../../shared/execution-contracts";
import { activeLanguage } from "../../locale";
import {
  BOT_SIDEBAR_SORT_CHOICES,
  arrangeBotSidebarEntries,
  countActiveBotSidebarFilters,
  moveInOrder,
  readBotSidebarView,
  searchBotSidebar,
  writeBotSidebarView,
  type ArrangedEntry,
  type BotSearchMatch,
  type BotSearchRange,
  type BotSidebarSortBy,
  type BotSidebarView,
} from "./bot-sidebar-view";
import "./bot-sidebar.css";

const copy = {
  "zh-CN": {
    search: "搜索 Bot 和对话",
    closeSearch: "结束搜索",
    options: "Bot 选项",
    optionsActive: (count: number) => `Bot 选项（${count} 个筛选生效）`,
    sortBy: "排序",
    sorts: { recent: "最近活动", smart: "需要你的在前", name: "名称", manual: "手动" } as Record<BotSidebarSortBy, string>,
    sortHints: { smart: "等你处理的在前，然后按最近活动", manual: "拖动排序，或右键上移、下移、置顶；新对话在最上面" } as Partial<Record<BotSidebarSortBy, string>>,
    drag: "拖动调整顺序",
    filters: "筛选",
    hideGroups: "隐藏群聊",
    hideIdle: "隐藏空闲的对话",
    collapseAll: "收起全部 Bot",
    noMatch: "没有匹配的 Bot 或对话",
    allHidden: "筛选后没有要显示的对话",
    moveTop: "移到最上面",
    moveUp: "上移",
    moveDown: "下移",
    waiting: { approval: "等你批准", plan: "等你确认方案", question: "等你回答", choice: "等你选择" } as Record<string, string>,
    working: "运行中",
    queued: "排队中",
    more: (count: number) => `另有 ${count} 个`,
  },
  en: {
    search: "Search Bots and chats",
    closeSearch: "End search",
    options: "Bot options",
    optionsActive: (count: number) => `Bot options (${count} filter${count === 1 ? "" : "s"} active)`,
    sortBy: "Sort by",
    sorts: { recent: "Recent", smart: "Needs you first", name: "Name", manual: "Manual" } as Record<BotSidebarSortBy, string>,
    sortHints: { smart: "Chats waiting on you, then most recent activity", manual: "Drag to reorder, or right-click to move; new chats go on top" } as Partial<Record<BotSidebarSortBy, string>>,
    drag: "Drag to reorder",
    filters: "Filters",
    hideGroups: "Hide group chats",
    hideIdle: "Hide idle chats",
    collapseAll: "Collapse all Bots",
    noMatch: "No Bots or chats match",
    allHidden: "The filters hide every chat",
    moveTop: "Move to top",
    moveUp: "Move up",
    moveDown: "Move down",
    waiting: { approval: "Needs your approval", plan: "Plan to confirm", question: "Question for you", choice: "Choice for you" } as Record<string, string>,
    working: "Running",
    queued: "Queued",
    more: (count: number) => `+${count} more`,
  },
};

type Entry = ArrangedEntry & { conversation: BotConversationRecord; active: ExecutionRecord[] };
const BOT_DRAG_TYPE = "application/x-moshi-bot-conversation";

function ms(value: string | undefined): number {
  const at = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(at) ? at : 0;
}

function waitsOnUser(execution: ExecutionRecord): boolean {
  return execution.state === "waiting_approval" || (execution.state === "waiting_user" && execution.waitingFor !== "paused");
}

/** Text with its matched ranges marked. */
function Marked({ text, ranges }: { text: string; ranges: readonly BotSearchRange[] }): React.JSX.Element {
  if (ranges.length === 0) return <>{text}</>;
  const parts: React.ReactNode[] = [];
  let at = 0;
  for (const range of ranges) {
    if (range.start > at) parts.push(<Fragment key={`t${at}`}>{text.slice(at, range.start)}</Fragment>);
    parts.push(<mark key={`m${range.start}`} className="bot-sidebar-mark">{text.slice(range.start, range.end)}</mark>);
    at = range.end;
  }
  if (at < text.length) parts.push(<Fragment key={`t${at}`}>{text.slice(at)}</Fragment>);
  return <>{parts}</>;
}

const enabledMenuItem = '[role^="menuitem"]:not(:disabled)';

export function BotSidebarMenu({ label, buttonLabel = label, buttonClassName, menuClassName, icon, children }: {
  label: string;
  buttonLabel?: string;
  buttonClassName: string;
  menuClassName: string;
  icon: React.ReactNode;
  children(close: () => void): React.ReactNode;
}): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLSpanElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const id = useId();
  const close = useCallback(() => {
    setOpen(false);
    trigger.current?.focus({ preventScroll: true });
  }, []);

  useLayoutEffect(() => {
    const button = trigger.current;
    const panel = menu.current;
    if (!open || !button || !panel) return;
    const positionMenu = (): void => {
      const rect = button.getBoundingClientRect();
      const { width, height } = panel.getBoundingClientRect();
      const margin = 8;
      const gap = 4;
      const maxLeft = window.innerWidth - width - margin;
      const maxTop = window.innerHeight - height - margin;
      const below = rect.bottom + gap;
      const above = rect.top - height - gap;
      // A short window can fit the full menu beside the toolbar without covering its buttons.
      const beside = (button.closest(".bot-sidebar-tree__tools")?.getBoundingClientRect().right ?? rect.right) + gap;
      const openBeside = below > maxTop && above < margin && beside <= maxLeft;
      const left = openBeside ? beside : rect.right - width;
      const top = openBeside ? rect.top : below <= maxTop ? below : above;
      panel.style.left = `${Math.max(margin, Math.min(left, maxLeft))}px`;
      panel.style.top = `${Math.max(margin, Math.min(top, maxTop))}px`;
    };
    positionMenu();
    (panel.querySelector<HTMLElement>(enabledMenuItem) ?? panel).focus({ preventScroll: true });

    const dismissOutside = (event: Event): void => {
      if (event.target instanceof Node && !anchor.current?.contains(event.target) && !panel.contains(event.target)) setOpen(false);
    };
    const escape = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      close();
    };
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(positionMenu);
    observer?.observe(button);
    observer?.observe(panel);
    const listeners = new window.AbortController();
    const capture = { capture: true, signal: listeners.signal };
    window.addEventListener("resize", positionMenu, capture);
    window.addEventListener("scroll", positionMenu, capture);
    document.addEventListener("pointerdown", dismissOutside, capture);
    document.addEventListener("mousedown", dismissOutside, capture);
    document.addEventListener("focusin", dismissOutside, capture);
    window.addEventListener("keydown", escape, capture);
    return () => {
      listeners.abort();
      observer?.disconnect();
    };
  }, [open, close]);

  return (
    <span className="bot-sidebar-menu-anchor" ref={anchor}>
      <button type="button" ref={trigger} className={buttonClassName} aria-label={buttonLabel} title={label}
        aria-haspopup="menu" aria-expanded={open} aria-controls={open ? id : undefined} onClick={open ? close : () => setOpen(true)}
        onKeyDown={(event) => {
          if (event.key !== "ArrowDown") return;
          event.preventDefault();
          setOpen(true);
          menu.current?.querySelector<HTMLElement>(enabledMenuItem)?.focus();
        }}>
        {icon}
      </button>
      {open && createPortal(
        <div ref={menu} className={`bot-sidebar-menu ${menuClassName}`} id={id} role="menu" aria-label={label} tabIndex={-1}
          onKeyDown={(event) => {
            const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>(enabledMenuItem)];
            if (event.key === "Tab") {
              // When leaving the portal, resume the tab sequence at the sidebar button.
              const tabStops = buttons.filter((button) => button.tabIndex >= 0);
              if (!tabStops.length || event.target === tabStops.at(event.shiftKey ? 0 : -1)) close();
              return;
            }
            if (!buttons.length || !["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
            event.preventDefault();
            const index = buttons.indexOf(event.target as HTMLButtonElement);
            if (event.key === "Home") buttons[0].focus();
            else if (event.key === "End") buttons.at(-1)?.focus();
            else buttons[(index + buttons.length + (event.key === "ArrowDown" ? 1 : -1)) % buttons.length].focus();
          }}>
          {children(close)}
        </div>, document.body,
      )}
    </span>
  );
}

export function useBotSidebarArrangement({ conversations, bots, executions, replying, language, onOpen }: {
  conversations: readonly BotConversationRecord[];
  bots: readonly BotRecord[];
  executions: readonly ExecutionRecord[];
  replying: ReadonlyArray<{ conversationId: string; botId: string }>;
  language?: Language;
  /** Enter in the search field opens the first result. */
  onOpen(conversationId: string): void;
}) {
  const t = copy[activeLanguage(language)];
  const [view, setViewState] = useState<BotSidebarView>(() => readBotSidebarView());
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  const dragging = useRef<string | undefined>(undefined);
  const [draggingId, setDraggingId] = useState<string>();
  const [drop, setDrop] = useState<{ id: string; edge: "before" | "after" }>();
  const endDrag = useCallback(() => {
    dragging.current = undefined;
    setDraggingId(undefined);
    setDrop(undefined);
  }, []);
  // Native HTML dragging, as used for terminal/folder rows. Cancellation never writes an order.
  useEffect(() => {
    const escape = (event: KeyboardEvent): void => { if (event.key === "Escape") endDrag(); };
    window.addEventListener("keydown", escape, true);
    window.addEventListener("dragend", endDrag);
    window.addEventListener("drop", endDrag);
    window.addEventListener("blur", endDrag);
    return () => {
      window.removeEventListener("keydown", escape, true);
      window.removeEventListener("dragend", endDrag);
      window.removeEventListener("drop", endDrag);
      window.removeEventListener("blur", endDrag);
    };
  }, [endDrag]);
  const searchButton = useRef<HTMLButtonElement>(null);
  const setView = useCallback((patch: Partial<BotSidebarView>) => {
    setViewState((current) => {
      const next = { ...current, ...patch };
      writeBotSidebarView(next);
      return next;
    });
  }, []);

  const entries = useMemo<Entry[]>(() => conversations.map((conversation) => {
    const direct = conversation.kind === "direct" ? conversation.memberIds[0] : undefined;
    const mine = executions.filter((execution) => (direct ? execution.botId === direct : execution.conversationId === conversation.id));
    const active = mine.filter(isActiveExecution);
    return {
      id: conversation.id,
      name: conversation.name,
      kind: conversation.kind,
      conversation,
      needsYou: active.some(waitsOnUser),
      busy: active.length > 0 || replying.some((entry) => entry.conversationId === conversation.id),
      active,
      activityAt: Math.max(ms(conversation.lastMessage?.createdAt), ms(conversation.updatedAt), ...mine.map((execution) => ms(execution.updatedAt))),
    };
  }), [conversations, executions, replying]);
  const arranged = useMemo(() => arrangeBotSidebarEntries(entries, view), [entries, view]);
  const searching = searchOpen && query.trim() !== "";
  // Search can find a task under a Bot hidden by the current filters.
  const ordered = useMemo(() => searching
    ? arrangeBotSidebarEntries(entries, { ...view, hideGroups: false, hideIdle: false })
    : arranged, [arranged, entries, searching, view]);
  const matches = useMemo<BotSearchMatch<Entry>[]>(() => {
    if (!searching) return [];
    return searchBotSidebar(ordered, query, (entry) => entry.conversation.memberIds.flatMap((id) => {
      const bot = bots.find((candidate) => candidate.id === id);
      return bot ? (entry.kind === "direct" ? [bot.responsibility] : [bot.name, bot.responsibility]) : [];
    }).filter(Boolean));
  }, [bots, ordered, query, searching]);
  const matchById = useMemo(() => new Map(matches.map((match) => [match.entry.id, match])), [matches]);
  const matchOrder = useMemo(() => new Map(matches.map((match, index) => [match.entry.id, index])), [matches]);
  const shown = useMemo(() => ordered.map((entry) => entry.conversation), [ordered]);
  const entryById = useMemo(() => new Map(entries.map((entry) => [entry.id, entry])), [entries]);

  const endSearch = useCallback((focusToggle = false): void => {
    setSearchOpen(false);
    setQuery("");
    if (focusToggle) searchButton.current?.focus();
  }, []);

  const activeFilters = countActiveBotSidebarFilters(view);
  const tools = (
    collapseAll: () => void,
    createActions?: readonly { label: string; action?: () => void }[],
  ): React.JSX.Element => (
    <>
      <button
        ref={searchButton}
        type="button"
        className={`bot-toolbar-button bot-sidebar-tool${searchOpen ? " bot-sidebar-tool--on" : ""}`}
        aria-label={searchOpen ? t.closeSearch : t.search}
        aria-pressed={searchOpen}
        title={searchOpen ? t.closeSearch : t.search}
        onClick={() => (searchOpen ? endSearch() : setSearchOpen(true))}
      >
        <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.5"><circle cx="7" cy="7" r="4.5" /><path d="m10.5 10.5 3 3" strokeLinecap="round" /></svg>
      </button>
      <BotSidebarMenu label={t.options} buttonLabel={activeFilters ? t.optionsActive(activeFilters) : t.options}
        buttonClassName="bot-toolbar-button bot-sidebar-tool" menuClassName="bot-sidebar-options__menu"
        icon={<>
          <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"><path d="M3 4.5h10M5 8h6M7 11.5h2" /></svg>
          {activeFilters ? <span className="bot-sidebar-tool__badge" aria-hidden="true">{activeFilters}</span> : null}
        </>}>
        {(close) => (
          <>
            {createActions && (
              <>
                {createActions.map(({ label, action }) => (
                  <button key={label} type="button" role="menuitem" disabled={!action}
                    onClick={() => { close(); action?.(); }}>
                    {label}
                  </button>
                ))}
                <div className="bot-menu-separator" role="separator" />
              </>
            )}
            <div className="bot-sidebar-options__label">{t.sortBy}</div>
            {BOT_SIDEBAR_SORT_CHOICES.map((choice) => (
              <button key={choice} type="button" role="menuitemradio" aria-checked={view.sortBy === choice} title={t.sortHints[choice]}
                onClick={() => {
                  // A first switch to manual keeps the list as it is now.
                  setView(choice === "manual" && view.sortBy !== "manual" && view.order.length === 0 ? { sortBy: choice, order: arranged.map((entry) => entry.id) } : { sortBy: choice });
                  close();
                }}>
                <span className="bot-sidebar-options__check" aria-hidden="true">{view.sortBy === choice ? "✓" : ""}</span>
                <span>{t.sorts[choice]}{t.sortHints[choice] ? <small>{t.sortHints[choice]}</small> : null}</span>
              </button>
            ))}
            <div className="bot-menu-separator" role="separator" />
            <div className="bot-sidebar-options__label">{t.filters}</div>
            <button type="button" role="menuitemcheckbox" aria-checked={view.hideGroups} onClick={() => setView({ hideGroups: !view.hideGroups })}>
              <span className="bot-sidebar-options__check" aria-hidden="true">{view.hideGroups ? "✓" : ""}</span><span>{t.hideGroups}</span>
            </button>
            <button type="button" role="menuitemcheckbox" aria-checked={view.hideIdle} onClick={() => setView({ hideIdle: !view.hideIdle })}>
              <span className="bot-sidebar-options__check" aria-hidden="true">{view.hideIdle ? "✓" : ""}</span><span>{t.hideIdle}</span>
            </button>
            <div className="bot-menu-separator" role="separator" />
            <button type="button" role="menuitem" onClick={() => { collapseAll(); close(); }}>
              <span>{t.collapseAll}</span>
            </button>
          </>
        )}
      </BotSidebarMenu>
    </>
  );

  const searchField = (focusNestedMatch: () => boolean) => searchOpen ? (
    <div className="bot-sidebar-search">
      <input
        type="search"
        // Opening the search puts the caret in it.
        autoFocus
        value={query}
        placeholder={t.search}
        aria-label={t.search}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            endSearch(true);
          } else if (event.key === "Enter") {
            const first = searching ? matches[0]?.entry : ordered[0];
            if (first) {
              event.preventDefault();
              onOpen(first.id);
              endSearch();
            } else if (searching && focusNestedMatch()) {
              event.preventDefault();
            }
          }
        }}
      />
    </div>
  ) : null;
  const empty = searching ? t.noMatch : conversations.length > 0 && shown.length === 0 ? t.allHidden : undefined;

  return {
    tools,
    searchField,
    query: searching ? query : "",
    matchOrder,
    /** Sorted chat candidates, including filtered chats while searching for a nested match. */
    conversations: shown,
    empty,
    dragRow(id: string) {
      const accepts = (event: DragEvent<HTMLElement>): boolean => Boolean(!searching && dragging.current && dragging.current !== id
        && event.dataTransfer.types.includes(BOT_DRAG_TYPE) && arranged.some((entry) => entry.id === dragging.current));
      const edgeAt = (event: DragEvent<HTMLElement>): "before" | "after" => {
        const rect = event.currentTarget.getBoundingClientRect();
        return event.clientY <= rect.top + rect.height / 2 ? "before" : "after";
      };
      return {
        draggable: !searching,
        title: t.drag,
        "data-bot-dragging": draggingId === id || undefined,
        "data-bot-drop-edge": drop?.id === id ? drop.edge : undefined,
        onDragStart(event: DragEvent<HTMLElement>) {
          if (searching) { event.preventDefault(); return; }
          event.stopPropagation();
          dragging.current = id;
          setDraggingId(id);
          event.dataTransfer.effectAllowed = "move";
          event.dataTransfer.setData(BOT_DRAG_TYPE, id);
        },
        onDragOver(event: DragEvent<HTMLElement>) {
          if (!accepts(event)) return;
          event.preventDefault();
          event.stopPropagation();
          event.dataTransfer.dropEffect = "move";
          const edge = edgeAt(event);
          setDrop((current) => current?.id === id && current.edge === edge ? current : { id, edge });
        },
        onDragLeave(event: DragEvent<HTMLElement>) {
          if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
          setDrop((current) => current?.id === id ? undefined : current);
        },
        onDrop(event: DragEvent<HTMLElement>) {
          if (!accepts(event)) { endDrag(); return; }
          event.preventDefault();
          event.stopPropagation();
          const ids = arranged.map((entry) => entry.id).filter((candidate) => candidate !== dragging.current);
          const edge = drop?.id === id ? drop.edge : edgeAt(event);
          ids.splice(ids.indexOf(id) + Number(edge === "after"), 0, dragging.current!);
          const hidden = arrangeBotSidebarEntries(entries, { ...view, hideGroups: false, hideIdle: false }).map((entry) => entry.id).filter((candidate) => !ids.includes(candidate));
          setView({ sortBy: "manual", order: [...ids, ...hidden] });
          endDrag();
        },
        onDragEnd: endDrag,
      };
    },
    /** A chat's name with what the search matched marked. */
    name(conversation: BotConversationRecord): React.ReactNode {
      const match = matchById.get(conversation.id);
      return match ? <Marked text={conversation.name} ranges={match.nameRanges} /> : conversation.name;
    },
    /**
     * The row's second line in place of the last message: the matched purpose when only it matched,
     * else what the Bot is doing now: work waiting on the user first, then the newest running.
     * Undefined when no work is going on.
     */
    line(conversation: BotConversationRecord): React.ReactNode | undefined {
      const purpose = matchById.get(conversation.id)?.purpose;
      if (purpose) return <Marked text={purpose.text} ranges={purpose.ranges} />;
      const entry = entryById.get(conversation.id);
      if (!entry) return undefined;
      const waiting = entry.active.filter(waitsOnUser);
      const pick = waiting[0] ?? [...entry.active].sort((a, b) => ms(b.updatedAt) - ms(a.updatedAt))[0];
      // A reply on its way shows in the row's status dot, as before.
      if (!pick) return undefined;
      const state = waitsOnUser(pick) ? t.waiting[pick.state === "waiting_approval" ? "approval" : pick.waitingFor ?? "question"] ?? t.waiting.question
        : pick.state === "queued" ? t.queued : t.working;
      const goal = pick.goal.split("\n").find((part) => part.trim())?.trim() ?? "";
      const others = entry.active.length - 1;
      return (
        <span className={`bot-sidebar-line${waitsOnUser(pick) ? " bot-sidebar-line--waiting" : ""}`}>
          {[state, goal, others > 0 ? t.more(others) : ""].filter(Boolean).join(" · ")}
        </span>
      );
    },
    /** A row was opened: a search ends with it. */
    opened(): void {
      if (searchOpen) endSearch();
    },
    /** The row menu's manual-order items, while sorted by hand. */
    menuItems(conversationId: string, close: () => void): React.JSX.Element | null {
      if (view.sortBy !== "manual" || searching) return null;
      const ids = arranged.map((entry) => entry.id);
      const index = ids.indexOf(conversationId);
      if (index === -1) return null;
      const move = (to: "up" | "down" | "top") => (): void => {
        // The full order keeps chats the filters hide where they were.
        const hidden = view.order.filter((id) => !ids.includes(id));
        setView({ order: [...moveInOrder(ids, conversationId, to), ...hidden] });
        close();
      };
      return (
        <>
          {index > 0 ? <button type="button" role="menuitem" onClick={move("top")}>{t.moveTop}</button> : null}
          {index > 0 ? <button type="button" role="menuitem" onClick={move("up")}>{t.moveUp}</button> : null}
          {index < ids.length - 1 ? <button type="button" role="menuitem" onClick={move("down")}>{t.moveDown}</button> : null}
          <div className="bot-menu-separator" role="separator" />
        </>
      );
    },
  };
}
