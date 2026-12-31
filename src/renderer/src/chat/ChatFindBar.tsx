import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import type { Language } from "../../../shared/contracts";
import type { ChatEvent } from "./chat-feed";

const COPY = {
  "zh-CN": {
    placeholder: "在对话中查找…",
    prev: "上一处",
    next: "下一处",
    close: "关闭查找",
    noMatch: "无匹配",
  },
  en: {
    placeholder: "Find in chat…",
    prev: "Previous match",
    next: "Next match",
    close: "Close find",
    noMatch: "No matches",
  },
} as const;

export interface ChatFindBarProps {
  open: boolean;
  events: readonly ChatEvent[];
  language: Language;
  /** Optional map/set of event IDs present in rendered rows so presentation-hidden meta-tools are skipped cleanly. */
  navigableEventIds?: ReadonlyMap<string, string> | ReadonlySet<string>;
  onJumpToEvent(eventId: string): void;
  onClose(): void;
}

export function ChatFindBar({
  open,
  events,
  language,
  navigableEventIds,
  onJumpToEvent,
  onClose,
}: ChatFindBarProps): React.JSX.Element | null {
  const t = COPY[language];
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) {
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [open]);

  const needle = open ? query.trim().toLowerCase() : "";
  // The feeds replace changed events. Keep only one bit per unchanged event for this search.
  const hits = useMemo(() => new WeakMap<ChatEvent, boolean>(), [needle]);
  const matches = useMemo(() => {
    const ids: string[] = [];
    if (!needle) return ids;
    for (const event of events) {
      if (navigableEventIds && !navigableEventIds.has(event.id)) continue;
      let hit = hits.get(event);
      if (hit === undefined) {
        hit = `${event.name ?? ""}\n${event.text}`.toLowerCase().includes(needle);
        hits.set(event, hit);
      }
      if (hit) ids.push(event.id);
    }
    return ids;
  }, [events, needle, hits, navigableEventIds]);

  const clamped = Math.min(index, Math.max(0, matches.length - 1));
  const current = matches[clamped];
  const jump = useEffectEvent(onJumpToEvent);
  useEffect(() => {
    if (open && clamped !== index) setIndex(clamped);
  }, [open, clamped, index]);
  useEffect(() => {
    if (current !== undefined) jump(current);
  }, [current, needle]);

  if (!open) return null;

  const step = (delta: number): void => {
    if (matches.length === 0) return;
    if (matches.length === 1) return onJumpToEvent(matches[0]!);
    setIndex((current) => (current + delta + matches.length) % matches.length);
  };

  return (
    <div className="chat-find-bar" role="search" aria-label={t.placeholder}>
      <input
        ref={inputRef}
        type="search"
        className="chat-find-bar__input"
        value={query}
        placeholder={t.placeholder}
        aria-label={t.placeholder}
        onChange={(event) => {
          setQuery(event.target.value);
          setIndex(0);
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            onClose();
          } else if (event.key === "Enter") {
            event.preventDefault();
            step(event.shiftKey ? -1 : 1);
          }
        }}
      />
      <span className="chat-find-bar__count">
        {query.trim()
          ? matches.length > 0
            ? `${Math.min(index + 1, matches.length)} / ${matches.length}`
            : t.noMatch
          : ""}
      </span>
      <button type="button" className="chat-find-bar__btn" aria-label={t.prev} title={t.prev} disabled={matches.length === 0} onClick={() => step(-1)}>
        ↑
      </button>
      <button type="button" className="chat-find-bar__btn" aria-label={t.next} title={t.next} disabled={matches.length === 0} onClick={() => step(1)}>
        ↓
      </button>
      <button type="button" className="chat-find-bar__btn" aria-label={t.close} title={t.close} onClick={onClose}>
        ×
      </button>
    </div>
  );
}
