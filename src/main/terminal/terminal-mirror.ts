import { randomUUID } from "node:crypto";
import headless from "@xterm/headless-daemon";
import serialize from "@xterm/addon-serialize-daemon";
import { readTerminalModes, trackModifyOtherKeys } from "../../daemon/emulation/headless-emulator-modes";
import { advancePartialEscapeTail } from "../../daemon/emulation/terminal-partial-escape-tail";
import { readSavedCursorRegister, serializeWithAbsoluteCursor } from "../../daemon/emulation/terminal-serialize-absolute-cursor";
import type { TerminalChunk, TerminalExitPayload, TerminalHistoryPageRequest, TerminalHistoryPageResponse, TerminalShellEvent } from "../../shared/contracts";
import {
  DaemonTerminalScreenSource, staleHistoryPage, type AuthorityScreen, type OutputPauseState, type TerminalScreenSource,
} from "./terminal-screen-source";
import { modernUnicodeWidths } from "../../shared/unicode-widths";
import { WINDOWS_DRIVE_PATH_PREFIX } from "../../shared/orca/file-links/file-uri-path";

const { Terminal } = headless;
const { SerializeAddon } = serialize;
type CommandMarker = NonNullable<ReturnType<InstanceType<typeof Terminal>["registerMarker"]>>;

/** Rows kept above the screen, as the desktop terminal keeps. */
export const mirrorScrollback = 10_000;
const maxHistorySnapshots = 32;
const maxHistoryBytes = 32 * 1024 * 1024;
const maxCommandMarks = 2_000;
const restoreAttempts = 3;
export const restoreCaptureTimeoutMs = 10_000;
// A discarded tail may have ended an escape sequence or synchronized frame.
// Keep this exact legacy marker. The new outputGap flag drives renderer recovery
// without injecting diagnostic text or moving the cursor in a live TUI.
const restoreAfterGapAnsi = "\x18\x1b[?2026l";
/** UTF-16 characters plus an allowance for each queued chunk's metadata. */
export const restoreQueueLimitChars = 2 * 1024 * 1024;

interface Mirror {
  terminal: InstanceType<typeof Terminal>;
  serializer: InstanceType<typeof SerializeAddon>;
  pendingTail: string;
  outputSeq: number;
  marks: { marker: CommandMarker; mark: "A" | "C" | "D" }[];
  commandStartedAt?: number;
}

export type ShellEvent = TerminalShellEvent;

/** The path of an OSC 7 `file://host/path` report, percent-decoded. */
export function osc7Path(data: string): string | undefined {
  const match = /^file:\/\/([^/]*)(\/.*)$/u.exec(data);
  if (!match) return undefined;
  try {
    const path = decodeURIComponent(match[2]);
    if (/[\0\r\n]/u.test(path)) return undefined;
    return (!match[1] || match[1].toLowerCase() === "localhost") && WINDOWS_DRIVE_PATH_PREFIX.test(path)
      ? path.slice(1)
      : path;
  } catch {
    return undefined;
  }
}

/**
 * A terminal without a screen for every connection, fed everything the program prints. A view
 * taken down while hidden is rebuilt from it, and readers that need a session's screen while no
 * view is up (Bot context, fill-in) read it here.
 */
export class TerminalMirrors {
  private readonly mirrors = new Map<string, Mirror>();
  private readonly history = new Map<string, { connectionId: string; lines: readonly string[]; bytes: number }>();
  private historyBytes = 0;
  private readonly shellListeners = new Set<(event: ShellEvent) => void>();
  private readonly connectionShellListeners = new Map<string, Set<(event: ShellEvent) => void>>();

