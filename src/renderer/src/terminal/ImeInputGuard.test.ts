// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ImeInputGuard } from "./ImeInputGuard";

function dispatchInput(
  textarea: HTMLTextAreaElement,
  data: string,
  inputType = "insertText",
): void {
  textarea.dispatchEvent(
    new InputEvent("input", {
      bubbles: true,
      composed: true,
      data,
      inputType,
    }),
  );
}

describe("ImeInputGuard", () => {
  let root: HTMLDivElement;
  let textarea: HTMLTextAreaElement;
  let now: number;
  let guard: ImeInputGuard;

  beforeEach(() => {
    vi.useFakeTimers();
    now = 1_000;
    root = document.createElement("div");
    textarea = document.createElement("textarea");
    root.append(textarea);
    document.body.append(root);
    guard = new ImeInputGuard(root, textarea, () => now);
  });

  afterEach(() => {
    guard.dispose();
    root.remove();
    vi.useRealTimers();
  });

  it("forwards an ordinary IME commit once and suppresses a duplicate emission", () => {
    dispatchInput(textarea, "中文", "insertFromComposition");

    expect(guard.shouldForward("中文")).toBe(true);
    expect(guard.shouldForward("中文")).toBe(false);
  });

  it("suppresses candidate text that xterm already forwarded before Tab commits it", () => {
    expect(guard.shouldForward("a")).toBe(true);
    expect(guard.shouldForward("b")).toBe(true);
    expect(guard.shouldForward("c")).toBe(true);
    textarea.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Tab" }));
    dispatchInput(textarea, "abc");

    expect(guard.shouldForward("abc")).toBe(false);
  });

  it("allows the same text from a new input transaction", () => {
    dispatchInput(textarea, "abc");
    expect(guard.shouldForward("abc")).toBe(true);
    now += 10;
    dispatchInput(textarea, "abc");

    expect(guard.shouldForward("abc")).toBe(true);
  });

  it("does not mistake typing after a regular Enter for an IME candidate commit", () => {
    expect(guard.shouldForward("a")).toBe(true);
    textarea.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Enter" }));
    textarea.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true, key: "Enter" }));
    now += 10;
    dispatchInput(textarea, "a");

    expect(guard.shouldForward("a")).toBe(true);
  });

  it("clears stale committed text after xterm has processed its deferred handlers", () => {
    textarea.value = "a long dictated sentence";
    dispatchInput(textarea, "a long dictated sentence", "insertFromComposition");

    vi.advanceTimersByTime(39);
    expect(textarea.value).toBe("a long dictated sentence");
    vi.advanceTimersByTime(1);
    expect(textarea.value).toBe("");
  });

  it("does not clear a new composition with an older cleanup timer", () => {
    textarea.value = "old";
    dispatchInput(textarea, "old");
    vi.advanceTimersByTime(20);
    textarea.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    textarea.value = "新输入";
    vi.advanceTimersByTime(40);

    expect(textarea.value).toBe("新输入");
  });

  it("clears already-forwarded textarea text before xterm's compositionstart during rapid (<40ms) replacement dictation", () => {
    // Simulate xterm's bubble-phase CompositionHelper reading textarea.value.length on compositionstart.
    let xtermCompositionStartOffset = -1;
    textarea.addEventListener("compositionstart", () => {
      xtermCompositionStartOffset = textarea.value.length;
    });

    // Turn 1 commits and is forwarded by xterm's 0ms timer, while 40ms cleanup has not run yet.
    textarea.value = "第一句比较长的听写";
    textarea.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "第一句比较长的听写" }));
    expect(guard.shouldForward("第一句比较长的听写")).toBe(true);

    // 10ms later (<40ms), Turn 2 starts and macOS Dictation replaces textarea.value with shorter text.
    now += 10;
    vi.advanceTimersByTime(10);
    textarea.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));

    expect(xtermCompositionStartOffset).toBe(0);
    expect(textarea.value).toBe("");

    textarea.value = "第二";
    textarea.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "第二" }));
    const xtermSliced = textarea.value.substring(xtermCompositionStartOffset);
    expect(xtermSliced).toBe("第二");
    expect(guard.shouldForward(xtermSliced)).toBe(true);
  });

  it("keeps textarea text intact if a new compositionstart fires in the same tick before turn 1 is forwarded", () => {
    textarea.value = "第一句";
    textarea.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "第一句" }));

    // Turn 2 starts before xterm's 0ms timer has read Turn 1 from textarea.
    textarea.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    expect(textarea.value).toBe("第一句");
    expect(guard.shouldForward("第一句")).toBe(true);
  });

  it("suppresses a late duplicate replay even after the 40ms textarea cleanup has run", () => {
    textarea.value = "今天天气不错";
    textarea.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "今天天气不错" }));
    expect(guard.shouldForward("今天天气不错")).toBe(true);

    now += 40;
    vi.advanceTimersByTime(40);
    expect(textarea.value).toBe("");

    // Late duplicate emission at 50ms (within inputWindowMs) with no new user input event
    now += 10;
    expect(guard.shouldForward("今天天气不错")).toBe(false);
  });

  it("preserves suppressFirst and forwarded state across paired compositionend + input events", () => {
    // Leaked pre-edit text followed by Tab commit, where Chromium fires compositionend then input
    expect(guard.shouldForward("a")).toBe(true);
    expect(guard.shouldForward("b")).toBe(true);
    textarea.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Tab" }));
    textarea.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "ab" }));
    dispatchInput(textarea, "ab", "insertFromComposition");

    expect(guard.shouldForward("ab")).toBe(false);

    // Normal commit where xterm forwards synchronously before companion input fires
    now += 20;
    textarea.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    textarea.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "中文" }));
    expect(guard.shouldForward("中文")).toBe(true);
    dispatchInput(textarea, "中文", "insertFromComposition");

    expect(guard.shouldForward("中文")).toBe(false);
  });

  it("handles segmented commits and deduplicates a trailing full-string replay", () => {
    textarea.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "你好世界" }));

    expect(guard.shouldForward("你好")).toBe(true);
    expect(guard.shouldForward("世界")).toBe(true);
    expect(guard.shouldForward("你好世界")).toBe(false);
  });

  it("does not drop genuinely repeated short phrases when Space is held down", () => {
    // Turn 1 commits "好的"
    textarea.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "好的" }));
    expect(guard.shouldForward("好的")).toBe(true);

    // Space is pressed and held (no keyup, auto-repeat events firing)
    now += 20;
    textarea.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: " ", repeat: false }));
    now += 30;
    textarea.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: " ", repeat: true }));

    // Turn 2 commits the same phrase "好的"
    textarea.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    textarea.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "好的" }));
    expect(guard.shouldForward("好的")).toBe(true);
  });

  it("does not mistake a literal Space or modifier+Space for an IME candidate commit key", () => {
    expect(guard.shouldForward("o")).toBe(true);
    expect(guard.shouldForward("k")).toBe(true);
    textarea.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: " " }));
    // Literal space forwarded by xterm
    expect(guard.shouldForward(" ")).toBe(true);
    // Repeated keydown while Space stays held
    now += 20;
    textarea.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: " ", repeat: true }));
    dispatchInput(textarea, "ok");
    expect(guard.shouldForward("ok")).toBe(true);

    // Ctrl+Space / Cmd+Space shortcut must not suppress repeated text
    now += 20;
    expect(guard.shouldForward("h")).toBe(true);
    expect(guard.shouldForward("i")).toBe(true);
    textarea.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: " ", ctrlKey: true }));
    dispatchInput(textarea, "hi");
    expect(guard.shouldForward("hi")).toBe(true);
  });

  it("resets timers, pending state, and stale textarea on session switch while staying active", () => {
    const cleared = vi.fn();
    guard.dispose();
    guard = new ImeInputGuard(root, textarea, () => now, cleared);

    textarea.value = "旧连接输入";
    textarea.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "旧连接输入" }));
    expect(guard.shouldForward("旧连接输入")).toBe(true);

    guard.reset();

    expect(textarea.value).toBe("");
    expect(cleared).toHaveBeenCalledTimes(1);

    // Advancing past old 40ms timer must not fire stale cleanup
    vi.advanceTimersByTime(50);
    expect(cleared).toHaveBeenCalledTimes(1);

    // Same phrase on the new connection is forwarded normally
    expect(guard.shouldForward("旧连接输入")).toBe(true);
    // Listeners remain active after reset()
    dispatchInput(textarea, "新连接", "insertFromComposition");
    expect(guard.shouldForward("新连接")).toBe(true);
    expect(guard.shouldForward("新连接")).toBe(false);
  });

  it("does not corrupt active guard state on standalone insertFromDictation or insertReplacementText", () => {
    // Active pending commit must survive an intervening standalone dictation/replacement event
    textarea.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "中文" }));
    dispatchInput(textarea, "other", "insertFromDictation");
    dispatchInput(textarea, "replaced", "insertReplacementText");

    expect(guard.shouldForward("中文")).toBe(true);
    expect(guard.shouldForward("中文")).toBe(false);

    // Standalone dictation when idle does not arm suppressFirst, and still cleans up stale textarea
    now += 600;
    expect(guard.shouldForward("ok")).toBe(true);
    textarea.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Tab" }));
    textarea.value = "ok";
    dispatchInput(textarea, "ok", "insertFromDictation");
    expect(guard.shouldForward("ok")).toBe(true);

    vi.advanceTimersByTime(40);
    expect(textarea.value).toBe("");
  });

  it("cleans up stray textarea text after a cancelled composition without arming pending input", () => {
    textarea.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    textarea.value = "pin";
    textarea.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "" }));

    vi.advanceTimersByTime(40);
    expect(textarea.value).toBe("");
    expect(guard.shouldForward("pin")).toBe(true);
  });
});
