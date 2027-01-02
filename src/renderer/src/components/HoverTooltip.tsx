import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { overlayRoot } from "../overlay-root";
import "./hover-tooltip.css";

const CANDIDATE = '[data-tooltip], [title], button[aria-label], [role="button"][aria-label], [role="tab"][aria-label]';
const RICH_HOVER = ".activity-hover, .needs-you-hover, .stats-heatmap__tooltip, .bot-item-row__card";
const NATIVE_VIEW = "[data-surface-web-id], [data-floating-browser-surface]";
const INTERACTIVE_OVERLAY = '[role="menu"]:not([inert]):not([hidden]), [role="dialog"][aria-modal="true"]:not([inert]):not([hidden]), [role="alertdialog"][aria-modal="true"]:not([inert]):not([hidden])';
const MARGIN = 8;
const GAP = 6;

interface Hint {
  anchor: Element;
  text: string;
}

interface Placement {
  left: number;
  top: number;
  fits: boolean;
}

function visibleNativeViewRects(): DOMRect[] {
  const rects: DOMRect[] = [];
  for (const node of document.querySelectorAll<HTMLElement>(NATIVE_VIEW)) {
    if (node.closest("[hidden], [inert], [aria-hidden='true']")) continue;
    const rect = node.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) rects.push(rect);
  }
  return rects;
}

function intersects(left: number, top: number, width: number, height: number, rect: DOMRect): boolean {
  return left < rect.right && left + width > rect.left && top < rect.bottom && top + height > rect.top;
}

function hasBlockingOverlay(anchor: Element): boolean {
  for (const overlay of document.querySelectorAll(INTERACTIVE_OVERLAY)) {
    if (overlay.closest("[inert], [hidden], [aria-hidden='true']")) continue;
    if (overlay.matches('[role="dialog"], [role="alertdialog"]') && overlay.contains(anchor)) continue;
    return true;
  }
  return false;
}

function blocked(element: Element): boolean {
  if (element.getAttribute("aria-expanded") === "true" ||
    element.closest(`[data-no-tooltip="true"], ${RICH_HOVER}`) ||
    hasBlockingOverlay(element)) return true;
  // Rich hover cards can live in a portal, outside their trigger's ancestry.
  return (element.getAttribute("aria-describedby") ?? "").split(/\s+/u).some((id) =>
    id && document.getElementById(id)?.matches(RICH_HOVER));
}

function hasOnlyIcon(element: Element): boolean {
  const text = element.textContent?.trim() ?? "";
  return !text || text === "Aa" || text === ".*" ||
    (Array.from(text).length <= 2 && !/[\p{L}\p{N}]/u.test(text));
}

function resolveHint(target: Element, titles: Map<Element, string>): Hint | null {
  if (blocked(target)) return null;
  for (let element: Element | null = target; element; element = element.parentElement) {
    if (!element.matches(CANDIDATE) && !titles.has(element)) continue;
    if (blocked(element)) return null;
    const rawTitle = element.getAttribute("title");
    const effectiveTitle = rawTitle === "" ? titles.get(element) : rawTitle;
    const text = element.getAttribute("data-tooltip")?.trim() ||
      effectiveTitle?.trim() ||
      (element.matches('button[aria-label], [role="button"][aria-label], [role="tab"][aria-label]') &&
        hasOnlyIcon(element) ? element.getAttribute("aria-label")?.trim() : "");
    // The closest labelled control owns the hover, even if it needs no tooltip.
    return text ? { anchor: element, text } : null;
  }
  return null;
}