  /** Read off the output as the mirror parses it, so a terminal nobody looks at is heard too. */
  onShellEvent(listener: (event: ShellEvent) => void, connectionId?: string): () => void {
    if (connectionId === undefined) {
      this.shellListeners.add(listener);
      return () => this.shellListeners.delete(listener);
    }
    const listeners = this.connectionShellListeners.get(connectionId) ?? new Set();
    this.connectionShellListeners.set(connectionId, listeners);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.connectionShellListeners.delete(connectionId);
    };
  }

  private emit(event: ShellEvent): void {
    for (const listener of this.shellListeners) listener(event);
    for (const listener of this.connectionShellListeners.get(event.connectionId) ?? []) listener(event);
  }

  private evictHistory(snapshotId: string): void {
    const snapshot = this.history.get(snapshotId);
    if (!snapshot) return;
    this.historyBytes -= snapshot.bytes;
    this.history.delete(snapshotId);
  }

  private deleteHistory(connectionId: string): void {
    for (const [id, snapshot] of this.history) {
      if (snapshot.connectionId === connectionId) this.evictHistory(id);
    }
  }

  open(connectionId: string, columns: number, rows: number, scrollback = mirrorScrollback): void {
    this.close(connectionId);
    const terminal = new Terminal({
      cols: Math.max(2, Math.floor(columns) || 80),
      rows: Math.max(1, Math.floor(rows) || 24),
      scrollback,
      allowProposedApi: true,
      logLevel: "off",
    });
    // The same character widths as the view, or a redraw puts text after an emoji a column off.
    terminal.unicode.register(modernUnicodeWidths);
    terminal.unicode.activeVersion = modernUnicodeWidths.version;
    trackModifyOtherKeys(terminal);
    const serializer = new SerializeAddon();
    terminal.loadAddon(serializer);
    const mirror: Mirror = { terminal, serializer, pendingTail: "", outputSeq: 0, marks: [] };
    const expireHistory = (): void => {
      if (this.mirrors.get(connectionId) === mirror) this.deleteHistory(connectionId);
    };
    terminal.parser.registerEscHandler({ final: "c" }, () => {
      expireHistory();
      mirror.commandStartedAt = undefined;
      for (const { marker } of mirror.marks) marker.dispose();
      mirror.marks = [];
      return false;
    });
    terminal.parser.registerCsiHandler({ final: "J" }, ([mode]) => {
      if (mode === 3 && terminal.buffer.active.type === "normal") expireHistory();
      return false;
    });
    terminal.parser.registerOscHandler(7, (data) => {
      const path = osc7Path(data);
      if (path) this.emit({ connectionId, kind: "cwd", path });
      return false;
    });
    terminal.parser.registerOscHandler(133, (data) => {
      const [mark, value] = data.split(";");
      if ((mark === "A" || mark === "C" || mark === "D") && terminal.buffer.active.type === "normal") {
        const marker = terminal.registerMarker(0);
        if (marker) {
          mirror.marks.push({ marker, mark });
          if (mirror.marks.length > maxCommandMarks) {
            for (const entry of mirror.marks.splice(0, 3)) entry.marker.dispose();
          }
        }
      }
      if (mark === "C") {
        mirror.commandStartedAt = Date.now();
        this.emit({ connectionId, kind: "command-start" });
      } else if (mark === "D" && mirror.commandStartedAt !== undefined) {
        // An end without a start (bash before 4.4, or the first prompt) is not a command.
        const exitCode = value !== undefined && /^\d+$/u.test(value) ? Number(value) : undefined;
        const durationMs = Date.now() - mirror.commandStartedAt;
        mirror.commandStartedAt = undefined;
        this.emit({ connectionId, kind: "command-end", ...(exitCode !== undefined ? { exitCode } : {}), durationMs });
      }
      return false;
    });
    terminal.onBell(() => this.emit({ connectionId, kind: "bell" }));
    this.mirrors.set(connectionId, mirror);
  }

  write(connectionId: string, data: string, chunk?: Pick<TerminalChunk, "reset" | "snapshotSize">): number | undefined {
    const mirror = this.mirrors.get(connectionId);
    if (!mirror) return;
    mirror.outputSeq += data.length;
    const { reset, snapshotSize } = chunk ?? {};
    if (reset) this.deleteHistory(connectionId);
    const { terminal } = mirror;
    const { cols, rows } = terminal;
    const size = reset ? snapshotSize : undefined;
    const switchGrid = size && (size.columns !== cols || size.rows !== rows);
    // Headless resize drains queued parser writes before changing the grid.
    if (switchGrid) terminal.resize(size.columns, size.rows);
    terminal.write(reset ? "\x18\x1bc" + data : data, () => {
      mirror.pendingTail = advancePartialEscapeTail(reset ? "" : mirror.pendingTail, data);
    });
    if (switchGrid) terminal.resize(cols, rows);
    return mirror.outputSeq;
  }

  resize(connectionId: string, columns: number, rows: number): void {
    const mirror = this.mirrors.get(connectionId);
    if (!mirror || !Number.isInteger(columns) || !Number.isInteger(rows) || columns < 2 || rows < 1) return;
    // Headless xterm flushes earlier parser writes synchronously before it resizes the grid.
    // Call it while only old-width bytes are queued; a queued callback would flush later redraws too.
    mirror.terminal.resize(columns, rows);
  }

  close(connectionId: string): void {
    this.deleteHistory(connectionId);
    this.mirrors.get(connectionId)?.terminal.dispose();
    this.mirrors.delete(connectionId);
  }

  /**
   * Runs `read` once the mirror has taken in everything written so far and nothing after:
   * xterm parses writes in order and calls a write's callback before the next write.
   */
  atCurrentOutput<T>(connectionId: string, read: (mirror: Mirror) => T): Promise<T | undefined> {
    const mirror = this.mirrors.get(connectionId);
    if (!mirror) return Promise.resolve(undefined);
    return new Promise((resolve, reject) => mirror.terminal.write("", () => {
      try {
        resolve(this.mirrors.get(connectionId) === mirror ? read(mirror) : undefined);
      } catch (error) {
        reject(error);
      }
    }));
  }

  /**
   * Escape sequences that draw the screen and scrollback as they are now, both buffers included,
   * and put back the modes that decide what keys and the mouse send.
   */
  async snapshot(connectionId: string): Promise<string | undefined> {
    return (await this.snapshotChunk(connectionId))?.data;
  }

  /** Bounded ANSI at a parser barrier, without creating a desktop history page. */
  mobileSnapshot(connectionId: string, maxBytes: number): Promise<string | undefined> {
    return this.atCurrentOutput(connectionId, ({ terminal, serializer, pendingTail }) => {
      const savedCursor = readSavedCursorRegister(terminal);
      for (const scrollback of [250, 0]) {
        const screen = serializeWithAbsoluteCursor(serializer, terminal, { scrollback }, savedCursor);
        const data = (terminal.modes.synchronizedOutputMode ? "\x1b[?2026h" : "") + screen + pendingTail;
        if (Buffer.byteLength(data) <= maxBytes) return data;
      }
      // Extremely dense viewports can exceed the ANSI budget from styles or
      // combining characters alone. Preserve the visible text and cursor.
      const buffer = terminal.buffer.active;
      const rows = Array.from({ length: terminal.rows }, (_, row) =>
        (buffer.getLine(buffer.baseY + row)?.translateToString(true) ?? "")
          .slice(0, terminal.cols).replace(/[\x00-\x1f\x7f-\x9f]/gu, ""),
      );
      return (buffer.type === "alternate" ? "\x1b[?1049h" : "")
        + rows.map((row, index) => `\x1b[${index + 1};1H${row}`).join("")
        + `\x1b[${buffer.cursorY + 1};${buffer.cursorX + 1}H` + pendingTail;
    });
  }

  snapshotChunk(connectionId: string): Promise<TerminalChunk | undefined> {
    // Capture the offset before later writes can enter xterm's queue.
    const outputSeq = this.mirrors.get(connectionId)?.outputSeq;
    return this.atCurrentOutput(connectionId, ({ terminal, serializer, pendingTail, marks }) => {
      const buffer = terminal.buffer.normal;
      const tailLines = Math.max(350, terminal.rows * 3);
      let start = terminal.buffer.active.type === "normal" && process.env.MOSHI_DISABLE_LAYERED_RESTORE !== "1"
        ? Math.max(0, buffer.length - tailLines) : 0;
      let snapshotId: string | undefined;
      if (start > 0) {
        // Copy just text at the cut. xterm mutates and recycles its cell rows on
        // later writes and reflows, so reading from the live buffer would shift pages.
        const lines: string[] = [];
        let bytes = 0;
        for (let line = 0; line < start; line += 1) {
          const text = buffer.getLine(line)?.translateToString(true, 0, terminal.cols) ?? "";
          // Budget two bytes per UTF-16 code unit, plus an allowance for the row and its array slot.
          bytes += text.length * 2 + 24;
          if (bytes > maxHistoryBytes) break;
          lines.push(text);
        }
        if (bytes > maxHistoryBytes) {
          // A single oversized snapshot can still be restored with the full ANSI path.
          start = 0;
        } else {
          snapshotId = randomUUID();
          this.history.set(snapshotId, { connectionId, lines, bytes });
          this.historyBytes += bytes;
          while (this.history.size > maxHistorySnapshots || this.historyBytes > maxHistoryBytes) {
            this.evictHistory(this.history.keys().next().value!);
          }
        }
      }
      // The daemon's serializer clips cells at the current width and restores mouse encoding and
      // cursor position. The pending parser/decoder tail belongs directly before live output.
      const screen = serializeWithAbsoluteCursor(serializer, terminal, {
        scrollback: start > 0 ? tailLines - terminal.rows : mirrorScrollback,
      }, readSavedCursorRegister(terminal));
      const snapshotCommandMarks = terminal.buffer.active.type === "normal" ? marks.flatMap(({ marker, mark }) =>
        marker.line >= start ? [{ line: marker.line - buffer.length, mark }] : []) : [];
      return {
        connectionId,
        reset: true,
        restoreLayer: snapshotId ? "viewport" : "full",
        outputSeq,
        ...(snapshotId ? { snapshotId, hasOlderHistory: true, snapshotTailLines: tailLines } : {}),
        ...(snapshotCommandMarks.length ? { snapshotCommandMarks } : {}),
        snapshotSize: { columns: terminal.cols, rows: terminal.rows },
        synchronizedOutputMode: terminal.modes.synchronizedOutputMode,
        data: (terminal.modes.synchronizedOutputMode ? "\x1b[?2026h" : "") + screen + pendingTail,
      };
    });
  }

  readHistoryPage({ connectionId, snapshotId, cursor, lines }: TerminalHistoryPageRequest): TerminalHistoryPageResponse {
    const snapshot = this.history.get(snapshotId);
    if (snapshot?.connectionId !== connectionId) {
      return staleHistoryPage(snapshotId);
    }
    // Page backward from the cut, with each page in chronological order. Cursors
    // are bound to the immutable snapshot, even when the next page size changes.
    const end = cursor === undefined ? snapshot.lines.length : Number(cursor.slice(snapshotId.length + 1));
    if (cursor !== undefined && (cursor !== `${snapshotId}:${end}` ||
        !Number.isSafeInteger(end) || end <= 0 || end > snapshot.lines.length)) {
      throw new Error("Invalid terminal history cursor");
    }
    const size = Number.isFinite(lines) ? Math.max(1, Math.min(5_000, Math.floor(lines))) : 1;
    const startLine = Math.max(0, end - size);
    return {
      snapshotId, lines: snapshot.lines.slice(startLine, end), startLine,
      nextCursor: startLine > 0 ? `${snapshotId}:${startLine}` : null, done: startLine === 0,
    };
  }

  /** The visible screen as text, the way a view's context reader gives it. */
  screenText(connectionId: string, historyLines = 0): Promise<string | undefined> {
    return this.atCurrentOutput(connectionId, ({ terminal }) => {
      const buffer = terminal.buffer.active;
      const lines: string[] = [];
      const start = Math.max(0, buffer.viewportY - historyLines);
      for (let row = start; row < buffer.viewportY + terminal.rows; row += 1) {
        lines.push(buffer.getLine(row)?.translateToString(true, 0, terminal.cols) ?? "");
      }
      return lines.join("\n").replace(/\n+$/u, "");
    });
  }

  bracketedPasteMode(connectionId: string): Promise<boolean | undefined> {
    return this.atCurrentOutput(connectionId, ({ terminal }) => terminal.modes.bracketedPasteMode);
  }

  dispose(): void {
    for (const id of [...this.mirrors.keys()]) this.close(id);
  }
}

