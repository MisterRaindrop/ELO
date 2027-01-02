import { useCallback, useEffect, useRef, useState } from "react";
import { ipcChannels, type Language } from "../../../shared/contracts";
import type {
  ChatFeed,
  ChatRunningItem,
  ChatRunningItemStatus,
  StructuredChatRunningItemDetail,
} from "./chat-feed";

export interface ChatRunningItemDrawerProps {
  feed: ChatFeed;
  item: ChatRunningItem | null;
  revision?: number;
  language: Language;
  onClose(): void;
}

const POLL_INTERVAL_MS = 3_000;
const DEFAULT_TAIL_LINES = 200;

const copy = {
  "zh-CN": {
    drawerLabel: "任务详情抽屉",
    subagent: "子 Agent",
    backgroundTask: "后台任务",
    readOnlyHint: "只读视图（已脱敏）",
    refresh: "刷新",
    refreshing: "刷新中…",
    copy: "复制内容",
    copied: "已复制",
    copyFailed: "复制失败",
    close: "关闭",
    loading: "正在读取脱敏详情…",
    emptyLog: "暂无终端输出。",
    emptySteps: "暂无可展示的步骤记录。",
    truncated: "仅展示最新脱敏片段（超出上限部分已截断）",
    unavailable: "当前会话不支持查看任务详情。",
    status: {
      running: "运行中",
      completed: "已完成",
      failed: "失败",
      cancelled: "已取消",
      unknown: "状态未知",
    } as Record<ChatRunningItemStatus, string>,
    unknownHint: "尚无可靠结束证据，暂无法确认实时状态",
  },
  en: {
    drawerLabel: "Running item inspector",
    subagent: "Subagent",
    backgroundTask: "Background task",
    readOnlyHint: "Read-only (redacted)",
    refresh: "Refresh",
    refreshing: "Refreshing…",
    copy: "Copy",
    copied: "Copied",
    copyFailed: "Copy failed",
    close: "Close",
    loading: "Loading redacted details…",
    emptyLog: "No terminal output yet.",
    emptySteps: "No steps recorded yet.",
    truncated: "Showing latest redacted tail (output truncated)",
    unavailable: "Task inspection is unavailable for this chat.",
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

async function copyPlainText(text: string): Promise<void> {
  const browserWrite = (globalThis as { navigator?: { clipboard?: { writeText?(value: string): Promise<void> } } }).navigator?.clipboard?.writeText;
  if (typeof browserWrite === "function") {
    try {
      await browserWrite.call(navigator.clipboard, text);
      return;
    } catch {
      // Fall back to Electron clipboard IPC when window is unfocused.
    }
  }
  const invoke = (globalThis as { window?: { moshi?: { invoke<T>(ch: string, payload?: unknown): Promise<T> } } }).window?.moshi?.invoke;
  if (!invoke) throw new Error("Clipboard unavailable");
  await invoke(ipcChannels.clipboardWriteText, { text });
}

function serializeRedactedDetail(detail: StructuredChatRunningItemDetail): string {
  if (detail.logTail !== undefined) return detail.logTail;
  if (detail.steps?.length) {
    return detail.steps
      .map((step) => [step.at, step.status ? `[${step.status}]` : "", step.label, step.detail].filter(Boolean).join(" "))
      .join("\n");
  }
  return "";
}

function formatDuration(startedAt: number | undefined, endedAt: number | undefined, now: number): string | null {
  if (startedAt === undefined) return null;
  const end = endedAt ?? now;
  const seconds = Math.max(0, Math.floor((end - startedAt) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${mins}m ${String(secs).padStart(2, "0")}s`;
}

export function ChatRunningItemDrawer({
  feed,
  item,
  revision,
  language,
  onClose,
}: ChatRunningItemDrawerProps): React.JSX.Element | null {
  const t = copy[language] ?? copy["zh-CN"];
  const [detail, setDetail] = useState<StructuredChatRunningItemDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState("");
  const [now, setNow] = useState(Date.now);
  const requestSeq = useRef(0);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => () => {
    requestSeq.current += 1;
    if (copyTimer.current !== undefined) clearTimeout(copyTimer.current);
  }, []);

  const inspectId = item?.inspectId;

  const loadDetail = useCallback(async (silent = false): Promise<void> => {
    if (!inspectId) return;
    if (!feed.inspectRunningItem) {
      setDetail(null);
      setError(t.unavailable);
      return;
    }
    const seq = ++requestSeq.current;
    if (!silent) setLoading(true);
    setError("");
    try {
      const next = await feed.inspectRunningItem(inspectId, { tailLines: DEFAULT_TAIL_LINES });
      if (requestSeq.current !== seq) return;
      setDetail(next);
    } catch (reason) {
      if (requestSeq.current !== seq) return;
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      if (requestSeq.current === seq) setLoading(false);
    }
  }, [feed, inspectId, t.unavailable]);

  const loadedInspectIdRef = useRef<string | undefined>(undefined);
  const loadedRevisionRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    if (!inspectId) {
      loadedInspectIdRef.current = undefined;
      loadedRevisionRef.current = undefined;
      requestSeq.current += 1;
      setDetail(null);
      setError("");
      setLoading(false);
      return;
    }
    const inspectChanged = loadedInspectIdRef.current !== inspectId;
    const revisionChanged = loadedRevisionRef.current !== revision;
    loadedInspectIdRef.current = inspectId;
    loadedRevisionRef.current = revision;
    if (inspectChanged) {
      setDetail(null);
      void loadDetail(false);
    } else if (revisionChanged && revision !== undefined) {
      void loadDetail(true);
    }
  }, [inspectId, revision, loadDetail]);

  const effectiveStatus = detail?.status ?? item?.status ?? "unknown";

  useEffect(() => {
    if (!inspectId || effectiveStatus !== "running") return;
    const poll = setInterval(() => {
      void loadDetail(true);
    }, POLL_INTERVAL_MS);
    const clock = setInterval(() => setNow(Date.now()), 1000);
    return () => {
      clearInterval(poll);
      clearInterval(clock);
    };
  }, [inspectId, effectiveStatus, loadDetail]);

  useEffect(() => {
    if (!inspectId) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.stopPropagation();
        onClose();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [inspectId, onClose]);

  if (!item) return null;

  const title = detail?.title ?? item.title;
  const kind = detail?.kind ?? item.kind;
  const startedAt = detail?.startedAt ?? item.startedAt;
  const endedAt = detail?.endedAt ?? item.endedAt;
  const elapsed = formatDuration(startedAt, effectiveStatus === "running" ? undefined : endedAt, now);
  const copyableText = detail ? serializeRedactedDetail(detail) : "";

  const handleCopy = async (): Promise<void> => {
    if (!copyableText) return;
    setCopyError("");
    try {
      await copyPlainText(copyableText);
      if (copyTimer.current !== undefined) clearTimeout(copyTimer.current);
      setCopied(true);
      copyTimer.current = setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
      setCopyError(t.copyFailed);
    }
  };

  return (
    <aside
      className="chat-running-drawer"
      data-testid="running-item-drawer"
      role="complementary"
      aria-label={`${t.drawerLabel}: ${title}`}
    >
      <header className="chat-running-drawer__head">
        <div className="chat-running-drawer__title-block">
          <div className="chat-running-drawer__eyebrow">
            <span className="chat-running-drawer__kind">
              {kind === "subagent" ? t.subagent : t.backgroundTask}
            </span>
            <span
              className={`chat-running-badge chat-running-badge--${effectiveStatus}`}
              title={effectiveStatus === "unknown" ? t.unknownHint : undefined}
            >
              {t.status[effectiveStatus] ?? t.status.unknown}
            </span>
            {elapsed ? <span className="chat-running-drawer__elapsed">{elapsed}</span> : null}
          </div>
          <h3 className="chat-running-drawer__title" title={title}>{title}</h3>
          <small className="chat-running-drawer__readonly">{t.readOnlyHint}</small>
        </div>
        <div className="chat-running-drawer__actions">
          <button
            type="button"
            className="chat-running-drawer__btn"
            disabled={loading}
            onClick={() => void loadDetail(false)}
          >
            {loading ? t.refreshing : t.refresh}
          </button>
          <button
            type="button"
            className="chat-running-drawer__btn"
            disabled={!copyableText}
            onClick={() => void handleCopy()}
          >
            {copied ? t.copied : t.copy}
          </button>
          <button
            type="button"
            className="chat-running-drawer__close"
            aria-label={t.close}
            title={t.close}
            onClick={onClose}
          >
            ×
          </button>
        </div>
      </header>

      {detail?.truncated ? (
        <div className="chat-running-drawer__notice" role="note">
          {t.truncated}
        </div>
      ) : null}
      {copyError ? <p className="chat-running-drawer__error" role="alert">{copyError}</p> : null}

      <div className="chat-running-drawer__body">
        {loading && !detail ? (
          <p className="chat-running-drawer__empty">{t.loading}</p>
        ) : error ? (
          <p className="chat-running-drawer__error" role="alert">{error}</p>
        ) : !detail ? (
          <p className="chat-running-drawer__empty">{kind === "subagent" ? t.emptySteps : t.emptyLog}</p>
        ) : kind === "subagent" && detail.steps ? (
          detail.steps.length === 0 ? (
            <p className="chat-running-drawer__empty">{t.emptySteps}</p>
          ) : (
            <ol className="chat-running-drawer__steps" data-testid="running-item-steps">
              {detail.steps.map((step, index) => (
                <li key={`${step.at ?? ""}:${index}:${step.label}`} className="chat-running-drawer__step">
                  <div className="chat-running-drawer__step-head">
                    <span className="chat-running-drawer__step-label">{step.label}</span>
                    {step.status ? <span className="chat-running-drawer__step-status">{step.status}</span> : null}
                    {step.at ? <time className="chat-running-drawer__step-time">{step.at}</time> : null}
                  </div>
                  {step.detail ? (
                    <pre className="chat-running-drawer__step-detail">{step.detail}</pre>
                  ) : null}
                </li>
              ))}
            </ol>
          )
        ) : (
          <>
            {kind === "background_task" && item.detail && item.detail !== title ? (
              <div className="chat-running-drawer__command" title={item.detail}>{item.detail}</div>
            ) : null}
            {detail.logTail ? (
              <div className="chat-running-drawer__log-wrap">
                <div className="chat-running-drawer__gutter" aria-hidden="true">
                  {detail.logTail.split("\n").map((_, idx) => (
                    <span key={idx}>{idx + 1}</span>
                  ))}
                </div>
                <pre className="chat-running-drawer__log" data-testid="running-item-log">{detail.logTail}</pre>
              </div>
            ) : (
              <p className="chat-running-drawer__empty">{t.emptyLog}</p>
            )}
          </>
        )}
      </div>
    </aside>
  );
}
