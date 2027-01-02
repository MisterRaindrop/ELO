// @vitest-environment jsdom
import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useFocusScope } from "../focus-scope";
import { matchPaneShortcut, shouldHandleCommandPalette, useAppShortcuts, type UseAppShortcutsOptions } from "./use-app-shortcuts";

function keyEvent(
  overrides: Partial<Pick<KeyboardEvent, "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "isComposing" | "code" | "key">>,
) {
  return {
    metaKey: true,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    isComposing: false,
    code: "",
    key: "",
    ...overrides,
  };
}

describe("useAppShortcuts", () => {
  afterEach(() => {
    cleanup();
    document.body.replaceChildren();
  });

  function mountShortcuts(overrides: Partial<UseAppShortcutsOptions> = {}) {
    const options = {
      paneActions: {
        splitTerminalPane: vi.fn(), requestClosePane: vi.fn(), focusTerminalPane: vi.fn(),
        toggleExpandedPane: vi.fn(), frontTabSplit: false, toggleChat: vi.fn(), closeFrontChatTab: vi.fn(),
      },
      boardShown: false,
      toggleBoard: vi.fn(),
      closeBoard: vi.fn(),
      openSearchPage: vi.fn(),
      openNewDailyChat: vi.fn(),
      requestRuntimeCenter: vi.fn(),
      togglePalette: vi.fn(),
      onSwitchMode: vi.fn(),
      onToggleFloatingChat: vi.fn(),
      ...overrides,
    };
    renderHook(() => useAppShortcuts(options));
    return options;
  }

  function press(init: KeyboardEventInit, target = document.body) {
    const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
    const received = vi.fn();
    target.addEventListener("keydown", received);
    target.dispatchEvent(event);
    target.removeEventListener("keydown", received);
    return { prevented: event.defaultPrevented, reachedTarget: received.mock.calls.length > 0 };
  }

  it("leaves document and search field chords to Markdown", () => {
    const app = mountShortcuts();
    const root = document.createElement("div");
    root.className = "md-document";
    root.innerHTML = '<div class="cm-editor"><div class="cm-content" tabindex="0"></div><div class="cm-search"><input></div></div>';
    document.body.append(root);
    for (const field of root.querySelectorAll<HTMLElement>(".cm-content, input")) {
      field.focus();
      for (const key of ["1", "2", "s", "k", "f"]) expect(press({ metaKey: true, key }, field)).toEqual(ignored);
      expect(press({ metaKey: true, shiftKey: true, key: "F", code: "KeyF" }, field)).toEqual(ignored);
    }
    expect(app.openSearchPage).not.toHaveBeenCalled();
    expect(app.togglePalette).not.toHaveBeenCalled();
    expect(app.onSwitchMode).not.toHaveBeenCalled();
  });

  const handled = { prevented: true, reachedTarget: false };
  const ignored = { prevented: false, reachedTarget: true };
  it("opens settings on command-comma from the main view, with no other mode actions registered", () => {
    const onOpenSettings = vi.fn();
    mountShortcuts({ onSwitchMode: undefined, onToggleFloatingChat: undefined, onOpenSettings });
    expect(press({ metaKey: true, key: "," })).toEqual(handled);
    expect(press({ metaKey: true, code: "Comma", key: "，" })).toEqual(handled);
    for (const extra of [{ repeat: true }, { shiftKey: true }, { altKey: true }, { ctrlKey: true }, { isComposing: true }]) {
      expect(press({ metaKey: true, code: "Comma", ...extra })).toEqual(ignored);
    }
    document.body.innerHTML = '<div aria-modal="true"></div>';
    expect(press({ metaKey: true, code: "Comma" })).toEqual(ignored);
    expect(onOpenSettings).toHaveBeenCalledTimes(2);
  });

  const shortcuts = [
    { metaKey: true, code: "Digit1" },
    { metaKey: true, code: "Digit2" },
    { metaKey: true, code: "Semicolon" },
    { ctrlKey: true, key: ";" },
    { altKey: true, code: "Space" },
  ];

  it("leaves shortcuts to Monaco even if the keyboard event was retargeted", () => {
    const options = mountShortcuts();
    const editor = document.createElement("textarea");
    editor.className = "inputarea";
    document.body.append(editor);
    const search = { metaKey: true, shiftKey: true, code: "KeyF" };
    expect(press(search, editor)).toEqual(ignored);
    editor.focus();
    expect(press(search)).toEqual(ignored);
    expect(press({ metaKey: true, key: "k" })).toEqual(ignored);
    expect(options.openSearchPage).not.toHaveBeenCalled();
    editor.blur();
    expect(press(search)).toEqual(handled);
  });

  it("switches to Chat and Work with ⌘1 and ⌘2 by physical key or character", () => {
    const { onSwitchMode, onToggleFloatingChat } = mountShortcuts();
    for (const init of [{ code: "Digit1", key: "&" }, { code: "Digit2", key: "é" }, { key: "1" }, { key: "2" }]) {
      expect(press({ metaKey: true, ...init })).toEqual(handled);
    }
    expect(onSwitchMode).toHaveBeenCalledTimes(4);
    expect(onSwitchMode).toHaveBeenNthCalledWith(1, "chat");
    expect(onSwitchMode).toHaveBeenNthCalledWith(2, "work");
    expect(onSwitchMode).toHaveBeenNthCalledWith(3, "chat");
    expect(onSwitchMode).toHaveBeenNthCalledWith(4, "work");
    expect(onToggleFloatingChat).not.toHaveBeenCalled();
  });

  it.each([
    { metaKey: true, code: "Semicolon", key: "；" },
    { metaKey: true, key: ";" },
    { ctrlKey: true, code: "Semicolon" },
    { ctrlKey: true, key: ";" },
    { altKey: true, code: "Space", key: "\u00a0" },
  ])("toggles floating chat once for %o", (init) => {
    const { onSwitchMode, onToggleFloatingChat } = mountShortcuts();
    expect(press(init)).toEqual(handled);
    expect(onToggleFloatingChat).toHaveBeenCalledOnce();
    expect(onSwitchMode).not.toHaveBeenCalled();
  });

  it("leaves repeats, IME composition, Shift and unrelated modifiers alone", () => {
    const { onSwitchMode, onToggleFloatingChat } = mountShortcuts();
    for (const init of shortcuts) {
      expect(press({ ...init, repeat: true })).toEqual(ignored);
      expect(press({ ...init, isComposing: true })).toEqual(ignored);
      expect(press({ ...init, shiftKey: true })).toEqual(ignored);
    }
    for (const init of [
      { ctrlKey: true, key: "1" }, { metaKey: true, ctrlKey: true, code: "Digit2" },
      { metaKey: true, altKey: true, key: "1" }, { metaKey: true, key: "3" },
      { key: ";" }, { metaKey: true, altKey: true, code: "Semicolon" },
      { altKey: true, metaKey: true, code: "Space" }, { altKey: true, ctrlKey: true, code: "Space" },
      { altKey: true, key: " " }, { code: "Space" },
    ]) expect(press(init)).toEqual(ignored);
    expect(onSwitchMode).not.toHaveBeenCalled();
    expect(onToggleFloatingChat).not.toHaveBeenCalled();
  });

  it.each(["settings-screen", "command-palette-backdrop"])("defers to a visible %s but ignores it in a hidden view", (className) => {
    const { onSwitchMode, onToggleFloatingChat } = mountShortcuts();
    const view = document.createElement("div");
    const modal = document.createElement("div");
    modal.className = className;
    if (className === "settings-screen") modal.setAttribute("aria-modal", "true");
    view.append(modal);
    document.body.append(view);
    for (const init of shortcuts) expect(press(init)).toEqual(ignored);
    expect(onSwitchMode).not.toHaveBeenCalled();
    expect(onToggleFloatingChat).not.toHaveBeenCalled();
    view.hidden = true;
    for (const init of shortcuts) expect(press(init)).toEqual(handled);
  });

  it("defers pane, mode and global commands to registered menus and lets only the palette toggle itself", () => {
    const actions = mountShortcuts({ boardShown: true });
    const terminal = document.createElement("div");
    terminal.className = "workbench-terminal-layer";
    const menu = document.createElement("button");
    document.body.append(terminal, menu);
    const root = { current: menu };
    const escape = vi.fn();
    const layer = renderHook(({ kind }: { kind: "menu" | "palette" }) => {
      useFocusScope(root, { kind, onEscape: escape });
    }, { initialProps: { kind: "menu" as "menu" | "palette" } });
    for (const init of shortcuts) expect(press(init, menu)).toEqual(ignored);
    expect(press({ metaKey: true, code: "KeyD" }, terminal)).toEqual(ignored);
    expect(press({ metaKey: true, altKey: true, code: "KeyR" }, menu)).toEqual(ignored);
    expect(press({ metaKey: true, key: "k" }, menu)).toEqual(ignored);
    expect(press({ metaKey: true, shiftKey: true, code: "KeyB" }, menu)).toEqual(ignored);
    press({ key: "Escape" }, menu);
    expect(escape).toHaveBeenCalledOnce();
    expect(actions.closeBoard).not.toHaveBeenCalled();
    expect(actions.togglePalette).not.toHaveBeenCalled();
    layer.rerender({ kind: "palette" });
    expect(press({ metaKey: true, key: "k" }, menu)).toEqual(handled);
    expect(actions.togglePalette).toHaveBeenCalledOnce();
    layer.unmount();
    press({ key: "Escape" });
    expect(actions.closeBoard).toHaveBeenCalledOnce();
  });

  it("lets an opted-in settings scope toggle the palette until it becomes busy", () => {
    const actions = mountShortcuts();
    const settings = document.createElement("section");
    document.body.append(settings);
    const layer = renderHook(({ busy }) => {
      useFocusScope({ current: settings }, { kind: "modal", allowCommandPalette: !busy, onEscape: vi.fn() });
    }, { initialProps: { busy: false } });
    expect(press({ metaKey: true, key: "k" }, settings)).toEqual(handled);
    expect(press({ metaKey: true, altKey: true, code: "KeyR" }, settings)).toEqual(ignored);
    layer.rerender({ busy: true });
    expect(press({ metaKey: true, key: "k" }, settings)).toEqual(ignored);
    expect(actions.togglePalette).toHaveBeenCalledOnce();
    expect(actions.requestRuntimeCenter).not.toHaveBeenCalled();
  });

  it("wraps Tab at the checked radio rather than an unchecked sibling", () => {
    const dialog = document.createElement("section");
    dialog.innerHTML = '<input type="radio" name="choice"><input type="radio" name="choice" checked><button>Close</button>';
    document.body.append(dialog);
    const first = dialog.querySelector<HTMLInputElement>(":checked")!;
    const last = dialog.querySelector("button")!;
    renderHook(() => useFocusScope({ current: dialog }, { kind: "modal", onEscape: vi.fn() }));
    first.focus();
    expect(press({ key: "Tab", shiftKey: true }, first).prevented).toBe(true);
    expect(document.activeElement).toBe(last);
    expect(press({ key: "Tab" }, last).prevented).toBe(true);
    expect(document.activeElement).toBe(first);
  });

  it("leaves the keys available to callers without the optional callbacks", () => {
    mountShortcuts({ onSwitchMode: undefined, onToggleFloatingChat: undefined });
    for (const init of shortcuts) expect(press(init)).toEqual(ignored);
  });

  it("preserves existing app and terminal shortcuts when both callbacks are supplied", () => {
    const actions = mountShortcuts();
    const terminal = document.createElement("div");
    terminal.className = "workbench-terminal-layer";
    document.body.append(terminal);
    press({ metaKey: true, key: "k", code: "KeyK" });
    press({ metaKey: true, shiftKey: true, code: "KeyB" });
    press({ metaKey: true, shiftKey: true, code: "KeyF" });
    press({ metaKey: true, code: "KeyD" }, terminal);
    press({ metaKey: true, shiftKey: true, code: "KeyJ" }, terminal);
    press({ metaKey: true, key: "n", code: "KeyN" });
    press({ metaKey: true, altKey: true, code: "KeyR" });
    expect(actions.togglePalette).toHaveBeenCalledOnce();
    expect(actions.toggleBoard).toHaveBeenCalledOnce();
    expect(actions.openSearchPage).toHaveBeenCalledOnce();
    expect(actions.paneActions.splitTerminalPane).toHaveBeenCalledWith("vertical");
    expect(actions.paneActions.toggleChat).toHaveBeenCalledOnce();
    expect(actions.openNewDailyChat).toHaveBeenCalledOnce();
    expect(actions.requestRuntimeCenter).toHaveBeenCalledWith(true);
    expect(actions.onSwitchMode).not.toHaveBeenCalled();
    expect(actions.onToggleFloatingChat).not.toHaveBeenCalled();
  });
});

