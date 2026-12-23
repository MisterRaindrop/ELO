import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Language } from "../../../shared/contracts";
import {
  partitionStashAttachments,
  PromptStashStore,
  type PromptStashEntry,
} from "./prompt-stash";

export interface PromptStashBarProps {
  store?: PromptStashStore;
  scopeKey?: string;
  currentHostId?: string;
  language: Language;
  /** Controlled popover open state (optional; falls back to internal state). */
  open?: boolean;
  onOpenChange?(open: boolean): void;
  /** Optional inline confirmation toast (e.g. "Draft stashed"). */
  toast?: string;
  /** Hide the trigger button when there are 0 stashed entries, popover is closed, and no toast is shown. */
  hideWhenEmpty?: boolean;
  onRestore(entry: PromptStashEntry): void;
}

const copy = {
  "zh-CN": {
    region: "暂存草稿",
    badge: (count: number) => `暂存 (${count})`,
    dialogTitle: "暂存的草稿",
    close: "关闭",
    searchLabel: "搜索暂存草稿",
    searchPlaceholder: "搜索草稿、引用或附件…",
    empty: "暂无暂存草稿",
    noMatches: "没有匹配的暂存草稿",
    citations: (count: number) => `${count} 条引用`,
    attachments: (count: number) => `${count} 个附件`,
    expiredAttachments: (count: number) => `${count} 个附件已过期`,
    wrongHostAttachments: (count: number) => `${count} 个附件来自其他主机`,
    restore: "恢复",
    delete: "删除",
    justNow: "刚刚",
    minutesAgo: (m: number) => `${m} 分钟前`,
    hoursAgo: (h: number) => `${h} 小时前`,
  },
  en: {
    region: "Prompt stash",
    badge: (count: number) => `Stash (${count})`,
    dialogTitle: "Stashed drafts",
    close: "Close",
    searchLabel: "Search stashed drafts",
    searchPlaceholder: "Search drafts, citations, or attachments…",
    empty: "No stashed drafts",
    noMatches: "No matching stashed drafts",
    citations: (count: number) => `${count} citation${count === 1 ? "" : "s"}`,
    attachments: (count: number) => `${count} attachment${count === 1 ? "" : "s"}`,
    expiredAttachments: (count: number) => `${count} attachment${count === 1 ? "" : "s"} expired`,
    wrongHostAttachments: (count: number) => `${count} attachment${count === 1 ? "" : "s"} from another host`,
    restore: "Restore",
    delete: "Delete",
    justNow: "Just now",
    minutesAgo: (m: number) => `${m}m ago`,
    hoursAgo: (h: number) => `${h}h ago`,
  },
} as const;

let fallbackStore: PromptStashStore | undefined;

/** Returns a shared PromptStashStore backed by localStorage (or a shared in-memory fallback). */
export function getSharedPromptStashStore(): PromptStashStore {
  try {
    if (globalThis.localStorage) return new PromptStashStore(globalThis.localStorage);
  } catch {
    // Fall back to a shared in-memory store when localStorage is inaccessible.
  }
  fallbackStore ??= new PromptStashStore(undefined);
  return fallbackStore;
}

function formatTimestamp(timestamp: number, language: Language, t: (typeof copy)[Language]): string {
  const diffMs = Math.max(0, Date.now() - timestamp);
  const minutes = Math.floor(diffMs / 60_000);
  if (minutes < 1) return t.justNow;
  if (minutes < 60) return t.minutesAgo(minutes);
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t.hoursAgo(hours);
  return new Date(timestamp).toLocaleDateString(language === "zh-CN" ? "zh-CN" : "en-US", {
    month: "short",
    day: "numeric",
  });
}

