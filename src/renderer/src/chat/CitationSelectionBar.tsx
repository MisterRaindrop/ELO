import { useCallback, useEffect, useState, type RefObject } from "react";
import type { Language } from "../../../shared/contracts";
import { createChatCitation, normalizeCitationQuote, type ChatCitation } from "./message-citation";

export interface CitationSelectionBarProps {
  /** Scroll container holding the rendered chat rows. */
  containerRef: RefObject<HTMLElement | null>;
  language: Language;
  /** Label shown for assistant citations (e.g. active agent name). */
  assistantLabel?: string;
  onCite(citation: ChatCitation): void;
}

interface SelectionCandidate {
  messageId: string;
  role: ChatCitation["role"];
  rawText: string;
  sourceLabel: string;
  top: number;
  left: number;
}

const copy = {
  "zh-CN": {
    toolbar: "引用选中内容",
    cite: "引用",
    user: "你",
    assistant: "助手",
  },
  en: {
    toolbar: "Cite selected text",
    cite: "Cite",
    user: "You",
    assistant: "Assistant",
  },
} as const;

function elementFromNode(node: Node | null): HTMLElement | null {
  if (!node) return null;
  return node.nodeType === Node.ELEMENT_NODE ? (node as HTMLElement) : node.parentElement;
}

function isIgnoredSelectionTarget(element: HTMLElement | null): boolean {
  if (!element) return true;
  return Boolean(
    element.closest(
      ".chat-row-actions-wrap, .chat-rewind-panel, .chat-citation-selection-bar, textarea, input, button",
    ),
  );
}

export function CitationSelectionBar({
  containerRef,
  language,
  assistantLabel,
  onCite,
}: CitationSelectionBarProps): React.JSX.Element | null {
  const t = copy[language] ?? copy["zh-CN"];
  const [candidate, setCandidate] = useState<SelectionCandidate | null>(null);

  const readSelection = useCallback((): void => {
    const container = containerRef.current;
    if (!container) {
      setCandidate(null);
      return;
    }

    const selection = window.getSelection?.();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
      setCandidate(null);
      return;
    }

    const rawText = selection.toString();
    if (!normalizeCitationQuote(rawText)) {
      setCandidate(null);
      return;
    }

    const range = selection.getRangeAt(0);
    const startEl = elementFromNode(range.startContainer);
    const endEl = elementFromNode(range.endContainer);

    if (!startEl || !endEl || !container.contains(startEl) || !container.contains(endEl)) {
      setCandidate(null);
      return;
    }

    if (isIgnoredSelectionTarget(startEl) || isIgnoredSelectionTarget(endEl)) {
      setCandidate(null);
      return;
    }

    const startRow = startEl.closest<HTMLElement>(".chat-row--assistant, .chat-row--user");
    const endRow = endEl.closest<HTMLElement>(".chat-row--assistant, .chat-row--user");
    if (!startRow || !endRow || startRow !== endRow || !container.contains(startRow)) {
      setCandidate(null);
      return;
    }

    const messageId = startRow.dataset.row;
    if (!messageId) {
      setCandidate(null);
      return;
    }

    const role: ChatCitation["role"] = startRow.classList.contains("chat-row--user") ? "user" : "assistant";
    const sourceLabel = role === "user" ? t.user : assistantLabel?.trim() || t.assistant;

    const rect = range.getBoundingClientRect?.();
    const containerRect = container.getBoundingClientRect?.();
    const hasRect = Boolean(rect && (rect.width > 0 || rect.height > 0 || rect.top !== 0 || rect.left !== 0));
    const fallbackRect = startRow.getBoundingClientRect?.();
    const anchorRect = hasRect ? rect : fallbackRect;

    const viewportWidth = typeof window !== "undefined" && window.innerWidth ? window.innerWidth : 800;
    const rawLeft = anchorRect ? anchorRect.left + anchorRect.width / 2 : 120;
    const left = Math.max(48, Math.min(viewportWidth - 48, rawLeft));
    const minTop = containerRect && containerRect.top > 0 ? containerRect.top + 8 : 8;
    const aboveTop = anchorRect ? anchorRect.top - 36 : minTop;
    const top = aboveTop >= minTop ? aboveTop : (anchorRect ? anchorRect.bottom + 6 : minTop);

    setCandidate({ messageId, role, rawText, sourceLabel, top, left });
  }, [containerRef, assistantLabel, t.assistant, t.user]);

  useEffect(() => {
    const container = containerRef.current;
    const handleSelectionChange = (): void => {
      readSelection();
    };
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") setCandidate(null);
    };
    const handleScroll = (): void => {
      setCandidate(null);
    };

    document.addEventListener("selectionchange", handleSelectionChange);
    document.addEventListener("keydown", handleKeyDown);
    container?.addEventListener("mouseup", handleSelectionChange);
    container?.addEventListener("keyup", handleSelectionChange);
    container?.addEventListener("scroll", handleScroll, { passive: true });

    return () => {
      document.removeEventListener("selectionchange", handleSelectionChange);
      document.removeEventListener("keydown", handleKeyDown);
      container?.removeEventListener("mouseup", handleSelectionChange);
      container?.removeEventListener("keyup", handleSelectionChange);
      container?.removeEventListener("scroll", handleScroll);
    };
  }, [containerRef, readSelection]);

  if (!candidate) return null;

  const handleCite = (): void => {
    const citation = createChatCitation({
      messageId: candidate.messageId,
      role: candidate.role,
      rawText: candidate.rawText,
      sourceLabel: candidate.sourceLabel,
    });
    if (citation) onCite(citation);
    window.getSelection?.()?.removeAllRanges();
    setCandidate(null);
  };

  return (
    <div
      className="chat-citation-selection-bar"
      role="toolbar"
      aria-label={t.toolbar}
      style={{ top: `${Math.round(candidate.top)}px`, left: `${Math.round(candidate.left)}px` }}
    >
      <button
        type="button"
        className="chat-citation-selection-bar__btn"
        onMouseDown={(event) => event.preventDefault()}
        onClick={handleCite}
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
          <path d="M3 21c3 0 7-1 7-8V5c0-1.25-.756-2.017-2-2H4c-1.25 0-2 .75-2 1.972V11c0 1.25.75 2 2 2 1 0 1 0 1 1v1c0 1-1 2-2 2s-1 .008-1 1.031V20c0 1 0 1 1 1Z" />
          <path d="M15 21c3 0 7-1 7-8V5c0-1.25-.757-2.017-2-2h-4c-1.25 0-2 .75-2 1.972V11c0 1.25.75 2 2 2h.75c0 2.25.25 4-2.75 4v3c0 1 0 1 1 1Z" />
        </svg>
        <span>{t.cite}</span>
      </button>
    </div>
  );
}
