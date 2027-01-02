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

const TYPEAHEAD_WINDOW_MS = 450;

function matchByPrefix(list: readonly HTMLElement[], prefix: string, startIndex: number): HTMLElement | undefined {
  for (let offset = 0; offset < list.length; offset += 1) {
    const candidate = list[(startIndex + offset) % list.length];
    const label = (candidate.textContent ?? "").trim().toLocaleLowerCase();
    if (label.startsWith(prefix)) return candidate;
  }
  return undefined;
}

/**
 * Arrow keys and rolling prefix typeahead in menus, as on macOS: ↓/↑ move between items
 * (wrapping), Home/End jump to the ends, printable keys jump by prefix within 450ms;
 * ⏎ and Space press the item as a button does, and each menu already closes on Esc. Works when
 * focus is in the menu or still on the button that opened it, so text fields keep their keys.
 */
export function installMenuKeys(): () => void {
  let typeaheadBuffer = "";
  let typeaheadAt = 0;
  let typeaheadMenu: HTMLElement | null = null;

  const resetTypeahead = (): void => {
    typeaheadBuffer = "";
    typeaheadAt = 0;
    typeaheadMenu = null;
  };

  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.metaKey || event.ctrlKey || event.altKey) return;
    const isNav = ["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key);
    const isTypeahead = !isNav && event.key.length === 1 && !/^\s$/u.test(event.key);
    if (!isNav && !isTypeahead) {
      if (event.key === "Escape" || event.key === "Enter" || event.key === " ") resetTypeahead();
      return;
    }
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
    const at = inMenu ? list.indexOf(focused!) : -1;

    if (isNav) {
      resetTypeahead();
      event.preventDefault();
      const next = event.key === "Home" ? 0
        : event.key === "End" ? list.length - 1
          : event.key === "ArrowDown" ? (at + 1) % list.length
            : at <= 0 ? list.length - 1 : at - 1;
      list[next].focus();
      return;
    }

    const now = Date.now();
    const char = event.key.toLocaleLowerCase();
    if (typeaheadMenu !== menu || now - typeaheadAt > TYPEAHEAD_WINDOW_MS) {
      typeaheadBuffer = "";
    }
    typeaheadMenu = menu;
    typeaheadAt = now;

    const hadPrefix = typeaheadBuffer.length > 0;
    const nextPrefix = typeaheadBuffer + char;
    const start = at >= 0 ? (hadPrefix ? at : (at + 1) % list.length) : 0;
    let match = matchByPrefix(list, nextPrefix, start);
    if (match) {
      typeaheadBuffer = nextPrefix;
    } else if (hadPrefix) {
      typeaheadBuffer = char;
      match = matchByPrefix(list, char, (at + 1) % list.length);
    }
    if (match) {
      event.preventDefault();
      match.focus();
    }
  };
  window.addEventListener("keydown", onKeyDown);
  return () => {
    resetTypeahead();
    window.removeEventListener("keydown", onKeyDown);
  };
}
