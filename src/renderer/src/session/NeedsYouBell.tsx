// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// The Bot half of the sidebar bell's "等你处理" (Orca's BotNeedsYouSection, BotHoverNeedsYou and
// bot-needs-you-published): Agent permission requests, questions, choices and plans of Bot work, and
// items a Bot flagged, read once from Core for every surface that shows them and kept current. The
// bell's activity view lists them as threads (src/renderer/src/activity); hovering the bell names the
// first few asks.
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { boardCompletionCopy, botItemChannels } from "../../../shared/bot-items";
import type { Language } from "../../../shared/contracts";
import { needsYouSummary, type NeedsYouRow } from "../../../shared/needs-you";
import type { ActivityStatus } from "../activity/activity-threads";
import { overlayRoot } from "../overlay-root";
import "./needs-you.css";

const copy = {
  "zh-CN": {
    heading: (count: number) => `${count} 件事等你处理`,
    moreAsks: (count: number) => `还有 ${count} 件`,
  },
  en: {
    heading: (count: number) => (count === 1 ? "1 thing needs you" : `${count} things need you`),
    moreAsks: (count: number) => `+${count} more`,
  },
} as const;

// ---- The rows Core publishes, read once for every surface ----------------------------------

let rows: readonly NeedsYouRow[] = [];
let subscribers = 0;
let stop: (() => void) | undefined;
const listeners = new Set<() => void>();
const empty: readonly NeedsYouRow[] = [];

const sameNeedsYouRow = (left: NeedsYouRow, right: NeedsYouRow): boolean => {
  if (
    left.key !== right.key || left.kind !== right.kind || left.approval !== right.approval
    || left.title !== right.title || left.detail !== right.detail || left.at !== right.at
    || left.botId !== right.botId || left.botName !== right.botName
    || left.conversationId !== right.conversationId || left.executionId !== right.executionId
    || left.approvalId !== right.approvalId || left.itemUid !== right.itemUid || left.itemNumber !== right.itemNumber
    || left.hostId !== right.hostId || left.sessionId !== right.sessionId
  ) return false;
  const leftCompletion = left.boardCompletion;
  const rightCompletion = right.boardCompletion;
  if (Boolean(leftCompletion) !== Boolean(rightCompletion)) return false;
  if (leftCompletion && rightCompletion && (
    leftCompletion.eventId !== rightCompletion.eventId || leftCompletion.uid !== rightCompletion.uid
    || leftCompletion.taskId !== rightCompletion.taskId || leftCompletion.title !== rightCompletion.title
    || leftCompletion.botId !== rightCompletion.botId || leftCompletion.conversationId !== rightCompletion.conversationId
    || leftCompletion.number !== rightCompletion.number || leftCompletion.at !== rightCompletion.at
    || leftCompletion.source !== rightCompletion.source
  )) return false;
  const leftLines = left.lines;
  const rightLines = right.lines;
  return leftLines === rightLines || (
    Boolean(leftLines) === Boolean(rightLines)
    && (leftLines?.length ?? 0) === (rightLines?.length ?? 0)
    && (leftLines ?? []).every((line, index) => line === rightLines?.[index])
  );
};

const sameNeedsYouRows = (left: readonly NeedsYouRow[], right: readonly NeedsYouRow[]): boolean => (
  left === right || (left.length === right.length && left.every((row, index) => sameNeedsYouRow(row, right[index]!)))
);

function start(): void {
  const bridge = typeof window === "undefined" ? undefined : window.moshi;
  if (!bridge?.invoke) return;
  let active = true;
  let reading = false;
  let again = false;
  const load = (): void => {
    if (reading) { again = true; return; }
    reading = true;
    void (async () => {
      do {
        again = false;
        try {
          const next = await bridge.invoke<NeedsYouRow[]>(botItemChannels.needsYou);
          if (active && Array.isArray(next)) {
            if (!sameNeedsYouRows(rows, next)) {
              rows = next;
              listeners.forEach((listener) => listener());
            }
          }
        } catch {
          // A window without Bot Core shows the sessions alone.
        }
      } while (active && again);
      reading = false;
    })();
  };
  load();
  const off = bridge.onBotChanged?.(load);
  stop = () => { active = false; off?.(); };
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  subscribers += 1;
  if (subscribers === 1) start();
  return () => {
    listeners.delete(listener);
    subscribers -= 1;
    if (subscribers === 0) {
      stop?.();
      stop = undefined;
      rows = empty;
    }
  };
}

