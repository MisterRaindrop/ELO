import { useEffect, useRef } from "react";
import type { TerminalSplitDirection } from "../../../shared/contracts";
import { allowsAppShortcut } from "../focus-scope";
import { shownOnScreen } from "../activity/terminal-exposure";
import type { PaneDirection } from "../terminal/split-layout";

export interface PaneShortcutActions {
  splitTerminalPane(direction: TerminalSplitDirection): Promise<void>;
  requestClosePane(): void;
  focusTerminalPane(direction: PaneDirection): void;
  toggleExpandedPane(): void;
  frontTabSplit: boolean;
  toggleChat?(): void;
  closeFrontChatTab(): void;
}

export interface UseAppShortcutsOptions {
  paneActions: PaneShortcutActions;
  boardShown: boolean;
  toggleBoard(): void;
  closeBoard(): void;
  openSearchPage(): void;
  openNewDailyChat(): void;
  requestRuntimeCenter(toggle?: boolean): void;
  togglePalette(): void;
  onSwitchMode?(mode: "chat" | "work"): void;
  onToggleFloatingChat?(): void;
  onOpenSettings?(): void;
}

const ARROW_DIRECTIONS: Record<string, PaneDirection> = {
  ArrowLeft: "left",
  ArrowRight: "right",
  ArrowUp: "up",
  ArrowDown: "down",
};

export type PaneShortcutCommand =
  | { kind: "split"; direction: TerminalSplitDirection }
  | { kind: "close-pane" }
  | { kind: "focus-pane"; direction: PaneDirection }
  | { kind: "toggle-expand" }
  | { kind: "toggle-chat" };

function isMonacoEditorElement(value: EventTarget | null): boolean {
  return value instanceof Element && Boolean(value.closest(".monaco-editor, .monaco-editor .inputarea, textarea.inputarea"));
}

export function editorOwnsShortcut(event: Pick<KeyboardEvent, "target">): boolean {
  return isMonacoEditorElement(event.target) || isMonacoEditorElement(document.activeElement);
}

function hasBlockingModal(): boolean {
  return !allowsAppShortcut() || [...document.querySelectorAll("[aria-modal='true'], .dialog-backdrop, .command-palette-backdrop, .close-pane-backdrop, .bot-modal-backdrop")].some(shownOnScreen);
}

/** Whether the global command-palette chord may handle this key event. */
export function shouldHandleCommandPalette(
  event: Pick<KeyboardEvent, "metaKey" | "ctrlKey" | "shiftKey" | "altKey" | "isComposing" | "keyCode" | "key" | "target">,
): boolean {
  if (!event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.isComposing || event.keyCode === 229) return false;
  if (editorOwnsShortcut(event)) return false;
  return event.key.toLowerCase() === "k";
}

export function matchPaneShortcut(
  event: Pick<KeyboardEvent, "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "isComposing" | "code" | "key">,
  frontTabSplit: boolean,
  canToggleChat: boolean,
): PaneShortcutCommand | undefined {
  if (!event.metaKey || event.ctrlKey || event.isComposing) return undefined;
  if (!event.altKey && event.code === "KeyD") {
    return { kind: "split", direction: event.shiftKey ? "horizontal" : "vertical" };
  }
  if (!event.altKey && !event.shiftKey && event.code === "KeyW") {
    return { kind: "close-pane" };
  }
  if (frontTabSplit && event.altKey && !event.shiftKey && ARROW_DIRECTIONS[event.key]) {
    return { kind: "focus-pane", direction: ARROW_DIRECTIONS[event.key] };
  }
  if (frontTabSplit && !event.altKey && event.shiftKey && event.key === "Enter") {
    return { kind: "toggle-expand" };
  }
  if (!event.altKey && event.shiftKey && event.code === "KeyJ" && canToggleChat) {
    return { kind: "toggle-chat" };
  }
  return undefined;
}

