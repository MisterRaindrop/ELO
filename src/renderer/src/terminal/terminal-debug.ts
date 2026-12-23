import type { Terminal } from "@xterm/xterm";

/** What one terminal view holds, for reading from the console. */
export interface TerminalDebugState {
  connectionId: string | null;
  /** The view holding the keyboard (DevTools keeps the page's focus while it is open). */
  focused: boolean;
  buffer: "normal" | "alternate";
  mouseTracking: string;
  /** "SGR" for tmux with `mouse on`; "DEFAULT" sends X10 reports, which go out marked binary. */
  mouseEncoding: string | undefined;
  /** The wheel over a full-screen program without mouse reports sends PageUp/PageDown. */
  pagesOnWheel: boolean;
  terminal: Terminal;
}

declare global {
  interface Window {
    /** Development build only: the state of every terminal view in this window, for the console. */
    __moshiTerminals?: () => TerminalDebugState[];
  }
}

type XtermCore = { _core?: { coreMouseService?: { activeEncoding?: string } } };

/** xterm 5's private mouse report encoding: "DEFAULT", "SGR" or "SGR_PIXELS". */
export function mouseEncodingOf(terminal: Terminal): string | undefined {
  return (terminal as unknown as XtermCore)._core?.coreMouseService?.activeEncoding;
}

const views = new Map<Terminal, () => Pick<TerminalDebugState, "connectionId" | "pagesOnWheel">>();

function listViews(): TerminalDebugState[] {
  return [...views].map(([terminal, read]) => ({
    ...read(),
    focused: terminal.textarea !== undefined && terminal.textarea === document.activeElement,
    buffer: terminal.buffer.active.type,
    mouseTracking: terminal.modes.mouseTrackingMode,
    mouseEncoding: mouseEncodingOf(terminal),
    terminal,
  }));
}

/**
 * Lists `terminal` in `window.__moshiTerminals()` until the returned function is called; the
 * development build's views call it, as the IME trace is kept only there.
 */
export function traceTerminal(
  terminal: Terminal,
  read: () => Pick<TerminalDebugState, "connectionId" | "pagesOnWheel">,
): () => void {
  views.set(terminal, read);
  window.__moshiTerminals = listViews;
  return () => {
    views.delete(terminal);
    if (views.size === 0) delete window.__moshiTerminals;
  };
}
