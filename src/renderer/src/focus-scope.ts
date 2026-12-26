import { type RefObject, useLayoutEffect, useRef } from "react";

type FocusKind = "modal" | "popover" | "submenu" | "menu" | "palette";
type Target = RefObject<HTMLElement | null>;
interface FocusScopeOptions {
  kind: FocusKind;
  onEscape(): void;
  enabled?: boolean;
  /** Let a top-level page open the palette while it owns the other shortcuts. */
  allowCommandPalette?: boolean;
  initialFocus?: "root" | "first" | false | Target;
  returnFocus?: Target | false;
  /** A different menu can replace the contents of the same portal. */
  focusKey?: string;
}

interface FocusScope extends Pick<FocusScopeOptions, "kind" | "onEscape" | "allowCommandPalette"> {
  root: HTMLElement;
  focused: HTMLElement;
  returnTo: HTMLElement | null;
}

const nestedDialog = '[role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"], dialog[open]';
const controls = 'button, input:not([type="hidden"]), select, textarea, summary, [href], [contenteditable="true"], [tabindex]';

function available(element: HTMLElement): boolean {
  return !element.matches(':disabled, [aria-disabled="true"]')
    && !element.closest('[hidden], [inert], [aria-hidden="true"]')
    && (element.checkVisibility?.({ visibilityProperty: true }) ?? true);
}

function edge(root: HTMLElement, last = false): HTMLElement | undefined {
  const list = root.querySelectorAll<HTMLElement>(controls);
  // Only test visibility up to the first usable control at this edge, even on large settings pages.
  for (let i = last ? list.length - 1 : 0; i >= 0 && i < list.length; i += last ? -1 : 1) {
    const element = list[i];
    if (element.tabIndex < 0 || !available(element)) continue;
    // In a native radio group only the checked option is a Tab stop. Arrow keys
    // still move to the other options, including in forms that reuse a group name.
    if (element instanceof HTMLInputElement && element.type === "radio" && element.name && !element.checked) {
      const selected = root.querySelectorAll<HTMLInputElement>('input[type="radio"]:checked');
      if ([...selected].some(input => input.form === element.form && input.name === element.name && available(input))) continue;
    }
    return element;
  }
  return undefined;
}

function containTab(root: HTMLElement, event: KeyboardEvent): void {
  const current = document.activeElement;
  if (root.contains(current) && current !== root && current !== edge(root, !event.shiftKey)) return;
  event.preventDefault();
  (edge(root, event.shiftKey) ?? root).focus();
}

/** Portals share one keyboard owner. Only mounted, interactive layers participate. */
class FocusScopeStack {
  private readonly scopes: FocusScope[] = [];

  current(): FocusScope | undefined {
    for (let i = this.scopes.length - 1; i >= 0; i--) {
      const scope = this.scopes[i];
      if (scope.root.isConnected && !scope.root.closest("[inert], [hidden]")) return scope;
    }
    return undefined;
  }

  private readonly onFocus = (event: FocusEvent): void => {
    const scope = this.current();
    const target = event.target;
    if (!scope || !(target instanceof HTMLElement)) return;
    if (scope.root.contains(target)) scope.focused = target;
    else if (target.closest(".xterm")) {
      // A delayed terminal activation must not take the next character from a popup.
      const previous = scope.focused;
      (scope.root.contains(previous) && available(previous) ? previous : edge(scope.root) ?? scope.root)
        .focus({ preventScroll: true });
    }
  };

