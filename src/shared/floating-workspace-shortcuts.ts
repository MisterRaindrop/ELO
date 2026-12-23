// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
export type FloatingShortcut = "toggle" | "maximize" | "terminal" | "browser" | "browser-split-right" | "markdown" | "open-markdown" | "close" | "rename" | "split-right" | "split-down" | "next" | "previous" | "next-same" | "previous-same" | "next-terminal" | "previous-terminal" | "move-left" | "move-right" | "agent" | "claude" | "codex" | "focus-url" | "reload" | `index-${number}` | `focus-${string}`;
export interface FloatingKey { code: string; key?: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean; isComposing?: boolean }
export function floatingShortcut(e: FloatingKey, options: { mac: boolean; inside: boolean; browser?: boolean }): FloatingShortcut | null {
  if (e.isComposing) return null;
  const mod = options.mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
  if (mod && e.altKey && e.code === "KeyA") return e.shiftKey ? options.mac ? "maximize" : null : "toggle";
  if (!options.inside) return null;
  if (e.ctrlKey && !e.metaKey && !e.altKey && e.code === "Tab") return e.shiftKey ? "previous" : "next";
  if (e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && e.code === "PageDown") return "next-terminal";
  if (e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && e.code === "PageUp") return "previous-terminal";
  if (!e.shiftKey && /^Digit[1-9]$/u.test(e.code) && (options.mac ? e.ctrlKey && !e.metaKey && !e.altKey : e.altKey && !e.metaKey && !e.ctrlKey)) return `index-${Number(e.code.slice(5)) - 1}`;
  if (!mod) return null;
  if (e.altKey) {
    if (options.mac && !e.shiftKey && e.code === "KeyT") return "agent";
    if (options.mac && !e.shiftKey && e.code === "KeyB") return "browser-split-right";
    if (!e.shiftKey && e.code === "BracketRight") return "next-same";
    if (!e.shiftKey && e.code === "BracketLeft") return "previous-same";
    if (!e.shiftKey && e.code.startsWith("Arrow")) return `focus-${e.code.slice(5).toLowerCase()}`;
    if (e.shiftKey && e.code === "ArrowLeft") return "move-left";
    if (e.shiftKey && e.code === "ArrowRight") return "move-right";
    return null;
  }
  if (e.shiftKey) {
    return ({ KeyB: "browser", KeyM: "markdown", KeyO: "open-markdown", KeyD: "split-down", Enter: "maximize", BracketRight: "next", BracketLeft: "previous" } as const)[e.code as "KeyB"] ?? null;
  }
  if (/^Digit[1-9]$/u.test(e.code)) return `index-${Number(e.code.slice(5)) - 1}`;
  if (e.code === "KeyR") return options.browser ? "reload" : options.mac ? "rename" : null;
  return ({ KeyT: "terminal", KeyW: "close", KeyD: "split-right", KeyL: "focus-url" } as const)[e.code as "KeyT"] ?? null;
}
