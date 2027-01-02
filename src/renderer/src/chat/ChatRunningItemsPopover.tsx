import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Language } from "../../../shared/contracts";
import type { ChatFeed, ChatRunningItem, ChatRunningItemStatus, ChatRunningSummary } from "./chat-feed";

export interface ChatRunningItemsPopoverProps {
  open: boolean;
  feed: ChatFeed;
  summary?: ChatRunningSummary;
  language: Language;
  selectedInspectId?: string;
  /** True when anchored directly above inline `idle-status-text` (1:1 Antigravity Desktop). */
  inline?: boolean;
  onSelectItem(item: ChatRunningItem): void;
  onClose(): void;
}

const copy = {
  "zh-CN": {
    dialog: "运行中的后台任务与子 Agent",
    title: "运行中任务",
    subagents: "子 Agent",
    backgroundTasks: "后台任务",
    loading: "正在加载任务列表…",
    empty: "当前轮次暂无可查看的运行项。",
    retry: "重试",
    close: "关闭",
    steps: (count: number) => `${count} 步`,
    status: {
      running: "运行中",
      completed: "已完成",
      failed: "失败",
      cancelled: "已取消",
      unknown: "状态未知",
    } as Record<ChatRunningItemStatus, string>,
    unknownHint: "尚无可靠结束信号，暂无法确认实时状态",
  },
  en: {
    dialog: "Running background tasks and subagents",
    title: "Running items",
    subagents: "Subagents",
    backgroundTasks: "Background tasks",
    loading: "Loading running items…",
    empty: "No inspectable running items in this turn.",
    retry: "Retry",
    close: "Close",
    steps: (count: number) => `${count} ${count === 1 ? "step" : "steps"}`,
    status: {
      running: "Running",
      completed: "Completed",
      failed: "Failed",
      cancelled: "Cancelled",
      unknown: "Unknown",
    } as Record<ChatRunningItemStatus, string>,
    unknownHint: "Live completion could not be confirmed yet",
  },
} as const;

