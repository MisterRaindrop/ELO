// A daemon terminal seen as a PTY, so TerminalManager (the desktop's and the phone's) opens a
// Moshi daemon session the way it runs ssh: output arrives through onData, keystrokes and sizes go
// back as daemon notifications. Attaching first draws the daemon's snapshot of the screen and its
// history, then live output follows in order. Closing the PTY only detaches: the terminal keeps
// running in the daemon, as a tmux session does when its ssh client goes.
import { AsyncLocalStorage } from "node:async_hooks";
import { matchesPin, pinArgs, sameInputStream, staleTerminal, type TerminalPin } from "../daemon/terminal-pin";
import type { TerminalSnapshot } from "../../daemon/protocol/terminal-snapshot";
import { clampToSafeSplitIndex } from "../../daemon/shared/utf16-split";
import type { TerminalDisconnectReason } from "../../shared/contracts";
import type { DaemonManager, TerminalInputWriter } from "../daemon/daemon-manager";
import type { ScreenAttachment } from "./terminal-screen-source";
import type { DisposableLike, PtyExitEvent, PtyLike, PtySnapshotMetadata } from "./types";

export type DaemonPtyClient = Pick<DaemonManager, "attach" | "notify" | "request" | "supportsBinaryWrite"> &
  Partial<Pick<DaemonManager, "openInputWriter" | "terminalIdentity" | "preparePty" | "watchInput">>;

/** The PTY factory can cross host/session lookup awaits before calling its daemon manager. */
export const screenAttachmentObserver = new AsyncLocalStorage<(attachment: ScreenAttachment) => void>();

/** Exit code reported when the daemon connection drops under an open terminal. */
export const DAEMON_LOST_EXIT_CODE = 255;

/**
 * What a fresh xterm needs to show a snapshot: the normal buffer's history, the mode switches
 * (alternate screen, cursor keys, bracketed paste…), the visible frame, then an escape sequence
 * the program was in the middle of. Orca's daemon attach composes it the same way.
 */
export function snapshotText(snapshot: TerminalSnapshot): string {
  const sync = snapshot.synchronizedOutputMode ? "\x1b[?2026h" : "";
  return sync + snapshot.scrollbackAnsi + snapshot.rehydrateSequences + snapshot.snapshotAnsi + (snapshot.pendingEscapeTailAnsi ?? "");
}

export function snapshotMetadata(snapshot: TerminalSnapshot): PtySnapshotMetadata {
  return {
    reset: true,
    snapshotSize: { columns: snapshot.cols, rows: snapshot.rows },
    synchronizedOutputMode: snapshot.synchronizedOutputMode ?? false,
    ...(snapshot.scrollbackTruncated && { scrollbackTruncated: true }),
  };
}

type Size = { cols: number; rows: number };

// A single ordered input stream per terminal, including its other attached views.
type InputQueue = {
  identity?: TerminalPin;
  tail?: Promise<boolean>;
  acknowledged: boolean;
  bytes: number;
  writer?: TerminalInputWriter;
  /** A lost fragment makes even a later, otherwise valid submit unsafe across all views. */
  interrupted?: boolean;
  rejected?: boolean;
};

const acknowledgedWriteChars = 4 * 1024;
const writeBatchChars = 64 * 1024;
// One maximum renderer paste (16 Mi characters plus framing), a small tail
// and an allowance for each pending operation. Do not pre-encode the paste.
const maxQueuedInputBytes = 34 * 1024 * 1024;

type SizedView = {
  terminalId: string;
  input: InputQueue;
  size: Size;
  /** Claimed by TmuxClientSizing: in front of a focused desktop window. */
  claimed: boolean;
  /** When the view was opened, resized, claimed or typed into (a counter): the latest counts. */
  touched: number;
  /** The terminal was sized for another view while this view was open; resync when our size takes effect. */
  staleSize?: boolean;
  /** Called once when this view's own size takes effect after `staleSize` was set. */
  onSizeRecovered?: () => Promise<void>;
  onStale?: () => void;
};

