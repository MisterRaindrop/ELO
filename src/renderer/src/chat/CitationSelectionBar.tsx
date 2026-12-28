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
  /** Opens a side ask / floating chat prefilled with the selected quote. */
  onSideAsk?(citation: ChatCitation): void;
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
    sideAsk: "侧边提问",
    user: "你",
    assistant: "助手",
  },
  en: {
    toolbar: "Cite selected text",
    cite: "Cite",
    sideAsk: "Ask on side",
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
  onSideAsk,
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
    const margin = onSideAsk ? 108 : 56;
    const left = Math.max(margin, Math.min(viewportWidth - margin, rawLeft));
    const minTop = containerRect && containerRect.top > 0 ? containerRect.top + 8 : 8;
    const aboveTop = anchorRect ? anchorRect.top - 40 : minTop;
    const top = aboveTop >= minTop ? aboveTop : (anchorRect ? anchorRect.bottom + 8 : minTop);

    setCandidate({ messageId, role, rawText, sourceLabel, top, left });
  }, [containerRef, assistantLabel, onSideAsk, t.assistant, t.user]);

  const emitCitation = useCallback((action: (citation: ChatCitation) => void): void => {
    if (!candidate) return;
    const citation = createChatCitation({
      messageId: candidate.messageId,
      role: candidate.role,
      rawText: candidate.rawText,
      sourceLabel: candidate.sourceLabel,
    });
    if (citation) action(citation);
    window.getSelection?.()?.removeAllRanges();
    setCandidate(null);
  }, [candidate]);

  useEffect(() => {
    const container = containerRef.current;
    const handleSelectionChange = (): void => {
      readSelection();
    };
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        setCandidate(null);
        return;
      }
      if (!candidate || event.repeat || event.isComposing) return;
      if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey) {
        const key = event.key.toLowerCase();
        if (key === "l" || event.code === "KeyL") {
          event.preventDefault();
          event.stopPropagation();
          emitCitation(onCite);
        } else if (onSideAsk && (key === "e" || event.code === "KeyE")) {
          event.preventDefault();
          event.stopPropagation();
          emitCitation(onSideAsk);
        }
      }
    };
    const handleScroll = (): void => {
      setCandidate(null);
    };

    document.addEventListener("selectionchange", handleSelectionChange);
    document.addEventListener("keydown", handleKeyDown, true);
    container?.addEventListener("mouseup", handleSelectionChange);
    container?.addEventListener("keyup", handleSelectionChange);
    container?.addEventListener("scroll", handleScroll, { passive: true });

    return () => {
      document.removeEventListener("selectionchange", handleSelectionChange);
      document.removeEventListener("keydown", handleKeyDown, true);
      container?.removeEventListener("mouseup", handleSelectionChange);
      container?.removeEventListener("keyup", handleSelectionChange);
      container?.removeEventListener("scroll", handleScroll);
    };
  }, [candidate, containerRef, emitCitation, onCite, onSideAsk, readSelection]);

  if (!candidate) return null;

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
        onClick={() => emitCitation(onCite)}
      >
        <span>{t.cite}</span>
        <kbd className="chat-citation-selection-bar__kbd" aria-hidden="true">⌘L</kbd>
      </button>
      {onSideAsk ? (
        <>
          <span className="chat-citation-selection-bar__divider" aria-hidden="true" />
          <button
            type="button"
            className="chat-citation-selection-bar__btn"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => emitCitation(onSideAsk)}
          >
            <span>{t.sideAsk}</span>
            <kbd className="chat-citation-selection-bar__kbd" aria-hidden="true">⌘E</kbd>
          </button>
        </>
      ) : null}
    </div>
  );
}