describe("matchPaneShortcut", () => {
  it("matches split vertical/horizontal and close pane shortcuts", () => {
    expect(matchPaneShortcut(keyEvent({ code: "KeyD" }), false, false)).toEqual({
      kind: "split",
      direction: "vertical",
    });
    expect(matchPaneShortcut(keyEvent({ code: "KeyD", shiftKey: true }), false, false)).toEqual({
      kind: "split",
      direction: "horizontal",
    });
    expect(matchPaneShortcut(keyEvent({ code: "KeyW" }), false, false)).toEqual({
      kind: "close-pane",
    });
  });

  it("gates pane focus arrows and expand toggle on frontTabSplit", () => {
    expect(matchPaneShortcut(keyEvent({ altKey: true, key: "ArrowRight" }), false, false)).toBeUndefined();
    expect(matchPaneShortcut(keyEvent({ altKey: true, key: "ArrowRight" }), true, false)).toEqual({
      kind: "focus-pane",
      direction: "right",
    });
    expect(matchPaneShortcut(keyEvent({ shiftKey: true, key: "Enter" }), false, false)).toBeUndefined();
    expect(matchPaneShortcut(keyEvent({ shiftKey: true, key: "Enter" }), true, false)).toEqual({
      kind: "toggle-expand",
    });
  });

  it("gates chat toggle on canToggleChat and ignores composing or ctrl-modified events", () => {
    expect(matchPaneShortcut(keyEvent({ shiftKey: true, code: "KeyJ" }), false, false)).toBeUndefined();
    expect(matchPaneShortcut(keyEvent({ shiftKey: true, code: "KeyJ" }), false, true)).toEqual({
      kind: "toggle-chat",
    });
    expect(matchPaneShortcut(keyEvent({ code: "KeyD", ctrlKey: true }), false, false)).toBeUndefined();
    expect(matchPaneShortcut(keyEvent({ code: "KeyD", isComposing: true }), false, false)).toBeUndefined();
    expect(matchPaneShortcut(keyEvent({ code: "KeyD", metaKey: false }), false, false)).toBeUndefined();
  });
});

