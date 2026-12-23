// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { matchPaneShortcut, shouldHandleCommandPalette } from "./use-app-shortcuts";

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
