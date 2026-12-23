import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Language } from "../../../shared/contracts";
import {
  buildSandboxedVisualHtml,
  parseVisualHeightMessage,
  VISUAL_REPLY_SANDBOX_ATTR,
  type VisualReplySegment,
} from "./visual-reply-engine";
import "./visual-reply-card.css";

export type VisualReplyBlockSegment = Extract<VisualReplySegment, { kind: "visual" }>;

export interface VisualReplyCardProps {
  segment: VisualReplyBlockSegment;
  language?: Language;
}

const NONCE_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";
const NONCE_LENGTH = 16;

function generateVisualNonce(): string {
  const bytes = new Uint8Array(NONCE_LENGTH);
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let index = 0; index < NONCE_LENGTH; index += 1) {
      bytes[index] = Math.floor(Math.random() * 256);
    }
  }
  let nonce = "";
  for (let index = 0; index < NONCE_LENGTH; index += 1) {
    nonce += NONCE_ALPHABET[bytes[index]! & 63]!;
  }
  return nonce;
}

function detectDocumentTheme(): "light" | "dark" {
  if (typeof document !== "undefined") {
    const root = document.documentElement;
    const body = document.body;
    const attr = (root?.getAttribute("data-theme") ?? body?.getAttribute("data-theme"))?.trim().toLowerCase();
    if (attr === "light") return "light";
    if (attr === "dark") return "dark";
    if (
      root?.classList.contains("light")
      || root?.classList.contains("theme-light")
      || body?.classList.contains("light")
      || body?.classList.contains("theme-light")
    ) {
      return "light";
    }
    if (
      root?.classList.contains("dark")
      || root?.classList.contains("theme-dark")
      || body?.classList.contains("dark")
      || body?.classList.contains("theme-dark")
    ) {
      return "dark";
    }
  }
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    if (window.matchMedia("(prefers-color-scheme: light)").matches) return "light";
    if (window.matchMedia("(prefers-color-scheme: dark)").matches) return "dark";
  }
  return "dark";
}

function useDocumentTheme(): "light" | "dark" {
  const [theme, setTheme] = useState<"light" | "dark">(detectDocumentTheme);

  useEffect(() => {
    const update = (): void => {
      setTheme(detectDocumentTheme());
    };
    update();

    let observer: MutationObserver | undefined;
    if (typeof MutationObserver !== "undefined" && typeof document !== "undefined") {
      observer = new MutationObserver(update);
      if (document.documentElement) {
        observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "class"] });
      }
      if (document.body) {
        observer.observe(document.body, { attributes: true, attributeFilter: ["data-theme", "class"] });
      }
    }

    const mediaQuery = typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-color-scheme: light)")
      : undefined;
    mediaQuery?.addEventListener?.("change", update);

    return () => {
      observer?.disconnect();
      mediaQuery?.removeEventListener?.("change", update);
    };
  }, []);

  return theme;
}

const copy = {
  en: {
    fallbackTitle: "Visual Preview",
    warningsBadge: (count: number) => `${count} security ${count === 1 ? "warning" : "warnings"}`,
    viewHtml: "View HTML",
    hideHtml: "Hide HTML",
    expand: "Expand",
    copyHtml: "Copy HTML",
    copied: "Copied",
    close: "Close",
    sourceLabel: "Raw HTML source",
  },
  "zh-CN": {
    fallbackTitle: "可视化预览",
    warningsBadge: (count: number) => `${count} 条安全提示`,
    viewHtml: "查看 HTML",
    hideHtml: "隐藏 HTML",
    expand: "全屏",
    copyHtml: "复制 HTML",
    copied: "已复制",
    close: "关闭",
    sourceLabel: "原始 HTML 源码",
  },
} as const;

