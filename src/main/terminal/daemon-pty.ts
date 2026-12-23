// A daemon terminal seen as a PTY, so TerminalManager (the desktop's and the phone's) opens a
// Moshi daemon session the way it runs ssh: output arrives through onData, keystrokes and sizes go
// back as daemon notifications. Attaching first draws the daemon's snapshot of the screen and its
// history, then live output follows in order. Closing the PTY only detaches: the terminal keeps
// running in the daemon, as a tmux session does when its ssh client goes.
import type { TerminalSnapshot } from "../../daemon/protocol/terminal-snapshot";
import type { TerminalDisconnectReason } from "../../shared/contracts";
import type { DaemonManager } from "../daemon/daemon-manager";
import type { DisposableLike, PtyExitEvent, PtyLike, PtySnapshotMetadata } from "./types";

export type DaemonPtyClient = Pick<DaemonManager, "attach" | "notify" | "request" | "supportsBinaryWrite">;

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
  };
}

type Size = { cols: number; rows: number };

type SizedView = {
  terminalId: string;
  size: Size;
  /** Claimed by TmuxClientSizing: in front of a focused desktop window. */
  claimed: boolean;
  /** When the view was opened, resized, claimed or typed into (a counter): the latest counts. */
  touched: number;
  /** The terminal was sized for another view while this view was open; resync when our size takes effect. */
  staleSize?: boolean;
  /** Called once when this view's own size takes effect after `staleSize` was set. */
  onSizeRecovered?: () => Promise<void>;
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
  private clock = 0;

  constructor(private readonly client: Pick<DaemonPtyClient, "notify" | "request">) {}

  /** A new view at its size; resolves once the terminal has the size that now applies. */
  open(terminalId: string, size: Size): { view: SizedView; settled: Promise<void> } {
    const view: SizedView = { terminalId, size, claimed: false, touched: ++this.clock };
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
    for (const [key, named] of this.byKey) if (named === view) this.byKey.delete(key);
    if ([...this.views].some((other) => other.terminalId === view.terminalId)) void this.apply(view.terminalId, "notify");
    else this.applied.delete(view.terminalId);
  }

  /** The size that applies to a terminal now: the latest claiming view's, else the latest view's. */
  sizeOf(terminalId: string): Size | undefined {
    let best: SizedView | undefined;
    for (const view of this.views) {
      if (view.terminalId !== terminalId) continue;
      if (!best || (view.claimed && !best.claimed) || (view.claimed === best.claimed && view.touched > best.touched)) best = view;
    }
    return best?.size;
  }

  private markStaleAndCollectRecoveries(terminalId: string, appliedSize: Size): SizedView[] {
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
    return recoveries;
  }

  private apply(terminalId: string, how: "request" | "notify"): Promise<void> | undefined {
    const inFlight = this.pendingResize.get(terminalId);
    if (inFlight) {
      // A request resolves its daemon asynchronously. Keep later sizes from overtaking it.
      const applyLatest = () => this.apply(terminalId, how);
      return inFlight.then(applyLatest, applyLatest);
    }
    const size = this.sizeOf(terminalId);
    if (!size) return;
    const last = this.applied.get(terminalId);
    const unchanged = Boolean(last && last.cols === size.cols && last.rows === size.rows);
    const recoveries = this.markStaleAndCollectRecoveries(terminalId, size);
    const recover = async () => {
      await Promise.all(recoveries.map((view) => {
        if (!view.staleSize) return view.onSizeRecovered?.();
      }));
    };
    if (unchanged) return recoveries.length > 0 ? recover() : undefined;
    this.applied.set(terminalId, size);
    const payload = { id: terminalId, cols: size.cols, rows: size.rows };
    if (how === "notify") {
      this.client.notify("resize", payload);
      if (recoveries.length > 0) return recover();
      return;
    }
    const pending = this.client.request("resize", payload).then(recover, (error: unknown) => {
      if (this.applied.get(terminalId) === size) {
        this.applied.delete(terminalId);
        for (const view of recoveries) view.staleSize = true;
      }
      throw error;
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
  private readonly dataListeners = new Set<DataListener>();
  private readonly exitListeners = new Set<(event: PtyExitEvent) => void>();
  /** Output before anyone listens (the snapshot arrives before TerminalManager subscribes). */
  private readonly queued: Parameters<DataListener>[] = [];
  private detach: (() => Promise<void>) | undefined;
  private ended = false;
  /** How the terminal ended, for an exit listener that subscribes after it did. */
  private exitEvent: PtyExitEvent | undefined;
  private resyncing: Promise<void> | undefined;
  private resyncQueued = false;
  private pendingWrites: Promise<void> | undefined;
  private processExited = false;

  constructor(
    private readonly client: DaemonPtyClient,
    readonly terminalId: string,
    private readonly sizing: DaemonViewSizing,
    private readonly sized: SizedView,
  ) {}

  /** The view's name for size claims (TerminalManager's connection id). */
  setViewKey(key: string): void {
    this.sizing.name(this.sized, key);
  }

  private readonly onDisconnect = (reason: TerminalDisconnectReason = "daemon-disconnected"): void => {
    this.exit({ exitCode: DAEMON_LOST_EXIT_CODE, reason });
  };

  async attach(): Promise<void> {
    const attached = await this.client.attach(this.terminalId, {
      onData: (data) => this.emit(data),
      onSnapshot: (snapshot) => this.emitSnapshot(snapshot),
      onExit: (exitCode, signal) => this.exit({ exitCode, reason: "process-exit", ...(signal === null ? {} : { signal }) }),
      onGap: () => void this.resync(),
      onDisconnect: this.onDisconnect,
    });
    this.detach = attached.detach;
    if (this.ended) {
      void attached.detach();
      return;
    }
    // Before any held live output: the manager hands that over on the next turn. The reset keeps
    // a reused view (the one in front when the daemon died) from drawing it over the old screen.
    this.emitSnapshot(attached.snapshot);
    this.sized.onSizeRecovered = () => this.resync();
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
    if (this.ended) return;
    this.ended = true;
    this.processExited = true;
    this.exitEvent = event;
    this.sizing.close(this.sized);
    void this.detach?.().catch(() => undefined);
    this.detach = undefined;
    for (const listener of this.exitListeners) listener(event);
  }

  write(data: string | Buffer): void {
    if (this.ended) return;
    const userInput = !isTerminalProtocolReply(data);
    const binary = typeof data !== "string" && data.some((byte) => byte >= 0x80);
    if (binary && !this.client.supportsBinaryWrite(this.terminalId)) return;
    const text = typeof data === "string" ? data : data.toString("latin1");
    const send = () => this.client.notify("write", { id: this.terminalId, data: text, ...(binary ? { binary } : {}) });
    const previous = this.pendingWrites;
    const sizing = !previous && userInput ? this.sizing.activate(this.sized) : undefined;
    if (!previous && !sizing && !this.resyncing) {
      send();
      return;
    }
    const pending = (async () => {
      await (previous ?? sizing);
      if (this.processExited) return;
      if (this.ended) {
        send();
        return;
      }
      if (previous && userInput) await this.sizing.activate(this.sized);
      while (!this.processExited) {
        if (this.ended) {
          send();
          return;
        }
        if (userInput && this.sized.staleSize) await this.sizing.activate(this.sized);
        else if (this.resyncing) await this.resyncing;
        else { send(); return; }
      }
    })().catch(() => {
      if (!this.ended) this.onDisconnect();
    }).finally(() => {
      if (this.pendingWrites === pending) this.pendingWrites = undefined;
    });
    this.pendingWrites = pending;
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
): Promise<PtyLike & { setViewKey(key: string): void }> {
  const sizing = daemonViewSizing(client);
  const { view, settled } = sizing.open(terminalId, { cols: columns, rows });
  const pty = new DaemonPty(client, terminalId, sizing, view);
  try {
    await settled;
    await pty.attach();
  } catch (error) {
    sizing.close(view);
    throw error;
  }
  return pty;
}
