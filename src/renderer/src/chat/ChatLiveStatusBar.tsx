import { useEffect, useMemo, useState } from "react";
import type { Language } from "../../../shared/contracts";
import type { ChatFeed, ChatRunningItem, ChatRunningSummary, ChatSnapshot } from "./chat-feed";
import { type ChatViewInput, deriveChatViewInputFromFeed, view } from "./chat-state-view";
import { ChatRunningItemsPopover } from "./ChatRunningItemsPopover";

export const STREAM_QUIET_LABEL_MS = 1_000;
const QUIET_ELAPSED_START_MS = 31_000;

export interface ChatLiveStatusBarProps {
  snapshot: ChatSnapshot | undefined;
  feed: ChatFeed;
  language: Language;
  visible: boolean;
  /** True when an active placeholder ProcessRow already owns `role="status"` in the DOM. */
  hasActiveProcessStatusRole: boolean;
  /**
   * True when the trailing row of the transcript is already a live running ProcessRow
   * (e.g. "正在思考 11s >"). Suppresses the duplicate inline "正在处理" line.
   */
  hasTrailingActiveProcessRow?: boolean;
  /** Stopping state from the view controller so `view()` projects "正在停止" / "Stopping" immediately. */
  stopping?: boolean | { ms: number };
  runningPopoverOpen: boolean;
  selectedInspectId?: string;
  onToggleRunningPopover(): void;
  onSelectRunningItem?(item: ChatRunningItem): void;
  onCloseRunningPopover?(): void;
}

function formatRunningSummaryText(summary: ChatRunningSummary, language: Language): string {
  const zh = language === "zh-CN";
  const parts: string[] = [];
  if (summary.subagentCount > 0) {
    parts.push(
      zh
        ? `${summary.subagentCount} 个子 Agent`
        : `${summary.subagentCount} ${summary.subagentCount === 1 ? "subagent" : "subagents"}`,
    );
  }
  if (summary.backgroundTaskCount > 0) {
    parts.push(
      zh
        ? `${summary.backgroundTaskCount} 个后台任务`
        : `${summary.backgroundTaskCount} ${summary.backgroundTaskCount === 1 ? "task" : "tasks"}`,
    );
  }
  if (parts.length > 0) {
    return zh ? `${parts.join(" · ")}运行中` : `${parts.join(" · ")} running`;
  }
  return zh
    ? `${summary.totalCount} 项后台记录`
    : `${summary.totalCount} background ${summary.totalCount === 1 ? "item" : "items"}`;
}

/**
 * Antigravity Desktop 1:1 inline stream footer driven by `chat-state-view`'s `view()` (A1–A3):
 * - Mounted directly inside the latest turn in the message stream (never docked over the composer).
 * - Shows a single live tail status line (`data-chat="tail"`) only when nothing else is visibly moving
 *   for >= 1s (adding `· N 秒` after 30s), or a static waiting prompt (`等你批准` / `等你回答`) with
 *   `data-live="false"` while awaiting user input.
 * - Shows borderless muted background-task summary text with the running-items popover anchored above it.
 */