/** One delegated hint layer per window. Accessible names stay on the controls themselves. */
export function HoverTooltip(): React.JSX.Element | null {
  const [hint, setHint] = useState<Hint | null>(null);
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null);
  const bubble = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let tracked: Element | null = null;
    let pointerActive = false;
    let current: Hint | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let visible = false;
    let warmUntil = 0;
    const titles = new Map<Element, string>();

    const restoreTitles = (): void => {
      for (const [element, title] of titles) {
        // Restore only when our empty-string suppression sentinel is still intact.
        // If React removed the attribute (null) or wrote a new title, preserve React's update.
        if (element.getAttribute("title") === "") element.setAttribute("title", title);
      }
      titles.clear();
    };
    const hide = (keepWarm = false): void => {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      if (keepWarm && visible) warmUntil = Date.now() + 500;
      if (!keepWarm) warmUntil = 0;
      visible = false;
      setHint(null);
      setPosition(null);
    };
    const end = (keepWarm = false): void => {
      hide(keepWarm);
      tracked = null;
      pointerActive = false;
      current = null;
      observer.disconnect();
      restoreTitles();
    };
    const observer = new MutationObserver(() => {
      // Toggles and conditional controls can update or remove their title while hovered.
      // Using title="" as the suppression sentinel lets React's removeAttribute("title")
      // mutate the DOM to null so removals are respected instead of restored on leave.
      for (const element of Array.from(titles.keys())) {
        const authored = element.getAttribute("title");
        if (authored === null) {
          titles.delete(element);
          if (element === tracked) hide();
        } else if (authored !== "") {
          titles.set(element, authored);
          element.setAttribute("title", "");
          if (element === tracked) hide();
        }
      }
      if (!tracked?.isConnected) end();
      else if (blocked(tracked)) hide();
    });

    const start = (target: Element, immediate = false): void => {
      const next = resolveHint(target, titles);
      const anchor = next?.anchor ?? target;
      if (tracked === anchor && pointerActive && !immediate) return; // pointer + compatibility mouse events
      end(true);
      tracked = anchor;
      pointerActive = !immediate;
      current = next;
      // Suppress inherited native titles as well using title="" (HTML5 blocks native tooltips
      // and ancestor inheritance, while allowing React's removeAttribute("title") to be observed).
      for (let element: Element | null = immediate ? null : target; element; element = element.parentElement) {
        const title = element.getAttribute("title");
        if (title !== null && title !== "") {
          titles.set(element, title);
          element.setAttribute("title", "");
        }
      }
      if (next || titles.size > 0) {
        observer.observe(document.documentElement, {
          childList: true, subtree: true, attributes: true,
          attributeFilter: ["title", "aria-expanded", "aria-describedby", "data-no-tooltip", "inert", "hidden", "aria-hidden", "role", "aria-modal"],
        });
      }
      if (!next) return;
      const show = (): void => {
        timer = undefined;
        if (current !== next || !anchor.isConnected || blocked(anchor)) return;
        visible = true;
        setHint(next);
      };
      if (immediate) show();
      else timer = setTimeout(show, Date.now() < warmUntil ? 60 : 260);
    };
    const over = (event: Event): void => {
      if ((event as PointerEvent).pointerType === "touch") return;
      if (event.target instanceof Element) start(event.target);
    };
    const out = (event: Event): void => {
      const related = (event as MouseEvent).relatedTarget;
      if (related instanceof Node && tracked?.contains(related)) return;
      end(true);
    };
    const focus = (event: Event): void => {
      if (event.target instanceof Element && event.target.matches(":focus-visible")) start(event.target, true);
    };
    const leaveFocus = (): void => end();
    const dismiss = (): void => hide();
    const onScroll = (event: Event): void => {
      if (!tracked) return;
      const target = event.target;
      if (!(target instanceof Node) || target === document || target.contains(tracked)) {
        hide();
      }
    };
    const blur = (): void => end();
    const listeners: Array<[string, EventListener]> = [
      ["pointerover", over], ["mouseover", over], ["pointerout", out], ["mouseout", out],
      ["focusin", focus], ["focusout", leaveFocus],
    ];
    const dismissEvents = ["pointerdown", "click", "contextmenu", "keydown", "wheel"];
    // Capture also reaches disabled buttons and controls that stop propagation.
    for (const [type, listener] of listeners) document.addEventListener(type, listener, true);
    for (const type of dismissEvents) window.addEventListener(type, dismiss, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("blur", blur);
    window.addEventListener("resize", dismiss);
    return () => {
      for (const [type, listener] of listeners) document.removeEventListener(type, listener, true);
      for (const type of dismissEvents) window.removeEventListener(type, dismiss, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("blur", blur);
      window.removeEventListener("resize", dismiss);
      if (timer !== undefined) clearTimeout(timer);
      observer.disconnect();
      restoreTitles();
    };
  }, []);

  useLayoutEffect(() => {
    if (!hint || !bubble.current) return;
    const target = hint.anchor.getBoundingClientRect();
    const box = bubble.current.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const clamp = (value: number, size: number, viewport: number): number =>
      Math.max(MARGIN, Math.min(value, viewport - size - MARGIN));

    const belowTop = target.bottom + GAP;
    const aboveTop = target.top - GAP - box.height;
    const leftEdge = target.left - GAP - box.width;
    const rightEdge = target.right + GAP;
    const centerLeft = clamp((target.left + target.right - box.width) / 2, box.width, vw);
    const centerTop = clamp((target.top + target.bottom - box.height) / 2, box.height, vh);

    const below: Placement = {
      left: centerLeft,
      top: clamp(belowTop, box.height, vh),
      fits: belowTop + box.height <= vh - MARGIN,
    };
    const above: Placement = {
      left: centerLeft,
      top: clamp(aboveTop, box.height, vh),
      fits: aboveTop >= MARGIN,
    };
    const leftSide: Placement = {
      left: clamp(leftEdge, box.width, vw),
      top: centerTop,
      fits: leftEdge >= MARGIN,
    };
    const rightSide: Placement = {
      left: clamp(rightEdge, box.width, vw),
      top: centerTop,
      fits: rightEdge + box.width <= vw - MARGIN,
    };

    const preferBelow = (target.top + target.bottom) / 2 < vh / 2;
    const primary = preferBelow ? below : above;
    const secondary = preferBelow ? above : below;
    const nativeViews = visibleNativeViewRects();
    const clearOfNativeViews = (p: Placement): boolean =>
      nativeViews.every((view) => !intersects(p.left, p.top, box.width, box.height, view));

    let chosen: Placement;
    if (nativeViews.length === 0) {
      chosen = primary.fits || !secondary.fits ? primary : secondary;
    } else {
      const candidates = [primary, secondary, leftSide, rightSide];
      chosen =
        candidates.find((p) => p.fits && clearOfNativeViews(p)) ??
        candidates.find((p) => clearOfNativeViews(p)) ??
        (primary.fits || !secondary.fits ? primary : secondary);
    }

    setPosition({ left: chosen.left, top: chosen.top });
  }, [hint]);

  if (!hint) return null;
  return createPortal(
    <div ref={bubble} className="hover-tooltip" data-hover-tooltip="true" aria-hidden="true"
      style={position ?? { visibility: "hidden" }}>
      {hint.text}
    </div>,
    overlayRoot(),
  );
}