export function PromptStashBar({
  store: providedStore,
  scopeKey,
  currentHostId,
  language,
  open: controlledOpen,
  onOpenChange,
  toast,
  hideWhenEmpty = false,
  onRestore,
}: PromptStashBarProps): React.JSX.Element | null {
  const t = copy[language] ?? copy["zh-CN"];
  const store = useMemo(() => providedStore ?? getSharedPromptStashStore(), [providedStore]);

  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = controlledOpen ?? uncontrolledOpen;
  const setOpen = useCallback((next: boolean): void => {
    if (controlledOpen === undefined) setUncontrolledOpen(next);
    onOpenChange?.(next);
  }, [controlledOpen, onOpenChange]);

  const [version, setVersion] = useState(0);
  const [query, setQuery] = useState("");
  const rootRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => store.subscribe(() => setVersion((current) => current + 1)), [store]);

  useEffect(() => {
    if (!open) {
      setQuery("");
      return;
    }
    searchRef.current?.focus();
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
      }
    };
    const handlePointerDown = (event: MouseEvent): void => {
      const target = event.target as Node | null;
      if (target && rootRef.current && !rootRef.current.contains(target)) {
        setOpen(false);
      }
    };
    document.addEventListener("keydown", handleKeyDown);
    document.addEventListener("mousedown", handlePointerDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      document.removeEventListener("mousedown", handlePointerDown);
    };
  }, [open, setOpen]);

  const allEntries = useMemo(
    () => store.list({ scopeKey }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- version tracks external store mutations
    [store, scopeKey, version],
  );
  const filteredEntries = useMemo(
    () => (query.trim() ? store.list({ scopeKey, query }) : allEntries),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- version tracks external store mutations
    [store, scopeKey, query, allEntries, version],
  );

  if (hideWhenEmpty && allEntries.length === 0 && !open && !toast) return null;

  const handleRestore = (id: string): void => {
    const restored = store.restore(id, { remove: true });
    if (!restored) return;
    setOpen(false);
    onRestore(restored);
  };

  const handleDelete = (id: string): void => {
    store.remove(id);
  };

  return (
    <div className="chat-stash" ref={rootRef} role="region" aria-label={t.region}>
      <div className="chat-stash__bar">
        {allEntries.length > 0 || open || !hideWhenEmpty ? (
          <button
            type="button"
            className={`chat-stash__trigger${open ? " chat-stash__trigger--open" : ""}`}
            aria-expanded={open}
            aria-haspopup="dialog"
            onClick={() => setOpen(!open)}
          >
            <svg
              aria-hidden="true"
              viewBox="0 0 24 24"
              width="12"
              height="12"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M21 8v13H3V8" />
              <path d="M1 3h22v5H1z" />
              <path d="M10 12h4" />
            </svg>
            <span>{t.badge(allEntries.length)}</span>
          </button>
        ) : null}
        {toast ? (
          <span className="chat-stash__toast" role="status" aria-live="polite">
            {toast}
          </span>
        ) : null}
      </div>

      {open ? (
        <div className="chat-stash__popover" role="dialog" aria-label={t.dialogTitle}>
          <header className="chat-stash__head">
            <strong className="chat-stash__title">
              {t.dialogTitle}
              <span className="chat-stash__count">{allEntries.length}</span>
            </strong>
            <button
              type="button"
              className="chat-stash__close"
              aria-label={t.close}
              title={t.close}
              onClick={() => setOpen(false)}
            >
              ×
            </button>
          </header>

          <div className="chat-stash__search-wrap">
            <input
              ref={searchRef}
              type="search"
              className="chat-stash__search"
              aria-label={t.searchLabel}
              placeholder={t.searchPlaceholder}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </div>

          {filteredEntries.length === 0 ? (
            <p className="chat-stash__empty">
              {query.trim() ? t.noMatches : t.empty}
            </p>
          ) : (
            <ul className="chat-stash__list">
              {filteredEntries.map((entry) => {
                const { valid, expired, wrongHost } = partitionStashAttachments(entry, currentHostId);
                return (
                  <li key={entry.id} className="chat-stash__item">
                    <div className="chat-stash__item-body">
                      <p className="chat-stash__preview" title={entry.text || entry.preview}>
                        {entry.preview}
                      </p>
                      <div className="chat-stash__meta">
                        <time
                          className="chat-stash__time"
                          dateTime={new Date(entry.createdAt).toISOString()}
                        >
                          {formatTimestamp(entry.createdAt, language, t)}
                        </time>
                        {entry.citations.length > 0 ? (
                          <span className="chat-stash__badge">
                            {t.citations(entry.citations.length)}
                          </span>
                        ) : null}
                        {valid.length > 0 ? (
                          <span className="chat-stash__badge">
                            {t.attachments(valid.length)}
                          </span>
                        ) : null}
                        {expired.length > 0 ? (
                          <span className="chat-stash__warning" role="note">
                            {t.expiredAttachments(expired.length)}
                          </span>
                        ) : null}
                        {wrongHost.length > 0 ? (
                          <span className="chat-stash__warning" role="note">
                            {t.wrongHostAttachments(wrongHost.length)}
                          </span>
                        ) : null}
                      </div>
                    </div>
                    <div className="chat-stash__actions">
                      <button
                        type="button"
                        className="chat-stash__btn chat-stash__btn--primary"
                        onClick={() => handleRestore(entry.id)}
                      >
                        {t.restore}
                      </button>
                      <button
                        type="button"
                        className="chat-stash__btn chat-stash__btn--danger"
                        onClick={() => handleDelete(entry.id)}
                      >
                        {t.delete}
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      ) : null}
    </div>
  );
}