describe("shouldHandleCommandPalette", () => {
  it("leaves Monaco editor command-K and IME composition to the editor", () => {
    const editor = document.createElement("div");
    editor.className = "monaco-editor";
    const input = document.createElement("textarea");
    input.className = "inputarea";
    editor.append(input);
    document.body.append(editor);

    expect(shouldHandleCommandPalette({
      metaKey: true, ctrlKey: false, shiftKey: false, altKey: false,
      isComposing: false, keyCode: 75, key: "k", target: input,
    })).toBe(false);
    input.focus();
    expect(shouldHandleCommandPalette({
      metaKey: true, ctrlKey: false, shiftKey: false, altKey: false,
      isComposing: false, keyCode: 75, key: "k", target: document,
    })).toBe(false);
    expect(shouldHandleCommandPalette({
      metaKey: true, ctrlKey: false, shiftKey: false, altKey: false,
      isComposing: true, keyCode: 75, key: "k", target: document,
    })).toBe(false);
    expect(shouldHandleCommandPalette({
      metaKey: true, ctrlKey: false, shiftKey: false, altKey: false,
      isComposing: false, keyCode: 229, key: "k", target: document,
    })).toBe(false);
    editor.remove();
  });

  it("keeps command-K global outside Monaco and leaves command-shift-P untouched", () => {
    document.body.focus();
    expect(shouldHandleCommandPalette({
      metaKey: true, ctrlKey: false, shiftKey: false, altKey: false,
      isComposing: false, keyCode: 75, key: "k", target: document.body,
    })).toBe(true);
    expect(shouldHandleCommandPalette({
      metaKey: true, ctrlKey: false, shiftKey: true, altKey: false,
      isComposing: false, keyCode: 80, key: "p", target: document.body,
    })).toBe(false);
  });
});
