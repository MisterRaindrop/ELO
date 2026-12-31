// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// The sidebar's activity view (Orca's Agents sidebar tab, SidebarAgentsList and its thread list):
// the bell turns the sidebar into an inbox for Agent sessions and Bot asks. Working and settled
// threads have their own shelves. Picking a thread reads it and opens its terminal or conversation
// in the main area while the inbox stays visible. ⌘F filters while the feed has focus
// (a focused terminal keeps ⌘F for its own find); Esc or the bell goes back to the folders.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { createPortal } from "react-dom";
import type { HostSnapshot, Language, SessionRecord } from "../../../shared/contracts";
import type { StructuredChatSummary } from "../../../shared/structured-chat";
import type { NeedsYouRow } from "../../../shared/needs-you";
import {
  activityChannels,
  formatActivityModelLabel,
  type ActivityAiSummarySettingsSnapshot,
  type ActivityPreview,
} from "../../../shared/activity";
import { ACTIVITY_AI_SUMMARY_CHANGED_EVENT } from "../bot/ActivityAiSummarySettingsSection";
import { subagentSummaryLabel } from "../../../shared/subagent-roster";
import { overlayRoot } from "../overlay-root";
import { AgentGlyph, BellIcon, ChevronIcon, CloseIcon, InboxIcon, InboxSlidersIcon, SearchIcon } from "../shell/icons";
import { ActivityHoverCard } from "./ActivityHoverCard";
import {
  aiSummaryEligible,
  cachedActivityPreview,
  cachedAiSummarySnapshot,
  isActivityPreviewPending,
  previewable,
  rememberAiSummarySnapshot,
  useActivityPreviews,
} from "./activity-preview";
import { BoardCompletionPrompt } from "../bot/items/BoardCompletionPrompt";
import { AccessRequestList } from "../connectors/AccessRequestList";
import { bridgeInvoke } from "../connectors/connector-copy";
import "../connectors/connectors.css";
import {
  DEFAULT_ACTIVITY_CARD_FIELDS,
  markActivityRead,
  markActivityUnread,
  resolveActivityCardFields,
  resolveActivityViewMode,
  setActivityPrefs,
  settleActivityThreads,
  unsettleActivityThreads,
  type ActivityCardFields,
  type ActivityPrefs,
} from "./activity-store";
import {
  activityAgentLabel,
  activityCanArchive,
  activityCanUnarchive,
  activityShelfLabel,
  activityStatusLabel,
  filterActivityThreads,
  formatActivityTime,
  groupActivityByShelf,
  type ActivityShelf,
  type ActivityStatus,
  type ActivityThread,
  type ActivityWaitingKind,
} from "./activity-threads";
import "./activity.css";

/** Allows App to provide the 1-click "审 Diff" jump without prop-drilling through SessionHub. */
export const ActivityReviewDiffContext = createContext<((session: SessionRecord) => void) | undefined>(undefined);

const copy = {
  "zh-CN": {
    title: "收件箱",
    close: "关闭收件箱",
    filter: "筛选",
    filterPlaceholder: "筛选会话、摘要、目录、机器…",
    clearFilter: "清除筛选",
    options: "收件箱选项",
    viewMode: "视图模式",
    compactView: "紧凑列表",
    cardView: "详情卡片",
    cardFields: "卡片显示字段",
    resetFields: "恢复默认",
    fieldLabels: {
      semanticTitle: "语义任务标题",
      summary: "摘要与当前进度",
      status: "状态与阶段",
      directory: "目录 / 分支",
      model: "模型与 Agent",
      machine: "所属机器",
      completion: "完成情况 / 进度",
    } as Record<keyof ActivityCardFields, string>,
    loadingSummary: "正在读取摘要…",
    aiSummary: "智能摘要",
    aiSummaryChange: "更改",
    aiSummaryConfigure: "去设置",
    aiSummaryUnconfigured: "未配置 AI 供应商",
    unreadOnly: "只看未读",
    markAllRead: "全部标为已读",
    settleRead: "归档已读",
    settleReadCount: (count: number) => (count ? `归档已读（${count}）` : "归档已读"),
    settleAllDone: (count: number) => (count ? `归档全部已完成（${count}）` : "归档全部已完成"),
    machines: "机器",
    allMachines: "全部机器",
    open: "打开",
    reviewDiff: "审工作区 Diff",
    reviewDiffTitle: (title: string) => `查看 ${title} 所在工作区的当前更改`,
    markRead: "标为已读",
    markUnread: "标为未读",
    settle: "归档",
    unsettle: "移回收件箱",
    threadMenu: "收件箱操作",
    inboxZeroTitle: "收件箱已清空",
    inboxZeroHint: "需要你审批、回复或刚完成的 Agent 会出现在这里。",
    noMatch: "没有符合筛选的条目",
    expand: "展开",
    collapse: "收起",
    settledNotice: (count: number) => `已归档 ${count} 条`,
    unsettledNotice: "已移回收件箱",
  },
  en: {
    title: "Inbox",
    close: "Close inbox",
    filter: "Filter",
    filterPlaceholder: "Filter sessions, summaries, directories, machines…",
    clearFilter: "Clear filter",
    options: "Inbox options",
    viewMode: "View mode",
    compactView: "Compact",
    cardView: "Cards",
    cardFields: "Card fields",
    resetFields: "Reset",
    fieldLabels: {
      semanticTitle: "Semantic title",
      summary: "Summary & progress",
      status: "Status & stage",
      directory: "Directory / branch",
      model: "Model & agent",
      machine: "Machine",
      completion: "Completion / progress",
    } as Record<keyof ActivityCardFields, string>,
    loadingSummary: "Loading summary…",
    aiSummary: "AI summary",
    aiSummaryChange: "Change",
    aiSummaryConfigure: "Configure",
    aiSummaryUnconfigured: "No AI provider configured",
    unreadOnly: "Show unread only",
    markAllRead: "Mark all read",
    settleRead: "Settle read",
    settleReadCount: (count: number) => (count ? `Settle read (${count})` : "Settle read"),
    settleAllDone: (count: number) => (count ? `Settle all completed (${count})` : "Settle all completed"),
    machines: "Machines",
    allMachines: "All machines",
    open: "Open",
    reviewDiff: "Workspace diff",
    reviewDiffTitle: (title: string) => `Review current workspace changes for ${title}`,
    markRead: "Mark read",
    markUnread: "Mark unread",
    settle: "Settle",
    unsettle: "Move to inbox",
    threadMenu: "Inbox actions",
    inboxZeroTitle: "Inbox zero",
    inboxZeroHint: "Agents waiting for you or finishing work will appear here.",
    noMatch: "No items match these filters",
    expand: "Expand",
    collapse: "Collapse",
    settledNotice: (count: number) => `Settled ${count}`,
    unsettledNotice: "Moved back to inbox",
  },
} as const;

