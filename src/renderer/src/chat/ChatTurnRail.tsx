import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Language } from "../../../shared/contracts";
import type { ChatTurnNode } from "./chat-turns";
import "./chat-turn-rail.css";

const PREVIEW_OPEN_MS = 75;
const PREVIEW_CLOSE_MS = 200;

export interface ChatTurnRailProps {
  turns: readonly ChatTurnNode[];
  language: Language;
  scrollerRef: React.RefObject<HTMLDivElement | null>;
  rowIndexByKey?: ReadonlyMap<string, number>;
  findIndexAtOffset?: (offsetPx: number) => number;
  onJumpToTurn(turn: ChatTurnNode): void;
}

function readingIndex(
  scroller: HTMLDivElement,
  byAnchor: ReadonlyMap<string, number>,
  anchors: readonly { row: number; index: number }[],
  findIndexAtOffset?: (offsetPx: number) => number,
) {
  const { scrollTop, scrollHeight, clientHeight } = scroller;
  const maxScrollTop = scrollHeight - clientHeight;
  if (maxScrollTop <= 1 || scrollTop >= maxScrollTop - 1) return byAnchor.size - 1;

  const top = scroller.getBoundingClientRect().top;
  const probe = Math.min(64, Math.max(16, clientHeight * 0.14));
  // Mounted positions include the header, padding and variable-height short rows.
  let mounted: number | undefined;
  for (const node of scroller.querySelectorAll<HTMLElement>("[data-row]")) {
    const rect = node.getBoundingClientRect();
    if (!rect.height && !node.offsetHeight) continue;
    const index = byAnchor.get(node.dataset.row!);
    if (rect.top > top + probe) {
      if (mounted !== undefined) return mounted;
      if (index !== undefined) return Math.max(0, index - 1);
      break;
    }
    if (index !== undefined) mounted = index;
    if (mounted !== undefined && rect.bottom > top + probe) return mounted;
  }
  if (mounted !== undefined) return mounted;
  if (!findIndexAtOffset || !anchors.length) return 0;

  const origin = scroller.querySelector(".chat-view__virtual-spacer, [data-row]");
  const originY = origin ? origin.getBoundingClientRect().top - top + scrollTop : 0;
  const row = findIndexAtOffset(scrollTop + probe - originY);
  let lo = 0;
  let hi = anchors.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (anchors[mid]!.row <= row) lo = mid + 1;
    else hi = mid;
  }
  return anchors[lo - 1]?.index ?? Math.max(0, anchors[0]!.index - 1);
}

export function ChatTurnRail(props: ChatTurnRailProps) {
  return props.turns.length < 2 ? null : <TurnNavigation {...props} />;
}

