import { useEffect, useMemo, useRef, useState } from "react";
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
  onJumpToEvent(eventId: string): void;
  onClose(): void;
}

export function ChatFindBar({
  open,
  events,
  language,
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

  const matches = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return [] as string[];
    const ids: string[] = [];
    for (const event of events) {
      const hay = `${event.name ?? ""}\n${event.text}`.toLowerCase();
      if (hay.includes(needle)) ids.push(event.id);
    }
    return ids;
  }, [events, query]);

  useEffect(() => {
    if (!open || matches.length === 0) return;
    const clamped = Math.min(index, matches.length - 1);
    if (clamped !== index) setIndex(clamped);
    onJumpToEvent(matches[clamped]!);
  }, [open, matches, index, onJumpToEvent]);

  if (!open) return null;

  const step = (delta: number): void => {
    if (matches.length === 0) return;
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