  private readonly onKey = (event: KeyboardEvent): void => {
    if (event.currentTarget === window && event.target !== window) return;
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
    if (event.key !== "Tab" && event.key !== "Escape") return;
    const scope = this.current();
    if (!scope) return;
    // Unregistered page-local dialogs still handle their own Escape. Listen in bubble phase
    // so inline edits, shortcut recorders and IME controls can consume it first.
    const nested = scope.kind === "modal"
      ? [...scope.root.querySelectorAll<HTMLElement>(nestedDialog)].filter(available).at(-1)
      : undefined;
    if (event.key === "Tab") {
      if (!event.altKey && !event.metaKey && !event.ctrlKey) containTab(nested ?? scope.root, event);
    } else if (!nested) {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!event.repeat) scope.onEscape();
    }
  };

  push(scope: FocusScope): () => void {
    if (!this.scopes.length) {
      window.addEventListener("focusin", this.onFocus, true);
      document.addEventListener("keydown", this.onKey);
      window.addEventListener("keydown", this.onKey);
    }
    this.scopes.push(scope);
    return () => {
      const index = this.scopes.indexOf(scope);
      const child = this.scopes[index + 1];
      this.scopes.splice(index, 1);
      if (!this.scopes.length) {
        window.removeEventListener("focusin", this.onFocus, true);
        document.removeEventListener("keydown", this.onKey);
        window.removeEventListener("keydown", this.onKey);
      }
      // When a parent and a portalled submenu close together, pass the original return
      // target on to the child. Never undo a command's explicit transfer of focus.
      if (child) {
        if (child.returnTo === document.body || scope.root.contains(child.returnTo)) child.returnTo = scope.returnTo;
        return;
      }
      const active = document.activeElement;
      if (active && active !== document.body && !scope.root.contains(active)) return;
      const target = scope.returnTo;
      if (target?.isConnected && available(target)) target.focus({ preventScroll: true });
    };
  }
}

const stack = new FocusScopeStack();

export function canFocusTerminal(): boolean {
  return !stack.current();
}

export function allowsAppShortcut(shortcut?: "togglePalette"): boolean {
  const scope = stack.current();
  if (!scope) return true;
  if (shortcut !== "togglePalette") return false;
  if (scope.kind === "palette") return true;
  if (!scope.allowCommandPalette) return false;
  // Page-local dialogs, menus and shortcut recorders can appear without pushing a scope.
  const blockers = scope.root.querySelectorAll<HTMLElement>(`${nestedDialog}, [role="menu"], [data-block-command-palette]`);
  return ![...blockers].some(available);
}

export function focusedMenu(): HTMLElement | undefined {
  const scope = stack.current();
  return scope?.kind === "menu" || scope?.kind === "submenu" ? scope.root : undefined;
}

export function useFocusScope(root: Target, options: FocusScopeOptions): void {
  const { kind, enabled = true, focusKey } = options;
  const registration = useRef<{ scope: FocusScope; pop(): void; focusKey?: string } | null>(null);
  useLayoutEffect(() => () => {
    registration.current?.pop();
    registration.current = null;
  }, []);

  // A retained Presence node becomes inert during React's mutation phase. Restore focus
  // in layout, after React has finished preserving the previously focused DOM node.
  useLayoutEffect(() => {
    const element = enabled ? root.current : null;
    const previous = registration.current;
    if (previous && (previous.scope.root !== element || previous.scope.kind !== kind)) {
      previous.pop();
      registration.current = null;
    }
    if (!element) return;
    if (!registration.current) {
      const active = document.activeElement;
      const scope = {
        root: element,
        kind,
        focused: element,
        returnTo: options.returnFocus === false ? null
          : options.returnFocus?.current ?? (active instanceof HTMLElement ? active : null),
        onEscape: options.onEscape,
        allowCommandPalette: options.allowCommandPalette,
      };
      registration.current = { scope, pop: stack.push(scope), focusKey };
    } else {
      registration.current.scope.onEscape = options.onEscape;
      registration.current.scope.allowCommandPalette = options.allowCommandPalette;
      if (registration.current.focusKey === focusKey) return;
      registration.current.focusKey = focusKey;
    }
    const initial = options.initialFocus ?? "root";
    if (!initial || stack.current()?.root !== element) return;
    const target = initial === "root" ? element : initial === "first" ? edge(element) : initial.current;
    (target ?? element).focus({ preventScroll: true });
  });
}
