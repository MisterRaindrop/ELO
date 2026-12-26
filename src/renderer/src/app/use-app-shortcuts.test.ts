// @vitest-environment jsdom
import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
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