export class MirrorTerminalScreenSource implements TerminalScreenSource {
  constructor(private readonly mirrors: TerminalMirrors, private readonly connectionId: string) {}

  async captureViewport(atCut: () => number): Promise<TerminalChunk | undefined> {
    const outputSeq = atCut();
    const snapshot = await this.mirrors.snapshotChunk(this.connectionId);
    return snapshot && { ...snapshot, outputSeq };
  }

  readScreenText(historyLines?: number): Promise<string | undefined> {
    return this.mirrors.screenText(this.connectionId, historyLines);
  }

  getModes(): ReturnType<TerminalScreenSource["getModes"]> {
    return this.mirrors.atCurrentOutput(this.connectionId, ({ terminal }) => readTerminalModes(terminal));
  }

  subscribeShellEvents(listener: (event: TerminalShellEvent) => void): () => void {
    return this.mirrors.onShellEvent(listener, this.connectionId);
  }

  readHistoryPage(request: TerminalHistoryPageRequest): TerminalHistoryPageResponse {
    return this.mirrors.readHistoryPage(request);
  }
}

type ParkedOutput = { dirty: boolean; restore?: Promise<boolean>; draining?: Promise<void> };
type OutputPause = { parked?: ParkedOutput; state?: OutputPauseState };

type Viewer = {
  output: "pending" | "live" | ParkedOutput;
  outputSeq: number;
};

