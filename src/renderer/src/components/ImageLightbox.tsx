import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import type { Language } from "../../../shared/contracts";
import "./image-lightbox.css";

export interface LightboxImage {
  src: string;
  alt?: string;
  name?: string;
}

export interface ImageLightboxProps {
  images: readonly LightboxImage[];
  index: number;
  language?: Language;
  dialogLabel?: string;
  onIndexChange(index: number): void;
  onClose(): void;
}

const copy = {
  "zh-CN": {
    dialog: "图片预览",
    close: "关闭预览",
    prev: "上一张",
    next: "下一张",
    image: "图片",
  },
  en: {
    dialog: "Image preview",
    close: "Close preview",
    prev: "Previous image",
    next: "Next image",
    image: "Image",
  },
} as const;

/** Tracks mounted lightboxes so only the topmost active lightbox handles global keyboard events. */
const activeLightboxes: symbol[] = [];

/**
 * Top-level portal image preview modal with focus trapping, focus restoration,
 * backdrop click, Escape close, and keyboard/button navigation for multi-image sets.
 */
export function ImageLightbox({
  images,
  index,
  language = "zh-CN",
  dialogLabel,
  onIndexChange,
  onClose,
}: ImageLightboxProps): React.JSX.Element | null {
  const count = images.length;
  const safeIndex = count > 0 ? Math.min(Math.max(index, 0), count - 1) : -1;
  const current = safeIndex >= 0 ? images[safeIndex] : undefined;
  const t = copy[language];
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const tokenRef = useRef<symbol | null>(null);
  const callbacksRef = useRef({ onClose, onIndexChange });
  callbacksRef.current = { onClose, onIndexChange };

  useEffect(() => {
    if (!current) return;
    const token = Symbol("image-lightbox");
    tokenRef.current = token;
    activeLightboxes.push(token);
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeRef.current?.focus();
    return () => {
      const position = activeLightboxes.lastIndexOf(token);
      if (position >= 0) activeLightboxes.splice(position, 1);
      tokenRef.current = null;
      if (previousFocus && previousFocus.isConnected) previousFocus.focus();
    };
  }, [Boolean(current)]);

  useEffect(() => {
    if (!current) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.isComposing) return;
      if (activeLightboxes.at(-1) !== tokenRef.current) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        callbacksRef.current.onClose();
        return;
      }
      if (count > 1 && event.key === "ArrowLeft") {
        event.preventDefault();
        event.stopPropagation();
        callbacksRef.current.onIndexChange((safeIndex - 1 + count) % count);
        return;
      }
      if (count > 1 && event.key === "ArrowRight") {
        event.preventDefault();
        event.stopPropagation();
        callbacksRef.current.onIndexChange((safeIndex + 1) % count);
        return;
      }
      if (count > 1 && event.key === "Home") {
        event.preventDefault();
        event.stopPropagation();
        callbacksRef.current.onIndexChange(0);
        return;
      }
      if (count > 1 && event.key === "End") {
        event.preventDefault();
        event.stopPropagation();
        callbacksRef.current.onIndexChange(count - 1);
        return;
      }
      if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (event.key === "Tab" && dialogRef.current) {
        const focusable = [...dialogRef.current.querySelectorAll<HTMLElement>("button:not(:disabled)")];
        if (!focusable.length) return;
        const first = focusable[0]!;
        const last = focusable.at(-1)!;
        const active = document.activeElement as HTMLElement | null;
        if (!active || !dialogRef.current.contains(active)) {
          event.preventDefault();
          (event.shiftKey ? last : first).focus();
        } else if (event.shiftKey && (active === first || active === dialogRef.current)) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && active === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [count, current, safeIndex]);

  if (!current) return null;
  const label = current.name || current.alt || t.image;

  const content = (
    <div
      ref={dialogRef}
      className="image-lightbox"
      role="dialog"
      aria-modal="true"
      aria-label={dialogLabel ?? t.dialog}
      tabIndex={-1}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <button
        ref={closeRef}
        type="button"
        className="image-lightbox__close"
        aria-label={t.close}
        title={t.close}
        onClick={onClose}
      >
        ×
      </button>
      {count > 1 ? (
        <button
          type="button"
          className="image-lightbox__nav image-lightbox__nav--prev"
          aria-label={t.prev}
          title={t.prev}
          onClick={() => onIndexChange((safeIndex - 1 + count) % count)}
        >
          ‹
        </button>
      ) : null}
      <figure className="image-lightbox__stage">
        <img src={current.src} alt={label} />
        <figcaption className="image-lightbox__caption" aria-live="polite" aria-atomic="true">
          <span className="image-lightbox__name">{label}</span>
          {count > 1 ? <span className="image-lightbox__counter">{safeIndex + 1} / {count}</span> : null}
        </figcaption>
      </figure>
      {count > 1 ? (
        <button
          type="button"
          className="image-lightbox__nav image-lightbox__nav--next"
          aria-label={t.next}
          title={t.next}
          onClick={() => onIndexChange((safeIndex + 1) % count)}
        >
          ›
        </button>
      ) : null}
    </div>
  );

  return typeof document !== "undefined" ? createPortal(content, document.body) : content;
}
