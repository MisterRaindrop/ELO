// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// Whether the user can see the terminal area (Orca reads a pane's turn only while it is the visible
// pane): the window focused and on screen, the main area showing the terminals rather than a Bot
// conversation, a page or 新建会话, no dialog of the App's open, and no overlay actually on screen
// over the terminals. The one rule for reading what the terminals in front show.
import { useEffect, useRef, useState } from "react";

export interface TerminalAreaState {
  windowFocused: boolean;
  windowVisible: boolean;
  /** A Bot conversation fills the main area. */
  botMode: boolean;
  /** A page fills it: 任务, 对话搜索, a plugin panel. */
  page: boolean;
  /** 新建会话 fills it. */
  newSession: boolean;
  /** Dialogs and sheets the App opens over the window (设置, the skin studio, the host editor, the palette…), and overlays on screen. */
  dialogs: readonly unknown[];
}

export function terminalAreaVisible(state: TerminalAreaState): boolean {
  return state.windowFocused && state.windowVisible && !state.botMode && !state.page && !state.newSession
    && !state.dialogs.some(Boolean);
}

/** Overlays that cover the window while shown, wherever they sit. */
const MODAL = "[aria-modal='true'], .dialog-backdrop, .close-pane-backdrop, .command-palette-backdrop, .bot-modal-backdrop";
/** Overlays that cover only where they lie: menus, popovers, hover cards. */
const FLOATING = "[role='menu'], [role='listbox'], [role='tooltip'], .sidebar-menu--popover, .activity-hover, .needs-you-hover";
/** Where the terminals are drawn. */
const TERMINAL_AREA = ".workspace__content--terminal";

const overlaps = (a: DOMRect, b: DOMRect): boolean =>
  a.width > 0 && a.height > 0 && b.width > 0 && b.height > 0
  && a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;

/**
 * Whether an element is actually on screen: connected, and neither it nor an ancestor hidden,
 * inert, aria-hidden (an inactive cached view) or not displayed. A dialog left in a hidden view (the
 * Bot side, a cached terminal) is not.
 */
export function shownOnScreen(element: Element): boolean {
  if (!element.isConnected) return false;
  const check = (element as Element & { checkVisibility?: (options?: object) => boolean }).checkVisibility;
  const hasNativeCheck = typeof check === "function";
  if (hasNativeCheck && !check.call(element, { checkVisibilityCSS: true })) return false;
  const view = hasNativeCheck ? undefined : element.ownerDocument.defaultView;
  for (let node: Element | null = element; node; node = node.parentElement) {
    if (node.hasAttribute("hidden") || node.hasAttribute("inert") || node.getAttribute("aria-hidden") === "true") return false;
    if (view) {
      const style = view.getComputedStyle(node);
      if (style.display === "none" || style.visibility === "hidden") return false;
    }
  }
  return true;
}

/**
 * Whether an overlay on screen covers the terminal area: a modal anywhere, or a menu, popover or
 * hover card lying over the terminals (the activity list in the sidebar, and menus over it, do not).
 */
export function overlayOverTerminals(root: Document = document): boolean {
  for (const element of root.querySelectorAll(MODAL)) if (shownOnScreen(element)) return true;
  const area = root.querySelector(TERMINAL_AREA);
  if (!area || !shownOnScreen(area)) return false;
  const terminals = area.getBoundingClientRect();
  for (const element of root.querySelectorAll(FLOATING)) {
    if (shownOnScreen(element) && overlaps(element.getBoundingClientRect(), terminals)) return true;
  }
  return false;
}

/** How long overlay changes settle before the check runs again (terminal output changes the DOM often). */
const SETTLE_MS = 150;

/** High-churn subtrees whose internal text/cursor/token edits never create or move app overlays. */
const HIGH_CHURN_CONTENT = ".xterm, .monaco-editor, .chat-messages, .bot-messages";
const OVERLAY_SELECTOR = `${MODAL}, ${FLOATING}`;

function nodeMayBeOverlay(node: Node): boolean {
  if (!(node instanceof Element)) return false;
  if (node.matches(OVERLAY_SELECTOR)) return true;
  if (node.closest(HIGH_CHURN_CONTENT)) return false;
  return node.childElementCount > 0 && Boolean(node.querySelector(OVERLAY_SELECTOR));
}

function isRelevantOverlayMutation(records: readonly MutationRecord[]): boolean {
  for (let i = 0; i < records.length; i += 1) {
    const record = records[i];
    const target = record.target;
    if (record.type === "childList") {
      if (target instanceof Element && target.closest(HIGH_CHURN_CONTENT)) {
        for (let j = 0; j < record.addedNodes.length; j += 1) {
          if (nodeMayBeOverlay(record.addedNodes[j])) return true;
        }
        for (let j = 0; j < record.removedNodes.length; j += 1) {
          if (nodeMayBeOverlay(record.removedNodes[j])) return true;
        }
        continue;
      }
      return true;
    }
    if (target instanceof Element) {
      if (target.closest(HIGH_CHURN_CONTENT)) continue;
      if (record.attributeName === "style" && !target.matches(OVERLAY_SELECTOR) && !target.querySelector(OVERLAY_SELECTOR)) {
        continue;
      }
      return true;
    }
  }
  return false;
}

/** `overlayOverTerminals`, kept current as overlays open, close, hide and show. */
export function useOverlayOverTerminals(): boolean {
  const [covered, setCovered] = useState(() => (typeof document === "undefined" ? false : overlayOverTerminals()));
  const last = useRef(covered);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = (): void => {
      timer = undefined;
      // Most checks find nothing new: no update then, so the window does not render for them.
      const next = overlayOverTerminals();
      if (next === last.current) return;
      last.current = next;
      setCovered(next);
    };
    const schedule = (): void => {
      if (timer === undefined) timer = setTimeout(check, SETTLE_MS);
    };
    const observer = new MutationObserver((records) => {
      if (isRelevantOverlayMutation(records)) schedule();
    });
    observer.observe(document.body, {
      subtree: true, childList: true, attributes: true,
      attributeFilter: ["hidden", "inert", "aria-hidden", "aria-modal", "class", "style", "role", "data-presence"],
    });
    window.addEventListener("resize", schedule);
    check();
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", schedule);
      if (timer !== undefined) clearTimeout(timer);
    };
  }, []);
  return covered;
}
