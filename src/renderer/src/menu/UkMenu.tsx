import {
  Fragment,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { isImeComposing } from "../feel/feel-primitives";
import { useFocusScope } from "../focus-scope";
import {
  computeMenuPosition,
  createSubmenuIntentTracker,
  createTypeaheadMatcher,
  type MenuPoint,
  type MenuRect,
  type MenuSection,
  type ResolvedCommand,
} from "./menu-engine";
import "./uk-menu.css";

export type UkMenuOpenMethod = "pointer" | "keyboard";
export type UkMenuCloseReason = "escape" | "tab" | "outside" | "blur" | "resize" | "select";

export interface UkMenuItem {
  id: string;
  label: string;
  icon?: ReactNode;
  shortcut?: string;
  /** Space-separated typeahead aliases (e.g. pinyin initials from command-registry). */
  find?: string;
  title?: string;
  danger?: boolean;
  disabled?: boolean;
  /** "action" & "radio" close on select; "check" toggles and stays open (M19). */
  kind?: "action" | "radio" | "check";
  checked?: boolean;
  /** Current value summary displayed before the submenu chevron. */
  value?: string;
  /** Single-level submenu items (M10: >=3 items; nested submenus & danger items disallowed). */
  items?: readonly UkMenuItem[];
  onSelect?(checked?: boolean): void;
}

export interface UkMenuSection {
  id?: string;
  label?: string;
  items: readonly UkMenuItem[];
}

export interface UkMenuProps {
  open: boolean;
  label: string;
  id?: string;
  className?: string;
  style?: CSSProperties;
  /** Button-anchored mode (M17: 4px gap, auto flip). */
  anchor?: RefObject<HTMLElement | null> | MenuRect | null;
  /** Pointer-anchored mode (M17: 0px gap, corner aligned to cursor). */
  point?: MenuPoint | null;
  align?: "start" | "end";
  maxHeight?: number;
  openedBy?: UkMenuOpenMethod;
  /** Initial focus target on open; defaults to checked radio or first enabled item. */
  initialFocus?: "first" | "checked" | "menu" | false;
  returnFocus?: RefObject<HTMLElement | null> | HTMLElement | false;
  portalContainer?: Element | null;
  ignoreOutsideRefs?: readonly RefObject<HTMLElement | null>[];
  swallowOutsideClick?: boolean;
  closeOnResize?: boolean;
  closeOnScroll?: boolean;
  sections?: readonly UkMenuSection[];
  items?: readonly UkMenuItem[];
  children?: ReactNode;
  dataAttributes?: Readonly<Record<string, string | undefined>>;
  onClose(reason: UkMenuCloseReason): void;
}

const ITEM_SELECTOR = '[role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"]';
const HIDDEN_SELECTOR = '[inert], [hidden], [aria-hidden="true"]';
const FIELD_SELECTOR = "input, textarea, select, [contenteditable]:not([contenteditable='false'])";

function queryMenuItems(menu: HTMLElement | null): HTMLElement[] {
  if (!menu) return [];
  return [...menu.querySelectorAll<HTMLElement>(ITEM_SELECTOR)].filter(
    (item) =>
      item.closest('[role="menu"]') === menu &&
      !item.closest(HIDDEN_SELECTOR) &&
      !item.matches(':disabled, [aria-disabled="true"]'),
  );
}

function resolveAnchorRect(anchor?: RefObject<HTMLElement | null> | MenuRect | null): MenuRect | null {
  if (!anchor) return null;
  if ("current" in anchor) {
    const el = anchor.current;
    return el ? el.getBoundingClientRect() : null;
  }
  return anchor;
}

function resolveReturnTarget(
  returnFocus?: RefObject<HTMLElement | null> | HTMLElement | false,
  anchor?: RefObject<HTMLElement | null> | MenuRect | null,
): HTMLElement | null {
  if (returnFocus === false) return null;
  if (returnFocus && "current" in returnFocus) return returnFocus.current;
  if (returnFocus instanceof HTMLElement) return returnFocus;
  if (anchor && "current" in anchor) return anchor.current;
  return null;
}

function sideToFromOffset(side: "left" | "right" | "top" | "bottom"): string {
  switch (side) {
    case "top":
      return "0 8px";
    case "left":
      return "8px 0";
    case "right":
      return "-8px 0";
    default:
      return "0 -8px";
  }
}

/**
 * M18: swallow the outside pointerdown and its paired click without firing underlying elements.
 * Checking `clickTarget.contains(downTarget)` ensures synthetic tests that fire `pointerDown(body)`
 * followed by an unrelated `click(trigger)` never have the trigger click swallowed.
 */
export function swallowOutsidePointerDown(event: Event): void {
  if (event instanceof MouseEvent && event.button === 2) return;
  event.preventDefault();
  event.stopPropagation();
  const downTarget = event.target instanceof Node ? event.target : null;
  const swallowClick = (clickEvent: Event): void => {
    const clickTarget = clickEvent.target instanceof Node ? clickEvent.target : null;
    if (!downTarget || !clickTarget || clickTarget.contains(downTarget)) {
      clickEvent.preventDefault();
      clickEvent.stopImmediatePropagation();
    }
    cleanup();
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cleanup = (): void => {
    window.removeEventListener("click", swallowClick, true);
    window.removeEventListener("pointerup", onUp, true);
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
  const onUp = (): void => {
    timer = setTimeout(cleanup, 0);
  };
  window.addEventListener("click", swallowClick, { capture: true });
  window.addEventListener("pointerup", onUp, { capture: true, once: true });
  timer = setTimeout(cleanup, 400);
}

/** Standard 14px line icons matching menu-kit M12. */
const svgProps = {
  width: 14,
  height: 14,
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.8,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
  "aria-hidden": true as const,
};

export function UkMenuChevronIcon(): React.JSX.Element {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M6 3.5 10.5 8 6 12.5" />
    </svg>
  );
}

export function UkMenuCheckIcon(): React.JSX.Element {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3.2 8.4 6.5 11.7 12.8 4.8" />
    </svg>
  );
}

export function UkMenuIcon({ name }: { name: string }): React.JSX.Element | null {
  switch (name) {
    case "edit":
      return <svg {...svgProps}><path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" /><path d="m15 5 4 4" /></svg>;
    case "pin":
      return <svg {...svgProps}><path d="M12 17v5" /><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" /></svg>;
    case "external":
      return <svg {...svgProps}><path d="M15 3h6v6" /><path d="M10 14 21 3" /><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" /></svg>;
    case "folder":
      return <svg {...svgProps}><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" /></svg>;
    case "trash":
      return <svg {...svgProps}><path d="M3 6h18" /><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" /><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" /><path d="M10 11v6M14 11v6" /></svg>;
    case "copy":
      return <svg {...svgProps}><rect x="9" y="9" width="13" height="13" rx="2" /><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" /></svg>;
    case "plus":
      return <svg {...svgProps}><path d="M12 5v14M5 12h14" /></svg>;
    case "terminal":
      return <svg {...svgProps}><polyline points="4 17 10 11 4 5" /><line x1="12" y1="19" x2="20" y2="19" /></svg>;
    case "search":
      return <svg {...svgProps}><circle cx="11" cy="11" r="7" /><path d="m21 21-4.3-4.3" /></svg>;
    case "split":
      return <svg {...svgProps}><rect x="3" y="3" width="18" height="18" rx="2" /><path d="M12 3v18" /></svg>;
    case "refresh":
      return <svg {...svgProps}><path d="M3 12a9 9 0 0 1 15.5-6.3L21 8" /><path d="M21 3v5h-5" /><path d="M21 12a9 9 0 0 1-15.5 6.3L3 16" /><path d="M3 21v-5h5" /></svg>;
    case "stop":
      return <svg {...svgProps}><rect x="6" y="6" width="12" height="12" rx="2" /></svg>;
    case "archive":
      return <svg {...svgProps}><rect x="2" y="4" width="20" height="5" rx="1" /><path d="M4 9v9a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9" /><path d="M10 13h4" /></svg>;
    case "x":
      return <svg {...svgProps}><path d="M18 6 6 18M6 6l12 12" /></svg>;
    case "branch":
      return <svg {...svgProps}><circle cx="12" cy="18" r="3" /><circle cx="6" cy="6" r="3" /><circle cx="18" cy="6" r="3" /><path d="M18 9v2c0 .6-.4 1-1 1H7c-.6 0-1-.4-1-1V9" /><path d="M12 12v3" /></svg>;
    case "link":
      return <svg {...svgProps}><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" /><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" /></svg>;
    default:
      return null;
  }
}

/** Converts resolved menu-engine sections directly into declarative UkMenu sections. */
export function sectionsFromResolved(
  sections: readonly MenuSection[],
  handlers: {
    onSelect(command: ResolvedCommand, checked?: boolean): void;
    renderIcon?(name: string): ReactNode;
  },
): UkMenuSection[] {
  const toItem = (cmd: ResolvedCommand, allowSubmenu: boolean): UkMenuItem => ({
    id: cmd.id,
    label: cmd.label,
    icon: cmd.icon ? (handlers.renderIcon ? handlers.renderIcon(cmd.icon) : <UkMenuIcon name={cmd.icon} />) : undefined,
    shortcut: cmd.key,
    find: cmd.find,
    danger: cmd.danger,
    disabled: cmd.disabled,
    kind: cmd.kind ?? "action",
    checked: cmd.checked,
    value: cmd.value,
    // M10: single-level submenu only, never nest > 1 level or put danger inside submenu.
    items: allowSubmenu && cmd.items && cmd.items.length >= 3
      ? cmd.items.filter((sub) => !sub.danger).map((sub) => toItem(sub, false))
      : undefined,
    onSelect: (checked) => handlers.onSelect(cmd, checked),
  });
  return sections
    .filter((section) => section.items.length > 0)
    .map((section, index) => ({
      id: section.zone ?? String(index),
      items: section.items.map((item) => toItem(item, true)),
    }));
}

interface TriggerDrag {
  x: number;
  y: number;
  at: number;
}

/**
 * M14 trigger hook: opens immediately on primary mouse pointerdown, supports drag-to-select on release,
 * toggles closed on re-press, and opens with 0ms keyboard animation on Enter / Space / ArrowDown / ArrowUp.
 */
export function useUkMenuTrigger({
  open,
  disabled = false,
  onOpen,
  onClose,
}: {
  open: boolean;
  disabled?: boolean;
  onOpen(method: UkMenuOpenMethod): void;
  onClose(): void;
}) {
  const suppressNextClick = useRef(false);
  const lastDownAt = useRef(-Infinity);
  const lastTouchAt = useRef(-Infinity);
  const dragRef = useRef<TriggerDrag | null>(null);

  useEffect(() => {
    if (!open) {
      dragRef.current = null;
      return;
    }
    const onPointerUp = (event: PointerEvent): void => {
      const drag = dragRef.current;
      dragRef.current = null;
      if (!drag) return;
      const movedFar = Math.hypot(event.clientX - drag.x, event.clientY - drag.y) > 6 && performance.now() - drag.at > 200;
      if (!movedFar) return;
      const item = event.target instanceof Element ? event.target.closest<HTMLElement>(ITEM_SELECTOR) : null;
      if (item && !item.matches(':disabled, [aria-disabled="true"]')) {
        item.click();
      }
    };
    window.addEventListener("pointerup", onPointerUp, true);
    return () => window.removeEventListener("pointerup", onPointerUp, true);
  }, [open]);

  const handlePrimaryDown = useCallback(
    (event: ReactMouseEvent<HTMLElement> | ReactPointerEvent<HTMLElement>, pointerType?: string) => {
      if (pointerType === "touch") {
        lastTouchAt.current = performance.now();
        return;
      }
      if (disabled || event.button !== 0 || event.ctrlKey) return;
      const now = performance.now();
      if (now - lastTouchAt.current < 500 || now - lastDownAt.current < 30) return;
      lastDownAt.current = now;
      event.preventDefault();
      event.stopPropagation();
      suppressNextClick.current = true;
      if (open) {
        dragRef.current = null;
        onClose();
      } else {
        dragRef.current = { x: event.clientX, y: event.clientY, at: now };
        onOpen("pointer");
      }
    },
    [disabled, open, onOpen, onClose],
  );

  const onPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => handlePrimaryDown(event, event.pointerType),
    [handlePrimaryDown],
  );

  const onMouseDown = useCallback(
    (event: ReactMouseEvent<HTMLElement>) => handlePrimaryDown(event, "mouse"),
    [handlePrimaryDown],
  );

  const onClick = useCallback(
    (event: ReactMouseEvent<HTMLElement>) => {
      event.stopPropagation();
      if (suppressNextClick.current) {
        suppressNextClick.current = false;
        return;
      }
      if (disabled) return;
      if (open) onClose();
      else onOpen(event.detail === 0 ? "keyboard" : "pointer");
    },
    [disabled, open, onOpen, onClose],
  );

  const onKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLElement>) => {
      if (disabled || open || isImeComposing(event)) return;
      if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        event.stopPropagation();
        suppressNextClick.current = false;
        onOpen("keyboard");
      }
    },
    [disabled, open, onOpen],
  );

  return {
    "aria-haspopup": "menu" as const,
    "aria-expanded": open,
    onPointerDown,
    onMouseDown,
    onClick,
    onKeyDown,
  };
}

