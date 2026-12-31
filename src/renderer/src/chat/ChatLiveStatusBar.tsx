import { useEffect, useState } from "react";
import type { Language } from "../../../shared/contracts";
import type { ChatFeed, ChatRunningItem, ChatRunningSummary, ChatSnapshot } from "./chat-feed";
import { ChatRunningItemsPopover } from "./ChatRunningItemsPopover";

export const STREAM_QUIET_LABEL_MS = 2_500;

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
    parts.push(zh
      ? `${summary.subagentCount} 个子 Agent`
      : `${summary.subagentCount} ${summary.subagentCount === 1 ? "subagent" : "subagents"}`);
  }
  if (summary.backgroundTaskCount > 0) {
    parts.push(zh
      ? `${summary.backgroundTaskCount} 个后台任务`
      : `${summary.backgroundTaskCount} ${summary.backgroundTaskCount === 1 ? "task" : "tasks"}`);
  }
  if (parts.length > 0) {
    return zh ? `${parts.join(" · ")}运行中` : `${parts.join(" · ")} running`;
  }
  return zh
    ? `${summary.totalCount} 项后台记录`
    : `${summary.totalCount} background ${summary.totalCount === 1 ? "item" : "items"}`;
}

/**
 * Antigravity Desktop 1:1 inline stream footer:
 * - Mounted directly inside the latest turn in the message stream (never docked over the composer).
 * - Shows a quiet borderless "正在处理" / "Processing" line after an intermediate reply while working.
 * - Shows borderless muted "1 个后台任务运行中" / "1 task running" text (matching Antigravity's
 *   `idle-status-text`) with the running-items popover anchored directly above it.
 */
export function ChatLiveStatusBar({
  snapshot,
  feed,
  language,
  hasActiveProcessStatusRole,
  hasTrailingActiveProcessRow = false,
  runningPopoverOpen,
  selectedInspectId,
  onToggleRunningPopover,
  onSelectRunningItem,
  onCloseRunningPopover,
}: ChatLiveStatusBarProps): React.JSX.Element | null {
  const zh = language === "zh-CN";
  const status = snapshot?.status ?? "starting";
  const runningSummary = snapshot?.runningSummary;
  const hasRunningItems = Boolean(runningSummary && runningSummary.totalCount > 0);
  const activeRunningCount = (runningSummary?.backgroundTaskCount ?? 0) + (runningSummary?.subagentCount ?? 0);
  const backgroundWorking = status === "idle" && activeRunningCount > 0;
  const liveWorking = status === "working" || backgroundWorking;

  const lastEvent = snapshot?.events.at(-1);
  const isTrailingAssistantStreaming = status === "working"
    && lastEvent?.kind === "assistant"
    && lastEvent.text.trim().length > 0;
  const lastAssistantId = isTrailingAssistantStreaming ? lastEvent.id : "";
  const lastAssistantText = isTrailingAssistantStreaming ? lastEvent.text : "";
  const turnId = snapshot?.activeTurn?.id ?? "";

  // Isolated presentation-only quiet timer: switches "Replying" -> "Processing" after 2.5s of no
  // text change on the same (feed, activeTurn, assistantEvent), without ever mutating status.
  const [streamQuiet, setStreamQuiet] = useState(false);
  useEffect(() => {
    setStreamQuiet(false);
    if (!isTrailingAssistantStreaming) return;
    const timer = setTimeout(() => {
      setStreamQuiet(true);
    }, STREAM_QUIET_LABEL_MS);
    return () => clearTimeout(timer);
  }, [feed, turnId, lastAssistantId, lastAssistantText, isTrailingAssistantStreaming]);

  const showProcessingText = status === "working" && !hasTrailingActiveProcessRow;
  if (!showProcessingText && !hasRunningItems) return null;

  const processingText = showProcessingText
    ? (isTrailingAssistantStreaming && !streamQuiet
        ? (zh ? "正在回复" : "Replying")
        : (zh ? "正在处理" : "Processing"))
    : "";

  const runningText = hasRunningItems && runningSummary
    ? formatRunningSummaryText(runningSummary, language)
    : "";

  const useStatusRole = liveWorking && !hasActiveProcessStatusRole;

  return (
    <div
      className={`chat-inline-status${liveWorking ? " chat-inline-status--working" : ""}${backgroundWorking ? " chat-inline-status--background-working" : ""}`}
      data-testid="chat-live-status"
      data-background-working={backgroundWorking ? "true" : undefined}
      role={useStatusRole ? "status" : undefined}
      aria-live={useStatusRole ? undefined : "polite"}
    >
      {processingText ? (
        <div className="chat-inline-status__processing">
          <span>{processingText}</span>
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
