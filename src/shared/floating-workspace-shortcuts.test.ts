import { describe, expect, it } from "vitest";
import { floatingShortcut } from "./floating-workspace-shortcuts";

describe("floating workspace shortcut arbitration", () => {
  const key = (code: string, extra = {}) => ({ code, key: "", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, isComposing: false, ...extra });
  it("owns toggle/maximize globally, using physical A with Option", () => {
    expect(floatingShortcut(key("KeyA", { altKey: true }), { mac: true, inside: false })).toBe("toggle");
    expect(floatingShortcut(key("KeyA", { altKey: true, shiftKey: true }), { mac: true, inside: false })).toBe("maximize");
    expect(floatingShortcut(key("KeyA", { altKey: true, shiftKey: true, ctrlKey: true, metaKey: false }), { mac: false, inside: false })).toBeNull();
  });
  it("claims panel creation/split/close before xterm, leaving ordinary terminal input and IME alone", () => {
    expect(floatingShortcut(key("KeyT"), { mac: true, inside: false })).toBeNull();
    expect(floatingShortcut(key("KeyT"), { mac: true, inside: true })).toBe("terminal");
    expect(floatingShortcut(key("KeyD"), { mac: true, inside: true })).toBe("split-right");
    expect(floatingShortcut(key("KeyW"), { mac: true, inside: true })).toBe("close");
    expect(floatingShortcut(key("KeyC", { metaKey: false, ctrlKey: true }), { mac: true, inside: true })).toBeNull();
    expect(floatingShortcut(key("KeyT", { isComposing: true }), { mac: true, inside: true })).toBeNull();
  });
  it("matches reference tab navigation and keeps rename distinct from browser reload", () => {
    expect(floatingShortcut(key("KeyR"), { mac: true, inside: true })).toBe("rename");
    expect(floatingShortcut(key("BracketRight", { altKey: true }), { mac: true, inside: true })).toBe("next-same");
    expect(floatingShortcut(key("PageDown", { ctrlKey: true, metaKey: false }), { mac: true, inside: true })).toBe("next-terminal");
    expect(floatingShortcut(key("Digit3", { ctrlKey: true, metaKey: false }), { mac: true, inside: true })).toBe("index-2");
  });
});