/**
 * Reusable single-level submenu component powered by computeMenuPosition (mode: "submenu")
 * and createSubmenuIntentTracker (M16: 100ms delay, diagonal safe triangle, 300ms dwell).
 */
export function UkMenuSubmenu({
  id,
  label,
  icon,
  value,
  open,
  disabled = false,
  openedBy = "pointer",
  triggerClassName,
  panelClassName,
  portalContainer,
  onOpen,
  onClose,
  onCloseAll,
  onTriggerHover,
  submenuRectRef,
  children,
}: {
  id: string;
  label: string;
  icon?: ReactNode;
  value?: string;
  open: boolean;
  disabled?: boolean;
  openedBy?: UkMenuOpenMethod;
  triggerClassName?: string;
  panelClassName?: string;
  portalContainer?: Element | null;
  onOpen(method: UkMenuOpenMethod): void;
  onClose(): void;
  onCloseAll?(): void;
  onTriggerHover?(id: string, point: MenuPoint, openFn: () => void): void;
  submenuRectRef?: RefObject<MenuRect | undefined>;
  children: ReactNode;
}): React.JSX.Element {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const subMenuId = useId();
  const typeahead = useMemo(createTypeaheadMatcher, []);
  const [coords, setCoords] = useState<{ left: number; top: number; maxHeight: number; maxWidth: number; from: string; scrollable: boolean }>();

  const focusSubmenuInitial = useCallback((): void => {
    const rows = queryMenuItems(panelRef.current);
    const checked = rows.find((row) => row.getAttribute("aria-checked") === "true");
    const target = checked ?? rows[0];
    if (target) {
      target.dataset.active = "";
      target.focus({ preventScroll: true });
    }
  }, []);

  useLayoutEffect(() => {
    if (!open) {
      if (submenuRectRef && "current" in submenuRectRef) submenuRectRef.current = undefined;
      return;
    }
    const trigger = triggerRef.current;
    const panel = panelRef.current;
    if (!trigger || !panel) return;
    const position = (): void => {
      const parentMenu = trigger.closest<HTMLElement>('[role="menu"]');
      const triggerRect = trigger.getBoundingClientRect();
      const parentRect = parentMenu?.getBoundingClientRect();
      const anchorRect: MenuRect = {
        left: parentRect ? parentRect.left : triggerRect.left,
        right: parentRect ? parentRect.right : triggerRect.right,
        top: triggerRect.top,
        bottom: triggerRect.bottom,
      };
      const panelRect = panel.getBoundingClientRect();
      const placed = computeMenuPosition(
        anchorRect,
        { width: panel.offsetWidth || panelRect.width || 196, height: panel.offsetHeight || panelRect.height || 160 },
        { width: window.innerWidth || 1024, height: window.innerHeight || 768 },
        { mode: "submenu" },
      );
      setCoords({
        left: Math.round(placed.left),
        top: Math.round(placed.top),
        maxHeight: Math.round(placed.maxHeight),
        maxWidth: Math.round(placed.maxWidth),
        from: sideToFromOffset(placed.side),
        scrollable: placed.scrollable,
      });
      if (submenuRectRef && "current" in submenuRectRef) {
        submenuRectRef.current = panelRect.width > 0 && panelRect.height > 0
          ? {
              left: placed.left,
              right: placed.left + (panel.offsetWidth || panelRect.width),
              top: placed.top,
              bottom: placed.top + Math.min(panel.offsetHeight || panelRect.height, placed.maxHeight),
            }
          : undefined;
      }
    };
    position();
    if (openedBy === "keyboard") focusSubmenuInitial();
    window.addEventListener("resize", position);
    return () => window.removeEventListener("resize", position);
  }, [open, openedBy, focusSubmenuInitial, submenuRectRef]);

  useFocusScope(panelRef, {
    kind: "submenu",
    enabled: open,
    initialFocus: openedBy === "keyboard" ? "first" : false,
    returnFocus: triggerRef,
    onEscape: () => {
      onClose();
      triggerRef.current?.focus({ preventScroll: true });
    },
  });

  const handleSubmenuKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (isImeComposing(event) || event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.target instanceof HTMLElement && event.target.closest(FIELD_SELECTOR)) return;
    const { key } = event;
    if (key === "Tab") {
      event.preventDefault();
      event.stopPropagation();
      if (onCloseAll) onCloseAll();
      else onClose();
      return;
    }
    if (key === "ArrowLeft" || key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      triggerRef.current?.focus({ preventScroll: true });
      return;
    }
    const rows = queryMenuItems(panelRef.current);
    if (!rows.length) return;
    const activeIndex = rows.indexOf(document.activeElement as HTMLElement);
    const focusRow = (idx: number): void => {
      rows.forEach((row, i) => {
        if (i === idx) row.dataset.active = "";
        else row.removeAttribute("data-active");
      });
      rows[idx]?.focus({ preventScroll: true });
    };
    if (key === "ArrowDown") {
      event.preventDefault();
      event.stopPropagation();
      focusRow((activeIndex + 1) % rows.length);
    } else if (key === "ArrowUp") {
      event.preventDefault();
      event.stopPropagation();
      focusRow(activeIndex <= 0 ? rows.length - 1 : activeIndex - 1);
    } else if (key === "Home") {
      event.preventDefault();
      event.stopPropagation();
      focusRow(0);
    } else if (key === "End") {
      event.preventDefault();
      event.stopPropagation();
      focusRow(rows.length - 1);
    } else if (key === "Enter" || key === " ") {
      if (activeIndex >= 0) {
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) rows[activeIndex].click();
      }
    } else if (key.length === 1 && !/\s/u.test(key)) {
      const next = typeahead.match(
        key,
        rows.map((row) => ({
          label: row.getAttribute("aria-label") ?? row.textContent ?? "",
          id: row.dataset.commandId ?? row.id,
          find: row.dataset.find,
        })),
        activeIndex,
      );
      if (next >= 0) {
        event.preventDefault();
        event.stopPropagation();
        focusRow(next);
      }
    }
  };

  const host = portalContainer ?? (typeof document !== "undefined" ? document.body : null);

  return (
    <div
      className="sidebar-menu__sub uk-menu__sub"
      onPointerMove={(event) => {
        if (disabled || event.pointerType === "touch") return;
        onTriggerHover?.(id, { x: event.clientX, y: event.clientY }, () => onOpen("pointer"));
      }}
      onMouseEnter={(event) => {
        if (disabled) return;
        onTriggerHover?.(id, { x: event.clientX, y: event.clientY }, () => onOpen("pointer"));
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        role="menuitem"
        tabIndex={-1}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? subMenuId : undefined}
        disabled={disabled}
        className={["uk-menu__item", triggerClassName].filter(Boolean).join(" ")}
        onClick={(event) => {
          event.stopPropagation();
          if (disabled) return;
          if (open) onClose();
          else onOpen(event.detail === 0 ? "keyboard" : "pointer");
        }}
        onKeyDown={(event) => {
          if (disabled || isImeComposing(event)) return;
          if (event.key === "ArrowRight") {
            event.preventDefault();
            event.stopPropagation();
            if (open) focusSubmenuInitial();
            else onOpen("keyboard");
          } else if (event.key === "ArrowLeft" && open) {
            event.preventDefault();
            event.stopPropagation();
            onClose();
          }
        }}
      >
        {icon ? <span className="uk-menu__icon">{icon}</span> : null}
        <span className="uk-menu__item-label sidebar-menu__label">{label}</span>
        <span className="uk-menu__end">
          {value ? <span>{value}</span> : null}
          <span className="uk-menu__chevron"><UkMenuChevronIcon /></span>
        </span>
      </button>
      {open && host
        ? createPortal(
            <div
              id={subMenuId}
              ref={panelRef}
              tabIndex={-1}
              role="menu"
              aria-label={label}
              data-uk-submenu=""
              data-managed-active=""
              data-instant={openedBy === "keyboard" ? "" : undefined}
              className={["uk-menu", "uk-menu--submenu", panelClassName].filter(Boolean).join(" ")}
              style={{
                left: coords ? `${coords.left}px` : undefined,
                top: coords ? `${coords.top}px` : undefined,
                maxHeight: coords ? `${coords.maxHeight}px` : undefined,
                maxWidth: coords ? `${coords.maxWidth}px` : undefined,
                overflowY: coords?.scrollable ? "auto" : undefined,
                ...(coords ? ({ "--from": coords.from } as CSSProperties) : undefined),
              }}
              onPointerMove={(event) => {
                const target = event.target instanceof Element ? event.target.closest<HTMLElement>(ITEM_SELECTOR) : null;
                if (!target || target.matches(':disabled, [aria-disabled="true"]')) return;
                for (const row of queryMenuItems(panelRef.current)) {
                  if (row === target) row.dataset.active = "";
                  else row.removeAttribute("data-active");
                }
              }}
              onContextMenu={(event) => event.preventDefault()}
              onKeyDown={handleSubmenuKeyDown}
            >
              {children}
            </div>,
            host,
          )
        : null}
    </div>
  );
}