export interface ActivityPanelProps {
  language: Language;
  threads: readonly ActivityThread[];
  sessionTitlesById?: ReadonlyMap<string, string>;
  prefs: ActivityPrefs;
  hosts: readonly HostSnapshot[];
  /** The bell's count, shown on the bell that closes the view. */
  attention: number;
  /** The thread open in the main area. */
  selectedKey?: string;
  onClose(): void;
  onOpenSession(session: SessionRecord): void;
  onReviewSessionDiff?(session: SessionRecord): void;
  onOpenBotRow?(row: NeedsYouRow): void;
  onOpenChat?(chat: StructuredChatSummary): void;
  onOpenDailyChat?(chatId: string): void;
  onOpenAccessSettings?(): void;
  onOpenAiSummarySettings?(): void;
  onAccessChanged?(): void;
  /** Reading a session's thread clears the window's own "finished unseen" mark too. */
  onAcknowledgeSession?(sessionId: string): void;
}

type Menu = { key: string; x: number; y: number };
const HOVER_REST_MS = 450;

function useNow(intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(timer);
  }, [intervalMs]);
  return now;
}

function isPromptWaitingKind(waitingKind?: ActivityWaitingKind): boolean {
  return waitingKind === "plan" || waitingKind === "question" || waitingKind === "choice";
}

function canReviewSessionDiff(thread: ActivityThread): boolean {
  if (!thread.session) return false;
  if (!(thread.directoryPath || thread.directory || thread.session.cwd)) return false;
  return thread.status === "done" || thread.status === "waiting" || thread.status === "failed" || thread.status === "working";
}

function canSettle(thread: ActivityThread): boolean {
  return thread.shelf === "inbox" && activityCanArchive(thread);
}

function canUnsettle(thread: ActivityThread): boolean {
  return thread.shelf === "settled" && activityCanUnarchive(thread);
}

