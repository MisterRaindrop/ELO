import { isImeComposing } from "./feel";
import { focusedMenu } from "./focus-scope";
import { createTypeaheadMatcher } from "./menu";

const MENU = '[role="menu"]';
const ITEMS = '[role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"]';
const HIDDEN = '[inert], [hidden], [aria-hidden="true"]';
const FIELDS = "input, textarea, select, [contenteditable]:not([contenteditable='false'])";

export interface MenuKeyHooks {
  onOpenSubmenu?(item: HTMLElement, menu: HTMLElement): void;
  onCloseSubmenu?(menu: HTMLElement): void;
  onClose?(menu: HTMLElement): void;
  onCloseAll?(menu: HTMLElement): void;
}

function activeLayer() {
  const focused = document.activeElement;
  if (!(focused instanceof HTMLElement) || focused.closest(FIELDS)) return;
  const inside = focused.closest<HTMLElement>(MENU);
  const expanded = focused.getAttribute("aria-expanded") === "true";
  if (!inside && !expanded) return;
  const controls = focused.getAttribute("aria-controls");
  const controlled = controls && document.getElementById(controls);
  if (!inside && controlled && !controlled.matches(MENU)) return;
  const menu =
    focusedMenu() ??
    inside ??
    (controlled || undefined) ??
    [...document.querySelectorAll<HTMLElement>(MENU)]
      .filter((candidate) => !candidate.closest(HIDDEN) && candidate.getClientRects().length > 0)
      .at(-1);
  if (!menu || menu.closest(HIDDEN) || (!menu.contains(focused) && !expanded)) return;
  return { focused, menu };
}

function items(menu: HTMLElement): HTMLElement[] {
  return [...menu.querySelectorAll<HTMLElement>(ITEMS)].filter(
    (item) =>
      item.closest(MENU) === menu &&
      !item.closest(HIDDEN) &&
      !item.matches(':disabled, [aria-disabled="true"], [data-menu-header]') &&
      (item.checkVisibility?.({ visibilityProperty: true }) ?? true),
  );
}

function openerFor(menu: HTMLElement): HTMLElement | undefined {
  const openers = [...document.querySelectorAll<HTMLElement>('[aria-expanded="true"]')].filter(
    (element) => !menu.contains(element) && !element.closest(HIDDEN),
  );
  const linked = openers.find(
    (element) =>
      (menu.id && element.getAttribute("aria-controls") === menu.id) ||
      (element.id && menu.getAttribute("aria-labelledby") === element.id),
  );
  if (linked) return linked;
  const triggers = openers.filter(
    (element) =>
      element.matches('[aria-haspopup="menu"], [aria-haspopup="true"]') && !element.hasAttribute("aria-controls"),
  );
  const nested = triggers.filter((element) => element.matches(ITEMS));
  return nested.length === 1 ? nested[0] : triggers.length === 1 ? triggers[0] : undefined;
}

/** Close registered menus through their existing focus scope so portals, terminal
 * focus restoration and component-specific cleanup still have a single owner. */
function requestDismiss(menu: HTMLElement, opener?: HTMLElement) {
  if (focusedMenu() === menu) {
    menu.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  } else if (opener?.getAttribute("aria-expanded") === "true") {
    opener.focus({ preventScroll: true });
    opener.click();
  }
}

function focusChild(trigger: HTMLElement) {
  if (document.activeElement !== trigger || trigger.getAttribute("aria-expanded") !== "true") return;
  const child = document.getElementById(trigger.getAttribute("aria-controls") ?? "");
  if (!child?.matches(MENU)) return;
  const rows = items(child);
  (rows.find((row) => row.getAttribute("aria-checked") === "true") ?? rows[0])?.focus();
}

function ignore(event: KeyboardEvent) {
  return event.defaultPrevented || isImeComposing(event) || event.metaKey || event.ctrlKey || event.altKey;
}

/** Existing component handlers get first refusal. The optional hooks also support
 * menus that don't register a focus scope or use a button as their opener. */