/**
 * Shared ELO menu component (M14–M19, F10–F14, F22, ui-kit).
 * Supports both declarative sections/items (including menu-engine `resolveMenu` output)
 * and custom children while sharing positioning, submenu intent, keyboard navigation,
 * typeahead, outside-click swallow, and focus restoration.
 */
export function UkMenu({
  open,
  label,
  id,
  className,
  style,
  anchor,
  point,
  align = "start",
  maxHeight = 480,
  openedBy = "pointer",
  initialFocus = "checked",
  returnFocus,
  portalContainer,
  ignoreOutsideRefs,
  swallowOutsideClick = true,
  closeOnResize = true,
  closeOnScroll = false,
  sections,
  items,
  children,
  dataAttributes,
  onClose,
}: UkMenuProps): React.JSX.Element | null {
  const menuRef = useRef<HTMLDivElement>(null);
  const generatedId = useId();
  const menuId = id ?? generatedId;
  const [activeSubmenu, setActiveSubmenu] = useState<{ id: string; method: UkMenuOpenMethod } | null>(null);
  const submenuRectRef = useRef<MenuRect | undefined>(undefined);
  const tracker = useMemo(createSubmenuIntentTracker, []);
  const typeahead = useMemo(createTypeaheadMatcher, []);
  const [placed, setPlaced] = useState<{
    left: number;
    top: number;
    maxWidth: number;
    maxHeight: number;
    scrollable: boolean;
    from: string;
  }>();

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const resolvedSections = useMemo<readonly UkMenuSection[]>(() => {
    const source = sections ?? (items ? [{ id: "default", items }] : []);
    return source.filter((section) => section.items.length > 0);
  }, [sections, items]);

  const dismiss = useCallback(
    (reason: UkMenuCloseReason, restore = false) => {
      tracker.cancel();
      typeahead.reset();
      setActiveSubmenu(null);
      if (restore) {
        const target = resolveReturnTarget(returnFocus, anchor);
        target?.focus({ preventScroll: true });
      }
      onCloseRef.current(reason);
    },
    [tracker, typeahead, returnFocus, anchor],
  );

  // Reset transient submenu state when closed.
  useEffect(() => {
    if (!open) {
      tracker.cancel();
      typeahead.reset();
      setActiveSubmenu(null);
      setPlaced(undefined);
    }
    return () => tracker.cancel();
  }, [open, tracker, typeahead]);

  const updateActiveAttr = useCallback((target: HTMLElement | null) => {
    const rows = queryMenuItems(menuRef.current);
    for (const row of rows) {
      if (row === target) row.dataset.active = "";
      else row.removeAttribute("data-active");
    }
  }, []);

  // M17: measure and position with computeMenuPosition (4px button gap, 0px pointer gap, >=5px edge margin).
  useLayoutEffect(() => {
    if (!open) return;
    const menu = menuRef.current;
    if (!menu) return;
    const compute = (): void => {
      const targetAnchor = point ?? resolveAnchorRect(anchor);
      if (!targetAnchor) return;
      const rect = menu.getBoundingClientRect();
      const size = {
        width: menu.offsetWidth || rect.width || 180,
        height: menu.offsetHeight || rect.height || 120,
      };
      const viewport = {
        width: window.innerWidth || document.documentElement.clientWidth || 1024,
        height: window.innerHeight || document.documentElement.clientHeight || 768,
      };
      const mode = point ? "pointer" : "button";
      const next = computeMenuPosition(targetAnchor, size, viewport, { mode, align, maxHeight });
      setPlaced({
        left: Math.round(next.left),
        top: Math.round(next.top),
        maxWidth: Math.round(next.maxWidth),
        maxHeight: Math.round(next.maxHeight),
        scrollable: next.scrollable,
        from: sideToFromOffset(next.side),
      });
    };
    compute();
    const raf = typeof window.requestAnimationFrame === "function" ? window.requestAnimationFrame(compute) : undefined;
    if (!closeOnResize) {
      window.addEventListener("resize", compute);
    }
    return () => {
      if (raf !== undefined) window.cancelAnimationFrame(raf);
      if (!closeOnResize) {
        window.removeEventListener("resize", compute);
      }
    };
  }, [open, point?.x, point?.y, anchor, align, maxHeight, closeOnResize, resolvedSections.length]);

  // Initial focus management on open.
  const focusedForOpen = useRef(false);
  useLayoutEffect(() => {
    if (!open) {
      focusedForOpen.current = false;
      return;
    }
    if (focusedForOpen.current || initialFocus === false) return;
    const menu = menuRef.current;
    if (!menu) return;
    focusedForOpen.current = true;
    if (initialFocus === "menu") {
      menu.focus({ preventScroll: true });
      return;
    }
    const rows = queryMenuItems(menu);
    const preferred = initialFocus === "checked" ? rows.find((row) => row.getAttribute("aria-checked") === "true") : undefined;
    const target = preferred ?? rows[0];
    if (target) {
      updateActiveAttr(target);
      target.focus({ preventScroll: true });
    } else {
      menu.focus({ preventScroll: true });
    }
  }, [open, initialFocus, updateActiveAttr]);

  // Register with app-wide focus scope stack so Escape / focus restoration stay coordinated.
  const returnFocusRef = useMemo<RefObject<HTMLElement | null> | false | undefined>(() => {
    if (returnFocus === false) return false;
    if (returnFocus && "current" in returnFocus) return returnFocus;
    if (anchor && "current" in anchor) return anchor;
    return undefined;
  }, [returnFocus, anchor]);

  useFocusScope(menuRef, {
    kind: "menu",
    enabled: open,
    initialFocus: false,
    returnFocus: returnFocusRef,
    onEscape: () => {
      if (activeSubmenu) {
        setActiveSubmenu(null);
        return;
      }
      dismiss("escape", true);
    },
  });

  // M18: outside click swallow, window blur, resize, and optional scroll dismissal.
  useEffect(() => {
    if (!open) return;
    const isInside = (target: EventTarget | null): boolean => {
      if (!(target instanceof Node)) return false;
      if (menuRef.current?.contains(target)) return true;
      if (target instanceof Element && target.closest("[data-uk-submenu]")) return true;
      if (ignoreOutsideRefs?.some((ref) => ref.current?.contains(target))) return true;
      if (anchor && "current" in anchor && anchor.current?.contains(target)) return true;
      return false;
    };
    let lastPointerDownAt = -Infinity;
    const onOutsidePress = (event: Event): void => {
      if (isInside(event.target)) return;
      if (event.type === "pointerdown") {
        lastPointerDownAt = performance.now();
        if (swallowOutsideClick) swallowOutsidePointerDown(event);
      } else if (event.type === "mousedown" && performance.now() - lastPointerDownAt < 50) {
        return;
      }
      dismiss("outside", false);
    };
    const onBlur = (): void => dismiss("blur", false);
    const onResize = (): void => {
      if (closeOnResize) dismiss("resize", false);
    };
    const onScroll = (event: Event): void => {
      if (!closeOnScroll) return;
      if (isInside(event.target)) return;
      dismiss("outside", false);
    };
    document.addEventListener("pointerdown", onOutsidePress, true);
    document.addEventListener("mousedown", onOutsidePress, true);
    window.addEventListener("blur", onBlur);
    if (closeOnResize) window.addEventListener("resize", onResize);
    if (closeOnScroll) window.addEventListener("scroll", onScroll, true);
    return () => {
      document.removeEventListener("pointerdown", onOutsidePress, true);
      document.removeEventListener("mousedown", onOutsidePress, true);
      window.removeEventListener("blur", onBlur);
      if (closeOnResize) window.removeEventListener("resize", onResize);
      if (closeOnScroll) window.removeEventListener("scroll", onScroll, true);
    };
  }, [open, anchor, ignoreOutsideRefs, swallowOutsideClick, closeOnResize, closeOnScroll, dismiss]);

  // M15: keyboard navigation (arrows wrap, Home/End, ArrowRight/Left, Enter/Space, Escape, Tab, 500ms typeahead).
  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (isImeComposing(event)) return;
    if (event.target instanceof HTMLElement && event.target.closest(FIELD_SELECTOR)) return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const { key } = event;
    if (key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat) return;
      if (activeSubmenu) {
        setActiveSubmenu(null);
      } else {
        dismiss("escape", true);
      }
      return;
    }
    if (key === "Tab") {
      event.preventDefault();
      event.stopPropagation();
      dismiss("tab", true);
      return;
    }
    const rows = queryMenuItems(menuRef.current);
    if (!rows.length) return;
    const activeIndex = rows.indexOf(document.activeElement as HTMLElement);
    const focusAt = (idx: number): void => {
      const target = rows[idx];
      if (!target) return;
      updateActiveAttr(target);
      target.focus({ preventScroll: true });
      target.scrollIntoView?.({ block: "nearest" });
    };
    if (key === "ArrowDown") {
      event.preventDefault();
      event.stopPropagation();
      focusAt((activeIndex + 1) % rows.length);
    } else if (key === "ArrowUp") {
      event.preventDefault();
      event.stopPropagation();
      focusAt(activeIndex <= 0 ? rows.length - 1 : activeIndex - 1);
    } else if (key === "Home") {
      event.preventDefault();
      event.stopPropagation();
      focusAt(0);
    } else if (key === "End") {
      event.preventDefault();
      event.stopPropagation();
      focusAt(rows.length - 1);
    } else if (key === "Enter" || key === " ") {
      if (activeIndex >= 0) {
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) rows[activeIndex].click();
      }
    } else if (key === "ArrowRight") {
      const current = rows[activeIndex];
      if (current?.getAttribute("aria-haspopup") === "menu") {
        event.preventDefault();
        event.stopPropagation();
        current.click();
      }
    } else if (key.length === 1 && !/\s/u.test(key)) {
      const next = typeahead.match(
        key,
        rows.map((row) => ({
          label: row.getAttribute("aria-label") ?? row.textContent ?? "",
          id: row.dataset.commandId ?? row.id,
          find: row.dataset.find,
        })),
        activeIndex,
      );
      if (next >= 0) {
        event.preventDefault();
        event.stopPropagation();
        focusAt(next);
      }
    }
  };

  // M19: action/radio closes first then runs callback; check/switch stays open and toggles.
  const selectItem = (item: UkMenuItem): void => {
    if (item.disabled) return;
    if (item.kind === "check") {
      item.onSelect?.(!item.checked);
      return;
    }
    dismiss("select", false);
    item.onSelect?.();
  };

  const renderDeclarativeItem = (item: UkMenuItem, allowSubmenu: boolean): ReactNode => {
    const hasSubmenu = allowSubmenu && item.items && item.items.length > 0;
    if (hasSubmenu && item.items) {
      return (
        <UkMenuSubmenu
          key={item.id}
          id={item.id}
          label={item.label}
          icon={item.icon}
          value={item.value}
          open={activeSubmenu?.id === item.id}
          disabled={item.disabled}
          openedBy={activeSubmenu?.id === item.id ? activeSubmenu.method : "pointer"}
          portalContainer={portalContainer}
          submenuRectRef={submenuRectRef}
          onOpen={(method) => setActiveSubmenu({ id: item.id, method })}
          onClose={() => setActiveSubmenu((cur) => (cur?.id === item.id ? null : cur))}
          onCloseAll={() => dismiss("tab", true)}
          onTriggerHover={(subId, pt, openSub) => {
            tracker.hover(subId, pt, openSub, activeSubmenu && activeSubmenu.id !== subId ? submenuRectRef.current : undefined);
          }}
        >
          {item.items.map((sub) => renderDeclarativeItem(sub, false))}
        </UkMenuSubmenu>
      );
    }

    const role = item.kind === "radio" ? "menuitemradio" : item.kind === "check" ? "menuitemcheckbox" : "menuitem";
    const classes = ["uk-menu__item", item.danger ? "uk-menu__item--danger" : undefined].filter(Boolean).join(" ");

    return (
      <button
        key={item.id}
        type="button"
        role={role}
        tabIndex={-1}
        className={classes}
        disabled={item.disabled}
        aria-checked={item.kind === "radio" || item.kind === "check" ? Boolean(item.checked) : undefined}
        aria-label={item.label}
        title={item.title}
        data-command-id={item.id}
        data-find={item.find}
        onPointerMove={(event) => {
          if (item.disabled || event.pointerType === "touch") return;
          updateActiveAttr(event.currentTarget);
          if (activeSubmenu) {
            tracker.hover(
              item.id,
              { x: event.clientX, y: event.clientY },
              () => setActiveSubmenu(null),
              submenuRectRef.current,
            );
          }
        }}
        onClick={(event) => {
          event.stopPropagation();
          selectItem(item);
        }}
      >
        {item.icon ? <span className="uk-menu__icon">{item.icon}</span> : null}
        <span className="uk-menu__item-label">{item.label}</span>
        {item.kind === "check" ? (
          <span className="uk-menu__end">
            <span className="uk-menu__switch" aria-checked={Boolean(item.checked)} aria-hidden="true" />
          </span>
        ) : item.kind === "radio" && item.checked ? (
          <span className="uk-menu__check" aria-hidden="true">
            <UkMenuCheckIcon />
          </span>
        ) : item.shortcut ? (
          <kbd className="uk-menu__key" aria-hidden="true">{item.shortcut}</kbd>
        ) : null}
      </button>
    );
  };

  if (!open) return null;
  const host = portalContainer ?? (typeof document !== "undefined" ? document.body : null);
  if (!host) return null;

  const menuStyle: CSSProperties = {
    ...style,
    ...(placed
      ? {
          left: `${placed.left}px`,
          top: `${placed.top}px`,
          maxWidth: `${placed.maxWidth}px`,
          maxHeight: `${placed.maxHeight}px`,
          overflowY: placed.scrollable ? "auto" : undefined,
          ["--from" as string]: placed.from,
        }
      : point
        ? { left: `${point.x}px`, top: `${point.y}px` }
        : undefined),
  };

  return createPortal(
    <div
      id={menuId}
      ref={menuRef}
      tabIndex={-1}
      role="menu"
      aria-label={label}
      data-managed-active=""
      data-instant={openedBy === "keyboard" ? "" : undefined}
      {...dataAttributes}
      className={["uk-menu", className].filter(Boolean).join(" ")}
      style={menuStyle}
      onClick={(event) => event.stopPropagation()}
      onContextMenu={(event) => event.preventDefault()}
      onPointerMove={(event) => {
        if (event.pointerType !== "touch") tracker.move({ x: event.clientX, y: event.clientY });
        const row = event.target instanceof Element ? event.target.closest<HTMLElement>(ITEM_SELECTOR) : null;
        if (row && row.closest('[role="menu"]') === menuRef.current && !row.matches(':disabled, [aria-disabled="true"]')) {
          updateActiveAttr(row);
        }
      }}
      onPointerLeave={() => {
        if (!activeSubmenu) updateActiveAttr(null);
      }}
      onKeyDown={handleKeyDown}
    >
      {children ??
        resolvedSections.map((section, sectionIndex) => (
          <Fragment key={section.id ?? sectionIndex}>
            {sectionIndex > 0 ? <div className="uk-menu__sep" role="separator" /> : null}
            {section.label ? <div className="uk-menu__label">{section.label}</div> : null}
            {section.items.map((item) => renderDeclarativeItem(item, true))}
          </Fragment>
        ))}
    </div>,
    host,
  );
}