function formatDuration(startedAt: number | undefined, endedAt: number | undefined, now: number): string | null {
  if (startedAt === undefined) return null;
  const end = endedAt ?? now;
  const seconds = Math.max(0, Math.floor((end - startedAt) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${mins}m ${String(secs).padStart(2, "0")}s`;
}

export function ChatRunningItemsPopover({
  open,
  feed,
  summary,
  language,
  selectedInspectId,
  inline = false,
  onSelectItem,
  onClose,
}: ChatRunningItemsPopoverProps): React.JSX.Element | null {
  const t = copy[language] ?? copy["zh-CN"];
  const [items, setItems] = useState<readonly ChatRunningItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [now, setNow] = useState(Date.now);
  const [placeBelow, setPlaceBelow] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const requestSeq = useRef(0);

  const loadItems = useCallback(async (): Promise<void> => {
    if (!feed.listRunningItems) {
      setItems([]);
      setLoading(false);
      setError("");
      return;
    }
    const seq = ++requestSeq.current;
    setLoading(true);
    setError("");
    try {
      const result = await feed.listRunningItems();
      if (requestSeq.current !== seq) return;
      setItems(Array.isArray(result?.items) ? result.items : []);
    } catch (reason) {
      if (requestSeq.current !== seq) return;
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      if (requestSeq.current === seq) setLoading(false);
    }
  }, [feed]);

  useEffect(() => {
    if (!open) {
      requestSeq.current += 1;
      return;
    }
    void loadItems();
  }, [open, summary?.revision, loadItems]);

  const hasActiveRunning = items.some((item) => item.status === "running");
  useEffect(() => {
    if (!open || !hasActiveRunning) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [open, hasActiveRunning]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.stopPropagation();
        onClose();
      }
    };
    const onPointerDown = (event: MouseEvent): void => {
      const target = event.target as HTMLElement | null;
      if (!target) return;
      if (rootRef.current?.contains(target)) return;
      if (target.closest('[data-testid="running-items-trigger"]')) return;
      onClose();
    };
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("mousedown", onPointerDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("mousedown", onPointerDown);
    };
  }, [open, onClose]);

  useLayoutEffect(() => {
    if (!open || !inline) {
      setPlaceBelow(false);
      return;
    }
    const popoverEl = rootRef.current;
    const anchorEl = popoverEl?.parentElement;
    if (!popoverEl || !anchorEl) return;
    const scrollContainer = anchorEl.closest(".chat-view__scroll");
    const containerTop = scrollContainer ? scrollContainer.getBoundingClientRect().top : 0;
    const containerBottom = scrollContainer ? scrollContainer.getBoundingClientRect().bottom : window.innerHeight;
    const anchorRect = anchorEl.getBoundingClientRect();
    const popoverHeight = popoverEl.offsetHeight || 220;
    const spaceAbove = anchorRect.top - containerTop;
    const spaceBelow = containerBottom - anchorRect.bottom;
    setPlaceBelow(spaceAbove < popoverHeight + 12 && spaceBelow > spaceAbove);
  }, [open, inline, items.length, loading, error]);

  if (!open) return null;

  const subagents = items.filter((item) => item.kind === "subagent");
  const backgroundTasks = items.filter((item) => item.kind === "background_task");

  const renderGroup = (heading: string, groupItems: readonly ChatRunningItem[]): React.JSX.Element | null => {
    if (groupItems.length === 0) return null;
    return (
      <div className="chat-running-popover__group">
        <div className="chat-running-popover__group-title">
          <span>{heading}</span>
          {!inline ? <small>{groupItems.length}</small> : null}
        </div>
        <ul className="chat-running-popover__list">
          {groupItems.map((item) => {
            const elapsed = formatDuration(item.startedAt, item.status === "running" ? undefined : item.endedAt, now);
            const selected = selectedInspectId === item.inspectId;
            const primaryLabel = inline && item.detail ? item.detail : item.title;
            const secondaryDetail = inline ? undefined : item.detail;
            const showStatusBadge = !inline || item.status !== "running";
            const showMetaRow = !inline && Boolean(secondaryDetail || (typeof item.stepCount === "number" && item.stepCount > 0) || elapsed);
            return (
              <li key={item.id}>
                <button
                  type="button"
                  className={`chat-running-popover__item${selected ? " chat-running-popover__item--selected" : ""}`}
                  data-testid={`running-item-${item.id}`}
                  onClick={() => onSelectItem(item)}
                >
                  <div className="chat-running-popover__item-top">
                    <span className="chat-running-popover__item-heading">
                      {item.kind === "background_task" ? (
                        <svg className="chat-running-popover__item-icon" width="13" height="13" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <path d="m3 4.2 3 2.8-3 2.8" />
                          <path d="M7.5 9.8H11" />
                        </svg>
                      ) : (
                        <svg className="chat-running-popover__item-icon" width="13" height="13" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <circle cx="7" cy="4.8" r="2.3" />
                          <path d="M2.8 11.4a4.2 4.2 0 0 1 8.4 0" />
                        </svg>
                      )}
                      <span className="chat-running-popover__item-title">{primaryLabel}</span>
                    </span>
                    {showStatusBadge ? (
                      <span
                        className={`chat-running-badge chat-running-badge--${item.status}`}
                        title={item.status === "unknown" ? t.unknownHint : undefined}
                      >
                        {t.status[item.status] ?? t.status.unknown}
                      </span>
                    ) : null}
                  </div>
                  {showMetaRow ? (
                    <div className="chat-running-popover__item-meta">
                      {secondaryDetail ? <span className="chat-running-popover__item-detail">{secondaryDetail}</span> : <span />}
                      <span className="chat-running-popover__item-stats">
                        {typeof item.stepCount === "number" && item.stepCount > 0 ? <span>{t.steps(item.stepCount)}</span> : null}
                        {elapsed ? <span className="chat-running-popover__elapsed">{elapsed}</span> : null}
                      </span>
                    </div>
                  ) : null}
                </button>
              </li>
            );
          })}
        </ul>
      </div>
    );
  };

  return (
    <div
      ref={rootRef}
      className={`chat-running-popover${inline ? " chat-running-popover--inline" : ""}${inline && placeBelow ? " chat-running-popover--inline-below" : ""}`}
      data-testid="running-items-card"
      role="dialog"
      aria-label={t.dialog}
    >
      {!inline ? (
        <header className="chat-running-popover__head">
          <strong>{t.title}</strong>
          <button
            type="button"
            className="chat-running-popover__close"
            aria-label={t.close}
            title={t.close}
            onClick={onClose}
          >
            ×
          </button>
        </header>
      ) : null}
      <div className="chat-running-popover__body">
        {loading && items.length === 0 ? (
          <p className="chat-running-popover__empty">{t.loading}</p>
        ) : error ? (
          <div className="chat-running-popover__error" role="alert">
            <span>{error}</span>
            <button type="button" className="chat-status__action" onClick={() => void loadItems()}>
              {t.retry}
            </button>
          </div>
        ) : items.length === 0 ? (
          <p className="chat-running-popover__empty">{t.empty}</p>
        ) : (
          <>
            {renderGroup(t.subagents, subagents)}
            {renderGroup(t.backgroundTasks, backgroundTasks)}
          </>
        )}
      </div>
    </div>
  );
}