function TurnNavigation({ turns, language, scrollerRef, rowIndexByKey, findIndexAtOffset, onJumpToTurn }: ChatTurnRailProps) {
  const rail = useRef<HTMLElement>(null);
  const track = useRef<HTMLDivElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const tooltipId = useId();
  const [active, setActive] = useState(0);
  const [focused, setFocused] = useState<string>();
  const [preview, setPreview] = useState<string>();
  const selected = turns.find(turn => turn.key === preview);
  const previewTimer = useRef<number | undefined>(undefined);
  function cancelPreviewTimer() {
    window.clearTimeout(previewTimer.current);
    previewTimer.current = undefined;
  }
  useLayoutEffect(() => cancelPreviewTimer, []);

  function showPreview(key?: string) {
    cancelPreviewTimer();
    setPreview(key);
  }

  function hoverDot(key: string) {
    if (selected) {
      showPreview(key);
      return;
    }
    cancelPreviewTimer();
    previewTimer.current = window.setTimeout(() => showPreview(key), PREVIEW_OPEN_MS);
  }

  function leavePreview() {
    cancelPreviewTimer();
    if (selected) previewTimer.current = window.setTimeout(() => showPreview(), PREVIEW_CLOSE_MS);
  }

  const zh = language === "zh-CN";
  const { byAnchor, anchors } = useMemo(() => {
    const byAnchor = new Map<string, number>();
    const anchors: { row: number; index: number }[] = [];
    turns.forEach((turn, index) => {
      byAnchor.set(turn.anchorRowKey, index);
      const row = rowIndexByKey?.get(turn.anchorRowKey);
      if (row !== undefined) anchors.push({ row, index });
    });
    return { byAnchor, anchors };
  }, [turns, rowIndexByKey]);

  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    let frame: number | undefined;
    const update = () => {
      frame = undefined;
      setActive(readingIndex(scroller, byAnchor, anchors, findIndexAtOffset));
    };
    const schedule = () => { frame ??= requestAnimationFrame(update); };
    update();
    scroller.addEventListener("scroll", schedule, { passive: true });
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(schedule);
    observer?.observe(scroller);
    if (scroller.firstElementChild) observer?.observe(scroller.firstElementChild);
    return () => {
      scroller.removeEventListener("scroll", schedule);
      observer?.disconnect();
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
  }, [scrollerRef, byAnchor, anchors, findIndexAtOffset]);

  const current = Math.min(active, turns.length - 1);
  const tabKey = focused && turns.some(turn => turn.key === focused) ? focused : turns[current]!.key;
  const [previewTop, setPreviewTop] = useState(0);
  useLayoutEffect(() => {
    const frame = rail.current;
    const list = track.current;
    if (!frame || !list) return;
    const button = list.querySelector<HTMLElement>('[tabindex="0"]');
    if (button && !focused && !selected && list.clientHeight) {
      list.scrollTop = button.offsetTop - (list.clientHeight - button.offsetHeight) / 2;
    }
    if (!selected) return;
    const position = () => {
      const dot = list.children[turns.indexOf(selected)];
      if (!dot) return;
      // The card hangs from the whole rail. The dots are usually shorter and float in its middle.
      const bounds = frame.getBoundingClientRect();
      const rect = dot.getBoundingClientRect();
      const height = card.current?.offsetHeight ?? 0;
      const top = rect.top + rect.height / 2 - bounds.top - height / 2;
      setPreviewTop(Math.round(Math.max(0, Math.min(top, bounds.height - height))));
    };
    position();
    list.addEventListener("scroll", position);
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(position);
    observer?.observe(frame);
    if (card.current) observer?.observe(card.current);
    window.addEventListener("resize", position);
    return () => {
      list.removeEventListener("scroll", position);
      observer?.disconnect();
      window.removeEventListener("resize", position);
    };
  }, [selected, focused, tabKey, turns]);

  return (
    <nav className="chat-turn-rail" aria-label={zh ? "对话轮次" : "Conversation turns"} ref={rail}>
      <div className="chat-turn-rail__track" ref={track}>
        {turns.map((turn, index) => (
          <button
            key={turn.key}
            type="button"
            aria-label={[`${zh ? "轮次" : "Turn"} ${turn.ordinal}`, turn.timeLabel, turn.userSummary].filter(Boolean).join(" · ")}
            aria-current={index === current ? "location" : undefined}
            aria-describedby={selected === turn ? tooltipId : undefined}
            tabIndex={turn.key === tabKey ? 0 : -1}
            onMouseEnter={() => hoverDot(turn.key)}
            onMouseLeave={leavePreview}
            onFocus={() => { setFocused(turn.key); showPreview(turn.key); }}
            onBlur={() => { setFocused(undefined); showPreview(); }}
            onClick={() => onJumpToTurn(turn)}
            onKeyDown={event => {
              const list = track.current!;
              let next: number;
              switch (event.key) {
                case "ArrowUp": next = Math.max(0, index - 1); break;
                case "ArrowDown": next = Math.min(turns.length - 1, index + 1); break;
                case "Home": next = 0; break;
                case "End": next = turns.length - 1; break;
                case "Escape":
                  event.preventDefault();
                  event.stopPropagation();
                  showPreview();
                  return;
                default: return; // Native buttons activate on Enter and Space.
              }
              event.preventDefault();
              if (next === index) showPreview(turn.key);
              else (list.children[next] as HTMLButtonElement).focus();
            }}
          />
        ))}
      </div>
      {selected && (
        <div
          className="chat-turn-rail__preview"
          ref={card}
          id={tooltipId}
          role="tooltip"
          style={{ top: previewTop, pointerEvents: "auto", cursor: "pointer" }}
          onMouseEnter={cancelPreviewTimer}
          onMouseLeave={leavePreview}
          onMouseDown={event => event.preventDefault()}
          onClick={() => {
            showPreview();
            onJumpToTurn(selected);
          }}
        >
          <strong>{selected.userSummary}</strong>
          {selected.assistantSummary && <p>{selected.assistantSummary}</p>}
          <footer>
            <span>{selected.ordinal}/{turns.length}</span>
            <span>{selected.timeLabel}</span>
          </footer>
        </div>
      )}
    </nav>
  );
}
