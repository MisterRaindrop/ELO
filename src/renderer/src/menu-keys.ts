import { focusedMenu } from "./focus-scope";

const ITEMS = '[role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"]';

/** The open menu the keyboard drives: the last one shown that is not leaving. */
function openMenu(): HTMLElement | undefined {
  const menus = [...document.querySelectorAll<HTMLElement>('[role="menu"]')]
    .filter((menu) => !menu.closest("[inert]") && menu.getClientRects().length > 0);
  return menus.at(-1);
}

function items(menu: HTMLElement): HTMLElement[] {
  return [...menu.querySelectorAll<HTMLElement>(ITEMS)].filter((item) => item.closest('[role="menu"]') === menu
    && !item.closest('[inert], [hidden], [aria-hidden="true"]') && !item.matches(':disabled, [aria-disabled="true"]'));
}

/**
 * Arrow keys in menus, as on macOS: ↓/↑ move between items (wrapping), Home/End jump to the ends;
 * ⏎ and Space press the item as a button does, and each menu already closes on Esc. Works when
 * focus is in the menu or still on the button that opened it, so text fields keep their arrows.
 */
export function installMenuKeys(): () => void {
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.defaultPrevented || event.isComposing || event.metaKey || event.ctrlKey || event.altKey) return;
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const menu = focusedMenu() ?? openMenu();
    if (!menu) return;
    const focused = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    // A field inside a menu (the workspace picker's path, its host select) keeps its own keys.
    if (focused?.matches("input, textarea, select, [contenteditable]:not([contenteditable='false'])")) return;
    const inMenu = Boolean(focused && menu.contains(focused));
    const onOpener = focused?.getAttribute("aria-expanded") === "true";
    if (!inMenu && !onOpener) return;
    const list = items(menu);
    if (!list.length) return;
    event.preventDefault();
    const at = inMenu ? list.indexOf(focused!) : -1;
    const next = event.key === "Home" ? 0
      : event.key === "End" ? list.length - 1
        : event.key === "ArrowDown" ? (at + 1) % list.length
          : at <= 0 ? list.length - 1 : at - 1;
    list[next].focus();
  };
  window.addEventListener("keydown", onKeyDown);
  return () => window.removeEventListener("keydown", onKeyDown);
}