function unchangedOutput(before: OutputPauseState, after: OutputPauseState, columns: number, rows: number): boolean {
  const counter = (value?: number) => value !== undefined && Number.isSafeInteger(value) && value >= 0;
  return counter(before.streamSeq) && before.streamSeq === after.streamSeq &&
    counter(before.resizeGeneration) && before.resizeGeneration === after.resizeGeneration &&
    Number.isSafeInteger(columns) && columns >= 2 && before.cols === columns && after.cols === columns &&
    Number.isSafeInteger(rows) && rows >= 1 && before.rows === rows && after.rows === rows;
}

export class TerminalDelivery<T extends Viewer> {
  readonly subscribers = new Map<number, T>();
  started = false;
  private pendingShell: TerminalShellEvent[] = [];
  exitPayload?: TerminalExitPayload;
  get exited(): boolean { return this.exitPayload !== undefined; }
  private restore?: {
    queued: TerminalChunk[];
    queuedChars: number;
    cutReached: boolean;
    gapped: boolean;
    done: Promise<void>;
  };
  private outputSeq = 0;
  private outputPause?: OutputPause;
  private authority?: AuthorityScreen;
  private source: TerminalScreenSource;
  private unsubscribeShellEvents: () => void = () => undefined;

  constructor(
    private readonly connectionId: string,
    private readonly mirrors: TerminalMirrors,
    private columns: number,
    private rows: number,
    private readonly onShellEvent: (event: TerminalShellEvent) => void,
    authority?: AuthorityScreen,
  ) {
    this.source = this.openSource(authority);
  }