export function installMenuKeys(hooks: MenuKeyHooks = {}): () => void {
  const matcher = createTypeaheadMatcher();
  let typeaheadMenu: HTMLElement | undefined;

  // Tab must precede focus-scope's edge trap. Never turn a menu Tab into a modal Escape.
  const onTab = (event: KeyboardEvent): void => {
    if (event.key !== "Tab" || ignore(event)) return;
    const layer = activeLayer();
    if (!layer) return;
    const { menu } = layer;
    const opener = openerFor(menu);
    if (!hooks.onCloseAll && !hooks.onClose && !opener && focusedMenu() !== menu) return;
    matcher.reset();
    event.preventDefault();
    event.stopPropagation();
    const parent = opener?.closest<HTMLElement>(MENU) ?? menu.parentElement?.closest<HTMLElement>(MENU);
    if (hooks.onCloseAll) {
      hooks.onCloseAll(menu);
      (parent ? openerFor(parent) : opener)?.focus({ preventScroll: true });
      return;
    }
    if (parent && hooks.onCloseSubmenu) hooks.onCloseSubmenu(menu);
    else if (!parent && hooks.onClose) hooks.onClose(menu);
    else requestDismiss(menu, opener);
    // A portalled submenu can take a React commit to yield its focus scope.
    if (parent)
      queueMicrotask(() => {
        if (!parent.isConnected || parent.closest(HIDDEN)) return;
        if (hooks.onClose) hooks.onClose(parent);
        else requestDismiss(parent, openerFor(parent));
      });
  };

  const onKeyDown = (event: KeyboardEvent): void => {
    if (ignore(event)) return;
    const { key } = event;
    const printable = key.length === 1 && !/\s/u.test(key);
    if (
      !printable &&
      !["ArrowDown", "ArrowUp", "ArrowRight", "ArrowLeft", "Home", "End", "Enter", " ", "Escape"].includes(key)
    )
      return;
    const layer = activeLayer();
    if (!layer) return;
    const { menu, focused } = layer;
    if (!printable || menu !== typeaheadMenu) matcher.reset();
    typeaheadMenu = menu;

    if (key === "Escape" || key === "ArrowLeft") {
      const opener = openerFor(menu);
      const child = opener?.matches(ITEMS) || !!menu.parentElement?.closest(MENU);
      if (key === "ArrowLeft" && !child) return;
      const close = child ? hooks.onCloseSubmenu : hooks.onClose;
      if (!close && !opener) return;
      event.preventDefault();
      if (event.repeat) return;
      if (close) {
        close(menu);
        opener?.focus({ preventScroll: true });
      } else requestDismiss(menu, opener);
      return;
    }

    const list = items(menu);
    if (!list.length) return;
    const at = list.indexOf(focused);
    if (key === "Enter" || key === " " || key === "ArrowRight") {
      if (at < 0) return;
      const submenu = focused.matches('[aria-haspopup="menu"], [aria-haspopup="true"]');
      if (key === "ArrowRight" && !submenu) return;
      event.preventDefault();
      if (event.repeat) return;
      if (!submenu) return focused.click();
      if (hooks.onOpenSubmenu) hooks.onOpenSubmenu(focused, menu);
      else if (focused.getAttribute("aria-expanded") !== "true") focused.click();
      // Let the button's own handler mount a linked child and choose focus first.
      queueMicrotask(() => focusChild(focused));
      return;
    }

    let next: number;
    switch (key) {
      case "Home":
        next = 0;
        break;
      case "End":
        next = list.length - 1;
        break;
      case "ArrowDown":
        next = (at + 1) % list.length;
        break;
      case "ArrowUp":
        next = at <= 0 ? list.length - 1 : at - 1;
        break;
      default:
        next = matcher.match(
          key,
          list.map((item) => ({
            label: item.getAttribute("aria-label") ?? item.textContent ?? "",
            id: item.dataset.commandId ?? item.id,
            find: item.dataset.find,
          })),
          at,
        );
    }
    if (next < 0) return;
    event.preventDefault();
    list[next].focus();
  };

  window.addEventListener("keydown", onTab, true);
  window.addEventListener("keydown", onKeyDown);
  return () => {
    window.removeEventListener("keydown", onTab, true);
    window.removeEventListener("keydown", onKeyDown);
  };
}