export const VisualReplyCard = memo(function VisualReplyCard({
  segment,
  language = "en",
}: VisualReplyCardProps): React.JSX.Element {
  const t = copy[language] ?? copy.en;
  const theme = useDocumentTheme();
  const [nonce] = useState<string>(() => generateVisualNonce());
  const [modalNonce] = useState<string>(() => generateVisualNonce());
  const [height, setHeight] = useState<number>(() => segment.initialHeight);
  const [showSource, setShowSource] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [warningsPinned, setWarningsPinned] = useState(false);
  const [warningsHovered, setWarningsHovered] = useState(false);
  const [copied, setCopied] = useState(false);

  const iframeRef = useRef<HTMLIFrameElement>(null);
  const expandButtonRef = useRef<HTMLButtonElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const copyTimerRef = useRef<number | undefined>(undefined);
  const warningsId = useId();

  const displayTitle = segment.title.trim() || t.fallbackTitle;
  const hasWarnings = segment.warnings.length > 0;
  const warningsOpen = hasWarnings && (warningsPinned || warningsHovered);

  useEffect(() => {
    setHeight(segment.initialHeight);
  }, [segment.initialHeight, segment.html]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== undefined) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const srcDoc = useMemo(
    () => buildSandboxedVisualHtml(segment.html, { theme, nonce }),
    [segment.html, theme, nonce],
  );

  const modalSrcDoc = useMemo(
    () => (expanded ? buildSandboxedVisualHtml(segment.html, { theme, nonce: modalNonce }) : ""),
    [expanded, segment.html, theme, modalNonce],
  );

  // CRITICAL SECURITY: Verify event.source === iframeRef.current?.contentWindow
  // before parsing any postMessage payload.
  useEffect(() => {
    const handleMessage = (event: MessageEvent): void => {
      const expectedSource = iframeRef.current?.contentWindow;
      if (!expectedSource || event.source !== expectedSource) return;
      const nextHeight = parseVisualHeightMessage(event.data, nonce);
      if (nextHeight !== null) {
        setHeight(nextHeight);
      }
    };
    window.addEventListener("message", handleMessage);
    return () => {
      window.removeEventListener("message", handleMessage);
    };
  }, [nonce]);

  const closeModal = useCallback((): void => {
    setExpanded(false);
    expandButtonRef.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    if (!expanded) return;
    closeButtonRef.current?.focus({ preventScroll: true });
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.isComposing) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeModal();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [expanded, closeModal]);

  const handleCopyHtml = useCallback(async (): Promise<void> => {
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(segment.html);
      }
      setCopied(true);
      if (copyTimerRef.current !== undefined) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopied(false);
        copyTimerRef.current = undefined;
      }, 1800);
    } catch {
      // Clipboard write may fail in restricted environments; ignore cleanly.
    }
  }, [segment.html]);

  const warningsSummary = hasWarnings
    ? segment.warnings.map((warning) => warning.message).join(" ")
    : undefined;

  const modalElement = expanded ? (
    <div
      className="visual-reply-modal__backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) closeModal();
      }}
    >
      <div
        className="visual-reply-modal"
        role="dialog"
        aria-modal="true"
        aria-label={displayTitle}
      >
        <div className="visual-reply-modal__header">
          <div className="visual-reply-card__title-group">
            <h2 className="visual-reply-modal__title">{displayTitle}</h2>
            {hasWarnings ? (
              <span className="visual-reply-card__warning-badge" title={warningsSummary}>
                {t.warningsBadge(segment.warnings.length)}
              </span>
            ) : null}
          </div>
          <div className="visual-reply-card__actions">
            <button
              type="button"
              className="visual-reply-card__action"
              onClick={() => void handleCopyHtml()}
            >
              {copied ? t.copied : t.copyHtml}
            </button>
            <button
              ref={closeButtonRef}
              type="button"
              className="visual-reply-modal__close"
              onClick={closeModal}
            >
              {t.close}
            </button>
          </div>
        </div>
        <div className="visual-reply-modal__body">
          <iframe
            className="visual-reply-modal__frame"
            title={displayTitle}
            sandbox={VISUAL_REPLY_SANDBOX_ATTR}
            srcDoc={modalSrcDoc}
            referrerPolicy="no-referrer"
          />
        </div>
      </div>
    </div>
  ) : null;

  return (
    <section className="visual-reply-card" aria-label={displayTitle} data-visual-id={segment.id}>
      <header className="visual-reply-card__header">
        <div className="visual-reply-card__title-group">
          <span className="visual-reply-card__title">{displayTitle}</span>
          {hasWarnings ? (
            <span
              className="visual-reply-card__warning-wrap"
              onMouseEnter={() => setWarningsHovered(true)}
              onMouseLeave={() => setWarningsHovered(false)}
            >
              <button
                type="button"
                className="visual-reply-card__warning-badge"
                aria-expanded={warningsOpen}
                aria-controls={warningsId}
                title={warningsSummary}
                onClick={() => setWarningsPinned((open) => !open)}
              >
                <span aria-hidden="true">⚠</span>
                <span>{t.warningsBadge(segment.warnings.length)}</span>
              </button>
            </span>
          ) : null}
        </div>
        <div className="visual-reply-card__actions">
          <button
            type="button"
            className="visual-reply-card__action"
            aria-pressed={showSource}
            onClick={() => setShowSource((value) => !value)}
          >
            {showSource ? t.hideHtml : t.viewHtml}
          </button>
          <button
            type="button"
            className="visual-reply-card__action"
            onClick={() => void handleCopyHtml()}
          >
            {copied ? t.copied : t.copyHtml}
          </button>
          <button
            ref={expandButtonRef}
            type="button"
            className="visual-reply-card__action"
            onClick={() => setExpanded(true)}
          >
            {t.expand}
          </button>
        </div>
      </header>

      {warningsOpen ? (
        <ul id={warningsId} className="visual-reply-card__warnings" role="list">
          {segment.warnings.map((warning) => (
            <li key={warning.code} className="visual-reply-card__warning-item">
              <code className="visual-reply-card__warning-code">{warning.code}</code>
              <span>{warning.message}</span>
            </li>
          ))}
        </ul>
      ) : null}

      <div className="visual-reply-card__body">
        {showSource ? (
          <pre className="visual-reply-card__source" aria-label={t.sourceLabel}>
            <code>{segment.html}</code>
          </pre>
        ) : (
          <iframe
            ref={iframeRef}
            className="visual-reply-card__frame"
            title={displayTitle}
            sandbox={VISUAL_REPLY_SANDBOX_ATTR}
            srcDoc={srcDoc}
            referrerPolicy="no-referrer"
            style={{ height: `${height}px` }}
          />
        )}
      </div>

      {modalElement
        ? (typeof document !== "undefined" && document.body ? createPortal(modalElement, document.body) : modalElement)
        : null}
    </section>
  );
});