  get screen(): TerminalScreenSource {
    return this.source;
  }

  private openSource(authority?: AuthorityScreen): TerminalScreenSource {
    this.authority = authority;
    this.outputPause = undefined;
    let source: TerminalScreenSource;
    if (authority) {
      source = new DaemonTerminalScreenSource(this.connectionId, authority);
    } else {
      this.mirrors.open(this.connectionId, this.columns, this.rows);
      source = new MirrorTerminalScreenSource(this.mirrors, this.connectionId);
    }
    this.unsubscribeShellEvents = source.subscribeShellEvents((event) => {
      if (this.started) this.onShellEvent(event);
      else {
        if (this.pendingShell.length === maxCommandMarks) this.pendingShell.shift();
        this.pendingShell.push(event);
      }
    });
    return source;
  }

  private async setOutputPaused(paused: boolean, parked?: ParkedOutput): Promise<OutputPauseState | undefined> {
    if (!this.authority?.setOutputPaused || Boolean(this.outputPause) === paused) return;
    // Each transition owns its acknowledgement. A late reply can only update
    // its old pause, never a subsequent park or a replacement authority.
    const pause: OutputPause | undefined = paused ? { parked } : undefined;
    this.outputPause = pause;
    try {
      const state = await this.authority.setOutputPaused(paused);
      if (!state) return;
      if (pause) pause.state = state;
      return state;
    } catch {
      return undefined;
    }
  }

