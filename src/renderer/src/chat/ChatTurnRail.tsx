import { memo, useId, useLayoutEffect, useRef, useState } from "react";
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

function observeReading(scroller: HTMLDivElement, setActive: (index: number) => void) {
  const byAnchor = new Map<string, number>();
  const anchors: { row: number; index: number }[] = [];
  let rows: ChatTurnRailProps["rowIndexByKey"];
  let lookup: ChatTurnRailProps["findIndexAtOffset"];
  let top: number | undefined;
  let frame: number | undefined;
  const update = () => {
    frame = undefined;
    top = scroller.scrollTop;
    setActive(readingIndex(scroller, byAnchor, anchors, lookup));
  };
  const schedule = () => { frame ??= requestAnimationFrame(update); };
  scroller.addEventListener("scroll", schedule, { passive: true });
  let content = scroller.firstElementChild;
  const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(schedule);
  observer?.observe(scroller);
  if (content) observer?.observe(content);
  return {
    scroller,
    sync(turns: readonly ChatTurnNode[], nextRows: typeof rows, nextLookup: typeof lookup) {
      const replaced = content !== scroller.firstElementChild;
      if (replaced) {
        if (content) observer?.unobserve(content);
        content = scroller.firstElementChild;
        if (content) observer?.observe(content);
      }
      // Maps and offset functions may be republished on every token. Only the
      // positions of user rows determine the lookup table for the rail.
      const changed = turns.length !== byAnchor.size || turns.some(({ anchorRowKey }, index) =>
        byAnchor.get(anchorRowKey) !== index || rows?.get(anchorRowKey) !== nextRows?.get(anchorRowKey));
      rows = nextRows;
      lookup = nextLookup;
      if (changed) {
        byAnchor.clear();
        anchors.length = 0;
        turns.forEach(({ anchorRowKey }, index) => {
          byAnchor.set(anchorRowKey, index);
          const row = rows?.get(anchorRowKey);
          if (row !== undefined) anchors.push({ row, index });
        });
      }
      if (changed || replaced || top !== scroller.scrollTop) {
        if (frame !== undefined) cancelAnimationFrame(frame);
        update();
      }
    },
    disconnect() {
      scroller.removeEventListener("scroll", schedule);
      observer?.disconnect();
      if (frame !== undefined) cancelAnimationFrame(frame);
    },
  };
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
  const selectedIndex = preview === undefined ? -1 : turns.findIndex(turn => turn.key === preview);
  const selected = turns[selectedIndex];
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
  const reading = useRef<ReturnType<typeof observeReading> | undefined>(undefined);
  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    if (scroller !== reading.current?.scroller) {
      reading.current?.disconnect();
      reading.current = scroller ? observeReading(scroller, setActive) : undefined;
    }
    reading.current?.sync(turns, rowIndexByKey, findIndexAtOffset);
  });
  useLayoutEffect(() => () => {
    reading.current?.disconnect();
    reading.current = undefined;
  }, []);

  const current = Math.min(active, turns.length - 1);
  const tabKey = focused && turns.some(turn => turn.key === focused) ? focused : turns[current]!.key;
  const [previewTop, setPreviewTop] = useState(0);
  useLayoutEffect(() => {
    const frame = rail.current;
    const list = track.current;
    if (!frame || !list) return;
    const button = list.querySelector<HTMLElement>('[tabindex="0"]');
    if (button && !focused && selectedIndex < 0 && list.clientHeight) {
      list.scrollTop = button.offsetTop - (list.clientHeight - button.offsetHeight) / 2;
    }
  }, [selectedIndex, focused, tabKey, turns.length]);
  useLayoutEffect(() => {
    const frame = rail.current;
    const list = track.current;
    if (selectedIndex < 0 || !frame || !list) return;
    const position = () => {
      const dot = list.children[selectedIndex];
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
  }, [selectedIndex]);

  // Keep interactions current even when none of the visible dot labels changed.
  const handlers = {
    hoverDot, leavePreview, showPreview,
    focus(key?: string) { setFocused(key); showPreview(key); },
    jump(index: number) { onJumpToTurn(turns[index]!); },
  };
  const actions = useRef(handlers);
  useLayoutEffect(() => { actions.current = handlers; });

  return (
    <nav className="chat-turn-rail" aria-label={zh ? "对话轮次" : "Conversation turns"} ref={rail}>
      <div className="chat-turn-rail__track" ref={track}>
        <TurnDots turns={turns} zh={zh} current={current} tabKey={tabKey}
          selectedIndex={selectedIndex} tooltipId={tooltipId} actions={actions} />
      </div>
      {selected && (
        <div
          className="chat-turn-rail__preview"
          ref={card}
          id={tooltipId}
          role="tooltip"
          style={{ translate: `0 ${previewTop}px`, pointerEvents: "auto", cursor: "pointer" }}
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

interface TurnDotsProps {
  turns: readonly ChatTurnNode[];
  zh: boolean;
  current: number;
  tabKey: string;
  selectedIndex: number;
  tooltipId: string;
  actions: React.RefObject<{
    hoverDot(key: string): void;
    leavePreview(): void;
    showPreview(key?: string): void;
    focus(key?: string): void;
    jump(index: number): void;
  }>;
}

// Streaming assistant summaries belong to the preview. The button strip only
// depends on user labels, the active position and keyboard/preview state.
const TurnDots = memo(function TurnDots({
  turns, zh, current, tabKey, selectedIndex, tooltipId, actions,
}: TurnDotsProps) {
  return turns.map((turn, index) => (
    <button
      key={turn.key}
      type="button"
      aria-label={[`${zh ? "轮次" : "Turn"} ${turn.ordinal}`, turn.timeLabel, turn.userSummary].filter(Boolean).join(" · ")}
      aria-current={index === current ? "location" : undefined}
      aria-describedby={selectedIndex === index ? tooltipId : undefined}
      tabIndex={turn.key === tabKey ? 0 : -1}
      onMouseEnter={() => actions.current.hoverDot(turn.key)}
      onMouseLeave={() => actions.current.leavePreview()}
      onFocus={() => actions.current.focus(turn.key)}
      onBlur={() => actions.current.focus()}
      onClick={() => actions.current.jump(index)}
      onKeyDown={event => {
        const list = event.currentTarget.parentElement!;
        let next: number;
        switch (event.key) {
          case "ArrowUp": next = Math.max(0, index - 1); break;
          case "ArrowDown": next = Math.min(turns.length - 1, index + 1); break;
          case "Home": next = 0; break;
          case "End": next = turns.length - 1; break;
          case "Escape":
            event.preventDefault();
            event.stopPropagation();
            actions.current.showPreview();
            return;
          default: return; // Native buttons activate on Enter and Space.
        }
        event.preventDefault();
        if (next === index) actions.current.showPreview(turn.key);
        else (list.children[next] as HTMLButtonElement).focus();
      }}
    />
  ));
}, (before, after) =>
  before.zh === after.zh && before.current === after.current && before.tabKey === after.tabKey
  && before.selectedIndex === after.selectedIndex && before.tooltipId === after.tooltipId
  && before.actions === after.actions && before.turns.length === after.turns.length
  && before.turns.every((turn, i) => {
    const next = after.turns[i]!;
    return turn === next || (turn.key === next.key && turn.ordinal === next.ordinal
      && turn.timeLabel === next.timeLabel && turn.userSummary === next.userSummary);
  }));