export function ChatLiveStatusBar({
  snapshot,
  feed,
  language,
  visible,
  hasActiveProcessStatusRole,
  hasTrailingActiveProcessRow = false,
  stopping,
  runningPopoverOpen,
  selectedInspectId,
  onToggleRunningPopover,
  onSelectRunningItem,
  onCloseRunningPopover,
}: ChatLiveStatusBarProps): React.JSX.Element | null {
  const status = snapshot?.status ?? "starting";
  const runningSummary = snapshot?.runningSummary;
  const hasRunningItems = Boolean(runningSummary && runningSummary.totalCount > 0);
  const activeRunningCount = (runningSummary?.backgroundTaskCount ?? 0) + (runningSummary?.subagentCount ?? 0);
  const backgroundWorking = status === "idle" && activeRunningCount > 0;
  const liveWorking = status === "working" || backgroundWorking;

  const events = snapshot?.events;
  const lastEvent = events?.at(-1);
  const isTrailingAssistantStreaming =
    status === "working" &&
    lastEvent?.kind === "assistant" &&
    lastEvent.endedAt == null &&
    lastEvent.text.trim().length > 0;
  const lastEventId = lastEvent?.id ?? "";
  const lastEventKind = lastEvent?.kind ?? "";
  const lastEventText = lastEvent?.text ?? "";
  const eventsLength = events?.length ?? 0;
  const turnId = snapshot?.activeTurn?.id ?? "";
  const trackingQuiet =
    visible && status === "working" && !hasTrailingActiveProcessRow && !snapshot?.prompt && !stopping;

  // Presentation-only quiet timer (A3): stays silent for the first 1s of streaming/pause,
  // then shows "正在处理" / "Working", and after 30s ticks every second with elapsed duration.
  const [quietMs, setQuietMs] = useState(0);
  useEffect(() => {
    setQuietMs(0);
    if (!trackingQuiet) return;
    const startedAt = Date.now();
    let elapsedInterval: ReturnType<typeof setInterval> | undefined;
    const quietTimer = setTimeout(() => {
      setQuietMs(Math.max(STREAM_QUIET_LABEL_MS, Date.now() - startedAt));
    }, STREAM_QUIET_LABEL_MS);
    const elapsedTimer = setTimeout(() => {
      setQuietMs(Math.max(QUIET_ELAPSED_START_MS, Date.now() - startedAt));
      elapsedInterval = setInterval(() => {
        setQuietMs(Math.max(QUIET_ELAPSED_START_MS, Date.now() - startedAt));
      }, 1_000);
    }, QUIET_ELAPSED_START_MS);
    return () => {
      clearTimeout(quietTimer);
      clearTimeout(elapsedTimer);
      if (elapsedInterval !== undefined) clearInterval(elapsedInterval);
    };
  }, [feed, turnId, lastEventId, lastEventKind, lastEventText, eventsLength, trackingQuiet]);

  const tailLine = useMemo(() => {
    if (!snapshot) return null;
    if (status === "waiting" && !snapshot.prompt) return null;
    const baseInput = deriveChatViewInputFromFeed({
      snapshot,
      language,
      quietMs,
      stopping,
    });
    const viewInput: ChatViewInput = {
      ...baseInput,
      // A2/A3: A trailing live ProcessRow already owns the single animated indicator on screen;
      // conversely, an earlier ProcessRow closed by a trailing assistant reply is no longer animating.
      step: hasTrailingActiveProcessRow || (Boolean(baseInput.step) && !isTrailingAssistantStreaming),
      thinking: hasTrailingActiveProcessRow
        ? baseInput.thinking
        : Boolean(baseInput.thinking) && !isTrailingAssistantStreaming,
    };
    return view(viewInput, language).tail;
  }, [snapshot, status, language, quietMs, stopping, hasTrailingActiveProcessRow, isTrailingAssistantStreaming]);

  if (!tailLine && !hasRunningItems) return null;

  const runningText = hasRunningItems && runningSummary ? formatRunningSummaryText(runningSummary, language) : "";

  const useStatusRole = liveWorking && !hasActiveProcessStatusRole;

  return (
    <div
      className={`chat-inline-status${liveWorking ? " chat-inline-status--working" : ""}${backgroundWorking ? " chat-inline-status--background-working" : ""}`}
      data-testid="chat-live-status"
      data-background-working={backgroundWorking ? "true" : undefined}
      role={useStatusRole ? "status" : undefined}
      aria-live={useStatusRole ? undefined : "polite"}
    >
      {tailLine ? (
        <div
          className={tailLine.live ? "chat-inline-status__processing" : "chat-inline-status__waiting"}
          data-chat="tail"
          data-live={String(tailLine.live)}
        >
          {tailLine.text}
        </div>
      ) : null}

      {runningText && runningSummary ? (
        <div className="chat-inline-status__running-anchor">
          {onSelectRunningItem && onCloseRunningPopover ? (
            <ChatRunningItemsPopover
              open={runningPopoverOpen}
              feed={feed}
              summary={runningSummary}
              language={language}
              selectedInspectId={selectedInspectId}
              inline
              onSelectItem={onSelectRunningItem}
              onClose={onCloseRunningPopover}
            />
          ) : null}
          <button
            type="button"
            className={`chat-inline-status__running-trigger${activeRunningCount > 0 ? " chat-inline-status__running-trigger--active" : ""}${runningPopoverOpen ? " chat-inline-status__running-trigger--open" : ""}`}
            data-testid="running-items-trigger"
            aria-expanded={runningPopoverOpen}
            onClick={onToggleRunningPopover}
          >
            <span>{runningText}</span>
          </button>
        </div>
      ) : null}
    </div>
  );
}
