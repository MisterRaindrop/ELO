interface OutputTerminal {
  write(data: string, parsed?: () => void): void;
  scrollToBottom(): void;
}

/** Z2/Z3 for simple xterm consumers. The workspace also needs per-slice ACKs
 * and uses TerminalFrameWriter for its queue and synchronized-output for paint. */
export function createTerminalOutputController(
  term: OutputTerminal,
  element?: HTMLElement | null,
  frame: (callback: () => void) => void = requestAnimationFrame,
) {
  let parts: string[] = [];
  let due = false,
    restoring = false,
    disposed = false;
  let visibility = "";
  const flush = () => {
    due = false;
    if (disposed || restoring || !parts.length) return;
    const data = parts.join("");
    parts = [];
    term.write(data);
  };
  return {
    write(chunk: string) {
      if (disposed || !chunk) return;
      parts.push(chunk);
      if (!due && !restoring) {
        due = true;
        frame(flush);
      }
    },
    async restore(history: string, restoreAnchor = () => term.scrollToBottom()) {
      if (disposed) return;
      if (restoring) throw new Error("A terminal snapshot is already being restored");
      restoring = true;
      visibility = element?.style.visibility ?? "";
      if (element) element.style.visibility = "hidden";
      try {
        await new Promise<void>((resolve) => term.write(history, resolve));
        if (!disposed) restoreAnchor();
      } finally {
        restoring = false;
        if (!disposed) {
          try {
            flush();
          } finally {
            if (element) element.style.visibility = visibility;
          }
        }
      }
    },
    dispose() {
      disposed = true;
      parts = [];
      if (restoring && element) element.style.visibility = visibility;
    },
  };
}

interface Grid {
  cols: number;
  rows: number;
}
interface SizeOptions {
  wait?: number;
  visible?: () => boolean;
  later?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  cancel?: (timer: ReturnType<typeof setTimeout>) => void;
}

export const TERMINAL_RESIZE_DELAY = 100;
export const TERMINAL_SCROLLBACK_MIN = 10000;

/** Z4. Measure only after a drag settles. reset invalidates the PTY grid on reconnect. */
export function createTerminalSizeController(
  term: Grid & { resize(cols: number, rows: number): void },
  measure: () => Grid | undefined | null,
  send: (cols: number, rows: number) => void,
  { wait = TERMINAL_RESIZE_DELAY, visible = () => true, later = setTimeout, cancel = clearTimeout }: SizeOptions = {},
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let sent: Grid | undefined;
  let disposed = false;
  function stop() {
    if (timer != null) cancel(timer);
    timer = undefined;
  }
  function now() {
    stop();
    if (disposed || !visible()) return false;
    const grid = measure();
    if (!grid) return false;
    const { cols, rows } = grid;
    if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 2 || rows < 1) return false;
    if (cols !== term.cols || rows !== term.rows) term.resize(cols, rows);
    if (sent?.cols === cols && sent.rows === rows) return false;
    sent = { cols, rows };
    send(cols, rows);
    return true;
  }
  return {
    now,
    changed() {
      stop();
      if (!disposed && visible()) timer = later(now, wait);
    },
    reset() {
      stop();
      sent = undefined;
    },
    dispose() {
      stop();
      disposed = true;
    },
  };
}

export const TERMINAL_KEEP_MS = 24 * 60 * 60 * 1000;
interface TerminalKeepOptions {
  dispose: (id: string) => void;
  busy?: (id: string) => boolean;
  limit?: number;
  age?: number;
  clock?: () => number;
}

/** Z1. A busy grid may temporarily take the cache over its limit. */
export function createTerminalKeepPolicy({
  dispose,
  busy = () => false,
  limit = 24,
  age = TERMINAL_KEEP_MS,
  clock = Date.now,
}: TerminalKeepOptions) {
  const used = new Map<string, number>();
  function touch(id: string) {
    used.delete(id);
    used.set(id, clock());
  }
  function drop(id: string) {
    if (used.delete(id)) dispose(id);
  }
  function sweep(visible?: string) {
    const now = clock();
    let next = Infinity;
    for (const [id, at] of used) {
      if (id === visible || busy(id)) continue;
      if (used.size > limit || now - at >= age) drop(id);
      else next = Math.min(next, age - (now - at));
    }
    return next;
  }
  return {
    show(id: string) {
      touch(id);
      sweep(id);
    },
    touch,
    sweep,
    drop,
    forget(id: string) {
      used.delete(id);
    },
    get ids() {
      return [...used.keys()];
    },
  };
}

export interface TerminalRun {
  terminalId: string;
  runId: string;
}
export interface TerminalApproval extends TerminalRun {
  answered?: boolean;
}
export type TerminalApprovalResult = { ok: true } | { ok: false; message: string };

/** Consume the request before calling write, including for reentrant input. */
export function validateTerminalApprovalAnswer(
  request: TerminalApproval,
  current: TerminalRun | null | undefined,
  text: string,
  write: (text: string) => void | boolean,
  language: "zh-CN" | "en" = "zh-CN",
): TerminalApprovalResult {
  if (
    !current ||
    !request.terminalId ||
    !request.runId ||
    request.terminalId !== current.terminalId ||
    request.runId !== current.runId ||
    request.answered
  ) {
    return { ok: false, message: language === "en" ? "This request has expired" : "这个请求已经失效" };
  }
  request.answered = true;
  if (write(text) === false) {
    request.answered = false;
    return { ok: false, message: language === "en" ? "Terminal input is blocked" : "终端暂时无法接收输入" };
  }
  return { ok: true };
}