/**
 * Automatic terminal query/focus/mouse replies emitted by a terminal emulator (Ghostty, xterm)
 * rather than user keystrokes. These must not steal PTY sizing from a focused desktop window.
 */
export function isTerminalProtocolReply(data: string | Buffer): boolean {
  const text = typeof data === "string" ? data : data.toString("latin1");
  if (!text) return true;
  // OSC / DCS / APC / PM / SOS replies (e.g. OSC 10/11 color queries, XTVERSION, DECRQSS).
  if (/^\x1b[\]P_^X]/u.test(text)) return true;
  // Focus in/out (\x1b[I, \x1b[O).
  if (/^(?:\x1b\[[IO])+$/u.test(text)) return true;
  // DA1/DA2/DA3 (\x1b[?...c, \x1b[>...c, \x1b[=...c), CPR (\x1b[12;34R), DSR (\x1b[0n),
  // DECRPM (\x1b[?...$y), Kitty keyboard query reply (\x1b[?...u), window/cell size reports (\x1b[4;...t / \x1b[8;...t).
  if (/^(?:\x1b\[(?:[?>=][0-9;]*c|\??[0-9]+;[0-9]+R|\??[0-9]+n|\??[0-9;]*\$y|\?[0-9]*u|[48];[0-9;]+t))+$/u.test(text)) return true;
  // SGR / X10 mouse reports.
  if (/^\x1b\[(?:<[0-9;]+[Mm]|M[\s\S]{3})/u.test(text)) return true;
  return false;
}

/**
 * Who sizes a daemon terminal shown in several places (the desktop's and the phone's views), as
 * TmuxClientSizing decides it for tmux: a view counts only while it claims the size (its terminal
 * is in front of a focused desktop window), and then its size applies; passive opens/resizes on
 * the phone (such as background prewarming) never claim, so they stand aside while a desktop view
 * does. Like tmux's latest-input rule, actual user input on any view takes the terminal's size
 * until another view is refocused or typed into. With no view claiming, the most recently opened,
 * resized, or typed-into view's size applies. One per DaemonManager, shared by the PTYs of every
 * TerminalManager and by DaemonBackend.setClientSize, which claims by connection id (TerminalManager
 * names each view with its connection id).
 */
export class DaemonViewSizing {
  private readonly views = new Set<SizedView>();
  private readonly byKey = new Map<string, SizedView>();
  private readonly applied = new Map<string, Size>();
  private readonly pendingResize = new Map<string, Promise<void>>();
  private readonly resizeRetries = new Map<string, ReturnType<typeof setTimeout>>();
  private clock = 0;

  constructor(private readonly client: Pick<DaemonPtyClient, "notify" | "request" | "terminalIdentity">) {}

  /** All views of a terminal share the same queue, including a detaching view draining a paste. */
  hasPendingInput(terminalId: string): boolean {
    for (const view of this.views) {
      if (view.terminalId === terminalId && (view.input.tail || view.input.interrupted)) return true;
    }
    return false;
  }

  /** A new view at its size; resolves once the terminal has the size that now applies. */
  open(terminalId: string, size: Size, pin?: TerminalPin): { view: SizedView; settled: Promise<void> } {
    const identity = pin ?? this.client.terminalIdentity?.(terminalId);
    const input = [...this.views].find((view) => view.terminalId === terminalId &&
      (identity ? sameInputStream(identity, view.input.identity) : !view.input.identity))?.input ??
      { identity, acknowledged: false, bytes: 0 };
    if (identity && identity.pid > 0 && input.identity?.pid === 0) input.identity = identity;
    const view: SizedView = { terminalId, input, size, claimed: false, touched: ++this.clock };
    this.views.add(view);
    return { view, settled: this.apply(terminalId, "request") ?? Promise.resolve() };
  }

  name(view: SizedView, key: string): void {
    if (this.views.has(view)) this.byKey.set(key, view);
  }

  resize(view: SizedView, size: Size): void {
    if (!this.views.has(view)) return;
    view.size = size;
    view.touched = ++this.clock;
    void this.apply(view.terminalId, "notify");
  }

  /**
   * Real user input arrived on `view`: like tmux's latest-input sizing, yield any other view's
   * stale focus claim on this terminal and apply `view`'s size before the keystroke reaches the PTY.
   */
  activate(view: SizedView): Promise<void> | undefined {
    if (!this.views.has(view)) return;
    for (const other of this.views) {
      if (other !== view && other.terminalId === view.terminalId && other.claimed) {
        other.claimed = false;
      }
    }
    view.touched = ++this.clock;
    return this.apply(view.terminalId, view.staleSize ? "request" : "notify");
  }

  /** TmuxClientSizing's claim for the view named `key`; false when no such view is open. */
  claim(key: string, claimed: boolean): boolean {
    const view = this.byKey.get(key);
    if (!view || !this.views.has(view)) return false;
    if (view.claimed !== claimed) {
      view.claimed = claimed;
      if (claimed) view.touched = ++this.clock;
      void this.apply(view.terminalId, "notify");
    }
    return true;
  }

  forget(key: string): void {
    this.claim(key, false);
    this.byKey.delete(key);
  }

  close(view: SizedView): void {
    if (!this.views.delete(view)) return;
    view.onSizeRecovered = undefined;
    view.onStale = undefined;
    for (const [key, named] of this.byKey) if (named === view) this.byKey.delete(key);
    if ([...this.views].some((other) => other.terminalId === view.terminalId)) void this.apply(view.terminalId, "notify");
    else {
      this.cancelRetry(view.terminalId);
      this.applied.delete(view.terminalId);
    }
  }

  /** The size that applies to a terminal now: the latest claiming view's, else the latest view's. */
  sizeOf(terminalId: string): Size | undefined {
    return this.winner(terminalId)?.size;
  }

  private winner(terminalId: string): SizedView | undefined {
    let best: SizedView | undefined;
    for (const view of this.views) {
      if (view.terminalId !== terminalId) continue;
      if (!best || (view.claimed && !best.claimed) || (view.claimed === best.claimed && view.touched > best.touched)) best = view;
    }
    return best;
  }

  private cancelRetry(terminalId: string): void {
    clearTimeout(this.resizeRetries.get(terminalId));
    this.resizeRetries.delete(terminalId);
  }

  /** Retry only the current winning size, even if focus or dimensions changed under backpressure. */
  private retryResize(terminalId: string): void {
    if (this.resizeRetries.has(terminalId)) return;
    const timer = setTimeout(() => {
      this.resizeRetries.delete(terminalId);
      void this.apply(terminalId, "notify");
    }, 100);
    timer.unref?.();
    this.resizeRetries.set(terminalId, timer);
  }

  private acceptSize(terminalId: string, appliedSize: Size): Promise<void> | undefined {
    this.cancelRetry(terminalId);
    if (!this.sizeOf(terminalId)) return;
    this.applied.set(terminalId, appliedSize);
    const recoveries: SizedView[] = [];
    for (const view of this.views) {
      if (view.terminalId !== terminalId) continue;
      const matches = view.size.cols === appliedSize.cols && view.size.rows === appliedSize.rows;
      if (!matches) {
        view.staleSize = true;
      } else if (view.staleSize) {
        view.staleSize = false;
        if (view.onSizeRecovered) recoveries.push(view);
      }
    }
    if (recoveries.length > 0) {
      return Promise.all(recoveries.map((view) => view.onSizeRecovered?.())).then(() => undefined);
    }
  }

  private apply(terminalId: string, how: "request" | "notify"): Promise<void> | undefined {
    const inFlight = this.pendingResize.get(terminalId);
    if (inFlight) {
      // A request resolves its daemon asynchronously. Keep later sizes from overtaking it.
      const applyLatest = () => this.apply(terminalId, how);
      return inFlight.then(applyLatest, applyLatest);
    }
    const winner = this.winner(terminalId);
    if (!winner) return;
    const { identity } = winner.input;
    if (identity && this.client.terminalIdentity &&
        !matchesPin(identity, this.client.terminalIdentity(terminalId))) {
      winner.onStale?.();
      return;
    }
    const size = winner.size;
    const last = this.applied.get(terminalId);
    if (last && last.cols === size.cols && last.rows === size.rows) return this.acceptSize(terminalId, size);
    const payload = { id: terminalId, cols: size.cols, rows: size.rows };
    if (how === "notify") {
      if (this.client.notify("resize", payload, ...pinArgs(identity))) return this.acceptSize(terminalId, size);
      this.retryResize(terminalId);
      return;
    }
    const pending = this.client.request("resize", payload, ...pinArgs(identity)).then((reply) => {
      if (reply?.resized === false) throw new Error("Terminal resize was rejected");
      return this.acceptSize(terminalId, size);
    }).finally(() => {
      if (this.pendingResize.get(terminalId) === pending) this.pendingResize.delete(terminalId);
    });
    this.pendingResize.set(terminalId, pending);
    return pending;
  }
}

const sizings = new WeakMap<object, DaemonViewSizing>();

/** The sizing of the views opened through `client` (one DaemonManager: one sizing). */
export function daemonViewSizing(client: Pick<DaemonPtyClient, "notify" | "request">): DaemonViewSizing {
  let sizing = sizings.get(client);
  if (!sizing) {
    sizing = new DaemonViewSizing(client);
    sizings.set(client, sizing);
  }
  return sizing;
}

type DataListener = Parameters<PtyLike["onData"]>[0];

class DaemonPty implements PtyLike {
  // A size recovery may run in another view's async context. Its paged
  // snapshot and authority must still be associated with this connection.
  private readonly observer = screenAttachmentObserver.getStore();
  private readonly dataListeners = new Set<DataListener>();
  private readonly exitListeners = new Set<(event: PtyExitEvent) => void>();
  /** Output before anyone listens (the snapshot arrives before TerminalManager subscribes). */
  private readonly queued: Parameters<DataListener>[] = [];
  private detach: (() => Promise<void>) | undefined;
  private ended = false;
  /** How the terminal ended, for an exit listener that subscribes after it did. */
  private exitEvent: PtyExitEvent | undefined;
  private releaseInput?: () => void;
  private readonly onInputFailure = (ending?: boolean) => { this.inputFailed(ending); };
  private resyncing: Promise<void> | undefined;
  private resyncQueued = false;
  private pendingWrites: Promise<boolean> | undefined;
  private processExited = false;

  constructor(
    private readonly client: DaemonPtyClient,
    readonly terminalId: string,
    private readonly sizing: DaemonViewSizing,
    private readonly sized: SizedView,
    private readonly scrollbackRows?: number,
  ) {}

  /** The view's name for size claims (TerminalManager's connection id). */
  setViewKey(key: string): void {
    this.sizing.name(this.sized, key);
  }

  private readonly onDisconnect = (reason: TerminalDisconnectReason = "daemon-disconnected"): void => {
    this.exit({ exitCode: DAEMON_LOST_EXIT_CODE, reason });
  };

  async attach(): Promise<void> {
    const { input } = this.sized;
    const attach = () => this.client.attach(this.terminalId, {
      onData: (data) => this.emit(data),
      onSnapshot: (snapshot) => this.emitSnapshot(snapshot),
      onInputFailure: this.onInputFailure,
      onExit: (exitCode, signal, unknown) => this.exit({ exitCode, ...(unknown ? { exitStatusUnknown: true } : {}), reason: "process-exit", ...(signal === null ? {} : { signal }) }),
      onGap: () => void this.resync(),
      onDisconnect: this.onDisconnect,
    }, this.scrollbackRows, input.identity);
    const attached = await (this.observer ? screenAttachmentObserver.run(this.observer, attach) : attach());
    if (attached.identity) {
      if (input.identity && !sameInputStream(input.identity, attached.identity)) {
        await attached.detach();
        throw staleTerminal();
      }
      if (!input.identity || input.identity.pid === 0) input.identity = attached.identity;
    }
    this.detach = attached.detach;
    if (this.ended) {
      void attached.detach();
      return;
    }
    // This listener belongs to the PTY, including the detach/attach gap during resync.
    if (input.identity) this.releaseInput ??= this.client.watchInput?.(input.identity, this.onInputFailure);
    // Before any held live output: the manager hands that over on the next turn. The reset keeps
    // a reused view (the one in front when the daemon died) from drawing it over the old screen.
    this.emitSnapshot(attached.snapshot);
    this.sized.onSizeRecovered = () => this.resync();
    this.sized.onStale = this.onDisconnect;
  }

  /** Output was dropped or the terminal switched back to this view's width: attach again and redraw cleanly. */
  private resync(): Promise<void> {
    if (this.ended) return Promise.resolve();
    if (this.resyncing) {
      this.resyncQueued = true;
      return this.resyncing;
    }
    this.resyncing = Promise.resolve().then(async () => {
      do {
        this.resyncQueued = false;
        const old = this.detach;
        this.detach = undefined;
        await old?.();
        if (this.ended) return;
        await this.attach();
      } while (this.resyncQueued && !this.ended);
    }).catch(() => {
      this.onDisconnect();
    }).finally(() => {
      this.resyncing = undefined;
      this.resyncQueued = false;
    });
    return this.resyncing;
  }

  private emitSnapshot(snapshot: TerminalSnapshot): void {
    this.emit(snapshotText(snapshot), snapshotMetadata(snapshot));
  }

  private emit(...args: Parameters<DataListener>): void {
    const [data, snapshot] = args;
    if (this.ended || (!data && !snapshot)) return;
    if (this.dataListeners.size === 0) {
      this.queued.push(args);
      return;
    }
    for (const listener of this.dataListeners) listener(...args);
  }

  private exit(event: PtyExitEvent): void {
    this.processExited = true;
    if (this.ended) return;
    this.ended = true;
    this.releaseInput?.();
    this.exitEvent = event;
    this.sizing.close(this.sized);
    void this.detach?.().catch(() => undefined);
    this.detach = undefined;
    for (const listener of this.exitListeners) listener(event);
  }

  /** A window of one is intentional: write(false) from the daemon means
   * "not accepted". A later in-flight slice could otherwise overtake it.
   * Never retry a transport error, timeout, or an ambiguous reply. */
  private async writeAcknowledged(text: string, binary: boolean): Promise<void> {
    const input = this.sized.input;
    if (!input.writer && this.client.openInputWriter) input.writer = await this.client.openInputWriter(this.terminalId, input.identity);
    for (let start = 0; start < text.length;) {
      const end = clampToSafeSplitIndex(text, start, Math.min(start + writeBatchChars, text.length));
      const payload = { id: this.terminalId, data: text.slice(start, end), waitForWrite: true, ...(binary ? { binary } : {}) };
      const deadline = performance.now() + 10_000;
      for (let delay = 10; ; delay = Math.min(250, delay * 2)) {
        if (this.processExited || input.rejected) throw new Error("Terminal closed during input");
        const reply = await (input.writer ? input.writer.write(payload) : this.client.request("write", payload, ...pinArgs(input.identity)));
        if (reply?.written === true && reply.accepted !== false && reply.flushed !== false) break;
        if (reply?.written !== false || reply.accepted === true || performance.now() + delay > deadline) {
          throw new Error("Terminal input was not confirmed");
        }
        await new Promise<void>((resolve) => setTimeout(resolve, delay));
      }
      start = end;
    }
  }

  private inputFailed(ending = false): false {
    this.sized.input.interrupted = true;
    this.sized.input.rejected = true;
    if (!this.ended) {
      this.emit("\x18\x1b[?2026l\r\n[ELO: Terminal input was interrupted. Check the command before retrying.]\r\n");
      if (!ending) this.onDisconnect();
    }
    return false;
  }

  write(data: string | Buffer): void {
    if (this.ended || !data.length) return;
    const input = this.sized.input;
    if (input.interrupted) throw new Error("Terminal input was interrupted. Reconnect all views and check the command before retrying.");
    const userInput = !isTerminalProtocolReply(data);
    const binary = typeof data !== "string" && data.some((byte) => byte >= 0x80);
    if (binary && !this.client.supportsBinaryWrite(this.terminalId)) {
      if (!userInput) return;
      input.interrupted = true;
      throw new Error("Binary terminal input is unsupported. Reconnect all views before retrying.");
    }
    const text = typeof data === "string" ? data : data.toString("latin1");
    const bytes = text.length * 2 + 256;
    if (input.bytes + bytes > maxQueuedInputBytes) {
      input.interrupted = true;
      throw new Error("Terminal input queue is full. Reconnect all views and check the command before retrying.");
    }
    const previous = input.tail;
    const acknowledged = input.acknowledged || text.length >= acknowledgedWriteChars;
    const notify = () => this.client.notify("write", { id: this.terminalId, data: text, ...(binary ? { binary } : {}) }, ...pinArgs(input.identity));
    const sizing = !previous && userInput ? this.sizing.activate(this.sized) : undefined;
    if (!acknowledged && !previous && !sizing && !this.resyncing) {
      if (!notify()) this.inputFailed();
      return;
    }
    input.acknowledged = acknowledged;
    input.bytes += bytes;
    const pending = (async () => {
      if (previous && !(await previous)) return this.inputFailed();
      if (sizing) await sizing;
      if (previous && userInput && !this.ended) await this.sizing.activate(this.sized);
      while (!this.ended) {
        if (userInput && this.sized.staleSize) await this.sizing.activate(this.sized);
        else if (this.resyncing) await this.resyncing;
        else break;
      }
      // kill() detaches after accepted input drains. A process exit is final.
      if (this.processExited || input.rejected) return false;
      if (acknowledged) await this.writeAcknowledged(text, binary);
      else if (!notify()) return this.inputFailed();
      return true;
    })().catch(() => this.inputFailed()).finally(() => {
      input.bytes -= bytes;
      if (input.tail === pending) {
        input.tail = undefined;
        input.acknowledged = false;
        input.writer?.close();
        input.writer = undefined;
      }
      if (this.pendingWrites === pending) this.pendingWrites = undefined;
    });
    input.tail = this.pendingWrites = pending;
  }

  /** Applies only while this view sizes the terminal (DaemonViewSizing). */
  resize(columns: number, rows: number): void {
    if (!this.ended) this.sizing.resize(this.sized, { cols: columns, rows });
  }

  /** Detaches; the daemon terminal itself keeps running. */
  kill(): void {
    if (this.ended) return;
    this.ended = true;
    const finish = () => {
      this.releaseInput?.();
      this.sizing.close(this.sized);
      void this.detach?.().catch(() => undefined);
      this.detach = undefined;
    };
    if (this.pendingWrites) {
      void this.pendingWrites.finally(finish);
      return;
    }
    finish();
  }

  onData(listener: DataListener): DisposableLike {
    this.dataListeners.add(listener);
    for (const args of this.queued.splice(0)) listener(...args);
    return { dispose: () => this.dataListeners.delete(listener) };
  }

  onExit(listener: (event: PtyExitEvent) => void): DisposableLike {
    this.exitListeners.add(listener);
    if (this.exitEvent) {
      const event = this.exitEvent;
      queueMicrotask(() => {
        if (this.exitListeners.has(listener)) listener(event);
      });
    }
    return { dispose: () => this.exitListeners.delete(listener) };
  }
}

/**
 * Opens daemon terminal `terminalId` for a viewer of this size. When that size applies (no other
 * view claims the terminal) it is resized first, so the snapshot is drawn for the grid it will be
 * shown in; then attached.
 */
export async function openDaemonPty(
  client: DaemonPtyClient,
  terminalId: string,
  columns: number,
  rows: number,
  scrollbackRows?: number,
): Promise<PtyLike & { setViewKey(key: string): void }> {
  const sizing = daemonViewSizing(client);
  const pin = client.preparePty ? await client.preparePty(terminalId) : undefined;
  const { view, settled } = sizing.open(terminalId, { cols: columns, rows }, pin);
  const pty = new DaemonPty(client, terminalId, sizing, view, scrollbackRows);
  try {
    await settled;
    await pty.attach();
  } catch (error) {
    sizing.close(view);
    throw error;
  }
  return pty;
}