function CircleCheckMark({ size = 13 }: { size?: number }): React.JSX.Element {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.4" />
      <path d="m5.4 8.1 1.7 1.7 3.5-3.6" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function StatusMark({
  status,
  approval,
  waitingKind,
  unread,
}: {
  status: ActivityStatus;
  approval: boolean;
  waitingKind?: ActivityWaitingKind;
  unread?: boolean;
}): React.JSX.Element {
  const isApproval = approval || waitingKind === "approval";
  const isPrompt = status === "waiting" && !isApproval && isPromptWaitingKind(waitingKind);
  const className = [
    "activity-status",
    `activity-status--${status}`,
    isApproval ? "activity-status--approval" : "",
    isPrompt && waitingKind ? `activity-status--${waitingKind} activity-status--prompt` : "",
    status === "done" && unread === true ? "activity-status--done-unread" : "",
    status === "done" && unread === false ? "activity-status--done-read" : "",
  ].filter(Boolean).join(" ");
  return <span className={className} aria-hidden="true" />;
}

function ThreadGlyph({ thread }: { thread: ActivityThread }): React.JSX.Element {
  if (thread.kind === "bot") {
    const row = thread.row;
    return <span className={`needs-you-glyph needs-you-glyph--${row?.approval ? "approval" : row?.kind ?? "question"}`} aria-hidden="true">{row?.approval ? "⛨" : row?.kind === "item" ? "▤" : "?"}</span>;
  }
  return <AgentGlyph agent={thread.agent} />;
}

export function ActivityPanel({
  language,
  threads,
  sessionTitlesById,
  prefs,
  hosts,
  attention,
  selectedKey,
  onClose,
  onOpenSession,
  onReviewSessionDiff,
  onOpenBotRow,
  onOpenChat,
  onOpenDailyChat,
  onOpenAccessSettings,
  onOpenAiSummarySettings,
  onAccessChanged,
  onAcknowledgeSession,
}: ActivityPanelProps): React.JSX.Element {
  const t = copy[language];
  const contextReviewSessionDiff = useContext(ActivityReviewDiffContext);
  const reviewSessionDiffHandler = onReviewSessionDiff ?? contextReviewSessionDiff;
  const now = useNow(30_000);
  const rootRef = useRef<HTMLElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const bellRef = useRef<HTMLButtonElement>(null);
  const filterRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [filterShown, setFilterShown] = useState(false);
  const [focusFilter, setFocusFilter] = useState(0);
  const [menu, setMenu] = useState<Menu>();
  const [optionsAt, setOptionsAt] = useState<{ top: number; left: number }>();
  const [fieldsExpanded, setFieldsExpanded] = useState(false);
  const [aiSummary, setAiSummary] = useState<ActivityAiSummarySettingsSnapshot | undefined>(() => cachedAiSummarySnapshot());
  const [aiSummaryReady, setAiSummaryReady] = useState<boolean>(
    () => cachedAiSummarySnapshot() !== undefined || typeof window.moshi?.invoke !== "function",
  );
  const [hover, setHover] = useState<{ key: string; rect: DOMRect }>();
  const [notice, setNotice] = useState<string>();
  const hoverTimer = useRef<number | undefined>(undefined);
  /** A press focuses the row it lands on; only keyboard focus opens the card (Orca's hover intent). */
  const pressing = useRef(false);

  const viewMode = resolveActivityViewMode(prefs);
  const isCardMode = viewMode === "card";
  const cardFields = useMemo(() => resolveActivityCardFields(prefs), [prefs]);
  const cardFieldKeys: readonly (keyof ActivityCardFields)[] = [
    "semanticTitle", "summary", "status", "directory", "model", "machine", "completion",
  ];
  const enabledFieldCount = cardFieldKeys.filter((key) => cardFields[key]).length;
  const aiSummaryActive = Boolean(aiSummary?.settings.enabled && aiSummary.resolved.ready);

  useEffect(() => {
    if (!isCardMode && !optionsAt) return undefined;
    const invoke = window.moshi?.invoke;
    if (typeof invoke !== "function") {
      setAiSummaryReady(true);
      return undefined;
    }
    let cancelled = false;
    void invoke<ActivityAiSummarySettingsSnapshot>(activityChannels.aiSummarySettingsGet)
      .then((snapshot) => {
        if (!cancelled && snapshot && typeof snapshot === "object" && "settings" in snapshot && "resolved" in snapshot) {
          rememberAiSummarySnapshot(snapshot);
          setAiSummary(snapshot);
        }
      })
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) setAiSummaryReady(true);
      });
    return () => { cancelled = true; };
  }, [isCardMode, optionsAt]);

  useEffect(() => {
    const onChanged = (event: Event): void => {
      const detail = (event as CustomEvent<ActivityAiSummarySettingsSnapshot | undefined>).detail;
      if (detail && typeof detail === "object" && "settings" in detail && "resolved" in detail) {
        rememberAiSummarySnapshot(detail);
        setAiSummary(detail);
        setAiSummaryReady(true);
      }
    };
    window.addEventListener(ACTIVITY_AI_SUMMARY_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(ACTIVITY_AI_SUMMARY_CHANGED_EVENT, onChanged);
  }, []);

  const toggleAiSummary = useCallback((): void => {
    if (!aiSummary?.resolved.ready) {
      setOptionsAt(undefined);
      onOpenAiSummarySettings?.();
      return;
    }
    const next = { ...aiSummary.settings, enabled: !aiSummary.settings.enabled };
    const optimistic = { ...aiSummary, settings: next };
    rememberAiSummarySnapshot(optimistic);
    setAiSummary(optimistic);
    void window.moshi?.invoke?.<ActivityAiSummarySettingsSnapshot>(activityChannels.aiSummarySettingsSave, next)
      .then((updated) => {
        if (updated && typeof updated === "object" && "settings" in updated && "resolved" in updated) {
          rememberAiSummarySnapshot(updated);
          setAiSummary(updated);
        }
      })
      .catch(() => undefined);
  }, [aiSummary, onOpenAiSummarySettings]);

  const baseVisible = useMemo(
    () => filterActivityThreads(threads, { query: "", unreadOnly: prefs.unreadOnly, hosts: prefs.hosts, selectedKey }, language),
    [threads, prefs.unreadOnly, prefs.hosts, selectedKey, language],
  );
  const collapsed = useMemo(() => new Set(prefs.collapsed), [prefs.collapsed]);
  const searching = query.trim().length > 0;
  const isShelfFolded = useCallback(
    (shelf: ActivityShelf): boolean => shelf !== "inbox" && collapsed.has(shelf) && !(shelf === "settled" && searching),
    [collapsed, searching],
  );
  const [inViewKeys, setInViewKeys] = useState<ReadonlySet<string>>(() => new Set());
  const unfoldedVisible = useMemo(
    () => baseVisible.filter((thread) => !isShelfFolded(thread.shelf)),
    [baseVisible, isShelfFolded],
  );
  const previews = useActivityPreviews(
    unfoldedVisible,
    isCardMode && aiSummaryReady,
    aiSummaryActive,
    typeof IntersectionObserver !== "undefined" ? inViewKeys : undefined,
  );

  useEffect(() => {
    if (!isCardMode || typeof IntersectionObserver === "undefined" || !listRef.current) {
      setInViewKeys(new Set());
      return undefined;
    }
    const root = listRef.current;
    const observed = new Set<string>();
    const observer = new IntersectionObserver(
      (entries) => {
        let changed = false;
        for (const entry of entries) {
          const key = (entry.target as HTMLElement).dataset.threadKey;
          if (!key) continue;
          if (entry.isIntersecting) {
            if (!observed.has(key)) {
              observed.add(key);
              changed = true;
            }
          }
        }
        if (changed) setInViewKeys(new Set(observed));
      },
      { root, rootMargin: "120px 0px" },
    );
    const items = root.querySelectorAll<HTMLElement>("[data-thread-key]");
    items.forEach((element) => observer.observe(element));
    return () => observer.disconnect();
  }, [isCardMode, unfoldedVisible]);

  const canonicalTitleFor = useCallback((thread: ActivityThread) => {
    const key = thread.session?.id ?? (thread.chat ? `chat:${thread.chat.id}` : undefined);
    return key ? sessionTitlesById?.get(key)?.trim() || undefined : undefined;
  }, [sessionTitlesById]);
  const visible = useMemo(() => {
    const trimmed = query.trim().toLowerCase();
    if (!trimmed) return baseVisible;
    const direct = new Set(filterActivityThreads(baseVisible, { query, unreadOnly: prefs.unreadOnly, hosts: prefs.hosts, selectedKey }, language).map((item) => item.key));
    return baseVisible.filter((thread) => {
      if (direct.has(thread.key) || canonicalTitleFor(thread)?.toLowerCase().includes(trimmed)) return true;
      const preview = previews.get(thread.key) ?? cachedActivityPreview(thread);
      if (!preview?.available) return false;
      const extra = [preview.title, preview.summary, preview.text, preview.model, preview.progress].filter(Boolean).join(" ").toLowerCase();
      return extra.includes(trimmed);
    });
  }, [baseVisible, query, prefs.unreadOnly, prefs.hosts, selectedKey, language, previews, canonicalTitleFor]);
  const groups = useMemo(() => groupActivityByShelf(visible, language, selectedKey), [visible, language, selectedKey]);
  const inboxThreads = groups.find((group) => group.shelf === "inbox")?.threads ?? [];
  const settleableInInbox = inboxThreads.filter(canSettle);
  const settleableReadInInbox = settleableInInbox.filter((thread) => !thread.unread);
  const byKey = useMemo(() => new Map(threads.map((thread) => [thread.key, thread])), [threads]);
  const unreadThreads = useMemo(() => threads.filter((thread) => thread.unread && !thread.cleared), [threads]);

  const previousSelectedKeyRef = useRef<string | undefined>(selectedKey);
  useEffect(() => {
    const previous = previousSelectedKeyRef.current;
    previousSelectedKeyRef.current = selectedKey;
    if (!selectedKey || selectedKey === previous) return;
    const root = listRef.current;
    if (!root) return;
    const selectedRow = [...root.querySelectorAll<HTMLElement>("[data-thread-key]")]
      .find((element) => element.dataset.threadKey === selectedKey);
    if (!selectedRow) return;
    if (selectedRow.closest(".activity-group--inbox")) {
      if (root.scrollTop > 0) root.scrollTop = 0;
    } else if (typeof selectedRow.scrollIntoView === "function") {
      selectedRow.scrollIntoView({ block: "nearest" });
    }
  }, [selectedKey]);

  // The bell that closes the view takes the focus the bell that opened it had.
  useEffect(() => {
    bellRef.current?.focus({ preventScroll: true });
  }, []);
  useEffect(() => {
    if (focusFilter === 0) return;
    filterRef.current?.focus();
    filterRef.current?.select();
  }, [focusFilter]);
  useEffect(() => () => window.clearTimeout(hoverTimer.current), []);

  const read = useCallback((list: readonly ActivityThread[]): void => {
    if (list.length === 0) return;
    markActivityRead(list);
    for (const thread of list) if (thread.session) onAcknowledgeSession?.(thread.session.id);
  }, [onAcknowledgeSession]);

  const open = useCallback((thread: ActivityThread): void => {
    window.clearTimeout(hoverTimer.current);
    setHover(undefined);
    markActivityRead([thread]);
    if (thread.session) {
      onAcknowledgeSession?.(thread.session.id);
      onOpenSession(thread.session);
    } else if (thread.chat) {
      onOpenChat?.(thread.chat);
    } else if (thread.kind === "daily-chat" && thread.dailyChatId) {
      onOpenDailyChat?.(thread.dailyChatId);
    } else if (thread.row) {
      onOpenBotRow?.(thread.row);
    }
  }, [onAcknowledgeSession, onOpenBotRow, onOpenChat, onOpenDailyChat, onOpenSession]);

  const reviewDiff = useCallback((thread: ActivityThread): void => {
    if (!thread.session || !reviewSessionDiffHandler) return;
    window.clearTimeout(hoverTimer.current);
    setHover(undefined);
    markActivityRead([thread]);
    onAcknowledgeSession?.(thread.session.id);
    reviewSessionDiffHandler(thread.session);
  }, [onAcknowledgeSession, reviewSessionDiffHandler]);

  const settle = (list: readonly ActivityThread[]): void => {
    endHover();
    const count = settleActivityThreads(list);
    for (const thread of list) if (thread.session) onAcknowledgeSession?.(thread.session.id);
    if (count) setNotice(t.settledNotice(count));
  };

  const unsettle = (list: readonly ActivityThread[]): void => {
    endHover();
    if (unsettleActivityThreads(list)) setNotice(t.unsettledNotice);
  };

  // The open thread's new turns are read by the App while its terminal is in front of a focused
  // window (acknowledgeVisibleSessions), feed or not; a hand-made unread mark outlasts that.

  // Esc goes back to the folders: from inside the view, or with nothing focused. A terminal, a
  // field elsewhere or a dialog keeps its Esc; the filter's Esc closes the filter first.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      const root = rootRef.current;
      if (!root) return;
      const target = event.target instanceof Element ? event.target : null;
      const inside = Boolean(target && root.contains(target));
      const idle = !target || target === document.body || target === document.documentElement;
      if (!inside && !idle) return;
      if (document.querySelector("[aria-modal='true'], .dialog-backdrop, .command-palette-backdrop")) return;
      // With nothing focused the board, if it is open, folds first.
      if (!inside && document.querySelector(".board-sheet")) return;
      event.preventDefault();
      if (target === filterRef.current && (query || filterShown)) {
        setQuery("");
        setFilterShown(false);
        bellRef.current?.focus({ preventScroll: true });
        return;
      }
      onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [filterShown, onClose, query]);

  // Menus close on a press elsewhere, Esc, or the window losing focus.
  useEffect(() => {
    if (!menu && !optionsAt) return;
    const close = (event: PointerEvent): void => {
      if ((event.target as Element | null)?.closest?.(".activity-menu, [data-activity-options]")) return;
      setMenu(undefined);
      setOptionsAt(undefined);
    };
    const escape = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setMenu(undefined);
      setOptionsAt(undefined);
    };
    const blur = (): void => {
      setMenu(undefined);
      setOptionsAt(undefined);
    };
    window.addEventListener("pointerdown", close, true);
    window.addEventListener("keydown", escape, true);
    window.addEventListener("blur", blur);
    return () => {
      window.removeEventListener("pointerdown", close, true);
      window.removeEventListener("keydown", escape, true);
      window.removeEventListener("blur", blur);
    };
  }, [menu, optionsAt]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(undefined), 4_000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const onPanelKeyDown = (event: ReactKeyboardEvent<HTMLElement>): void => {
    // ⌘F filters the feed while it has focus (Orca's activity filter focus shortcut).
    if (event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "f") {
      event.preventDefault();
      event.stopPropagation();
      setFilterShown(true);
      setFocusFilter((value) => value + 1);
      return;
    }
    // Arrows step through the rows, from the header or a row (not from the menus floating over the window).
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    if (!(event.target instanceof Node) || !rootRef.current?.contains(event.target)) return;
    const rows = [...(listRef.current?.querySelectorAll<HTMLButtonElement>(".activity-row__main") ?? [])];
    if (rows.length === 0) return;
    const activeRow = document.activeElement?.closest(".activity-row")?.querySelector<HTMLButtonElement>(".activity-row__main");
    const at = activeRow ? rows.indexOf(activeRow) : -1;
    const next = event.key === "ArrowDown" ? Math.min(rows.length - 1, at + 1) : at <= 0 ? 0 : at - 1;
    event.preventDefault();
    rows[next]?.focus();
  };

  const startHover = (thread: ActivityThread, element: HTMLElement): void => {
    window.clearTimeout(hoverTimer.current);
    if (menu || optionsAt) return;
    hoverTimer.current = window.setTimeout(() => setHover({ key: thread.key, rect: element.getBoundingClientRect() }), HOVER_REST_MS);
  };
  const endHover = (): void => {
    window.clearTimeout(hoverTimer.current);
    setHover(undefined);
  };

  const toggleHost = (hostId: string): void => {
    const all = hosts.map((snapshot) => snapshot.host.id);
    const shown = new Set(prefs.hosts ?? all);
    if (shown.has(hostId)) shown.delete(hostId);
    else shown.add(hostId);
    setActivityPrefs({ hosts: all.every((id) => shown.has(id)) ? null : all.filter((id) => shown.has(id)) });
  };

  const menuThread = menu ? byKey.get(menu.key) : undefined;
  const hoverThread = hover ? visible.find((thread) => thread.key === hover.key && !isShelfFolded(thread.shelf)) : undefined;
  const filtering = searching || prefs.unreadOnly || prefs.hosts !== null;
  const inboxZero = (
    <div className="activity-inbox-zero">
      <p className="activity-inbox-zero__title">{t.inboxZeroTitle}</p>
      <p className="activity-inbox-zero__hint">{t.inboxZeroHint}</p>
    </div>
  );

  return (
    <section className="activity-panel" ref={rootRef} aria-label={t.title} onKeyDown={onPanelKeyDown}>
      <div className="activity-panel__header">
        <span className="activity-panel__title">{t.title}</span>
        <span className="sidebar-list-header__spacer" />
        <button
          type="button"
          className={`sidebar-icon-button${filterShown ? " sidebar-icon-button--on" : ""}`}
          aria-label={t.filter}
          aria-pressed={filterShown}
          title={`${t.filter} ⌘F`}
          onClick={() => {
            if (filterShown) {
              setFilterShown(false);
              setQuery("");
            } else {
              setFilterShown(true);
              setFocusFilter((value) => value + 1);
            }
          }}
        >
          <SearchIcon size={14} />
        </button>
        <button
          ref={bellRef}
          type="button"
          className="sidebar-icon-button sidebar-icon-button--on"
          aria-label={attention ? `${t.close}（${attention}）` : t.close}
          aria-pressed="true"
          title={t.close}
          onClick={onClose}
        >
          <InboxIcon size={15} />
          {attention ? <span className="sidebar-bell-count" aria-hidden="true">{attention > 99 ? "99+" : attention}</span> : null}
        </button>
        <button
          type="button"
          className={`sidebar-icon-button${optionsAt || isCardMode || prefs.unreadOnly || prefs.hosts ? " sidebar-icon-button--on" : ""}`}
          aria-label={t.options}
          aria-haspopup="menu"
          aria-expanded={Boolean(optionsAt)}
          title={t.options}
          data-activity-options=""
          onClick={(event) => {
            if (optionsAt) return setOptionsAt(undefined);
            const rect = event.currentTarget.getBoundingClientRect();
            endHover();
            setMenu(undefined);
            setOptionsAt({ top: rect.bottom + 6, left: Math.max(8, Math.min(rect.right - 264, window.innerWidth - 272)) });
          }}
        >
          <InboxSlidersIcon size={15} />
        </button>
      </div>
      {filterShown ? (
        <div className="activity-panel__filter">
          <SearchIcon size={13} />
          <input
            ref={filterRef}
            type="search"
            value={query}
            placeholder={t.filterPlaceholder}
            aria-label={t.filter}
            onChange={(event) => setQuery(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown") {
                event.preventDefault();
                event.stopPropagation();
                listRef.current?.querySelector<HTMLButtonElement>(".activity-row__main")?.focus();
              }
            }}
          />
          {query ? (
            <button type="button" className="activity-panel__filter-clear" aria-label={t.clearFilter} onClick={() => { setQuery(""); filterRef.current?.focus(); }}>
              <CloseIcon size={11} />
            </button>
          ) : null}
        </div>
      ) : null}
      {notice ? <p className="activity-panel__notice" role="status">{notice}</p> : null}
      <div className={`activity-panel__list${isCardMode ? " activity-panel__list--cards" : ""}`} ref={listRef} role="list" aria-label={t.title} onScroll={endHover}>
        {visible.length > 0 ? (() => {
          const workingGroup = groups.find((group) => group.shelf === "working");
          const settledGroup = groups.find((group) => group.shelf === "settled");
          const firstBottomShelf = workingGroup?.threads.length ? "working" : settledGroup?.threads.length ? "settled" : undefined;
          return (["inbox", "working", "settled"] as const).map((shelf) => {
            const groupThreads = shelf === "inbox" ? inboxThreads : shelf === "working" ? workingGroup?.threads : settledGroup?.threads;
            if (!groupThreads || (shelf !== "inbox" && groupThreads.length === 0)) return null;
            const label = activityShelfLabel(shelf, language);
            const searchExpanded = shelf === "settled" && searching;
            const folded = isShelfFolded(shelf);
            const isFirstBottom = shelf === firstBottomShelf;
            return (
              <div
                key={shelf}
                className={`activity-group activity-group--${shelf}${isFirstBottom ? " activity-group--bottom-anchor" : ""}`}
                role="group"
                aria-label={label}
              >
                {shelf === "inbox" ? (
                  settleableReadInInbox.length > 0 ? (
                    <div className="activity-inbox__toolbar">
                      <button type="button" className="activity-group__settle-read" onClick={() => settle(settleableReadInInbox)}>
                        {t.settleRead}
                      </button>
                    </div>
                  ) : null
                ) : (
                  <button
                    type="button"
                    className="activity-group__header"
                    aria-expanded={!folded}
                    disabled={searchExpanded}
                    title={searchExpanded ? undefined : folded ? t.expand : t.collapse}
                    onClick={() => {
                      endHover();
                      setActivityPrefs({ collapsed: folded ? prefs.collapsed.filter((key) => key !== shelf) : [...prefs.collapsed, shelf] });
                    }}
                  >
                    <span className="activity-group__label">{label}</span>
                    <span className={`activity-group__count activity-group__count--${shelf}`}>{groupThreads.length}</span>
                    <span className="activity-group__chevron"><ChevronIcon open={!folded} size={11} /></span>
                  </button>
                )}
                {shelf === "inbox" && groupThreads.length === 0 ? inboxZero : null}
              {folded ? null : groupThreads.map((thread) => {
                if (thread.request) return (
                  <div key={thread.key} role="listitem" className="activity-access-request" data-thread-key={thread.key}>
                    <AccessRequestList requests={[thread.request]} invoke={bridgeInvoke} language={language} showBot
                      onChanged={() => onAccessChanged?.()} onOpen={() => { markActivityRead([thread]); onOpenAccessSettings?.(); }} />
                  </div>
                );
                const isSelected = thread.key === selectedKey;
                const isApproval = thread.approval || thread.waitingKind === "approval";
                const isPrompt = thread.status === "waiting" && !isApproval && isPromptWaitingKind(thread.waitingKind);
                const showReviewDiff = Boolean(reviewSessionDiffHandler) && canReviewSessionDiff(thread);
                const ago = formatActivityTime(thread.at, now, language);
                const where = [thread.directory, thread.hostName].filter(Boolean).join(" · ");
                const threadUseAi = aiSummaryActive && aiSummaryEligible(thread);
                const preview: ActivityPreview | undefined = isCardMode ? (previews.get(thread.key) ?? cachedActivityPreview(thread, threadUseAi)) : undefined;
                const previewPending = isCardMode && previewable(thread) && preview === undefined && isActivityPreviewPending(thread, threadUseAi);
                const canonicalTitle = canonicalTitleFor(thread);
                const previewTitle = preview?.available && preview.title ? preview.title : undefined;
                const displayTitle = isCardMode && !cardFields.semanticTitle
                  ? thread.title : canonicalTitle ?? previewTitle ?? thread.title;
                const rawSubTitle = isCardMode && cardFields.semanticTitle && displayTitle !== thread.title ? thread.title : undefined;
                const rowClassName = [
                  "activity-row",
                  isCardMode ? "activity-row--card" : "",
                  `activity-row--${thread.status}`,
                  isApproval ? "activity-row--approval" : "",
                  isPrompt && thread.waitingKind ? `activity-row--${thread.waitingKind} activity-row--prompt` : "",
                  thread.status === "done" && !thread.unread ? "activity-row--read" : "",
                  isSelected ? "activity-row--selected" : "",
                  thread.unread ? "activity-row--unread" : "",
                  thread.row?.boardCompletion ? "activity-row--board" : "",
                  thread.shelf === "settled" ? "activity-row--settled" : "",
                ].filter(Boolean).join(" ");
                const redundantStatus = (thread.kind === "session" || thread.kind === "chat") && !thread.bell && (
                  (thread.status === "done" && !thread.statusExplanation && thread.detail === activityStatusLabel("done", language))
                  || (thread.shelf === "working" && thread.status === "working" && thread.detail === activityStatusLabel("working", language))
                );
                const detailClassName = [
                  "activity-row__detail",
                  thread.status === "waiting" ? "activity-row__detail--attention" : "",
                  isApproval ? "activity-row__detail--approval" : "",
                  isPrompt ? "activity-row__detail--prompt" : "",
                  thread.status === "failed" ? "activity-row__detail--failed" : "",
                  thread.status === "working" ? "activity-row__detail--working" : "",
                ].filter(Boolean).join(" ");
                const cardStatusLabel = thread.detail || activityStatusLabel(thread.status, language);
                const cardSummary = (() => {
                  if (!isCardMode || !cardFields.summary || thread.row?.boardCompletion) return undefined;
                  if (thread.row) {
                    const text = thread.row.lines?.length ? thread.row.lines.join(" ") : thread.row.detail;
                    return text && text !== cardStatusLabel ? text : undefined;
                  }
                  if (preview?.available) return preview.summary ?? preview.text;
                  if (previewPending && thread.status !== "working") return t.loadingSummary;
                  if (thread.statusExplanation && thread.statusExplanation !== cardStatusLabel) return thread.statusExplanation;
                  return undefined;
                })();
                const cardModelLabel = (() => {
                  if (!isCardMode || !cardFields.model) return "";
                  const agentName = activityAgentLabel(thread.agent) || thread.agent;
                  const modelName = preview?.available && preview.model ? formatActivityModelLabel(preview.model) : "";
                  return [agentName, modelName].filter(Boolean).join(" · ");
                })();
                const cardCompletion = (() => {
                  if (!isCardMode || !cardFields.completion) return undefined;
                  const subagents = thread.session?.subagents?.length ? subagentSummaryLabel(thread.session.subagents, language) : undefined;
                  if (subagents) return subagents;
                  if (preview?.available && preview.progress) return preview.progress;
                  return undefined;
                })();
                const worktreeBranch = thread.session?.worktree?.branch?.trim() || undefined;
                const directoryText = [thread.directory, worktreeBranch].filter(Boolean).join(" · ");
                const showCardStatusRow = isCardMode && !thread.row?.boardCompletion && (cardFields.status || Boolean(cardCompletion));
                const showCardMeta = isCardMode && (
                  (cardFields.model && Boolean(cardModelLabel))
                  || (cardFields.directory && Boolean(directoryText))
                  || (cardFields.machine && Boolean(thread.hostName))
                  || thread.bell
                );
                return (
                  <div
                    key={thread.key}
                    role="listitem"
                    className={rowClassName}
                    data-thread-key={thread.key}
                    onPointerEnter={(event) => startHover(thread, event.currentTarget)}
                    onPointerLeave={() => {
                      pressing.current = false;
                      endHover();
                    }}
                    onPointerDown={() => {
                      pressing.current = true;
                    }}
                    onPointerUp={() => {
                      pressing.current = false;
                    }}
                    onContextMenu={(event) => {
                      event.preventDefault();
                      endHover();
                      setOptionsAt(undefined);
                      setMenu({ key: thread.key, x: Math.max(8, Math.min(event.clientX, window.innerWidth - 212)), y: Math.max(8, Math.min(event.clientY, window.innerHeight - 154)) });
                    }}
                  >
                    <button
                      type="button"
                      className="activity-row__main"
                      data-no-tooltip="true"
                      aria-current={isSelected ? "true" : undefined}
                      aria-label={`${displayTitle} · ${thread.detail}`}
                      onClick={() => open(thread)}
                      onFocus={(event) => {
                        if (!pressing.current) startHover(thread, event.currentTarget.parentElement ?? event.currentTarget);
                      }}
                      onBlur={endHover}
                    >
                      <StatusMark status={thread.status} approval={thread.approval} waitingKind={thread.waitingKind} unread={thread.unread} />
                      <span className="activity-row__body">
                        <span className="activity-row__top">
                          <span className="activity-row__title">{displayTitle}</span>
                          {ago ? <span className="activity-row__time">{ago}</span> : null}
                        </span>
                        {rawSubTitle ? <span className="activity-card__raw-id">{rawSubTitle}</span> : null}
                        {isCardMode ? (
                          <>
                            {showCardStatusRow ? (
                              <span className="activity-card__badges">
                                {cardFields.status ? (
                                  <span
                                    title={thread.statusExplanation}
                                    className={`activity-card__status-pill activity-card__status-pill--${isApproval ? "approval" : isPrompt ? "prompt" : thread.status}`}
                                  >
                                    {cardStatusLabel}
                                  </span>
                                ) : null}
                                {cardCompletion ? <span className="activity-card__completion">{cardCompletion}</span> : null}
                                {preview?.available && preview.summarySource === "llm" ? <span className="activity-card__ai-badge">AI</span> : null}
                              </span>
                            ) : null}
                            {cardSummary ? (
                              <span className={`activity-card__summary${previewPending && thread.status !== "working" ? " activity-card__summary--loading" : ""}`}>
                                {cardSummary}
                              </span>
                            ) : null}
                            {showCardMeta ? (
                              <span className="activity-card__meta">
                                {cardFields.model && cardModelLabel ? (
                                  <span className="activity-card__meta-item activity-card__model-pill">
                                    <ThreadGlyph thread={thread} />
                                    <span>{cardModelLabel}</span>
                                  </span>
                                ) : null}
                                {cardFields.directory && directoryText ? (
                                  <span className="activity-card__meta-item activity-card__dir" title={[thread.directoryPath ?? thread.directory, worktreeBranch].filter(Boolean).join(" · ")}>
                                    {directoryText}
                                  </span>
                                ) : null}
                                {cardFields.machine && thread.hostName ? (
                                  <span className="activity-card__meta-item activity-card__host">
                                    {thread.hostName}
                                  </span>
                                ) : null}
                                {thread.bell ? <span className="activity-row__bell" aria-hidden="true"><BellIcon size={11} /></span> : null}
                              </span>
                            ) : null}
                          </>
                        ) : (
                          <>
                            {!thread.row?.boardCompletion && !redundantStatus ? <span title={thread.statusExplanation} className={detailClassName}>{thread.detail}</span> : null}
                            <span className="activity-row__meta">
                              <ThreadGlyph thread={thread} />
                              {where ? <span className="activity-row__where">{where}</span> : null}
                              {thread.bell ? <span className="activity-row__bell" aria-hidden="true"><BellIcon size={11} /></span> : null}
                            </span>
                          </>
                        )}
                      </span>
                    </button>
                    <div className="activity-row__actions" onPointerEnter={endHover}>
                      {showReviewDiff ? (
                        <button
                          type="button"
                          className="activity-row__diff-btn"
                          aria-label={`${t.reviewDiff}: ${thread.title}`}
                          title={t.reviewDiffTitle(thread.title)}
                          onClick={(event) => {
                            event.stopPropagation();
                            reviewDiff(thread);
                          }}
                        >
                          {t.reviewDiff}
                        </button>
                      ) : null}
                      {canSettle(thread) ? (
                        <button
                          type="button"
                          className="activity-row__action activity-row__settle"
                          aria-label={`${t.settle}: ${thread.title}`}
                          title={t.settle}
                          onClick={(event) => {
                            event.stopPropagation();
                            settle([thread]);
                          }}
                        >
                          <CircleCheckMark size={13} />
                        </button>
                      ) : null}
                      {canUnsettle(thread) ? (
                        <button
                          type="button"
                          className="activity-row__action activity-row__unsettle"
                          aria-label={`${t.unsettle}: ${thread.title}`}
                          title={t.unsettle}
                          onClick={(event) => {
                            event.stopPropagation();
                            unsettle([thread]);
                          }}
                        >
                          <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
                            <path d="M5 2.5 2 5.5l3 3M2 5.5h5.25a2.25 2.25 0 1 1 0 4.5H6" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
                          </svg>
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className={`activity-row__read${thread.unread ? " activity-row__read--unread" : ""}`}
                        aria-label={`${thread.unread ? t.markRead : t.markUnread}: ${thread.title}`}
                        title={thread.unread ? t.markRead : t.markUnread}
                        onClick={() => (thread.unread ? read([thread]) : markActivityUnread([thread]))}
                      />
                    </div>
                    {thread.row?.boardCompletion ? (
                      <BoardCompletionPrompt prompt={thread.row.boardCompletion} client={window.moshi} language={language} />
                    ) : null}
                  </div>
                );
              })}
              </div>
            );
          });
        })() : filtering ? <p className="activity-panel__empty">{t.noMatch}</p> : inboxZero}
      </div>

      {hoverThread && hover && !menu ? (
        <ActivityHoverCard thread={hoverThread} sessionTitle={canonicalTitleFor(hoverThread)} anchor={hover.rect} language={language} now={now} />
      ) : null}

      {menu && menuThread ? createPortal(
        <div
          className="sidebar-menu sidebar-menu--context activity-menu"
          role="menu"
          aria-label={t.threadMenu}
          style={{ left: menu.x, top: menu.y }}
        >
          <button type="button" role="menuitem" onClick={() => { setMenu(undefined); open(menuThread); }}>{t.open}</button>
          {reviewSessionDiffHandler && canReviewSessionDiff(menuThread) ? (
            <button type="button" role="menuitem" onClick={() => { setMenu(undefined); reviewDiff(menuThread); }}>{t.reviewDiff}</button>
          ) : null}
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setMenu(undefined);
              if (menuThread.unread) read([menuThread]);
              else markActivityUnread([menuThread]);
            }}
          >
            {menuThread.unread ? t.markRead : t.markUnread}
          </button>
          {canSettle(menuThread) ? (
            <>
              <hr />
              <button type="button" role="menuitem" onClick={() => { setMenu(undefined); settle([menuThread]); }}>{t.settle}</button>
            </>
          ) : null}
          {canUnsettle(menuThread) ? (
            <>
              <hr />
              <button type="button" role="menuitem" onClick={() => { setMenu(undefined); unsettle([menuThread]); }}>{t.unsettle}</button>
            </>
          ) : null}
        </div>,
        overlayRoot(),
      ) : null}

      {optionsAt ? createPortal(
        <div
          className="sidebar-menu sidebar-menu--popover activity-menu activity-menu--unified"
          role="menu"
          aria-label={t.options}
          style={{ top: optionsAt.top, left: optionsAt.left, width: 264, maxHeight: Math.max(220, window.innerHeight - optionsAt.top - 12) } as CSSProperties}
        >
          <div className="activity-menu__section">
            <div className="sidebar-menu__heading">{t.viewMode}</div>
            <div className="activity-menu__mode-switch" role="group" aria-label={t.viewMode}>
              <button
                type="button"
                aria-pressed={!isCardMode}
                className={!isCardMode ? "activity-menu__mode-btn activity-menu__mode-btn--active" : "activity-menu__mode-btn"}
                onClick={() => setActivityPrefs({ viewMode: "compact" })}
              >
                {t.compactView}
              </button>
              <button
                type="button"
                aria-pressed={isCardMode}
                className={isCardMode ? "activity-menu__mode-btn activity-menu__mode-btn--active" : "activity-menu__mode-btn"}
                onClick={() => setActivityPrefs({ viewMode: "card" })}
              >
                {t.cardView}
              </button>
            </div>
            <button
              type="button"
              className={`activity-menu__accordion${fieldsExpanded ? " activity-menu__accordion--open" : ""}`}
              aria-expanded={fieldsExpanded}
              onClick={() => setFieldsExpanded((value) => !value)}
            >
              <span>{t.cardFields}</span>
              <span className="activity-menu__accordion-meta">
                <span>{enabledFieldCount}/{cardFieldKeys.length}</span>
                <ChevronIcon open={fieldsExpanded} size={11} />
              </span>
            </button>
            {fieldsExpanded ? (
              <div className="activity-menu__fields">
                {cardFieldKeys.map((fieldKey) => {
                  const checked = cardFields[fieldKey];
                  return (
                    <button
                      key={fieldKey}
                      type="button"
                      role="menuitemcheckbox"
                      aria-checked={checked}
                      className={`activity-menu__field-row${checked ? " activity-menu__field-row--on" : ""}`}
                      onClick={() => setActivityPrefs({ viewMode: "card", cardFields: { [fieldKey]: !checked } })}
                    >
                      <span>{t.fieldLabels[fieldKey]}</span>
                      <span className="activity-menu__switch" aria-hidden="true" />
                    </button>
                  );
                })}
                {enabledFieldCount < cardFieldKeys.length ? (
                  <button
                    type="button"
                    className="activity-menu__reset-fields"
                    onClick={() => setActivityPrefs({ cardFields: { ...DEFAULT_ACTIVITY_CARD_FIELDS } })}
                  >
                    {t.resetFields}
                  </button>
                ) : null}
              </div>
            ) : null}
            <div className="activity-menu__ai-box">
              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={aiSummaryActive}
                className={`activity-menu__field-row${aiSummaryActive ? " activity-menu__field-row--on" : ""}`}
                onClick={toggleAiSummary}
              >
                <span className="activity-menu__ai-label">{t.aiSummary}</span>
                <span className="activity-menu__switch" aria-hidden="true" />
              </button>
              <div className="activity-menu__ai-sub">
                <span className="activity-menu__ai-target">
                  {aiSummary?.resolved.ready
                    ? `${aiSummary.resolved.providerLabel}${aiSummary.resolved.model ? ` · ${formatActivityModelLabel(aiSummary.resolved.model) || aiSummary.resolved.model}` : ""}`
                    : (aiSummary?.resolved.reason || t.aiSummaryUnconfigured)}
                </span>
                {onOpenAiSummarySettings ? (
                  <button
                    type="button"
                    className="activity-menu__ai-link"
                    onClick={() => {
                      setOptionsAt(undefined);
                      onOpenAiSummarySettings();
                    }}
                  >
                    {aiSummary?.resolved.ready ? t.aiSummaryChange : t.aiSummaryConfigure} ›
                  </button>
                ) : null}
              </div>
            </div>
          </div>
          <hr />
          <button type="button" role="menuitemcheckbox" aria-checked={prefs.unreadOnly} onClick={() => setActivityPrefs({ unreadOnly: !prefs.unreadOnly })}>
            <span className="sidebar-menu__check" aria-hidden="true">{prefs.unreadOnly ? "✓" : ""}</span>{t.unreadOnly}
          </button>
          <button type="button" role="menuitem" disabled={unreadThreads.length === 0} onClick={() => { setOptionsAt(undefined); read(unreadThreads); }}>
            <span className="sidebar-menu__check" aria-hidden="true" />{t.markAllRead}
          </button>
          <button type="button" role="menuitem" disabled={settleableReadInInbox.length === 0} onClick={() => { setOptionsAt(undefined); settle(settleableReadInInbox); }}>
            <span className="sidebar-menu__check" aria-hidden="true" />{t.settleReadCount(settleableReadInInbox.length)}
          </button>
          <button type="button" role="menuitem" disabled={settleableInInbox.length === 0} onClick={() => { setOptionsAt(undefined); settle(settleableInInbox); }}>
            <span className="sidebar-menu__check" aria-hidden="true" />{t.settleAllDone(settleableInInbox.length)}
          </button>
          {hosts.length > 1 ? (
            <>
              <hr />
              <div className="sidebar-menu__heading">{t.machines}</div>
              <div className="activity-menu__machines">
                <button type="button" role="menuitemcheckbox" aria-checked={prefs.hosts === null} onClick={() => setActivityPrefs({ hosts: null })}>
                  <span className="sidebar-menu__check" aria-hidden="true">{prefs.hosts === null ? "✓" : ""}</span>{t.allMachines}
                </button>
                {hosts.map((snapshot) => {
                  const on = prefs.hosts === null || prefs.hosts.includes(snapshot.host.id);
                  return (
                    <button key={snapshot.host.id} type="button" role="menuitemcheckbox" aria-checked={on} onClick={() => toggleHost(snapshot.host.id)}>
                      <span className="sidebar-menu__check" aria-hidden="true">{on ? "✓" : ""}</span>{snapshot.host.displayName}
                    </button>
                  );
                })}
              </div>
            </>
          ) : null}
        </div>,
        overlayRoot(),
      ) : null}
    </section>
  );
}