export function useAppShortcuts({
  paneActions,
  boardShown,
  toggleBoard,
  closeBoard,
  openSearchPage,
  openNewDailyChat,
  requestRuntimeCenter,
  togglePalette,
  onSwitchMode,
  onToggleFloatingChat,
  onOpenSettings,
}: UseAppShortcutsOptions): void {
  const paneActionsRef = useRef(paneActions);
  paneActionsRef.current = paneActions;

  useEffect(() => {
    // Orca's pane keys, taken before the terminal sees them: ⌘D / ⌘⇧D split right / down, ⌘W
    // closes, ⌘⇧⏎ expands, ⌘⇧J switches the pane between chat and terminal. Moving between panes
    // is ⌘⌥ and an arrow (⌘[ ⌘] stay back / forward).
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!event.metaKey || event.ctrlKey || event.isComposing || event.defaultPrevented || editorOwnsShortcut(event)) return;
      if (!allowsAppShortcut()) return;
      const target = event.target instanceof Element ? event.target : null;
      const structured = target?.closest(".structured-chat-pane");
      if (!structured && !target?.closest(".workbench-terminal-layer, .workspace__titlebar")) return;
      const actions = paneActionsRef.current;
      const matched = matchPaneShortcut(event, actions.frontTabSplit, Boolean(actions.toggleChat));
      if (!matched) return;
      // A chat or titlebar must never send split/close actions to a terminal underneath.
      if (matched.kind !== "toggle-chat" && !(structured && matched.kind === "close-pane")
        && !target?.closest(".workbench-terminal-layer")) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat) return;
      switch (matched.kind) {
        case "split":
          void actions.splitTerminalPane(matched.direction);
          break;
        case "close-pane":
          if (structured) actions.closeFrontChatTab();
          else actions.requestClosePane();
          break;
        case "focus-pane":
          actions.focusTerminalPane(matched.direction);
          break;
        case "toggle-expand":
          actions.toggleExpandedPane();
          break;
        case "toggle-chat":
          actions.toggleChat?.();
          break;
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, []);

  // ⌘, opens Settings. ⌘1 / ⌘2 switch modes. ⌘; (or Ctrl+;) and ⌥Space toggle floating chat.
  useEffect(() => {
    if (!onSwitchMode && !onToggleFloatingChat && !onOpenSettings) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.repeat || event.isComposing || event.keyCode === 229 || event.shiftKey || event.defaultPrevented) return;
      const { metaKey, ctrlKey, altKey, code, key } = event;
      const commandOnly = metaKey && !ctrlKey && !altKey;
      const semicolon = (metaKey || ctrlKey) && !altKey && (code === "Semicolon" || key === ";");
      const optionSpace = altKey && !metaKey && !ctrlKey && code === "Space";

      let action: (() => void) | undefined;
      if (commandOnly && (code === "Comma" || key === ",")) action = onOpenSettings;
      else if (onSwitchMode && commandOnly && (code === "Digit1" || key === "1")) action = () => onSwitchMode("chat");
      else if (onSwitchMode && commandOnly && (code === "Digit2" || key === "2")) action = () => onSwitchMode("work");
      else if (semicolon || optionSpace) action = onToggleFloatingChat;
      if (!action || editorOwnsShortcut(event) || hasBlockingModal()) return;

      event.preventDefault();
      event.stopPropagation();
      action();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [onSwitchMode, onToggleFloatingChat, onOpenSettings]);

  // ⇧⌘B toggles the Workspace Board from anywhere except modal dialogs.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.repeat || !event.metaKey || !event.shiftKey || event.ctrlKey || event.altKey || event.isComposing || event.code !== "KeyB") return;
      if (event.defaultPrevented || editorOwnsShortcut(event) || hasBlockingModal()) return;
      event.preventDefault();
      toggleBoard();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [toggleBoard]);

  // Esc folds the board away, unless something on it (a field, a dialog) takes the key first.
  useEffect(() => {
    if (!boardShown) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest("input, textarea, select, [contenteditable]:not([contenteditable='false'])")) return;
      if (editorOwnsShortcut(event) || hasBlockingModal()) return;
      event.preventDefault();
      closeBoard();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [boardShown, closeBoard]);

  // ⇧⌘F, from anywhere but a dialog (⌘F alone stays the terminal's find).
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!event.metaKey || !event.shiftKey || event.ctrlKey || event.altKey || event.isComposing || event.code !== "KeyF") return;
      if (event.defaultPrevented || editorOwnsShortcut(event) || hasBlockingModal()) return;
      event.preventDefault();
      event.stopPropagation();
      openSearchPage();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [openSearchPage]);

  // ⌥⌘R runtime center, ⌘N new daily chat, ⌘K command palette.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!event.metaKey || event.ctrlKey || event.shiftKey || event.isComposing || event.defaultPrevented || editorOwnsShortcut(event)) return;
      // ⌥ changes event.key (⌥R types ®), so ⌥⌘R is matched by the physical key.
      if (event.altKey && event.code === "KeyR") {
        if (!allowsAppShortcut()) return;
        event.preventDefault();
        event.stopPropagation();
        requestRuntimeCenter(true);
        return;
      }
      if (event.altKey) return;
      const key = event.key.toLowerCase();
      if (key === "n") {
        if (event.repeat || event.defaultPrevented
          || document.activeElement?.closest(".xterm, .workspace__content--terminal")
          || hasBlockingModal()) return;
        event.preventDefault();
        event.stopPropagation();
        openNewDailyChat();
        return;
      }
      if (!shouldHandleCommandPalette(event) || !allowsAppShortcut("togglePalette")) return;
      event.preventDefault();
      event.stopPropagation();
      togglePalette();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [openNewDailyChat, requestRuntimeCenter, togglePalette]);
}