/** Everything Bots wait on the user for, kept current while any surface shows it. */
export function useBotNeedsYou(): readonly NeedsYouRow[] {
  return useSyncExternalStore(subscribe, () => rows, () => empty);
}

/**
 * The bell's hover card: how many things wait, the first three named. It follows the pointer over the
 * bell's own element (its parent) and floats outside the sidebar, which would clip it.
 */
export function NeedsYouHoverCard({ entries, language }: {
  entries: ReadonlyArray<Pick<NeedsYouRow, "key" | "kind" | "approval" | "title" | "detail" | "boardCompletion"> & { status?: ActivityStatus }>;
  language: Language;
}): React.JSX.Element | null {
  const t = copy[language];
  const marker = useRef<HTMLSpanElement>(null);
  const [place, setPlace] = useState<{ top: number; left: number }>();
  const count = entries.length;
  useEffect(() => {
    const anchor = marker.current?.parentElement;
    if (!anchor || count === 0) return undefined;
    const show = (): void => {
      const rect = anchor.getBoundingClientRect();
      setPlace({ top: rect.bottom + 6, left: Math.max(8, rect.left - 120) });
    };
    const hide = (): void => setPlace(undefined);
    anchor.addEventListener("mouseenter", show);
    anchor.addEventListener("mouseleave", hide);
    anchor.addEventListener("mousedown", hide);
    return () => {
      anchor.removeEventListener("mouseenter", show);
      anchor.removeEventListener("mouseleave", hide);
      anchor.removeEventListener("mousedown", hide);
    };
  }, [count]);
  if (count === 0) return null;
  const asks = entries.filter((entry) => !entry.status || entry.status === "waiting");
  const completed = entries.filter((entry) => entry.status === "done").length;
  const updates = count - asks.length - completed;
  const zh = language === "zh-CN";
  const summary = [
    needsYouSummary(asks, language),
    completed && (zh ? `${completed} 项已完成` : `${completed} completed`),
    updates && (zh ? `${updates} 条动态` : `${updates} update${updates === 1 ? "" : "s"}`),
  ].filter(Boolean).join(" · ");
  const shown = [...entries.filter((entry) => entry.approval), ...entries.filter((entry) => !entry.approval)].slice(0, 3);
  return (
    <span ref={marker} hidden>
      {place ? createPortal(
        <span className="needs-you-hover" role="tooltip" style={{ top: place.top, left: place.left }}>
          <strong>{asks.length === count ? t.heading(count) : zh ? `收件箱 · ${count} 条动态` : `Inbox · ${count}`}</strong>
          <small>{summary}</small>
          {shown.map((entry) => (
            <span key={entry.key} className="needs-you-hover__row">
              <span className={`needs-you-glyph needs-you-glyph--${entry.status === "done" ? "done" : entry.approval ? "approval" : entry.kind}`} aria-hidden="true">
                {entry.status === "done" ? "✓" : entry.status && entry.status !== "waiting" ? "•" : entry.approval ? "⛨" : entry.kind === "item" ? "▤" : "?"}
              </span>
              <span className="needs-you-hover__title">{entry.title}</span>
              <span className="needs-you-hover__detail">· {entry.boardCompletion ? boardCompletionCopy[language].question(entry.boardCompletion.title) : entry.detail}</span>
            </span>
          ))}
          {count > shown.length ? <small>{t.moreAsks(count - shown.length)}</small> : null}
        </span>,
        overlayRoot(),
      ) : null}
    </span>
  );
}
