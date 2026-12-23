import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { SettingsIcon, type SettingsIconName } from "./settings-icons";

export interface SettingsMenuItem {
  text: string;
  icon?: SettingsIconName;
  danger?: boolean;
  /** Draws a separator above the item. */
  separated?: boolean;
  onSelect(): void;
}

const MENU_GAP = 6;
const VIEWPORT_MARGIN = 12;

/**
 * A row's ⋯ menu. Rendered in a portal so `.settings-box` (`overflow: hidden`) never clips it or
 * scrolls row titles out of view when focus moves into the menu. A click outside closes it; Escape
 * closes it and returns to its button without reaching the settings page (whose Escape would leave
 * the page). Arrow keys come from menu-keys.
 */
export function SettingsMenu({ label, items }: { label: string; items: readonly SettingsMenuItem[] }): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState<{ top: number; left: number }>();
  const root = useRef<HTMLSpanElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const focusedForOpen = useRef(false);

  useLayoutEffect(() => {
    if (!open) {
      setCoords(undefined);
      focusedForOpen.current = false;
      return;
    }
    const updatePosition = (): void => {
      const trigger = buttonRef.current;
      const menu = menuRef.current;
      if (!trigger || !menu) return;
      const rect = trigger.getBoundingClientRect();
      const menuRect = menu.getBoundingClientRect();
      const width = menuRect.width || 190;
      const height = menuRect.height || 0;
      const viewportWidth = window.innerWidth || document.documentElement.clientWidth || 1024;
      const viewportHeight = window.innerHeight || document.documentElement.clientHeight || 768;

      let left = rect.right - width;
      left = Math.max(VIEWPORT_MARGIN, Math.min(left, viewportWidth - width - VIEWPORT_MARGIN));

      let top = rect.bottom + MENU_GAP;
      if (height > 0 && top + height > viewportHeight - VIEWPORT_MARGIN) {
        const above = rect.top - height - MENU_GAP;
        top = above >= VIEWPORT_MARGIN ? above : Math.max(VIEWPORT_MARGIN, viewportHeight - height - VIEWPORT_MARGIN);
      }
      setCoords({ top, left });
    };
    updatePosition();
    const raf = window.requestAnimationFrame(updatePosition);
    return () => window.cancelAnimationFrame(raf);
  }, [open, items.length]);

  useEffect(() => {
    if (!open) return;
    const close = (event: PointerEvent): void => {
      const target = event.target as Node | null;
      if (root.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const closeOnViewportChange = (event: Event): void => {
      if (event.type === "scroll" && event.target instanceof Node && menuRef.current?.contains(event.target)) return;
      setOpen(false);
    };
    window.addEventListener("pointerdown", close, true);
    window.addEventListener("resize", closeOnViewportChange);
    window.addEventListener("scroll", closeOnViewportChange, true);
    return () => {
      window.removeEventListener("pointerdown", close, true);
      window.removeEventListener("resize", closeOnViewportChange);
      window.removeEventListener("scroll", closeOnViewportChange, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open || !coords || focusedForOpen.current) return;
    focusedForOpen.current = true;
    menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus({ preventScroll: true });
  }, [open, coords]);

  const handleEscape = (event: React.KeyboardEvent): void => {
    if (event.key !== "Escape" || !open || event.nativeEvent.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    setOpen(false);
    buttonRef.current?.focus({ preventScroll: true });
  };

  const portalHost = open ? (root.current?.closest(".settings-screen") ?? document.body) : null;
  const menuNode = open ? (
    <div
      ref={menuRef}
      className="settings-menu settings-menu--portal"
      role="menu"
      aria-label={label}
      style={coords ? { top: `${coords.top}px`, left: `${coords.left}px` } : { visibility: "hidden" }}
      onClick={(event) => event.stopPropagation()}
      onKeyDown={handleEscape}
    >
      {items.map((item) => (
        <div key={item.text} className="settings-menu__item">
          {item.separated ? <hr /> : null}
          <button type="button" role="menuitem" className={item.danger ? "danger" : ""} onClick={() => { setOpen(false); item.onSelect(); }}>
            {item.icon ? <SettingsIcon name={item.icon} /> : null}{item.text}
          </button>
        </div>
      ))}
    </div>
  ) : null;

  return (
    <span className="settings-menu-anchor" ref={root} onClick={(event) => event.stopPropagation()} onKeyDown={handleEscape}>
      <button
        ref={buttonRef}
        type="button"
        className={`settings-icon-button${open ? " active" : ""}`}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <SettingsIcon name="more" />
      </button>
      {portalHost && menuNode ? createPortal(menuNode, portalHost) : null}
    </span>
  );
}