  updateOutputPause(parked?: ParkedOutput): void {
    if (!this.authority?.setOutputPaused || this.exited || !this.started || this.restore) return;
    for (const { output } of this.subscribers.values()) {
      if (output === "live" || (typeof output === "object" && output.restore)) {
        void this.setOutputPaused(false);
        return;
      }
    }
    void this.setOutputPaused(true, parked);
  }

  start(): void {
    this.started = true;
    if (this.subscribers.size) this.updateOutputPause();
    for (const event of this.pendingShell.splice(0)) this.onShellEvent(event);
  }

  resize(columns: number, rows: number): void {
    if (this.authority?.setOutputPaused && (this.columns !== columns || this.rows !== rows)) {
      for (const { output } of this.subscribers.values()) {
        if (typeof output === "object") output.dirty = true;
      }
    }
    this.columns = columns;
    this.rows = rows;
    if (!this.authority) this.mirrors.resize(this.connectionId, columns, rows);
  }

  write(chunk: TerminalChunk, authority: AuthorityScreen | undefined, deliver: (chunk: TerminalChunk) => void): void {
    if (chunk.reset && this.authority !== authority) {
      this.unsubscribeShellEvents();
      this.pendingShell = [];
      this.mirrors.close(this.connectionId);
      // This reset came from the replacement attachment. Seed the new source before exposing it.
      this.source = this.openSource(authority);
      this.updateOutputPause();
    }
    if (!this.authority) this.mirrors.write(this.connectionId, chunk.data, chunk);
    this.outputSeq += chunk.data.length;
    let live = false;
    for (const { output } of this.subscribers.values()) {
      if (typeof output === "object") output.dirty = true;
      else if (output === "live") live = true;
    }
    // The authority or local mirror retains the viewport. Only a live viewer or
    // an in-flight snapshot cut needs a delivery frame and its ordered tail.
    if (this.subscribers.size > 0 && !live && !this.restore) return;
    const output = {
      ...chunk,
      ...(chunk.reset ? { restoreLayer: chunk.restoreLayer ?? "full" } : {}),
      outputSeq: this.outputSeq,
    } satisfies TerminalChunk;
    const restore = this.restore;
    if (restore && !restore.gapped) {
      const chars = output.data.length + 128 + (output.snapshotCommandMarks?.length ?? 0) * 32;
      if (restore.queuedChars + chars <= restoreQueueLimitChars) {
        restore.queued.push(output);
        restore.queuedChars += chars;
        return;
      }
      // Live views still need these bytes in order. A gap before the cut is
      // covered by the snapshot. Losing any tail after it requires a new cut.
      restore.gapped = restore.cutReached;
      for (const queued of restore.queued.splice(0)) deliver(queued);
      restore.queuedChars = 0;
    }
    deliver(output);
  }

  park(subscriber: T): boolean {
    if (this.exited) return false;
    if (subscriber.output === "live") {
      subscriber.output = { dirty: Boolean(this.restore?.queued.length) };
      // Only a caught-up viewer that parks the stream itself can reuse its
      // screen. A later unsubscribe or initial hidden open has no such cut.
      const caughtUp = this.subscribers.size === 1 && subscriber.outputSeq === this.outputSeq;
      this.updateOutputPause(caughtUp ? subscriber.output : undefined);
      return true;
    }
    if (typeof subscriber.output === "object" && subscriber.output.restore) {
      // Cancel this redraw. A later explicit restore still has to wait for
      // the old output to drain if this subscriber fell behind.
      subscriber.output = { dirty: true, draining: subscriber.output.draining };
      this.updateOutputPause();
    }
    return false;
  }

