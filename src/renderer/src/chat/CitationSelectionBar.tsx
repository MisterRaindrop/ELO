import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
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

function isNonEmptyRect(rect: DOMRect | undefined): rect is DOMRect {
  return Boolean(rect && (rect.width > 0 || rect.height > 0 || rect.top !== 0 || rect.left !== 0));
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
  const candidateRef = useRef<SelectionCandidate | null>(null);
  candidateRef.current = candidate;

  const draggingRef = useRef(false);
  const readFrameRef = useRef<number | undefined>(undefined);
  const onCiteRef = useRef(onCite);
  onCiteRef.current = onCite;
  const onSideAskRef = useRef(onSideAsk);
  onSideAskRef.current = onSideAsk;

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

    // Anchor to the first visual line of the selection rather than the full multi-line bounding box.
    const firstClientRect = range.getClientRects?.()?.[0];
    const boundingRect = range.getBoundingClientRect?.();
    const containerRect = container.getBoundingClientRect?.();
    const fallbackRect = startRow.getBoundingClientRect?.();
    const anchorRect = isNonEmptyRect(firstClientRect)
      ? firstClientRect
      : isNonEmptyRect(boundingRect)
        ? boundingRect
        : fallbackRect;

    if (
      anchorRect
      && containerRect
      && containerRect.height > 0
      && (anchorRect.bottom < containerRect.top || anchorRect.top > containerRect.bottom)
    ) {
      setCandidate(null);
      return;
    }

    const viewportWidth = typeof window !== "undefined" && window.innerWidth ? window.innerWidth : 800;
    const rawLeft = anchorRect ? anchorRect.left + anchorRect.width / 2 : 120;
    const margin = onSideAskRef.current ? 108 : 56;
    const left = Math.max(margin, Math.min(viewportWidth - margin, rawLeft));
    const minTop = containerRect && containerRect.top > 0 ? containerRect.top + 8 : 8;
    const aboveTop = anchorRect ? anchorRect.top - 40 : minTop;
    const top = aboveTop >= minTop ? aboveTop : (anchorRect ? anchorRect.bottom + 8 : minTop);

    setCandidate({ messageId, role, rawText, sourceLabel, top, left });
  }, [containerRef, assistantLabel, t.assistant, t.user]);

  const readSelectionRef = useRef(readSelection);
  readSelectionRef.current = readSelection;

  const emitCitation = useCallback((action: (citation: ChatCitation) => void): void => {
    const active = candidateRef.current;
    if (!active) return;
    const citation = createChatCitation({
      messageId: active.messageId,
      role: active.role,
      rawText: active.rawText,
      sourceLabel: active.sourceLabel,
    });
    if (citation) action(citation);
    window.getSelection?.()?.removeAllRanges();
    setCandidate(null);
  }, []);

  useEffect(() => {
    const container = containerRef.current;
    const cancelScheduledRead = (): void => {
      if (readFrameRef.current !== undefined) {
        window.cancelAnimationFrame?.(readFrameRef.current);
        readFrameRef.current = undefined;
      }
    };
    const scheduleRead = (): void => {
      cancelScheduledRead();
      if (typeof window.requestAnimationFrame === "function") {
        readFrameRef.current = window.requestAnimationFrame(() => {
          readFrameRef.current = undefined;
          if (!draggingRef.current) readSelectionRef.current();
        });
      } else if (!draggingRef.current) {
        readSelectionRef.current();
      }
    };
    const handlePointerDown = (event: PointerEvent): void => {
      if (event.button !== undefined && event.button !== 0) return;
      const target = elementFromNode(event.target as Node | null);
      if (target?.closest(".chat-citation-selection-bar")) return;
      draggingRef.current = true;
      cancelScheduledRead();
      if (candidateRef.current) setCandidate(null);
    };
    const handlePointerEnd = (): void => {
      if (!draggingRef.current) return;
      draggingRef.current = false;
      scheduleRead();
    };
    const handleSelectionChange = (): void => {
      if (draggingRef.current) return;
      readSelectionRef.current();
    };
    const handleKeyUp = (): void => {
      if (draggingRef.current) return;
      readSelectionRef.current();
    };
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        setCandidate(null);
        return;
      }
      if (!candidateRef.current || event.repeat || event.isComposing) return;
      if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey) {
        const key = event.key.toLowerCase();
        if (key === "l" || event.code === "KeyL") {
          event.preventDefault();
          event.stopPropagation();
          emitCitation(onCiteRef.current);
        } else if (onSideAskRef.current && (key === "e" || event.code === "KeyE")) {
          event.preventDefault();
          event.stopPropagation();
          emitCitation(onSideAskRef.current);
        }
      }
    };
    const handleScroll = (): void => {
      cancelScheduledRead();
      if (candidateRef.current) setCandidate(null);
    };
    const handleScrollEnd = (): void => {
      if (draggingRef.current) return;
      readSelectionRef.current();
    };

    document.addEventListener("selectionchange", handleSelectionChange);
    document.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("pointerup", handlePointerEnd);
    window.addEventListener("pointercancel", handlePointerEnd);
    container?.addEventListener("pointerdown", handlePointerDown);
    container?.addEventListener("keyup", handleKeyUp);
    container?.addEventListener("scroll", handleScroll, { passive: true });
    container?.addEventListener("scrollend", handleScrollEnd, { passive: true });

    return () => {
      cancelScheduledRead();
      draggingRef.current = false;
      document.removeEventListener("selectionchange", handleSelectionChange);
      document.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("pointerup", handlePointerEnd);
      window.removeEventListener("pointercancel", handlePointerEnd);
      container?.removeEventListener("pointerdown", handlePointerDown);
      container?.removeEventListener("keyup", handleKeyUp);
      container?.removeEventListener("scroll", handleScroll);
      container?.removeEventListener("scrollend", handleScrollEnd);
    };
  }, [containerRef, emitCitation]);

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