  restoreSubscriber(
    subscriber: T,
    redraw: boolean,
    callbacks: {
      current: () => boolean;
      flush: () => void;
      deliver: (chunk: TerminalChunk) => void;
      sendRecovery: (chunk: TerminalChunk) => boolean;
      setProducerPaused: (paused: boolean) => void;
      goLive: () => void;
    },
  ): boolean | Promise<boolean> {
    const parked = subscriber.output;
    if (typeof parked !== "object" || this.exited) return false;
    if (parked.restore) {
      if (redraw) parked.dirty = true;
      return parked.restore;
    }
    const stillParked = () => callbacks.current() && subscriber.output === parked;
    const goLive = () => {
      subscriber.output = "live";
      callbacks.goLive();
    };
    const clean = () => !parked.dirty && !redraw && !parked.draining && !this.restore;
    if (!this.authority?.setOutputPaused && clean()) {
      goLive();
      return true;
    }
    // Read the acknowledgement synchronously. If pause is still in flight,
    // enqueue resume and a fresh cut on the same ordered control socket.
    const pausedAt = this.outputPause?.parked === parked ? this.outputPause.state : undefined;
    const resumed = this.setOutputPaused(false);
    parked.restore = (async () => {
      if (pausedAt && clean() && this.subscribers.size === 1) {
        const state = await resumed;
        if (!stillParked() || this.exited) return false;
        if (state && clean() && this.subscribers.size === 1 && unchangedOutput(pausedAt, state, this.columns, this.rows)) {
          goLive();
          return true;
        }
      }
      if (parked.draining) await parked.draining;
      for (let attempt = 1; attempt <= restoreAttempts; attempt += 1) {
        while (this.restore && stillParked() && !this.exited) await this.restore.done;
        if (!stillParked() || this.exited) return false;
        callbacks.flush();
        const queued: TerminalChunk[] = [];
        const capture = { queued, queuedChars: 0, cutReached: false, gapped: false, done: Promise.resolve() };
        const source = this.source;
        this.restore = capture;
        capture.done = (async () => {
          let timer: ReturnType<typeof setTimeout> | undefined;
          let beforeCut = 0;
          try {
            callbacks.setProducerPaused(true);
            const timeout = new Promise<undefined>((resolve) => {
              timer = setTimeout(() => resolve(undefined), restoreCaptureTimeoutMs);
            });
            const snapshot = await Promise.race([timeout, source.captureViewport(() => {
              if (this.restore === capture) {
                capture.cutReached = true;
                beforeCut = queued.length;
              }
              return this.outputSeq;
            })]);
            if (!snapshot || this.exited || this.source !== source || !stillParked()) return;
            if (capture.gapped && attempt < restoreAttempts) return;
            // Existing views need the prefix through the cut. If the tail overflowed, they
            // already received it, and the restoring view resumes from the next live write.
            for (const chunk of queued.splice(0, beforeCut)) callbacks.deliver(chunk);
            callbacks.flush();
            const recovery: TerminalChunk = capture.gapped ? {
              ...snapshot, data: snapshot.data + restoreAfterGapAnsi, outputSeq: this.outputSeq,
              synchronizedOutputMode: false, outputGap: "restore-overflow",
            } : snapshot;
            if (!callbacks.sendRecovery(recovery)) return;
            subscriber.outputSeq = recovery.outputSeq ?? subscriber.outputSeq;
            goLive();
          } catch {
            // A failed capture (including a disconnected authority) can be retried at a new cut.
          } finally {
            clearTimeout(timer);
            this.restore = undefined;
            try {
              for (const chunk of queued) callbacks.deliver(chunk);
            } finally {
              callbacks.setProducerPaused(false);
            }
          }
        })();
        await capture.done;
        if (subscriber.output === "live") return true;
      }
      if (!stillParked() || this.exited) return false;
      // The screen source never produced a usable snapshot. Resume with a fresh epoch so
      // the current view can draw subsequent output even if a previous subscriber fell behind.
      callbacks.flush();
      if (!stillParked() || this.exited) return false;
      if (!callbacks.sendRecovery({
        connectionId: this.connectionId, data: restoreAfterGapAnsi, outputSeq: this.outputSeq, outputGap: "restore-failed",
      })) return false;
      subscriber.outputSeq = this.outputSeq;
      goLive();
      return true;
    })().finally(() => { parked.restore = undefined; this.updateOutputPause(); });
    return parked.restore;
  }

  afterRestore(finish: () => void): void {
    if (this.restore) void this.restore.done.then(finish, finish);
    else finish();
  }

  close(): void {
    this.unsubscribeShellEvents();
    this.mirrors.close(this.connectionId);
  }
}
